import test from 'node:test';
import assert from 'node:assert/strict';
import {queryTerms,relevance,candidateTerms} from '../src/recall-query.js';

const question='我对搬家和装修的顺序最后定了吗？关于房贷我有什么顾虑？';

test('Han questions yield dictionary words without question or function words',()=>{
 const {words}=queryTerms(question);
 for(const word of ['搬家','装修','顺序','顾虑','房贷'])assert.ok(words.includes(word),word);
 for(const word of ['什么','最后','关于'])assert.ok(!words.includes(word),word);
 assert.deepEqual(queryTerms(question,{words:false}).words,[]);
});

test('a short record sharing the question words outranks text sharing only its phrasing',()=>{
 const terms=queryTerms(question);
 const record=relevance('还没定搬家与装修的先后，担心房贷压力。','move-plan',terms);
 const phrasing=relevance('最后定了吗？我有什么想法，关于这件事。','misc',terms);
 assert.ok(record>phrasing,`${record} <= ${phrasing}`);
});

test('dictionary words select candidates no more strongly than bigrams',()=>{
 const weights=new Map(candidateTerms(queryTerms(question)).map(t=>[t.term,t.weight]));
 assert.equal(weights.get('装修'),1);
 assert.equal(weights.get('房贷'),1);
});

test('caller wordings reach a record phrased differently and never outweigh exact phrases',()=>{
 const q='我在职业方面有什么成长？',record='启动下一轮求职，主攻新方向。';
 assert.equal(relevance(record,'job-search',queryTerms(q)),0);
 const terms=queryTerms(q,{wordings:['求职',' Career ','职业']});
 assert.ok(relevance(record,'job-search',terms)>0);
 assert.deepEqual(terms.wordings,['求职','career']);
 const weights=new Map(candidateTerms(terms).map(t=>[t.term,t.weight]));
 assert.equal(weights.get('求职'),2);
 assert.ok(weights.get(q.normalize('NFKC').toLowerCase())===8);
});
