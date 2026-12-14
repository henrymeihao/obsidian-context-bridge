import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {retrieveContext} from '../src/retrieval.js';
import {appendActivity,renderEvent} from '../src/activity.js';

test('historical evidence carries its dated correction only when the query time permits it',async()=>{
 const f=setup();try{
  await event(f,'amber-lab','Amber Lab','amber_old','Quartz deployment pending.');
  await appendActivity(f.env,{project:'amber-lab',project_name:'Amber Lab',task_id:'plan',task_name:'Plan',
   agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',event_id:'amber_new',
   occurred_at:'2026-02-01T00:00:00Z',kind:'correction',status:'completed',supersedes:'amber_old',summary:'Released.'},f.fetcher);
  const request={query:'quartz',mode:'timeline' as const};
  const history=await retrieveContext(f.env,request,noNetwork);
  assert.ok('corrections' in history);
  assert.equal(history.corrections?.[0]?.original,'amber_old');
  assert.equal(history.corrections?.[0]?.event_id,'amber_new');
  const before=await retrieveContext(f.env,{...request,as_of:'2026-01-15T00:00:00Z'},noNetwork);
  assert.ok('corrections' in before);
  assert.deepEqual(before.corrections,[]);
 }finally{f.sql.close();}
});

function setup(){const f=fixture();f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();return f;}
function note(f:ReturnType<typeof setup>,path:string,text:string){f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,text,text.toLowerCase(),text.length,null,null,'2026-01-01','fixture');}
const noNetwork=(async()=>{throw Error('Unexpected network');}) as typeof fetch;
async function event(f:ReturnType<typeof setup>,project:string,project_name:string,event_id:string,summary:string,occurred_at='2026-01-01T00:00:00Z'){
 await appendActivity(f.env,{project,project_name,task_id:'plan',task_name:'Plan',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'user_statement',event_id,occurred_at,kind:'decision',status:'completed',summary},f.fetcher);
}

test('a project is named by the initials of a three-word ID',async()=>{
 const f=setup();try{
  await event(f,'amber-quartz-lab','Amber Quartz Lab','aql_next','下一步：补齐延迟测量。');
  await event(f,'quartz-lab','Quartz Lab','ql_next_step','下一步：整理测量记录。');
  const named=await retrieveContext(f.env,{query:'AQL 下一步怎么做？',limit:5},noNetwork);
  assert.deepEqual(named.routing.projects,['amber-quartz-lab']);
  assert.ok(named.routing.steps.some(s=>s.route==='project-entity'));
  const short=await retrieveContext(f.env,{query:'QL 下一步怎么做？',limit:5},noNetwork);
  assert.deepEqual(short.routing.projects,[],'two-letter initials collide with ordinary words');
 }finally{f.sql.close();}
});

test('project IDs sharing one name are one subject whose evidence leads unrelated notes',async()=>{
 const f=setup();try{
  await event(f,'old-bridge','Amber Quartz Lab','old_choice','当时放弃方案 A：延迟过高。','2025-06-01T00:00:00Z');
  await event(f,'amber-quartz-lab','Amber Quartz Lab','new_progress','完成方案 B 的测量。','2026-01-01T00:00:00Z');
  await event(f,'other-lab','Other Lab','other_choice','我的方案 A 发布了。');
  note(f,'notes/为什么说人生是旷野.md','为什么说人生是旷野');
  const r=await retrieveContext(f.env,{query:'AQL 当时为什么放弃方案 A？',limit:5},noNetwork);
  assert.deepEqual(r.routing.projects,['amber-quartz-lab','old-bridge']);
  assert.ok(!r.routing.gaps.some(s=>s.includes('Multiple projects')));
  assert.equal(r.matches[0]?.id,'old_choice');
  assert.ok(!r.matches.some(h=>h.id==='notes/为什么说人生是旷野.md'),'question words alone do not earn a slot');
  assert.ok(!r.matches.some(h=>h.id==='other_choice'),'another project does not join the named subject');
 }finally{f.sql.close();}
});

