import { z } from 'zod';
import { memoryDB, memoryTypes, publicMemory, renderMemory, type MemoryRow } from './memory.js';
import { activityPath, renderEvent } from './activity.js';
import { indexStatus, sourceReference, type SearchEnv } from './search.js';
import {ReadFailure,readStage,type ReadStage} from './read-diagnostics.js';
import { episodeRecordPath } from './chat-archive.js';
import type { Episode } from './experience.js';
import { generatedMirrorSql } from './mirrors.js';
import { buildFtsMatch } from './notes-fts.js';

export const recallSchema=z.object({query:z.string().trim().min(1).max(500),focus:z.array(z.string().trim().min(2).max(80)).min(1).max(8).optional().describe('Optional literal topic/entity alternatives. At least one must occur in source text or title before candidate limiting. Preserve user entities; not a semantic rewrite. Omit for broad discovery; no matches means unknown coverage.'),topics:z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{1,79}$/)).max(12).optional(),types:z.array(memoryTypes).max(6).optional(),
  from:z.string().datetime({offset:true}).optional(),to:z.string().datetime({offset:true}).optional(),
  wordings:z.array(z.string().trim().min(2).max(40)).max(8).optional().describe('Optional words a stored record may use instead of the question\'s own: synonyms, Chinese/English equivalents, abbreviations, project or tool names. Give short single words or names, not phrases (职业发展 -> 求职, 跳槽, 转型, career). Each is matched verbatim; they add candidates and score but never filter. Not facts or guessed answers. Keep query as the original question.'),
  mode:z.enum(['current','timeline']).default('current'),detail:z.enum(['summary','context']).default('summary').describe('summary: compact conclusions; context: also return saved personal-memory situations, reasoning and unresolved questions. Original evidence still requires reading source_refs when accessible.'),as_of:z.string().datetime({offset:true}).optional(),limit:z.number().int().min(1).max(50).default(10)}).strict()
  .refine(v=>!v.from||!v.to||Date.parse(v.from)<=Date.parse(v.to),'Invalid time range');
