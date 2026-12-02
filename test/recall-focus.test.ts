import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {recallMemory,recallSchema} from '../src/recall.js';
import {captureMemory,MEMORY_SCOPE} from '../src/memory.js';
import {appendActivity} from '../src/activity.js';

test('literal focus gates all three stores before candidate caps without inventing relevance',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const insert=f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)');
  for(let i=0;i<100;i++)insert.run(`noise/旅行测试-${i}.md`,'旅行测试通过','旅行测试通过',20,null,null,'2026-01-01','fixture');
  insert.run('z/行程.md','琥珀岛旅行安排','琥珀岛旅行安排',20,null,null,'2026-01-01','fixture');
  const common={agent:'fixture',session_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',evidence:'user_statement' as const};
  await captureMemory(f.env,{...common,memory_id:'focus_memory',topic:'island',type:'decision',summary:'琥珀岛旅行安排',valid_from:common.occurred_at,authorization_ref:'fixture',source_refs:['fixture'],stance:'confirmed'},[MEMORY_SCOPE],f.fetcher);
  await appendActivity(f.env,{...common,event_id:'focus_activity',project:'island',project_name:'琥珀岛',task_id:'route',task_name:'路线',kind:'progress',status:'in_progress',summary:'旅行安排',sources:['fixture']},f.fetcher);
  const result=await recallMemory(f.env,{query:'旅行测试',focus:['琥珀岛'],limit:5});
  assert.deepEqual(new Set(result.matches.map(h=>h.kind)),new Set(['memory','activity','note']));
  assert.equal(result.candidate_truncated,false);
  assert.equal((await recallMemory(f.env,{query:'旅行',focus:['不存在的目的地']})).insufficient_evidence,true);
  assert.equal((await recallMemory(f.env,{query:'完全无关',focus:['琥珀岛']})).insufficient_evidence,true);
 }finally{f.sql.close();}
});

test('focus alternatives preserve English boundaries, width spellings and SQL literals',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const insert=f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)');
  for(const [path,text] of [['chair.md','chair plan'],['ai.md','AI plan'],['wide.md','ＡＩ plan'],['literal.md',"x' OR 1=1 -- plan"]])insert.run(path,text,text.toLowerCase(),20,null,null,'2026-01-01','fixture');
  assert.deepEqual(new Set((await recallMemory(f.env,{query:'plan',focus:['AI']})).matches.map(h=>h.id)),new Set(['ai.md','wide.md']));
  assert.deepEqual((await recallMemory(f.env,{query:'plan',focus:["x' OR 1=1 --"]})).matches.map(h=>h.id),['literal.md']);
  assert.equal(recallSchema.safeParse({query:'plan',focus:[' ']}).success,false);
  assert.equal(recallSchema.safeParse({query:'plan',focus:Array(9).fill('AI')}).success,false);
 }finally{f.sql.close();}
});

test('title-only matches cite the first nonblank source line; whitespace-only notes are not evidence',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const insert=f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)');
  insert.run('island-source.md','\r\n\r\n  Original evidence','\r\n\r\n  original evidence',30,null,null,'2026-01-01','fixture');
  insert.run('island-empty.md','\n \t\n','\n \t\n',5,null,null,'2026-01-01','fixture');
  const r=await recallMemory(f.env,{query:'island'});
  assert.deepEqual(r.matches.map(h=>h.id),['island-source.md']);
  assert.equal(r.matches[0].summary,'Original evidence');
  assert.equal(r.matches[0].source.startLine,3);
  assert.equal(r.candidate_truncated,true);
 }finally{f.sql.close();}
});
