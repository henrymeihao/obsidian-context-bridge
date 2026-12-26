import {z} from 'zod';
import type {recallMemory} from './recall.js';
import type {SearchEnv} from './search.js';
import {contentGrams,normalizeRecallText,queryTerms} from './recall-query.js';
import {MAX_EMBED_CHARS,vectorRecallCandidates} from './semantic-vectors.js';

export const reranker = '@cf/baai/bge-reranker-base';
export type RankInput = {query:string; contexts:{text:string}[]; top_k:number};
export type EmbedInput = {text:string[]};
// Narrow reranker contract preserves contextual typing for existing reranker-only mocks,
// while parameter contravariance accepts Cloudflare's Workers AI binding and multi-model mocks.
export interface SemanticEnv {
  AI?: {run(model:typeof reranker, input:RankInput, options:{signal:AbortSignal}):Promise<unknown>};
  SEMANTIC_LITE?: string;
  SEMANTIC_POLICY?: string;
  SEMANTIC_APPROVED_PAIRS?: string;
  SEMANTIC_VECTORS?: string;
}
type Baseline = Awaited<ReturnType<typeof recallMemory>>;
type Hit = Baseline['matches'][number];
export type CompactableHit = Hit;
const utf8 = new TextEncoder();
const bytes = (s:string)=>utf8.encode(s).length;
const maxCandidates = 20;
const maxInputBytes = 8192;
const dailyLimit = 500;
// Includes the D1 reservation. The original matches survive binding timeouts.
const maxMs = 1500;
const decision = z.object({response:z.array(z.object({id:z.number().int().nonnegative(),score:z.number().finite()})).length(1)});

// A separate server-only policy prevents changing the meaning of existing deployments.
export function automatic(env:Pick<SemanticEnv,'SEMANTIC_LITE'|'SEMANTIC_POLICY'|'SEMANTIC_APPROVED_PAIRS'>) {
  return env.SEMANTIC_LITE==='enabled' && env.SEMANTIC_POLICY==='filtered-v1' && !env.SEMANTIC_APPROVED_PAIRS;
}

// Defense in depth for both the question and each summary. Never send partially
// redacted text. These checks supplement, not replace, record classification.
export function plainText(value:string) {
  const text=value.normalize('NFKC').replace(/\p{Cf}/gu,'').trim();
  if(!text || /[\p{Cc}@\\/]|https?:|\bwww\.|\b[\w.-]+\.(?:com|cn|net|org|io|dev|md|internal|ai|app|co|gov|edu|xyz)\b/iu.test(text))return false;
  if(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(text))return false;
  if(/\b(?:sk|pk|gh[pousr]|xox[baprs]|akia|cfut|glpat)[_-]/i.test(text))return false;
  if(/(?:家庭|家人|父母|伴侣|爱人|朋友|亲属|孩子|真实姓名|工资单|健康|症状|用药|医院|疾病|财务|借款|收入|存款|薪酬|开户|私钥|令牌|不外传|不上传|不要发送|不要联网|仅本地|\b(?:private|confidential|colleague|coworker|client name|family|spouse|salary|income|bank|health|medical|passport|pin|otp|do not share|local only)\b)/iu.test(text))return false;
  const packed=text.toLowerCase().replace(/[\s._:：()\[\],/\\-]/g,'');
  return !/(?:\d{7}|[a-f0-9]{16}|[a-z\d]{28}|\d{1,3}(?:\.\d{1,3}){3})/i.test(text) &&
    !/(?:\d{7}|password|passwd|bearer|secret|apikey|privatekey|accesskey|token|cookie|credential|authorization|身份证|护照|住址|地址|银行卡|账户余额|手机号|电话|邮箱|密码|口令|密钥|凭证|验证码|隐私|敏感|病历|确诊|诊断|就医|第三方|他人|同事|客户姓名|联系人|工资|薪资|年薪|salary|patient|medical|ssn|thirdparty|phone|email|address|保密|内部资料|身份证号|微信号)/u.test(packed);
}

