import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './activity-fixture.js';
import {captureMemory,MEMORY_SCOPE} from '../src/memory.js';
import {appendActivity} from '../src/activity.js';
import {retrieveContext} from '../src/retrieval.js';
import {pairDigest,reranker,type SemanticEnv,type RankInput} from '../src/semantic-lite.js';

const query='陶艺烧制', options={query,limit:1,semantic_budget_bytes:1024};
const when='2026-01-01T00:00:00.000Z';
function reserved(f:Pick<ReturnType<typeof fixture>,'sql'>){
  return f.sql.prepare("SELECT reserved FROM semantic_daily_usage WHERE utc_day=date('now')").get()?.reserved??0;
}
async function setup() {
  const f=fixture();
  f.sql.prepare("INSERT INTO index_meta VALUES('root','fixture')").run();
  const events=['陶艺烧制 陶艺烧制 陶艺烧制','陶艺烧制时调整温度','陶艺烧制后慢慢降温'];
  for(const [i,summary] of events.entries())await appendActivity(f.env,{
    project:'kiln',project_name:'Kiln',task_id:'sample-'+i,task_name:'sample',event_id:'kiln_event_'+i,
    occurred_at:when,agent:'test',session_ref:'test',evidence:'observed_action',kind:'result',status:'completed',
    summary,details:'private details',sources:['internal source']},f.fetcher);
  const memory={topic:'craft',type:'preference',agent:'test',session_ref:'test',source_refs:['private ref'],
    evidence:'user_statement',stance:'confirmed',authorization_ref:'test',occurred_at:when,valid_from:when};
  const texts=['陶艺烧制用电窑','陶艺烧制添加釉料','陶艺烧制观察颜色','陶艺烧制选泥'];
  for(const [i,summary] of texts.entries())await captureMemory(f.env,{...memory,summary,context:'private context',
    topic:'craft-'+i,memory_id:'kiln_memory_'+i,...(i===2?{sensitivity:'sensitive',sensitive_authorization_ref:'test'}:{}),
    ...(i===3?{valid_until:'2026-02-01T00:00:00.000Z'}:{})},[MEMORY_SCOPE],f.fetcher);
  const calls:RankInput[]=[];
  const config:SemanticEnv={SEMANTIC_LITE:'enabled',
    SEMANTIC_APPROVED_PAIRS:(await Promise.all([...texts,...events].map(t=>pairDigest(query,t)))).join(','),
    AI:{async run(model,input){assert.equal(model,reranker);calls.push(input);return {response:[{id:0,score:0.98}]}}}};
  return {...f,env:{...f.env,...config},events,texts,calls};
}

function auto(f:Awaited<ReturnType<typeof setup>>){
  return {...f.env,SEMANTIC_POLICY:'filtered-v1',SEMANTIC_APPROVED_PAIRS:undefined};
}

test('automatic mode sends only the question and eligible normal summaries; no note, history details or unscoped events',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const env=auto(f);
  const opts={query,limit:1,mode:'timeline',detail:'context'} satisfies Parameters<typeof retrieveContext>[1];
  f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)').run('note.md',query+' private note',query,80,null,null,when,'fixture');
  const plain=await retrieveContext(env,{...opts,semantic_budget_bytes:0},f.fetcher);
  assert.equal(f.calls.length,0);
  const r=await retrieveContext(env,opts,f.fetcher);
  assert.deepEqual(r.matches,plain.matches);
  assert('semantic_lite' in r&&r.semantic_lite?.status==='added'&&r.supplement?.kind==='memory');
  assert.equal(f.calls.length,1);
  const input=f.calls[0];
  assert.deepEqual(input,{query,top_k:1,contexts:input.contexts.map(c=>({text:c.text}))});
  assert(input.contexts.every(c=>f.texts.slice(0,2).includes(c.text)));
  assert(!JSON.stringify(input).includes('private'));
  f.sql.prepare("UPDATE personal_memory SET payload=json_set(payload,'$.sensitivity','third_party')").run();
  await retrieveContext(env,opts,f.fetcher);
  assert.equal(f.calls.length,1);assert.equal(reserved(f),1);
});

