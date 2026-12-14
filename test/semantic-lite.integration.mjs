import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('workerd runs the optional D1 eligibility check without network or displacing matches',async()=>{
 const {outputFiles}=await build({stdin:{contents:`
 import {retrieveContext} from './src/retrieval.ts';
 export default {async fetch(request,env){
   const {query}=await request.json();
   const AI={async run(model,input){return {response:[{id:0,score:0.9}]}}};
   const params={query,limit:1,topics:['sample']};
   const base=await retrieveContext(env,params);
   const enhanced=await retrieveContext({...env,AI,SEMANTIC_LITE:'enabled',SEMANTIC_POLICY:'filtered-v1'},params);
   return Response.json({base,enhanced});
 }};
 `,resolveDir:fileURLToPath(new URL('..',import.meta.url))},bundle:true,format:'esm',platform:'browser',target:'es2022',write:false});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:outputFiles[0].text,compatibilityDate:'2026-11-01',
   d1Databases:{SEARCH_DB:'isolated-semantic'},bindings:{ACCESS_MODE:'vault',WEBDAV_ROOT:'fixture',ALLOWED_NOTES:''},
   outboundService:async()=>{throw Error('Network forbidden')}}));
 try{
   const db=await mf.getD1Database('SEARCH_DB');
   await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8').split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' '));
   await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
   const summaries=['蓝陶烧制温度','蓝陶烧制方法','蓝陶烧制用时'];
   for(const [i,summary] of summaries.entries()){
     const event={event_id:'test_event_'+i,task_id:'task-'+i,project:'sample',project_name:'Sample',task_name:'Test',summary,details:'',evidence:'observed_action',occurred_at:'2026-01-01T00:00:00.000Z',kind:'result',status:'completed',sources:['fixture'],artifacts:[],agent:'test',session_ref:'sample'};
     await db.prepare('INSERT INTO shared_activity VALUES(?,?,?,?,?,?,?,?,1)').bind('fixture',event.event_id,JSON.stringify(event),'test',event.project,event.task_id,event.occurred_at,event.occurred_at).run();
   }
   const response=await mf.dispatchFetch('https://fixture.invalid/',{method:'POST',body:JSON.stringify({query:'蓝陶烧制',summaries})});
   assert.equal(response.status,200);const {base,enhanced}=await response.json();
   assert.deepEqual(enhanced.matches,base.matches);assert.equal(base.matches.length,1);
   assert.equal(enhanced.semantic_lite.status,'added');assert.equal(enhanced.semantic_lite.candidates,2);
   assert.notEqual(enhanced.supplement.source.path,base.matches[0].source.path);
   const usage=()=>db.prepare("SELECT reserved FROM semantic_daily_usage WHERE utc_day=date('now')").first('reserved');
   assert.equal(await usage(),1);
   await db.prepare("UPDATE semantic_daily_usage SET reserved=499 WHERE utc_day=date('now')").run();
   const burst=await Promise.all(Array.from({length:8},async()=>{
     const r=await mf.dispatchFetch('https://fixture.invalid/',{method:'POST',body:JSON.stringify({query:'蓝陶烧制',summaries})});
     assert.equal(r.status,200);
     const {base,enhanced}=await r.json();
     assert.deepEqual(enhanced.matches,base.matches);
     return enhanced.semantic_lite;
   }));
   assert.equal(burst.filter(x=>x.status==='added').length,1);
   assert.equal(burst.filter(x=>x.status==='daily_limit').length,7);
   assert.equal(burst.reduce((sum,x)=>sum+x.calls,0),1);
   assert.equal(await usage(),500);
 }finally{await mf.dispose()}
});