// Exact-pair mode remains available for synthetic tests and older deployments.
export async function pairDigest(query:string, summary:string) {
  const input = utf8.encode(JSON.stringify([query,summary]));
  const hash = await crypto.subtle.digest('SHA-256',input);
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
}

// Intersect the original scoped pass with live, non-retracted records. Never retrieve
// new paths here. Timeline may contain old events, but not corrected/expired evidence.
export async function eligible(env:SearchEnv, hits:Pick<Hit,'kind'|'id'>[], at:string, filtered:boolean) {
  const db=env.SEARCH_DB;
  if(!db||!hits.length)return new Set<string>();
  const ids=(kind:string)=>JSON.stringify(hits.filter(h=>h.kind===kind).map(h=>h.id));
  const rows=await db.prepare(
    "SELECT 'memory' AS kind,m.memory_id AS id FROM personal_memory m "+
    "WHERE m.vault=? AND m.vault_synced=1 AND m.memory_id IN (SELECT value FROM json_each(?)) "+
    "AND json_extract(m.payload,'$.sensitivity')='normal' AND json_extract(m.payload,'$.valid_from')<=? "+
    "AND (json_extract(m.payload,'$.valid_until') IS NULL OR json_extract(m.payload,'$.valid_until')>?) "+
    "AND NOT EXISTS (SELECT 1 FROM personal_memory c WHERE c.vault=m.vault AND c.supersedes IS NOT NULL AND c.supersedes=m.memory_id "+
    "AND json_extract(c.payload,'$.valid_from')<=?) UNION ALL "+
    "SELECT 'activity',a.event_id FROM shared_activity a WHERE a.vault=? AND a.vault_synced=1 "+
    "AND a.event_id IN (SELECT value FROM json_each(?)) AND a.occurred_at<=? "+
    (filtered?"AND json_extract(a.payload,'$.kind') IN ('result','progress','decision','correction','blocker') "+
      "AND json_extract(a.payload,'$.sensitivity') IS NULL ":'')+
    "AND NOT EXISTS (SELECT 1 FROM shared_activity c WHERE c.vault=a.vault "+
    "AND json_extract(c.payload,'$.supersedes') IS NOT NULL AND CAST(json_extract(c.payload,'$.supersedes') AS TEXT)=a.event_id AND c.occurred_at<=?)"
  ).bind(env.WEBDAV_ROOT,ids('memory'),at,at,at,env.WEBDAV_ROOT,ids('activity'),at,at).all<{kind:string;id:string}>();
  return new Set(rows.results.map(r=>r.kind+':'+r.id));
}

export function compact(h:Hit) {
  return {kind:h.kind,summary:h.summary,source:h.source,occurred_at:h.occurred_at,
    evidence:h.evidence,stance:h.stance,vault_synced:h.vault_synced};
}

// One atomic write on the D1 primary shared by every isolate and client. Use the
// database's UTC clock, never a caller's as_of. Failed calls are not refunded.
export async function reserveCall(db:D1Database) {
  const row=await db.prepare(`
    INSERT INTO semantic_daily_usage(utc_day,reserved) VALUES(date('now'),1)
    ON CONFLICT(utc_day) DO UPDATE SET reserved=reserved+1
    WHERE reserved < ? RETURNING utc_day,reserved
  `).bind(dailyLimit).first();
  if(row===null)return null;
  return z.object({utc_day:z.iso.date(),reserved:z.number().int().min(1).max(dailyLimit)}).parse(row);
}

type Outcome='skipped'|'added'|'low_score'|'invalid_response'|'timeout'|'unavailable'|'daily_limit'|'quota_unavailable'|'input_limit';
type Request={env:SearchEnv & SemanticEnv; baseline:Baseline; matches:Hit[];
  projects:string[]; budget:number; types?:string[]; from?:string; to?:string};
