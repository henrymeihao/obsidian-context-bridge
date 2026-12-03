import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {indexSchema,candidateLookup,sourceAtoms} from './prototype.mjs';
import {scopeWords} from './scope.mjs';

test('workerd executes current/type/focus/as-of predicates in the same candidate snapshot',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-11-01',d1Databases:{DB:'scope-lookup'},outboundService(){throw Error('Unexpected network');}}));
 try{
  const db=await mf.getD1Database('DB'),normalizer='scope-fixture';
  const schema=(await readFile(new URL('../../schema.sql',import.meta.url),'utf8')).split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' ');
  await db.exec(schema);for(const sql of indexSchema)await db.prepare(sql).run();
  await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  for(const [id,when,parent] of [['old_memory','2026-01-01T00:00:00.000Z',null],['new_memory','2026-02-01T00:00:00.000Z','old_memory']]){
   const body='Orchid '+ 'a'.repeat(80),payload=JSON.stringify({summary:body,context:'',valid_from:when,evidence:'user_statement',stance:'confirmed'});
   await db.prepare('INSERT INTO personal_memory(vault,memory_id,topic,type,payload,fingerprint,dedup_key,supersedes,revision,occurred_at,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .bind('fixture',id,'work-location','preference',payload,id,id,parent,parent?2:1,when,when).run();
   const key='fixture:'+id;
   await db.batch([
    db.prepare('INSERT INTO recall_doc VALUES(?,?,?,?,?,?,?)').bind(key,'fixture','memory',id,1,normalizer,id),
    db.prepare('INSERT INTO recall_chunk(doc_key,field,ordinal,text,atoms) VALUES(?,?,?,?,?)').bind(key,'body',0,body,sourceAtoms(body)),
    db.prepare('INSERT INTO recall_chunk(doc_key,field,ordinal,text,atoms) VALUES(?,?,?,?,?)').bind(key,'scope',0,'',scopeWords(body).join(' ')),
   ]);
  }
  await db.prepare('UPDATE recall_control SET target=?').bind(normalizer).run();await db.prepare('DELETE FROM recall_change').run();
  const lookup=async options=>{
   const plan=candidateLookup('fixture','Orchid',options,normalizer),r=await db.prepare(plan.sql).bind(...plan.bindings).all();
   assert.equal(r.results.find(x=>x.marker===0).ready,1);
   return new Set(r.results.filter(x=>x.marker===1).map(x=>x.id));
  };
  assert.deepEqual(await lookup({as_of:'2026-03-01T00:00:00Z',types:['preference'],focus:['a'.repeat(80)]}),new Set(['new_memory']));
  assert.deepEqual(await lookup({mode:'timeline',as_of:'2026-01-15T00:00:00Z'}),new Set(['old_memory']));
  assert.deepEqual(await lookup({focus:['missing-literal']}),new Set());
  const pending=candidateLookup('fixture','Orchid',{},normalizer);
  await db.prepare("INSERT INTO recall_change VALUES('pending','fixture','memory','new_memory',10,'upsert')").run();
  const r=await db.prepare(pending.sql).bind(...pending.bindings).all();
  assert.equal(r.results.find(x=>x.marker===0).ready,0);assert.equal(r.results.filter(x=>x.marker===1).length,0);
 }finally{await mf.dispose();}
});
