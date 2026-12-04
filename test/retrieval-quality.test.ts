import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scoreRetrievalQuality,summarizeRetrievalQuality} from '../scripts/retrieval-quality.js';

const labels={corpus:['answer','support','noise'],relevance:{answer:2,support:1,noise:0}};
test('complete coverage can still have poor precision and ranking quality',()=>{
 const good=scoreRetrievalQuality(labels,{status:'returned',ids:['answer','support']},2);
 assert.equal(good.precisionAtK,1);assert.equal(good.recallAtK,1);assert.equal(good.ndcgAtK,1);
 const noisy=scoreRetrievalQuality(labels,{status:'returned',ids:['noise','support','answer']},3);
 assert.equal(noisy.recallAtK,1);assert.equal(noisy.precisionAtK,2/3);
 assert.ok(noisy.ndcgAtK<1);assert.equal(noisy.top1Correct,false);
});
test('incomplete annotations cannot masquerade as exhaustive precision',()=>{
 assert.throws(()=>scoreRetrievalQuality({corpus:['answer','noise'],relevance:{answer:2}},{status:'returned',ids:['answer']}),/complete/);
 assert.throws(()=>scoreRetrievalQuality({corpus:['answer'],relevance:{answer:2,other:0}},{status:'returned',ids:['answer']}),/complete/);
});
test('errors, missing results, unjudged sources and duplicates remain failures',()=>{
 const good=scoreRetrievalQuality(labels,{status:'returned',ids:['answer']},1);
 const missing=scoreRetrievalQuality(labels,{status:'returned',ids:[]},1);
 const error=scoreRetrievalQuality(labels,{status:'error',message:'Read failed'},1);
 assert.equal(missing.recallAtK,0);assert.equal(missing.top1Correct,false);
 assert.equal(scoreRetrievalQuality(labels,{status:'returned',ids:['unknown']}).error,'unjudged_source');
 assert.equal(scoreRetrievalQuality(labels,{status:'returned',ids:['answer','answer']}).error,'invalid_ranking');
 const result=summarizeRetrievalQuality([good,missing,error]);
 assert.equal(result.cases,3);assert.equal(result.errors,1);assert.equal(result.top1Accuracy,1/3);
});
