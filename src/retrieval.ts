import {z} from 'zod';
import {allocate,dimensions,representative} from './compound.js';
import {recallMemory,recallSchema,recallLimits,type RecallOptions,type RecallExecution} from './recall.js';
import {getActivityContext,activityPath} from './activity.js';
import {readNote,safeParts} from './read.js';
import {type SearchEnv} from './search.js';
import {queryTerms,candidateTerms,normalizeRecallText,compileRelevance,contentGrams} from './recall-query.js';
import {readStage} from './read-diagnostics.js';
import {automatic,semanticSupplement,type SemanticEnv} from './semantic-lite.js';
import {generatedMirrorSql} from './mirrors.js';

export const retrievalSchema=z.object({...recallSchema.shape,mode:z.enum(['current','timeline']).optional(),detail:z.enum(['summary','context']).optional(),strategy:z.enum(['auto','lexical']).default('auto'),
 semantic_budget_bytes:z.number().int().min(0).max(2048).optional().describe('Separate byte cap for one supplementary record outside matches. Set 0 to opt out. With owner-enabled automatic ranking, eligible questions and filtered Memory or project Activity summaries may be sent to Cloudflare Workers AI. Never include sensitive or third-party information.')}).strict()
 .refine(v=>!v.from||!v.to||Date.parse(v.from)<=Date.parse(v.to),'Invalid time range');
export type RetrievalOptions=z.input<typeof retrievalSchema>;
type Result=Awaited<ReturnType<typeof recallMemory>>;
type Hit=Result['matches'][number];
type Step={route:string;query?:string;project?:string;path?:string;matches?:number;truncation?:string[];error?:string};
const aliases=[
 {when:/简历|履历|\bresume\b|\bcv\b/i,words:['简历','resume','cv']},
 {when:/投资|\binvest(?:ment)?\b/i,words:['投资','invest','investment']},
 {when:/(?:量化|性能|项目).*(?:成果|结果|指标)|(?:成果|结果|指标).*(?:量化|性能|项目)/i,words:['简历','履历','月度回顾','resume']},
];
const backup=/(?:^|\/)(?:work|backups?|[^/]*备份[^/]*)(?:\/|$)/i;
const historical=/历史|归档|迁移|旧版|草案|draft/i;
function containsEntity(question:string,entity:string){
 const q=normalizeRecallText(question),e=normalizeRecallText(entity);
 if(e.length<3&&!/[\p{Script=Han}]{2}/u.test(e))return false;
 if(/[\p{Script=Han}]/u.test(e))return q.includes(e);
 const variants=[e,e.replace(/\s+/g,'')];
 return variants.some(v=>new RegExp(`(?<![a-z0-9])${v.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/ /g,'[\\s_-]+')}(?![a-z0-9])`,'i').test(q));
}
// Owners name long projects by initials ("OCB" for obsidian-context-bridge). Three words minimum:
// a two-letter initialism collides with ordinary words.
function initialism(entity:string){
 const words=normalizeRecallText(entity).split(/[\s_-]+/).filter(Boolean);
 return words.length>=3&&words.every(w=>/^[a-z]/.test(w))?words.map(w=>w[0]).join(''):'';
}
function parseAliases(value:string|null){
 if(!value)return [];
 try{
  const parsed:unknown=JSON.parse(value);
  return Array.isArray(parsed)?parsed.filter((item):item is string=>typeof item==='string'):[];
 }catch{return [];}
}
function namesProject(question:string,project:{project:string;name:string;aliases:string[]}){
 return [project.project,project.name,...project.aliases].some(e=>containsEntity(question,e)||!!initialism(e)&&containsEntity(question,initialism(e)));
}
function matchesProjectInitialism(question:string,project:{project:string}){
 const id=initialism(project.project);
 return !!id&&containsEntity(question,id);
}
function focusFor(project:{project:string;name:string;aliases:string[]}){
 return [...new Set([project.project,project.project.replace(/[-_]/g,' '),project.project.replace(/[-_]/g,''),project.name,...project.aliases,initialism(project.project)])].filter(s=>s.length>=2&&s.length<=80).slice(0,8);
}

