import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './activity-fixture.js';
import {
  CHAT_ARCHIVE_SCOPE,
  EPISODE_SCOPE,
  captureChatArchive,
  captureEpisode,
  captureExperience,
  recallEpisodes,
  syncChatArchive,
  syncEpisodes,
} from '../src/chat-archive.js';
import { recallMemory } from '../src/recall.js';
// @ts-expect-error The existing workerd test fixture is intentionally JavaScript.
import { workerdFixture } from './workerd-fixture.mjs';

const source = {
  platform: 'chatgpt',
  client: 'synthetic-test-client',
  agent: 'test-agent',
  conversation_id: 'conversation_synthetic_20261223',
  source_uri: 'https://example.test/conversations/synthetic',
  source_window: 'Selected visible messages 1-3',
  capture_boundary: 'selected_messages' as const,
};
const messages = [
  { message_id: 'msg_synthetic_user_1', role: 'user' as const, occurred_at: '2026-12-23T10:00:00+08:00', content: '我在考虑报名陶艺课，想知道周末是否还有名额。', source_locator: 'message 1' },
  { message_id: 'msg_synthetic_assistant_1', role: 'assistant' as const, occurred_at: '2026-12-23T10:01:00+08:00', content: '可以先核对课程时间和费用，再决定是否报名。', source_locator: 'message 2' },
  { message_id: 'msg_synthetic_user_2', role: 'user' as const, occurred_at: '2026-12-23T10:02:00+08:00', content: '我还没有决定，只是想先比较信息。', source_locator: 'message 3' },
];
const evidence = [
  { evidence_id: 'ev_synthetic_user_1', source: { platform: 'chatgpt', agent: 'test-agent', conversation_id: source.conversation_id, message_id: messages[0].message_id, message_range: 'message 1' }, occurred_at: messages[0].occurred_at, evidence_type: 'user_statement' as const, content: messages[0].content, confidence: 'explicit' as const },
  { evidence_id: 'ev_synthetic_assistant_1', source: { platform: 'chatgpt', agent: 'test-agent', conversation_id: source.conversation_id, message_id: messages[1].message_id, message_range: 'message 2' }, occurred_at: messages[1].occurred_at, evidence_type: 'assistant_proposal' as const, content: messages[1].content, confidence: 'observed' as const },
  { evidence_id: 'ev_synthetic_user_2', source: { platform: 'chatgpt', agent: 'test-agent', conversation_id: source.conversation_id, message_id: messages[2].message_id, message_range: 'message 3' }, occurred_at: messages[2].occurred_at, evidence_type: 'user_statement' as const, content: messages[2].content, confidence: 'explicit' as const },
];
const episode = {
  episode_id: 'ep_synthetic_pottery_1',
  title: '比较陶艺课后再决定',
  period: { start: '2026-12-23', end: '2026-12-23' },
  status: 'ongoing' as const,
  context: '用户在比较陶艺课信息，尚未决定报名。',
  events: ['查看课程信息', '询问周末名额'],
  thoughts: ['先比较时间和费用'],
  emotions: ['好奇'],
  decisions: [{ text: '暂不把比较信息当成报名决定', status: 'decided_unconfirmed' as const, evidence_refs: ['ev_synthetic_user_2'] }],
  open_questions: ['周末是否还有名额？'],
  changes: ['从好奇转为先比较信息'],
  evidence_refs: evidence.map(item => item.evidence_id),
  tags: ['pottery', 'decision'],
};

test('authorized Chat Archive preserves roles/source/time/content and exact retries', async () => {
  const f = fixture();
  const input = { capture_id: 'cap_synthetic_archive_1', source, messages };
  const first = await captureChatArchive(f.env, input, [CHAT_ARCHIVE_SCOPE], f.fetcher);
  assert.equal(first.status, 'recorded');
  assert.equal(first.vault_synced, true);
  assert.equal(first.message_count, 3);
  assert.equal(f.files.size, 3);
  const firstPuts = f.puts;
  const retry = await captureChatArchive(f.env, input, [CHAT_ARCHIVE_SCOPE], f.fetcher);
  assert.equal(retry.deduplicated, true);
  assert.equal(retry.vault_synced, true);
  assert.equal(f.puts, firstPuts);
  const archive = [...f.files.values()].map(item => item.text).join('\n');
  assert.match(archive, /role: user/);
  assert.match(archive, /role: assistant/);
  assert.match(archive, /我还没有决定，只是想先比较信息/);
  assert.match(archive, /capture_boundary: selected_messages/);
  await assert.rejects(() => captureChatArchive(f.env, { ...input, messages: [{ ...messages[0], content: 'tampered' }] }, [CHAT_ARCHIVE_SCOPE], f.fetcher), /different content/);
  f.fail = true;
  const incremental = await captureChatArchive(f.env, { capture_id: 'cap_synthetic_archive_2', source, messages: [{ ...messages[0], message_id: 'msg_synthetic_user_3', content: '补充：我会先询问名额。' }] }, [CHAT_ARCHIVE_SCOPE], f.fetcher);
  assert.equal(incremental.status, 'pending_vault_sync');
  assert.equal(incremental.vault_synced, false);
  f.fail = false;
  f.sql.prepare('UPDATE chat_archive_messages SET retry_after=0').run();
  await syncChatArchive(f.env, f.fetcher);
  assert.equal(f.files.size, 4);
});

