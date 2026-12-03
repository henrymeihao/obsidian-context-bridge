import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from '../../test/activity-fixture.ts';
import {appendActivity} from '../../src/activity.ts';
import {captureMemory,MEMORY_SCOPE} from '../../src/memory.ts';
import {relevance,queryTerms} from '../../src/recall-query.ts';
import {createPrototypeIndex,definitionId} from './prototype.mjs';

function note(f,path,body){f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,body,body.toLowerCase(),body.length,null,'fixture','2026-01-01','fixture');}
function drain(index){for(let i=0;i<20;i++){const step=index.advance();if(!step.attempted)return;}throw Error('Index did not converge');}
function setup(){const f=fixture();f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();return f;}

test('canonical changes, deletion/recreation and replay do not publish stale candidates',()=>{
 const f=setup();try{
  note(f,'fixture.md','Orchid 原始内容');const index=createPrototypeIndex(f.sql);
  assert.equal(index.lookupCandidates('fixture','Orchid').status,'pending');drain(index);
  assert.equal(index.lookupCandidates('fixture','Orchid').candidates.length,1);
  f.sql.prepare('UPDATE notes SET content=?,lower_content=? WHERE path=?').run('Quartz 新内容','quartz 新内容','fixture.md');
  assert.equal(index.lookupCandidates('fixture','Orchid').status,'pending');drain(index);
  assert.equal(index.lookupCandidates('fixture','Orchid').candidates.length,0);
  f.sql.prepare('UPDATE notes SET content=?,lower_content=?').run('Orchid 第二次','orchid 第二次');
  let once=true;index.advance({beforeCommit(){if(once){once=false;f.sql.prepare('DELETE FROM notes').run();note(f,'fixture.md','Helios 重新创建');}}});
  assert.equal(index.lookupCandidates('fixture','Orchid').status,'pending');drain(index);
  assert.equal(index.lookupCandidates('fixture','Helios').candidates.length,1);
  assert.equal(index.lookupCandidates('fixture','Orchid').candidates.length,0);
  assert.equal(index.advance().committed,0);
 }finally{f.sql.close();}
});

test('root switches and missing root metadata cannot reuse note candidates',()=>{
 const f=setup();try{
  note(f,'fixture.md','Orchid 内容');const index=createPrototypeIndex(f.sql);drain(index);
  f.sql.prepare("UPDATE index_meta SET value='different' WHERE key='root'").run();
  assert.equal(index.lookupCandidates('different','Orchid').status,'pending');drain(index);
  assert.equal(index.lookupCandidates('fixture','Orchid').candidates.length,0);
  assert.equal(index.lookupCandidates('different','Orchid').candidates.length,1);
  f.sql.prepare("DELETE FROM index_meta WHERE key='root'").run();drain(index);
  assert.equal(index.lookupCandidates('different','Orchid').candidates.length,0);
 }finally{f.sql.close();}
});

test('failed derived writes and rolled-back source changes retain the correct queue',()=>{
 const f=setup();try{
  const index=createPrototypeIndex(f.sql);drain(index);
  f.sql.exec('BEGIN');note(f,'rolled-back.md','Orchid');f.sql.exec('ROLLBACK');
  assert.equal(index.pending('fixture'),0);
  note(f,'fixture.md','Orchid');
  f.sql.exec("CREATE TRIGGER fail_derived AFTER INSERT ON recall_doc BEGIN SELECT RAISE(ABORT,'fixture_failure'); END");
  assert.throws(()=>index.advance(),/fixture_failure/);
  assert.equal(index.pending('fixture'),1);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM recall_doc').get().n,0);
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM recall_atoms').get().n,0);
  assert.equal(index.lookupCandidates('fixture','Orchid').status,'pending');
  f.sql.exec('DROP TRIGGER fail_derived');drain(index);
  assert.equal(index.lookupCandidates('fixture','Orchid').candidates.length,1);
 }finally{f.sql.close();}
});

test('durable personal memory remains indexable when its vault mirror is pending',async()=>{
 const f=setup();try{
  const index=createPrototypeIndex(f.sql);drain(index);f.fail=true;
  const memory={memory_id:'fixture_memory',topic:'orchid-choice',type:'decision',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',summary:'Orchid 是当前选择。',authorization_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'};
  const result=await captureMemory(f.env,memory,[MEMORY_SCOPE],f.fetcher);
  assert.equal(result.vault_synced,false);assert.equal(index.pending('fixture'),1);drain(index);
  assert.ok(index.lookupCandidates('fixture','Orchid').candidates.some(c=>c.kind==='memory'));
  await captureMemory(f.env,memory,[MEMORY_SCOPE],f.fetcher);assert.equal(index.pending('fixture'),0);
 }finally{f.sql.close();}
});

