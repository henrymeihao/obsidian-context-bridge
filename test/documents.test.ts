import test from 'node:test';
import assert from 'node:assert/strict';
import {syncFixture} from './sync-fixture.js';
import {documents,writeDocument,DOCUMENT_SCOPE} from '../src/documents.js';

const rights=['context:read',DOCUMENT_SCOPE];
const envFor = ()=>({...syncFixture().env,XHS_DOCUMENT_DIR:'写作/运营'});
const add={id:'xhs_posts',operation_id:'create-001',expected_etag:'*',content:'# 发布\n'};
test('denies arbitrary path, unknown id, malformed root, missing scope',async()=>{
  const env=envFor();
  for(const dir of ['','../a','%2e','Agent共享','a/.trash']) assert.deepEqual(documents({...env,XHS_DOCUMENT_DIR:dir}),[]);
  assert.deepEqual(documents({...env,ACCESS_MODE:'allowlist'}),[]);
  const calls:string[]=[];
  const mock:typeof fetch=async url=>{calls.push(String(url));return new Response('');};
  for(const bad of [{path:'a.md'},{id:'../secret.md'},{content:''}]){
    await assert.rejects(writeDocument(env,rights,'append',{...add,...bad},mock));
  }
  await assert.rejects(writeDocument(env,['context:read'],'append',add,mock));
  assert.equal(calls.length,0);
});

test('two writers, backup, stale ETag and lost response',async()=>{
  const {env:base,sql}=syncFixture();
  const env={...base,XHS_DOCUMENT_DIR:'写作/运营'};
  let text='人工修改\n# 记录\n',v=1,lost=false;
  const mock:typeof fetch=async (_,init)=>{
    if(init?.method==='PUT'){
      if(new Headers(init.headers).get('if-match')!==String(v)) return new Response(null,{status:412});
      text=String(init.body);v++;
      if(lost) throw Error('disconnected');
      return new Response(null,{status:204});
    }
    return new Response(text,{headers:{etag:String(v)}});
  };
  const first={...add,expected_etag:'1'};
  const pair=await Promise.allSettled([first,{...first,operation_id:'create-002',content:'other'}]
    .map(data=>writeDocument(env,rights,'append',data,mock)));
  assert.equal(pair.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(v,2);
  assert.ok(text.startsWith('人工修改\n# 记录\n'));
  assert.equal(sql.prepare('SELECT backup FROM document_operations WHERE verified=1').get()!.backup,'人工修改\n# 记录\n');
  await assert.rejects(writeDocument(env,rights,'append',{...first,operation_id:'create-003'},mock),/Version conflict/);
  await assert.rejects(writeDocument(env,rights,'append',{...first,content:'different'},mock),/ID conflict/);
  const pending={...add,expected_etag:'2',operation_id:'create-004'};
  lost=true;
  await assert.rejects(writeDocument(env,rights,'append',pending,mock),/disconnected/);
  assert.equal((await writeDocument(env,rights,'append',pending,mock)).vault_synced,true);
  assert.equal(v,3);
  sql.close();
});