export type RecallOptions=z.input<typeof recallSchema>;
export {queryTerms,relevance} from './recall-query.js';
import {queryTerms,compileRelevance,candidateTerms,normalizeRecallText,evidenceRarity,statementLines,contentGrams} from './recall-query.js';
export const recallLimits={candidatesPerStore:64,noteCandidates:64,sqlTokens:128,candidateTokenBudget:2048,notePreviewChars:512,excerptChars:1000} as const;
// Opt-in local instrumentation only. No queries, paths, content, credentials or automatic logs.
export type RecallDiagnostic={stage:string;wallMs:number;count:number};
type NoteCandidate={path:string;preview:string;matched:string;modified:string|null;indexed_at:string};
// taskHistory keeps a task's earlier events visible in current mode; corrected (superseded) records stay excluded.
export type RecallExecution={observe?:(event:RecallDiagnostic)=>void;onCandidates?:(paths:string[])=>void;recordsOnly?:true;retainCandidates?:true;taskHistory?:true;candidateLimit?:number;noteReads?:Map<string,Promise<D1Result<NoteCandidate>>>};
export async function recallMemory(env:SearchEnv,raw:RecallOptions,execution:RecallExecution={}) {
  let stage:ReadStage='recall_prepare';
  try{
  const observe=execution.observe;
  let checkpoint=observe?performance.now():0;
  const mark=(stage:string,count:number)=>{if(observe){const now=performance.now();observe({stage,wallMs:now-checkpoint,count});checkpoint=now;}};
  const o=recallSchema.parse(raw),db=memoryDB(env),terms=queryTerms(o.query,{wordings:o.wordings}),at=new Date(o.as_of||Date.now()).toISOString();
  const allTokens=candidateTerms(terms).sort((a,b)=>b.weight-a.weight);
  const tokens=allTokens.slice(0,recallLimits.sqlTokens),scoreText=compileRelevance(terms);
  const cueTerms=contentGrams(terms);
  const candidateLimit=Math.min(recallLimits.candidatesPerStore,execution.candidateLimit??Math.max(16,o.limit*4),Math.max(16,Math.floor(recallLimits.candidateTokenBudget/Math.max(1,tokens.length)))),cap=candidateLimit+1;
  const previewChars=/\bphase \d+\b/.test(terms.exact[0]||'')?recallLimits.notePreviewChars:0;
  mark('expand_compile',tokens.length);
  const match=(column:string,lowered=false)=>{const text=lowered?column:`lower(${column})`;return `(CASE WHEN json_extract(value,'$.boundary') THEN (' '||${text}||' ') GLOB ('*[^a-z0-9]'||json_extract(value,'$.term')||'[^a-z0-9]*') ELSE instr(${text},json_extract(value,'$.term'))>0 END)`;};
  // Parameterized literal entity gate, before each store's LIMIT. No query fan-out.
  // Use the same width/case spellings as lexical retrieval; no synonym invention.
  const focusTokens=o.focus?.flatMap(term=>candidateTerms({exact:[term.normalize('NFKC').toLowerCase()],expanded:[],groups:[],grams:[]}));
  const focus=(body:string,title:string)=>focusTokens?` AND EXISTS (SELECT 1 FROM json_each(?) WHERE ${match(body)} OR ${match(title)})`:'';
  const focusParams=focusTokens?[JSON.stringify(focusTokens)]:[];
  // Fold one row's text once per score evaluation, not once per token.
  const lexical=(body:string,title:string,summary:string)=>`(WITH prepared_text AS MATERIALIZED (SELECT lower(${body}) AS body,lower(${title}) AS head,lower(${summary}) AS summary)
    SELECT COALESCE(SUM((CASE WHEN ${match('prepared_text.head',true)} THEN 4 WHEN ${match('prepared_text.summary',true)} THEN 2 ELSE 1 END)*json_extract(value,'$.weight')),0)
    FROM prepared_text CROSS JOIN json_each(?) WHERE ${match('prepared_text.body',true)} OR ${match('prepared_text.head',true)})`;
  const time=(column:string)=>`${column}>=? AND ${column}<=?`;
  const from=o.from?new Date(o.from).toISOString():'';
  const to=[o.to,o.as_of].filter((date):date is string=>typeof date==='string').map(date=>new Date(date).toISOString()).sort()[0]||'9999';
  const current=o.mode==='current';
  const memoryCurrent=`json_extract(m.payload,'$.valid_from')<=? AND (json_extract(m.payload,'$.valid_until') IS NULL OR json_extract(m.payload,'$.valid_until')>?) AND NOT EXISTS (SELECT 1 FROM personal_memory c WHERE c.vault=m.vault AND c.supersedes IS NOT NULL AND c.supersedes=m.memory_id AND json_extract(c.payload,'$.valid_from')<=?)`;
  // Cues are capture-time retrieval aids: they widen what a memory can be found by, never what it says.
  const memoryBody="json_extract(m.payload,'$.summary')||' '||json_extract(m.payload,'$.context')||' '||COALESCE(json_extract(m.payload,'$.cues'),'')";
  stage='memory_sql';
  const memory=await readStage('memory_sql',()=>db.prepare(`WITH memory_candidates AS MATERIALIZED (
    SELECT m.*,${lexical(memoryBody,'m.topic',"json_extract(m.payload,'$.summary')")} AS lexical FROM personal_memory m WHERE m.vault=? AND ${time('m.occurred_at')}
    AND (?='[]' OR m.topic IN (SELECT value FROM json_each(?))) AND (?='[]' OR m.type IN (SELECT value FROM json_each(?))) ${current?'AND '+memoryCurrent:''}
    ${focus(memoryBody,'m.topic')}
    ) SELECT * FROM memory_candidates WHERE lexical>0 ORDER BY lexical DESC,memory_id LIMIT ${cap}`).bind(JSON.stringify(tokens),env.WEBDAV_ROOT,from,to,JSON.stringify(o.topics||[]),JSON.stringify(o.topics||[]),JSON.stringify(o.types||[]),JSON.stringify(o.types||[]),...(current?[at,at,at]:[]),...focusParams).all<MemoryRow>());
  mark('memory_sql',memory.results.length);
  stage='activity_sql';
  const activity= o.types?.length ? {results:[]} : await readStage('activity_sql',()=>db.prepare(`WITH activity_candidates AS MATERIALIZED (
    SELECT a.*,${lexical("json_extract(a.payload,'$.summary')||' '||json_extract(a.payload,'$.details')","a.project||' '||json_extract(a.payload,'$.task_name')||' '||json_extract(a.payload,'$.project_name')||' '||COALESCE(json_extract(a.payload,'$.aliases'),'')","json_extract(a.payload,'$.summary')")} AS lexical FROM shared_activity a WHERE a.vault=? AND ${time('a.occurred_at')}
    AND (?='[]' OR a.project IN (SELECT value FROM json_each(?))) ${current?`AND a.occurred_at<=? AND NOT EXISTS (SELECT 1 FROM shared_activity c WHERE c.vault=a.vault AND json_extract(c.payload,'$.supersedes') IS NOT NULL AND CAST(json_extract(c.payload,'$.supersedes') AS TEXT)=a.event_id AND c.occurred_at<=?)${execution.taskHistory?'':` AND NOT EXISTS (SELECT 1 FROM shared_activity n WHERE n.vault=a.vault AND n.project=a.project AND n.task_id=a.task_id AND n.occurred_at<=? AND json_extract(n.payload,'$.evidence') IN ('user_statement','observed_action') AND (n.occurred_at>a.occurred_at OR (n.occurred_at=a.occurred_at AND n.event_id>a.event_id)))`}`:''}
    ${focus("json_extract(a.payload,'$.summary')||' '||json_extract(a.payload,'$.details')","a.project||' '||json_extract(a.payload,'$.task_name')||' '||json_extract(a.payload,'$.project_name')||' '||COALESCE(json_extract(a.payload,'$.aliases'),'')")}
    ) SELECT * FROM activity_candidates WHERE lexical>0 ORDER BY lexical DESC,event_id LIMIT ${cap}`).bind(JSON.stringify(tokens),env.WEBDAV_ROOT,from,to,JSON.stringify(o.topics||[]),JSON.stringify(o.topics||[]),...(current?execution.taskHistory?[at,at]:[at,at,at]:[]),...focusParams).all<{payload:string;event_id:string;occurred_at:string;recorded_at:string;vault_synced:number;project:string;task_id:string}>());
  mark('activity_sql',activity.results.length);
  stage='episode_sql';
  const episodeTerms=[...new Set([o.query,...(o.wordings||[])].flatMap(term=>[term.toLowerCase(),term.normalize('NFKC').toLowerCase()]))];
  const episodeFrom=from ? from.slice(0,10) : '', episodeTo=to==='9999' ? '9999-12-31' : to.slice(0,10);
  const episodeBody="e.payload||' '||COALESCE((SELECT group_concat(json_extract(ev.value,'$.content'),' ') FROM json_each(e.evidence_payload) ev),'')";
  const episode= o.types?.length ? {results:[]} : await readStage('episode_sql',()=>db.prepare(`SELECT e.* FROM episode_records e WHERE e.vault=? AND e.period_end>=? AND e.period_start<=?
    AND (?='[]' OR EXISTS(SELECT 1 FROM json_each(?) WHERE instr(lower(e.tags),lower(value))>0))
    AND EXISTS(SELECT 1 FROM json_each(?) term WHERE instr(lower(e.payload),term.value)>0 OR instr(lower(e.tags),term.value)>0 OR EXISTS (SELECT 1 FROM json_each(e.evidence_payload) ev WHERE instr(lower(json_extract(ev.value,'$.content')),term.value)>0))
    ${focus(episodeBody,"json_extract(e.payload,'$.title')")}
    ${current?`AND NOT EXISTS (SELECT 1 FROM episode_records newer WHERE newer.vault=e.vault AND newer.episode_id=e.episode_id AND newer.revision>e.revision)`:''}
    ORDER BY e.period_start DESC,e.episode_id,e.revision DESC LIMIT ${cap}`).bind(env.WEBDAV_ROOT,episodeFrom,episodeTo,JSON.stringify(o.topics||[]),JSON.stringify(o.topics||[]),JSON.stringify(episodeTerms),...focusParams).all<{episode_id:string;revision:number;capture_id:string;payload:string;evidence_payload:string;period_start:string;period_end:string;recorded_at:string;vault_synced:number}>());
  stage='freshness_sql';
  const freshness=await readStage('freshness_sql',()=>indexStatus(env),[]),root=freshness.root;
  mark('freshness_sql',2);
  // D1 scans indexed text; Worker receives only bounded previews and matched terms.
  // Materialize once: SQLite otherwise repeats the correlated lexical expression in WHERE/ORDER BY.
  // json_each also has a "path" column: always qualify the note path in correlated subqueries.
  const hasNoteTime=from!==''||to!=='9999';
  const noteTimeSql=hasNoteTime?`${time("COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',notes.modified),notes.indexed_at)")} AND `:'';
  const noteTimeParams=hasNoteTime?[from,to]:[];
  const mirrorSql=generatedMirrorSql('notes.path');
  stage='notes_sql';
  let noteReused=false;
  const readNotes=()=>{
   const ftsMatch=freshness.ftsReady?buildFtsMatch(tokens):null;
   const fromNotes=ftsMatch
    ?'FROM notes_fts JOIN notes ON notes.path=notes_fts.path WHERE notes_fts.atoms MATCH ? AND '
    :'FROM notes WHERE ';
   const sql=`WITH candidates AS MATERIALIZED (
    SELECT notes.path,notes.modified,notes.indexed_at,substr(notes.content,1,${previewChars}) ${previewChars?`|| ' ' || CASE WHEN instr(notes.lower_content,'phase')>0 THEN substr(notes.content,instr(notes.lower_content,'phase'),20) ELSE '' END || ' ' || CASE WHEN instr(notes.lower_content,'stage')>0 THEN substr(notes.content,instr(notes.lower_content,'stage'),20) ELSE '' END`:''} AS preview,
    (WITH prepared_note AS MATERIALIZED (SELECT CASE WHEN notes.lower_content='' THEN lower(notes.content) ELSE notes.lower_content END AS body,lower(notes.path) AS head)
      SELECT json_object('score',COALESCE(SUM((CASE WHEN ${match('prepared_note.head',true)} THEN 16 ELSE 1 END)*json_extract(value,'$.weight')),0),
      'matched',COALESCE(group_concat(json_extract(value,'$.term'),char(10)),'')) FROM prepared_note CROSS JOIN json_each(?) WHERE ${match('prepared_note.body',true)} OR ${match('prepared_note.head',true)}) AS evidence
    ${fromNotes}${noteTimeSql}(?='[]' OR EXISTS (SELECT 1 FROM json_each(?) WHERE instr(lower(notes.path),value)>0 OR instr(lower(notes.content),value)>0))
    AND NOT ${mirrorSql}
    ${focus('notes.content','notes.path')}
    ) SELECT path,modified,indexed_at,preview,json_extract(evidence,'$.matched') AS matched,json_extract(evidence,'$.score') AS lexical
    FROM candidates WHERE lexical>0 ORDER BY lexical DESC,path LIMIT ${cap}`;
   const params=[JSON.stringify(tokens),...(ftsMatch?[ftsMatch]:[]),...noteTimeParams,JSON.stringify(o.topics||[]),JSON.stringify(o.topics||[]),...focusParams];
   // Reuse only within this request, with identical SQL, bindings and observed index version.
   const {observedAt,sync,...indexVersion}=freshness;
   const key=JSON.stringify([env.WEBDAV_ROOT,sql,params,indexVersion,sync?.generation]);
   const cache=execution.noteReads,cached=cache?.get(key);
   if(cached){noteReused=true;return cached;}
   const pending=readStage('notes_sql',()=>db.prepare(sql).bind(...params).all<NoteCandidate>());
   if(!cache)return pending;
   const tracked=pending.catch(error=>{cache.delete(key);throw error;});
   cache.set(key,tracked);return tracked;
  };
  const notes = execution.recordsOnly||root!==env.WEBDAV_ROOT || o.types?.length ? {results:[]} : await readNotes();
  execution.onCandidates?.([...memory.results.slice(0,candidateLimit).map(r=>publicMemory(r).path),...activity.results.slice(0,candidateLimit).map(r=>activityPath(r.event_id)),...episode.results.slice(0,candidateLimit).map(r=>episodeRecordPath(JSON.parse(r.payload) as Episode,r.revision)),...notes.results.slice(0,candidateLimit).map(r=>r.path)]);
  mark(noteReused?'notes_reused':'notes_sql',notes.results.length);
  // A record quoting the whole question sentence holds a saved prompt. The quoted copy is not
  // evidence; the record is ranked on the rest of its text. A record that answers the quoted
  // question right after it keeps the full text: the answer may share no words with the question.
  const sentence=normalizeRecallText(o.query).replace(/[?？]+$/,'').trim(),quoted=/[?？]\s*$/.test(o.query.trim())&&sentence.length>=12?sentence:'';
  const answered=(text:string)=>{if(!quoted)return false;const t=normalizeRecallText(text),i=t.indexOf(quoted);return i>=0&&/(?:答|答案|结论|answer)\s*[:：]/i.test(t.slice(i+quoted.length,i+quoted.length+40));};
  const rankText=(text:string)=>quoted&&!answered(text)?normalizeRecallText(text).replaceAll(quoted,' '):normalizeRecallText(text);
  type Hit={kind:string;id:string;topic:string;type:string;summary:string;score:number;source:ReturnType<typeof sourceReference>;occurred_at:string|null;recorded_at:string|null;evidence:string;stance:string;vault_synced:boolean|null;indexed_at:string|null;conflict:boolean;revision?:number;source_refs?:string[];context?:string;context_source?:ReturnType<typeof sourceReference>};
  const hits:Hit[]=[],rankingText:string[]=[];
  stage='heads_sql';
  const heads=memory.results.length?await readStage('heads_sql',()=>db.prepare(`SELECT m.topic,m.type,COUNT(*) AS n FROM personal_memory m WHERE m.vault=? AND ${memoryCurrent} GROUP BY m.topic,m.type`).bind(env.WEBDAV_ROOT,at,at,at).all<{topic:string;type:string;n:number}>()):{results:[]};
  mark('heads_sql',heads.results.length);
  stage='score_candidates';
  for(const r of memory.results.slice(0,candidateLimit)){
    const v=publicMemory(r),cues=(v.cues||[]).join(' '),base=scoreText(v.summary+' '+v.context+' '+cues,v.topic);if(!base)continue;
    // A memory's topic is an ASCII slug, so unlike a note it has no title a Chinese question can match.
    // Cues take that role and are counted like title grams, but only for content grams and only when
    // at least two agree: a single shared gram or question phrasing must not lift an unrelated memory.
    const cueText=normalizeRecallText(cues),cueGrams=cueText?cueTerms.filter(gram=>cueText.includes(gram)).length:0;
    const score=base+scoreText(v.summary,v.topic)+(cueGrams>=2?cueGrams*12:0);
    const lines=renderMemory(r).replace(/\r\n?/g,'\n').split('\n'),line=lines.indexOf('## Summary')+3;
    const conflicting=heads.results.find(h=>h.topic===v.topic&&h.type===v.type);
    const contextLine=lines.indexOf('## Context',line)+3;
    rankingText.push(v.topic+' '+v.summary+' '+v.context+' '+cues);
    hits.push({kind:'memory',id:v.memory_id,topic:v.topic,type:v.type,summary:v.summary,score,source:sourceReference(v.path,line,line),occurred_at:v.occurred_at,recorded_at:v.recorded_at,evidence:v.evidence,stance:v.stance,vault_synced:v.vault_synced,indexed_at:null,conflict:(conflicting?.n||0)>1,revision:v.revision,source_refs:v.source_refs,
      ...(o.detail==='context'?{context:v.context,...(v.context?{context_source:sourceReference(v.path,contextLine,contextLine+v.context.replace(/\r\n?/g,'\n').split('\n').length-1)}:{})}:{})});
  }
  for(const r of activity.results.slice(0,candidateLimit)){const v=JSON.parse(r.payload),title=r.project+' '+v.task_name+' '+v.project_name+' '+(Array.isArray(v.aliases)?v.aliases.join(' '):''),head=normalizeRecallText(title),body=v.summary+' '+v.details;
    // The quote rule only demotes: a record matched solely through the quoted question stays, ranked last.
    const base=scoreText.normalized(rankText(body),head)||(quoted&&scoreText.normalized(normalizeRecallText(body),head)?1:0);if(!base)continue;
    const score=base+scoreText.normalized(rankText(v.summary),head);
    // Activity renderer places summary after the progress heading; correction adds one metadata line.
    const lines=renderEvent(v,r.recorded_at).split('\n'),line=lines.indexOf('## 进展')+3;
    rankingText.push(title+' '+v.summary+' '+v.details);
    hits.push({kind:'activity',id:r.event_id,topic:r.project,type:'activity',summary:v.summary,score,source:sourceReference(activityPath(r.event_id),line,line),occurred_at:r.occurred_at,recorded_at:r.recorded_at,evidence:v.evidence,stance:v.status,vault_synced:!!r.vault_synced,indexed_at:null,conflict:false,source_refs:v.sources});}
  for(const r of episode.results.slice(0,candidateLimit)){
    const v=JSON.parse(r.payload) as Episode, title=v.title+' '+v.context+' '+v.tags.join(' '), evidence=JSON.parse(r.evidence_payload) as Array<{evidence_id:string;content:string}>;
    const body=[v.title,v.context,...v.events,...v.thoughts,...v.emotions,...v.open_questions,...v.changes,...v.decisions.map(d=>d.text),...evidence.map(item=>item.content)].join(' ');
    const base=scoreText(body,title);
    if(!base)continue;
    const path=episodeRecordPath(v,r.revision);
    rankingText.push(title+' '+body);
    hits.push({kind:'episode',id:`${v.episode_id}:r${r.revision}`,topic:v.tags[0]||'episode',type:'episode',summary:v.title,score:base,source:sourceReference(path,1,1),occurred_at:r.period_start+'T00:00:00.000Z',recorded_at:r.recorded_at,evidence:'derived',stance:v.status,vault_synced:!!r.vault_synced,indexed_at:null,conflict:false,source_refs:evidence.map(item=>item.evidence_id),revision:r.revision,context:v.context});
  }
  const noteHeads=notes.results.map(n=>normalizeRecallText(n.path));
  const titleGrams=terms.grams.map(term=>({term,weight:100/(1+noteHeads.filter(head=>head.includes(term)).length)}));
  for(const [i,n] of notes.results.slice(0,candidateLimit).entries()){
    const body=normalizeRecallText(n.preview+'\n'+n.matched);
    const base=scoreText.normalized(body,noteHeads[i]);if(!base)continue;
    // Rare title/entity grams distinguish a destination or subject from broad diary coverage.
    const score=base+titleGrams.reduce((sum,g)=>sum+(noteHeads[i].includes(g.term)?g.weight:0),0);
    rankingText.push(noteHeads[i]+' '+body);
    hits.push({kind:'note',id:n.path,topic:n.path,type:'note',summary:'',score,source:sourceReference(n.path,1,1),occurred_at:n.modified,recorded_at:null,evidence:'source_note',stance:'unclassified',vault_synced:null,indexed_at:n.indexed_at,conflict:false});
  }
  mark('score_candidates',hits.length);
  const rarity=evidenceRarity(terms,rankingText);
  const rankedNotes=hits.flatMap((hit,i)=>hit.kind==='note'?[{hit,rank:hit.score+rarity[i]}]:[])
    .sort((a,b)=>b.rank-a.rank||a.hit.id.localeCompare(b.hit.id)).map(v=>v.hit);
  hits.sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
  // Reorder note slots only: body evidence must not displace submitted Memory/Activity.
  let noteRank=0;
  for(let i=0;i<hits.length;i++)if(hits[i].kind==='note')hits[i]=rankedNotes[noteRank++];
  const seen=new Set<string>();
  // Capture already deduplicates identical personal evidence. Distinct immutable memories
  // may share a summary while retaining different situations or revisions.
  const unique=hits.filter(h=>{const key=JSON.stringify((h.kind==='memory'||h.kind==='episode')?[h.kind,h.id]:[h.kind,h.topic,h.summary]);if(seen.has(key))return false;seen.add(key);return true;});
  mark('sort_dedup',unique.length);
  // Why questions need nearby rationale; fact lookups retain whole-document candidate ranking.
  const explanation=/为什么|为何|理由|原因|\bwhy\b/i.test(o.query);
  const selected=execution.retainCandidates||explanation?unique:unique.slice(0,o.limit),paths=selected.filter(h=>h.kind==='note').map(h=>h.id);
  let sourceChanged=false;
  if(paths.length){
    stage='excerpt_sql';
    const versions=selected.filter(h=>h.kind==='note').map(h=>({path:h.id,indexed_at:h.indexed_at}));
    const excerpts=await readStage('excerpt_sql',()=>db.prepare(`WITH normalized AS MATERIALIZED (
      SELECT notes.path,replace(replace(notes.content,char(13)||char(10),char(10)),char(13),char(10)) AS text
      FROM json_each(?) v JOIN notes ON notes.path=json_extract(v.value,'$.path') AND notes.indexed_at=json_extract(v.value,'$.indexed_at')
      WHERE (SELECT value FROM index_meta WHERE key='root')=?
      ), located AS MATERIALIZED (
      SELECT path,text,
      COALESCE((WITH folded_quote AS MATERIALIZED (SELECT lower(normalized.text) AS body,lower(normalized.path) AS head)
        SELECT location FROM (SELECT instr(folded_quote.body,json_extract(value,'$.term')) AS location,
        CASE WHEN instr(folded_quote.head,json_extract(value,'$.term'))>0 THEN 1 ELSE 0 END AS in_title,
        json_extract(value,'$.weight') AS weight,length(json_extract(value,'$.term')) AS size FROM folded_quote CROSS JOIN json_each(?) WHERE instr(folded_quote.body,json_extract(value,'$.term'))>0)
        ORDER BY in_title DESC,weight DESC,size DESC LIMIT 1),1+length(text)-length(ltrim(text,char(10)||char(9)||' '))) AS pos
      FROM normalized)
      SELECT path,1+length(substr(text,1,pos-1))-length(replace(substr(text,1,pos-1),char(10),'')) AS line,
        substr(substr(text,pos,${recallLimits.excerptChars}),1,CASE WHEN instr(substr(text,pos,${recallLimits.excerptChars}),char(10))>0 THEN instr(substr(text,pos,${recallLimits.excerptChars}),char(10))-1 ELSE ${recallLimits.excerptChars} END) AS excerpt,
        ${explanation?`substr(text,pos,${recallLimits.excerptChars})`:"''"} AS ranking_text FROM located`)
      .bind(JSON.stringify(versions),env.WEBDAV_ROOT,JSON.stringify(tokens)).all<{path:string;line:number;excerpt:string;ranking_text:string}>());
    const usable=excerpts.results.flatMap(row=>{
      if(!explanation)return row.excerpt.trim()?[row]:[];
      const statements=statementLines(row.ranking_text,o.query),first=statements[0];
      return first?[{...row,line:row.line+first.offset,excerpt:first.raw,ranking_text:statements.map(s=>s.text).join(' ')}]:[];
    });
    const quoted:{hit:Hit;text:string}[]=[];
    for(const row of usable){const hit=selected.find(h=>h.kind==='note'&&h.id===row.path)!;hit.summary=row.excerpt;hit.source=sourceReference(row.path,row.line,row.line);if(explanation)quoted.push({hit,text:normalizeRecallText(row.ranking_text)});}
    const read=new Set(usable.map(r=>r.path));
    for(let i=selected.length-1;i>=0;i--)if(selected[i].kind==='note'&&!read.has(selected[i].id)){selected.splice(i,1);sourceChanged=true;}
    if(explanation){
      const quoteRarity=evidenceRarity(terms,quoted.map(q=>q.hit.id+' '+q.text));
      const ranked=quoted.map((q,i)=>({hit:q.hit,rank:scoreText.normalized(q.text,normalizeRecallText(q.hit.id))+quoteRarity[i]}))
        .sort((a,b)=>b.rank-a.rank||a.hit.id.localeCompare(b.hit.id)).map(q=>q.hit);
      let position=0;
      for(let i=0;i<selected.length;i++)if(selected[i].kind==='note')selected[i]=ranked[position++];
    }
  }
  mark('excerpt_sql',paths.length);
  stage='view_conflicts_sql';
  const viewConflicts=await readStage('view_conflicts_sql',()=>db.prepare("SELECT topic,sync_error FROM memory_views WHERE vault=? AND sync_error IS NOT NULL AND (?='[]' OR topic IN (SELECT value FROM json_each(?))) LIMIT 20").bind(env.WEBDAV_ROOT,JSON.stringify(o.topics||[]),JSON.stringify(o.topics||[])).all());
  mark('view_conflicts_sql',viewConflicts.results.length);
  stage='response_assembly';
  const stale=!freshness.lastFullScanAt||Date.now()-Date.parse(freshness.lastFullScanAt)>15*60000||!freshness.sync?.complete;
  const truncation=[...(sourceChanged?['excerpt_unavailable']:[]),...(allTokens.length>tokens.length?['query_terms']:[]),...([['memory',memory.results.length],['activity',activity.results.length],['episode',episode.results.length],['notes',notes.results.length]] as const).filter(([,count])=>count===cap).map(([store])=>store)];
  const matches=execution.retainCandidates?selected:selected.slice(0,o.limit);
  return {query:o.query,...(o.focus?{focus:o.focus}:{}),mode:o.mode,detail:o.detail,as_of:at,matches,insufficient_evidence:matches.length===0,
    conflicts:unique.some(h=>h.conflict),view_conflicts:viewConflicts.results,truncation,candidate_truncated:truncation.length>0,
    freshness:{notes: freshness,notes_stale:stale,notes_root_matches:root===env.WEBDAV_ROOT,memory_activity:'Live D1 submitted records; independent of note index. Pending vault files are not live citations.'},
    coverage:'Only submitted memories/activities/Episodes with supplied evidence and indexed permitted Markdown. Unseen chats are not collected. No match is insufficient evidence, not proof of no history. Types filters select personal-memory types; topics filter stable Memory topics, Activity projects and note text/path. Notes are unclassified evidence, never automatically current facts.',
    instruction:'Attribute proposals/inferences. Conflicting heads require clarification, not silent selection. Verify indexed or edited sources with read_context; pending vault files may not exist. Timeline preserves superseded evidence. Lexical matching has limited paraphrase coverage.'};
  }catch(error){throw error instanceof ReadFailure?error:new ReadFailure(stage,error);}
}
