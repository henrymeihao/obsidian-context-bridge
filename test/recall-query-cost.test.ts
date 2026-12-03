import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {captureMemory,MEMORY_SCOPE} from '../src/memory.js';
import {recallMemory} from '../src/recall.js';

const terms='amber quartz cobalt copper silver violet indigo scarlet';

test('memory candidate scoring folds a long body a bounded number of times',async()=>{
 const f=fixture();try{
  const context='neutral '.repeat(440)+terms;
  await captureMemory(f.env,{memory_id:'fixture_query_cost',topic:'query-cost',type:'exploration',summary:'Fictional material notes',context,
   agent:'fixture',session_ref:'fixture',source_refs:['fixture:statement'],evidence:'user_statement',stance:'confirmed',
   occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z',authorization_ref:'fixture'},[MEMORY_SCOPE],f.fetcher);
  let folds=0;
  // ASCII fixture preserves SQLite lower semantics; this is a work counter, not a timer.
  f.sql.function('lower',{deterministic:true},value=>{
   if(value===null)return null;
   const text=String(value);if(text.length>1000)folds++;
   return text.replace(/[A-Z]/g,c=>c.toLowerCase());
  });
  const result=await recallMemory(f.env,{query:terms,types:['exploration'],as_of:'2026-02-01T00:00:00Z'});
  assert.equal(result.matches[0]?.id,'fixture_query_cost');
  assert.ok(folds<=3,`long memory body folded ${folds} times`);
 }finally{f.sql.close();}
});

test('excerpt location folds each long note once without changing citation offsets',async()=>{
 const f=fixture();try{
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const text=('neutral line\r\n').repeat(1000)+'İ '+terms+'\r\n';
  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run('fixture/material.md',text,text.toLowerCase(),text.length,null,null,'2026-01-01','fixture');
  let folds=0;
  f.sql.function('lower',{deterministic:true},value=>{
   if(value===null)return null;
   const body=String(value);if(body.length>1000)folds++;
   return body.replace(/[A-Z]/g,c=>c.toLowerCase());
  });
  const result=await recallMemory(f.env,{query:terms});
  assert.equal(result.matches[0]?.source.startLine,1001);
  assert.equal(result.matches[0]?.summary,terms);
  assert.equal(folds,1,`long note folded ${folds} times`);
 }finally{f.sql.close();}
});
