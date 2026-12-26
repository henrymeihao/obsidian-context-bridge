import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { assertStrongEtag, authorization, noteUrl, safeParts, wwwAuthenticateScope, type ReadEnv } from './read.js';
import { hasDisallowedMultilineControl } from './sanitize.js';
import type { SearchEnv } from './search.js';
import { bytes } from './append.js';

export const DOCUMENT_SCOPE = 'context:write:xhs-documents';
const names = {
  xhs_strategy: '【自媒体】小红书运营.md',
  xhs_topics: '【自媒体】AI选题池.md',
  xhs_posts: '【自媒体】小红书发布记录.md',
} as const;
const id = z.enum(['xhs_strategy','xhs_topics','xhs_posts']);
export function documents(env: ReadEnv) {
  const dir = env.XHS_DOCUMENT_DIR;
  if (env.ACCESS_MODE !== 'vault' || !dir) return [];
  try {
    if (safeParts(dir).includes('Agent共享') || /[?#]/.test(dir)) return [];
    return Object.entries(names).map(([id, name]) => ({id, path:`${dir}/${name}`}));
  } catch { return []; }
}

const base = {
  id, operation_id: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/),
  expected_etag: z.string().min(1).max(256),
};
const validText = z.string().max(65536).refine(t=>!hasDisallowedMultilineControl(t) && t.trim().length>0);
const append = z.object({...base, content:validText}).strict();
const patch = z.object({...base, old_text:validText, new_text:validText}).strict();
const encoder = new TextEncoder();
async function digest(text:string) {
  const hash = await crypto.subtle.digest('SHA-256',encoder.encode(text));
  return Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');
}

type Entry = { payload:string; result_hash:string; verified:number };
export async function writeDocument(env:SearchEnv, scopes:string[], kind:'append'|'patch', input:unknown, fetcher=fetch) {
  const db = env.SEARCH_DB;
  if (!db || !scopes.includes(DOCUMENT_SCOPE) || !scopes.includes('context:read')) throw Error('Missing authorization or storage');
  const data = (kind==='append'?append:patch).parse(input);
  const doc = documents(env).find(d=>d.id===data.id);
  if (!doc) throw Error('Document unavailable');
  const url = noteUrl(env,doc.path);
  const bodyHash = await digest(JSON.stringify([url,kind,data]));
  const keys = [env.WEBDAV_ROOT,data.operation_id];
  const lookup = () => db.prepare('SELECT payload,result_hash,verified FROM document_operations WHERE vault=? AND op=?')
    .bind(...keys).first<Entry>();
  const request = (init:RequestInit={})=>fetcher(url,{
    ...init,redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(15000),
    headers:{Authorization:authorization(env),...init.headers},
  });
  async function read() {
    const res = await request();
    if (res.status===404) {
      await res.body?.cancel();
      return {etag:'*',text:''};
    }
    const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await bytes(res));
    const etag = assertStrongEtag(res.headers.get('etag'), 'Invalid document version');
    return {etag,text};
  }
  const success = (status:string)=>({...doc,status,operation_id:data.operation_id,vault_synced:true});
  const verify = async () => {
    await db.prepare('UPDATE document_operations SET verified=1 WHERE vault=? AND op=? AND payload=?')
      .bind(...keys,bodyHash).run();
    return success('verified');
  };
  const prior = await lookup();
  if (prior && prior.payload!==bodyHash) throw Error('Operation ID conflict');
  if (prior?.verified) return success('already_verified');
  const {etag,text} = await read();
  if (prior && etag!=='*' && await digest(text)===prior.result_hash) return verify();
  if (etag!==data.expected_etag || (kind==='patch' && etag==='*')) throw Error('Version conflict');
  let next:string;
  if ('content' in data) {
    const nl = text.includes('\r\n')?'\r\n':'\n';
    next = text + (text && !text.endsWith('\n')?nl:'') + data.content;
  } else {
    const i = text.indexOf(data.old_text);
    if (i<0 || i!==text.lastIndexOf(data.old_text) || !text.replace(data.old_text,'').trim())
      throw Error('Expected a unique partial match');
    next = text.slice(0,i)+data.new_text+text.slice(i+data.old_text.length);
  }
  if (next===text || encoder.encode(next).length>1024*1024) throw Error('No change or size exceeded');
  const hash = await digest(next);
  // Reserve before PUT. A lost response can be reconciled only against this exact result.
  await db.prepare(`INSERT OR IGNORE INTO document_operations
    (vault,op,path,kind,payload,prior_etag,backup,result_hash) VALUES(?,?,?,?,?,?,?,?)`)
    .bind(...keys,doc.path,kind,bodyHash,etag,etag==='*'?null:text,hash).run();
  const reservation = await lookup();
  if (reservation?.payload!==bodyHash || reservation.result_hash!==hash) throw Error('Operation ID conflict');
  if (reservation.verified) return success('already_verified');
  const put = await request({method:'PUT',body:next,headers:{
    'Content-Type':'text/markdown; charset=utf-8',
    ...(etag==='*'?{'If-None-Match':'*'}:{'If-Match':etag}),
  }});
  await put.body?.cancel();
  if (put.status===412) throw Error('Version conflict');
  if (!put.ok || (await read()).text!==next) throw Error('Unverified write');
  return verify();
}

export function registerDocuments(server:McpServer,env:SearchEnv,scopes:string[]) {
  const allowed = documents(env);
  if (!allowed.length) return;
  const enabled = scopes.includes(DOCUMENT_SCOPE) && scopes.includes('context:read');
  const result = (obj:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(obj)}]});
  server.registerTool('list_writable_documents',{
    title:'List Writable Documents',
    description:'List configured XHS documents. Read live with read_context before use. Check can_write before changes.',
    inputSchema:z.strictObject({}),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async()=>result({documents:allowed,can_write:enabled,scope:DOCUMENT_SCOPE}));
  const call = async (kind:'patch'|'append',input:unknown) => {
    if (!enabled) return {...result({error:'Reconnect for '+DOCUMENT_SCOPE}),isError:true,
      _meta:{'mcp/www_authenticate':[wwwAuthenticateScope(env,['context:read',DOCUMENT_SCOPE])]}};
    try { return result(await writeDocument(env,scopes,kind,input)); }
    catch (e) {
      const reason = e instanceof Error && ['Version conflict','Operation ID conflict','Expected a unique partial match','No change or size exceeded'].includes(e.message)
        ? e.message : 'Unverified write';
      return {...result({error:reason,vault_synced:false}),isError:true};
    }
  };
  const meta = {securitySchemes:[{type:'oauth2',scopes:['context:read',DOCUMENT_SCOPE]}]};
  const rules = ' Use only with owner authorization. Read live first. Send exact expected_etag and unique operation_id. Retry identical payload only. On conflict reread and preserve human changes. No arbitrary paths.';
  server.registerTool('append_document',{
    title:'Append Document',
    description:'Append Markdown to an allowed document. expected_etag "*" exclusively creates a missing file.'+rules,
    inputSchema:append,_meta:meta,annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },input=>call('append',input));
  server.registerTool('update_document',{
    title:'Update Document',
    description:'Replace one uniquely matching partial old_text with new_text, preserving the rest.'+rules,
    inputSchema:patch,_meta:meta,annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},
  },input=>call('patch',input));
}
