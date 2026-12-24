import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {auth} from '@modelcontextprotocol/sdk/client/auth.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

test('loopback MCP client discovers OAuth, authorizes, refreshes and replays a window over HTTP',async()=>{
  const input=process.env.OCB_TEST_BUNDLE||'./src/index.ts';
  const bundle=async input=>(await build({stdin:{contents:`import worker from ${JSON.stringify(input)};
    export default {fetch(req,env,ctx) {
      return worker.fetch(req,{...env,PUBLIC_ORIGIN:new URL(req.url).origin},ctx);
    }}`,resolveDir:process.cwd()},bundle:true,format:'esm',platform:'browser',external:['node:*','cloudflare:*'],write:false})).outputFiles[0].text;
  const current=await bundle(input);
  const key=randomBytes(32).toString('hex'), files=new Map();
  const options=(script,port=0)=>convertV4MiniflareOptions({
    host:'127.0.0.1',port,modules:true,script,
    compatibilityDate:'2026-11-01',compatibilityFlags:['nodejs_compat','global_fetch_strictly_public'],
    d1Databases:{SEARCH_DB:'sdk-test'},kvNamespaces:['OAUTH_KV'],
    bindings:{ACCESS_MODE:'vault',WEBDAV_ROOT:'fixture',WEBDAV_USERNAME:'test',WEBDAV_PASSWORD:'test',ALLOWED_NOTES:'',
      OWNER_KEY_SHA256:createHash('sha256').update(key).digest('hex')},
    outboundService:async req=>{
      const url=new URL(req.url);
      assert.equal(url.origin,'https://dav.jianguoyun.com');
      assert.ok(url.pathname.startsWith('/dav/fixture/'));
      if(req.method==='MKCOL')return new Response(null,{status:201});
      if(req.method==='PUT'){
        assert.equal(req.headers.get('if-none-match'),'*');
        if(files.has(url.pathname))return new Response(null,{status:412});
        files.set(url.pathname,await req.text());
        return new Response(null,{status:201});
      }
      return files.has(url.pathname)?new Response(files.get(url.pathname)):new Response(null,{status:404});
    }
  });
  const mf=new Miniflare(options(current));
  try {
    const {origin}=await mf.ready;
    const serverUrl=new URL('/mcp',origin);
    const db=await mf.getD1Database('SEARCH_DB');
    await db.exec(readFileSync('schema.sql','utf8').split('\n').filter(l=>!l.trimStart().startsWith('--')).join(' '));
    assert.equal((await fetch(serverUrl,{method:'POST'})).status,401);
    const scope='context:read context:write:chat-archive context:write:episodes';
    const redirectUrl=origin+'/callback';
    const state=randomBytes(16).toString('hex');
    let clientInfo,tokens,consent,verifier;
    const provider={
      redirectUrl, state:()=>state,
      clientMetadata:{client_name:'Local release test',redirect_uris:[redirectUrl],token_endpoint_auth_method:'none',
        grant_types:['authorization_code','refresh_token'],response_types:['code'],scope},
      clientInformation:()=>clientInfo,saveClientInformation:v=>{clientInfo=v;},
      tokens:()=>tokens,saveTokens:v=>{tokens=v;},
      redirectToAuthorization:url=>{consent=url;},saveCodeVerifier:v=>{verifier=v;},codeVerifier:()=>verifier,
    };
    assert.equal(await auth(provider,{serverUrl,scope}),'REDIRECT');
    assert.equal(consent.origin,origin);
    assert.equal(consent.searchParams.get('code_challenge_method'),'S256');
    const page=await fetch(consent);
    const html=await page.text();
    assert.equal(page.status,200);
    assert.ok(html.includes('Chat')&&html.includes('Episode'));
    const handle=html.match(/name="handle" value="([^"]+)"/)[1];
    const cookie=page.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
    const approved=await fetch(origin+'/authorize',{method:'POST',headers:{origin,cookie},
      body:new URLSearchParams({handle,owner_key:key,decision:'approve'})});
    assert.equal(approved.status,200);
    const callback=new URL((await approved.text()).match(/href="([^"]+)"/)[1].replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(Number(n))));
    assert.equal(callback.searchParams.get('state'),state);
    assert.equal(await auth(provider,{serverUrl,scope,authorizationCode:callback.searchParams.get('code')}),'AUTHORIZED');
    assert.ok(tokens.refresh_token);
    const archive={capture_id:'cap_client_first',source:{platform:'sdk',client:'loopback',agent:'fixture',
      conversation_id:'sdk_http_test',source_window:'synthetic',capture_boundary:'selected_messages'},
      messages:[{message_id:'message_001',role:'user',occurred_at:'2026-01-01T01:00:00Z',content:'Weekend workshop'}]};
    const snapshot={capture_id:'cap_client_snapshot',revision:1,
      evidence:[{evidence_id:'ev_http_001',source:{platform:'sdk',conversation_id:'sdk_http_test',message_id:'message_001'},
        occurred_at:archive.messages[0].occurred_at,evidence_type:'user_statement',content:archive.messages[0].content,confidence:'explicit'}],
      episode:{episode_id:'ep_http_001',title:'Weekend workshop',period:{start:'2026-01-01',end:'2026-01-01'},status:'ongoing',
        evidence_refs:['ev_http_001'],tags:['weekend']}};
    for(const repeat of [false,true]){
      if(repeat && process.env.OCB_ROLLBACK_BUNDLE){
        const port=Number(serverUrl.port);
        await mf.setOptions(options(await bundle(process.env.OCB_ROLLBACK_BUNDLE),port));
        assert.equal((await mf.ready).origin,origin);
        assert.equal((await (await fetch(origin+'/health')).json()).version,'0.9.0');
        const legacy=new Client({name:'OCB rollback check',version:'1.0.0'});
        try {
          await legacy.connect(new StreamableHTTPClientTransport(serverUrl,{authProvider:provider}));
          const names=(await legacy.listTools()).tools.map(t=>t.name);
          assert.ok(names.includes('recall_memory') && !names.includes('capture_experience'));
          assert.ok(!(await legacy.callTool({name:'context_index_status',arguments:{}})).isError);
          const store=await mf.getD1Database('SEARCH_DB');
          assert.equal(await store.prepare('SELECT count(*) AS n FROM episode_records').first('n'),1);
          assert.equal(await store.prepare('SELECT count(*) AS n FROM chat_archive_messages').first('n'),1);
        } finally {await legacy.close();}
        await mf.setOptions(options(current,port));
        assert.equal((await mf.ready).origin,origin);
        assert.equal((await (await fetch(origin+'/health')).json()).version,'0.10.0');
      }
      if(repeat){
        const initial=tokens.access_token;
        assert.equal(await auth(provider,{serverUrl,scope}),'AUTHORIZED');
        assert.ok(tokens.access_token && tokens.access_token!==initial);
      }
      const client=new Client({name:'OCB loopback acceptance',version:'1.0.0'});
      try {
        await client.connect(new StreamableHTTPClientTransport(serverUrl,{authProvider:provider}));
        const call=async(name,args)=>{
          const r=await client.callTool({name,arguments:args});
          assert.ok(!r.isError,name);
          return JSON.parse(r.content[0].text);
        };
        if(repeat)archive.capture_id='cap_client_overlap';
        const saved=await call('capture_experience',{archive,episodes:[snapshot]});
        assert.ok(saved.archive.vault_synced && saved.episodes[0].vault_synced);
        assert.equal(saved.episodes[0].deduplicated,repeat);
        assert.equal(files.size,3);
        const result=await call('recall_episodes',{topic:'weekend',query:'workshop'});
        assert.equal(result.matches[0].evidence[0].source.message_id,'message_001');
      } finally {await client.close();}
    }
  } finally {await mf.dispose();}
});
