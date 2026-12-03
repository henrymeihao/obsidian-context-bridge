import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {appendActivity} from '../src/activity.js';
import {retrieveContext} from '../src/retrieval.js';

test('release questions prefer submitted execution evidence over query-heavy task titles',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'orchid-lab',project_name:'Orchid',agent:'fixture',session_ref:'fixture',sources:['fixture:action'],evidence:'observed_action' as const,kind:'progress' as const,status:'in_progress' as const};
  await appendActivity(f.env,{...common,event_id:'orchid_release',task_id:'release',task_name:'Version record',occurred_at:'2026-01-01T00:00:00Z',summary:'Orchid V7 已迁移并部署。接口验证通过，移动端验收尚未完成。'},f.fetcher);
  for(let i=0;i<4;i++)await appendActivity(f.env,{...common,event_id:`orchid_card_${i}`,task_id:`card-${i}`,task_name:'Orchid V7 当时如何迁移上线，迁移后还有什么未完成验收',occurred_at:'2026-01-02T00:00:00Z',summary:'已创建看板卡片，执行任务仍待分配。'},f.fetcher);
  const result=await retrieveContext(f.env,{query:'Orchid V7 当时如何迁移上线，迁移后还有什么未完成验收？',limit:1},async()=>{throw Error('No source network allowed');});
  assert.equal(result.matches[0]?.id,'orchid_release');
  assert.ok(result.matches[0]?.summary.includes('移动端验收尚未完成'));
 }finally{f.sql.close();}
});

test('release questions retain the requested version ahead of repeated older-version wording',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'helios-lab',project_name:'Helios',agent:'fixture',session_ref:'fixture',sources:['fixture:action'],evidence:'observed_action' as const,kind:'progress' as const,status:'in_progress' as const,task_name:'Release record',occurred_at:'2026-01-01T00:00:00Z'};
  await appendActivity(f.env,{...common,event_id:'helios_r8',task_id:'r8',summary:'Helios R8 已迁移并部署。接口验证通过，移动端验收待处理。'},f.fetcher);
  for(const version of ['r2','r80'])for(let i=0;i<5;i++)await appendActivity(f.env,{...common,event_id:`helios_${version}_${i}`,task_id:`${version}-${i}`,summary:`Helios ${version.toUpperCase()} 当时迁移上线，迁移后未完成验收，后续验收仍需处理。模块 ${i}。`},f.fetcher);
  const result=await retrieveContext(f.env,{query:'Helios R8 当时如何迁移上线，迁移后还有什么未完成验收？',limit:1},async()=>{throw Error('No source network allowed');});
  assert.equal(result.matches[0]?.id,'helios_r8');
  assert.ok(result.matches[0]?.summary.includes('移动端验收待处理'));
 }finally{f.sql.close();}
});
