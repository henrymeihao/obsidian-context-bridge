import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {retrieveContext} from '../src/retrieval.js';
import {appendActivity} from '../src/activity.js';

function setup(){const f=fixture();f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();return f;}
function note(f:ReturnType<typeof setup>,path:string,text:string){f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,text,text.toLowerCase(),text.length,null,null,'2026-01-01','fixture');}
const noNetwork=(async()=>{throw Error('Unexpected network');}) as typeof fetch;
const daysAgo=(n:number)=>new Date(Date.now()-n*864e5).toISOString();
async function event(f:ReturnType<typeof setup>,event_id:string,task_id:string,summary:string,occurred_at:string){
 await appendActivity(f.env,{project:'job-search',project_name:'Job Search',task_id,task_name:'Search',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'user_statement',event_id,occurred_at,kind:'decision',status:'completed',summary},f.fetcher);
}

test('a present-state question surfaces recent submitted evidence over older notes on the same subject',async()=>{
 const f=setup();try{
  for(let i=0;i<6;i++)note(f,`archive/求职/面试记录${i}.md`,`求职 面试 复盘 求职准备 第${i}轮`);
  await event(f,'recent_search','next-round','启动下一轮求职，目标新方向。',daysAgo(3));
  await event(f,'old_search','last-round','上一轮求职结束。',daysAgo(120));
  const now=await retrieveContext(f.env,{query:'我现在求职方面怎么发展？',limit:5},noNetwork);
  assert.ok(now.routing.steps.some(s=>s.route==='recent-evidence'));
  assert.ok(now.matches.some(h=>h.id==='recent_search'),'recent evidence takes a slot');
  const earlier=await retrieveContext(f.env,{query:'我以前求职方面是怎么考虑的？',limit:5},noNetwork);
  assert.ok(!earlier.routing.steps.some(s=>s.route==='recent-evidence'),'history questions are not biased to recent records');
 }finally{f.sql.close();}
});
