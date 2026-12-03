import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {initializeD1Index,createD1Index} from './d1-index.mjs';

test('asynchronous D1 publication is atomic, fenced and replay-safe on real workerd',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-11-01',d1Databases:{DB:'async-publication'},outboundService(){throw Error('Unexpected network');}}));
 try{
  const db=await mf.getD1Database('DB');
  const schema=(await readFile(new URL('../../schema.sql',import.meta.url),'utf8')).split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' ');
  await db.exec(schema);await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const note=async(id,body)=>db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').bind(id,body,body.toLowerCase(),body.length,'2026-01-01',null,'2026-01-01','fixture').run();
  await note('fixture.md','Orchid original');
  await initializeD1Index(db);const index=createD1Index(db);
  assert.equal((await index.lookupCandidates('fixture','Orchid')).status,'pending');
  await initializeD1Index(db);assert.equal(await index.pending('fixture'),1);
  assert.equal((await index.advance()).committed,1);
  assert.deepEqual((await index.lookupCandidates('fixture','Orchid')).candidates.map(c=>c.id),['fixture.md']);
  assert.equal((await index.advance()).committed,0);
  await db.prepare("UPDATE notes SET content='Quartz changed',lower_content='quartz changed',indexed_at='2026-02-01' WHERE path='fixture.md'").run();
  let changed=false;
  const stale=await index.advance({beforeCommit:async()=>{if(!changed){changed=true;await db.prepare("UPDATE notes SET content='Helios newest',lower_content='helios newest',indexed_at='2026-03-01' WHERE path='fixture.md'").run();}}});
  assert.equal(stale.committed,0);assert.equal((await index.lookupCandidates('fixture','Quartz')).status,'pending');
  await index.advance();assert.deepEqual((await index.lookupCandidates('fixture','Helios')).candidates.map(c=>c.id),['fixture.md']);
  assert.equal((await index.lookupCandidates('fixture','Quartz')).candidates.length,0);
  await note('failed.md','Orchid second');
  await db.prepare("CREATE TRIGGER fail_chunk BEFORE INSERT ON recall_chunk BEGIN SELECT RAISE(ABORT,'fixture_failure'); END").run();
  await assert.rejects(index.advance(),/fixture_failure/);
  assert.equal(await index.pending('fixture'),1);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM recall_doc WHERE id='failed.md'").first()).n,0);
  await db.prepare('DROP TRIGGER fail_chunk').run();await index.advance();
  assert.deepEqual((await index.lookupCandidates('fixture','Orchid')).candidates.map(c=>c.id),['failed.md']);
  await db.prepare("DELETE FROM notes WHERE path='failed.md'").run();await index.advance();
  assert.equal((await index.lookupCandidates('fixture','Orchid')).candidates.length,0);
  const saved=await db.prepare("SELECT source_version FROM recall_doc WHERE id='fixture.md'").first('source_version');
  await db.prepare("UPDATE notes SET content='Quartz rebuild',lower_content='quartz rebuild',indexed_at='2026-04-01' WHERE path='fixture.md'").run();
  await db.prepare("CREATE TRIGGER fail_rebuild BEFORE INSERT ON recall_chunk BEGIN SELECT RAISE(ABORT,'rebuild_failure'); END").run();
  await assert.rejects(index.advance(),/rebuild_failure/);
  assert.equal(await db.prepare("SELECT source_version FROM recall_doc WHERE id='fixture.md'").first('source_version'),saved);
  assert.equal((await index.lookupCandidates('fixture','Helios')).status,'pending');
  await db.prepare('DROP TRIGGER fail_rebuild').run();await index.advance();
  assert.deepEqual((await index.lookupCandidates('fixture','Quartz')).candidates.map(c=>c.id),['fixture.md']);
  await assert.rejects(initializeD1Index(db,{normalizer:'different'}),/activation conflict/);
  assert.equal((await index.lookupCandidates('fixture','Quartz')).status,'ready');
  const next=createD1Index(db,{normalizer:'next'});
  const current=await db.prepare('SELECT target FROM recall_control').first('target');
  await initializeD1Index(db,{normalizer:'next',replace:current});
  assert.equal((await index.advance()).committed,0);await next.advance();
  assert.equal((await next.lookupCandidates('fixture','Quartz')).status,'ready');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM recall_activation').first()).n,0);
 }finally{await mf.dispose();}
});

test('concurrent D1 initialization does not repeatedly enqueue a completed backfill',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-11-01',d1Databases:{DB:'async-init'},outboundService(){throw Error('Unexpected network');}}));
 try{
  const db=await mf.getD1Database('DB'),schema=(await readFile(new URL('../../schema.sql',import.meta.url),'utf8')).split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' ');
  await db.exec(schema);await db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  await db.prepare("INSERT INTO notes VALUES('fixture.md','Orchid','orchid',6,'2026-01-01',NULL,'2026-01-01','fixture')").run();
  await Promise.all([initializeD1Index(db),initializeD1Index(db)]);
  const index=createD1Index(db);assert.equal(await index.pending('fixture'),1);await index.advance();
  await Promise.all([initializeD1Index(db),initializeD1Index(db)]);
  assert.equal(await index.pending('fixture'),0);assert.equal((await index.advance()).committed,0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM recall_activation').first()).n,0);
 }finally{await mf.dispose();}
});

test('D1 initialization refuses an unidentified partial index without adopting it',async()=>{
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("fixture");}}',compatibilityDate:'2026-11-01',d1Databases:{DB:'partial-index'},outboundService(){throw Error('Unexpected network');}}));
 try{
  const db=await mf.getD1Database('DB'),schema=(await readFile(new URL('../../schema.sql',import.meta.url),'utf8')).split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' ');
  await db.exec(schema);
  await db.prepare('CREATE TABLE recall_chunk(private_payload TEXT)').run();
  await db.prepare("INSERT INTO recall_chunk VALUES('preserve me')").run();
  await assert.rejects(initializeD1Index(db),/separately verified migration/);
  assert.equal(await db.prepare('SELECT private_payload FROM recall_chunk').first('private_payload'),'preserve me');
  assert.equal(await db.prepare("SELECT name FROM sqlite_master WHERE name='recall_schema_identity'").first(),null);
 }finally{await mf.dispose();}
});