test('Episode extraction allows zero or multiple results and keeps attribution', async () => {
  const f = fixture();
  const meaninglessSource = { ...source, conversation_id: 'conversation_synthetic_meaningless' };
  const empty = await captureExperience(f.env, { archive: { capture_id: 'cap_synthetic_meaningless', source: meaninglessSource, messages: [{ ...messages[1], message_id: 'msg_synthetic_meaningless_1', content: '好的。' }] }, episodes: [] }, [CHAT_ARCHIVE_SCOPE, EPISODE_SCOPE], f.fetcher);
  assert.equal(empty.extracted, 0);
  const meaningful = await captureExperience(f.env, {
    archive: { capture_id: 'cap_synthetic_meaningful', source, messages },
    episodes: [{ capture_id: 'cap_synthetic_episode_1', revision: 1, evidence, episode }],
  }, [CHAT_ARCHIVE_SCOPE, EPISODE_SCOPE], f.fetcher);
  assert.equal(meaningful.extracted, 1);
  assert.equal(meaningful.episodes[0].vault_synced, true);
  assert.equal(meaningful.episodes[0].deduplicated, false);
  const recalled = await recallEpisodes(f.env, { query: '陶艺课', topic: 'pottery', mode: 'current', limit: 10 });
  assert.equal(recalled.matches.length, 1);
  assert.equal(recalled.matches[0].episode_id, episode.episode_id);
  assert.equal(recalled.matches[0].evidence[0].evidence_type, 'user_statement');
  assert.equal(recalled.matches[0].evidence[1].evidence_type, 'assistant_proposal');
  assert.match(recalled.matches[0].evidence[0].content, /报名陶艺课/);
  assert.match(recalled.coverage, /unseen chats/);
  const memoryRecall = await recallMemory(f.env, { query: '陶艺课', mode: 'current', detail: 'summary', limit: 10 });
  assert.ok(memoryRecall.matches.some((match: any) => match.kind === 'episode' && match.id.startsWith(episode.episode_id)));
  const retry = await captureEpisode(f.env, { capture_id: 'cap_synthetic_episode_1', revision: 1, evidence, episode }, [EPISODE_SCOPE], f.fetcher);
  assert.equal(retry.deduplicated, true);
});

test('write scopes are isolated and recall busy is not converted to a false empty result', async () => {
  const f = fixture();
  await assert.rejects(() => captureChatArchive(f.env, { capture_id: 'cap_synthetic_scope_1', source, messages }, [], f.fetcher), /insufficient_scope/);
  await assert.rejects(() => captureEpisode(f.env, { capture_id: 'cap_synthetic_scope_2', revision: 1, evidence, episode }, [CHAT_ARCHIVE_SCOPE], f.fetcher), /insufficient_scope/);
  const busyEnv = { ...f.env, SEARCH_DB: { prepare() { throw new Error('D1_ERROR: database is locked'); } } as unknown as D1Database };
  await assert.rejects(() => recallEpisodes(busyEnv, { query: '陶艺课', limit: 5 }), /database is locked/);
});

