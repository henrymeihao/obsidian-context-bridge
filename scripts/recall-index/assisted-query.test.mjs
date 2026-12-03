import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {recallMemory} from '../../src/recall.ts';
import {initializeD1Index,createD1Index} from './d1-index.mjs';
import {assistedCandidateQuery,retrievalPlanQuestion} from './assisted-query.mjs';

test('frozen D1 assisted queries preserve actual recall scopes, ordering and excerpts',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-11-01',d1Databases:{DB:'assisted-fixture'},outboundService(){throw Error('Unexpected network');}}));
 try{
  const db=await mf.getD1Database('DB'),schema=(await readFile(new URL('../../schema.sql',import.meta.url),'utf8')).split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' ');
  await db.exec(schema);await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  for(const [path,body,when] of [['first.md','Orchid Lumen decision','2026-01-01T00:00:00.000Z'],['second.md','Orchid other evidence','2026-02-01T00:00:00.000Z'],['unrelated.md','Quartz','2026-01-01T00:00:00.000Z']])await db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').bind(path,body,body.toLowerCase(),body.length,when,null,when,'fixture').run();
  await initializeD1Index(db);const index=createD1Index(db);await index.advance();
  let compared=0;
  const adapter={prepare(sql){let bindings=[];const bound={bind(...values){bindings=values;return bound;},async all(){
   const original=await db.prepare(sql).bind(...bindings).all();if(!assistedCandidateQuery(sql,bindings,[]))return original;
   const query=retrievalPlanQuestion(bindings[0],'Orchid'),result=await index.lookupCandidates('fixture',query,{mode:'timeline'});
   assert.equal(result.status,'ready');const plan=assistedCandidateQuery(sql,bindings,result.candidates),indexed=await db.prepare(plan.sql).bind(...plan.bindings).all();
   assert.deepEqual(indexed.results,original.results);compared++;return indexed;
  },async first(column){const row=(await this.all()).results[0];return column?row?.[column]??null:row??null;}};return bound;}};
  const env={ACCESS_MODE:'vault',WEBDAV_ROOT:'fixture',ALLOWED_NOTES:'',SEARCH_DB:adapter};
  const all=await recallMemory(env,{query:'Orchid',mode:'timeline'});
  assert.deepEqual(new Set(all.matches.map(m=>m.id)),new Set(['first.md','second.md']));
  const focused=await recallMemory(env,{query:'Orchid',focus:['Lumen'],mode:'timeline'});
  assert.deepEqual(focused.matches.map(m=>m.id),['first.md']);assert.equal(focused.matches[0].summary,'Orchid Lumen decision');
  const dated=await recallMemory(env,{query:'Orchid',from:'2026-02-01T00:00:00Z',mode:'timeline'});
  assert.deepEqual(dated.matches.map(m=>m.id),['second.md']);assert.equal(compared,9);
  assert.throws(()=>retrievalPlanQuestion('[]','Orchid'),/Unknown retrieval plan/);
  await db.prepare("UPDATE notes SET content='Changed source' WHERE path='first.md'").run();
  assert.equal((await index.lookupCandidates('fixture','Orchid')).status,'pending');
 }finally{await mf.dispose();}
});
