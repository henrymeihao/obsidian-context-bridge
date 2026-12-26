import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFile,mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {fixture} from './activity-fixture.js';
import {captureMemory,MEMORY_SCOPE} from '../src/memory.js';
import {appendActivity} from '../src/activity.js';

test('snapshot eval preserves all stores, freezes time, verifies sources and repeats without modifying input',async()=>{
 await mkdir(resolve('work'),{recursive:true});const dir=await mkdtemp(resolve('work/eval-fixture-'));
 const f=fixture();
 let snapshot:DatabaseSync|undefined;
 try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const common={project:'quartz-lab',project_name:'Quartz Lab',task_id:'measurement',task_name:'Measurement',agent:'fixture',session_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',sources:['fixture'],evidence:'user_statement' as const};
  await appendActivity(f.env,{...common,event_id:'quartz_old_plan',kind:'progress',status:'planned',summary:'Quartz Lab 下一步计划测量。'},f.fetcher);
  await appendActivity(f.env,{...common,event_id:'quartz_correction',kind:'correction',status:'completed',occurred_at:'2026-01-02T00:00:00Z',supersedes:'quartz_old_plan',summary:'Quartz Lab 下一步：测量已完成，检查真实结果。'},f.fetcher);
  await captureMemory(f.env,{memory_id:'trip_preference',topic:'trip-lab',type:'preference',summary:'Trip Lab 旅行偏好：慢节奏。',agent:'fixture',session_ref:'fixture',source_refs:['fixture'],evidence:'user_statement',stance:'confirmed',authorization_ref:'fixture',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z'},[MEMORY_SCOPE],f.fetcher);
  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run('职业/简历.md','Quartz Lab 已核实的量化结果。','quartz lab 已核实的量化结果。',50,'2026-01-01',null,'2026-01-01','fixture');
  for(const [path,file] of f.files)f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,file.text,file.text.toLowerCase(),Buffer.byteLength(file.text),'2026-01-01',null,'2026-01-01','fixture');
  const path=join(dir,'snapshot.sqlite');snapshot=new DatabaseSync(path);
  snapshot.exec(await readFile(resolve('schema.sql'),'utf8'));
  for(const table of ['notes','index_meta','personal_memory','shared_activity','memory_views']){
   for(const row of f.sql.prepare(`SELECT * FROM ${table}`).all()){
    const columns=Object.keys(row);snapshot.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...Object.values(row));
   }
  }
  snapshot.close();snapshot=undefined;const original=await readFile(path);
  const cases=join(dir,'cases.json');await writeFile(cases,JSON.stringify([
   {id:'current-results',query:'Quartz Lab 目前有哪些量化结果？',origin:'synthetic',expected:[['职业/简历.md']]},
   {id:'preference',query:'Trip Lab 目前的旅行偏好是什么？',origin:'synthetic',expected:[['Agent共享/个人记忆/事件/trip_preference.md']]},
   {id:'correction',query:'Quartz Lab 下一步是什么？',origin:'synthetic',expected:[['Agent共享/活动记录/quartz_correction.md']]},
  ]));
  const reports=[];
  for(const name of ['first','repeat']){
   const out=join(dir,name+'.json');
   execFileSync(process.execPath,['--import','tsx','scripts/evaluate-consumption.ts','--snapshot',path,'--clock','2026-02-01T00:00:00Z','--cases',cases,'--out',out,'--min-coverage','1',...(name==='repeat'?['--baseline-report',join(dir,'first.json')]:[])],{stdio:'pipe'});
   reports.push(JSON.parse(await readFile(out,'utf8')));
  }
  assert.equal(reports[0].metrics.cases,3);assert.equal(reports[0].metrics.full,3);
  assert.equal(reports[0].metrics.errors,0);assert.equal(reports[0].metrics.provenanceInvalid,0);
  assert.ok(reports[0].metrics.provenanceVerified>0);
  assert.equal(reports[0].pairingKey,reports[1].pairingKey);
  assert.equal(reports[0].semanticResultSha256,reports[1].semanticResultSha256);
  assert.equal(reports[1].gate.mode,'paired');assert.equal(reports[1].gate.passed,true);
  assert.deepEqual(await readFile(path),original);
  assert.ok(!reports[0].rows.flatMap((r:{hits:{id:string}[]})=>r.hits).some((h:{id:string})=>h.id==='quartz_old_plan'));
 }finally{snapshot?.close();f.sql.close();await rm(dir,{recursive:true,force:true});}
});

test('recorded eval marks missing calls as failures and rejects an output outside work',async()=>{
 await mkdir(resolve('work'),{recursive:true});const dir=await mkdtemp(resolve('work/eval-recorded-'));
 try{
  const cases=join(dir,'cases.json'),responses=join(dir,'responses.json'),out=join(dir,'report.json');
  await writeFile(cases,JSON.stringify([{id:'missing',query:'A question',origin:'synthetic',expected:[['notes/a.md']]}]));
  await writeFile(responses,'[]');
  const run=(destination:string)=>execFileSync(process.execPath,['--import','tsx','scripts/evaluate-consumption.ts','--responses',responses,'--cases',cases,'--out',destination],{stdio:'pipe'});
  assert.throws(()=>run(out));const report=JSON.parse(await readFile(out,'utf8'));
  assert.equal(report.metrics.cases,1);assert.equal(report.metrics.errors,1);assert.equal(report.metrics.evidenceCoverageAt5,0);
  assert.throws(()=>run(resolve('public-report.json')));
  assert.throws(()=>run(out));
 }finally{await rm(dir,{recursive:true,force:true});}
});
