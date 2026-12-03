import {test} from 'node:test';
import assert from 'node:assert/strict';
import {answerCaseSchema,scoreAnswer,summarizeAnswers,scoreGroundedAnswer,summarizeGroundedAnswers} from '../scripts/answer-evaluation.js';
import {scoreCase} from '../scripts/recall-evaluation.js';

const source={path:'fixture/release.md',startLine:2,endLine:3};
const question=answerCaseSchema.parse({id:'fictional-release',query:'Is the release fully accepted?',facts:[
 {id:'deployment',status:'asserted',value:'complete',support:[source]},
 {id:'acceptance',status:'asserted',value:'pending',support:[source]},
 {id:'release-date',status:'unknown'},
]});
const claim=(id:string,value:string)=>({id,status:'asserted',value,citations:[source]});
const correct={claims:[claim('deployment','complete'),claim('acceptance','pending'),{id:'release-date',status:'unknown'}]};

test('finding the expected file does not make an unsupported answer correct',()=>{
 const evidence=scoreCase({id:'fixture',query:question.query,origin:'synthetic',expected:[[source.path]]},{status:'returned',result:{matches:[{id:source.path,kind:'note',type:'note',summary:'Deployment complete; acceptance pending.',source}]}});
 assert.equal(evidence.outcome,'full');
 const wrong=scoreAnswer(question,{status:'answered',answer:{claims:[claim('deployment','complete'),claim('acceptance','complete'),{id:'release-date',status:'unknown'}]}});
 assert.equal(wrong.passed,false);assert.ok(wrong.errors.includes('wrong_fact:acceptance'));
 assert.equal(scoreAnswer(question,{status:'answered',answer:correct}).passed,true);
});

test('provided-source protocol rejects oversized, unavailable and unverified citations without changing v1',()=>{
 const expected=answerCaseSchema.parse({id:'range-fixture',query:'Accepted?',facts:[{id:'accepted',status:'asserted',value:false,support:[source]}]});
 const answer={claims:[{id:'accepted',status:'asserted',value:false,citations:[{...source,startLine:1,endLine:9999}]}]};
 assert.equal(scoreAnswer(expected,{status:'answered',answer}).passed,true,'v1 tests annotated support only');
 const provided=[{...source,verifiedQuote:true}];
 const wide=scoreGroundedAnswer({expected,attempt:{status:'answered',answer},provided});
 assert.equal(wide.passed,false);assert.equal(wide.correct,0);assert.ok(wide.errors.includes('unprovided_citation:accepted'));
 const narrow={claims:[{id:'accepted',status:'asserted',value:false,citations:[source]}]};
 assert.equal(scoreGroundedAnswer({expected,attempt:{status:'answered',answer:narrow},provided}).passed,true);
 assert.equal(scoreGroundedAnswer({expected,attempt:{status:'answered',answer:narrow},provided:[]}).passed,false);
 assert.equal(scoreGroundedAnswer({expected,attempt:{status:'answered',answer:narrow},provided:[{...source,verifiedQuote:false}]}).passed,false);
 const failed=scoreGroundedAnswer({expected,attempt:{status:'error',message:'Unavailable'},provided});
 const summary=summarizeGroundedAnswers([wide,failed]);
 assert.equal(summary.cases,2);assert.equal(summary.invocationErrors,1);assert.equal(summary.caseAccuracy,0);
 assert.throws(()=>scoreGroundedAnswer({expected,attempt:{status:'answered',answer:narrow},provided:[{...source,startLine:4,endLine:2,verifiedQuote:true}]}));
});

test('claim scoring rejects missing support, wrong ranges and invented facts',()=>{
 const citationWrong={...claim('acceptance','pending'),citations:[{...source,startLine:1,endLine:1}]};
 const row=scoreAnswer(question,{status:'answered',answer:{claims:[claim('deployment','complete'),citationWrong,{id:'release-date',status:'unknown'}]}});
 assert.ok(row.errors.includes('unsupported_citation:acceptance'));
 const invented=scoreAnswer(question,{status:'answered',answer:{claims:[...correct.claims,claim('revenue','large')]}});
 assert.ok(invented.errors.includes('unannotated_claim:revenue'));
 const date=scoreAnswer(question,{status:'answered',answer:{claims:[claim('deployment','complete'),claim('acceptance','pending'),claim('release-date','2026-01-01')]}});
 assert.ok(date.errors.includes('unsupported_assertion:release-date'));
});

test('unknown answers, omissions, malformed output and failures remain in the denominator',()=>{
 const full=scoreAnswer(question,{status:'answered',answer:correct});
 const failed=scoreAnswer(question,{status:'error',message:'Model unavailable'});
 const empty=scoreAnswer(question,{status:'answered',answer:{claims:[]}});
 const duplicate=scoreAnswer(question,{status:'answered',answer:{claims:[claim('deployment','complete'),claim('deployment','complete')]}});
 assert.equal(empty.coverage,0);assert.equal(duplicate.passed,false);
 const summary=summarizeAnswers([full,failed,empty,duplicate]);
 assert.equal(summary.cases,4);assert.equal(summary.caseAccuracy,0.25);assert.equal(summary.invocationErrors,1);
});