test('MCP tools expose the authorized end-to-end capture and recall path', async () => {
  const files = new Map<string, string>();
  const f = await workerdFixture(async (request: Request) => {
    const path = decodeURIComponent(new URL(request.url).pathname).replace('/dav/fixture/', '');
    if (request.method === 'MKCOL') return new Response(null, { status: 201 });
    if (request.method === 'PUT') { files.set(path, await request.text()); return new Response(null, { status: 201 }); }
    return files.has(path) ? new Response(files.get(path), { headers: { etag: 'fixture-etag' } }) : new Response(null, { status: 404 });
  }, { scopes: ['context:read', CHAT_ARCHIVE_SCOPE, EPISODE_SCOPE] });
  try {
  const captured = await f.tool('capture_experience', {
    archive: { capture_id: 'cap_synthetic_mcp_1', source, messages },
    episodes: [{ capture_id: 'cap_synthetic_mcp_ep_1', revision: 1, evidence, episode }],
  });
  const captureResult = captured;
  assert.equal(captureResult.archive.vault_synced, true);
  const repeated=await f.tool('capture_chat_archive',{capture_id:'cap_overlap_sdk',source,messages:messages.slice(1)});
  assert.equal(repeated.vault_synced,true);
  assert.deepEqual(repeated.paths,captureResult.archive.paths.slice(1));
  const conflict=[{...messages[0],message_id:'msg_should_rollback'},{...messages[1],role:'user'}];
  await assert.rejects(f.tool('capture_chat_archive',{capture_id:'cap_conflict',source,messages:conflict}),/different content/);
  assert.equal((await f.db.prepare('SELECT count(*) AS n FROM chat_archive_messages').first()).n,3);
  assert.equal((await f.db.prepare('SELECT count(*) AS n FROM chat_archive_captures').first()).n,2);
  assert.equal((await f.tool('recall_episodes',{query:'unrelated'})).matches.length,0);
  assert.equal((await f.tool('recall_episodes',{query:'陶艺课',topic:'other'})).matches.length,0);
  const recalled = await f.tool('recall_episodes', { query: '陶艺课', topic: 'pottery', limit: 5 });
  assert.equal(recalled.matches[0].episode_id, episode.episode_id);
  const evidenceOnly=await f.tool('recall_episodes',{query:'我还没有决定，只是想先比较信息',topic:'pottery'});
  assert.equal(evidenceOnly.matches[0].episode_id,episode.episode_id);
  assert.equal(evidenceOnly.candidate_truncated,false);
  const browsed=await f.tool('recall_episodes',{from:'2026-12-01',to:'2026-12-31',detail:'summary',limit:20});
  assert.equal(browsed.query,null);
  assert.equal(browsed.detail,'summary');
  assert.equal(browsed.matches.length,1);
  assert.equal(browsed.matches[0].episode_id,episode.episode_id);
  assert.equal(browsed.matches[0].evidence_count,evidence.length);
  assert.equal('evidence' in browsed.matches[0],false);
  assert.equal(browsed.next_offset,null);
  } finally { await f.dispose(); }
});

const scopes = [CHAT_ARCHIVE_SCOPE, EPISODE_SCOPE];
test('overlapping windows reuse immutable messages, reject conflicts atomically and track shared retries', async () => {
  const f = fixture();
  const save = (capture_id:string, batch:typeof messages) => captureChatArchive(f.env, {
    capture_id, source:{ ...source, source_window:capture_id }, messages:batch,
  }, scopes, f.fetcher);
  f.fail = true;
  await save('window_01', [messages[0]]);
  const overlap = await save('window_02', messages.slice(0,2));
  assert.equal(overlap.message_count,2);
  assert.equal(overlap.vault_synced,false);
  await assert.rejects(save('window_03',[messages[2],{...messages[0],content:'changed'}]), /different content/);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM chat_archive_captures').get()?.n,2);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM chat_archive_messages').get()?.n,2);
  f.fail=false;
  f.sql.exec('UPDATE chat_archive_messages SET retry_after=0');
  await syncChatArchive(f.env,f.fetcher);
  assert.equal(f.sql.prepare('SELECT sum(vault_synced) n FROM chat_archive_captures').get()?.n,2);
  const duplicate=await save('window_03',[messages[0]]);
  assert.equal(duplicate.vault_synced,true);
  assert.deepEqual(duplicate.paths,[overlap.paths[0]]);
  const mixed=await save('window_04',messages);
  assert.equal(mixed.paths.length,3);
  assert.equal(f.puts,3);
  assert.equal((await save('window_04',messages)).deduplicated,true);
});