export async function semanticSupplement({env,baseline,matches,projects,budget,types,from,to}:Request) {
  const start=performance.now();
  let calls=0, candidates=0, inputBytes=0;
  const finish=(status:Outcome,hit?:Hit)=>({
    ...(hit?{supplement:compact(hit)}:{}),
    semantic_lite:{status,calls,candidates,input_bytes:inputBytes,elapsed_ms:Math.round(performance.now()-start)}
  });
  const ai=env.AI, query=baseline.query;
  const filtered=automatic(env);
  const vectorsEnabled=filtered&&env.SEMANTIC_VECTORS!=='disabled';
  if(!ai||(!matches.length&&!vectorsEnabled)||!baseline.freshness.notes_root_matches||query.length>240||
     (!filtered&&!env.SEMANTIC_APPROVED_PAIRS)||env.SEMANTIC_LITE!=='enabled'||env.ACCESS_MODE!=='vault')return finish('skipped');
  const trimmedQuery=query.trim();
  const hanChars=(trimmedQuery.match(/\p{Script=Han}/gu)||[]).length;
  const tooShortQuery=trimmedQuery.length<4&&hanChars<3;
  if(filtered&&(!plainText(query)||tooShortQuery||/\b[a-z]{2,10}\d{4,10}\b/i.test(query)))return finish('skipped');
  const controller=new AbortController();
  let timer:ReturnType<typeof setTimeout>|undefined;
  const work=async()=>{
    const maxSummaryChars=filtered?MAX_EMBED_CHARS:180;
    const clipText=(text:string)=>text.length<=maxSummaryChars?text:Array.from(text).slice(0,maxSummaryChars).join('').trim();
    const approved=new Set(env.SEMANTIC_APPROVED_PAIRS?.split(',').map(s=>s.trim()));
    const seen=new Set(matches.map(h=>h.source.path));
    const terms=queryTerms(query);
    const anchors=[...contentGrams(terms),...terms.exact.filter(t=>t.length>=2),...terms.words];
    const related=(h:Hit)=>{
      if(projects.length)return true; // already matched an explicit topic or resolved project
      const text=normalizeRecallText(h.summary+' '+h.topic);
      return anchors.some(t=>text.includes(t));
    };
    const pool=matches.length?baseline.matches.filter(h=>(h.kind==='memory'||h.kind==='activity')&&
      (!projects.length||projects.includes(h.topic))&&!seen.has(h.source.path)&&h.vault_synced&&!h.conflict&&
      (!filtered||(plainText(h.summary)&&related(h)&&(h.kind==='memory'||(projects.length>0&&h.evidence==='observed_action'))))&&
      (h.evidence==='user_statement'||h.evidence==='observed_action')&&h.summary.length<=maxSummaryChars&&
      bytes(JSON.stringify(compact(h)))<=budget):[];
    const reviewed=filtered?pool:(await Promise.all(pool.map(async h=>approved.has(await pairDigest(query,h.summary))?h:null)))
      .filter(h=>h!==null);
    const allowed=reviewed.length?await eligible(env,reviewed,baseline.as_of,filtered):new Set<string>();
    type CandidateEntry={hit:Hit;text:string};
    const lexicalEntries:CandidateEntry[]=reviewed
      .filter(h=>allowed.has(h.kind+':'+h.id))
      .slice(0,maxCandidates)
      .map(hit=>({hit,text:filtered?clipText(hit.summary):hit.summary}))
      .filter(entry=>!filtered||plainText(entry.text));
    let vectorEntries:CandidateEntry[]=[];
    let vectorStatus:'daily_limit'|'quota_unavailable'|'unavailable'|undefined;
    if(vectorsEnabled&&!controller.signal.aborted){
      try {
        const recalled=await vectorRecallCandidates({
          env,
          query,
          asOf:baseline.as_of,
          projects,
          excludePaths:seen,
          budget,
          signal:controller.signal,
          focus:baseline.focus,
          types,
          from,
          to,
        });
        calls+=recalled.calls;
        vectorStatus=recalled.status;
        const lexicalPaths=new Set(lexicalEntries.map(e=>e.hit.source.path));
        vectorEntries=recalled.hits
          .flatMap(item=>{
            const h=item.hit;
            if(seen.has(h.source.path)||lexicalPaths.has(h.source.path))return [];
            if(!plainText(h.summary)||bytes(JSON.stringify(compact(h)))>budget)return [];
            const rawText=item.rerankText||h.summary;
            if(!plainText(rawText))return [];
            const text=clipText(rawText);
            if(!text||!plainText(text))return [];
            return [{hit:h,text}];
          });
      } catch {
        if(controller.signal.aborted)return finish('timeout');
        vectorStatus='unavailable';
      }
    }
    let entries:CandidateEntry[]=vectorEntries.length
      ?[...lexicalEntries.slice(0,Math.max(0,maxCandidates-vectorEntries.length)),...vectorEntries].slice(0,maxCandidates)
      :lexicalEntries;
    if(!entries.length||controller.signal.aborted){
      if(controller.signal.aborted)return finish('timeout');
      if(vectorStatus)return finish(vectorStatus);
      return finish('skipped');
    }
    const queryBytes=bytes(query);
    const buildInput=(list:CandidateEntry[])=>{
      const payload={query,contexts:list.map(e=>({text:e.text})),top_k:1};
      const size=bytes(JSON.stringify(payload));
      // Pairwise ranking can repeat the question for every candidate.
      const pairwise=size+(list.length-1)*queryBytes;
      return {payload,size,pairwise};
    };
    let built=buildInput(entries);
    if(built.pairwise>maxInputBytes){
      if(!filtered)return finish('input_limit');
      // In automatic filtered-v1 mode, trim cleanly to the largest subset that fits maxInputBytes
      // (prioritizing top vector matches alongside top lexical matches) instead of aborting all reranking.
      const prioritized:CandidateEntry[]=[];
      const maxLen=Math.max(vectorEntries.length,lexicalEntries.length);
      for(let i=0;i<maxLen;i++){
        if(i<vectorEntries.length)prioritized.push(vectorEntries[i]);
        if(i<lexicalEntries.length)prioritized.push(lexicalEntries[i]);
      }
      const trimmed:CandidateEntry[]=[];
      for(const entry of prioritized){
        if(trimmed.length>=maxCandidates)break;
        const next=[...trimmed,entry];
        if(buildInput(next).pairwise<=maxInputBytes)trimmed.push(entry);
      }
      if(!trimmed.length)return finish('input_limit');
      entries=trimmed;
      built=buildInput(entries);
    }
    const input=built.payload;
    const size=built.size;
    if(!env.SEARCH_DB)return finish('quota_unavailable');
    try {
      const slot=await reserveCall(env.SEARCH_DB);
      if(!slot)return finish('daily_limit');
      if(controller.signal.aborted||slot.utc_day!==new Date().toISOString().slice(0,10))return finish('skipped');
    } catch {return finish('quota_unavailable')}
    candidates=entries.length;inputBytes=size;calls+=1;
    const result=decision.safeParse(await ai.run(reranker,input,{signal:controller.signal}));
    if(!result.success)return finish('invalid_response');
    const {id,score}=result.data.response[0], entry=entries[id];
    if(!entry||score<0||score>1)return finish('invalid_response');
    if(score<0.5)return finish('low_score');
    return finish('added',entry.hit);
  };
  try {
    const timeout=new Promise<ReturnType<typeof finish>>(resolve=>{
      timer=setTimeout(()=>{resolve(finish('timeout'));controller.abort()},maxMs);
    });
    return await Promise.race([work(),timeout]);
  } catch {return finish('unavailable')}
  finally {clearTimeout(timer)}
}
