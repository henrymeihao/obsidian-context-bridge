import {type DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {z} from 'zod';
import {queryTerms,candidateTerms,normalizeRecallText} from '../src/recall-query.js';

export const experimentMethod=z.enum(['bm25-document','bm25-passage','rrf-passage']);
type Method=z.infer<typeof experimentMethod>;
type Document={id:string;title:string;text:string};
const stop=new Set(['the','and','of','to','is','my','what','how','why','for','in','a','an','was','are']);
function atoms(text:string){
 const result:string[]=[];
 for(const word of normalizeRecallText(text).match(/[a-z0-9]+|[\p{Script=Han}]+/gu)||[]){
  if(/[\p{Script=Han}]/u.test(word)){
   for(let i=0;i<word.length-1;i++)result.push(word.slice(i,i+2));
  }else if(!stop.has(word)&&word.length>1)result.push(word);
 }
 return result;
}
function passages(text:string){
 const rows:{text:string;start:number}[]=[];
 for(let start=0;start<text.length;start+=350){
  rows.push({text:text.slice(start,start+500),start});
  if(start+500>=text.length)break;
 }
 return rows.length?rows:[{text:'',start:0}];
}

// Offline diagnostics only: full scoped corpus, no model, no gold-derived features.
export function rankDocuments(documents:Document[],query:string,method:Method){
 const tokens=[...new Set(atoms(query))];
 const corpus=documents.map(document=>({document,body:atoms(document.text),head:atoms(document.title)}));
 const average=Math.max(1,corpus.reduce((sum,row)=>sum+row.body.length,0)/Math.max(1,corpus.length));
 const idf=new Map(tokens.map(token=>{
  const count=corpus.filter(row=>row.body.includes(token)||row.head.includes(token)).length;
  return [token,Math.log(1+(corpus.length-count+0.5)/(count+0.5))];
 }));
 const score=(words:string[],lengthAverage:number)=>{
  const counts=new Map<string,number>();for(const word of words)counts.set(word,(counts.get(word)||0)+1);
  return tokens.reduce((total,token)=>{
   const frequency=counts.get(token)||0;
   return total+(idf.get(token)||0)*frequency*2.2/(frequency+1.2*(0.25+0.75*words.length/lengthAverage));
  },0);
 };
 const rows=corpus.map(row=>{
  const chunks=passages(row.document.text).map(chunk=>({...chunk,score:score(atoms(chunk.text),Math.min(250,average))}));
  chunks.sort((a,b)=>b.score-a.score||a.start-b.start);
  const best=chunks[0],title=score(row.head,12)*0.6;
  return {...row.document,documentScore:score(row.body,average)+title,passageScore:best.score+title,excerpt:best.text};
 });
 const documentRanks=new Map([...rows].sort((a,b)=>b.documentScore-a.documentScore||a.id.localeCompare(b.id)).map((row,index)=>[row.id,index+1]));
 const passageRanks=new Map([...rows].sort((a,b)=>b.passageScore-a.passageScore||a.id.localeCompare(b.id)).map((row,index)=>[row.id,index+1]));
 return rows.filter(row=>row.documentScore>0).map(row=>({...row,
  score:method==='bm25-document'?row.documentScore:method==='bm25-passage'?row.passageScore:
   1/(60+(documentRanks.get(row.id)||rows.length+1))+1/(60+(passageRanks.get(row.id)||rows.length+1)),
 })).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
}

const note=z.object({path:z.string(),preview:z.string(),matched:z.string()});
const memory=z.object({memory_id:z.string(),topic:z.string(),payload:z.string()});
const activity=z.object({event_id:z.string(),project:z.string(),payload:z.string()});
const payload=z.object({summary:z.string(),context:z.string().optional(),details:z.string().optional(),task_name:z.string().optional(),project_name:z.string().optional()});
const sourceText=z.object({content:z.string()});

export function experimentalCandidates(db:DatabaseSync,sql:string,values:SQLInputValue[],question:string,method:Method){
 const kind=sql.includes('AS lexical FROM personal_memory m')?'memory':sql.includes('AS lexical FROM shared_activity a')?'activity':sql.includes('WITH candidates AS MATERIALIZED')?'note':null;
 if(!kind)return undefined;
 const tail=sql.match(/ORDER BY lexical DESC,(?:[a-z]+\.)?[a-z_]+ LIMIT (\d+)\s*$/);
 if(!tail)throw Error('Experimental candidate query shape changed');
 const plans=[question,'职业 工作 简历 成果','生活 旅行 创作 选择 决定'].map(query=>({query,tokens:JSON.stringify(candidateTerms(queryTerms(query)).sort((a,b)=>b.weight-a.weight).slice(0,128))}));
 const plan=plans.find(candidate=>candidate.tokens===values[0]);
 if(!plan)throw Error('Experiment encountered an unknown retrieval plan');
 const limit=Number(tail[1]);
 // Keep every WHERE predicate, including current heads, root, date, focus and types.
 const unbounded=sql.slice(0,tail.index);
 const rows=db.prepare(unbounded).all(...values);
 const documents=rows.map(row=>{
  if(kind==='note'){
   const n=note.parse(row),text=sourceText.parse(db.prepare('SELECT content FROM notes WHERE path=?').get(n.path)).content;
   return {id:n.path,title:n.path,text,row};
  }
  if(kind==='memory'){
   const m=memory.parse(row),p=payload.parse(JSON.parse(m.payload));
   return {id:m.memory_id,title:m.topic,text:p.summary+' '+(p.context||''),row};
  }
  const a=activity.parse(row),p=payload.parse(JSON.parse(a.payload));
  return {id:a.event_id,title:a.project+' '+(p.task_name||'')+' '+(p.project_name||''),text:p.summary+' '+(p.details||''),row};
 });
 const byId=new Map(documents.map(document=>[document.id,document.row]));
 const ranked=rankDocuments(documents,plan.query,method);
 if(method==='rrf-passage'){
  const legacy=db.prepare(sql.slice(0,tail.index)+tail[0].replace(/LIMIT \d+\s*$/,'')).all(...values);
  const id=(row:typeof legacy[number])=>kind==='note'?note.parse(row).path:kind==='memory'?memory.parse(row).memory_id:activity.parse(row).event_id;
  const legacyRanks=new Map(legacy.map((row,index)=>[id(row),index+1]));
  const passageRanks=new Map([...ranked].sort((a,b)=>b.passageScore-a.passageScore||a.id.localeCompare(b.id)).map((row,index)=>[row.id,index+1]));
  ranked.forEach(row=>{row.score=1/(60+(legacyRanks.get(row.id)||legacy.length+1))+2/(60+(passageRanks.get(row.id)||ranked.length+1));});
  ranked.sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
 }
 return ranked.slice(0,limit).map(document=>{
  const row=byId.get(document.id);if(!row)throw Error('Ranked source is absent from scoped corpus');
  return kind==='note'?{...row,preview:method==='bm25-document'?document.text:document.excerpt}:row;
 });
}
