import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {spawnSync} from 'node:child_process';

test('grounded replay CLI keeps missing calls and invalid citations in its denominator',async()=>{
 const work=resolve('work');await mkdir(work,{recursive:true});const dir=await mkdtemp(join(work,'answer-replay-'));
 try{
  const source={path:'fixture.md',startLine:2,endLine:2};
  const cases=['correct','wide','missing'].map(id=>({id,query:'Accepted?',facts:[{id:'accepted',status:'asserted',value:false,support:[source]}]}));
  const answer=(endLine:number)=>({claims:[{id:'accepted',status:'asserted',value:false,citations:[{...source,endLine}]}]});
  const attempts=[{id:'correct',attempt:{status:'answered',answer:answer(2)}},{id:'wide',attempt:{status:'answered',answer:answer(9999)}}];
  const provided=cases.map(c=>({id:c.id,sources:[{...source,verifiedQuote:true}]}));
  for(const [name,value] of [['cases',cases],['attempts',attempts],['provided',provided]])await writeFile(join(dir,name+'.json'),JSON.stringify(value));
  const out=join(dir,'report.json');
  const run=spawnSync('npx',['tsx','scripts/evaluate-answers.ts','--cases',join(dir,'cases.json'),'--attempts',join(dir,'attempts.json'),'--provided',join(dir,'provided.json'),'--out',out],{encoding:'utf8'});
  assert.equal(run.status,1,run.stderr);
  const report=JSON.parse(await readFile(out,'utf8'));
  assert.equal(report.metrics.cases,3);assert.equal(report.metrics.passed,1);assert.equal(report.metrics.invocationErrors,1);
  assert.equal(report.metrics.caseAccuracy,1/3);
  assert.ok(report.rows.find((r:{id:string})=>r.id==='wide').errors.includes('unprovided_citation:accepted'));
  const repeated=spawnSync('npx',['tsx','scripts/evaluate-answers.ts','--cases',join(dir,'cases.json'),'--attempts',join(dir,'attempts.json'),'--provided',join(dir,'provided.json'),'--out',out],{encoding:'utf8'});
  assert.notEqual(repeated.status,0);assert.equal(await readFile(out,'utf8'),JSON.stringify(report,null,2));
 }finally{await rm(dir,{recursive:true,force:true});}
});
