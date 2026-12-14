import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ReadFailure,readToolResult,readErrorCategory,readStage} from '../src/read-diagnostics.js';

test('read stages retry transient database contention but preserve real failures',async()=>{
 let attempts=0;
 const value=await readStage('memory_sql',async()=>{
  attempts++;
  if(attempts<3)throw new Error('D1_ERROR: SQLITE_BUSY');
  return 'ok';
 });
 assert.equal(value,'ok');
 assert.equal(attempts,3);
 await assert.rejects(
  readStage('memory_sql',async()=>{throw new Error('D1_ERROR: no such table: personal_memory');}),
  error=>error instanceof ReadFailure&&error.stage==='memory_sql'&&error.cause instanceof Error&&error.cause.message.includes('no such table')
 );
});

test('read errors and logs contain only fixed diagnostics, never upstream text or causes',async()=>{
 const privateText='https://private.invalid/user/note.md?token=private-key SELECT private_body';
 const events:unknown[]=[];
 const result=await readToolResult(async()=>{throw new ReadFailure('notes_sql',new Error('D1_ERROR: '+privateText));},e=>events.push(e));
 assert.equal(result.isError,true);
 assert.equal(result._meta?.read_error.category,'database');
 assert.equal(result._meta?.read_error.stage,'notes_sql');
 assert.deepEqual(events,[result._meta?.read_error]);
 assert.ok(!JSON.stringify({result,events}).includes('private'));
 const forged=await readToolResult(async()=>{throw new Error('Note '+privateText);},()=>{});
 assert.ok(!JSON.stringify(forged).includes('private'));
});

test('serialization failures are distinct from no matches; successful results stay unchanged',async()=>{
 const circular:{self?:unknown}={};circular.self=circular;
 const failure=await readToolResult(async()=>circular,()=>{});
 assert.equal(failure._meta?.read_error.category,'serialization');
 assert.equal(failure.isError,true);
 const value={matches:[],insufficient_evidence:true};
 const success=await readToolResult(async()=>value,()=>{assert.fail('success must not log');});
 assert.equal('isError' in success,false);
 assert.deepEqual(JSON.parse(success.content[0].text),value);
 assert.equal(readErrorCategory(new DOMException('private','TimeoutError'),'operation'),'timeout');
 assert.equal(readErrorCategory('private','operation'),'unknown');
});