test('a match only in private context does not justify sending an unrelated summary',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const env=auto(f);
  f.sql.prepare("UPDATE personal_memory SET payload=json_set(payload,'$.summary','无关的航海记录','$.context',?)").run(query);
  const r=await retrieveContext(env,{query,types:['preference'],limit:1},f.fetcher);
  assert.equal(r.matches.length,1);assert.equal(f.calls.length,0);assert.equal(reserved(f),0);
});

test('automatic activity ranking requires a resolved scope and excludes unreviewable events',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const env=auto(f),opts={query,limit:1,topics:['kiln']};
  const scoped=await retrieveContext(env,opts,f.fetcher);
  assert('supplement' in scoped&&scoped.supplement?.kind==='activity');
  assert.equal(f.calls.length,1);
  assert(f.calls[0].contexts.every(c=>f.events.includes(c.text)));
  for(const [i,summary] of [query+' 第三方联系人',query+' demo＠example.org',query+' 备注'].entries()){
    f.sql.prepare("UPDATE shared_activity SET payload=json_set(payload,'$.summary',?,'$.kind',?) WHERE event_id=?")
      .run(summary,i===2?'discussion':'result','kiln_event_'+i);
  }
  await retrieveContext(env,opts,f.fetcher);
  assert.equal(f.calls.length,1);assert.equal(reserved(f),1);
});

test('sensitive queries, exact identifiers, opt-out, historical snapshots and unknown policies do not consume quota',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const env=auto(f),opts={query,limit:1,topics:['kiln']};
  for(const suffix of ['我的密码',' ＡＰＩ＿ＫＥＹ',' 138 0000 0000',' https://example.com',' ZZ74123',' 同事的病历',' /private/file.md',' user＠example.org']){
    await retrieveContext(env,{...opts,query:query+suffix,semantic_budget_bytes:2048},f.fetcher);
  }
  await retrieveContext(env,{...opts,semantic_budget_bytes:0},f.fetcher);
  await retrieveContext(env,{...opts,strategy:'lexical'},f.fetcher);
  await retrieveContext(env,{...opts,as_of:'2026-04-01T00:00:00Z'},f.fetcher);
  await retrieveContext({...env,SEMANTIC_POLICY:'unknown'},opts,f.fetcher);
  await retrieveContext({...env,SEMANTIC_LITE:'disabled'},opts,f.fetcher);
  assert.equal(f.calls.length,0);assert.equal(reserved(f),0);
});

test('semantic lite is opt-in at both boundaries and requires exact approval, scope and budget',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const plain=await retrieveContext(f.env,{query,limit:1},f.fetcher);
  assert(!('semantic_lite' in plain));
  for(const env of [{...f.env,SEMANTIC_LITE:'disabled'},{...f.env,SEMANTIC_APPROVED_PAIRS:''},{...f.env,AI:undefined}]){
    const r=await retrieveContext(env,options,f.fetcher);
    assert.deepEqual(r.matches,plain.matches);assert(!('supplement' in r));
  }
  await retrieveContext(f.env,{...options,query:query+'改写'},f.fetcher);
  await retrieveContext(f.env,{...options,semantic_budget_bytes:1},f.fetcher);
  await retrieveContext(f.env,{...options,strategy:'lexical'},f.fetcher);
  await retrieveContext(f.env,{...options,topics:['elsewhere']},f.fetcher);
  await retrieveContext(f.env,{...options,to:'2025-01-01T00:00:00Z'},f.fetcher);
  await retrieveContext(f.env,{...options,as_of:'2026-01-02T00:00:00Z'},f.fetcher);
  assert.equal(f.calls.length,0);
  assert.equal(reserved(f),0);
});

