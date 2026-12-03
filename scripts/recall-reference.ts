import {type DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {z} from 'zod';
import {queryTerms,candidateTerms,compileRelevance} from '../src/recall-query.js';

const note=z.object({path:z.string(),preview:z.string(),matched:z.string()});
const memory=z.object({memory_id:z.string(),topic:z.string(),payload:z.string()});
const activity=z.object({event_id:z.string(),project:z.string(),payload:z.string()});
const payload=z.object({summary:z.string(),context:z.string().optional(),details:z.string().optional(),task_name:z.string().optional(),project_name:z.string().optional()});
const text=z.object({content:z.string()});

// Exhaustive quality reference only. It performs full scans and returns full note bodies.
// The two additional plans are the current retrospective probes, not gold-derived hints.
export function referenceCandidates(db:DatabaseSync,sql:string,values:SQLInputValue[],question:string){
 const kind=sql.includes('AS lexical FROM personal_memory m')?'memory':sql.includes('AS lexical FROM shared_activity a')?'activity':sql.includes('WITH candidates AS MATERIALIZED')?'note':null;
 if(!kind)return undefined;
 const tail=sql.match(/ORDER BY lexical DESC,(?:[a-z]+\.)?[a-z_]+ LIMIT (\d+)\s*$/);
 if(!tail)throw Error('Reference candidate query shape changed');
 const queries=[question,'职业 工作 简历 成果','生活 旅行 创作 选择 决定'];
 const plans=queries.map(query=>({terms:queryTerms(query),tokens:JSON.stringify(candidateTerms(queryTerms(query)).sort((a,b)=>b.weight-a.weight).slice(0,128))}));
 const plan=plans.find(p=>p.tokens===values[0]);if(!plan)throw Error('Reference encountered an unknown retrieval plan');
 const score=compileRelevance(plan.terms),limit=Number(tail[1]);
 const unbounded=sql.slice(0,tail.index).replace(/AND lexical>0/g,'AND 1').replace(/WHERE lexical>0/g,'WHERE 1');
 const rows=db.prepare(unbounded).all(...values);
 const ranked=rows.map(row=>{
  if(kind==='note'){
   const n=note.parse(row),body=text.parse(db.prepare('SELECT content FROM notes WHERE path=?').get(n.path)).content;
   return {id:n.path,score:score(body,n.path),row:{...row,preview:body,matched:''}};
  }
  if(kind==='memory'){
   const m=memory.parse(row),p=payload.parse(JSON.parse(m.payload));
   return {id:m.memory_id,score:score(p.summary+' '+(p.context||''),m.topic)+score(p.summary,m.topic),row};
  }
  const a=activity.parse(row),p=payload.parse(JSON.parse(a.payload)),title=a.project+' '+p.task_name+' '+p.project_name;
  return {id:a.event_id,score:score(p.summary+' '+(p.details||''),title)+score(p.summary,title),row};
 }).filter(r=>r.score>0).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
 return ranked.slice(0,limit).map(r=>r.row);
}
