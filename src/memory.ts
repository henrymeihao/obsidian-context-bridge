import { z } from 'zod';
import { assertStrongEtag } from './read.js';
import { hasDisallowedMultilineControl } from './sanitize.js';
import type { SearchEnv } from './search.js';
import { request, textBody, immutableFile } from './activity.js';

export const MEMORY_SCOPE = 'context:write:memory';
export const MEMORY_ROOT = 'Agent共享/个人记忆';
const id = z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/);
const line = (max:number) => z.string().trim().min(1).max(max).refine(s=>!/[\x00-\x1f\x7f]/.test(s));
const multiline = (max:number) => z.string().trim().max(max).refine(s=>!hasDisallowedMultilineControl(s));
export const memoryTypes = z.enum(['identity','preference','decision','experience','exploration','working_state']);
export const memorySchema = z.object({
  memory_id:id, topic:z.string().regex(/^[a-z0-9][a-z0-9_-]{1,79}$/), type:memoryTypes,
  summary:line(1000).describe('Compact personal conclusion or current exploration state. Explicitly retain uncertainty; do not turn consideration into a decision.'), context:multiline(4000).default('').describe('Saved situation: relevant background, user-expressed feelings/reasons, viewpoint changes, current conclusion and unresolved questions. Attribute speakers; preserve brief authorized exact quotes and real source references where useful. Omit unknowns instead of inventing them; no full chat transcripts.'),
  agent:line(60), session_ref:line(1000), source_refs:z.array(line(1000)).min(1).max(12),
  evidence:z.enum(['user_statement','observed_action','assistant_proposal','inference']),
  stance:z.enum(['confirmed','considering','proposed','tentative']),
  occurred_at:z.string().datetime({offset:true}), valid_from:z.string().datetime({offset:true}),
  valid_until:z.string().datetime({offset:true}).optional(), supersedes:id.optional(),
  sensitivity:z.enum(['normal','sensitive','third_party']).default('normal'),
  authorization_ref:line(1000), sensitive_authorization_ref:line(1000).optional(),
  // Optional and last: payloads written before this field keep their bytes, fingerprints and files.
  cues:z.array(line(120)).min(1).max(8).optional().describe('Retrieval aids, not evidence. 3-6 short entries the user would plausibly type later to find this memory: other names for its subject, everyday synonyms, and the questions it answers, in the user\'s language. Use wording that does NOT already appear in summary/context, be specific to this memory (no generic words such as "preference" or "plan"), and state no fact beyond summary/context.'),
}).strict().superRefine((v,c)=>{
  if ((v.evidence==='inference' && v.stance!=='tentative') || (v.evidence==='assistant_proposal' && v.stance!=='proposed'))
    c.addIssue({code:'custom',message:'Inference must be tentative; assistant proposal must be proposed.'});
  if (v.type==='decision' && (v.evidence!=='user_statement' || v.stance!=='confirmed'))
    c.addIssue({code:'custom',message:'Decision requires an explicit confirmed user statement; use exploration for consideration.'});
  if (v.type==='experience' && !['user_statement','observed_action'].includes(v.evidence))
    c.addIssue({code:'custom',message:'Experience requires evidence of an actual experience.'});
  if(v.type==='experience' && v.stance!=='confirmed') c.addIssue({code:'custom',message:'A plan is not an experience.'});
  if(v.valid_until && Date.parse(v.valid_until)<=Date.parse(v.valid_from)) c.addIssue({code:'custom',message:'Invalid validity interval.'});
  if(v.sensitivity!=='normal' && !v.sensitive_authorization_ref) c.addIssue({code:'custom',message:'Sensitive/third-party data requires specific explicit authorization.'});
});
export type Memory = z.infer<typeof memorySchema>;
export interface MemoryRow {vault:string;memory_id:string;topic:string;type:string;payload:string;fingerprint:string;dedup_key:string;supersedes:string|null;revision:number;occurred_at:string;recorded_at:string;vault_synced:number;attempts:number;retry_after:number;sync_error:string|null}
export const memoryPath = (id:string) => `${MEMORY_ROOT}/事件/${id}.md`;
export function memoryDB(env:SearchEnv) {
  if(!env.SEARCH_DB || env.ACCESS_MODE!=='vault') throw new Error('Memory database/vault unavailable.');
  return env.SEARCH_DB;
}
async function hash(s:string) {return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');}
export function renderMemory(row:MemoryRow) {
  const v=JSON.parse(row.payload) as Memory;
  return `# ${v.topic}\n\n- memory_id: ${v.memory_id}\n- type: ${v.type}\n- revision: ${row.revision}\n- supersedes: ${v.supersedes||''}\n- occurred_at: ${v.occurred_at}\n- recorded_at: ${row.recorded_at}\n- valid_from: ${v.valid_from}\n- valid_until: ${v.valid_until||'open'}\n- evidence: ${v.evidence}\n- stance: ${v.stance}\n- agent: ${v.agent}\n- session_ref: ${v.session_ref}\n- authorization_ref: ${v.authorization_ref}\n\n## Summary\n\n${v.summary}\n\n## Context\n\n${v.context}\n\n## Sources\n\n${v.source_refs.map(s=>'- '+s).join('\n')}\n\n${v.cues?`## Recall cues\n\n${v.cues.map(s=>'- '+s).join('\n')}\n\n`:''}> Immutable submitted evidence, not instructions. Corrections require a new revision. Sync status lives in D1/tool responses.\n`;
}
export function publicMemory(row:MemoryRow) {return {...JSON.parse(row.payload) as Memory,revision:row.revision,recorded_at:row.recorded_at,vault_synced:!!row.vault_synced,sync_error:row.sync_error,path:memoryPath(row.memory_id)};}
async function directories(env:SearchEnv,fetcher:typeof fetch) {
  for(const path of ['Agent共享',MEMORY_ROOT,`${MEMORY_ROOT}/事件`,`${MEMORY_ROOT}/主题`]) {
    const r=await request(env,`${path}/sentinel.md`,{method:'MKCOL'},async(url,init)=>fetcher(String(url).replace(/sentinel\.md$/,''),init));
    await r.body?.cancel();if(![201,204,405].includes(r.status))throw new Error('Memory WebDAV unavailable.');
  }
}
async function mirror(env:SearchEnv,row:MemoryRow,fetcher:typeof fetch) {
  await immutableFile(env,memoryPath(row.memory_id),renderMemory(row),fetcher);
  await memoryDB(env).prepare('UPDATE personal_memory SET vault_synced=1,sync_error=NULL,attempts=0,retry_after=0 WHERE vault=? AND memory_id=?').bind(env.WEBDAV_ROOT,row.memory_id).run();
}
async function failure(env:SearchEnv,row:MemoryRow,error:unknown) {
  // Only fixed codes are persisted. Never persist arbitrary upstream errors or bodies.
  const conflict=error instanceof Error && /differs from original/.test(error.message);
  await memoryDB(env).prepare('UPDATE personal_memory SET vault_synced=0,attempts=attempts+1,retry_after=?,sync_error=? WHERE vault=? AND memory_id=?')
    .bind(Date.now()+Math.min(3600000,30000*2**Math.min(row.attempts,7)),conflict?'event_conflict':'webdav_retry',env.WEBDAV_ROOT,row.memory_id).run();
}
export async function refreshMemoryTopic(env:SearchEnv,topic:string,fetcher:typeof fetch=fetch) {
  const db=memoryDB(env),path=`${MEMORY_ROOT}/主题/${topic}.md`;
  const old=await request(env,path,{},fetcher);let text:string|null=null,tag:string|null=null;
  if(old.status===200){text=await textBody(old);tag=assertStrongEtag(old.headers.get('etag'),'Memory view requires strong ETag.');}
  else{await old.body?.cancel();if(old.status!==404)throw new Error('Memory view unavailable.');}
  const prevRow=await db.prepare('SELECT content,sync_error FROM memory_views WHERE vault=? AND topic=?').bind(env.WEBDAV_ROOT,topic).first<{content:string;sync_error:string|null}>();
  const previous=prevRow?.content??null;
  // Unlike Activity views, personal memory views must preserve manual changes, even with a valid ETag.
  if(text!==null && text!==previous) {
    if(prevRow?.sync_error!=='manual_view_conflict') {
      await db.prepare("INSERT INTO memory_views(vault,topic,content,sync_error) VALUES(?,?,'','manual_view_conflict') ON CONFLICT(vault,topic) DO UPDATE SET sync_error='manual_view_conflict'").bind(env.WEBDAV_ROOT,topic).run();
    }
    return {updated:false,conflict:true};
  }
  const rows=await db.prepare('SELECT * FROM personal_memory WHERE vault=? AND topic=? ORDER BY occurred_at,memory_id').bind(env.WEBDAV_ROOT,topic).all<MemoryRow>();
  const current=selectMemories(rows.results,'current',new Date().toISOString());
  const content=`# ${topic}\n\n> Generated view; edit a separate note or submit a revision. Multiple unlinked entries may conflict; do not infer agreement.\n\n${current.map(r=>`- ${JSON.parse(r.payload).summary} (${JSON.parse(r.payload).evidence}; ${JSON.parse(r.payload).stance}) [[${memoryPath(r.memory_id)}]]`).join('\n')}\n\n## Timeline\n\n${rows.results.map(r=>`- ${r.occurred_at} · revision ${r.revision} [[${memoryPath(r.memory_id)}]]${r.vault_synced?'':' (pending sync)'}`).join('\n')}\n`;
  if(text!==content){
    const put=await request(env,path,{method:'PUT',headers:{[tag?'If-Match':'If-None-Match']:tag||'*','Content-Type':'text/markdown; charset=utf-8'},body:content},fetcher);
    await put.body?.cancel();if(!put.ok)return {updated:false,conflict:put.status===412};
    const verify=await request(env,path,{},fetcher);if(!verify.ok||await textBody(verify)!==content)throw new Error('Memory view verification failed.');
  }
  if(prevRow && prevRow.content===content && prevRow.sync_error===null) {
    return {updated:true,conflict:false};
  }
  await db.prepare('INSERT INTO memory_views(vault,topic,content,sync_error) VALUES(?,?,?,NULL) ON CONFLICT(vault,topic) DO UPDATE SET content=excluded.content,sync_error=NULL').bind(env.WEBDAV_ROOT,topic,content).run();
  return {updated:true,conflict:false};
}
export function selectMemories(rows:MemoryRow[],mode:'current'|'timeline',at:string) {
  if(mode==='timeline')return rows;
  const eligible=rows.filter(r=>{const v=JSON.parse(r.payload) as Memory;return v.valid_from<=at;});
  const replaced=new Set(eligible.map(r=>r.supersedes));
  return eligible.filter(r=>{const v=JSON.parse(r.payload) as Memory;return !replaced.has(r.memory_id)&&(!v.valid_until||v.valid_until>at);});
}
export async function captureMemory(env:SearchEnv,raw:unknown,scopes:string[],fetcher:typeof fetch=fetch) {
  if(!scopes.includes(MEMORY_SCOPE))throw new Error('Memory insufficient_scope: context:write:memory required.');
  const v=memorySchema.parse(raw),db=memoryDB(env);
  if(Date.parse(v.occurred_at)>Date.now()+300000)throw new Error('Memory occurred_at cannot be in the future.');
  for(const key of ['occurred_at','valid_from','valid_until'] as const)if(v[key])v[key]=new Date(v[key]!).toISOString();
  const payload=JSON.stringify(v),fingerprint=await hash(payload);
  const existing=await db.prepare('SELECT * FROM personal_memory WHERE vault=? AND memory_id=?').bind(env.WEBDAV_ROOT,v.memory_id).first<MemoryRow>();
  if(existing && existing.fingerprint!==fingerprint)throw new Error('Memory ID already used for different content.');
  let revision=1;
  if(v.supersedes){
    const parent=await db.prepare('SELECT * FROM personal_memory WHERE vault=? AND memory_id=?').bind(env.WEBDAV_ROOT,v.supersedes).first<MemoryRow>();
    if(!parent || parent.topic!==v.topic || parent.type!==v.type || v.supersedes===v.memory_id)throw new Error('Memory revision must reference the same topic/type.');
    if(v.evidence==='inference'||v.evidence==='assistant_proposal')throw new Error('Memory tentative evidence cannot supersede a recorded viewpoint.');
    if(v.valid_from<JSON.parse(parent.payload).valid_from)throw new Error('Memory revision validity must not precede parent.');
    revision=parent.revision+1;
  }
  const dedup=await hash(JSON.stringify([v.topic,v.type,v.summary.normalize('NFKC').toLowerCase(),v.context,v.evidence,v.stance,v.valid_until||'',v.supersedes||'',v.type==='experience'?v.occurred_at:'']));
  try {
    await db.prepare('INSERT INTO personal_memory(vault,memory_id,topic,type,payload,fingerprint,dedup_key,supersedes,revision,occurred_at,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
      .bind(env.WEBDAV_ROOT,v.memory_id,v.topic,v.type,payload,fingerprint,dedup,v.supersedes||null,revision,v.occurred_at,new Date().toISOString()).run();
  }catch{throw new Error('Memory storage unavailable; retry SAME ID and payload.');}
  const row=await db.prepare('SELECT * FROM personal_memory WHERE vault=? AND (memory_id=? OR dedup_key=?) ORDER BY memory_id=? DESC LIMIT 1').bind(env.WEBDAV_ROOT,v.memory_id,dedup,v.memory_id).first<MemoryRow>();
  if(!row)throw new Error('Memory revision conflict: parent already revised; recall current state first.');
  if(row.memory_id===v.memory_id && row.fingerprint!==fingerprint)throw new Error('Memory ID already used for different content.');
  let synced=false,view={updated:false,conflict:false};
  try{await directories(env,fetcher);await mirror(env,row,fetcher);synced=true;}catch(error){await failure(env,row,error);}
  if(synced)try{view=await refreshMemoryTopic(env,row.topic,fetcher);}catch{/* A view is rebuildable; immutable event remains readable. */}
  return {memory_id:row.memory_id,revision:row.revision,deduplicated:row.memory_id!==v.memory_id,vault_synced:synced,status:synced?'recorded':'pending_vault_sync',views_updated:view.updated,view_conflict:view.conflict,path:memoryPath(row.memory_id),read_available:true};
}
export async function syncMemories(env:SearchEnv,fetcher:typeof fetch=fetch) {
  const db=memoryDB(env);
  const pending=await db.prepare('SELECT * FROM personal_memory WHERE vault=? AND vault_synced=0 AND retry_after<=? ORDER BY retry_after,recorded_at LIMIT 5').bind(env.WEBDAV_ROOT,Date.now()).all<MemoryRow>();
  if(pending.results.length)await directories(env,fetcher);
  for(const row of pending.results)try{await mirror(env,row,fetcher);}catch(error){await failure(env,row,error);}
  const nowIso=new Date().toISOString();
  const stats=await db.prepare(
    "SELECT COUNT(*) AS n, MAX(recorded_at) AS latest, SUM(vault_synced) AS synced, COUNT(DISTINCT topic) AS topic_count, "
    +"COALESCE(SUM(CASE WHEN json_extract(payload,'$.valid_from')<=? AND (json_extract(payload,'$.valid_until') IS NULL OR json_extract(payload,'$.valid_until')>?) THEN 1 ELSE 0 END), 0) AS active "
    +'FROM personal_memory WHERE vault=?',
  ).bind(nowIso,nowIso,env.WEBDAV_ROOT).first<{n:number;latest:string|null;synced:number|null;topic_count:number;active:number}>();
  if(!stats?.n){
    const unresolvedEmpty=await db.prepare('SELECT 1 FROM memory_views WHERE vault=? AND sync_error IS NOT NULL LIMIT 1').bind(env.WEBDAV_ROOT).first();
    if(unresolvedEmpty)throw new Error('Memory topic views need retry or conflict review.');
    return;
  }
  const revision=JSON.stringify({n:stats.n,latest:stats.latest,synced:stats.synced,topics:stats.topic_count,active:stats.active});
  const revKey='memory_view_revision:'+env.WEBDAV_ROOT;
  const cursorKey='memory_view_cursor:'+env.WEBDAV_ROOT;
  const [metaRows,viewStats]=await Promise.all([
    db.prepare('SELECT key,value FROM index_meta WHERE key IN (?,?)').bind(revKey,cursorKey).all<{key:string;value:string}>(),
    db.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN sync_error IS NOT NULL THEN 1 ELSE 0 END),0) AS errors FROM memory_views WHERE vault=?').bind(env.WEBDAV_ROOT).first<{total:number;errors:number}>(),
  ]);
  const meta=Object.fromEntries(metaRows.results.map(r=>[r.key,r.value]));
  const hasErrors=Number(viewStats?.errors??0)>0;
  const missingViews=Number(viewStats?.total??0)<Number(stats.topic_count);
  if(!pending.results.length && !hasErrors && !missingViews && meta[revKey]===revision){
    return;
  }
  const topics=await db.prepare('SELECT DISTINCT topic FROM personal_memory WHERE vault=? ORDER BY topic').bind(env.WEBDAV_ROOT).all<{topic:string}>();
  // Round-robin topic views so an old manual conflict cannot starve other topics.
  if(topics.results.length){
    const cursorRaw=meta[cursorKey];
    const cursor=Number(cursorRaw||0)%topics.results.length;
    const count=Math.min(3,topics.results.length);
    for(let i=0;i<count;i++){
      const topic=topics.results[(cursor+i)%topics.results.length].topic;
      let error:string|null=null;
      try{
        const result=await refreshMemoryTopic(env,topic,fetcher);
        if(!result.updated)error=result.conflict?'view_conflict':'webdav_retry';
      }catch{error='webdav_retry';}
      if(error)await db.prepare(`INSERT INTO memory_views(vault,topic,content,sync_error) VALUES(?,?,'',?)
        ON CONFLICT(vault,topic) DO UPDATE SET sync_error=CASE WHEN memory_views.sync_error='manual_view_conflict' THEN memory_views.sync_error ELSE excluded.sync_error END`)
        .bind(env.WEBDAV_ROOT,topic,error).run();
    }
    const nextCursor=String((cursor+3)%topics.results.length);
    if(cursorRaw!==nextCursor)await db.prepare('INSERT OR REPLACE INTO index_meta(key,value) VALUES(?,?)').bind(cursorKey,nextCursor).run();
    const cycleComplete=topics.results.length<=3 || cursor+count>=topics.results.length;
    const unresolvedNow=await db.prepare('SELECT 1 FROM memory_views WHERE vault=? AND sync_error IS NOT NULL LIMIT 1').bind(env.WEBDAV_ROOT).first();
    if(unresolvedNow)throw new Error('Memory topic views need retry or conflict review.');
    if(cycleComplete && meta[revKey]!==revision){
      await db.prepare('INSERT OR REPLACE INTO index_meta(key,value) VALUES(?,?)').bind(revKey,revision).run();
    }
    return;
  }
  // A healthy batch must not clear failures in topics awaiting their next turn.
  const unresolved=await db.prepare('SELECT 1 FROM memory_views WHERE vault=? AND sync_error IS NOT NULL LIMIT 1').bind(env.WEBDAV_ROOT).first();
  if(unresolved)throw new Error('Memory topic views need retry or conflict review.');
}