test('allowlist binds both texts; partial approvals exclude unreviewed and conflicting rows',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const original=await retrieveContext(f.env,{query,limit:1,types:['preference']},f.fetcher);
  const target=f.texts.slice(0,2).find(s=>s!==original.matches[0].summary);
  assert(target);
  const env={...f.env,SEMANTIC_APPROVED_PAIRS:await pairDigest(query,target)};
  const opts={...options,types:['preference']} satisfies Parameters<typeof retrieveContext>[1];
  await retrieveContext(env,opts,f.fetcher);
  assert.deepEqual(f.calls.map(input=>input.contexts),[[{text:target}]]);
  f.sql.prepare("UPDATE personal_memory SET topic='craft-0',payload=json_set(payload,'$.topic','craft-0') WHERE topic='craft-1'").run();
  await retrieveContext(env,opts,f.fetcher);
  assert.equal(f.calls.length,1);
});

test('only scoped eligible summaries leave the retrieval boundary; one bounded attributed extra, no displacement',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const opts={...options,topics:['kiln']};
  const plain=await retrieveContext(f.env,{...opts,semantic_budget_bytes:0},f.fetcher);
  const r=await retrieveContext(f.env,opts,f.fetcher);
  assert.deepEqual(r.matches,plain.matches);assert.equal(r.matches.length,1);
  assert.equal(f.calls.length,1);const [input]=f.calls;
  assert.equal(input.contexts.length,2);
  assert.deepEqual(input,{query,top_k:1,contexts:input.contexts.map(c=>({text:c.text}))});
  assert(input.contexts.every(c=>f.events.includes(c.text)&&c.text!==r.matches[0].summary));
  assert('supplement' in r&&r.supplement&&r.semantic_lite);
  assert.equal(r.supplement.summary,input.contexts[0].text);
  assert.notEqual(r.supplement.source.path,r.matches[0].source.path);
  assert(Buffer.byteLength(JSON.stringify(r.supplement))<=opts.semantic_budget_bytes);
  assert.equal(r.semantic_lite.calls,1);assert.equal(r.semantic_lite.input_bytes,Buffer.byteLength(JSON.stringify(input)));
  assert(!JSON.stringify(r.semantic_lite).includes(query));
});

test('sensitive, expired, unmirrored and superseded rows never enter timeline inference',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const opts={...options,mode:'timeline',detail:'context'} satisfies Parameters<typeof retrieveContext>[1];
  await retrieveContext(f.env,opts,f.fetcher);
  assert.equal(f.calls.length,1);const before=f.calls[0].contexts.map(c=>c.text);
  assert(before.some(s=>f.texts.slice(0,2).includes(s)));
  assert(!before.includes(f.texts[2])&&!before.includes(f.texts[3]));
  assert(!JSON.stringify(f.calls).includes('private'));
  f.sql.prepare('UPDATE personal_memory SET vault_synced=0').run();
  f.sql.prepare("UPDATE shared_activity SET payload=json_set(payload,'$.supersedes','kiln_event_1') WHERE event_id='kiln_event_2'").run();
  await retrieveContext(f.env,opts,f.fetcher);
  for(const c of f.calls.slice(1).flatMap(i=>i.contexts))assert(!f.texts.includes(c.text)&&c.text!==f.events[1]);
});

test('quota errors, malformed ranks and low scores cannot break the original answer',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  let attempts=0;
  const plain=await retrieveContext(f.env,{query,limit:1},f.fetcher);
  for(const [status,reply] of new Map<string,unknown[]>([
    ['unavailable',[undefined]],['invalid_response',[{}, {response:[{id:99,score:1}]},{response:[{id:0,score:Infinity}]}]],
    ['low_score',[{response:[{id:0,score:0.02}]}]]]))for(const value of reply){
    const r=await retrieveContext({...f.env,AI:{async run(){attempts++;if(!value)throw Error('quota exceeded, private');return value}}},options,f.fetcher);
    assert.deepEqual(r.matches,plain.matches);assert(!('supplement' in r));
    assert('semantic_lite' in r&&r.semantic_lite?.status===status);
  }
  assert.equal(attempts,5);assert.equal(reserved(f),5);
});