test('literal episode query filters narrative/evidence, and omitting query browses by time range, status, detail and pagination', async () => {
  const f=fixture();
  await captureEpisode(f.env,{capture_id:'cap_episode_01',episode,evidence},scopes,f.fetcher);
  const count=async(query:string,topic?:string)=>(await recallEpisodes(f.env,{query,topic})).matches.length;
  assert.equal(await count('完全无关'),0);
  assert.equal(await count('陶艺课'),1);
  assert.equal(await count('陶艺课','POTTERY'),1);
  assert.equal(await count('陶艺课','other'),0);
  assert.equal(await count('pottery','other'),0);
  assert.equal(await count('不相干','pottery'),0);
  assert.equal(await count('DECISION'),1);
  assert.equal(await count('%'),0);
  // Empty/whitespace query is still rejected; omit query explicitly to browse.
  await assert.rejects(() => recallEpisodes(f.env, { query: '   ' }));
  await assert.rejects(() => recallEpisodes(f.env, { from: '2026-02-30' }));
  await assert.rejects(() => recallEpisodes(f.env, { from: '2026-12-25', to: '2026-12-20' }));

  const secondEp = {
    ...episode,
    episode_id: 'ep_synthetic_run_2',
    title: '傍晚慢跑体验',
    period: { start: '2026-12-26', end: '2026-12-26' },
    status: 'resolved' as const,
    tags: ['running', 'health'],
  };
  const thirdEp = {
    ...episode,
    episode_id: 'ep_synthetic_nov_3',
    title: '十一月阅读计划',
    period: { start: '2026-11-15', end: '2026-11-15' },
    status: 'dormant' as const,
    tags: ['reading'],
  };
  await captureEpisode(f.env, { capture_id: 'cap_episode_02', episode: secondEp, evidence }, scopes, f.fetcher);
  await captureEpisode(f.env, { capture_id: 'cap_episode_03', episode: thirdEp, evidence }, scopes, f.fetcher);
  await captureEpisode(f.env, { capture_id: 'cap_episode_02_r2', revision: 2, episode: { ...secondEp, title: '傍晚慢跑体验更新' }, evidence }, scopes, f.fetcher);

  // Queryless chronological listing across December only (YYYY-MM-DD bounds).
  const dec = await recallEpisodes(f.env, { from: '2026-12-01', to: '2026-12-31', detail: 'summary' });
  assert.equal(dec.query, null);
  assert.equal(dec.detail, 'summary');
  assert.deepEqual(dec.matches.map((m: any) => m.episode_id), ['ep_synthetic_run_2', 'ep_synthetic_pottery_1']);
  assert.equal(dec.matches[0].revision, 2);
  assert.equal(dec.matches[0].evidence_count, evidence.length);
  assert.equal('evidence' in dec.matches[0], false);
  assert.equal(dec.next_offset, null);

  // ISO-8601 datetime bounds remain supported alongside status filter.
  const ongoing = await recallEpisodes(f.env, { from: '2026-12-01T00:00:00Z', to: '2026-12-31T23:59:59Z', status: 'ongoing' });
  assert.deepEqual(ongoing.matches.map((m: any) => m.episode_id), ['ep_synthetic_pottery_1']);
  assert.equal(ongoing.matches[0].evidence.length, evidence.length);

  // Pagination across all current episodes.
  const page1 = await recallEpisodes(f.env, { detail: 'summary', limit: 2, offset: 0 });
  assert.deepEqual(page1.matches.map((m: any) => m.episode_id), ['ep_synthetic_run_2', 'ep_synthetic_pottery_1']);
  assert.equal(page1.candidate_truncated, true);
  assert.equal(page1.next_offset, 2);
  const page2 = await recallEpisodes(f.env, { detail: 'summary', limit: 2, offset: 2 });
  assert.deepEqual(page2.matches.map((m: any) => m.episode_id), ['ep_synthetic_nov_3']);
  assert.equal(page2.candidate_truncated, false);
  assert.equal(page2.next_offset, null);

  // Timeline mode without query lists all revisions.
  const timeline = await recallEpisodes(f.env, { from: '2026-12-26', to: '2026-12-26', mode: 'timeline', detail: 'summary' });
  assert.deepEqual(timeline.matches.map((m: any) => m.revision), [2, 1]);
});

