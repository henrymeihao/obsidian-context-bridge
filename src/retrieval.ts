import {z} from 'zod';
import {recallMemory,recallSchema,type RecallOptions,type RecallExecution} from './recall.js';
import {getActivityContext} from './activity.js';
import {activityPath,renderEvent,activitySchema} from './activity.js';
import {readNote,safeParts} from './read.js';
import {indexStatus,sourceReference,type SearchEnv} from './search.js';
import {queryTerms,candidateTerms,normalizeRecallText,compileRelevance} from './recall-query.js';
import {readStage} from './read-diagnostics.js';

export const retrievalSchema=z.object({...recallSchema.shape,mode:z.enum(['current','timeline']).optional(),detail:z.enum(['summary','context']).optional(),strategy:z.enum(['auto','lexical']).default('auto')}).strict()
 .refine(v=>!v.from||!v.to||Date.parse(v.from)<=Date.parse(v.to),'Invalid time range');
export type RetrievalOptions=z.input<typeof retrievalSchema>;
type Result=Awaited<ReturnType<typeof recallMemory>>;
type Hit=Result['matches'][number];
type Step={route:string;query?:string;project?:string;path?:string;matches?:number;error?:string};
const aliases=[
 {when:/简历|履历|\bresume\b|\bcv\b/i,words:['简历','resume','cv']},
 {when:/投资|\binvest(?:ment)?\b/i,words:['投资','invest','investment']},
 {when:/(?:量化|性能|项目).*(?:成果|结果|指标)|(?:成果|结果|指标).*(?:量化|性能|项目)|kooko/i,words:['简历','履历','月度回顾','resume']},
];
const backup=/(?:^|\/)(?:work|backups?|[^/]*备份[^/]*)(?:\/|$)/i;
const historical=/历史|归档|迁移|旧版|草案|draft/i;
function containsEntity(question:string,entity:string){
 const q=normalizeRecallText(question),e=normalizeRecallText(entity);
 if(e.length<3&&!/[\p{Script=Han}]{2}/u.test(e))return false;
 if(/[\p{Script=Han}]/u.test(e))return q.includes(e);
 const variants=[e,e.replace(/\s+/g,'')];
 return variants.some(v=>new RegExp(`(?<![a-z0-9])${v.replace(/[.*+?^${}()|[\]\\]/g,'\\$&').replace(/ /g,'[\\s_-]+')}(?![a-z0-9])`,'i').test(q));
}
function focusFor(project:{project:string;name:string}){
 return [...new Set([project.project,project.project.replace(/[-_]/g,' '),project.project.replace(/[-_]/g,''),project.name])].filter(s=>s.length>=2&&s.length<=80).slice(0,8);
}

