import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {retrieveContext,type RetrievalOptions} from '../src/retrieval.js';
import {captureMemory,MEMORY_SCOPE} from '../src/memory.js';
import {appendActivity} from '../src/activity.js';
import {recallMemory,type RecallExecution} from '../src/recall.js';

function setup(){const f=fixture();f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();return f;}
function note(f:ReturnType<typeof setup>,path:string,text:string){f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,text,text.toLowerCase(),text.length,null,null,'2026-01-01','fixture');}
const noNetwork=(async()=>{throw Error('Unexpected network');}) as typeof fetch;
function localReader(f:ReturnType<typeof setup>){return (async(url:any,init?:RequestInit)=>{
 assert.equal(new URL(url).origin,'https://dav.jianguoyun.com');assert.ok(!init?.method||init.method==='GET');
 const path=decodeURIComponent(new URL(url).pathname).replace('/dav/fixture/','');
 const row=f.sql.prepare('SELECT content FROM notes WHERE path=?').get(path) as {content:string}|undefined;
 return row?new Response(row.content,{headers:{etag:'fixture-live'}}):new Response(null,{status:404});
}) as typeof fetch;}

test('identical history/current note reads are reused only within one request',async()=>{
 const f=setup();try{
  note(f,'notes/陶艺.md','陶艺选择：更喜欢亲手制作。');
  let scans=0;const prepare=f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
  f.env.SEARCH_DB.prepare=sql=>{
   const statement=prepare(sql);
   if(sql.includes('WITH candidates AS MATERIALIZED')){
    const all=statement.all.bind(statement);
    statement.all=async <T>()=>{scans++;return all<T>();};
   }
   return statement;
  };
  const query='我之前为什么选择陶艺？';
  const first=await retrieveContext(f.env,{query,limit:5},noNetwork);
  assert.ok(first.matches.some(h=>h.id==='notes/陶艺.md'));
  assert.equal(scans,1);
  const second=await retrieveContext(f.env,{query,limit:5},noNetwork);
  assert.equal(scans,2,'a later request must read again');
  assert.deepEqual(first.matches,second.matches);
  f.sql.prepare("UPDATE index_meta SET value='other-vault' WHERE key='root'").run();
  const wrong=await retrieveContext(f.env,{query,limit:5},noNetwork);
  assert.equal(wrong.matches.length,0);
 }finally{f.sql.close();}
});

test('note-read reuse is invalidated by an observed source version change',async()=>{
 const f=setup();try{
  note(f,'notes/陶艺.md','陶艺选择：原始记录。');
  let scans=0;const prepare=f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
  f.env.SEARCH_DB.prepare=sql=>{
   const statement=prepare(sql);
   if(sql.includes('WITH candidates AS MATERIALIZED')){
    const all=statement.all.bind(statement);
    statement.all=async <T>()=>{
     scans++;const rows=await all<T>();
     if(scans===1)f.sql.prepare('UPDATE notes SET content=?,lower_content=?,indexed_at=?').run('陶艺选择：更新记录。','陶艺选择：更新记录。','2026-02-01');
     return rows;
    };
   }
   return statement;
  };
  const r=await retrieveContext(f.env,{query:'我之前为什么选择陶艺？',limit:5},noNetwork);
  assert.equal(scans,2);
  assert.ok(r.matches.some(h=>h.summary.includes('更新记录')));
  assert.ok(!r.matches.some(h=>h.summary.includes('原始记录')));
 }finally{f.sql.close();}
});