test('Episode Recall finds Evidence-only literal content without matching source metadata or mixing topic filters', async () => {
  const f=fixture();
  await captureEpisode(f.env,{capture_id:'cap_evidence_lookup',episode,evidence},scopes,f.fetcher);
  const query='我还没有决定，只是想先比较信息';
  const found=await recallEpisodes(f.env,{query,topic:'pottery'});
  assert.equal(found.matches.length,1);
  assert.equal(found.matches[0].evidence[2].content,messages[2].content);
  assert.equal(found.candidate_truncated,false);
  assert.equal((await recallEpisodes(f.env,{query,topic:'other'})).matches.length,0);
  assert.equal((await recallEpisodes(f.env,{query:source.conversation_id})).matches.length,0);
  const matches=await recallMemory(f.env,{query,limit:10});
  assert.ok(matches.matches.some(hit=>hit.kind==='episode'&&hit.id===episode.episode_id+':r1'));
  const focused=await recallMemory(f.env,{query,focus:['完全无关的对象'],limit:10});
  assert.ok(!focused.matches.some(hit=>hit.kind==='episode'));
  const focusedEvidence=await recallMemory(f.env,{query,focus:['只是想先比较信息'],limit:10});
  assert.ok(focusedEvidence.matches.some(hit=>hit.kind==='episode'));
  await captureEpisode(f.env,{capture_id:'cap_evidence_lookup_r2',revision:2,episode,evidence},scopes,f.fetcher);
  const page=await recallEpisodes(f.env,{query,mode:'timeline',limit:1});
  assert.equal(page.matches[0].revision,2);
  assert.equal(page.candidate_truncated,true);
  const history=await recallMemory(f.env,{query,mode:'timeline',limit:10});
  assert.deepEqual(history.matches.filter(hit=>hit.kind==='episode').map(hit=>hit.revision).sort(),[1,2]);
});

test('revision order is monotonic, historical retries and shared Evidence stay immutable',async()=>{
  const f=fixture();
  const save=(revision:number,title=episode.title)=>captureEpisode(f.env,{capture_id:'cap_revision_'+revision,revision,episode:{...episode,title},evidence},scopes,f.fetcher);
  const first=await save(1);
  const original=f.files.get(first.evidence_paths[0])?.text;
  await new Promise(resolve=>setTimeout(resolve,5));
  const third=await save(3,'新修订');
  await assert.rejects(save(2),/revision/);
  assert.equal(third.vault_synced,true);
  await assert.rejects(captureEpisode(f.env,{capture_id:'cap_another',revision:1,episode,evidence},scopes,f.fetcher),/revision/);
  assert.equal((await save(1)).deduplicated,true);
  await assert.rejects(save(3,'不同正文'),/different content/);
  assert.equal(f.files.get(first.evidence_paths[0])?.text,original);
  assert.deepEqual((await recallEpisodes(f.env,{query:'陶艺课',mode:'timeline'})).matches.map(m=>m.revision),[3,1]);
  assert.deepEqual((await recallEpisodes(f.env,{query:'陶艺课'})).matches.map(m=>m.revision),[3]);
});

test('source-window drift preserves original Evidence and recovers legacy pending revisions',async()=>{
  const f=fixture();
  const initial=evidence.map(item=>({...item,source:{...item.source,source_window:'original visible window'}}));
  const first=await captureEpisode(f.env,{capture_id:'cap_window_first',episode,evidence:initial},scopes,f.fetcher);
  const original=f.files.get(first.evidence_paths[0])?.text;
  const extra={...initial[2],evidence_id:'ev_synthetic_extra_1',content:'我想再比较一天。'};
  const revised={...episode,evidence_refs:[...episode.evidence_refs,extra.evidence_id]};
  const drift=[...initial.map((item,i)=>i===0?{...item,source:{...item.source,source_window:'later summary of window'}}:item),extra];
  // Simulate a row durably queued by the previous Worker, without writing personal data.
  f.fail=true;
  const second=await captureEpisode(f.env,{capture_id:'cap_window_second',revision:2,episode:revised,evidence:drift},scopes,f.fetcher);
  assert.equal(second.vault_synced,false);
  f.fail=false;
  f.sql.exec('UPDATE episode_records SET retry_after=0');
  await syncEpisodes(f.env,f.fetcher);
  assert.equal(f.files.get(first.evidence_paths[0])?.text,original);
  assert.ok(f.files.has(second.path));
  assert.ok(f.files.has(second.evidence_paths[3]));
  const recalled=await recallEpisodes(f.env,{query:'陶艺课'});
  assert.equal(recalled.matches[0].vault_synced,true);
  assert.equal(recalled.matches[0].evidence[0].source.source_window,'original visible window');
  assert.equal(JSON.parse(String(f.sql.prepare('SELECT evidence_payload FROM episode_records WHERE revision=2').get()?.evidence_payload))[0].source.source_window,'later summary of window');
  const third=await captureEpisode(f.env,{capture_id:'cap_window_third',revision:3,episode:revised,evidence:drift},scopes,f.fetcher);
  assert.equal(third.vault_synced,true);
  assert.equal((await captureEpisode(f.env,{capture_id:'cap_window_third',revision:3,episode:revised,evidence:drift},scopes,f.fetcher)).deduplicated,true);
  const changed=drift.map((item,i)=>i===0?{...item,content:'different statement'}:item);
  await assert.rejects(captureEpisode(f.env,{capture_id:'cap_window_fourth',revision:4,episode:revised,evidence:changed},scopes,f.fetcher),/Evidence conflict/);
  const alteredSource=drift.map((item,i)=>i===0?{...item,source:{...item.source,agent:'another-agent'}}:item);
  await assert.rejects(captureEpisode(f.env,{capture_id:'cap_window_source_conflict',revision:4,episode:revised,evidence:alteredSource},scopes,f.fetcher),/Evidence conflict/);
  assert.equal(f.sql.prepare('SELECT count(*) n FROM episode_records').get()?.n,3);
  assert.equal(f.files.get(first.evidence_paths[0])?.text,original);
});