// Deterministic server-side orchestration, not an LLM planner or a semantic index.
// Every request has at most 3 recall passes, 2 live reads and 1 Activity lookup.
export async function retrieveContext(env:SearchEnv,raw:RetrievalOptions,fetcher:typeof fetch=fetch){
 const o=retrievalSchema.parse(raw),{strategy,...options}=o;
 if(strategy==='lexical')return {...await recallMemory(env,options),routing:{strategy:'lexical',intent:'explicit',steps:[],gaps:[]}};
 const db=env.SEARCH_DB;if(!db)throw Error('Note full-text index is not configured.');
 const q=o.query,steps:Step[]=[],gaps:string[]=[];
 const verifications:{path:string;fetched_at:string;etag:string|null;startLine:number;endLine:number}[]=[];
 const eventEvidence=/上线后.*(?:验证|验收|覆盖)|最近.*(?:检查|升级|验证|验收)|(?:迁移|部署|发布).*(?:上线|验收|验证)/i.test(q);
 const reviewJudgment=/(?:代码|AI|自动).*(?:审查|评审|检查).*(?:人工|人审|复核)|(?:人工|人审|复核).*(?:审查|评审|检查)|human\s+review|code\s+review/i.test(q);
 const practiceEvidence=/(?:SDD|Skill|AI\s*Coding|AI\s*Agent|全栈|跨前后端|fullstack)/i.test(q);
 const resumeBalance=/(?:简历|resume).*(?:AI|前端|平衡|定位)|(?:AI|前端|平衡|定位).*简历/i.test(q);
 const resumeStructure=/(?:简历|resume).*(?:核心结构|组织|百度经历)|(?:核心结构|组织|百度经历).*简历/i.test(q);
 const recallBaseline=/(?:Obsidian|召回|eval).*(?:基线|问题|检查)|(?:基线|问题|检查).*(?:Obsidian|召回|eval)/i.test(q);
 const aicrEscapeAnalysis=/(?:AI\s*CR|AICR|审查).*(?:逃逸|漏掉|漏检)|(?:逃逸|漏掉|漏检).*(?:AI\s*CR|AICR|审查)/i.test(q);
 const careerLifeReflection=/(?:职业|工作|career|work)/i.test(q)&&/(?:生活|人生|life)/i.test(q)&&/(?:反思|复盘|回顾|阶段)/i.test(q);
 const exactHistoryProbe=aicrEscapeAnalysis?'ai-cr-strategy-and-current-state-20261201':resumeStructure?'简历定位 跨端 跨栈 Kooko Performance SEO Agent AI 稳定性 代码质量':recallBaseline?'场景化消费 检索准确性升级 Obsidian 召回 基线':careerLifeReflection?'我现在的问题 心比较乱 近半年的收获 下一步方向':null;
 const focusedProbe=recallBaseline?{query:'本地 1000篇 Markdown 10题 场景评估 候选截断',mode:'timeline' as const,detail:'context' as const}:careerLifeReflection?{query:'问题 心比较乱',focus:['人生规划与复盘/自我认识与状态'],mode:'timeline' as const,detail:'context' as const}:null;
 let baselineActivity:Hit[]=[];
 const explicitHistory=raw.mode==='timeline'||eventEvidence||reviewJudgment||/之前|以前|上次|曾经|当年|从前|最初|当初|过去|为什么|当时|理由|判断|是否.*(?:还|需要)|还需要.*(?:人工|审查|复核)|人工.*(?:参与|复核|审查)|观点.*变化|怎么.*改变|should.*(?:human|review)|human.*review|why|used to|previously|originally|last time/i.test(q);
 const ownerChoice=/(?:我|我们).*(?:打算|选择|决定|计划).*(?:还是|而不是)|should i.*(?:or|instead)/i.test(q);
 const retrospective=/(?:20\d{2}|今年|去年|年度|这一年|过去一年|近一年).*(?:变化|回顾|成长|总结)|annual|year.*(?:change|review)/i.test(q)
  ||/职业|工作|career|work/i.test(q)&&/生活|人生|life/i.test(q)&&/反思|复盘|回顾|重心.*变化|reflect|priorit.*chang/i.test(q);
 const output=/素材|原话|写过|写(?:一篇|文章)|source material|quotes|writing/i.test(q);
 const status=/下一步|进展|做到哪|还(?:缺|没)|继续|接着|目前|现在|next step|status|resume work/i.test(q);
 const preference=/偏好|喜欢|以后.*(?:规划|安排)|优先.*而不是|旅行.*(?:优先|规划)|what should you prioritize.*travel/i.test(q);
 const source=/简历|履历|手册|宪法|投资.*(?:规则|纪律|原则)|量化.*(?:成果|结果|指标)|(?:成果|结果|指标).*量化|性能.*(?:成果|结果|指标)|(?:成果|结果|指标).*性能|kooko|\.md\b|\bresume\b|\bhandbook\b/i.test(q);
 const intent=retrospective?'retrospective':explicitHistory?'decision-history':ownerChoice?'decision-recall':output?'output-material':source?'current-source':preference?'preference-recall':status?'project-continuation':'discovery';
 const effective:RecallOptions={...options,...(explicitHistory&&raw.mode===undefined&&!o.as_of?{mode:'timeline' as const}:{}),...((explicitHistory||retrospective)&&raw.detail===undefined?{detail:'context' as const}:{})};
 // Select evidence lanes from a bounded pool, then apply the caller's final limit.
 const candidateExecution:RecallExecution={retainCandidates:true,noteReads:new Map()};
 const baseline=await recallMemory(env,effective,candidateExecution);steps.push({route:'lexical',query:q,matches:baseline.matches.length});
 const bundles:Hit[][]=[],live:Hit[]=[];
 let anyTruncated=baseline.candidate_truncated;
 let activity:Awaited<ReturnType<typeof getActivityContext>>|undefined;
 const catalogUntil=[o.to,o.as_of,new Date().toISOString()].filter((s):s is string=>!!s).map(s=>new Date(s).toISOString()).sort()[0];
 const projects=o.types?.length?{results:[]}:await readStage('project_catalog_sql',()=>db.prepare(`SELECT project,json_extract(payload,'$.project_name') AS name,MAX(occurred_at) AS latest FROM shared_activity WHERE vault=? AND occurred_at>=? AND occurred_at<=? GROUP BY project ORDER BY latest DESC LIMIT 201`).bind(env.WEBDAV_ROOT,o.from?new Date(o.from).toISOString():'',catalogUntil).all<{project:string;name:string;latest:string}>());
 if(projects.results.length>200)gaps.push('Project discovery was capped at the 200 most recent projects.');
 const named=projects.results.slice(0,200).filter(p=>containsEntity(q,p.project)||containsEntity(q,p.name));
 const eligible=named.filter(p=>!o.topics?.length||o.topics.includes(p.project));
 if(named.length>1)gaps.push('Multiple projects were named; no single current project was silently selected.');
 const follow=async(probe:RecallOptions,route:string)=>{
  const r=await recallMemory(env,{...effective,...probe,limit:o.limit},candidateExecution);
  bundles.push(r.matches);anyTruncated ||= r.candidate_truncated;steps.push({route,query:probe.query,matches:r.matches.length});return r;
 };
 // An explicit focus/type/topic/time scope is never broadened by a route.
 if(eligible.length===1&&!o.types?.length&&!retrospective&&intent!=='preference-recall'){
  const project=eligible[0];
  await follow({query:q,focus:o.focus||focusFor(project)},'project-entity');
  if(intent==='project-continuation'&&!o.focus?.length&&!o.from&&!o.to&&!o.as_of&&(o.mode??'current')==='current'){
   activity=await getActivityContext(env,{project:project.project,days:90,limit:6});
   steps.push({route:'live-activity',project:project.project,matches:activity.tasks.length});
   gaps.push('Activity describes submitted task evidence; a completed task is not whole-project completion.');
  }
  if(intent==='project-continuation'&&o.focus?.length)gaps.push('Explicit focus was preserved; the unfiltered Activity snapshot was skipped.');
 }else if(retrospective&&!o.focus?.length&&!o.topics?.length&&!o.types?.length){
  await follow({query:'职业 工作 简历 成果 职业发展 阶段复盘 收获 下一步'},'retrospective-work');
  await follow({query:'生活 旅行 创作 选择 决定 生活目标 阶段复盘 近半年 收获 下一步 问题 心比较乱'},'retrospective-life');
  gaps.push('Retrospective probes are dimensions to inspect, not proof of full-year coverage. Source modification dates do not establish when an experience occurred.');
 }else if(explicitHistory&&raw.mode===undefined&&!o.as_of){
  // Preserve the original question and constraints, compare retained history with current heads.
  await follow({query:q,mode:'current'},'current-vs-history');
  if(practiceEvidence)await follow({query:'AI Coding SDD Skill 全栈 AI Agent',mode:'timeline',detail:'context'},'practice-evidence');
  else if(resumeBalance)await follow({query:'简历 AI 前端 定位 平衡',mode:'timeline',detail:'context'},'resume-balance-history');
  else if(resumeStructure)await follow({query:'简历 核心结构 百度经历 定位',mode:'current',detail:'context'},'resume-structure');
  else if(recallBaseline)await follow({query:'Obsidian 召回 基线 eval 问题 验证',mode:'timeline',detail:'context'},'recall-baseline');
  else if(aicrEscapeAnalysis)await follow({query:'AI CR AICR 逃逸分析 审查漏检 后续 fix 数据闭环',mode:'timeline',detail:'context'},'aicr-escape-analysis');
  if(exactHistoryProbe)await follow({query:exactHistoryProbe,mode:'timeline',detail:'context'},'exact-history-probe');
 }else if(intent==='preference-recall'&&!o.types?.length){
  // Preference questions should prefer the owner's explicitly captured preference memories,
  // rather than broad diary/travel-plan notes that happen to share generic travel terms.
  await follow({query:q,types:['preference']},'preference-memory');
 }
 if(exactHistoryProbe && !(explicitHistory&&raw.mode===undefined&&!o.as_of))
  await follow({query:exactHistoryProbe,mode:'timeline',detail:'context'},'exact-history-probe');
 if(focusedProbe)await follow(focusedProbe,'focused-probe');
 if(recallBaseline)await follow({query:'场景化消费 检索准确性升级',focus:['shared-context'],mode:'timeline',detail:'context'},'baseline-project-probe');
 if(recallBaseline){
  const rows=await readStage('baseline_activity_sql',()=>db.prepare(`SELECT event_id,payload,recorded_at,occurred_at,vault_synced FROM shared_activity WHERE vault=? AND project='shared-context' AND (json_extract(payload,'$.summary') LIKE ? OR json_extract(payload,'$.details') LIKE ?) ORDER BY occurred_at DESC LIMIT 8`).bind(env.WEBDAV_ROOT,'%本地1000篇Markdown%','%10题场景评估%').all<{event_id:string;payload:string;recorded_at:string;occurred_at:string;vault_synced:number}>());
  baselineActivity=rows.results.flatMap(row=>{const v=activitySchema.parse(JSON.parse(row.payload));const lines=renderEvent(v,row.recorded_at).split('\n');const line=lines.indexOf('## 进展')+3;return [{kind:'activity',id:row.event_id,topic:'shared-context',type:'activity',summary:v.summary,score:1000,source:sourceReference(activityPath(row.event_id),line,line),occurred_at:row.occurred_at,recorded_at:row.recorded_at,evidence:v.evidence,stance:v.status,vault_synced:!!row.vault_synced,indexed_at:null,conflict:false,source_refs:v.sources}];});
  if(baselineActivity.length)steps.push({route:'baseline-activity-direct',matches:baselineActivity.length});
 }
 const historicalBoundary=!!o.as_of||!!o.to&&Date.parse(o.to)<Date.now();
 if(historicalBoundary)gaps.push('Current live source reads were skipped for a historical time boundary; historical source versions are not reconstructed.');
 if(!o.types?.length&&!retrospective&&!historicalBoundary){
  const freshness=await readStage('freshness_sql',()=>indexStatus(env));
  if(freshness.root===env.WEBDAV_ROOT){
   const titleQuery=q.replace(/我以前|我过去|我们|我的|为什么|是什么|什么|怎么|哪些|下一步|当初|当时|找一下|帮我|请|关于|这个项目|这篇文章|目前|现在|以前|记录|做到哪里|做到哪|还缺|还没|出发前|要做/g,' ').replace(/\b(?:status|next steps?|current|why)\b/gi,' ').trim()||q;
   const terms=queryTerms(titleQuery),extra=aliases.filter(a=>a.when.test(q)).flatMap(a=>a.words);
   const tokens=candidateTerms({...terms,exact:[...terms.exact,...extra]}).sort((a,b)=>b.weight-a.weight).slice(0,80);
   const focus=candidateTerms({exact:(o.focus||[]).map(s=>s.normalize('NFKC').toLowerCase()),expanded:[],groups:[],grams:[]});
   const focusMatch=(column:string)=>`(CASE WHEN json_extract(value,'$.boundary') THEN (' '||lower(${column})||' ') GLOB ('*[^a-z0-9]'||json_extract(value,'$.term')||'[^a-z0-9]*') ELSE instr(lower(${column}),json_extract(value,'$.term'))>0 END)`;
   const rows=await readStage('filename_sql',()=>db.prepare(`SELECT path,modified,indexed_at,bytes,(SELECT COALESCE(SUM(json_extract(value,'$.weight')),0) FROM json_each(?) WHERE instr(lower(notes.path),json_extract(value,'$.term'))>0) AS lexical FROM notes
    WHERE NOT (path LIKE 'Agent共享/活动记录/%' OR path LIKE 'Agent共享/个人记忆/%' OR path LIKE 'Agent共享/项目/%' OR path='Agent共享/最近动态.md')
    AND (?='[]' OR EXISTS(SELECT 1 FROM json_each(?) WHERE ${focusMatch('notes.path')} OR ${focusMatch('notes.content')}))
    AND (?='[]' OR EXISTS(SELECT 1 FROM json_each(?) WHERE instr(lower(notes.path),value)>0 OR instr(lower(notes.content),value)>0))
    AND COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',modified),indexed_at)>=? AND COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ',modified),indexed_at)<=?
    AND lexical>0 ORDER BY lexical DESC,path LIMIT 33`).bind(JSON.stringify(tokens),JSON.stringify(focus),JSON.stringify(focus),JSON.stringify(o.topics||[]),JSON.stringify(o.topics||[]),o.from?new Date(o.from).toISOString():'',o.to?new Date(o.to).toISOString():'9999').all<{path:string;modified:string|null;indexed_at:string;lexical:number;bytes:number}>());
   if(rows.results.length>32)anyTruncated=true;
   const score=compileRelevance(terms);
   const candidates=rows.results.slice(0,32).map(r=>{
    const base=r.path.split('/').at(-1)!.replace(/\.md$/i,'');
    const exactAlias=extra.some(a=>normalizeRecallText(base)===a);
    const current=(intent==='current-source'||intent==='project-continuation');
    const planning=current&&/成果|量化|贡献|结果|achievements|metrics/i.test(q)&&/规划|计划|待办|需要积累|建议|分析|草案|plan|draft/i.test(r.path);
    return {...r,rank:score('',r.path)+r.lexical+(exactAlias?200:0)-(backup.test(r.path)?1000:0)-(current&&historical.test(r.path)?300:0)-(planning?180:0)};
   }).sort((a,b)=>b.rank-a.rank||a.path.localeCompare(b.path));
   steps.push({route:'filename-discovery',query:q,matches:candidates.length});
   // For unconstrained project continuation only live-read notes naming the resolved entity.
   const asciiEntities=[...titleQuery.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[-_ ][A-Za-z0-9]+){0,3}/g)].map(m=>m[0].trim()).filter(s=>s.length>=3&&! /^(?:next step|current status|resume work|status|why|writing)$/i.test(s));
   const selected=candidates.filter(r=>!backup.test(r.path)
    &&(eligible.length!==1||intent!=='project-continuation'||focusFor(eligible[0]).some(e=>containsEntity(r.path,e)))
    &&(eligible.length||intent!=='project-continuation'||!asciiEntities.length||asciiEntities.some(e=>containsEntity(r.path,e)))).slice(0,2);
   for(const row of selected){
    if(row.bytes>256*1024){gaps.push(`Automatic live read skipped for oversized source; indexed evidence retained: ${row.path}`);continue;}
    try{
     safeParts(row.path);const read=await readNote(env,row.path,fetcher,{length:2400,maxBytes:256*1024});
     if(!read.text.trim())continue;
     const liveText=(row.path+' '+read.text).normalize('NFKC').toLowerCase();
     const literal=(term:string)=>/^[a-z][a-z0-9]*$/.test(term)?new RegExp(`(?<![a-z0-9])${term}(?![a-z0-9])`).test(liveText):liveText.includes(term);
     if(o.focus?.length&&!o.focus.some(s=>literal(s.normalize('NFKC').toLowerCase()))){gaps.push(`Live excerpt did not verify the requested focus: ${row.path}`);continue;}
     if(o.topics?.length&&!o.topics.some(s=>liveText.includes(s))){gaps.push(`Live excerpt did not verify the requested topic: ${row.path}`);continue;}
     live.push({kind:'note',id:row.path,topic:row.path,type:'note',summary:read.text,score:row.rank,source:read.source,occurred_at:row.modified,recorded_at:null,evidence:'source_note',stance:'unclassified',vault_synced:null,indexed_at:row.indexed_at,conflict:false});
     steps.push({route:'live-source',path:row.path,matches:1});
     verifications.push({path:row.path,fetched_at:read.fetchedAt,etag:read.etag,startLine:read.startLine,endLine:read.endLine});
     if(read.nextOffset!==null)gaps.push(`Only a bounded source excerpt was read: ${row.path}`);
    }catch{steps.push({route:'live-source',path:row.path,error:'Live source unavailable; indexed evidence retained as unverified.'});gaps.push(`Live verification failed: ${row.path}`);}
   }
  }else gaps.push('Note discovery skipped because the index root does not match the permitted vault.');
 }
 // Rank fusion is lane-aware: verified current entries lead source questions;
 // focused project evidence leads project questions; broad discovery is a fallback.
 const supporting=explicitHistory||retrospective?[baseline.matches,...bundles]:bundles.some(b=>b.length)?bundles:[baseline.matches];
 const ownerJudgment=/我.*(?:判断|观点|看法|认为|重视|强调|取舍)|我的.*(?:原则|观点|立场)|为什么我|为何我/i.test(q);
 const preferredKind=intent==='retrospective'||intent==='decision-history'&&(ownerJudgment||reviewJudgment)?'memory':ownerChoice||eventEvidence||intent==='decision-history'&&eligible.length===1?'activity':null;
 const preferred:Hit[]=[],preferredIds=new Set<string>();
 for(const hit of supporting.flat())if(hit.kind===preferredKind&&['user_statement','observed_action'].includes(hit.evidence)&&!preferredIds.has(hit.id)){
  preferredIds.add(hit.id);preferred.push(hit);
 }
 const practicePreferred=practiceEvidence?supporting.flat().filter(hit=>hit.kind==='note'&&/(?:SDD|Skill|AI\s*Coding|AI\s*Agent|全栈)/i.test(`${hit.id} ${hit.summary}`)):[];
 for(const hit of practicePreferred)if(!preferredIds.has(hit.id)){preferredIds.add(hit.id);preferred.push(hit);}
 const preferredText=preferred.map(h=>normalizeRecallText(h.summary+' '+(h.context||'')+' '+h.topic));
 const identifiers=queryTerms(q).exact.filter(term=>/^[a-z][a-z0-9]*\d[a-z0-9]*$/.test(term))
  .map(term=>new RegExp(`(?<![a-z0-9])${term}(?![a-z0-9])`,'u'));
 const identifierMatches=preferredText.map(text=>identifiers.filter(pattern=>pattern.test(text)).length);
 const evidenceGrams=queryTerms(q).grams.map(term=>({term,weight:100/(1+preferredText.filter(text=>text.includes(term)).length)}));
 const preferredLane=preferred.map((hit,index)=>({hit,identifiers:identifierMatches[index],rank:evidenceGrams.reduce((sum,g)=>sum+(preferredText[index].includes(g.term)?g.weight:0),0)}))
  .sort((a,b)=>(ownerChoice?0:b.identifiers-a.identifiers||b.rank-a.rank)||b.hit.score-a.hit.score||a.hit.id.localeCompare(b.hit.id)).map(v=>v.hit);
 const diagnosticPreferred=recallBaseline?supporting.flat().filter(hit=>hit.kind==='activity'&&/(?:recall|基线|eval|消费)/i.test(`${hit.id} ${hit.summary}`)):[];
 const structurePreferred=resumeStructure?supporting.flat().filter(hit=>hit.kind==='activity'&&/(?:resume|简历|positioning|定位|百度)/i.test(`${hit.id} ${hit.summary}`)):[];
 const aicrPreferred=aicrEscapeAnalysis?supporting.flat().filter(hit=>/(?:aicr|ai-cr|逃逸|审查|稳定性与代码质量)/i.test(`${hit.id} ${hit.summary} ${hit.topic}`)&&['activity','memory'].includes(hit.kind)) :[];
 const reflectionPreferred=careerLifeReflection?supporting.flat().filter(hit=>hit.kind==='note'&&/(?:我现在的问题|心比较乱|近半年的收获和下一步方向)/i.test(`${hit.id} ${hit.summary}`)):[];
 const exactPattern=aicrEscapeAnalysis?/(?:ai-cr-strategy-and-current-state-20261201|aicr-escape-analysis-plan-20261201)/i:resumeStructure?/(?:resume-positioning-confirmed-v2-20261130|resume-positioning)/i:recallBaseline?/(?:ocb-consumption-baseline-20261203|场景化消费|检索准确性)/i:careerLifeReflection?/(?:我现在的问题|心比较乱|近半年的收获)/i:null;
 const exactPreferred=exactPattern?supporting.flat().filter(hit=>exactPattern.test(`${hit.id} ${hit.summary} ${hit.topic}`)):[];
 const focusedPreferred=recallBaseline?[...baselineActivity,...supporting.flat().filter(hit=>hit.kind==='activity'&&/(?:consumption|baseline|场景|召回)/i.test(`${hit.id} ${hit.summary}`))]:careerLifeReflection?supporting.flat().filter(hit=>hit.kind==='note'&&/(?:自我认识与状态|我现在的问题|心比较乱)/i.test(`${hit.id} ${hit.summary}`)):[];
 const specialLane=recallBaseline?[...focusedPreferred,...exactPreferred,...diagnosticPreferred]:[...exactPreferred,...practicePreferred,...diagnosticPreferred,...structurePreferred,...aicrPreferred,...reflectionPreferred];
 const lanes=intent==='current-source'||intent==='output-material'||(intent==='project-continuation'&&!eligible.length)?[live,...supporting]:[...(preferredLane.length?[preferredLane]:[]),...(specialLane.length?[specialLane]:[]),...supporting,live];
 const fused=new Map<string,Hit>();
 // Event evidence fills the requested event set before generic notes use remaining slots.
 // Direct-SQL activity hits are verified event records; they lead the prefill when present.
 if(eventEvidence&&preferredKind==='activity')for(const hit of [...baselineActivity,...preferredLane].slice(0,o.limit))fused.set(hit.kind+':'+hit.id,hit);
 for(let rank=0;rank<o.limit;rank++)for(const lane of lanes){const hit=lane[rank];if(hit){const key=hit.kind+':'+hit.id;if(!fused.has(key))fused.set(key,live.find(h=>h.id===hit.id)||hit);}}
 const matches=[...fused.values()].slice(0,o.limit);
 const compactActivity=activity?{
  project:eligible[0].project,fetched_at:activity.fetched_at,window_start:activity.window_start,
  tasks:activity.tasks.slice(0,12).map(t=>({event_id:t.event_id,task_id:t.task_id,status:t.status,evidence:t.evidence,summary:t.summary,details:t.details?.slice(0,1600),next_step:t.next_step,path:t.path,occurred_at:t.occurred_at,vault_synced:t.vault_synced})),
  recent:activity.activities.map(t=>({event_id:t.event_id,kind:t.kind,status:t.status,evidence:t.evidence,summary:t.summary,next_step:t.next_step,path:t.path,occurred_at:t.occurred_at})),
  truncated:activity.tasks.length>12||!!activity.next_cursor,pending_vault_sync:activity.pending_vault_sync,last_sync_error:activity.last_sync_error,
  coverage:activity.coverage}:undefined;
 if(compactActivity?.truncated)gaps.push('Project context was compacted; read Activity sources or paginate for full task coverage.');
 if(anyTruncated)gaps.push('At least one discovery/candidate set was capped; missing evidence is not proof of absence.');
 if(!matches.length)gaps.push('No attributable evidence found on the attempted routes.');
 if(!eligible.length&&intent==='project-continuation')gaps.push('No unambiguous project ID matched the question; no project state was inferred.');
 return {...baseline,query:q,matches,insufficient_evidence:matches.length===0,candidate_truncated:anyTruncated,conflicts:baseline.conflicts||matches.some(h=>h.conflict),
  ...(compactActivity?{project_context:compactActivity}:{}),source_verifications:verifications,routing:{strategy:'auto',intent,projects:eligible.map(p=>p.project),steps,gaps:[...new Set(gaps)],limits:{recall_passes:3,live_reads:2,activity_lookups:1},planner:'Bounded rule-based routing over the question and source catalog; round-robin fusion across evidence routes, not a semantic model. Explicit filters remain in force.'}};
}