test('different entity filters never share a note candidate query',async()=>{
 const f=setup();try{
  note(f,'notes/quartz.md','Quartz Lab 选择陶艺。');
  await appendActivity(f.env,{project:'quartz-lab',project_name:'Quartz Lab',task_id:'choice',task_name:'Choice',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'user_statement',event_id:'quartz_choice',occurred_at:'2026-01-01T00:00:00Z',kind:'decision',status:'completed',summary:'Quartz Lab 选择陶艺。'},f.fetcher);
  let scans=0;const prepare=f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
  f.env.SEARCH_DB.prepare=sql=>{
   const statement=prepare(sql);
   if(sql.includes('WITH candidates AS MATERIALIZED')){
    const all=statement.all.bind(statement);
    statement.all=async <T>()=>{scans++;return all<T>();};
   }
   return statement;
  };
  const r=await retrieveContext(f.env,{query:'Quartz Lab 当时为什么选择陶艺？',limit:5},noNetwork);
  assert.equal(scans,2,'the project-entity pass adds an independent literal filter');
  assert.ok(r.matches.some(h=>h.id==='quartz_choice'));
 }finally{f.sql.close();}
});

test('failed note reads are not retained or silently retried by request reuse',async()=>{
 const f=setup();try{
  note(f,'notes/陶艺.md','陶艺选择：亲手制作。');
  let scans=0;const prepare=f.env.SEARCH_DB.prepare.bind(f.env.SEARCH_DB);
  f.env.SEARCH_DB.prepare=sql=>{
   const statement=prepare(sql);
   if(sql.includes('WITH candidates AS MATERIALIZED')){
    const all=statement.all.bind(statement);
    statement.all=async <T>()=>{if(++scans===1)throw Error('D1_ERROR: overloaded');return all<T>();};
   }
   return statement;
  };
  const execution:RecallExecution={noteReads:new Map()};
  await assert.rejects(()=>recallMemory(f.env,{query:'陶艺选择',limit:5},execution));
  assert.equal(scans,1);assert.equal(execution.noteReads?.size,0);
  const recovered=await recallMemory(f.env,{query:'陶艺选择',limit:5},execution);
  assert.equal(scans,2);assert.ok(recovered.matches.some(h=>h.id==='notes/陶艺.md'));
 }finally{f.sql.close();}
});

test('past-tense questions retain earlier task decisions without broadening explicit current mode',async()=>{
 const f=setup();try{
  const common={project:'portfolio-lab',project_name:'Portfolio Lab',task_id:'positioning',task_name:'Positioning',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'user_statement' as const};
  await appendActivity(f.env,{...common,event_id:'positioning_old',occurred_at:'2026-01-01T00:00:00Z',kind:'decision',status:'completed',summary:'产品手册调整编排：先说明数据导入，再解释可选图表。'},f.fetcher);
  await appendActivity(f.env,{...common,event_id:'positioning_new',occurred_at:'2026-02-01T00:00:00Z',kind:'progress',status:'completed',summary:'产品手册排版完成，下一步印刷。'},f.fetcher);
  const query='以前修改产品手册，后来怎么调整编排？';
  const history=await retrieveContext(f.env,{query,limit:5},noNetwork);
  assert.equal(history.mode,'timeline');
  assert.ok(history.matches.some(h=>h.id==='positioning_old'));
  const current=await retrieveContext(f.env,{query,mode:'current',limit:5},noNetwork);
  assert.ok(!current.matches.some(h=>h.id==='positioning_old'));
 }finally{f.sql.close();}
});