test('metadata-only note refresh and immutable activity retries do not rebuild text',async()=>{
 const f=setup();try{
  note(f,'fixture.md','Orchid 当前内容');const index=createPrototypeIndex(f.sql);drain(index);
  f.sql.prepare('UPDATE notes SET seen_generation=?,modified=?,etag=?').run('next','2026-02-01','next-etag');
  assert.equal(index.pending('fixture'),0);
  const event={project:'orchid-lab',project_name:'Orchid Lab',task_id:'release',task_name:'Release',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',kind:'progress',status:'in_progress',event_id:'orchid_release',occurred_at:'2026-01-01T00:00:00Z',summary:'Orchid 已部署，验收仍未完成。'};
  await appendActivity(f.env,event,f.fetcher);assert.equal(index.pending('fixture'),1);drain(index);
  await appendActivity(f.env,event,f.fetcher);assert.equal(index.pending('fixture'),0);
  assert.ok(index.lookupCandidates('fixture','Orchid').candidates.some(c=>c.kind==='activity'));
 }finally{f.sql.close();}
});

test('normalizer generation fences an older index worker',()=>{
 const f=setup();try{
  note(f,'fixture.md','Orchid 原始内容');const old=createPrototypeIndex(f.sql);drain(old);
  const fresh=createPrototypeIndex(f.sql,{normalizer:'nfkc-prototype-v2',replace:definitionId});
  assert.equal(old.lookupCandidates('fixture','Orchid').status,'pending');
  assert.equal(old.advance().committed,0);drain(fresh);
  assert.equal(fresh.lookupCandidates('fixture','Orchid').status,'ready');
  const restartedOld=createPrototypeIndex(f.sql);
  assert.equal(restartedOld.advance().committed,0);
  assert.equal(fresh.lookupCandidates('fixture','Orchid').status,'ready');
  assert.equal(old.lookupCandidates('fixture','Orchid').status,'pending');
 }finally{f.sql.close();}
});

test('interrupted index installation rolls back without changing canonical records',()=>{
 const f=setup();try{
  note(f,'fixture.md','Orchid 原始内容');
  f.sql.exec("CREATE TABLE recall_control(singleton INTEGER PRIMARY KEY,seq INTEGER NOT NULL,target TEXT NOT NULL)");
  f.sql.exec("CREATE TRIGGER fail_install BEFORE INSERT ON recall_control BEGIN SELECT RAISE(ABORT,'install_failure'); END");
  assert.throws(()=>createPrototypeIndex(f.sql),/install_failure/);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='recall_doc'").get().n,0);
  assert.equal(f.sql.prepare('SELECT content FROM notes').get().content,'Orchid 原始内容');
  f.sql.exec('DROP TRIGGER fail_install');const index=createPrototypeIndex(f.sql);drain(index);
  assert.equal(index.lookupCandidates('fixture','Orchid').candidates.length,1);
 }finally{f.sql.close();}
});

test('coarse atoms retain every positive reference match over varied normalized text',()=>{
 const f=setup();try{
  const texts=['我用ＡＩ工具做职业转型。','第十三阶段，我改变了职业目标。','stage-13 career goals','foo.bar [abc] 3.5 旅行','人生🐱写作','我','a/b','词语'.repeat(400),'a'.repeat(300)];
  texts.forEach((text,i)=>note(f,`fixture-${i}.md`,text));const index=createPrototypeIndex(f.sql);drain(index);
  for(const query of ['AI','职业转型','phase 13','[abc]','3.5','🐱','我','a/b','a'.repeat(300),'旅行','职业目标']){
   const found=index.lookupCandidates('fixture',query);assert.equal(found.status,'ready');
   const ids=new Set(found.candidates.map(c=>c.id));
   for(const [i,text] of texts.entries())if(relevance(text,`fixture-${i}.md`,queryTerms(query))>0)assert.ok(ids.has(`fixture-${i}.md`),`reference match was lost for fixture ${i}`);
  }
 }finally{f.sql.close();}
});

test('coarse indexing preserves literal SQL terms removed by stage normalization',()=>{
 const f=setup();try{
  note(f,'fixture.md','第十三阶段已经完成');const index=createPrototypeIndex(f.sql);drain(index);
  assert.deepEqual(index.lookupCandidates('fixture','阶段',{mode:'timeline'}).candidates.map(c=>c.id),['fixture.md']);
  assert.deepEqual(index.lookupCandidates('fixture','phase 13',{mode:'timeline'}).candidates.map(c=>c.id),['fixture.md']);
 }finally{f.sql.close();}
});

test('chunk overlap preserves atoms across boundaries and returns one source identity',()=>{
 const f=setup();try{
  const text='x'.repeat(32740)+'职业方向 career goals '+String.fromCodePoint(0x20000)+String.fromCodePoint(0x20001)+' '+ 'x'.repeat(300);
  note(f,'fixture.md',text);const index=createPrototypeIndex(f.sql);drain(index);
  for(const query of ['职业方向','career goals',String.fromCodePoint(0x20000)+String.fromCodePoint(0x20001),'x'.repeat(300)]){
   const result=index.lookupCandidates('fixture',query);assert.equal(result.status,'ready');
   assert.deepEqual(result.candidates.map(c=>c.id),['fixture.md']);
  }
  f.sql.prepare("UPDATE notes SET indexed_at='2026-02-01'").run();
  assert.equal(index.lookupCandidates('fixture','career goals').status,'pending');drain(index);
  assert.deepEqual(index.lookupCandidates('fixture','career goals').candidates.map(c=>c.id),['fixture.md']);
 }finally{f.sql.close();}
});

test('an old derived layout is rebuilt without altering canonical notes',()=>{
 const f=setup();try{
  note(f,'fixture.md','Orchid 原始内容');
  f.sql.exec("CREATE TABLE recall_control(singleton INTEGER PRIMARY KEY,seq INTEGER NOT NULL,target TEXT NOT NULL);INSERT INTO recall_control VALUES(1,1,'legacy')");
  f.sql.exec('CREATE TABLE recall_doc(key TEXT PRIMARY KEY,root TEXT,kind TEXT,id TEXT,seq INTEGER,normalizer TEXT,title TEXT,summary TEXT,body TEXT,atoms TEXT)');
  const unavailable=createPrototypeIndex(f.sql);assert.equal(unavailable.lookupCandidates('fixture','Orchid').status,'pending');
  const current=createPrototypeIndex(f.sql,{replace:'legacy'});assert.equal(current.lookupCandidates('fixture','Orchid').status,'pending');drain(current);
  assert.equal(f.sql.prepare('SELECT content FROM notes').get().content,'Orchid 原始内容');
  assert.deepEqual(current.lookupCandidates('fixture','Orchid').candidates.map(c=>c.id),['fixture.md']);
 }finally{f.sql.close();}
});

test('generated mirrors do not create index work and moves out of eligible notes remove old entries',()=>{
 const f=setup();try{
  const index=createPrototypeIndex(f.sql);drain(index);
  note(f,'Agent共享/活动记录/fixture.md','Orchid mirror');assert.equal(index.pending('fixture'),0);
  f.sql.prepare("UPDATE notes SET content='Updated Orchid mirror'").run();assert.equal(index.pending('fixture'),0);
  note(f,'ordinary.md','Orchid source');drain(index);
  assert.deepEqual(index.lookupCandidates('fixture','Orchid').candidates.map(c=>c.id),['ordinary.md']);
  f.sql.prepare("UPDATE notes SET path='Agent共享/项目/fixture.md' WHERE path='ordinary.md'").run();drain(index);
  assert.equal(index.lookupCandidates('fixture','Orchid').candidates.length,0);
 }finally{f.sql.close();}
});

test('database compaction preserves chunk identities and FTS source association',()=>{
 const f=setup();try{
  note(f,'first.md','Orchid');note(f,'second.md','Quartz');const index=createPrototypeIndex(f.sql);drain(index);
  f.sql.prepare("DELETE FROM notes WHERE path='first.md'").run();drain(index);
  const before=f.sql.prepare('SELECT chunk_id,doc_key,field,ordinal FROM recall_chunk ORDER BY chunk_id').all();
  f.sql.exec('VACUUM');
  assert.deepEqual(f.sql.prepare('SELECT chunk_id,doc_key,field,ordinal FROM recall_chunk ORDER BY chunk_id').all(),before);
  assert.deepEqual(index.lookupCandidates('fixture','Quartz').candidates.map(c=>c.id),['second.md']);
  assert.equal(index.lookupCandidates('fixture','Orchid').candidates.length,0);
 }finally{f.sql.close();}
});