test('timeout bounds even a non-cooperative binding and signals abort',async t=>{
  const f=await setup();t.after(()=>f.sql.close());let aborted=false;
  const r=await retrieveContext({...f.env,AI:{run(_model,_input,{signal}){
    signal.addEventListener('abort',()=>{aborted=true});return new Promise(()=>{});
  }}},options,f.fetcher);
  assert(aborted);assert('semantic_lite' in r&&r.semantic_lite?.status==='timeout');
  assert(!('supplement' in r));assert.equal(r.matches.length,1);
  assert.equal(reserved(f),1);
});

test('UTC day is shared, independent of query dates, and a failed final slot cannot be reused',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  f.sql.prepare("INSERT INTO semantic_daily_usage VALUES(date('now','-1 day'),500)").run();
  const yesterday=await retrieveContext(f.env,{...options,to:'2026-01-02T00:00:00Z'},f.fetcher);
  assert('supplement' in yesterday);assert.equal(reserved(f),1);
  f.sql.prepare("UPDATE semantic_daily_usage SET reserved=499 WHERE utc_day=date('now')").run();
  let attempts=0;
  const failing={...f.env,AI:{async run(){attempts++;throw Error('unavailable')}}};
  const last=await retrieveContext(failing,options,f.fetcher);
  assert('semantic_lite' in last&&last.semantic_lite?.status==='unavailable');
  const blocked=await retrieveContext(f.env,{...options,mode:'timeline'},f.fetcher);
  assert('semantic_lite' in blocked&&blocked.semantic_lite?.status==='daily_limit');
  assert.equal(blocked.semantic_lite.calls,0);assert.equal(attempts,1);
  assert.equal(f.calls.length,1);assert.equal(reserved(f),500);
});

test('missing quota table fails closed without losing lexical evidence',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const plain=await retrieveContext(f.env,{query,limit:1},f.fetcher);
  f.sql.exec('DROP TABLE semantic_daily_usage');
  const r=await retrieveContext(f.env,options,f.fetcher);
  assert('semantic_lite' in r&&r.semantic_lite?.status==='quota_unavailable');
  assert.deepEqual(r.matches,plain.matches);assert.equal(f.calls.length,0);
});

test('at most 20 summaries; oversized pairwise input is rejected before reservation',async t=>{
  const f=await setup();t.after(()=>f.sql.close());
  const insert=async (prefix:string)=>{
    const approved=[];
    for(let i=0;i<30;i++){
      const summary=query+prefix+i;
      await appendActivity(f.env,{project:'oven',project_name:'Oven',task_id:'sample-'+i,task_name:'sample',
        event_id:'oven_'+prefix.length+'_'+i+'_sample',occurred_at:when,agent:'test',session_ref:'test',
        evidence:'observed_action',kind:'result',status:'completed',summary,sources:['fixture']},f.fetcher);
      approved.push(await pairDigest(query,summary));
    }
    return {...f.env,SEMANTIC_APPROVED_PAIRS:approved.join(',')};
  };
  const opts={...options,topics:['oven'],limit:7,semantic_budget_bytes:2048};
  const long=await insert('瓷'.repeat(160));
  const blocked=await retrieveContext(long,opts,f.fetcher);
  assert('semantic_lite' in blocked&&blocked.semantic_lite?.status==='input_limit');
  assert.equal(reserved(f),0);assert.equal(f.calls.length,0);
  const short=await insert('短');
  await retrieveContext(short,opts,f.fetcher);
  assert.equal(f.calls[0].contexts.length,20);assert.equal(reserved(f),1);
});