test('question alone resolves an unseen project name and fetches actual current task corrections',async()=>{
 const f=setup();try{
  const common={project:'quartz-lab',project_name:'Quartz Lab',task_id:'measure',task_name:'Measurement',agent:'fixture',session_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',sources:['fixture'],evidence:'user_statement' as const};
  await appendActivity(f.env,{...common,event_id:'quartz_plan_old',kind:'decision',status:'planned',summary:'Quartz Lab next step: run an experiment.'},f.fetcher);
  await appendActivity(f.env,{...common,event_id:'quartz_corrected',occurred_at:'2026-01-02T00:00:00Z',kind:'correction',status:'completed',summary:'Quartz Lab correction: the experiment was a proposal, not authorized work.',supersedes:'quartz_plan_old'},f.fetcher);
  note(f,'noise/next-step.md','下一步 next step status');
  const r=await retrieveContext(f.env,{query:'Quartz Lab 下一步是什么？'},noNetwork);
  assert.equal(r.routing.intent,'project-continuation');
  assert.deepEqual('projects' in r.routing?r.routing.projects:[],['quartz-lab']);
  assert.ok(r.matches.some(h=>h.id==='quartz_corrected'));
  assert.ok(!r.matches.some(h=>h.id==='quartz_plan_old'));
  assert.ok('project_context' in r&&r.project_context?.tasks.some(t=>t.event_id==='quartz_corrected'));
  assert.ok(r.routing.steps.some(s=>s.route==='live-activity'));
  const constrained=await retrieveContext(f.env,{query:'Quartz Lab 下一步是什么？',focus:['nonexistent-entity']},noNetwork);
  assert.equal(constrained.matches.length,0);assert.ok(!('project_context' in constrained&&constrained.project_context));
 }finally{f.sql.close();}
});

test('why questions retrieve retained reasons and revisions; explicit current and types stay intact',async()=>{
 const f=setup();try{
  const common={topic:'work-location',type:'decision' as const,agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement' as const,stance:'confirmed' as const,authorization_ref:'fixture'};
  await captureMemory(f.env,{...common,memory_id:'remote_old',summary:'远程办公决定：优先照顾家人',context:'当时家人需要照顾，通勤成本也高。',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  await captureMemory(f.env,{...common,memory_id:'remote_new',summary:'远程办公决定改变：回到办公室',context:'家人情况变化，线下合作变得更重要。',occurred_at:'2026-02-01T00:00:00Z',valid_from:'2026-02-01T00:00:00Z',supersedes:'remote_old'},[MEMORY_SCOPE],f.fetcher);
  const r=await retrieveContext(f.env,{query:'我为什么改变远程办公的决定？',types:['decision']},noNetwork);
  assert.equal(r.mode,'timeline');assert.equal(r.detail,'context');
  assert.deepEqual(new Set(r.matches.map(h=>h.id)),new Set(['remote_old','remote_new']));
  assert.ok(r.matches.every(h=>h.context));
  const past=await retrieveContext(f.env,{query:'我为什么改变远程办公的决定？',types:['decision'],as_of:'2026-01-15T00:00:00Z'},noNetwork);
  assert.deepEqual(past.matches.map(h=>h.id),['remote_old']);
  const current=await retrieveContext(f.env,{query:'我为什么改变远程办公的决定？',mode:'current',types:['decision']},noNetwork);
  assert.deepEqual(current.matches.map(h=>h.id),['remote_new']);
  assert.ok(!current.routing.steps.some(s=>s.route==='live-source'));
 }finally{f.sql.close();}
});

test('current source route discovers and reads the current handbook ahead of historical drafts',async()=>{
 const f=setup();try{
  note(f,'INVEST.md','当前投资纪律。仍为待确认草案，不是确认决定。');
  note(f,'历史/投资规则草案.md','投资规则投资纪律，旧版。');
  const r=await retrieveContext(f.env,{query:'我的投资纪律是什么？'},localReader(f));
  assert.equal(r.routing.intent,'current-source');
  assert.equal(r.matches[0]?.id,'INVEST.md');
  assert.ok(r.matches[0].summary.includes('待确认草案'));
  assert.ok('source_verifications' in r&&r.source_verifications.length>0);
 }finally{f.sql.close();}
});

test('annual route decomposes automatically and exposes incomplete-year coverage',async()=>{
 const f=setup();try{
  note(f,'职业/简历.md','职业工作成果，完成一项性能优化。');
  note(f,'生活/旅行.md','生活旅行选择，第一次独立出游。');
  note(f,'noise/2026.md','2026 什么变化');
  const r=await retrieveContext(f.env,{query:'2026 这一年我有哪些变化？'},noNetwork);
  assert.equal(r.routing.intent,'retrospective');
  assert.ok(r.matches.some(h=>h.id==='职业/简历.md'));
  assert.ok(r.matches.some(h=>h.id==='生活/旅行.md'));
  assert.ok(r.routing.steps.some(s=>s.route==='retrospective-work'));
  assert.ok(r.routing.gaps.some(s=>s.includes('full-year')));
  assert.ok(r.routing.steps.filter(s=>s.query).length<=3);
 }finally{f.sql.close();}
});

test('focus boundaries, historical as_of, root mismatch and failed live reads cannot broaden scope',async()=>{
 const f=setup();try{
  note(f,'chair/status.md','chair status');note(f,'AI/status.md','AI status');
  const focused=await retrieveContext(f.env,{query:'status',focus:['AI']},localReader(f));
  assert.deepEqual(focused.matches.map(h=>h.id),['AI/status.md']);
  const past=await retrieveContext(f.env,{query:'AI status',as_of:'2026-01-01T00:00:00Z'},noNetwork);
  assert.ok(!past.routing.steps.some(s=>s.route==='live-source'));
  const failed=await retrieveContext(f.env,{query:'AI status'},noNetwork);
  assert.ok(failed.matches.length);assert.ok(failed.routing.gaps.some(s=>s.includes('failed')));
  f.sql.prepare("UPDATE index_meta SET value='different-root' WHERE key='root'").run();
  const wrong=await retrieveContext(f.env,{query:'AI status'},noNetwork);
  assert.equal(wrong.matches.length,0);
 }finally{f.sql.close();}
});

test('explicit lexical strategy bypasses orchestration; ambiguous projects are not silently selected',async()=>{
 const f=setup();try{
  note(f,'notes/ceramics.md','ceramics');
  const lexical=await retrieveContext(f.env,{query:'ceramics',strategy:'lexical'},noNetwork);
  assert.equal(lexical.routing.strategy,'lexical');assert.equal(lexical.routing.steps.length,0);
  for(const project of ['quartz-lab','amber-lab'])await appendActivity(f.env,{project,project_name:project,task_id:'measure',task_name:'measurement',agent:'fixture',session_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',sources:['fixture'],evidence:'user_statement',event_id:project+'-event',kind:'progress',status:'in_progress',summary:'Measurement next step'},f.fetcher);
  const r=await retrieveContext(f.env,{query:'quartz-lab 和 amber-lab 下一步怎么做？'},noNetwork);
  assert.ok(r.routing.gaps.some(s=>s.includes('Multiple projects')));
  assert.ok(!('project_context' in r&&r.project_context));
 }finally{f.sql.close();}
});

test('automatic byte budget retains indexed evidence when a source is oversized or grows during verification',async()=>{
 const f=setup();try{
  note(f,'notes/ceramics.md','ceramics evidence');
  f.sql.prepare('UPDATE notes SET bytes=?').run(300000);
  const skipped=await retrieveContext(f.env,{query:'ceramics'},noNetwork);
  assert.ok(skipped.matches.length);assert.ok(skipped.routing.gaps.some(s=>s.includes('oversized')));
  f.sql.prepare('UPDATE notes SET bytes=30').run();
  const grew=await retrieveContext(f.env,{query:'ceramics'},(async()=>new Response('x'.repeat(300000))) as typeof fetch);
  assert.ok(grew.matches.length);assert.ok(grew.routing.gaps.some(s=>s.includes('verification failed')));
 }finally{f.sql.close();}
});

test('current source questions outrank generic status cues and plans are not treated as achieved results',async()=>{
 const f=setup();try{
  note(f,'职业/简历与月度回顾/2026-01-01.md','已测量的性能成果，仍须核验贡献和样本。');
  note(f,'职业/需要积累的简历亮点.md','未来计划，尚未实现。');
  const r=await retrieveContext(f.env,{query:'更新履历，目前哪些量化成果有证据？'},localReader(f));
  assert.equal(r.routing.intent,'current-source');
  assert.equal(r.matches[0].id,'职业/简历与月度回顾/2026-01-01.md');
  assert.ok(!r.routing.gaps.some(s=>s.includes('project ID')));
 }finally{f.sql.close();}
});

test('review-judgment questions route to decision history instead of generic discovery',async()=>{
 const f=setup();try{
  const common={topic:'ai-cr',type:'decision' as const,agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement' as const,stance:'confirmed' as const,authorization_ref:'fixture'};
  await captureMemory(f.env,{...common,memory_id:'ai_cr_review_policy',summary:'AI CR 仍需要按风险分层保留人工审查。',context:'Claude Ship 将常规 PR 处理自动化，但高风险、核心状态机、计费和鉴权仍需人审。',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  const r=await retrieveContext(f.env,{query:'研究 Claude Ship 之后，我对代码审查是否还需要人工参与有什么判断？'},noNetwork);
  assert.equal(r.routing.intent,'decision-history');
  assert.equal(r.mode,'timeline');
  assert.ok(r.matches.some(h=>h.id==='ai_cr_review_policy'));
  assert.ok(r.routing.steps.some(s=>s.route==='current-vs-history'));
 }finally{f.sql.close();}
});

test('current Kooko performance outcomes route to the current resume rather than historical performance drafts',async()=>{
 const f=setup();try{
  note(f,'职业与工作/简历与月度回顾/2026-11-30.md','百度 Kooko 性能治理与用户体验：量化结果 29.3% 和 40.0%。');
  note(f,'职业与工作/求职/历史轮次/性能优化.md','旧项目性能优化经历。');
  const r=await retrieveContext(f.env,{query:'我在百度 Kooko 上做了哪些性能优化，当前有哪些量化结果？'},localReader(f));
  assert.equal(r.routing.intent,'current-source');
  assert.equal(r.matches[0]?.id,'职业与工作/简历与月度回顾/2026-11-30.md');
  assert.ok('source_verifications' in r&&r.source_verifications.some(s=>s.path==='职业与工作/简历与月度回顾/2026-11-30.md'));
 }finally{f.sql.close();}
});

test('future travel-planning preference questions prioritize captured preference memories',async()=>{
 const f=setup();try{
  const common={topic:'travel-planning',type:'preference' as const,agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement' as const,stance:'confirmed' as const,authorization_ref:'fixture'};
  await captureMemory(f.env,{...common,memory_id:'travel_quality',summary:'旅行规划优先保证体验和摄影质量，不追求打卡数量。',context:'以后旅行不要为了打卡数量赶行程。',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  note(f,'travel/行程.md','旅行打卡行程和景点数量清单。');
  const r=await retrieveContext(f.env,{query:'以后帮我规划旅行时，应该优先优化什么，而不是追求什么？'},noNetwork);
  assert.equal(r.routing.intent,'preference-recall');
  assert.ok(r.routing.steps.some(s=>s.route==='preference-memory'));
  assert.ok(r.matches.some(h=>h.id==='travel_quality'));
 }finally{f.sql.close();}
});

test('named project status cues do not replace the current performance source intent',async()=>{
 const f=setup();try{
  await appendActivity(f.env,{project:'quartz-lab',project_name:'Quartz Lab',task_id:'measure',task_name:'Measurement',agent:'fixture',session_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',sources:['fixture'],evidence:'user_statement',event_id:'quartz_measure_plan',kind:'progress',status:'in_progress',summary:'Quartz Lab 目前计划积累量化结果，尚未完成。'},f.fetcher);
  note(f,'职业/简历.md','Quartz Lab 已核实的量化结果。');
  const r=await retrieveContext(f.env,{query:'Quartz Lab 目前有哪些量化结果？',limit:1},localReader(f));
  assert.equal(r.routing.intent,'current-source');
  assert.equal(r.matches[0]?.id,'职业/简历.md');
  assert.ok(!('project_context' in r&&r.project_context));
 }finally{f.sql.close();}
});

test('a named travel project does not displace captured preferences with task evidence',async()=>{
 const f=setup();try{
  await appendActivity(f.env,{project:'trip-lab',project_name:'Trip Lab',task_id:'plan',task_name:'Travel plan',agent:'fixture',session_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',sources:['fixture'],evidence:'user_statement',event_id:'trip_plan',kind:'progress',status:'in_progress',summary:'Trip Lab 旅行偏好规划：行程规划、旅行偏好安排。'},f.fetcher);
  await captureMemory(f.env,{topic:'trip-lab',type:'preference',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',authorization_ref:'fixture',memory_id:'trip_preference',summary:'Trip Lab 旅行偏好：优先慢节奏。',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  for(const query of ['Trip Lab 旅行偏好是什么？','Trip Lab 目前的旅行偏好是什么？']){
   const r=await retrieveContext(f.env,{query,limit:1},noNetwork);
   assert.equal(r.routing.intent,'preference-recall');
   assert.equal(r.matches[0]?.id,'trip_preference');
   assert.equal(r.matches[0]?.type,'preference');
  }
  for(const scope of [{types:['decision']},{focus:['unrelated']},{topics:['unrelated']},{as_of:'2025-01-01T00:00:00Z'}] satisfies Partial<RetrievalOptions>[]){
   const r=await retrieveContext(f.env,{query:'Trip Lab 旅行偏好是什么？',...scope},noNetwork);
   assert.equal(r.matches.length,0);
  }
 }finally{f.sql.close();}
});

test('owner judgment retains captured memory when generic research dominates the lexical top five',async()=>{
 const f=setup();try{
  await captureMemory(f.env,{memory_id:'review_policy',topic:'review-policy',type:'working_state',summary:'代码审查保留人工参与，按风险分层。',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',authorization_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  for(let i=0;i<4;i++)await captureMemory(f.env,{memory_id:`general_view_${i}`,topic:`ai-judgment-${i}`,type:'exploration',summary:'AI judgment: generic opinions about AI judgment and human choices.',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',authorization_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  for(let i=0;i<30;i++)note(f,`research/代码审查人工参与判断-${i}.md`,'代码审查、人工参与和判断的通用研究，不是用户的立场。');
  const r=await retrieveContext(f.env,{query:'我对代码审查保留人工参与有什么判断？',limit:5},localReader(f));
  assert.equal(r.matches[0]?.id,'review_policy');assert.ok(r.matches.length<=5);
 }finally{f.sql.close();}
});

test('project history keeps submitted decisions ahead of generic technical notes',async()=>{
 const f=setup();try{
  await appendActivity(f.env,{project:'quartz-lab',project_name:'Quartz Lab',task_id:'release',task_name:'Release decision',agent:'fixture',session_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',sources:['fixture'],evidence:'user_statement',event_id:'quartz_release',kind:'decision',status:'planned',summary:'Quartz Lab 当时推迟部署，因为安全验收尚未完成。'},f.fetcher);
  for(let i=0;i<30;i++)note(f,`research/Quartz-Lab-当时推迟部署-${i}.md`,'Quartz Lab 当时推迟部署的通用技术分析，不是项目的决策记录。');
  const r=await retrieveContext(f.env,{query:'Quartz Lab 当时为什么推迟部署？',limit:5},localReader(f));
  assert.equal(r.matches[0]?.id,'quartz_release');assert.ok(r.matches.length<=5);
 }finally{f.sql.close();}
});

test('annual dimension probes cannot discard evidence from the original question',async()=>{
 const f=setup();try{
  await captureMemory(f.env,{memory_id:'recording_change',topic:'recording-method',type:'exploration',summary:'个人记录方式发生变化：从零散片段转向连续上下文。',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',authorization_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  note(f,'职业/简历.md','职业工作简历成果。');note(f,'生活/旅行.md','生活旅行创作选择决定。');note(f,'noise/2026.md','2026 年变化。');
  const r=await retrieveContext(f.env,{query:'2026 年我的个人记录方式发生了什么变化？'},localReader(f));
  assert.ok(r.matches.some(h=>h.id==='recording_change'));assert.ok(r.routing.steps.filter(s=>s.query).length<=3);
 }finally{f.sql.close();}
});

test('owner choices prefer submitted decisions over generic question-shaped notes',async()=>{
 const f=setup();try{
  await appendActivity(f.env,{project:'storage-lab',project_name:'Storage Lab',task_id:'choice',task_name:'存储方案',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'user_statement',event_id:'storage_choice',occurred_at:'2026-01-01T00:00:00Z',kind:'decision',status:'completed',summary:'本次计划沿用旧存储，暂不换成新存储。'},f.fetcher);
  for(let i=0;i<20;i++)note(f,`research/计划沿用旧存储还是换成新存储-${i}.md`,'计划沿用旧存储还是换成新存储？通用研究问题，未做选择。');
  const query='我这次计划沿用旧存储，还是换成新存储？';
  const r=await retrieveContext(f.env,{query,limit:5},localReader(f));
  assert.equal(r.matches[0]?.id,'storage_choice');
  assert.equal(r.mode,'current');
  const scoped=await retrieveContext(f.env,{query,focus:['unrelated'],limit:5},noNetwork);
  assert.equal(scoped.matches.length,0);
 }finally{f.sql.close();}
});

test('release-verification questions retain event history instead of only the latest task state',async()=>{
 const f=setup();try{
  const common={project:'quartz-lab',project_name:'Quartz Lab',task_id:'release',task_name:'Release',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action' as const};
  await appendActivity(f.env,{...common,event_id:'release_checked',occurred_at:'2026-01-01T00:00:00Z',kind:'result',status:'completed',summary:'Quartz Lab 上线验证：覆盖导入、导出两条路径，界面尚未验收。'},f.fetcher);
  await appendActivity(f.env,{...common,event_id:'release_followup',occurred_at:'2026-02-01T00:00:00Z',kind:'progress',status:'in_progress',summary:'Quartz Lab 下一步准备新功能。'},f.fetcher);
  for(const query of ['Quartz Lab 上线后，线上验证覆盖了哪些路径？','Quartz Lab 最近一次升级做了什么，哪些部分还没验证？']){
   const history=await retrieveContext(f.env,{query,limit:5},noNetwork);
   assert.equal(history.mode,'timeline');
   assert.ok(history.matches.some(h=>h.id==='release_checked'));
   const current=await retrieveContext(f.env,{query,mode:'current',limit:5},noNetwork);
   assert.ok(!current.matches.some(h=>h.id==='release_checked'));
  }
 }finally{f.sql.close();}
});

test('historical event evidence outranks generic notes even without a project identifier',async()=>{
 const f=setup();try{
  await appendActivity(f.env,{project:'quartz-lab',project_name:'Quartz Lab',task_id:'rules',task_name:'个人规则升级',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',event_id:'rules_checked',occurred_at:'2026-01-01T00:00:00Z',kind:'result',status:'completed',summary:'个人规则升级完成，检查通过；自然触发未验证。'},f.fetcher);
  for(let i=0;i<20;i++)note(f,`research/个人规则最近一次升级检查验证-${i}.md`,'个人规则最近一次升级检查验证的通用教程。');
  const r=await retrieveContext(f.env,{query:'个人规则最近一次升级做了什么，哪些部分还没验证？',limit:5},localReader(f));
  assert.equal(r.matches[0]?.id,'rules_checked');
 }finally{f.sql.close();}
});

test('event questions retain the relevant event set before filling remaining slots with notes',async()=>{
 const f=setup();try{
  for(const [id,path] of [['checked_a','导入'],['checked_b','导出'],['checked_c','搜索'],['checked_d','排序']])await appendActivity(f.env,{project:'quartz-lab',project_name:'Quartz Lab',task_id:id,task_name:'上线验证',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',event_id:id,occurred_at:'2026-01-01T00:00:00Z',kind:'result',status:'completed',summary:`上线验证完成，覆盖实际${path}路径。`},f.fetcher);
  for(let i=0;i<20;i++)note(f,`research/上线验证覆盖路径-${i}.md`,'上线后，验证覆盖了哪些路径？通用教程。');
  const r=await retrieveContext(f.env,{query:'上线后，验证覆盖了哪些路径？',limit:5},localReader(f));
  assert.equal(r.matches.filter(h=>h.kind==='activity').length,4);
  assert.ok(r.matches.length<=5);
 }finally{f.sql.close();}
});
