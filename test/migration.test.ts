import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

test('activity migration is additive, repeatable and matches fresh install schema', () => {
  const db=new DatabaseSync(':memory:');
  const fresh=new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE notes(path TEXT PRIMARY KEY,content TEXT NOT NULL,lower_content TEXT NOT NULL,bytes INTEGER NOT NULL,modified TEXT,etag TEXT,indexed_at TEXT NOT NULL,seen_generation TEXT NOT NULL DEFAULT ''); CREATE TABLE index_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL); INSERT INTO notes(path,content,lower_content,bytes,indexed_at) VALUES('demo.md','Preserved','preserved',9,'fixture'); INSERT INTO index_meta VALUES('root','fixture');");
    const migration=readFileSync(new URL('../migrations/0001_shared_activity.sql',import.meta.url),'utf8');
    db.exec(migration);db.exec(migration);
    assert.equal(db.prepare('SELECT content FROM notes').get()!.content,'Preserved');
    assert.equal(db.prepare('SELECT value FROM index_meta').get()!.value,'fixture');
    fresh.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
    assert.deepEqual(db.prepare('PRAGMA table_info(shared_activity)').all(),fresh.prepare('PRAGMA table_info(shared_activity)').all());
    const freshIndexes=new Set((fresh.prepare('PRAGMA index_list(shared_activity)').all() as {name:string}[]).map(row=>row.name));
    for(const row of db.prepare('PRAGMA index_list(shared_activity)').all() as {name:string}[])assert.ok(freshIndexes.has(row.name));
  } finally {db.close();fresh.close();}
});

test('V3 migration preserves Activity and note data and matches fresh schema',()=>{
 const db=new DatabaseSync(':memory:'),fresh=new DatabaseSync(':memory:');
 try{
  const schema=readFileSync(new URL('../schema.sql',import.meta.url),'utf8');
  db.exec(schema.split('-- Additive only;')[0]);
  db.exec("INSERT INTO shared_activity(vault,event_id,payload,fingerprint,project,task_id,occurred_at,recorded_at) VALUES('fixture','preserved','{}','hash','demo','task','2026','2026')");
  const migration=readFileSync(new URL('../migrations/0002_personal_memory.sql',import.meta.url),'utf8');
  db.exec(migration);db.exec(migration);fresh.exec(schema);
  assert.equal(db.prepare('SELECT event_id FROM shared_activity').get()!.event_id,'preserved');
  for(const table of ['personal_memory','memory_views']){
    assert.deepEqual(db.prepare(`PRAGMA table_info(${table})`).all(),fresh.prepare(`PRAGMA table_info(${table})`).all());
    const freshIndexes=new Set((fresh.prepare(`PRAGMA index_list(${table})`).all() as {name:string}[]).map(r=>r.name));
    for(const row of db.prepare(`PRAGMA index_list(${table})`).all() as {name:string}[])assert.ok(freshIndexes.has(row.name));
  }
 }finally{db.close();fresh.close();}
});

test('recall miss migration is additive, repeatable and matches fresh schema',()=>{
 const db=new DatabaseSync(':memory:'),fresh=new DatabaseSync(':memory:');
 try{
  const schema=readFileSync(new URL('../schema.sql',import.meta.url),'utf8');
  db.exec(schema.split('-- Reports of questions')[0]);
  db.exec("INSERT INTO personal_memory(vault,memory_id,topic,type,payload,fingerprint,dedup_key,revision,occurred_at,recorded_at) VALUES('fixture','preserved','demo','preference','{}','hash','key',1,'2026','2026')");
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='missed_recalls'").get(),undefined);
  const migration=readFileSync(new URL('../migrations/0003_missed_recalls.sql',import.meta.url),'utf8');
  db.exec(migration);db.exec(migration);fresh.exec(schema);
  assert.equal(db.prepare('SELECT memory_id FROM personal_memory').get()!.memory_id,'preserved');
  assert.deepEqual(db.prepare('PRAGMA table_info(missed_recalls)').all(),fresh.prepare('PRAGMA table_info(missed_recalls)').all());
  assert.deepEqual(db.prepare('PRAGMA index_list(missed_recalls)').all(),fresh.prepare('PRAGMA index_list(missed_recalls)').all());
 }finally{db.close();fresh.close();}
});

test('semantic budget migration is repeatable and cannot reset reservations',t=>{
 const db=new DatabaseSync(':memory:'),fresh=new DatabaseSync(':memory:');
 t.after(()=>{db.close();fresh.close()});
 const migration=readFileSync(new URL('../migrations/0004_semantic_daily_usage.sql',import.meta.url),'utf8');
 fresh.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
 db.exec(migration);
 db.prepare("INSERT INTO semantic_daily_usage VALUES(date('now'),500)").run();
 db.exec(migration);
 assert.equal(db.prepare('SELECT reserved FROM semantic_daily_usage').get()?.reserved,500);
 assert.throws(()=>db.prepare('UPDATE semantic_daily_usage SET reserved=501').run(),/CHECK/);
 const schema="SELECT sql FROM sqlite_master WHERE name='semantic_daily_usage'";
 assert.deepEqual(db.prepare(schema).get(),fresh.prepare(schema).get());
});

