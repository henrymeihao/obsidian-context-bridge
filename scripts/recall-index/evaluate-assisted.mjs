import {DatabaseSync} from 'node:sqlite';
import {readFile,writeFile,stat,realpath,mkdir,readdir} from 'node:fs/promises';
import {resolve,relative,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {mock} from 'node:test';
import assert from 'node:assert/strict';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {retrieveContext} from '../../src/retrieval.ts';
import {evaluationCases,scoreCase,summarizeEvaluation,verifyExcerpt} from '../recall-evaluation.ts';
import {initializeD1Index,createD1Index} from './d1-index.mjs';
import {definitionId} from './prototype.mjs';
import {assistedCandidateQuery,retrievalPlanQuestion} from './assisted-query.mjs';

const args=process.argv.slice(2),get=key=>args[args.indexOf(key)+1];
if(!['--snapshot','--cases','--clock','--out'].every(key=>args.includes(key)))throw Error('Required: --snapshot --cases --clock --out');
const input=await realpath(resolve(get('--snapshot'))),out=resolve(get('--out')),work=await realpath(resolve('work'));
const inside=path=>{const rel=relative(work,path);return !!rel&&!rel.startsWith('..')&&!rel.startsWith('/');};
if(!inside(out))throw Error('Private output must remain in ignored work');
await mkdir(dirname(out),{recursive:true});if(!inside(await realpath(dirname(out))))throw Error('Output parent escapes work');
for(const suffix of ['-wal','-journal'])try{if((await stat(input+suffix)).size)throw Error('Snapshot has a pending journal');}catch(error){if(error.code!=='ENOENT')throw error;}
const sha=value=>createHash('sha256').update(value).digest('hex'),sourceHash=sha(await readFile(input)),caseBytes=await readFile(resolve(get('--cases')));
const implementationFiles=[...(await readdir(new URL('../../src/',import.meta.url))).filter(n=>n.endsWith('.ts')).map(n=>new URL('../../src/'+n,import.meta.url)),
 ...['prototype.mjs','scope.mjs','d1-index.mjs','assisted-query.mjs','evaluate-assisted.mjs'].map(n=>new URL(n,import.meta.url)),new URL('../recall-evaluation.ts',import.meta.url),new URL('../../schema.sql',import.meta.url)];
const implementationSha256=sha((await Promise.all(implementationFiles.map(async url=>url.pathname.split('/').at(-1)+'\0'+await readFile(url,'utf8')))).join('\0'));
const cases=evaluationCases.parse(JSON.parse(caseBytes.toString('utf8'))),clock=new Date(get('--clock')).toISOString();
const repeats=args.includes('--repeats')?Number(get('--repeats')):1;
if(!Number.isInteger(repeats)||repeats<1||repeats>5)throw Error('Repeats must be 1 through 5');
const snapshot=new DatabaseSync(input,{readOnly:true});snapshot.exec('PRAGMA query_only=ON');
const root=snapshot.prepare("SELECT value FROM index_meta WHERE key='root'").get()?.value;
if(typeof root!=='string'||!root)throw Error('Missing snapshot root');
const tables=['notes','index_meta','personal_memory','shared_activity','memory_views'];
const captured=!!snapshot.prepare("SELECT name FROM sqlite_master WHERE name='eval_sources'").get();
const sourceText=(path,live=false)=>snapshot.prepare(live&&captured?"SELECT content FROM eval_sources WHERE path=? AND basis='captured-vault'":'SELECT content FROM notes WHERE path=?').get(path)?.content;
const verify=(hit,result)=>{
 if(hit.vault_synced===false)return 'unverified';
 const live=!!result.source_verifications?.some(v=>v.path===hit.source.path),text=sourceText(hit.source.path,live);
 if(text===undefined)return 'unverified';
 if(!verifyExcerpt(text,hit))return 'invalid';
 if(hit.context){const body=hit.context_source&&sourceText(hit.context_source.path);if(body===undefined)return 'unverified';if(!verifyExcerpt(body,{...hit,summary:hit.context,source:hit.context_source}))return 'invalid';}
 return 'verified';
};
const reader=async(input,init)=>{
 const url=new URL(input instanceof Request?input.url:String(input)),prefix='/dav/'+root.split('/').map(encodeURIComponent).join('/')+'/';
 if(url.origin!=='https://dav.jianguoyun.com'||!url.pathname.startsWith(prefix)||url.search||url.hash||(init?.method&&init.method!=='GET'))throw Error('Unexpected offline source request');
 const body=sourceText(decodeURIComponent(url.pathname.slice(prefix.length)),true);
 return body===undefined?new Response(null,{status:404}):new Response(body,{headers:{etag:'offline-index-diagnostic'}});
};
const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-11-01',d1Databases:{DB:'assisted-diagnostic'},outboundService(){throw Error('Unexpected network');}}));
const samples=[],rows=[],publication=[],mismatches=[],failures=[];
let processed=0;
try{
 const db=await mf.getD1Database('DB');
 const schema=(await readFile(new URL('../../schema.sql',import.meta.url),'utf8')).split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' ');await db.exec(schema);
 for(const table of tables){
  const data=snapshot.prepare(`SELECT * FROM ${table}`).all();if(!data.length)continue;
  const columns=Object.keys(data[0]);if(columns.some(c=>!/^[a-z_]+$/.test(c)))throw Error('Unexpected source column');
  const insert=`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`;
  for(let start=0;start<data.length;start+=40)await db.batch(data.slice(start,start+40).map(row=>db.prepare(insert).bind(...columns.map(c=>row[c]))));
 }
 const fingerprint=async()=>sha(JSON.stringify(await Promise.all(tables.map(async table=>(await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()).results))));
 const before=await fingerprint();
 await initializeD1Index(db);const index=createD1Index(db);
 for(let step=0;step<1000;step++){const result=await index.advance();processed+=result.committed;publication.push(...result.metas);if(!result.attempted)break;if(step===999)throw Error('Backfill did not converge');}
 assert.equal(await fingerprint(),before,'Index publication changed canonical records');
 const originalFetch=globalThis.fetch;globalThis.fetch=async()=>{throw Error('Network is disabled during frozen evaluation');};
 mock.timers.enable({apis:['Date'],now:Date.parse(clock)});
 try{
  for(let repeat=0;repeat<repeats;repeat++)for(const question of cases){
   const candidateCache=new Map(),baseline=[],assisted=[];let compared=0;
   const measure=async(sql,bindings,lane)=>{const result=await db.prepare(sql).bind(...bindings).all();if(result.meta.rows_written)throw Error('Read diagnostic wrote data');lane.push({stage:assistedCandidateQuery(sql,bindings,[])?.kind||'other',meta:result.meta,returned:result.results.length});return result;};
   const adapter={prepare(sql){let bindings=[];const bound={bind(...values){bindings=values;return bound;},
    async all(){
     const original=await measure(sql,bindings,baseline),probe=assistedCandidateQuery(sql,bindings,[]);
     if(!probe){assisted.push(baseline.at(-1));return original;}
     const query=retrievalPlanQuestion(bindings[0],question.query);
     if(!candidateCache.has(query)){
      const result=await index.lookupCandidates(root,query,{mode:'timeline'});
      if(result.status!=='ready')throw Error('Frozen index is not ready');
      assisted.push({stage:'index_candidates',meta:result.meta,returned:result.candidates.length});candidateCache.set(query,result.candidates);
     }
     const plan=assistedCandidateQuery(sql,bindings,candidateCache.get(query)),indexed=await measure(plan.sql,plan.bindings,assisted);
     try{assert.deepEqual(indexed.results,original.results,'Indexed candidates changed a scoped, ranked SQL result');}
     catch(error){mismatches.push({id:question.id,repeat,kind:plan.kind,original:original.results,indexed:indexed.results});throw error;}
     compared++;
     return indexed;
    },async first(column){const row=(await this.all()).results[0];return column?row?.[column]??null:row??null;},async run(){throw Error('Read diagnostic is read-only');}};return bound;}};
   const env={ACCESS_MODE:'vault',WEBDAV_ROOT:root,ALLOWED_NOTES:'',WEBDAV_USERNAME:'offline',WEBDAV_PASSWORD:'offline',SEARCH_DB:adapter};
   const start=performance.now();let attempt;
   try{attempt={status:'returned',result:await retrieveContext(env,{query:question.query,limit:5},reader)};}
   catch(error){attempt={status:'error',message:error instanceof Error?error.message:'Invocation failed'};failures.push({id:question.id,stage:error.stage,cause:error.cause?.message?.slice(0,300)});}
   const scored=scoreCase(question,attempt,verify);if(!compared&&scored.outcome!=='error')throw Error('No candidate query was compared');
   rows.push(scored);samples.push({id:question.id,repeat,compared,wallMs:performance.now()-start,baseline,assisted});
  }
 }finally{mock.timers.reset();globalThis.fetch=originalFetch;}
 assert.equal(await fingerprint(),before,'Recall diagnostic changed canonical records');
 assert.equal(sha(await readFile(input)),sourceHash,'Original frozen snapshot changed');
 const metrics=summarizeEvaluation(rows);
 const totals=lane=>samples.reduce((total,s)=>total+s[lane].reduce((n,r)=>n+r.meta.rows_read,0),0);
 const report={protocol:'frozen-index-assisted-shadow-v1',scope:'Real local workerd D1, full retrieval with every candidate SQL result compared to unchanged lexical queries. Not independent answer accuracy, production latency, billing or total-cost proof.',
  identity:{sourceSha256:sourceHash,casesSha256:sha(caseBytes),clock,definitionId,implementationSha256,canonicalBefore:before},processed,repeats,metrics,
  candidateQueriesCompared:samples.reduce((n,s)=>n+s.compared,0),rowsRead:{baseline:totals('baseline'),assisted:totals('assisted')},publication:{statements:publication.length,rowsRead:publication.reduce((n,m)=>n+m.rows_read,0),rowsWritten:publication.reduce((n,m)=>n+m.rows_written,0)},samples,rows,mismatches,failures};
 await writeFile(out,JSON.stringify(report,null,2),{flag:'wx',mode:0o600});
 console.log(JSON.stringify({protocol:report.protocol,repeats,metrics,candidateQueriesCompared:report.candidateQueriesCompared,rowsRead:report.rowsRead,publication:report.publication,scope:report.scope}));
 if(metrics.errors||metrics.provenanceInvalid||mismatches.length||failures.length)process.exitCode=1;
}finally{await mf.dispose();snapshot.close();}