// Deterministic server-side orchestration, not an LLM planner or a semantic index.
// Every request has at most 3 recall passes, 2 live reads and 1 Activity lookup.
export async function retrieveContext(env:SearchEnv & SemanticEnv,raw:RetrievalOptions,fetcher:typeof fetch=fetch,onCandidates?:RecallExecution['onCandidates']){
 const o=retrievalSchema.parse(raw),{strategy,semantic_budget_bytes,...options}=o;
 const budget=semantic_budget_bytes??(automatic(env)?1024:0);
 if(strategy==='lexical')return {...await recallMemory(env,options),routing:{strategy:'lexical',intent:'explicit',steps:[],gaps:[]}};
 const db=env.SEARCH_DB;if(!db)throw Error('Note full-text index is not configured.');
 const q=o.query,steps:Step[]=[],gaps:string[]=[];
 const verifications:{path:string;fetched_at:string;etag:string|null;startLine:number;endLine:number}[]=[];
 const eventEvidence=/上线后.*(?:验证|验收|覆盖)|最近.*(?:检查|升级|验证|验收)|(?:迁移|部署|发布).*(?:上线|验收|验证)/i.test(q);
 const explicitHistory=raw.mode==='timeline'||eventEvidence||/之前|以前|上次|曾经|当年|从前|最初|当初|过去|为什么|当时|理由|判断|是否.*(?:还|需要)|还需要.*(?:人工|审查|复核)|人工.*(?:参与|复核|审查)|观点.*变化|怎么.*改变|should.*(?:human|review)|human.*review|why|used to|previously|originally|last time/i.test(q);
 const ownerChoice=/(?:我|我们).*(?:打算|选择|决定|计划).*(?:还是|而不是)|should i.*(?:or|instead)/i.test(q);
 const retrospective=/(?:20\d{2}|今年|去年|年度|这一年|过去一年|近一年).*(?:变化|回顾|成长|总结)|annual|year.*(?:change|review)/i.test(q)
  ||/职业|工作|career|work/i.test(q)&&/生活|人生|life/i.test(q)&&/反思|复盘|回顾|重心.*变化|reflect|priorit.*chang/i.test(q);
 const output=/素材|原话|写过|写(?:一篇|文章)|source material|quotes|writing/i.test(q);
 const status=/下一步|进展|做到哪|还(?:缺|没)|继续|接着|目前|现在|next step|status|resume work/i.test(q);
 const preference=/偏好|喜欢|以后.*(?:规划|安排)|优先.*而不是|旅行.*(?:优先|规划)|what should you prioritize.*travel/i.test(q);
 const source=/简历|履历|手册|宪法|投资.*(?:规则|纪律|原则)|量化.*(?:成果|结果|指标)|(?:成果|结果|指标).*量化|性能.*(?:成果|结果|指标)|(?:成果|结果|指标).*性能|\.md\b|\bresume\b|\bhandbook\b/i.test(q);
 const intent=retrospective?'retrospective':explicitHistory?'decision-history':ownerChoice?'decision-recall':output?'output-material':source?'current-source':preference?'preference-recall':status?'project-continuation':'discovery';
 const effective:RecallOptions={...options,...(explicitHistory&&raw.mode===undefined&&!o.as_of?{mode:'timeline' as const}:{}),...((explicitHistory||retrospective)&&raw.detail===undefined?{detail:'context' as const}:{})};
 // Select evidence lanes from a bounded pool, then apply the caller's final limit.
 const candidateExecution:RecallExecution={retainCandidates:true,noteReads:new Map(),onCandidates};
 const baseline=await recallMemory(env,effective,candidateExecution);steps.push({route:'lexical',query:q,matches:baseline.matches.length,truncation:baseline.truncation});
 const bundles:Hit[][]=[],live:Hit[]=[],strongLive=new Set<string>();
 let anyTruncated=baseline.candidate_truncated;
 let activity:Awaited<ReturnType<typeof getActivityContext>>|undefined;
 const catalogUntil=[o.to,o.as_of,new Date().toISOString()].filter((s):s is string=>!!s).map(s=>new Date(s).toISOString()).sort()[0];
 const projectsRaw=o.types?.length?{results:[]}:await readStage('project_catalog_sql',()=>db.prepare(`SELECT project,json_extract(payload,'$.project_name') AS name,json_extract(payload,'$.aliases') AS aliases,MAX(occurred_at) AS latest FROM shared_activity WHERE vault=? AND occurred_at>=? AND occurred_at<=? GROUP BY project ORDER BY latest DESC LIMIT 201`).bind(env.WEBDAV_ROOT,o.from?new Date(o.from).toISOString():'',catalogUntil).all<{project:string;name:string;aliases:string|null;latest:string}>());
 const projects={results:projectsRaw.results.map(project=>({...project,aliases:parseAliases(project.aliases)}))};
 if(projects.results.length>200)gaps.push('Project discovery was capped at the 200 most recent projects.');
 const named=projects.results.slice(0,200).filter(p=>namesProject(q,p));
 const initialismMatches=named.filter(p=>matchesProjectInitialism(q,p));
 const resolvedNamed=initialismMatches.length===1
  ?[...initialismMatches,...named.filter(p=>p!==initialismMatches[0]&&normalizeRecallText(p.name||p.project)===normalizeRecallText(initialismMatches[0].name||initialismMatches[0].project))]
  :named;
 const eligible=resolvedNamed.filter(p=>!o.topics?.length||o.topics.includes(p.project));
 // A renamed project keeps its old ID, so one subject can span IDs; identical names are one subject.
 const sameSubject=eligible.length>1&&new Set(eligible.map(p=>normalizeRecallText(p.name||p.project))).size===1;
 const subject=eligible.length===1||sameSubject?[...eligible].sort((a,b)=>Number(matchesProjectInitialism(q,b))-Number(matchesProjectInitialism(q,a))):[],subjectFocus=[...new Set(subject.flatMap(focusFor))].slice(0,8);
 if(resolvedNamed.length>1&&!sameSubject)gaps.push('Multiple projects were named; no single current project was silently selected.');
 if(sameSubject)gaps.push('Projects sharing one name were treated as one subject; Activity context reads the most recent of them.');
 const follow=async(probe:RecallOptions,route:string,execution:RecallExecution=candidateExecution)=>{
  const r=await recallMemory(env,{...effective,...probe,limit:o.limit},execution);
  bundles.push(r.matches);anyTruncated ||= r.candidate_truncated;steps.push({route,query:probe.query,matches:r.matches.length,truncation:r.truncation});return r;
 };
 const parts=!subject.length&&!retrospective&&!eventEvidence&&!ownerChoice&&!o.focus?.length&&!o.topics?.length&&!o.types?.length&&o.limit>=2?dimensions(q):undefined;
 const picks:Hit[]=[];
 // An explicit focus/type/topic/time scope is never broadened by a route.
 if(parts){
  const groups:{hits:Hit[];step:Step}[]=[];
  const allowEarlier=raw.mode===undefined&&!o.as_of&&!o.from&&!o.to;
  for(const part of parts){
   const result=await recallMemory(env,{...effective,query:part},{...candidateExecution,recordsOnly:true,...(allowEarlier?{taskHistory:true}:{})});
   const step:Step={route:'dimension',query:part,matches:result.matches.length,truncation:result.truncation};
   groups.push({hits:result.matches,step});
   anyTruncated ||= result.candidate_truncated;
   steps.push(step);
  }
  // Merge by source, preferring the current dimension's local score on ties.
  const records=baseline.matches.filter(h=>h.kind!=='note');
  const shared=[...records,...groups.flatMap(g=>g.hits)];
  for(const [i,part] of parts.entries()){
   const pool=[...new Map([...shared,...groups[i].hits].map(h=>[h.source.path,h])).values()];
   const hit=representative(part,pool);
   if(hit){
    const same=picks.find(h=>h.kind==='activity'&&hit.kind==='activity'&&h.topic===hit.topic&&normalizeRecallText(h.summary)===normalizeRecallText(hit.summary));
    if(!same)picks.push(hit);
    groups[i].step.path=(same??hit).source.path;
   }
   else gaps.push('No representative record selected for: '+part);
  }
  if(allowEarlier)gaps.push('Dimension evidence can include earlier events. Check dates before interpreting status.');
 }else if(subject.length&&!o.types?.length&&!retrospective&&intent!=='preference-recall'){
  const project=subject[0];
  if(initialismMatches.length===1&&subject.length>1&&!o.topics?.length){
    for(const namedProject of subject){
    await follow({query:`${q} ${namedProject.project} ${namedProject.name}`,topics:[namedProject.project],focus:o.focus||subjectFocus},namedProject===project?'project-entity':'legacy-project-entity',{...candidateExecution,candidateLimit:recallLimits.candidatesPerStore});
   }
  }else await follow({query:q,focus:o.focus||subjectFocus},'project-entity',{...candidateExecution,candidateLimit:recallLimits.candidatesPerStore});
  if(intent==='project-continuation'&&!o.focus?.length&&!o.from&&!o.to&&!o.as_of&&(o.mode??'current')==='current'){
   activity=await getActivityContext(env,{project:project.project,days:90,limit:6});
   steps.push({route:'live-activity',project:project.project,matches:activity.tasks.length});
   gaps.push('Activity describes submitted task evidence; a completed task is not whole-project completion.');
  }
  if(intent==='project-continuation'&&o.focus?.length)gaps.push('Explicit focus was preserved; the unfiltered Activity snapshot was skipped.');
 }else if(retrospective&&!o.focus?.length&&!o.topics?.length&&!o.types?.length){
  await follow({query:'职业 工作 简历 成果'},'retrospective-work');
  await follow({query:'生活 旅行 创作 选择 决定'},'retrospective-life');
  gaps.push('Retrospective probes are dimensions to inspect, not proof of full-year coverage. Source modification dates do not establish when an experience occurred.');
 }else if(explicitHistory&&raw.mode===undefined&&!o.as_of){
  // Preserve the original question and constraints, compare retained history with current heads.
  await follow({query:q,mode:'current'},'current-vs-history');
 }else if(intent==='preference-recall'&&!o.types?.length){
  // Preference questions should prefer the owner's explicitly captured preference memories,
  // rather than broad diary/travel-plan notes that happen to share generic travel terms.
  await follow({query:q,types:['preference']},'preference-memory');
 }
 // Current mode returns only the latest event of each task, so a question about an earlier result
 // of the same task could never reach its record. An earlier event joins as its own lane only when
 // it matches the question better than every visible event. Status questions keep the latest state;
 // an explicit mode, type filter or time boundary is never broadened; corrected records stay excluded.
 let earlier:Hit[]=[];
 if(!parts&&raw.mode===undefined&&!explicitHistory&&!retrospective&&!o.as_of&&!o.types?.length&&intent!=='project-continuation'&&!o.from&&!o.to){
  const r=await recallMemory(env,{...effective,limit:o.limit},{...candidateExecution,taskHistory:true});
  const visible=[baseline.matches,...bundles].flat(),known=new Set(visible.map(hit=>hit.kind+':'+hit.id));
  const best=Math.max(0,...visible.filter(hit=>hit.kind==='activity').map(hit=>hit.score));
  earlier=r.matches.filter(hit=>hit.kind==='activity'&&!known.has(hit.kind+':'+hit.id)&&hit.score>best).slice(0,1);
  anyTruncated ||= r.candidate_truncated;steps.push({route:'earlier-task-events',query:q,matches:earlier.length,truncation:r.truncation});
  if(earlier.length)gaps.push('Earlier events of a task were included as evidence; they may not describe the latest state of that task.');
 }
 const historicalBoundary=!!o.as_of||!!o.to&&Date.parse(o.to)<Date.now();
 if(historicalBoundary)gaps.push('Current live source reads were skipped for a historical time boundary; historical source versions are not reconstructed.');
 if(!o.types?.length&&!retrospective&&!historicalBoundary){
  const freshness=baseline.freshness.notes;
  if(freshness.root===env.WEBDAV_ROOT){
   const titleQuery=q.replace(/我以前|我过去|我们|我的|为什么|是什么|什么|怎么|哪些|下一步|当初|当时|找一下|帮我|请|关于|这个项目|这篇文章|目前|现在|以前|记录|做到哪里|做到哪|还缺|还没|出发前|要做/g,' ').replace(/\b(?:status|next steps?|current|why)\b/gi,' ').trim()||q;
   // File names are matched on the question's own phrasing; dictionary words would match folder names.
   const terms=queryTerms(titleQuery,{words:false}),extra=aliases.filter(a=>a.when.test(q)).flatMap(a=>a.words);
   const tokens=candidateTerms({...terms,exact:[...terms.exact,...extra]}).sort((a,b)=>b.weight-a.weight).slice(0,80);
   const focus=candidateTerms({exact:(o.focus||[]).map(s=>s.normalize('NFKC').toLowerCase()),expanded:[],groups:[],grams:[]});
   const noteLowerExpr="CASE WHEN notes.lower_content='' THEN lower(notes.content) ELSE notes.lower_content END";
   const focusMatch=(column:string,lowered=false)=>{const text=lowered?column:`lower(${column})`;return `(CASE WHEN json_extract(value,'$.boundary') THEN (' '||${text}||' ') GLOB ('*[^a-z0-9]'||json_extract(value,'$.term')||'[^a-z0-9]*') ELSE instr(${text},json_extract(value,'$.term'))>0 END)`;};
   const hasFilenameTime=!!o.from||!!o.to;
   const filenameTimeSql=hasFilenameTime?` AND COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',modified),indexed_at)>=? AND COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',modified),indexed_at)<=?`:'';
   const filenameTimeParams=hasFilenameTime?[o.from?new Date(o.from).toISOString():'',o.to?new Date(o.to).toISOString():'9999']:[];
   const rows=await readStage('filename_sql',()=>db.prepare(`WITH filename_candidates AS MATERIALIZED (
    SELECT path,modified,indexed_at,bytes,
    (WITH folded_path AS MATERIALIZED (SELECT lower(notes.path) AS head)
     SELECT COALESCE(SUM(json_extract(value,'$.weight')),0) FROM folded_path CROSS JOIN json_each(?) WHERE instr(folded_path.head,json_extract(value,'$.term'))>0) AS lexical
    FROM notes
    WHERE NOT ${generatedMirrorSql('notes.path')}
    AND (?='[]' OR EXISTS(SELECT 1 FROM json_each(?) WHERE ${focusMatch('notes.path')} OR ${focusMatch(noteLowerExpr,true)}))
    AND (?='[]' OR EXISTS(SELECT 1 FROM json_each(?) WHERE instr(lower(notes.path),value)>0 OR instr(${noteLowerExpr},value)>0))${filenameTimeSql}
    ) SELECT path,modified,indexed_at,bytes,lexical FROM filename_candidates WHERE lexical>0 ORDER BY lexical DESC,path LIMIT 33`).bind(JSON.stringify(tokens),JSON.stringify(focus),JSON.stringify(focus),JSON.stringify(o.topics||[]),JSON.stringify(o.topics||[]),...filenameTimeParams).all<{path:string;modified:string|null;indexed_at:string;lexical:number;bytes:number}>());
   if(rows.results.length>32)anyTruncated=true;
   const score=compileRelevance(terms);
   // A live read takes its own result slot only when the file name itself covers the question.
   const nameTerms=[...contentGrams(terms),...terms.exact.filter(t=>/^[a-z][a-z0-9]{2,}$/.test(t))];
   const namesQuestion=(path:string)=>{const name=normalizeRecallText(path.split('/').at(-1)!.replace(/\.md$/i,''));return nameTerms.filter(t=>/^[a-z0-9]+$/.test(t)?new RegExp(`(?<![a-z0-9])${t}(?![a-z0-9])`).test(name):name.includes(t)).length>=3;};
   const candidates=rows.results.slice(0,32).map(r=>{
    const base=r.path.split('/').at(-1)!.replace(/\.md$/i,'');
    const exactAlias=extra.some(a=>normalizeRecallText(base)===a);
    const current=(intent==='current-source'||intent==='project-continuation');
    const planning=current&&/成果|量化|贡献|结果|achievements|metrics/i.test(q)&&/规划|计划|待办|需要积累|建议|分析|草案|plan|draft/i.test(r.path);
    return {...r,rank:score('',r.path)+r.lexical+(exactAlias?200:0)-(backup.test(r.path)?1000:0)-(current&&historical.test(r.path)?300:0)-(planning?180:0)};
   }).sort((a,b)=>b.rank-a.rank||a.path.localeCompare(b.path));
   steps.push({route:'filename-discovery',query:q,matches:candidates.length,truncation:rows.results.length>32?['filename']:[]});
   // For unconstrained project continuation only live-read notes naming the resolved entity.
   const asciiEntities=[...titleQuery.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[-_ ][A-Za-z0-9]+){0,3}/g)].map(m=>m[0].trim()).filter(s=>s.length>=3&&! /^(?:next step|current status|resume work|status|why|writing)$/i.test(s));
   const selected=candidates.filter(r=>!backup.test(r.path)
    &&(!subject.length||intent==='current-source'||intent==='output-material'||subjectFocus.some(e=>containsEntity(r.path,e)))
    &&(eligible.length||intent!=='project-continuation'||!asciiEntities.length||asciiEntities.some(e=>containsEntity(r.path,e)))).slice(0,2);
   for(const row of selected){
    if(row.bytes>256*1024){gaps.push(`Automatic live read skipped for oversized source; indexed evidence retained: ${row.path}`);continue;}
    try{
     safeParts(row.path);const read=await readNote(env,row.path,fetcher,{length:2400,maxBytes:256*1024});
     if(!read.text.trim())continue;
     const liveText=(row.path+' '+read.text).normalize('NFKC').toLowerCase();
     const literal=(term:string)=>/^[a-z][a-z0-9]*$/.test(term)?new RegExp(`(?<![a-z0-9])${term}(?![a-z0-9])`).test(liveText):liveText.includes(term);
     if(o.focus?.length&&!o.focus.some(s=>literal(s.normalize('NFKC').toLowerCase()))){gaps.push(`Live excerpt did not verify the requested focus: ${row.path}`);continue;}
     if(o.topics?.length&&!o.topics.some(s=>liveText.includes(s))){gaps.push(`Live excerpt did not verify the requested topic: ${row.path}`);continue;}
     if(namesQuestion(row.path))strongLive.add(row.path);
     live.push({kind:'note',id:row.path,topic:row.path,type:'note',summary:read.text,score:row.rank,source:read.source,occurred_at:row.modified,recorded_at:null,evidence:'source_note',stance:'unclassified',vault_synced:null,indexed_at:row.indexed_at,conflict:false});
     steps.push({route:'live-source',path:row.path,matches:1});
     verifications.push({path:row.path,fetched_at:read.fetchedAt,etag:read.etag,startLine:read.startLine,endLine:read.endLine});
     if(read.nextOffset!==null)gaps.push(`Only a bounded source excerpt was read: ${row.path}`);
    }catch{steps.push({route:'live-source',path:row.path,error:'Live source unavailable; indexed evidence retained as unverified.'});gaps.push(`Live verification failed: ${row.path}`);}
   }
  }else gaps.push('Note discovery skipped because the index root does not match the permitted vault.');
 }
 // Rank fusion is lane-aware: verified current entries lead source questions;
 // focused project evidence leads project questions; broad discovery is a fallback.
 // A named project's own evidence leads; the unfocused lexical pass fills remaining slots.
 const supporting=explicitHistory||retrospective?(subject.length&&bundles.some(b=>b.length)?bundles:[baseline.matches,...bundles]):bundles.some(b=>b.length)?bundles:[baseline.matches];
 // Present-state questions about the owner rarely name a record; recent submitted evidence is the
 // nearest proxy for "now". Note modification times reflect vault reorganisation, so notes are excluded.
 const presentState=/现在|目前|当前|最近|近期|下一步|接下来|最新|\b(?:now|currently|recent(?:ly)?|lately|latest|next steps?)\b/i.test(q)&&!explicitHistory&&!retrospective;
 const recentFloor=Date.now()-30*864e5;
 const recent=presentState&&!subject.length&&!o.as_of&&!o.to&&!o.types?.length
  ?baseline.matches.filter(h=>h.kind!=='note'&&!!h.occurred_at&&Date.parse(h.occurred_at)>=recentFloor).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)):[];
 if(recent.length)steps.push({route:'recent-evidence',query:q,matches:recent.length});
 const ownerJudgment=/我.*(?:判断|观点|看法|认为|重视|强调|取舍)|我的.*(?:原则|观点|立场)|为什么我|为何我/i.test(q);
 const preferredKind=intent==='retrospective'||intent==='decision-history'&&ownerJudgment?'memory':ownerChoice||eventEvidence||intent==='decision-history'&&subject.length?'activity':null;
 const preferred:Hit[]=[],preferredIds=new Set<string>();
 for(const hit of supporting.flat())if(hit.kind===preferredKind&&(!subject.length||hit.kind!=='activity'||subject.some(p=>p.project===hit.topic))&&['user_statement','observed_action'].includes(hit.evidence)&&!preferredIds.has(hit.id)){
  preferredIds.add(hit.id);preferred.push(hit);
 }
 const preferredText=preferred.map(h=>normalizeRecallText(h.summary+' '+(h.context||'')+' '+h.topic));
 const identifiers=queryTerms(q).exact.filter(term=>/^[a-z][a-z0-9]*\d[a-z0-9]*$/.test(term))
  .map(term=>new RegExp(`(?<![a-z0-9])${term}(?![a-z0-9])`,'u'));
 const identifierMatches=preferredText.map(text=>identifiers.filter(pattern=>pattern.test(text)).length);
 const evidenceGrams=contentGrams(queryTerms(q)).map(term=>({term,weight:100/(1+preferredText.filter(text=>text.includes(term)).length)}));
 const preferredLane=preferred.map((hit,index)=>({hit,identifiers:identifierMatches[index],rank:evidenceGrams.reduce((sum,g)=>sum+(preferredText[index].includes(g.term)?g.weight:0),0)}))
  .sort((a,b)=>(ownerChoice?0:b.identifiers-a.identifiers||b.rank-a.rank)||b.hit.score-a.hit.score||a.hit.id.localeCompare(b.hit.id)).map(v=>v.hit);
 const lanes=intent==='current-source'||intent==='output-material'||(intent==='project-continuation'&&!eligible.length)?[live,recent,...supporting,earlier]:[...(preferredLane.length?[preferredLane]:[]),recent,...supporting,earlier,live.filter(h=>strongLive.has(h.id))];
 const fused=new Map<string,Hit>();
 // Event evidence fills the requested event set before generic notes use remaining slots.
 if(eventEvidence&&preferredKind==='activity')for(const hit of preferredLane.slice(0,o.limit))fused.set(hit.kind+':'+hit.id,hit);
 for(let rank=0;rank<o.limit;rank++)for(const lane of lanes){const hit=lane[rank];if(hit){const key=hit.kind+':'+hit.id;if(!fused.has(key))fused.set(key,live.find(h=>h.id===hit.id)||hit);}}
 const matches=allocate([...fused.values()],picks,o.limit);
 const historicalIds=effective.mode==='timeline'&&!o.focus?.length?matches.filter(hit=>hit.kind==='activity').map(hit=>hit.id):[];
 const corrections=historicalIds.length?(await readStage('activity_sql',()=>db.prepare(`
   SELECT json_extract(payload,'$.supersedes') AS original,event_id,occurred_at,
          json_extract(payload,'$.summary') AS summary,vault_synced
   FROM shared_activity WHERE vault=? AND json_extract(payload,'$.supersedes') IS NOT NULL
   AND CAST(json_extract(payload,'$.supersedes') AS TEXT) IN (SELECT value FROM json_each(?))
   AND occurred_at BETWEEN ? AND ? ORDER BY +occurred_at DESC,event_id DESC LIMIT 51
 `).bind(env.WEBDAV_ROOT,JSON.stringify(historicalIds),o.from?new Date(o.from).toISOString():'',catalogUntil)
 .all<{original:string;event_id:string;occurred_at:string;summary:string;vault_synced:number}>())).results:[];
 if(corrections.length>50)gaps.push('Correction links capped at 50.');
 const compactActivity=activity?{
  project:subject[0].project,fetched_at:activity.fetched_at,window_start:activity.window_start,
  tasks:activity.tasks.slice(0,12).map(t=>({event_id:t.event_id,task_id:t.task_id,status:t.status,evidence:t.evidence,summary:t.summary,details:t.details?.slice(0,1600),next_step:t.next_step,path:t.path,occurred_at:t.occurred_at,vault_synced:t.vault_synced})),
  recent:activity.activities.map(t=>({event_id:t.event_id,kind:t.kind,status:t.status,evidence:t.evidence,summary:t.summary,next_step:t.next_step,path:t.path,occurred_at:t.occurred_at})),
  truncated:activity.tasks.length>12||!!activity.next_cursor,pending_vault_sync:activity.pending_vault_sync,last_sync_error:activity.last_sync_error,
  coverage:activity.coverage}:undefined;
 if(compactActivity?.truncated)gaps.push('Project context was compacted; read Activity sources or paginate for full task coverage.');
 if(anyTruncated)gaps.push('At least one discovery/candidate set was capped; missing evidence is not proof of absence.');
 if(!eligible.length&&intent==='project-continuation')gaps.push('No unambiguous project ID matched the question; no project state was inferred.');
 const scopedProjects=subject.length?subject.map(p=>p.project):o.topics??[];
 const semantic:Partial<Awaited<ReturnType<typeof semanticSupplement>>> = budget&&!o.as_of&&env.SEMANTIC_LITE==='enabled'&&(!resolvedNamed.length||subject.length)
  ?await semanticSupplement({env,baseline,matches,projects:scopedProjects,budget,types:o.types,from:o.from,to:o.to}):{};
 const hasSupplement=Boolean('supplement' in semantic&&semantic.supplement);
 if(!matches.length&&!hasSupplement)gaps.push('No attributable evidence found on the attempted routes.');
 else if(!matches.length&&hasSupplement)gaps.push('Lexical routes found no direct match; one attributed semantic supplement was returned.');
 return {...baseline,...semantic,corrections:corrections.slice(0,50).map(c=>({...c,path:activityPath(c.event_id)})),query:q,matches,insufficient_evidence:matches.length===0&&!hasSupplement,candidate_truncated:anyTruncated,conflicts:baseline.conflicts||matches.some(h=>h.conflict),
  ...(compactActivity?{project_context:compactActivity}:{}),source_verifications:verifications,routing:{strategy:'auto',intent,projects:eligible.map(p=>p.project),steps,gaps:[...new Set(gaps)],limits:{recall_passes:3,live_reads:2,activity_lookups:1},planner:'Bounded rule-based routing over the question and source catalog; round-robin fusion across evidence routes, not a semantic model. Explicit filters remain in force.'}};
}
