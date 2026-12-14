import {readFile,readdir,mkdir,writeFile,realpath,stat} from 'node:fs/promises';
import {resolve,relative,dirname,join} from 'node:path';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mock} from 'node:test';
import {z} from 'zod';
import {retrieveContext} from '../src/retrieval.js';
import {safeParts} from '../src/read.js';
import {type SearchEnv} from '../src/search.js';
import {evaluationCases,evaluateQuestions,scoreCase,summarizeEvaluation,verifyExcerpt} from './recall-evaluation.js';
import {referenceCandidates} from './recall-reference.js';
import {experimentalCandidates,experimentMethod} from './recall-experiments.js';

const args=process.argv.slice(2);
const option=(key:string)=>{const index=args.indexOf(key);return index<0?undefined:args[index+1];};
const casesArg=option('--cases'),outArg=option('--out'),snapshotArg=option('--snapshot'),responsesArg=option('--responses'),clockArg=option('--clock');
const minimumArg=option('--min-coverage'),baselineArg=option('--baseline-report');
const engine=z.enum(['legacy','full-field-reference',...experimentMethod.options]).parse(option('--engine')||'legacy');
if(responsesArg&&engine!=='legacy')throw Error('Reference engine requires a frozen snapshot');
const minimum=minimumArg===undefined?undefined:z.coerce.number().min(0).max(1).parse(minimumArg);
if(!casesArg||!outArg||!!snapshotArg===!!responsesArg)throw Error('Usage: evaluate-consumption.ts --cases PRIVATE_JSON --out work/REPORT_JSON (--snapshot SQLITE --clock ISO | --responses PRIVATE_JSON)');
const out=resolve(outArg),privateRoot=resolve('work');
const inside=(root:string,path:string)=>{const rel=relative(root,path);return !!rel&&!rel.startsWith('..')&&!rel.startsWith('/');};
if(!inside(privateRoot,out))throw Error('Reports must stay inside ignored work/');
await mkdir(dirname(out),{recursive:true});
if(!inside(await realpath(privateRoot),join(await realpath(dirname(out)),out.split(/[\\/]/).at(-1)!)))throw Error('Report parent escapes work/');
try{const existing=await stat(out);if(existing.isFile())throw Error('Report already exists; use a new output path');}catch(error){if(!(error instanceof Error&&'code' in error&&error.code==='ENOENT'))throw error;}
const hash=(bytes:string|Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const casesBytes=await readFile(resolve(casesArg)),questions=evaluationCases.parse(JSON.parse(casesBytes.toString('utf8')));
const evidenceText=z.object({content:z.string()});
let db:DatabaseSync|undefined;
try{
 let rows,sourceIdentity:string,sourceBasis:string,clock:string|null=null;
 if(responsesArg){
  const bytes=await readFile(resolve(responsesArg));
  const records=z.array(z.object({id:z.string(),attempt:z.discriminatedUnion('status',[
   z.object({status:z.literal('returned'),result:z.unknown()}),z.object({status:z.literal('error'),message:z.string()}),
  ])})).refine(v=>new Set(v.map(r=>r.id)).size===v.length,'Duplicate response IDs').parse(JSON.parse(bytes.toString('utf8')));
  const known=new Set(questions.map(q=>q.id));if(records.some(r=>!known.has(r.id)))throw Error('Response ID absent from suite');
  const byId=new Map(records.map(r=>[r.id,r.attempt]));
  rows=questions.map(q=>scoreCase(q,byId.get(q.id)??{status:'error',message:'No invocation recorded'}));
  sourceIdentity=hash(bytes);sourceBasis='recorded responses, live corpus not frozen; source provenance unverified';
 }else{
  if(!snapshotArg||!clockArg)throw Error('Snapshot mode requires --clock ISO');
  clock=z.string().datetime({offset:true}).parse(clockArg);
  const path=await realpath(resolve(snapshotArg));
  for(const suffix of ['-wal','-journal']){
   try{if((await stat(path+suffix)).size>0)throw Error('Snapshot has a pending journal; finalize the offline copy first');}
   catch(error){if(!(error instanceof Error&&'code' in error&&error.code==='ENOENT'))throw error;}
  }
  const bytes=await readFile(path);sourceIdentity=hash(bytes);
  db=new DatabaseSync(path,{readOnly:true});db.exec('PRAGMA query_only=ON');
  for(const table of ['notes','index_meta','personal_memory','shared_activity','memory_views'])db.prepare(`SELECT * FROM ${table} LIMIT 0`).all();
  const root=z.object({value:z.string().min(1)}).parse(db.prepare("SELECT value FROM index_meta WHERE key='root'").get()).value;
  safeParts(root);
  const sql=db;
  let activeQuestion='';
  const adapter={prepare(query:string){
   const statement=sql.prepare(query);let values:SQLInputValue[]=[];
   const bound={bind(...inputs:SQLInputValue[]){values=inputs;return bound;},
    async all(){return {results:engine==='legacy'?statement.all(...values):engine==='full-field-reference'?
     (referenceCandidates(sql,query,values,activeQuestion)??statement.all(...values)):
     (experimentalCandidates(sql,query,values,activeQuestion,engine)??statement.all(...values))};},
    async first(column?:string){const row=statement.get(...values);return column?row?.[column]??null:row??null;},
    async run(){throw Error('Evaluation is read-only');}};
   return bound;
  }};
  // This boundary exposes only the D1 operations used by the real read path.
  const env:SearchEnv={ACCESS_MODE:'vault',WEBDAV_ROOT:root,ALLOWED_NOTES:'',WEBDAV_USERNAME:'offline-evaluation',WEBDAV_PASSWORD:'offline-evaluation',SEARCH_DB:adapter as unknown as D1Database};
  const captured=!!sql.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='eval_sources'").get();
  if(captured)sql.prepare('SELECT path,content,basis,etag FROM eval_sources LIMIT 0').all();
  sourceBasis=captured?'captured-vault source table plus indexed excerpts':'indexed-snapshot sources; not independent live originals';
  const getText=(path:string,live:boolean)=>{
   const row=live&&captured?sql.prepare("SELECT content FROM eval_sources WHERE path=? AND basis='captured-vault'").get(path):sql.prepare('SELECT content FROM notes WHERE path=?').get(path);
   return row?evidenceText.parse(row).content:undefined;
  };
  const reader:typeof fetch=async(input,init)=>{
   const url=new URL(input instanceof Request?input.url:String(input)),prefix='/dav/'+root.split('/').map(encodeURIComponent).join('/')+'/';
   if(url.origin!=='https://dav.jianguoyun.com'||!url.pathname.startsWith(prefix)||url.search||url.hash||(init?.method&&init.method!=='GET'))throw Error('Unexpected offline source request');
   const path=decodeURIComponent(url.pathname.slice(prefix.length));safeParts(path);
   const text=getText(path,true);return text===undefined?new Response(null,{status:404}):new Response(text,{headers:{etag:'offline-snapshot'}});
  };
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async()=>{throw Error('Network is disabled during snapshot evaluation');};
  mock.timers.enable({apis:['Date'],now:Date.parse(clock)});
  try{
   if(Date.now()!==Date.parse(clock)||new Date().toISOString()!==new Date(clock).toISOString())throw Error('Evaluation clock was not frozen');
   const pools:Set<string>[]=[];
   rows=await evaluateQuestions(questions,request=>{
    activeQuestion=request.query;
    const pool=new Set<string>();pools.push(pool);
    return retrieveContext(env,request,reader,paths=>paths.forEach(path=>pool.add(path)));
   },(hit,result)=>{
    if(hit.vault_synced===false)return 'unverified';
    const live=!!result.source_verifications?.some(v=>v.path===hit.source.path),text=getText(hit.source.path,live);
    if(text===undefined)return 'unverified';
    if(!verifyExcerpt(text,hit))return 'invalid';
    if(hit.context){
     if(!hit.context_source)return 'invalid';
     const contextText=getText(hit.context_source.path,false);
     if(contextText===undefined)return 'unverified';
     if(!verifyExcerpt(contextText,{...hit,summary:hit.context,source:hit.context_source}))return 'invalid';
    }
    return 'verified';
   });
   for(const [i,row] of rows.entries()){
    const q=questions[i],pool=pools[i];
    Object.assign(row,{expectedSources:q.expected.flat().map(path=>({
     path,sqlCandidate:row.outcome==='error'?null:pool?.has(path)??false,
     finalRank:row.hits.findIndex(hit=>hit.source.path===path)+1||null
    }))});
   }
  }finally{mock.timers.reset();globalThis.fetch=originalFetch;}
  if(hash(await readFile(path))!==sourceIdentity)throw Error('Input snapshot changed during evaluation');
 }
 const sources=(await readdir(resolve('src'))).filter(name=>name.endsWith('.ts')).sort();
 const codeIdentity=hash((await Promise.all(sources.map(async name=>name+'\0'+await readFile(resolve('src',name),'utf8')))).join('\0'));
 const evaluatorIdentity=hash(await readFile(new URL('./recall-evaluation.ts',import.meta.url),'utf8')+await readFile(new URL('./evaluate-consumption.ts',import.meta.url),'utf8')+await readFile(new URL('./recall-reference.ts',import.meta.url),'utf8')+await readFile(new URL('./recall-experiments.ts',import.meta.url),'utf8'));
 const identity={protocol:'evidence-groups-at5-v1',casesSha256:hash(casesBytes),sourceSha256:sourceIdentity,clock,sourceBasis,evaluatorSha256:evaluatorIdentity,
  codeSha256:codeIdentity,engine,gitCommit:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),dirty:!!execFileSync('git',['status','--porcelain'],{encoding:'utf8'}).trim(),node:process.version};
 const pairingKey=hash(JSON.stringify([identity.protocol,identity.casesSha256,identity.sourceSha256,identity.clock,identity.sourceBasis,identity.evaluatorSha256]));
 const metrics=summarizeEvaluation(rows);
 const reasons:string[]=[],regressions:string[]=[];
 if(metrics.errors)reasons.push('Invocation errors remain');
 if(metrics.provenanceInvalid)reasons.push('Source excerpts do not match');
 if(minimum!==undefined&&metrics.evidenceCoverageAt5<minimum)reasons.push('Coverage is below the requested minimum');
 if(baselineArg){
  const baseline=z.object({pairingKey:z.string(),rows:z.array(z.object({id:z.string(),coverageAt5:z.number().min(0).max(1)}))}).parse(JSON.parse(await readFile(resolve(baselineArg),'utf8')));
  if(!snapshotArg||baseline.pairingKey!==pairingKey)reasons.push('Baseline and candidate are not a matching frozen evaluation');
  else{
   const before=new Map(baseline.rows.map(r=>[r.id,r.coverageAt5]));
   if(before.size!==rows.length||rows.some(r=>!before.has(r.id)))reasons.push('Baseline case IDs differ');
   else for(const row of rows)if(row.coverageAt5<before.get(row.id)!)regressions.push(row.id);
   if(regressions.length)reasons.push('At least one case regressed');
  }
 }
 const gate={mode:baselineArg?'paired':minimum!==undefined?'threshold':'diagnostic',passed:!reasons.length,reasons,regressions};
 await writeFile(out,JSON.stringify({scope:'Private development/regression evidence retrieval, not answer accuracy or production performance.',identity,pairingKey,semanticResultSha256:hash(JSON.stringify(rows)),metrics,gate,rows},null,2),{flag:'wx',mode:0o600});
 console.log(JSON.stringify({metrics,gate,pairingKey,out}));
 if(!gate.passed)process.exitCode=1;
}finally{db?.close();}
