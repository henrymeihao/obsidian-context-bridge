import {createHash} from 'node:crypto';
import {recallSchema} from '../../src/recall.ts';
import {candidateTerms} from '../../src/recall-query.ts';

export const scopeAtom=word=>'r'+createHash('sha256').update(word).digest('hex');
export function scopeWords(text){
 const lower=text.replace(/[A-Z]/g,c=>c.toLowerCase());
 return [...new Set([...lower.matchAll(/[a-z0-9]+/g)].map(m=>scopeAtom(m[0])))].sort();
}

const memoryBody="json_extract(m.payload,'$.summary')||' '||COALESCE(json_extract(m.payload,'$.context'),'')";
const activityBody="json_extract(a.payload,'$.summary')||' '||COALESCE(json_extract(a.payload,'$.details'),'')";
const activityTitle="a.project||' '||json_extract(a.payload,'$.task_name')||' '||json_extract(a.payload,'$.project_name')";
const focus=(body,title)=>`(json_array_length(json_extract(x.v,'$.focus'))=0 OR EXISTS(
 SELECT 1 FROM json_each(x.v,'$.focus') ft WHERE CASE WHEN json_extract(ft.value,'$.boundary') THEN EXISTS(
  SELECT 1 FROM recall_atoms sf JOIN recall_chunk sc ON sc.rowid=sf.rowid
  WHERE sc.doc_key=d.key AND sc.field='scope' AND sf.atoms MATCH json_extract(ft.value,'$.atom')
 ) ELSE instr(lower(${body}),json_extract(ft.value,'$.term'))>0 OR instr(lower(${title}),json_extract(ft.value,'$.term'))>0 END))`;
const range=column=>`${column}>=json_extract(x.v,'$.from') AND ${column}<=json_extract(x.v,'$.to')`;
const topics=column=>`(json_array_length(json_extract(x.v,'$.topics'))=0 OR ${column} IN (SELECT value FROM json_each(x.v,'$.topics')))`;

export function compileScope(query,options={}){
 const o=recallSchema.parse({...options,query}),at=new Date(o.as_of||Date.now()).toISOString();
 const from=o.from?new Date(o.from).toISOString():'',to=[o.to,o.as_of].filter(Boolean).map(t=>new Date(t).toISOString()).sort()[0]||'9999';
 const tokens=o.focus?.flatMap(term=>candidateTerms({exact:[term.normalize('NFKC').toLowerCase()],expanded:[],groups:[],grams:[]}))||[];
 const json=JSON.stringify({from,to,at,mode:o.mode,topics:o.topics||[],types:o.types||[],focus:tokens.map(t=>({...t,atom:t.boundary?scopeAtom(t.term):''}))});
 const current="json_extract(x.v,'$.mode')='current'",time="json_extract(x.v,'$.at')";
 const predicate=`CASE d.kind
 WHEN 'memory' THEN EXISTS(SELECT 1 FROM personal_memory m WHERE m.vault=d.root AND m.memory_id=d.id AND m.fingerprint=d.source_version
  AND ${range('m.occurred_at')} AND ${topics('m.topic')}
  AND (json_array_length(json_extract(x.v,'$.types'))=0 OR m.type IN (SELECT value FROM json_each(x.v,'$.types')))
  AND (NOT (${current}) OR (json_extract(m.payload,'$.valid_from')<=${time}
   AND (json_extract(m.payload,'$.valid_until') IS NULL OR json_extract(m.payload,'$.valid_until')>${time})
   AND NOT EXISTS(SELECT 1 FROM personal_memory c WHERE c.vault=m.vault AND c.supersedes=m.memory_id AND json_extract(c.payload,'$.valid_from')<=${time})))
  AND ${focus(memoryBody,'m.topic')})
 WHEN 'activity' THEN json_array_length(json_extract(x.v,'$.types'))=0 AND EXISTS(SELECT 1 FROM shared_activity a WHERE a.vault=d.root AND a.event_id=d.id AND a.fingerprint=d.source_version
  AND ${range('a.occurred_at')} AND ${topics('a.project')}
  AND (NOT (${current}) OR (a.occurred_at<=${time}
   AND NOT EXISTS(SELECT 1 FROM shared_activity c WHERE c.vault=a.vault AND json_extract(c.payload,'$.supersedes')=a.event_id AND c.occurred_at<=${time})
   AND NOT EXISTS(SELECT 1 FROM shared_activity n WHERE n.vault=a.vault AND n.project=a.project AND n.task_id=a.task_id AND n.occurred_at<=${time}
    AND json_extract(n.payload,'$.evidence') IN ('user_statement','observed_action') AND (n.occurred_at>a.occurred_at OR (n.occurred_at=a.occurred_at AND n.event_id>a.event_id)))))
  AND ${focus(activityBody,activityTitle)})
 WHEN 'note' THEN json_array_length(json_extract(x.v,'$.types'))=0 AND d.root=(SELECT value FROM index_meta WHERE key='root')
  AND EXISTS(SELECT 1 FROM notes n WHERE n.path=d.id AND n.indexed_at=d.source_version
   AND ${range("COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',n.modified),n.indexed_at)")}
   AND (json_array_length(json_extract(x.v,'$.topics'))=0 OR EXISTS(SELECT 1 FROM json_each(x.v,'$.topics') t WHERE instr(lower(n.path),t.value)>0 OR instr(lower(n.content),t.value)>0))
   AND ${focus('n.content','n.path')}) ELSE 0 END`;
 return {json,predicate};
}
