import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {appendActivity} from '../src/activity.js';
import {retrieveContext} from '../src/retrieval.js';

test('two questions retain evidence for both subjects despite a crowded first lane',async()=>{
 const f=fixture();try{
  const put=async(id:string,summary:string)=>appendActivity(f.env,{
   project:'garden',project_name:'Garden',task_id:id,task_name:'Work',event_id:id,
   agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',
   occurred_at:'2026-01-01T00:00:00Z',kind:'result',status:'completed',summary,
  },f.fetcher);
  for(let i=0;i<8;i++)await put('garden_a'+i,'温室灌溉系统验收进度：已完成第'+i+'区。');
  await put('garden_b1','苗圃预算为三万元。');
  const query='温室灌溉系统验收进度和苗圃预算分别是什么？';
  const result=await retrieveContext(f.env,{query,limit:5},f.fetcher);
  assert.ok(result.matches.some(h=>h.id==='garden_b1'));
  assert.ok(result.matches.some(h=>h.id.startsWith('garden_a')));
  assert.equal(result.matches.length,5);
  const parts=result.routing.steps.filter(s=>s.route==='dimension');
  assert.equal(parts.length,2);
  assert.ok(parts.every(s=>result.matches.some(h=>h.source.path===s.path)));
  assert.equal(new Set(parts.map(s=>s.path)).size,2);
  assert.ok(result.routing.steps.filter(s=>s.query).length<=3);
  const focused=await retrieveContext(f.env,{query,focus:['温室'],limit:5},f.fetcher);
  assert.ok(focused.matches.every(h=>h.id.startsWith('garden_a')));
  assert.ok(!focused.routing.steps.some(s=>s.route==='dimension'));
  assert.equal(new Set(result.matches.map(h=>h.source.path)).size,5);
  const short=await retrieveContext(f.env,{query,limit:2},f.fetcher);
  assert.equal(short.matches.length,2);
  assert.ok(short.matches.some(h=>h.id==='garden_b1'));
  const past=await retrieveContext(f.env,{query,as_of:'2025-12-01T00:00:00Z'},f.fetcher);
  assert.equal(past.matches.length,0);
  const lexical=await retrieveContext(f.env,{query,strategy:'lexical',limit:5},f.fetcher);
  assert.ok(!lexical.matches.some(h=>h.id==='garden_b1'));
 }finally{f.sql.close();}
});

test('explicit current mode and topic boundaries exclude stale and unrelated records',async()=>{
 const f=fixture();try{
  const put=async(id:string,project:string,day:string,summary:string)=>appendActivity(f.env,{
   project,project_name:project,task_id:'planning',task_name:'Plan',event_id:id,
   agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',
   occurred_at:day+'T00:00:00Z',kind:'result',status:'completed',summary,
  },f.fetcher);
  await put('water_old','garden','2026-01-01','旧灌溉预算五万元。');
  await put('water_now','garden','2026-01-02','最新灌溉预算三万元。');
  await put('tree_now','orchard','2026-01-02','果树产量两吨。');
  const query='灌溉预算和果树产量分别是多少？';
  const current=await retrieveContext(f.env,{query,mode:'current'},f.fetcher);
  assert.ok(current.routing.steps.some(s=>s.route==='dimension'));
  assert.deepEqual(current.matches.map(h=>h.id).sort(),['tree_now','water_now']);
  const scoped=await retrieveContext(f.env,{query,topics:['garden'],mode:'current'},f.fetcher);
  assert.deepEqual(scoped.matches.map(h=>h.id),['water_now']);
  const single=await retrieveContext(f.env,{query:'果树和花卉的种植要求是什么？'},f.fetcher);
  assert.ok(!single.routing.steps.some(s=>s.route==='dimension'));
 }finally{f.sql.close();}
});
