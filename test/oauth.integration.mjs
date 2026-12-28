// Isolated protocol integration: in-memory OAuth KV and synthetic WebDAV only.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { randomBytes, createHash } from 'node:crypto';
import { fixture } from './activity-fixture.ts';
registerHooks({
 resolve(s,c,next) { return s === 'cloudflare:workers' ? {url:s,shortCircuit:true} : next(s,c); },
 load(u,c,next) { return u === 'cloudflare:workers' ? {format:'module',source:'export class WorkerEntrypoint {}',shortCircuit:true} : next(u,c); }
});
const {default:worker} = await import('../src/index.ts');
test('fresh OAuth + PKCE + MCP read, scoped append and idempotent retry', async () => {
 const origin='https://bridge.example', data=new Map(), key=randomBytes(32).toString('base64url');
 const kv={
  async get(k,t) { const r=data.get(k); return r ? (t==='json'||t?.type==='json' ? JSON.parse(r.value) : r.value) : null; },
  async put(k,v,o) { data.set(k,{value:v,metadata:o?.metadata}); },
  async delete(k) { data.delete(k); },
  async list(o) { return {keys:[...data].filter(([k])=>k.startsWith(o?.prefix||'')).map(([name,r])=>({name,metadata:r.metadata})),list_complete:true,cursor:''}; }
 };
 const env={PUBLIC_ORIGIN:origin,OAUTH_KV:kv,WEBDAV_ROOT:'example',ALLOWED_NOTES:'测试.md,饮食记录.md',WEBDAV_USERNAME:'fixture',WEBDAV_PASSWORD:'fixture',OWNER_KEY_SHA256:createHash('sha256').update(key).digest('hex')};
 const background=[];
 const ctx=()=>({waitUntil(job){background.push(job);},passThroughOnException(){},props:{}});
 const request=(p,init={})=>worker.fetch(new Request(origin+p,init),env,ctx());
 assert.equal((await request('/mcp',{method:'POST'})).status,401);
 const discovery=await (await request('/.well-known/oauth-authorization-server')).json();
 assert.equal(discovery.authorization_endpoint,origin+'/authorize');
 const originalFetch=globalThis.fetch;
 let diet='# Example\n',version=1,puts=0;
 globalThis.fetch=async (url,init={})=>{
  const u=new URL(String(url));
  assert.equal(u.origin,'https://dav.jianguoyun.com','no real network allowed');
  const p=decodeURIComponent(u.pathname);
  assert.ok(['/dav/example/测试.md','/dav/example/饮食记录.md'].includes(p));
  if(init.method==='PUT') {
   assert.ok(p.endsWith('饮食记录.md'));
   assert.equal(init.headers['If-Match'],String(version));
   diet=new TextDecoder().decode(init.body);version++;puts++;
   return new Response(null,{status:204});
  }
  return new Response(p.endsWith('测试.md')?'# Test\nSynthetic note\n':diet,{headers:{etag:String(version)}});
 };
 try {
  const authorize=async scope=>{
   const registered=await request('/oauth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'integration <test>',redirect_uris:['https://client.example/callback'],token_endpoint_auth_method:'none',grant_types:['authorization_code','refresh_token'],response_types:['code']})});
   assert.equal(registered.status,201);
   const client=await registered.json(), verifier=randomBytes(48).toString('base64url');
   const params=new URLSearchParams({client_id:client.client_id,redirect_uri:'https://client.example/callback',response_type:'code',scope,state:'test-state',resource:origin+'/mcp',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
   const startConsent=async()=>{
    const page=await request('/authorize?'+params), html=await page.text();
    assert.equal(page.status,200);assert.ok(!html.includes('integration <test>'));
    assert.equal(page.headers.get('referrer-policy'),'same-origin');
    assert.equal(page.headers.get('x-content-type-options'),'nosniff');
    assert.ok(page.headers.get('content-security-policy').includes("form-action 'self' https://client.example;"));
    const handle=html.match(/name="handle" value="([^"]+)"/)[1];
    const cookie=page.headers.getSetCookie().map(s=>s.split(';')[0]).join('; ');
    return {handle,cookie};
   };
   const first=await startConsent();
   const postWith=(session,owner_key=key,site=origin)=>request('/authorize',{method:'POST',headers:{origin:site,cookie:session.cookie,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({handle:session.handle,owner_key,decision:'approve'})});
   assert.equal((await postWith(first,key,'https://untrusted.example')).status,403);
   // Wrong owner_key consumes the one-shot handle; replaying the same handle fails with 400.
   const wrongKey=await postWith(first,'wrong-key');
   assert.equal(wrongKey.status,403);
   assert.equal(wrongKey.headers.get('cache-control'),'no-store');
   assert.equal((await postWith(first)).status,400);
   // Start a fresh consent transaction for valid approval -> standard 302 Found redirect.
   const fresh=await startConsent();
   const approved=await postWith(fresh);assert.equal(approved.status,302,await approved.clone().text());
   assert.equal(approved.headers.get('cache-control'),'no-store');
   assert.equal(approved.headers.get('referrer-policy'),'no-referrer');
   assert.equal(approved.headers.get('x-content-type-options'),'nosniff');
   const location=approved.headers.get('location');
   assert.ok(location,'302 redirect must include Location header');
   assert.equal((await postWith(fresh)).status,400);
   const callback=new URL(location);assert.equal(callback.searchParams.get('state'),'test-state');
   const response=await request('/oauth/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'authorization_code',client_id:client.client_id,code:callback.searchParams.get('code'),code_verifier:verifier,redirect_uri:'https://client.example/callback',resource:origin+'/mcp'})});
   assert.equal(response.status,200,await response.clone().text());
   return (await response.json()).access_token;
  };
  const rpc=async (token,method,params)=>{
   const res=await request('/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
   assert.equal(res.status,200,await res.clone().text());return res.json();
  };
  const token=await authorize('context:read');
  assert.equal((await rpc(token,'initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}})).result.serverInfo.name,'obsidian-context-bridge');
  const listed=await rpc(token,'tools/list',{});assert.ok(listed.result.tools.some(t=>t.name==='read_context'));
  const read=await rpc(token,'tools/call',{name:'read_context',arguments:{path:'测试.md'}});
  assert.ok(read.result.content[0].text.includes('Synthetic note'));
  const args={date:'2026-01-01',text:'Synthetic meal',record_id:'integration_001'};
  assert.equal((await rpc(token,'tools/call',{name:'append_diet_record',arguments:args})).result.isError,true);
  assert.equal(puts,0);
  const writer=await authorize('context:read context:append:diet');
  for(let i=0;i<2;i++) { const result=await rpc(writer,'tools/call',{name:'append_diet_record',arguments:args});assert.ok(!result.result.isError,JSON.stringify(result)); }
  assert.equal(puts,1);assert.ok(diet.includes('Synthetic meal'));
  // Reuse real SQLite + conditional synthetic WebDAV behind the OAuth/MCP boundary.
  const activity=fixture();
  Object.assign(env,activity.env);
  globalThis.fetch=activity.fetcher;
  await Promise.all(background.splice(0));
  const metaBefore = activity.sql.prepare('SELECT * FROM index_meta ORDER BY key').all();
  await rpc(token,'tools/list',{});
  await Promise.all(background.splice(0));
  assert.deepEqual(activity.sql.prepare('SELECT * FROM index_meta ORDER BY key').all(),metaBefore,'read requests must not start index maintenance');
  const event={event_id:'oauth_activity_001',project:'demo-project',project_name:'Demo',task_id:'demo-task',task_name:'Demo task',agent:'Fixture',session_ref:'synthetic-session',occurred_at:new Date(Date.now()-60000).toISOString(),kind:'progress',evidence:'observed_action',status:'in_progress',summary:'Synthetic progress',sources:['Synthetic test']};
  for(const denied of [token,writer]) {
   const result=await rpc(denied,'tools/call',{name:'append_activity',arguments:event});
   assert.equal(result.result.isError,true);
   assert.ok(result.result._meta['mcp/www_authenticate'][0].includes('context:write:activity'));
  }
  assert.equal(activity.sql.prepare('SELECT COUNT(*) AS n FROM shared_activity').get().n,0);
  assert.equal(activity.puts,0);
  const activityWriter=await authorize('context:read context:write:activity');
  for(let i=0;i<2;i++) {
   const result=await rpc(activityWriter,'tools/call',{name:'append_activity',arguments:event});
   assert.ok(!result.result.isError,JSON.stringify(result));
   assert.equal(JSON.parse(result.result.content[0].text).vault_synced,true);
  }
  assert.equal(activity.sql.prepare('SELECT COUNT(*) AS n FROM shared_activity').get().n,1);
  const memory={memory_id:'oauth_memory_001',topic:'career-transition',type:'exploration',summary:'Considering a career change',agent:'ChatGPT',session_ref:'synthetic-chat',source_refs:['fixture:user-statement'],evidence:'user_statement',stance:'considering',occurred_at:'2026-01-01T00:00:00Z',valid_from:'2026-01-01T00:00:00Z',authorization_ref:'fixture:owner-authorized'};
  for(const denied of [token,writer,activityWriter]){
    const rejected=await rpc(denied,'tools/call',{name:'capture_memory',arguments:memory});
    assert.equal(rejected.result.isError,true);
    assert.ok(rejected.result._meta['mcp/www_authenticate'][0].includes('context:write:memory'));
  }
  assert.equal(activity.sql.prepare('SELECT COUNT(*) AS n FROM personal_memory').get().n,0);
  const memoryWriter=await authorize('context:read context:write:memory');
  for(let i=0;i<2;i++){
    const captured=await rpc(memoryWriter,'tools/call',{name:'capture_memory',arguments:memory});
    assert.ok(!captured.result.isError,JSON.stringify(captured));
    assert.equal(JSON.parse(captured.result.content[0].text).vault_synced,true);
  }
  assert.equal(activity.sql.prepare('SELECT COUNT(*) AS n FROM personal_memory').get().n,1);
  const recalled=await rpc(token,'tools/call',{name:'recall_memory',arguments:{query:'career transition'}});
  assert.equal(JSON.parse(recalled.result.content[0].text).matches[0].id,memory.memory_id);
  const routed=await rpc(token,'tools/call',{name:'recall_memory',arguments:{query:'demo-project 下一步怎么做？'}});
  assert.ok(!routed.result.isError,JSON.stringify(routed));
  const routedEvidence=JSON.parse(routed.result.content[0].text);
  assert.equal(routedEvidence.routing.strategy,'auto');
  assert.ok(routedEvidence.routing.steps.some(s=>s.route==='live-activity'));
  assert.equal(routedEvidence.project_context.tasks[0].event_id,event.event_id);
  const why=JSON.parse((await rpc(token,'tools/call',{name:'recall_memory',arguments:{query:'为什么考虑 career change？'}})).result.content[0].text);
  assert.equal(why.mode,'timeline');assert.equal(why.detail,'context');
  const invalidMemory=await rpc(memoryWriter,'tools/call',{name:'capture_memory',arguments:{...memory,memory_id:'oauth_memory_bad',evidence:'inference',stance:'confirmed'}});
  assert.equal(invalidMemory.result.isError,true);
  const missReport={miss_id:'oauth_miss_0001',query:'我想转行的事后来怎么说的？',expected:['Agent共享/个人记忆/事件/'+memory.memory_id+'.md'],agent:'ChatGPT'};
  const missDenied=await rpc(token,'tools/call',{name:'report_recall_miss',arguments:missReport});
  assert.equal(missDenied.result.isError,true);
  assert.ok(missDenied.result._meta['mcp/www_authenticate'][0].includes('context:write:memory'));
  for(const allowed of [memoryWriter,activityWriter]){
    const reported=await rpc(allowed,'tools/call',{name:'report_recall_miss',arguments:missReport});
    assert.ok(!reported.result.isError,JSON.stringify(reported));
    assert.equal(JSON.parse(reported.result.content[0].text).total_reports,1);
  }
  const missUnknown=await rpc(memoryWriter,'tools/call',{name:'report_recall_miss',arguments:{...missReport,miss_id:'oauth_miss_0002',expected:['Agent共享/个人记忆/事件/never_saved_memory.md']}});
  assert.equal(missUnknown.result.isError,true);
  assert.ok(missUnknown.result.content[0].text.startsWith('Recall miss expected record 1 not found'));
  assert.equal(activity.sql.prepare('SELECT COUNT(*) AS n FROM missed_recalls').get().n,1);
  const listedTools=(await rpc(memoryWriter,'tools/list',{})).result.tools;
  assert.ok(listedTools.some(tool=>tool.name==='report_recall_miss'));
  assert.ok('cues' in listedTools.find(tool=>tool.name==='capture_memory').inputSchema.properties);
  assert.equal((await rpc(memoryWriter,'tools/call',{name:'append_activity',arguments:event})).result.isError,true);
  const context=await rpc(token,'tools/call',{name:'get_activity_context',arguments:{project:event.project}});
  assert.equal(JSON.parse(context.result.content[0].text).activities[0].event_id,event.event_id);
  assert.equal((await rpc(activityWriter,'tools/call',{name:'append_diet_record',arguments:args})).result.isError,true);
  const changed=await rpc(activityWriter,'tools/call',{name:'append_activity',arguments:{...event,summary:'Changed content'}});
  assert.equal(changed.result.isError,true);
  const invalid=await rpc(activityWriter,'tools/call',{name:'append_activity',arguments:{...event,event_id:'oauth_invalid_001',evidence:'assistant_proposal',status:'completed'}});
  assert.equal(invalid.result.isError,true);
  assert.equal(activity.sql.prepare('SELECT COUNT(*) AS n FROM shared_activity').get().n,1);
  assert.ok(!listedTools.some(t=>t.name.endsWith('_working_context')));
  env.WORKING_CONTEXT='enabled';
  const tools=(await rpc(token,'tools/list',{})).result.tools;
  assert.equal(tools.filter(t=>t.name.endsWith('_working_context')).length,2);
  const task={project:event.project,task_id:event.task_id};
  const focus={...task,event_id:event.event_id,op:'focus',revision:0,deny:['deploy']};
  const put=(grant,input)=>rpc(grant,'tools/call',{name:'update_working_context',arguments:input});
  for(const old of [token,writer,activityWriter,memoryWriter])assert.equal((await put(old,focus)).result.isError,true);
  const working=await authorize('context:read context:write:working');
  const call=async p=>{const {result}=await p;assert.ok(!result.isError,result.content[0].text);return JSON.parse(result.content[0].text)};
  const get=(extra={})=>call(rpc(token,'tools/call',{name:'get_working_context',arguments:{...task,...extra}}));
  assert.equal((await get()).reason,'unbound');
  assert.equal((await call(put(working,focus))).revision,1);
  assert.equal((await call(put(working,focus))).route,'ask');
  assert.deepEqual((await get()).deny,['deploy']);
  assert.equal((await get({revision:0})).reason,'version_changed');
  assert.equal((await get()).summary,event.summary);
  assert.equal((await rpc(working,'tools/call',{name:'append_activity',arguments:event})).result.isError,true);
  env.WORKING_CONTEXT='disabled';
  assert.ok(!(await rpc(working,'tools/list',{})).result.tools.some(t=>t.name.endsWith('_working_context')));
  env.XHS_DOCUMENT_DIR='写作/账号探索';
  const docsScope='context:write:xhs-documents';
  const docWriter=await authorize('context:read '+docsScope);
  const catalog=(await rpc(docWriter,'tools/list',{})).result.tools;
  const ideaFields=catalog.find(tool=>tool.name==='capture_inspiration').inputSchema.properties;
  for(const field of ['title','thought','source']) assert.doesNotMatch(ideaFields[field].pattern??'', /\\p\{/);
  for(const name of ['list_writable_documents','append_document','update_document'])
    assert.ok(catalog.some(tool=>tool.name===name),name);
  const allowed=async client=>JSON.parse((await rpc(client,'tools/call',{name:'list_writable_documents',arguments:{}})).result.content[0].text);
  assert.equal((await allowed(token)).can_write,false);
  assert.equal((await allowed(docWriter)).documents.length,3);
  let contents, version=0;
  globalThis.fetch=async(url,init)=>{
    assert.equal(decodeURIComponent(new URL(url).pathname),'/dav/fixture/写作/账号探索/【自媒体】AI选题池.md');
    if(init.method==='PUT'){
      if (init.headers[contents?'If-Match':'If-None-Match']!==(contents?String(version):'*'))
        return new Response(null,{status:412});
      contents=init.body;version++;
      return new Response(null,{status:201});
    }
    return contents ? new Response(contents,{headers:{etag:String(version)}}) : new Response(null,{status:404});
  };
  const create={name:'append_document',arguments:{id:'xhs_topics',operation_id:'create-001',expected_etag:'*',content:'# 选题\n状态：候选\n'}};
  for(const weak of [token,activityWriter,writer]){
    assert.equal((await rpc(weak,'tools/call',create)).result.isError,true);
  }
  const write=async doc=>(await rpc(docWriter,'tools/call',doc)).result;
  assert.equal(JSON.parse((await write(create)).content[0].text).vault_synced,true);
  assert.equal(JSON.parse((await write(create)).content[0].text).status,'already_verified');
  const change={name:'update_document',arguments:{id:'xhs_topics',operation_id:'update-001',expected_etag:'1',old_text:'状态：候选',new_text:'状态：暂缓'}};
  assert.equal(JSON.parse((await write(change)).content[0].text).status,'verified');
  assert.equal(contents,'# 选题\n状态：暂缓\n');
  assert.equal((await write({...create,arguments:{...create.arguments,operation_id:'create-002'}})).isError,true);
  assert.equal(version,2);
  const idea = {name:'capture_inspiration',arguments:{record_id:'sample_idea_01',title:'主题',thought:'初始想法',source:'测试',attribution:'user'}};
  const scope = 'context:append:inspiration';
  const discovery2 = await (await request('/.well-known/oauth-authorization-server')).json();
  assert.ok(discovery2.scopes_supported.includes(scope));
  for (const client of [token, writer, activityWriter]) {
    const denied = await rpc(client,'tools/call',idea);
    assert.equal(denied.result.isError,true);
    assert.ok(denied.result._meta['mcp/www_authenticate'][0].includes(scope));
  }
  env.INSPIRATION_DIR='写作/素材';
  const ideaWriter = await authorize('context:read '+scope);
  let pool, writes=0;
  globalThis.fetch=async (url,init)=>{
    assert.equal(decodeURIComponent(new URL(url).pathname),'/dav/fixture/写作/素材/【灵感池ai版】.md');
    if(init.method==='PUT'){
      assert.equal(init.headers[pool?'If-Match':'If-None-Match'],pool?String(writes):'*');
      pool=init.body;writes++;
      return new Response(null,{status:201});
    }
    return pool ? new Response(pool,{headers:{etag:String(writes)}}) : new Response(null,{status:404});
  };
  const send = async changes => (await rpc(ideaWriter,'tools/call',{...idea,arguments:{...idea.arguments,...changes}})).result;
  assert.equal(JSON.parse((await send({})).content[0].text).status,'created');
  assert.equal(JSON.parse((await send({})).content[0].text).status,'already_recorded');
  assert.equal(JSON.parse((await send({record_id:'sample_idea_02',title:'改名'})).content[0].text).status,'duplicate_content');
  assert.equal((await send({thought:'改变内容'})).isError,true);
  assert.equal((await send({record_id:'sample_idea_03',thought:'补充',path:'灵感池.md'})).isError,true);
  assert.equal(JSON.parse((await send({record_id:'sample_idea_03',thought:'补充'})).content[0].text).status,'enriched');
  assert.equal(writes,2);
  assert.equal(pool.match(/^## /gm).length,1);
  assert.ok(pool.includes('初始想法') && pool.includes('补充'));
  // Use the SDK transport with actual Worker OAuth grants and isolated storage.
  globalThis.fetch=activity.fetcher;
  const chatScope='context:write:chat-archive', epScope='context:write:episodes';
  const source={platform:'chatgpt',client:'sdk',agent:'fixture',conversation_id:'sdk-conversation',source_window:'test',capture_boundary:'selected_messages'};
  const message={message_id:'sdk_message',role:'user',occurred_at:'2026-01-01T00:00:00Z',content:'Synthetic pottery class'};
  const archive={capture_id:'sdk_archive',source,messages:[message]};
  const snapshot={capture_id:'cap_sdk_episode',revision:1,
    evidence:[{evidence_id:'ev_sdk_test',source:{platform:source.platform,conversation_id:source.conversation_id,message_id:message.message_id},occurred_at:message.occurred_at,evidence_type:'user_statement',content:message.content,confidence:'explicit'}],
    episode:{episode_id:'ep_sdk_test',title:message.content,period:{start:'2026-01-01',end:'2026-01-01'},status:'ongoing',tags:['pottery'],evidence_refs:['ev_sdk_test']}};
  const combined={archive,episodes:[snapshot]};
  const clientCheck=async(grant,check)=>{
    const client=new Client({name:'ocb-release-test',version:'1.0.0'});
    const transport=new StreamableHTTPClientTransport(new URL(origin+'/mcp'),{
      requestInit:{headers:{authorization:'Bearer '+grant}},
      fetch:async(url,init)=>{
        assert.equal(String(url),origin+'/mcp');
        return request('/mcp',init);
      },
    });
    try {
      await client.connect(transport);
      const tools=(await client.listTools()).tools;
      assert.ok(tools.some(t=>t.name==='recall_episodes'));
      await check((name,args)=>client.callTool({name,arguments:args}));
    } finally {await client.close();}
  };
  await clientCheck(token,async call=>{
    for(const [name,args] of [['capture_chat_archive',archive],['capture_episode',snapshot],['capture_experience',combined]])
      assert.equal((await call(name,args)).isError,true);
  });
  await clientCheck(await authorize('context:read '+chatScope),async call=>{
    assert.equal((await call('capture_experience',combined)).isError,true);
    assert.equal(activity.sql.prepare('SELECT count(*) n FROM chat_archive_captures').get().n,0);
    assert.equal(JSON.parse((await call('capture_chat_archive',archive)).content[0].text).vault_synced,true);
    assert.equal((await call('capture_episode',snapshot)).isError,true);
  });
  await clientCheck(await authorize('context:read '+epScope),async call=>{
    assert.equal((await call('capture_chat_archive',archive)).isError,true);
    assert.equal(JSON.parse((await call('capture_episode',snapshot)).content[0].text).vault_synced,true);
  });
  await clientCheck(await authorize('context:read '+chatScope+' '+epScope),async call=>{
    const result=JSON.parse((await call('capture_experience',combined)).content[0].text);
    assert.ok(result.archive.deduplicated && result.episodes[0].deduplicated);
    const records=JSON.parse((await call('recall_episodes',{query:'Synthetic pottery',topic:'pottery'})).content[0].text);
    assert.equal(records.matches[0].episode_id,'ep_sdk_test');
  });
  activity.sql.close();
 } finally {globalThis.fetch=originalFetch;}
});

test('IP rate limits throttle /oauth/register and /authorize without writing KV', async () => {
 const origin='https://bridge.example', data=new Map();
 let kvPuts=0;
 const kv={
  async get(k,t) { const r=data.get(k); return r ? (t==='json'||t?.type==='json' ? JSON.parse(r.value) : r.value) : null; },
  async put(k,v,o) { kvPuts++; data.set(k,{value:v,metadata:o?.metadata}); },
  async delete(k) { data.delete(k); },
  async list(o) { return {keys:[...data].filter(([k])=>k.startsWith(o?.prefix||'')).map(([name,r])=>({name,metadata:r.metadata})),list_complete:true,cursor:''}; }
 };
 const makeLimiter=(max)=>{
  const counts=new Map();
  return {
   async limit({key}) {
    const next=(counts.get(key)||0)+1;
    counts.set(key,next);
    return {success:next<=max};
   }
  };
 };
 const env={
  PUBLIC_ORIGIN:origin, OAUTH_KV:kv, WEBDAV_ROOT:'example', ALLOWED_NOTES:'测试.md',
  WEBDAV_USERNAME:'fixture', WEBDAV_PASSWORD:'fixture', OWNER_KEY_SHA256:'0'.repeat(64),
  OAUTH_REGISTER_LIMITER:makeLimiter(2),
  OAUTH_AUTHORIZE_LIMITER:makeLimiter(2),
 };
 const ctx=()=>({waitUntil(){},passThroughOnException(){},props:{}});
 const req=(p,init={})=>worker.fetch(new Request(origin+p,init),env,ctx());
 const regBody=JSON.stringify({client_name:'rate-test',redirect_uris:['https://client.example/cb'],token_endpoint_auth_method:'none',grant_types:['authorization_code'],response_types:['code']});

 // OPTIONS preflight is not rate-limited.
 assert.notEqual((await req('/oauth/register',{method:'OPTIONS',headers:{'cf-connecting-ip':'198.51.100.1'}})).status,429);
 // First two registrations from same IP succeed; third is blocked before writing KV.
 assert.equal((await req('/oauth/register',{method:'POST',headers:{'content-type':'application/json','cf-connecting-ip':'198.51.100.1'},body:regBody})).status,201);
 assert.equal((await req('/oauth/register',{method:'POST',headers:{'content-type':'application/json','cf-connecting-ip':'198.51.100.1'},body:regBody})).status,201);
 const putsBeforeBlock=kvPuts;
 const blockedReg=await req('/oauth/register',{method:'POST',headers:{'content-type':'application/json','cf-connecting-ip':'198.51.100.1'},body:regBody});
 assert.equal(blockedReg.status,429);
 assert.equal(blockedReg.headers.get('retry-after'),'60');
 assert.equal(blockedReg.headers.get('cache-control'),'no-store');
 assert.equal((await blockedReg.json()).error,'too_many_requests');
 assert.equal(kvPuts,putsBeforeBlock,'blocked registration must not write KV');
 // Different IP has its own bucket.
 assert.equal((await req('/oauth/register',{method:'POST',headers:{'content-type':'application/json','cf-connecting-ip':'198.51.100.2'},body:regBody})).status,201);

 // /authorize rate limit blocks after cap while leaving /health and /mcp unaffected.
 assert.notEqual((await req('/authorize',{method:'GET',headers:{'cf-connecting-ip':'198.51.100.9'}})).status,429);
 assert.notEqual((await req('/authorize',{method:'POST',headers:{'cf-connecting-ip':'198.51.100.9'}})).status,429);
 const blockedAuth=await req('/authorize',{method:'POST',headers:{'cf-connecting-ip':'198.51.100.9'}});
 assert.equal(blockedAuth.status,429);
 assert.equal(blockedAuth.headers.get('retry-after'),'60');
 assert.equal((await req('/health',{headers:{'cf-connecting-ip':'198.51.100.9'}})).status,200);
 assert.equal((await req('/mcp',{method:'POST',headers:{'cf-connecting-ip':'198.51.100.9'}})).status,401);
});
