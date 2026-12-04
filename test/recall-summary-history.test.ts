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

test('a question about an earlier task result reaches that event unless current state is requested',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'kiln-lab',project_name:'Kiln Lab',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action' as const,status:'completed' as const};
  await appendActivity(f.env,{...common,task_id:'firing',task_name:'Firing',event_id:'kiln-glaze-result',occurred_at:'2026-01-01T00:00:00Z',kind:'result',summary:'窑炉第一轮试烧完成，釉面出现针孔，改用慢速降温。'},f.fetcher);
  await appendActivity(f.env,{...common,task_id:'firing',task_name:'Firing',event_id:'kiln-shelf-progress',occurred_at:'2026-02-01T00:00:00Z',kind:'progress',summary:'窑炉层板已更换，等待排期。'},f.fetcher);
  await appendActivity(f.env,{...common,task_id:'cause',task_name:'Cause',event_id:'kiln-wrong-cause',occurred_at:'2026-01-02T00:00:00Z',kind:'result',summary:'窑炉第一轮试烧的釉面针孔来自过期釉料。'},f.fetcher);
  await appendActivity(f.env,{...common,task_id:'cause',task_name:'Cause',event_id:'kiln-cause-fixed',occurred_at:'2026-01-03T00:00:00Z',kind:'correction',supersedes:'kiln-wrong-cause',summary:'更正：原因尚未确认。'},f.fetcher);
  const query='窑炉第一轮试烧的釉面出了什么状况？';
  const auto=await retrieveContext(f.env,{query,limit:5},f.fetcher);
  assert.ok(auto.matches.some(hit=>hit.id==='kiln-glaze-result'));
  assert.ok(!auto.matches.some(hit=>hit.id==='kiln-wrong-cause'));
  assert.ok(auto.routing.gaps.some(gap=>gap.startsWith('Earlier events of a task')));
  const current=await retrieveContext(f.env,{query,mode:'current',limit:5},f.fetcher);
  assert.ok(!current.matches.some(hit=>hit.id==='kiln-glaze-result'));
  const status=await retrieveContext(f.env,{query:'窑炉试烧目前进展如何？',limit:5},f.fetcher);
  assert.ok(!status.routing.steps.some(step=>step.route==='earlier-task-events'));
 }finally{f.sql.close();}
});

test('a record that only quotes the question does not outrank the record answering it',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'expo-plan',project_name:'Expo Plan',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action' as const,kind:'result' as const,status:'completed' as const,occurred_at:'2026-01-01T00:00:00Z'};
  const query='陶艺展的开幕日期最后定在哪一天？';
  await appendActivity(f.env,{...common,task_id:'checklist',task_name:'Checklist',event_id:'expo-open-questions',summary:'整理了待确认清单。',details:`清单：${query}场地押金由谁支付？`},f.fetcher);
  await appendActivity(f.env,{...common,task_id:'schedule',task_name:'Schedule',event_id:'expo-opening-date',summary:'陶艺展开幕日期定在五月三日。'},f.fetcher);
  const result=await recallMemory(f.env,{query,limit:5});
  assert.equal(result.matches[0]?.id,'expo-opening-date');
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

test('a question-and-answer record is returned even when the answer shares no words with the question',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'expo-plan',project_name:'Expo Plan',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action' as const,kind:'result' as const,status:'completed' as const,occurred_at:'2026-01-01T00:00:00Z'};
  const query='陶艺展的开幕日期最后定在哪一天？';
  const shapes:[string,{summary:string;details?:string}][]=[
   ['expo-qa-marked',{summary:`问：${query}`,details:'答：五月三日。'}],
   ['expo-qa-details',{summary:query,details:'五月三日。'}],
   ['expo-qa-inline',{summary:`${query}五月三日。`}],
   ['expo-qa-other-label',{summary:`${query}最终：五月三日。`}],
  ];
  for(const [index,[event_id,body]] of shapes.entries())await appendActivity(f.env,{...common,task_id:`qa-${index}`,task_name:'QA',event_id,...body},f.fetcher);
  const result=await recallMemory(f.env,{query,limit:5});
  for(const [event_id] of shapes)assert.ok(result.matches.some(hit=>hit.id===event_id),event_id);
 }finally{f.sql.close();}
});

test('an explicit time range keeps the earlier-event lane off',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'kiln-lab',project_name:'Kiln Lab',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action' as const,status:'completed' as const};
  await appendActivity(f.env,{...common,task_id:'firing',task_name:'Firing',event_id:'kiln-glaze-result',occurred_at:'2026-01-01T00:00:00Z',kind:'result',summary:'窑炉第一轮试烧完成，釉面出现针孔，改用慢速降温。'},f.fetcher);
  await appendActivity(f.env,{...common,task_id:'firing',task_name:'Firing',event_id:'kiln-shelf-progress',occurred_at:'2026-02-01T00:00:00Z',kind:'progress',summary:'窑炉层板已更换，等待排期。'},f.fetcher);
  const ranged=await retrieveContext(f.env,{query:'窑炉第一轮试烧的釉面出了什么状况？',to:'2026-02-15T00:00:00Z',limit:5},f.fetcher);
  assert.ok(!ranged.routing.steps.some(step=>step.route==='earlier-task-events'));
  assert.ok(!ranged.matches.some(hit=>hit.id==='kiln-glaze-result'));
 }finally{f.sql.close();}
});
