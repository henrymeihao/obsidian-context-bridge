import {test} from 'node:test';
import assert from 'node:assert/strict';
import {evaluationCases,evaluateQuestions,scoreCase,summarizeEvaluation,verifyExcerpt} from '../scripts/recall-evaluation.js';

const question={id:'fixture-case',query:'Quartz Lab 下一步是什么？',origin:'synthetic fixture',expected:[['notes/a.md','notes/alternative.md'],['notes/b.md']]};
const hit=(path:string,line=1)=>({id:path,kind:'note',type:'note',summary:'Fixture evidence',source:{path,startLine:line,endLine:line}});

test('eval counts every required group, caps at five and retains failed calls in the denominator',()=>{
 const partial=scoreCase(question,{status:'returned',result:{matches:[hit('notes/alternative.md')],candidate_truncated:true}});
 assert.equal(partial.coverageAt5,0.5);assert.equal(partial.outcome,'partial');
 const full=scoreCase(question,{status:'returned',result:{matches:[hit('notes/a.md'),hit('notes/b.md')]}});
 assert.equal(full.coverageAt5,1);
 const capped=scoreCase(question,{status:'returned',result:{matches:[...Array.from({length:5},(_,i)=>hit(`noise/${i}.md`)),hit('notes/a.md')]}});
 assert.equal(capped.coverageAt5,0);
 const failed=scoreCase(question,{status:'error',message:'Read unavailable'});
 const metrics=summarizeEvaluation([full,failed]);
 assert.equal(metrics.cases,2);assert.equal(metrics.errors,1);assert.equal(metrics.evidenceCoverageAt5,0.5);
 assert.equal(partial.provenance[0],'unverified');
});

test('eval invokes the real question only, never gold or author-assisted filters; later cases survive errors',async()=>{
 const questions=evaluationCases.parse([question,{...question,id:'second'},{...question,id:'third'}]);
 const calls:unknown[]=[];
 const rows=await evaluateQuestions(questions,async request=>{
  calls.push(request);if(calls.length===2)throw Error('Fixture outage');
  return {matches:[hit('notes/a.md'),hit('notes/b.md')]};
 });
 assert.deepEqual(calls,questions.map(q=>({query:q.query,limit:5})));
 assert.deepEqual(rows.map(r=>r.outcome),['full','error','full']);
 assert.equal(summarizeEvaluation(rows).errors,1);
});

test('eval rejects malformed responses and invalid suites without manufacturing successful provenance',()=>{
 assert.equal(scoreCase(question,{status:'returned',result:{message:'Read unavailable'}}).outcome,'error');
 assert.equal(scoreCase(question,{status:'returned',result:{matches:[{...hit('notes/a.md'),source:{path:'notes/a.md',startLine:0,endLine:1}}]}}).outcome,'error');
 assert.throws(()=>evaluationCases.parse([question,question]));
 assert.throws(()=>evaluationCases.parse([{...question,expected:[[]]}]));
 assert.ok(verifyExcerpt('Title\r\nFixture evidence\r\n',hit('notes/a.md',2)));
 assert.ok(!verifyExcerpt('Title\nOther text\n',hit('notes/a.md',2)));
 assert.ok(!verifyExcerpt('Fixture evidence\n',hit('notes/a.md',3)));
 const row=scoreCase(question,{status:'returned',result:{matches:[hit('notes/a.md')]}},()=> 'invalid');
 assert.equal(row.provenance[0],'invalid');
 assert.equal(scoreCase(question,{status:'returned',result:{matches:[hit('notes/a.md')]}},()=>{throw Error('Corrupted source');}).outcome,'error');
 assert.ok(!verifyExcerpt('Fixture evidence\n',{...hit('notes/a.md'),summary:'Fixture evidence  '}));
});

test('eval reports rank, labelled precision and answer support only where the suite annotates them',()=>{
 const single={id:'ranked',query:'Which glaze did the Quartz Lab kiln use?',origin:'synthetic fixture',expected:[['notes/a.md']]};
 const text=(path:string,summary:string)=>({...hit(path),summary});
 const plain=scoreCase(single,{status:'returned',result:{matches:[hit('noise/0.md'),hit('noise/1.md'),hit('notes/a.md')]}});
 assert.equal(plain.firstRank,3);assert.equal(plain.precisionAt5,null);assert.equal(plain.answerSupportAt5,null);
 const labelled=evaluationCases.parse([{...single,relevant:['notes/related.md'],answer:[['Celadon','青瓷'],['1280']]}])[0];
 const row=scoreCase(labelled,{status:'returned',result:{matches:[text('notes/a.md','The kiln used CELADON glaze'),text('notes/related.md','Firing notes'),text('noise/0.md','Unrelated'),text('noise/1.md','Unrelated')]}});
 assert.equal(row.firstRank,1);assert.equal(row.precisionAt5,0.5);assert.equal(row.answerSupportAt5,0.5);
 const context=scoreCase(labelled,{status:'returned',result:{matches:[{...text('notes/a.md','青瓷'),context:'Fired at 1280 degrees',context_source:{path:'notes/a.md',startLine:3,endLine:3}}]}});
 assert.equal(context.answerSupportAt5,1);assert.equal(context.precisionAt5,1);
 const missed=scoreCase(labelled,{status:'returned',result:{matches:[]}});
 assert.equal(missed.firstRank,null);assert.equal(missed.precisionAt5,null);assert.equal(missed.answerSupportAt5,0);
 const failed=scoreCase(labelled,{status:'error',message:'Read unavailable'});
 assert.equal(failed.answerSupportAt5,0);assert.equal(failed.precisionAt5,null);
 const metrics=summarizeEvaluation([plain,row,missed]);
 assert.equal(metrics.top1,1);assert.equal(metrics.top3,2);assert.ok(Math.abs(metrics.mrrAt5-(1/3+1)/3)<1e-9);
 assert.equal(metrics.precisionLabeledCases,1);assert.equal(metrics.precisionAt5,0.5);
 assert.equal(metrics.answerLabeledCases,2);assert.equal(metrics.answerSupportAt5,0.25);
 const unlabelled=summarizeEvaluation([plain]);
 assert.equal(unlabelled.precisionAt5,null);assert.equal(unlabelled.answerSupportAt5,null);
 assert.throws(()=>evaluationCases.parse([{...single,answer:[]}]));
});
