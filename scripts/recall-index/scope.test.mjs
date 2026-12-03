import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from '../../test/activity-fixture.ts';
import {captureMemory,MEMORY_SCOPE} from '../../src/memory.ts';
import {appendActivity} from '../../src/activity.ts';
import {createPrototypeIndex} from './prototype.mjs';
import {recallMemory} from '../../src/recall.ts';

function drain(index){for(let i=0;i<20;i++){if(!index.advance().attempted)return;}throw Error('Index did not converge');}
const ids=result=>new Set(result.candidates.map(c=>c.id));

test('index scope preserves current heads, historical boundaries and personal-memory type filters',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={topic:'work-location',type:'preference',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',authorization_ref:'fixture'};
  await captureMemory(f.env,{...common,memory_id:'orchid_older',summary:'Orchid 原始偏好',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  await captureMemory(f.env,{...common,memory_id:'orchid_latest',summary:'Orchid 更新偏好',occurred_at:'2026-02-01T00:00:00Z',valid_from:'2026-02-01T00:00:00Z',supersedes:'orchid_older'},[MEMORY_SCOPE],f.fetcher);
  await captureMemory(f.env,{...common,topic:'expired-state',memory_id:'orchid_expired',summary:'Orchid 过期状态',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z',valid_until:'2026-01-02T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  const event={project:'orchid-lab',project_name:'Orchid Lab',task_id:'release',task_name:'Release',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',kind:'progress',status:'in_progress'};
  await appendActivity(f.env,{...event,event_id:'orchid_old_event',summary:'Orchid 原始状态',occurred_at:'2026-01-01T00:00:00Z'},f.fetcher);
  await appendActivity(f.env,{...event,event_id:'orchid_new_event',summary:'Orchid 更新状态',occurred_at:'2026-02-01T00:00:00Z'},f.fetcher);
  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run('orchid.md','Orchid note','orchid note',11,'2026-01-01',null,'2026-01-01','fixture');
  const index=createPrototypeIndex(f.sql);drain(index);
  const current=ids(index.lookupCandidates('fixture','Orchid',{as_of:'2026-03-01T00:00:00Z'}));
  assert.ok(!current.has('orchid_older'));assert.ok(!current.has('orchid_expired'));assert.ok(!current.has('orchid_old_event'));
  assert.ok(current.has('orchid_latest'));assert.ok(current.has('orchid_new_event'));
  const typed=ids(index.lookupCandidates('fixture','Orchid',{types:['preference'],as_of:'2026-03-01T00:00:00Z'}));
  assert.deepEqual(typed,new Set(['orchid_latest']));
  const past=ids(index.lookupCandidates('fixture','Orchid',{mode:'timeline',as_of:'2026-01-15T00:00:00Z'}));
  assert.ok(past.has('orchid_older'));assert.ok(past.has('orchid_old_event'));
  assert.ok(!past.has('orchid_latest'));assert.ok(!past.has('orchid_new_event'));
  const topic=ids(index.lookupCandidates('fixture','Orchid',{topics:['work-location'],as_of:'2026-03-01T00:00:00Z'}));
  assert.deepEqual(topic,new Set(['orchid_latest']));
  const ranged=ids(index.lookupCandidates('fixture','Orchid',{from:'2026-02-01T00:00:00Z',to:'2026-02-02T00:00:00Z'}));
  assert.deepEqual(ranged,new Set(['orchid_latest','orchid_new_event']));
  for(const options of [{},{mode:'timeline'},{types:['preference']},{topics:['work-location']},{focus:['Orchid']},{from:'2026-02-01T00:00:00Z',to:'2026-02-02T00:00:00Z'}]){
   const legacy=await recallMemory(f.env,{query:'Orchid',limit:50,...options});
   assert.deepEqual(ids(index.lookupCandidates('fixture','Orchid',options)),new Set(legacy.matches.map(h=>h.id)));
  }
 }finally{f.sql.close();}
});

test('literal focus preserves ASCII boundaries, Unicode spellings and long whole words',()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  for(const [path,body] of [['alpha.md','Orchid alpha'],['alphabet.md','Orchid alphabet'],['kelvin.md','Orchid Kk'],['fullwidth.md','Orchid ＡＬＰＨＡ'],['mixedwidth.md','Orchid Ａｌｐｈａ'],['long.md','Orchid '+ 'a'.repeat(80)]])
   f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,body,body.toLowerCase(),body.length,null,null,'2026-01-01','fixture');
  const index=createPrototypeIndex(f.sql);drain(index);
  assert.deepEqual(ids(index.lookupCandidates('fixture','Orchid',{focus:['alpha']})),new Set(['alpha.md','fullwidth.md']));
  assert.equal(index.lookupCandidates('fixture','Orchid',{focus:['Kk']}).candidates.length,0);
  assert.deepEqual(ids(index.lookupCandidates('fixture','Orchid',{focus:['a'.repeat(80)]})),new Set(['long.md']));
  assert.equal(index.lookupCandidates('fixture','Orchid',{focus:['missing-literal']} ).candidates.length,0);
 }finally{f.sql.close();}
});
