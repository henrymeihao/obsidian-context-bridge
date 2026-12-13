import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {retrieveContext} from '../src/retrieval.js';
import {appendActivity} from '../src/activity.js';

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
