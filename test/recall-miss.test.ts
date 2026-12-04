import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {captureMemory,memoryPath,MEMORY_SCOPE} from '../src/memory.js';
import {appendActivity,activityPath,ACTIVITY_SCOPE} from '../src/activity.js';
import {recallMemory} from '../src/recall.js';
import {reportRecallMiss,recallMissSchema} from '../src/recall-miss.js';
import {missesToCases} from '../scripts/export-recall-misses.js';
import {evaluationCases,scoreCase} from '../scripts/recall-evaluation.js';

// Entirely fictional records.
const memory={memory_id:'memory_kiln_cooling',topic:'pottery-studio',type:'preference',summary:'烧制釉面作品时坚持慢速降温',context:'虚构测试人物；在陶艺工作室讨论后形成',agent:'fixture-agent',session_ref:'fixture-chat',source_refs:['fixture:statement'],evidence:'user_statement',stance:'confirmed',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z',authorization_ref:'fixture:owner-authorized'};
const event={event_id:'kiln_shelf_order_01',project:'quartz-lab',project_name:'Quartz Lab',task_id:'kiln-shelves',task_name:'Kiln shelves',agent:'fixture-agent',session_ref:'fixture-chat',occurred_at:'2026-01-02T00:00:00Z',kind:'result',evidence:'observed_action',status:'completed',summary:'Ordered six cordierite kiln shelves',details:'',sources:['fixture:order']};
const miss={miss_id:'miss_kiln_0001',query:'出窑前要等多久？',expected:[memoryPath(memory.memory_id)],agent:'fixture-agent'};
async function setup(){
 const f=fixture();f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
 f.sql.prepare("INSERT INTO notes(path,content,lower_content,bytes,indexed_at) VALUES('studio/glaze-log.md','Glaze log for the fictional studio','glaze log for the fictional studio',34,'2026-01-01T00:00:00Z')").run();
 await captureMemory(f.env,memory,[MEMORY_SCOPE],f.fetcher);await appendActivity(f.env,event,f.fetcher);
 return f;
}
const stored=(f:Awaited<ReturnType<typeof setup>>)=>f.sql.prepare('SELECT miss_id,payload,returned,reported_at FROM missed_recalls ORDER BY reported_at,miss_id').all();

test('a reported miss is stored once with what recall returned, and never becomes recall evidence',async()=>{
 const f=await setup();
 const before=await recallMemory(f.env,{query:miss.query});
 assert.equal(before.matches.length,0);
 const first=await reportRecallMiss(f.env,miss,[MEMORY_SCOPE],f.fetcher);
 assert.equal(first.status,'recorded');assert.equal(first.total_reports,1);
 assert.deepEqual(first.returned_at_report,[]);assert.deepEqual(first.expected_returned_at_report,[false]);
 const retry=await reportRecallMiss(f.env,miss,[ACTIVITY_SCOPE],f.fetcher);
 assert.equal(retry.reported_at,first.reported_at);assert.equal(retry.total_reports,1);
 await assert.rejects(reportRecallMiss(f.env,{...miss,query:'另一个问题？'},[MEMORY_SCOPE],f.fetcher),/Recall miss ID already used/);
 // The saved question must not answer itself: recall is unchanged and no vault file was written.
 const puts=f.puts;
 assert.deepEqual((await recallMemory(f.env,{query:miss.query})).matches,before.matches);
 assert.equal(f.puts,puts);
 assert.ok(![...f.files.keys()].some(path=>path.includes('miss')));
 // A wording the server does answer is still accepted; the snapshot records that it was returned.
 const found=await reportRecallMiss(f.env,{...miss,miss_id:'miss_kiln_0002',query:'慢速降温',expected:[memoryPath(memory.memory_id),activityPath(event.event_id),'studio/glaze-log.md'],answer:['慢速降温'],note:'Returned an unrelated diary'},[MEMORY_SCOPE],f.fetcher);
 assert.equal(found.expected_returned_at_report[0],true);assert.equal(found.total_reports,2);
});

test('a miss report needs a write grant and records that exist',async()=>{
 const f=await setup();
 await assert.rejects(reportRecallMiss(f.env,miss,['context:read'],f.fetcher),/Recall miss insufficient_scope/);
 for(const path of ['studio/absent.md',memoryPath('memory_never_saved'),activityPath('event_never_saved'),'Agent共享/个人记忆/事件/nested/memory_kiln_cooling.md'])
  await assert.rejects(reportRecallMiss(f.env,{...miss,expected:[path]},[MEMORY_SCOPE],f.fetcher),/Recall miss expected record 1 not found/);
 await assert.rejects(reportRecallMiss(f.env,{...miss,expected:[memoryPath(memory.memory_id),'studio/absent.md']},[MEMORY_SCOPE],f.fetcher),/record 2 not found/);
 assert.equal(stored(f).length,0);
 for(const bad of [{...miss,expected:[]},{...miss,expected:[miss.expected[0],miss.expected[0]]},{...miss,query:'two\nlines'},{...miss,answer:[]},{...miss,extra:1},{...miss,miss_id:'short'}])
  assert.equal(recallMissSchema.safeParse(bad).success,false);
 // An index of another vault does not vouch for a note path.
 f.sql.prepare("UPDATE index_meta SET value='other-vault' WHERE key='root'").run();
 await assert.rejects(reportRecallMiss(f.env,{...miss,expected:['studio/glaze-log.md']},[MEMORY_SCOPE],f.fetcher),/not found/);
});

test('exported misses form an evaluation suite in either D1 output shape',async()=>{
 const f=await setup();
 await reportRecallMiss(f.env,miss,[MEMORY_SCOPE],f.fetcher);
 await reportRecallMiss(f.env,{...miss,miss_id:'miss_kiln_0002',query:'Which shelves did Quartz Lab order?',expected:[activityPath(event.event_id),'studio/glaze-log.md'],answer:['cordierite','six'],note:'Returned an unrelated diary'},[ACTIVITY_SCOPE],f.fetcher);
 const rows=stored(f),cases=missesToCases([{results:rows,success:true,meta:{}}]);
 assert.deepEqual(missesToCases(rows),cases);
 assert.deepEqual(evaluationCases.parse(cases),cases);
 assert.deepEqual(cases.map(c=>c.id),['miss_kiln_0001','miss_kiln_0002']);
 assert.equal(cases[0].query,miss.query);assert.deepEqual(cases[0].expected,[[memoryPath(memory.memory_id)]]);assert.equal(cases[0].answer,undefined);
 assert.deepEqual(cases[1].expected,[[activityPath(event.event_id)],['studio/glaze-log.md']]);
 assert.deepEqual(cases[1].answer,[['cordierite'],['six']]);
 assert.ok(cases[1].origin.startsWith('reported recall miss 20'));
 const hit={id:event.event_id,kind:'activity',type:'activity',summary:event.summary,source:{path:activityPath(event.event_id),startLine:1,endLine:1}};
 const scored=scoreCase(cases[1],{status:'returned',result:{matches:[hit]}});
 assert.equal(scored.coverageAt5,0.5);assert.equal(scored.firstRank,1);assert.equal(scored.answerSupportAt5,1);
 assert.throws(()=>missesToCases([]));assert.throws(()=>missesToCases([{results:[]}]));
});
