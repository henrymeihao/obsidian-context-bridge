import {readFile,writeFile,realpath,stat} from 'node:fs/promises';
import {resolve,relative} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {loadLocalEmbedding} from './local-embedding-probe.mjs';
import {evaluationCases} from './recall-evaluation.ts';

const args=process.argv.slice(2),get=key=>args[args.indexOf(key)+1];
if(!['--runtime','--model','--snapshot','--cases','--baseline','--clock','--out'].every(key=>args.includes(key)))throw Error('Required: --runtime --model --snapshot --cases --baseline --clock --out');
const root=await realpath(resolve('work')),out=resolve(get('--out'));
const inside=path=>{const r=relative(root,path);return !!r&&!r.startsWith('..')&&!r.startsWith('/');};
if(!inside(out))throw Error('Private reports must stay inside work');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const input=await realpath(resolve(get('--snapshot'))),clock=get('--clock');
if(!Number.isFinite(Date.parse(clock)))throw Error('Invalid clock');
for(const suffix of ['-wal','-journal'])try{if((await stat(input+suffix)).size)throw Error('Snapshot has an active journal');}catch(error){if(error.code!=='ENOENT')throw error;}
const sourceSha=sha(await readFile(input)),caseBytes=await readFile(resolve(get('--cases'))),cases=evaluationCases.parse(JSON.parse(caseBytes.toString('utf8')));
const baseline=JSON.parse(await readFile(resolve(get('--baseline')),'utf8'));
if(baseline.identity.sourceSha256!==sourceSha||baseline.identity.casesSha256!==sha(caseBytes)||baseline.identity.clock!==clock)throw Error('Baseline is not the same frozen corpus');
const db=new DatabaseSync(input,{readOnly:true});db.exec('PRAGMA query_only=ON');
const vault=db.prepare("SELECT value FROM index_meta WHERE key='root'").get()?.value;
if(typeof vault!=='string')throw Error('Missing vault root');
const documents=[];
for(const row of db.prepare("SELECT path,content,indexed_at FROM notes WHERE NOT (path='Agent共享/最近动态.md' OR path LIKE 'Agent共享/活动记录/%' OR path LIKE 'Agent共享/项目/%' OR path LIKE 'Agent共享/个人记忆/事件/%') ORDER BY path").all()){
 documents.push({id:row.path,kind:'note',path:row.path,title:row.path.split('/').at(-1),text:row.content,version:row.indexed_at});
}
for(const row of db.prepare('SELECT * FROM personal_memory WHERE vault=? ORDER BY memory_id').all(vault)){
 const payload=JSON.parse(row.payload);
 documents.push({id:row.memory_id,kind:'memory',path:payload.path,title:row.topic,text:payload.summary+'\n'+(payload.context||''),payload,row});
}
for(const row of db.prepare('SELECT * FROM shared_activity WHERE vault=? ORDER BY event_id').all(vault)){
 const payload=JSON.parse(row.payload);
 documents.push({id:row.event_id,kind:'activity',path:'Agent共享/活动记录/'+row.event_id+'.md',title:row.project+' '+payload.task_name,text:payload.summary+'\n'+(payload.details||''),payload,row});
}
const chunks=[];
for(const [documentIndex,document] of documents.entries()){
 const text=document.text.replace(/\r\n?/g,'\n');
 for(let start=0;start<text.length;start+=220){
  const excerpt=text.slice(start,start+260);
  chunks.push({documentIndex,start,text:document.title.slice(0,80)+'\n'+excerpt,excerpt});
  if(start+260>=text.length)break;
 }
}
const definition='canonical-paragraphs-260-stride220-title80-v1';
const model=await loadLocalEmbedding(get('--runtime'),get('--model'));
const cache=resolve(root,`semantic-vectors-${sourceSha.slice(0,12)}-${model.sha.slice(0,12)}.json`);
const fingerprint=sha(JSON.stringify(chunks));
let vectors;
try{
 try{
  const cached=JSON.parse(await readFile(cache,'utf8'));
  if(cached.definition!==definition||cached.fingerprint!==fingerprint||cached.modelSha!==model.sha||cached.sourceSha!==sourceSha)throw Error('Vector cache identity mismatch');
  vectors=cached.vectors;
 }catch(error){
  if(error.code!=='ENOENT')throw error;
  vectors=[];
  console.log(JSON.stringify({stage:'embedding',documents:documents.length,chunks:chunks.length,network:false}));
  for(let index=0;index<chunks.length;index+=16){
   vectors.push(...await model.embed(chunks.slice(index,index+16).map(chunk=>model.passagePrefix+chunk.text)));
   if(index%320===0)console.log(JSON.stringify({stage:'embedding',completed:vectors.length,total:chunks.length}));
  }
  await writeFile(cache,JSON.stringify({definition,fingerprint,modelSha:model.sha,sourceSha,vectors}),{flag:'wx',mode:0o600});
 }
 if(vectors.length!==chunks.length||vectors.some(vector=>vector.length!==384||vector.some(n=>!Number.isFinite(n))))throw Error('Incomplete or invalid vector cache');
 const queryVectors=await model.embed(cases.map(question=>model.queryPrefix+question.query));
 const eligible=(document,mode)=>{
  if(document.kind==='note'||mode==='timeline')return true;
  const payload=document.payload;
  if(document.kind==='memory')return Date.parse(payload.valid_from)<=Date.parse(clock)&&(!payload.valid_until||Date.parse(payload.valid_until)>Date.parse(clock))
   &&!documents.some(other=>other.kind==='memory'&&other.row.supersedes===document.id&&Date.parse(other.payload.valid_from)<=Date.parse(clock));
  return Date.parse(document.row.occurred_at)<=Date.parse(clock)
   &&!documents.some(other=>other.kind==='activity'&&other.payload.supersedes===document.id&&Date.parse(other.row.occurred_at)<=Date.parse(clock))
   &&!documents.some(other=>other.kind==='activity'&&other.row.project===document.row.project&&other.row.task_id===document.row.task_id&&['user_statement','observed_action'].includes(other.payload.evidence)
    &&Date.parse(other.row.occurred_at)<=Date.parse(clock)&&(other.row.occurred_at>document.row.occurred_at||other.row.occurred_at===document.row.occurred_at&&other.id>document.id));
 };
 const results=[];
 for(const [questionIndex,question] of cases.entries()){
  const original=baseline.rows.find(row=>row.id===question.id);if(!original)throw Error('Missing baseline invocation');
  const mode=original.attempt.status==='returned'?original.attempt.result.mode:null;
  if(!['current','timeline'].includes(mode))throw Error('Baseline has no valid scope');
  const scores=new Map();
  for(const [index,chunk] of chunks.entries()){
   const document=documents[chunk.documentIndex];if(!eligible(document,mode))continue;
   const score=vectors[index].reduce((sum,n,j)=>sum+n*queryVectors[questionIndex][j],0),key=document.kind+':'+document.id;
   if(!scores.has(key)||scores.get(key).score<score)scores.set(key,{document,score,chunk});
  }
  const semantic=[...scores.values()].sort((a,b)=>b.score-a.score||a.document.id.localeCompare(b.document.id));
  const lexical=original.hits.map(hit=>hit.source.path);
  const distinct=paths=>[...new Set(paths)].slice(0,5);
  const roundRobin=[];
  for(let i=0;i<5;i++){if(lexical[i])roundRobin.push(lexical[i]);if(semantic[i])roundRobin.push(semantic[i].document.path);}
  const semanticRanks=new Map(semantic.map((entry,index)=>[entry.document.path,index+1]));
  const lexicalRanks=new Map(lexical.map((path,index)=>[path,index+1]));
  const fused=[...new Set([...lexical,...semanticRanks.keys()])].map(path=>({path,score:(lexicalRanks.has(path)?1/(60+lexicalRanks.get(path)):0)+(semanticRanks.has(path)?1/(60+semanticRanks.get(path)):0)})).sort((a,b)=>b.score-a.score||a.path.localeCompare(b.path));
  const methods={semantic:distinct(semantic.map(entry=>entry.document.path)),roundRobin:distinct(roundRobin),rrf:distinct(fused.map(entry=>entry.path))};
  const coverage=paths=>question.expected.filter(group=>group.some(path=>paths.includes(path))).length/question.expected.length;
  const excerptChecks=semantic.slice(0,20).map(entry=>({path:entry.document.path,kind:entry.document.kind,sourceTextSha:sha(entry.document.text),excerpt:entry.chunk.excerpt,exact:entry.document.text.replace(/\r\n?/g,'\n').slice(entry.chunk.start,entry.chunk.start+260)===entry.chunk.excerpt}));
  if(excerptChecks.some(check=>!check.exact))throw Error('Semantic excerpt differs from source');
  results.push({id:question.id,mode,baselineCoverage:original.coverageAt5,baselinePaths:lexical,semanticTop20:semantic.slice(0,20).map(entry=>entry.document.path),methods:Object.fromEntries(Object.entries(methods).map(([method,paths])=>[method,{paths,coverage:coverage(paths)}])),candidateCoverageAt20:coverage(semantic.slice(0,20).map(entry=>entry.document.path)),excerpts:excerptChecks});
 }
 const metrics=Object.fromEntries(['semantic','roundRobin','rrf'].map(method=>[method,{cases:results.length,coverage:results.reduce((sum,row)=>sum+row.methods[method].coverage,0)/results.length,
  improved:results.filter(row=>row.methods[method].coverage>row.baselineCoverage).map(row=>row.id),regressed:results.filter(row=>row.methods[method].coverage<row.baselineCoverage).map(row=>row.id)}]));
 if(sourceSha!==sha(await readFile(input)))throw Error('Frozen source changed');
 const report={protocol:'canonical-semantic-reference-v1',scope:'Offline exhaustive canonical-source ranking with current/timeline masks derived from the original invocation. Not the production SQL/candidate/citation pipeline, independently labeled precision, answer accuracy, latency or billing.',
  identity:{sourceSha,casesSha:sha(caseBytes),casesPath:get('--cases'),clock,definition,modelSha:model.sha,fingerprint},documents:documents.length,chunks:chunks.length,metrics,results};
 await writeFile(out,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
 console.log(JSON.stringify({stage:'complete',documents:documents.length,chunks:chunks.length,metrics}));
}finally{await model.close();db.close();}