test('an OCB initialism does not pull in the generic shared-context project',async()=>{
 const f=setup();try{
  await event(f,'obsidian-context-bridge','Obsidian Context Bridge','ocb_fix_01','修复 OCB 召回排序。');
  await event(f,'shared-context','Obsidian Context Bridge','shared_noise_01','记录共享上下文活动。');
  const r=await retrieveContext(f.env,{query:'我的 OCB 召回为什么不好？',limit:5},noNetwork);
  assert.deepEqual(r.routing.projects,['obsidian-context-bridge','shared-context']);
  assert.equal(r.matches[0]?.id,'ocb_fix_01');
  const sharedIndex=r.matches.findIndex(h=>h.id==='shared_noise_01');
  assert.ok(sharedIndex===-1||sharedIndex>0);
 }finally{f.sql.close();}
});

test('a unique project initialism keeps same-name legacy evidence behind the canonical project',async()=>{
 const f=setup();try{
  await event(f,'obsidian-context-bridge','Obsidian Context Bridge','ocb_current','记录当前项目状态。');
  await event(f,'shared-context','Obsidian Context Bridge','ocb_legacy','我的 OCB 召回修复进展如何？答案是旧记录。');
  const r=await retrieveContext(f.env,{query:'我的 OCB 召回修复进展如何？',limit:2},noNetwork);
  assert.equal(r.matches[0]?.id,'ocb_current');
  assert.ok(r.matches.some(h=>h.id==='ocb_legacy'));
 }finally{f.sql.close();}
});

test('an explicit project topic keeps a legacy OCB query scoped to that project',async()=>{
 const f=setup();try{
  await event(f,'obsidian-context-bridge','Obsidian Context Bridge','ocb_current_topic','当前项目记录。');
  await event(f,'shared-context','Obsidian Context Bridge','ocb_legacy_topic','我的 OCB 记录是旧项目记录。');
  const r=await retrieveContext(f.env,{query:'我的 OCB 记录是什么？',topics:['shared-context'],limit:5},noNetwork);
  assert.deepEqual(r.routing.projects,['shared-context']);
  assert.ok(r.matches.some(h=>h.id==='ocb_legacy_topic'));
  assert.ok(!r.matches.some(h=>h.id==='ocb_current_topic'));
 }finally{f.sql.close();}
});

test('a named project gets enough Activity candidates to retain a late exact match',async()=>{
 const f=setup();try{
  for(let i=0;i<24;i++)await event(f,'obsidian-context-bridge','Obsidian Context Bridge',`ocb_noise_${String(i).padStart(2,'0')}`,'我的 OCB 召回为什么不好？答案是一般。');
  await event(f,'obsidian-context-bridge','Obsidian Context Bridge','zz_ocb_answer','OCB 召回为什么不好？答案是候选预算需要按项目扩容。');
  const r=await retrieveContext(f.env,{query:'我的 OCB 召回为什么不好？',limit:5},noNetwork);
  assert.ok(r.matches.some(h=>h.id==='zz_ocb_answer'),JSON.stringify(r.matches.map(h=>h.id)));
 }finally{f.sql.close();}
});

test('explicit project aliases resolve without relying on initials',async()=>{
 const f=setup();try{
  await appendActivity(f.env,{project:'obsidian-context-bridge',project_name:'Obsidian Context Bridge',aliases:['个人记忆系统','上下文桥'],task_id:'plan',task_name:'Plan',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'user_statement',event_id:'alias_fix_01',occurred_at:'2026-01-01T00:00:00Z',kind:'decision',status:'completed',summary:'补充项目别名。'},f.fetcher);
  const r=await retrieveContext(f.env,{query:'个人记忆系统现在做到哪了？',limit:5},noNetwork);
  assert.deepEqual(r.routing.projects,['obsidian-context-bridge']);
  assert.equal(r.matches[0]?.id,'alias_fix_01');
 }finally{f.sql.close();}
});

test('activity rendering preserves aliases and accepts legacy payloads',()=>{
 const base={event_id:'legacy_01',project:'shared-context',project_name:'Shared Context',task_id:'task',task_name:'Task',agent:'fixture',session_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',kind:'observation' as const,evidence:'observed_action' as const,status:'completed' as const,summary:'Legacy',details:'',sources:['fixture'],artifacts:[]};
 const legacy=renderEvent({...base,aliases:[]},'2026-01-01T00:00:00Z');
 assert.ok(!legacy.includes('项目别名：'));
 const aliased=renderEvent({...base,aliases:['OCB','个人记忆系统']},'2026-01-01T00:00:00Z');
 assert.match(aliased,/项目别名：OCB、个人记忆系统/);
});
