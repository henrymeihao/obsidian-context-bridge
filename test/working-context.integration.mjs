import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {workerdFixture} from './workerd-fixture.mjs';

test('working context: D1 handoff, concurrent restrictions, expiry and corrections',async t=>{
 const {db,tool,dispose}=await workerdFixture(()=>{throw Error('offline')},{workingContext:true});
 t.after(dispose);
 const task={project:'example',task_id:'handoff'};
 const id='activity_001';
 const insert=async (event_id,seconds,extra={},synced=1)=>{
   const at=new Date(Date.now()-seconds*1000).toISOString();
   const a={...task,project_name:'Demo',task_name:'Handoff',agent:'fixture',session_ref:'example',event_id,occurred_at:at,
     kind:'progress',status:'in_progress',evidence:'observed_action',summary:'Example',sources:['fixture'],...extra};
   await db.prepare('INSERT INTO shared_activity VALUES(?,?,?,?,?,?,?,?,?)').bind('fixture',event_id,JSON.stringify(a),'fixture',task.project,task.task_id,at,at,synced).run();
 };
 const get=(args={})=>tool('get_working_context',{...task,...args});
 const put=(op,revision,deny=[],event_id=id)=>tool('update_working_context',{...task,op,event_id,revision,deny});
 await insert(id,100);
 assert.equal((await get()).reason,'unbound');
 assert.equal((await put('focus',0,['deploy'])).revision,1);
 const race=await Promise.all([put('restrict',1,['push']),put('restrict',1,['edit'])]);
 assert.deepEqual(race.map(r=>r.route).sort(),['ask','saved']);
 const migration=readFileSync(new URL('../migrations/0005_working_context.sql',import.meta.url),'utf8');
 await db.prepare(migration).run();
 assert.equal((await get({revision:1})).reason,'version_changed');
 assert.equal((await get()).deny.length,2);
 assert.equal((await get({project:'other'})).reason,'unbound');
 assert.equal((await put('pause',2)).revision,3);
 assert.equal((await get()).reason,'paused');
 assert.equal((await put('focus',3)).route,'ask');
 assert.equal((await put('reopen',3)).revision,4);
 const lease=(await get()).expires_at;
 await insert('proposal_002',90,{evidence:'assistant_proposal',status:'planned'});
 assert.equal((await get()).event_id,id);
 await insert('correct_003',60,{kind:'correction',supersedes:id,summary:'Changed'});
 assert.equal((await get()).reason,'activity_changed');
 assert.equal((await put('advance',4,[],id)).route,'ask');
 assert.equal((await put('advance',4,[],'correct_003')).revision,5);
 const result=await get();assert.equal(result.summary,'Changed');assert.equal(result.recorded_next,null);
 assert.equal(result.expires_at,lease);assert.ok(result.deny.includes('deploy'));assert.deepEqual(result.grants,[]);
 await db.prepare('UPDATE working_context SET expires=0').run();
 assert.equal((await get()).reason,'expired');
 assert.equal((await put('advance',5,[],'correct_003')).route,'ask');
 assert.equal((await put('focus',5,[],'correct_003')).revision,6);
 await insert('pending_004',30,{},0);
 assert.equal((await get()).reason,'activity_changed');
 assert.equal((await put('advance',6,[],'pending_004')).route,'ask');
});
