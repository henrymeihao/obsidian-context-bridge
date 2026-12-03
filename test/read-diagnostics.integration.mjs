import {test} from 'node:test';
import assert from 'node:assert/strict';
import {workerdFixture} from './workerd-fixture.mjs';

test('MCP reports a safe stage and reference for a real D1 read failure',async()=>{
 const f=await workerdFixture(()=>{throw Error('No network expected');});
 try{
  await f.db.exec('DROP TABLE personal_memory');
  const response=await f.mf.dispatchFetch('https://fixture.invalid/mcp',{
   method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
   body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'recall_memory',arguments:{query:'private-fixture-needle',limit:5}}}),
  });
  assert.equal(response.status,200);
  const {result}=await response.json();
  assert.equal(result.isError,true);
  assert.equal(result._meta?.read_error?.category,'database');
  assert.equal(result._meta.read_error.stage,'memory_sql');
  assert.equal(result._meta.read_error.reason,'missing_table');
  assert.match(result._meta.read_error.reference,/^[0-9a-f-]{36}$/);
  const text=result.content[0].text;
  assert.ok(text.includes(result._meta.read_error.reference));
  assert.ok(!text.includes('private-fixture-needle'));
  assert.ok(!text.includes('personal_memory'));
 }finally{await f.dispose();}
});
