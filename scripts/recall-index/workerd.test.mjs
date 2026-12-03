import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {indexSchema,fieldChunks,rowBytes,rowBudget} from './prototype.mjs';
import {normalizeRecallText} from '../../src/recall-query.ts';

test('actual workerd D1 supports the change log and FTS without a network call',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-11-01',d1Databases:{BASE:'index-base',INDEXED:'index-candidate'},outboundService(){throw Error('Unexpected network');}}));
 try{
  const base=await mf.getD1Database('BASE'),indexed=await mf.getD1Database('INDEXED');
  const schema=(await readFile(new URL('../../schema.sql',import.meta.url),'utf8')).split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' ');
  for(const db of [base,indexed])await db.exec(schema);
  for(const sql of indexSchema)await indexed.prepare(sql).run();
  for(const db of [base,indexed])await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const insert="INSERT INTO notes VALUES('fixture.md','Orchid 当前内容','orchid 当前内容',32,NULL,'fixture','2026-01-01','fixture')";
  const a=await base.prepare(insert).run(),b=await indexed.prepare(insert).run();
  assert.equal((await indexed.prepare('SELECT COUNT(*) AS n FROM recall_change').first()).n,1);
  const update="UPDATE notes SET seen_generation='next'";
  const ma=await base.prepare(update).run(),mb=await indexed.prepare(update).run();
  assert.equal((await indexed.prepare('SELECT COUNT(*) AS n FROM recall_change').first()).n,1);
  await indexed.batch([indexed.prepare("INSERT INTO recall_doc VALUES('fixture','fixture','note','fixture.md',1,'fixture','2026-01-01')"),indexed.prepare("INSERT INTO recall_chunk(doc_key,field,ordinal,text,atoms) VALUES('fixture','body',0,'Orchid','worchid')"),indexed.prepare('DELETE FROM recall_change')]);
  assert.equal((await indexed.prepare("SELECT COUNT(*) AS n FROM recall_atoms WHERE atoms MATCH 'worchid'").first()).n,1);
  await indexed.prepare("DELETE FROM notes WHERE path='fixture.md'").run();
  assert.equal((await indexed.prepare('SELECT COUNT(*) AS n FROM recall_change').first()).n,1);
  console.log(JSON.stringify({runtime:'local workerd D1',network:false,insert:{baseline:a.meta.rows_written,indexed:b.meta.rows_written},metadataOnly:{baseline:ma.meta.rows_written,indexed:mb.meta.rows_written},scope:'schema/write-amplification feasibility, not billed production cost'}));
 }finally{await mf.dispose();}
});

test('normalization expansion is partitioned below the documented D1 row budget',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-11-01',d1Databases:{INDEXED:'index-size-counterexample'},outboundService(){throw Error('Unexpected network');}}));
 try{
  const db=await mf.getD1Database('INDEXED');
  const schema=(await readFile(new URL('../../schema.sql',import.meta.url),'utf8')).split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' ');
  await db.exec(schema);for(const sql of indexSchema)await db.prepare(sql).run();
  const original='\ufdfa'.repeat(170000),normalized=normalizeRecallText(original);
  assert.ok(Buffer.byteLength(original)<=500*1024);
  assert.ok(Buffer.byteLength(normalized)>2*1024*1024);
  let chunks=0,maxBytes=0;
  for(const chunk of fieldChunks('body',normalized)){
   const values=['size',chunk.field,chunk.ordinal,chunk.text,chunk.atoms],bytes=rowBytes(values);
   assert.ok(bytes<=rowBudget);maxBytes=Math.max(maxBytes,bytes);
   await db.prepare('INSERT INTO recall_chunk(doc_key,field,ordinal,text,atoms) VALUES(?,?,?,?,?)').bind(...values).run();chunks++;
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM recall_chunk').first()).n,chunks);
  console.log(JSON.stringify({originalBytes:Buffer.byteLength(original),normalizedBytes:Buffer.byteLength(normalized),chunks,maxBytes,scope:'explicit application row budget; local runtime did not enforce cloud limits'}));
 }finally{await mf.dispose();}
});
