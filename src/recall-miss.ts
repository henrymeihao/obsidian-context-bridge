import { z } from 'zod';
import type { SearchEnv } from './search.js';
import { MEMORY_SCOPE, MEMORY_ROOT } from './memory.js';
import { ACTIVITY_SCOPE, ACTIVITY_ROOT } from './activity.js';
import { retrieveContext } from './retrieval.js';

// A recall miss is a question the owner really asked whose record exists but was not returned.
// Reports live in their own table: recall, indexing and the vault never read them, so a saved
// question can never become evidence for itself.
const line = (max:number) => z.string().trim().min(1).max(max).refine(s=>!/[\x00-\x1f]/.test(s),'Use one line');
export const recallMissSchema = z.object({
  miss_id:z.string().regex(/^[A-Za-z0-9_-]{8,100}$/),
  query:line(500).describe('The question exactly as it was first asked, before the record was found. Do not rewrite it with words learned from the record.'),
  expected:z.array(line(1000)).min(1).max(5).describe('Vault-relative path of each record that should have been returned; every listed record is required. A note path, Agent共享/个人记忆/事件/<memory_id>.md or Agent共享/活动记录/<event_id>.md.'),
  answer:z.array(line(200)).min(1).max(5).optional().describe('Optional short phrases copied from the record that a correct answer must contain.'),
  note:line(500).optional().describe('Optional: what was returned instead. No raw chats.'),
  agent:line(60),
}).strict().refine(v=>new Set(v.expected).size===v.expected.length,'Duplicate expected paths');
export type RecallMiss = z.infer<typeof recallMissSchema>;
export interface RecallMissRow {vault:string;miss_id:string;payload:string;fingerprint:string;returned:string|null;reported_at:string}
export const recallMissLimit = 2000;

async function hash(s:string) {return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))),b=>b.toString(16).padStart(2,'0')).join('');}
const recordId = (path:string,root:string) => path.startsWith(root+'/')&&path.endsWith('.md')&&!path.slice(root.length+1).includes('/')?path.slice(root.length+1,-3):null;

export async function reportRecallMiss(env:SearchEnv,raw:unknown,scopes:string[],fetcher:typeof fetch=fetch) {
  if(!scopes.includes(MEMORY_SCOPE)&&!scopes.includes(ACTIVITY_SCOPE))throw new Error('Recall miss insufficient_scope: context:write:memory or context:write:activity required.');
  if(!env.SEARCH_DB||env.ACCESS_MODE!=='vault')throw new Error('Recall miss database/vault unavailable.');
  const v=recallMissSchema.parse(raw),db=env.SEARCH_DB,vault=env.WEBDAV_ROOT;
  const payload=JSON.stringify(v),fingerprint=await hash(payload);
  const response=(row:RecallMissRow,total:number)=>{
    const returned=row.returned?JSON.parse(row.returned) as string[]:null;
    return {miss_id:row.miss_id,status:'recorded',reported_at:row.reported_at,returned_at_report:returned,
      expected_returned_at_report:v.expected.map(path=>returned?returned.includes(path):null),total_reports:total,
      meaning:'Stored for offline evaluation only. Recall behaviour is unchanged and this report is never returned by recall.'};
  };
  const count=async()=>Number(await db.prepare('SELECT COUNT(*) AS n FROM missed_recalls WHERE vault=?').bind(vault).first<number>('n')||0);
  const existing=await db.prepare('SELECT * FROM missed_recalls WHERE vault=? AND miss_id=?').bind(vault,v.miss_id).first<RecallMissRow>();
  if(existing){
    if(existing.fingerprint!==fingerprint)throw new Error('Recall miss ID already used for a different report.');
    return response(existing,await count());
  }
  if(await count()>=recallMissLimit)throw new Error('Recall miss log is full; export it before adding more.');
  for(const [i,path] of v.expected.entries()){
    const memory=recordId(path,`${MEMORY_ROOT}/事件`),activity=recordId(path,`${ACTIVITY_ROOT}/活动记录`);
    const found=memory?await db.prepare('SELECT 1 AS found FROM personal_memory WHERE vault=? AND memory_id=?').bind(vault,memory).first()
      :activity?await db.prepare('SELECT 1 AS found FROM shared_activity WHERE vault=? AND event_id=?').bind(vault,activity).first()
      :await db.prepare("SELECT 1 AS found FROM notes WHERE path=? AND (SELECT value FROM index_meta WHERE key='root')=?").bind(path,vault).first();
    // A record that cannot be found cannot be evaluated; a record that never existed is not a recall miss.
    if(!found)throw new Error(`Recall miss expected record ${i+1} not found. Supply the exact vault-relative path of an existing record; a new note is indexed within minutes.`);
  }
  // What the server returns for this wording now, kept so a later change cannot rewrite the observation.
  let returned:string[]|null=null;
  try{returned=(await retrieveContext(env,{query:v.query,limit:5,semantic_budget_bytes:0},fetcher)).matches.slice(0,5).map(hit=>hit.source.path);}catch{/* The report is still worth keeping. */}
  try{
    await db.prepare('INSERT INTO missed_recalls(vault,miss_id,payload,fingerprint,returned,reported_at) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING')
      .bind(vault,v.miss_id,payload,fingerprint,returned?JSON.stringify(returned):null,new Date().toISOString()).run();
  }catch{throw new Error('Recall miss storage unavailable; retry SAME miss_id and payload.');}
  const row=await db.prepare('SELECT * FROM missed_recalls WHERE vault=? AND miss_id=?').bind(vault,v.miss_id).first<RecallMissRow>();
  if(!row||row.fingerprint!==fingerprint)throw new Error('Recall miss ID already used for a different report.');
  return response(row,await count());
}