test('v1 perf index migration 0008 is additive, repeatable, preserves data and matches fresh schema',t=>{
 const db=new DatabaseSync(':memory:'),fresh=new DatabaseSync(':memory:');
 t.after(()=>{db.close();fresh.close();});
 db.exec(readFileSync(new URL('../migrations/0001_shared_activity.sql',import.meta.url),'utf8'));
 const insert=db.prepare('INSERT INTO shared_activity(vault,event_id,payload,fingerprint,project,task_id,occurred_at,recorded_at,vault_synced) VALUES(?,?,?,?,?,?,?,?,?)');
 insert.run('fixture','ev_base_0001',JSON.stringify({evidence:'user_statement',summary:'Initial task state'}),'hash1','demo','task-a','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',1);
 insert.run('fixture','ev_corr_0002',JSON.stringify({evidence:'observed_action',supersedes:'ev_base_0001',summary:'Corrected state'}),'hash2','demo','task-a','2026-01-02T00:00:00.000Z','2026-01-02T00:00:00.000Z',0);
 insert.run('fixture','ev_prop_0003',JSON.stringify({evidence:'assistant_proposal',summary:'Proposal only'}),'hash3','demo','task-a','2026-01-03T00:00:00.000Z','2026-01-03T00:00:00.000Z',1);
 const beforeNames=new Set((db.prepare('PRAGMA index_list(shared_activity)').all() as {name:string}[]).map(r=>r.name));
 for(const name of ['shared_activity_supersedes','shared_activity_task_evidence','shared_activity_pending'])assert.equal(beforeNames.has(name),false);
 const migration=readFileSync(new URL('../migrations/0008_perf_indexes.sql',import.meta.url),'utf8');
 db.exec(migration);db.exec(migration);
 fresh.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
 assert.equal((db.prepare('SELECT COUNT(*) AS n FROM shared_activity').get() as {n:number}).n,3);
 assert.equal((db.prepare("SELECT json_extract(payload,'$.supersedes') AS s FROM shared_activity WHERE event_id='ev_corr_0002'").get() as {s:string}).s,'ev_base_0001');
 assert.deepEqual(db.prepare('PRAGMA table_info(shared_activity)').all(),fresh.prepare('PRAGMA table_info(shared_activity)').all());
 assert.deepEqual(db.prepare('PRAGMA index_list(shared_activity)').all(),fresh.prepare('PRAGMA index_list(shared_activity)').all());
 const indexSql="SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='shared_activity' AND sql IS NOT NULL ORDER BY name";
 assert.deepEqual(db.prepare(indexSql).all(),fresh.prepare(indexSql).all());
});

test('v1.1 FTS5 and semantic vectors migration 0009 is additive, repeatable, preserves data and matches fresh schema',t=>{
 const db=new DatabaseSync(':memory:'),fresh=new DatabaseSync(':memory:');
 t.after(()=>{db.close();fresh.close();});
 const schema=readFileSync(new URL('../schema.sql',import.meta.url),'utf8');
 const pre0009=schema.split('-- Additive v1.1.0 migration:')[0];
 db.exec(pre0009);
 db.prepare('INSERT INTO notes(path,content,lower_content,bytes,indexed_at) VALUES(?,?,?,?,?)').run('notes/preserved.md','Preserved body','preserved body',14,'2026-01-01T00:00:00Z');
 db.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
 db.prepare("INSERT INTO personal_memory(vault,memory_id,topic,type,payload,fingerprint,dedup_key,revision,occurred_at,recorded_at) VALUES('fixture','mem_preserved','demo','preference','{}','fp','dk',1,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run();
 for(const name of ['notes_fts_meta','notes_fts','semantic_vectors']){
  assert.equal(db.prepare('SELECT name FROM sqlite_master WHERE name=?').get(name),undefined);
 }
 const migration=readFileSync(new URL('../migrations/0009_v1_1_fts_and_vectors.sql',import.meta.url),'utf8');
 db.exec(migration);
 db.exec(migration);
 fresh.exec(schema);
 assert.equal((db.prepare('SELECT content FROM notes WHERE path=?').get('notes/preserved.md') as {content:string}).content,'Preserved body');
 assert.equal((db.prepare("SELECT value FROM index_meta WHERE key='root'").get() as {value:string}).value,'fixture');
 assert.equal((db.prepare("SELECT memory_id FROM personal_memory WHERE memory_id='mem_preserved'").get() as {memory_id:string}).memory_id,'mem_preserved');
 for(const table of ['notes_fts_meta','semantic_vectors']){
  const freshCols=new Set((fresh.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[]).map(r=>r.name));
  for(const col of db.prepare(`PRAGMA table_info(${table})`).all() as {name:string}[])assert.ok(freshCols.has(col.name));
  const freshIndexes=new Set((fresh.prepare(`PRAGMA index_list(${table})`).all() as {name:string}[]).map(r=>r.name));
  for(const idx of db.prepare(`PRAGMA index_list(${table})`).all() as {name:string}[])assert.ok(freshIndexes.has(idx.name));
 }
 assert.deepEqual(
  db.prepare("SELECT name,sql FROM sqlite_master WHERE name IN ('notes_fts','semantic_vectors_vault_kind') ORDER BY name").all(),
  fresh.prepare("SELECT name,sql FROM sqlite_master WHERE name IN ('notes_fts','semantic_vectors_vault_kind') ORDER BY name").all(),
 );
 // Verify FTS5 virtual table works and semantic_vectors CHECK constraint is enforced.
 db.prepare('INSERT INTO notes_fts(path,atoms) VALUES(?,?)').run('notes/preserved.md','wpreserved wbody');
 assert.deepEqual((db.prepare('SELECT path FROM notes_fts WHERE atoms MATCH ?').all('"wpreserved"') as {path:string}[]).map(r=>r.path),['notes/preserved.md']);
 assert.throws(
  ()=>db.prepare("INSERT INTO semantic_vectors VALUES('fixture','note','bad','topic','type','hash','model',4,X'01020304','2026-01-01T00:00:00Z')").run(),
  /CHECK/,
 );
});
