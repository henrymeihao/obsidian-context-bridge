import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {queryTerms,candidateTerms} from '../src/recall-query.js';
import {experimentalCandidates,rankDocuments} from '../scripts/recall-experiments.js';

test('passage retrieval finds a concentrated answer rather than repeated unrelated headings',()=>{
 const documents=[
  {id:'guide',title:'Orchid handbook',text:Array(80).fill('Orchid deployment handbook headings.').join('\n')},
  {id:'record',title:'Team record',text:'Orchid deployment failed because the signing certificate expired. Renew the certificate before retrying.'},
 ];
 for(const method of ['bm25-document','bm25-passage','rrf-passage'] as const){
  const result=rankDocuments(documents,'Orchid signing certificate expired',method);
  assert.equal(result[0].id,'record');
  assert.ok(result[0].excerpt.includes('expired'));
 }
});

test('experimental ranking preserves scope, cap, source text and rejects an unknown plan',()=>{
 const f=fixture();try{
  for(const [path,body] of [['inside/a.md','Orchid overview'],['inside/z.md','Orchid certificate expired'],['outside/z.md','Orchid certificate expired']])
   f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,body,body.toLowerCase(),body.length,null,null,'2026-01-01','fixture');
  const sql="WITH candidates AS MATERIALIZED (SELECT path,modified,indexed_at,'' AS preview,'' AS matched,10 AS lexical FROM notes WHERE path LIKE 'inside/%' AND ? IS NOT NULL) SELECT * FROM candidates WHERE lexical>0 ORDER BY lexical DESC,path LIMIT 1";
  const tokens=JSON.stringify(candidateTerms(queryTerms('Orchid certificate expired')).sort((a,b)=>b.weight-a.weight).slice(0,128));
  for(const method of ['bm25-document','bm25-passage','rrf-passage'] as const){
   const result=experimentalCandidates(f.sql,sql,[tokens],'Orchid certificate expired',method);
   assert.equal(result?.length,1);
   assert.equal(result?.[0].path,'inside/z.md');
   assert.equal(result?.[0].preview,'Orchid certificate expired');
  }
  assert.throws(()=>experimentalCandidates(f.sql,sql,['[]'],'Orchid certificate expired','bm25-passage'),/unknown retrieval plan/);
  assert.equal(experimentalCandidates(f.sql,'SELECT * FROM notes',[],'Orchid','bm25-passage'),undefined);
 }finally{f.sql.close();}
});

test('ranking is deterministic and semantic aliases are not fabricated',()=>{
 const documents=[{id:'b',title:'Notes',text:'orchid flight'},{id:'a',title:'Notes',text:'orchid flight'}];
 assert.deepEqual(rankDocuments(documents,'orchid','bm25-passage'),rankDocuments(documents,'orchid','bm25-passage'));
 assert.deepEqual(rankDocuments(documents,'unrelated sailboat','bm25-passage'),[]);
});
