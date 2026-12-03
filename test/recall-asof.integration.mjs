import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('workerd/D1 historical cutoff excludes later evidence with an offset-aware as_of',async()=>{
 const {outputFiles}=await build({stdin:{contents:"import {recallMemory} from './src/recall.ts';export default {async fetch(request,env){return Response.json(await recallMemory(env,await request.json()));}};",resolveDir:fileURLToPath(new URL('..',import.meta.url))},bundle:true,format:'esm',platform:'browser',target:'es2022',write:false});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:outputFiles[0].text,compatibilityDate:'2026-11-01',d1Databases:{SEARCH_DB:'historical-cutoff'},bindings:{ACCESS_MODE:'vault',WEBDAV_ROOT:'fixture',ALLOWED_NOTES:''},outboundService(){throw Error('No network allowed');}}));
 try{
  const db=await mf.getD1Database('SEARCH_DB');await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8').split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' '));
  await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  for(const [suffix,date] of [['old','2026-01-01T00:00:00.000Z'],['later','2026-02-01T00:00:00.000Z']]){
   const summary=`Orchid ${suffix}`,payload=JSON.stringify({memory_id:`memory_${suffix}`,topic:'orchid-plan',type:'decision',summary,context:'',valid_from:date,occurred_at:date,evidence:'user_statement',stance:'confirmed',agent:'fixture',session_ref:'fixture',authorization_ref:'fixture',source_refs:['fixture']});
   await db.batch([
    db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').bind(`${suffix}.md`,summary,summary.toLowerCase(),summary.length,date,null,date,'fixture'),
    db.prepare('INSERT INTO personal_memory(vault,memory_id,topic,type,payload,fingerprint,dedup_key,revision,occurred_at,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?)').bind('fixture',`memory_${suffix}`,'orchid-plan','decision',payload,suffix,suffix,1,date,date),
    db.prepare('INSERT INTO shared_activity(vault,event_id,payload,fingerprint,project,task_id,occurred_at,recorded_at) VALUES(?,?,?,?,?,?,?,?)').bind('fixture',`activity_${suffix}`,JSON.stringify({summary,details:'',project_name:'Orchid',task_name:'History',sources:[],evidence:'observed_action',status:'completed',kind:'result',event_id:`activity_${suffix}`,task_id:suffix,project:'orchid-lab',occurred_at:date,agent:'fixture',session_ref:'fixture',artifacts:[]}),suffix,'orchid-lab',suffix,date,date),
   ]);
  }
  const r=await mf.dispatchFetch('https://fixture.invalid/',{method:'POST',body:JSON.stringify({query:'Orchid',mode:'timeline',as_of:'2026-01-15T08:00:00+08:00',limit:20})});
  assert.equal(r.status,200);const result=await r.json();
  assert.deepEqual(new Set(result.matches.map(h=>h.id)),new Set(['old.md','memory_old','activity_old']));
  assert.equal(result.as_of,'2026-01-15T00:00:00.000Z');
 }finally{await mf.dispose();}
});
