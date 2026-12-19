import assert from 'node:assert/strict';
import test from 'node:test';
import {captureIdea, IDEA_PATH} from '../src/inspiration.js';

const env = {WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'fixture',WEBDAV_ROOT:'test',ACCESS_MODE:'vault',ALLOWED_NOTES:''};
const idea = {record_id:'example_01',title:'同题',thought:'新思路',attribution:'ai',source:'讨论'} as const;
test('conflict reloads and preserves the other writer, BOM and CRLF',async()=>{
  let body='\uFEFF# 标题\r\n## 同题\r\n原文\r\n## 其他\r\n保留\r\n';
  let count=0;
  const result=await captureIdea(env,idea,async(url,init)=>{
    assert.equal(decodeURIComponent(String(url)),`https://dav.jianguoyun.com/dav/test/${IDEA_PATH}`);
    if(init?.method==='PUT'){
      assert.equal(new Headers(init.headers).get('If-Match'),String(count));
      if(count++===0){
        body+='并发修改\r\n';
        return new Response(null,{status:412});
      }
      body=String(init.body);
    }
    return new Response(body,{headers:{etag:String(count)}});
  });
  assert.equal(result.status,'enriched');
  assert.match(body,/^\uFEFF# 标题\r\n## 同题\r\n原文\r\n[\s\S]*新思路[\s\S]*## 其他\r\n保留\r\n并发修改\r\n$/);
  assert.equal(count,2);
});
test('reject ambiguous or unverifiable writes, injected headings and weak tags',async()=>{
  for(const tag of ['*','W/"abc"','a,b','']){
    let puts=0;
    await assert.rejects(captureIdea(env,idea,async(_,init)=>{
      if(init?.method==='PUT') puts++;
      return new Response('原文',{headers:{etag:tag}});
    }),/Unsafe validator/);
    assert.equal(puts,0);
  }
  await assert.rejects(captureIdea(env,idea,async()=>new Response('原文',{headers:{etag:'a'}})),/Unverified/);
  await assert.rejects(captureIdea(env,idea,async()=>new Response('## 同题\n## 同题',{headers:{etag:'a'}})),/Ambiguous/);
  for(const title of ['题目\n## 注入','<!-- idea:fake -->']){
    await assert.rejects(captureIdea(env,{...idea,title},async()=>assert.fail('invalid input reached network')), {name:'ZodError'});
  }
});
