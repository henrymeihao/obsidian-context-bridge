import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {recallMemory} from '../src/recall.js';
import {retrieveContext} from '../src/retrieval.js';
import {captureMemory,MEMORY_SCOPE} from '../src/memory.js';
import {appendActivity} from '../src/activity.js';

test('summary-only memories and activities remain searchable and focusable',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  await captureMemory(f.env,{memory_id:'ceramic-choice',topic:'maker-choice',type:'decision',summary:'陶艺作品使用青色釉面。',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z',authorization_ref:'fixture'},[MEMORY_SCOPE],f.fetcher);
  await appendActivity(f.env,{event_id:'ceramic-result',project:'maker-lab',project_name:'Maker Lab',task_id:'delivery',task_name:'Delivery',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',occurred_at:'2026-01-01T00:00:00Z',kind:'result',status:'completed',summary:'陶艺作品使用青色釉面。'},f.fetcher);
  for(const focus of [undefined,['陶艺']]){
   const result=await recallMemory(f.env,{query:'青色釉面',focus,limit:5});
   assert.ok(result.matches.some(hit=>hit.id==='ceramic-choice'));
   assert.ok(result.matches.some(hit=>hit.id==='ceramic-result'));
  }
 }finally{f.sql.close();}
});

test('last-time and once questions retain historical decisions but explicit current never broadens',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'orchid-lab',project_name:'Orchid Lab',task_id:'layout',task_name:'Layout',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'user_statement' as const};
  await appendActivity(f.env,{...common,event_id:'layout-old',occurred_at:'2026-01-01T00:00:00Z',kind:'decision',status:'completed',summary:'产品手册编排先讲导入再讲图表。',details:'原先在两种编排之间选择。'},f.fetcher);
  await appendActivity(f.env,{...common,event_id:'layout-new',occurred_at:'2026-02-01T00:00:00Z',kind:'result',status:'completed',summary:'产品手册送去印刷。',details:'后续任务完成。'},f.fetcher);
  for(const query of ['上次修改产品手册时，最后如何调整编排的？','我曾经怎么调整产品手册编排？']){
   const result=await retrieveContext(f.env,{query,limit:5},f.fetcher);
   assert.equal(result.mode,'timeline');
   assert.ok(result.matches.some(hit=>hit.id==='layout-old'));
   const current=await retrieveContext(f.env,{query,mode:'current',limit:5},f.fetcher);
   assert.ok(!current.matches.some(hit=>hit.id==='layout-old'));
  }
 }finally{f.sql.close();}
});

test('event-evidence prefill keeps the direct activity record ahead of generic lexical decoys',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'shared-context',project_name:'Shared Context',task_id:'recall-eval',task_name:'Recall Eval',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action' as const,kind:'result' as const,status:'completed' as const};
  await appendActivity(f.env,{...common,event_id:'baseline-target',occurred_at:'2026-01-02T00:00:00Z',summary:'已建立本地1000篇Markdown的10题场景评估，并实际复查生产三问。',details:'宽题存在偏题与候选截断。'},f.fetcher);
  for(let i=0;i<6;i++)await appendActivity(f.env,{...common,event_id:`baseline-decoy-${i}`,occurred_at:`2026-01-0${3+i}T00:00:00Z`,summary:`Obsidian 召回基线检查发现的问题 ${i}：候选截断与排序噪声。`},f.fetcher);
  const result=await retrieveContext(f.env,{query:'最近对 Obsidian 召回做基线检查，实际发现了哪些问题？',limit:5},f.fetcher);
  assert.equal(result.matches[0]?.id,'baseline-target');
 }finally{f.sql.close();}
});

test('human code-review paraphrases retrieve the saved rationale without a query-shaped title',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  await captureMemory(f.env,{memory_id:'release-review',topic:'release-policy',type:'decision',summary:'发布流程由人审裁定。',context:'自动工具可能漏掉业务约束，人审重点转向高风险和跨模块大改。',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z',authorization_ref:'fixture'},[MEMORY_SCOPE],f.fetcher);
  for(const query of ['为什么还需要人工审查？','Why do we still need human review?']){
   const result=await recallMemory(f.env,{query,limit:5});
   assert.ok(result.matches.some(hit=>hit.id==='release-review'));
  }
 }finally{f.sql.close();}
});

test('career and life reflection preserves both dimensions rather than only a matching template',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  for(const [path,text] of [
   ['personal/work.md','工作收获：我完成一次性能优化，准备整理个人贡献。'],
   ['personal/life.md','旅行体验：我独自走完山路，意识到休息和探索同样重要。'],
   ['manual/职业发展和生活目标阶段性反思.md','职业发展、生活目标、阶段性反思通用模板。'],
  ])f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,text,text.toLowerCase(),text.length,null,null,'2026-01-01','fixture');
  const query='我之前对职业发展和生活目标有哪些阶段性反思？';
  const result=await retrieveContext(f.env,{query,limit:5},f.fetcher);
  assert.ok(result.matches.some(hit=>hit.id==='personal/work.md'));
  assert.ok(result.matches.some(hit=>hit.id==='personal/life.md'));
  const constrained=await retrieveContext(f.env,{query,focus:['工作'],limit:5},f.fetcher);
  assert.ok(!constrained.matches.some(hit=>hit.id==='personal/life.md'));
 }finally{f.sql.close();}
});