test('archive paths distinguish long IDs, punctuation and case on a case-insensitive vault', async()=>{
  const f=fixture();
  const prefix='a'.repeat(81);
  for (const [i,conversation_id] of [prefix+'甲',prefix+'乙','a/b','a:b'].entries()) {
    const saved=await captureChatArchive(f.env,{capture_id:'long_cap_'+i,source:{...source,conversation_id},
      messages:['A','a'].map(s=>({...messages[0],message_id:prefix+s}))},scopes,f.fetcher);
    assert.equal(saved.vault_synced,true);
  }
  assert.equal(new Set([...f.files.keys()].map(p=>p.toLowerCase())).size,8);
});

test('cron reports both queue failures without data leakage and clears each after recovery',async()=>{
  let down=true;
  const files=new Map<string,string>();
  const f=await workerdFixture(async(request:Request)=>{
    if(down)return new Response(null,{status:503});
    if(request.method==='MKCOL')return new Response(null,{status:201});
    if(request.method==='PUT'){files.set(request.url,await request.text());return new Response(null,{status:201});}
    return files.has(request.url)?new Response(files.get(request.url)):new Response(null,{status:404});
  },{scopes:['context:read',...scopes]});
  try {
    await f.tool('capture_experience',{archive:{capture_id:'failed_cap',source,messages},episodes:[{capture_id:'cap_failed_ep',episode,evidence}]});
    await f.invoke('/cron');
    const status=await f.tool('context_index_status',{});
    assert.equal(status.chat_archive_last_error?.code,'background_retry');
    assert.equal(status.episode_last_error?.code,'background_retry');
    assert.ok(!JSON.stringify(status).includes(messages[0].content));
    down=false;
    await f.db.exec('UPDATE chat_archive_messages SET retry_after=0; UPDATE episode_records SET retry_after=0;');
    await f.invoke('/cron');
    const clean=await f.tool('context_index_status',{});
    assert.equal(clean.chat_archive_last_error,null);
    assert.equal(clean.episode_last_error,null);
  } finally {await f.dispose();}
});

test('0007 applies twice on a pre-archive Workerd database without changing existing data',async()=>{
  const {readFileSync}=await import('node:fs');
  const f=await workerdFixture(async()=>{throw new Error('unexpected outbound request');});
  try {
    const schema=async()=> (await f.db.prepare("SELECT type,name,sql FROM sqlite_master WHERE tbl_name IN ('chat_archive_captures','chat_archive_messages','episode_records') AND name <> 'chat_archive_captures_pending' ORDER BY name").all()).results.map((row:any)=>[row.type,row.name,row.sql?.replace(/\s+/g,' ')]);
    const expected=await schema();
    assert.ok(expected.length>=7);
    await f.db.exec('DROP TABLE chat_archive_messages; DROP TABLE chat_archive_captures; DROP TABLE episode_records;');
    const prior=await f.db.prepare('SELECT * FROM index_meta ORDER BY key').all();
    const migration=readFileSync(new URL('../migrations/0007_chat_archive_episode.sql',import.meta.url),'utf8')
      .split('\n').filter(line=>!line.trimStart().startsWith('--')).join(' ');
    await f.db.exec(migration);
    assert.deepEqual(await schema(),expected);
    await f.db.exec(migration);
    assert.deepEqual(await schema(),expected);
    assert.deepEqual((await f.db.prepare('SELECT * FROM index_meta ORDER BY key').all()).results,prior.results);
    assert.deepEqual((await f.tool('recall_episodes',{query:'nothing'})).matches,[]);
  } finally { await f.dispose(); }
});
