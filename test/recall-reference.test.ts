import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {queryTerms,candidateTerms} from '../src/recall-query.js';
import {referenceCandidates} from '../scripts/recall-reference.js';

test('full-field reference ranks actual fields before the cap and preserves SQL scope',()=>{
 const f=fixture();try{
  for(const [path,body] of [['scope/a.md','Orchid body'],['scope/z_Orchid.md','Orchid result'],['outside/Orchid.md','Orchid result']])
   f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run(path,body,body.toLowerCase(),body.length,null,null,'2026-01-01','fixture');
  const sql="WITH candidates AS MATERIALIZED (SELECT path,modified,indexed_at,'' AS preview,'' AS matched,10 AS lexical FROM notes WHERE path LIKE 'scope/%' AND ? IS NOT NULL) SELECT * FROM candidates WHERE lexical>0 ORDER BY lexical DESC,path LIMIT 1";
  const tokens=JSON.stringify(candidateTerms(queryTerms('Orchid')).sort((a,b)=>b.weight-a.weight).slice(0,128));
  assert.equal(f.sql.prepare(sql).get(tokens)?.path,'scope/a.md');
  const ranked=referenceCandidates(f.sql,sql,[tokens],'Orchid');
  assert.equal(ranked?.[0]?.path,'scope/z_Orchid.md');
  assert.equal(ranked?.[0]?.preview,'Orchid result');
  assert.equal(ranked?.[0]?.matched,'');
  assert.throws(()=>referenceCandidates(f.sql,sql,['[]'],'Orchid'),/unknown retrieval plan/);
 }finally{f.sql.close();}
});
