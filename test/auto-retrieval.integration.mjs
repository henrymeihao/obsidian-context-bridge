import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

test('workerd/D1 automatically discovers and verifies a source with a bounded GET-only route',async()=>{
 const {outputFiles}=await build({stdin:{contents:`import {retrieveContext} from './src/retrieval.ts';export default {async fetch(request,env){return Response.json(await retrieveContext(env,await request.json()));}};`,resolveDir:fileURLToPath(new URL('..',import.meta.url))},bundle:true,format:'esm',platform:'browser',target:'es2022',write:false});
 let reads=0;
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:outputFiles[0].text,compatibilityDate:'2026-11-01',d1Databases:{SEARCH_DB:'automatic-recall'},bindings:{ACCESS_MODE:'vault',WEBDAV_ROOT:'fixture',ALLOWED_NOTES:'',WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'fixture'},outboundService:async request=>{
  assert.equal(request.method,'GET');assert.equal(new URL(request.url).origin,'https://dav.jianguoyun.com');reads++;
  return new Response('Current investment principles. Draft awaiting confirmation.',{headers:{etag:'verified-live'}});
 }}));
 try{
  const db=await mf.getD1Database('SEARCH_DB');await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8').split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' '));
  await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const insert=(path,text)=>db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').bind(path,text,text.toLowerCase(),text.length,null,null,'2026-01-01','fixture');
  await db.batch([insert('INVEST.md','Current investment rules'),insert('历史/investment-draft.md','Old investment principles')]);
  const response=await mf.dispatchFetch('https://fixture.invalid/',{method:'POST',body:JSON.stringify({query:'我的投资纪律是什么？',limit:5})});
  assert.equal(response.status,200);const r=await response.json();
  assert.equal(r.routing.intent,'current-source');assert.equal(r.matches[0].id,'INVEST.md');
  assert.ok(r.matches[0].summary.includes('awaiting confirmation'));
  assert.equal(r.source_verifications[0].etag,'verified-live');assert.ok(reads>0&&reads<=2);
  assert.ok(r.routing.steps.filter(s=>['lexical','project-entity','current-vs-history','retrospective-work','retrospective-life'].includes(s.route)).length<=3);
 }finally{await mf.dispose();}
});

test('workerd/D1 executes a repeated historical note query once per request',async()=>{
 const {outputFiles}=await build({stdin:{contents:`
 import {retrieveContext} from './src/retrieval.ts';
 export default {async fetch(request,env){
  let scans=0;
  const wrap=(statement,sql)=>new Proxy(statement,{get(target,key){
   if(key==='bind')return (...args)=>wrap(target.bind(...args),sql);
   if(key==='all')return (...args)=>{if(sql.includes('WITH candidates AS MATERIALIZED'))scans++;return target.all(...args);};
   const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
  }});
  const db=new Proxy(env.SEARCH_DB,{get(target,key){
   if(key==='prepare')return sql=>wrap(target.prepare(sql),sql);
   const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
  }});
  const result=await retrieveContext({...env,SEARCH_DB:db},await request.json());
  return Response.json({result,scans});
 }};`,resolveDir:fileURLToPath(new URL('..',import.meta.url))},bundle:true,format:'esm',platform:'browser',target:'es2022',write:false});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:outputFiles[0].text,compatibilityDate:'2026-11-01',d1Databases:{SEARCH_DB:'request-note-reuse'},bindings:{ACCESS_MODE:'vault',WEBDAV_ROOT:'fixture',ALLOWED_NOTES:'',WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'fixture'},outboundService:()=>{throw Error('No network expected');}}));
 try{
  const db=await mf.getD1Database('SEARCH_DB');
  await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8').split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' '));
  await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const text='陶艺选择：亲手制作的体验。';
  await db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').bind('notes/陶艺.md',text,text.toLowerCase(),text.length,null,null,'2026-01-01','fixture').run();
  for(let i=0;i<2;i++){
   const response=await mf.dispatchFetch('https://fixture.invalid/',{method:'POST',body:JSON.stringify({query:'我之前为什么选择陶艺？',limit:5})});
   assert.equal(response.status,200);const {result,scans}=await response.json();
   assert.equal(scans,1);assert.ok(result.matches.some(h=>h.id==='notes/陶艺.md'));
   assert.equal(result.mode,'timeline');
  }
 }finally{await mf.dispose();}
});
