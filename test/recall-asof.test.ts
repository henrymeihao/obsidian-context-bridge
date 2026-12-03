import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {captureMemory,MEMORY_SCOPE} from '../src/memory.js';
import {appendActivity} from '../src/activity.js';
import {recallMemory} from '../src/recall.js';

test('explicit historical as_of excludes later notes, memories and activities in timeline mode',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={topic:'orchid-plan',type:'decision' as const,agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement' as const,stance:'confirmed' as const,authorization_ref:'fixture'};
  for(const [suffix,date] of [['old','2026-01-01T00:00:00Z'],['later','2026-02-01T00:00:00Z']]){
   await captureMemory(f.env,{...common,memory_id:`orchid_${suffix}_memory`,summary:`Orchid ${suffix} memory`,occurred_at:date,valid_from:date},[MEMORY_SCOPE],f.fetcher);
   await appendActivity(f.env,{project:'orchid-lab',project_name:'Orchid Lab',task_id:suffix,task_name:'Release',agent:'fixture',session_ref:'fixture',sources:['fixture'],evidence:'observed_action',kind:'progress',status:'in_progress',event_id:`orchid_${suffix}_activity`,summary:`Orchid ${suffix} activity`,occurred_at:date},f.fetcher);
   const text=`Orchid ${suffix} note`;
   f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(`${suffix}.md`,text,text.toLowerCase(),text.length,date,null,date,'fixture');
  }
  const past=await recallMemory(f.env,{query:'Orchid',mode:'timeline',as_of:'2026-01-15T00:00:00Z',limit:20});
  assert.deepEqual(new Set(past.matches.map(h=>h.id)),new Set(['orchid_old_memory','orchid_old_activity','old.md']));
  const earlier=await recallMemory(f.env,{query:'Orchid',mode:'timeline',as_of:'2026-03-01T00:00:00Z',to:'2026-01-15T00:00:00Z',limit:20});
  assert.deepEqual(new Set(earlier.matches.map(h=>h.id)),new Set(['orchid_old_memory','orchid_old_activity','old.md']));
 }finally{f.sql.close();}
});
