import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GENERATED_MIRROR_DIRS,
  GENERATED_MIRROR_FILES,
  isGeneratedMirrorDir,
  isGeneratedMirrorPath,
  generatedMirrorSql,
} from '../src/mirrors.js';
import { syncIndex } from '../src/sync.js';
import { retrieveContext } from '../src/retrieval.js';
import { syncFixture, directory } from './sync-fixture.js';
import { fixture as activityFixture } from './activity-fixture.js';

function createVaultFetcher(files: Map<string, string>) {
  const requests: { method: string; path: string }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
    const method = init?.method || 'GET';
    const path = decodeURIComponent(new URL(rawUrl).pathname).replace(/^\/dav\/fixture\//, '');
    requests.push({ method, path });
    if (method === 'PROPFIND') {
      const prefix = path;
      const children = new Set<string>();
      for (const name of files.keys()) {
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        const slash = rest.indexOf('/');
        children.add(slash < 0 ? name : `${prefix}${rest.slice(0, slash + 1)}`);
      }
      const xml = [...children].sort().map(name => {
        const isDir = name.endsWith('/');
        const text = isDir ? undefined : files.get(name);
        return `<response><href>/dav/fixture/${encodeURI(name)}</href><propstat><status>HTTP/1.1 200 OK</status><prop><resourcetype>${isDir ? '<collection/>' : ''}</resourcetype><getetag>etag-1</getetag><getcontentlength>${text ? Buffer.byteLength(text) : 0}</getcontentlength></prop></propstat></response>`;
      }).join('');
      return new Response(`<multistatus xmlns="DAV:"><response><href>/dav/fixture/${encodeURI(prefix)}</href></response>${xml}</multistatus>`, { status: 207 });
    }
    const body = files.get(path);
    return body != null
      ? new Response(body, { headers: { etag: 'etag-1' } })
      : new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetcher, requests };
}

test('generated mirror helpers match all 6 mirror dirs and root file while preserving user notes under Agent共享', () => {
  assert.deepEqual(GENERATED_MIRROR_DIRS, [
    'Agent共享/活动记录',
    'Agent共享/个人记忆',
    'Agent共享/项目',
    'Agent共享/Chat Archive',
    'Agent共享/Episodes',
    'Agent共享/Evidence',
  ]);
  assert.deepEqual(GENERATED_MIRROR_FILES, ['Agent共享/最近动态.md']);

  for (const dir of GENERATED_MIRROR_DIRS) {
    assert.equal(isGeneratedMirrorDir(dir), true, dir);
    assert.equal(isGeneratedMirrorDir(`${dir}/`), true, `${dir}/`);
    assert.equal(isGeneratedMirrorDir(`${dir}/2026/01`), true, `${dir}/2026/01`);
    assert.equal(isGeneratedMirrorDir(`${dir}备份`), false, `${dir}备份 must not match`);
    assert.equal(isGeneratedMirrorPath(`${dir}/entry.md`), true, `${dir}/entry.md`);
    assert.equal(isGeneratedMirrorPath(`${dir}/2026/01/entry.md`), true, `${dir}/2026/01/entry.md`);
    assert.equal(isGeneratedMirrorPath(dir), false, `bare dir ${dir} is not a mirror file path`);
    assert.equal(isGeneratedMirrorPath(`${dir}.md`), false, `${dir}.md is a user note`);
    assert.equal(isGeneratedMirrorPath(`${dir}备份/entry.md`), false, `${dir}备份/entry.md is a user note`);
  }

  assert.equal(isGeneratedMirrorDir(''), false);
  assert.equal(isGeneratedMirrorDir('Agent共享'), false);
  assert.equal(isGeneratedMirrorDir('Agent共享/custom'), false);
  assert.equal(isGeneratedMirrorDir('Agent共享/episodes'), false);
  assert.equal(isGeneratedMirrorDir('Agent共享/chat archive'), false);
  assert.equal(isGeneratedMirrorDir('Agent共享/evidence'), false);
  assert.equal(isGeneratedMirrorDir('Agent共享/项目Backup'), false);
  assert.equal(isGeneratedMirrorDir('archive/Agent共享/活动记录'), false);

  assert.equal(isGeneratedMirrorPath('Agent共享/最近动态.md'), true);
  assert.equal(isGeneratedMirrorPath('Agent共享/最近动态.md.bak'), false);
  assert.equal(isGeneratedMirrorPath('Agent共享/custom.md'), false);
  assert.equal(isGeneratedMirrorPath('Agent共享/episodes/my-personal-note.md'), false);
  assert.equal(isGeneratedMirrorPath('Agent共享/chat archive/my-notes.md'), false);
  assert.equal(isGeneratedMirrorPath('Agent共享/evidence/my-note.md'), false);
  assert.equal(isGeneratedMirrorPath('Agent共享/项目Backup/x.md'), false);
  assert.equal(isGeneratedMirrorPath('Agent共享/我的笔记/summary.md'), false);
  assert.equal(isGeneratedMirrorPath('archive/Agent共享/最近动态.md'), false);

  assert.equal(
    generatedMirrorSql(),
    "(path='Agent共享/最近动态.md' OR instr(path, 'Agent共享/活动记录/')=1 OR instr(path, 'Agent共享/个人记忆/')=1 OR instr(path, 'Agent共享/项目/')=1 OR instr(path, 'Agent共享/Chat Archive/')=1 OR instr(path, 'Agent共享/Episodes/')=1 OR instr(path, 'Agent共享/Evidence/')=1)",
  );
  assert.equal(
    generatedMirrorSql('notes.path'),
    "(notes.path='Agent共享/最近动态.md' OR instr(notes.path, 'Agent共享/活动记录/')=1 OR instr(notes.path, 'Agent共享/个人记忆/')=1 OR instr(notes.path, 'Agent共享/项目/')=1 OR instr(notes.path, 'Agent共享/Chat Archive/')=1 OR instr(notes.path, 'Agent共享/Episodes/')=1 OR instr(notes.path, 'Agent共享/Evidence/')=1)",
  );
  assert.throws(() => generatedMirrorSql('path; DROP TABLE notes'), /Invalid SQL column/);

  const f = syncFixture();
  try {
    const samplePaths = [
      'Agent共享/最近动态.md',
      'Agent共享/活动记录/ev1.md',
      'Agent共享/个人记忆/主题/t1.md',
      'Agent共享/项目/p1.md',
      'Agent共享/Chat Archive/2026/01/c1.md',
      'Agent共享/Episodes/2026/01/ep1.md',
      'Agent共享/Evidence/2026/01/e1.md',
      'Agent共享/custom.md',
      'Agent共享/episodes/my-personal-note.md',
      'Agent共享/chat archive/my-notes.md',
      'Agent共享/evidence/my-note.md',
      'Agent共享/项目Backup/x.md',
      'Agent共享/项目.md',
      'Agent共享/活动记录备份/note.md',
      'notes/ordinary.md',
    ];
    for (const p of samplePaths) f.seed(p, 'synthetic');
    const kept = (f.sql.prepare(`SELECT path FROM notes WHERE NOT ${generatedMirrorSql('path')} ORDER BY path`).all() as { path: string }[])
      .map(r => r.path);
    assert.deepEqual(kept, samplePaths.filter(p => !isGeneratedMirrorPath(p)).sort());
    assert.ok(kept.includes('Agent共享/episodes/my-personal-note.md'), 'lowercase user folder must remain distinct from Agent共享/Episodes/');
  } finally {
    f.sql.close();
  }
});

test('syncIndex skips 800-file 活动记录 and all generated mirror dirs, prunes legacy mirrors, verifies deleted user notes, and keeps Agent共享/custom.md', async () => {
  const f = syncFixture();
  try {
    const files = new Map<string, string>();
    // 800 generated activity mirror files — would trigger WebDAV >=750 truncation if PROPFINDed.
    for (let i = 0; i < 800; i++) {
      files.set(`Agent共享/活动记录/ev-${String(i).padStart(3, '0')}.md`, `activity ${i}`);
    }
    files.set('Agent共享/最近动态.md', 'recent mirror');
    files.set('Agent共享/个人记忆/主题/topic-alpha.md', 'memory topic mirror');
    files.set('Agent共享/项目/project-alpha.md', 'project mirror');
    files.set('Agent共享/Chat Archive/2026/01/conv-001.md', 'chat archive mirror');
    files.set('Agent共享/Episodes/2026/01/ep-001.md', 'episode mirror');
    files.set('Agent共享/Evidence/2026/01/ev-001.md', 'evidence mirror');

    // User-authored notes, including inside Agent共享/ outside generated mirror dirs
    // and lowercase folder names that differ in case from generated mirror dirs.
    files.set('Agent共享/custom.md', 'Owner authored note under shared root');
    files.set('Agent共享/episodes/my-personal-note.md', 'Owner authored lowercase episodes folder note');
    files.set('Agent共享/user-notes/inside.md', 'Owner authored subfolder note');
    files.set('notes/alpha.md', 'Normal user note alpha');
    files.set('notes/beta.md', 'Normal user note beta');

    // Seed legacy mirror rows and a deleted user note into the index prior to scan.
    const legacyMirrors = [
      'Agent共享/最近动态.md',
      'Agent共享/活动记录/ev-000.md',
      'Agent共享/个人记忆/主题/topic-alpha.md',
      'Agent共享/项目/project-alpha.md',
      'Agent共享/Chat Archive/2026/01/conv-001.md',
      'Agent共享/Episodes/2026/01/ep-001.md',
      'Agent共享/Evidence/2026/01/ev-001.md',
    ];
    for (const p of legacyMirrors) f.seed(p, 'legacy mirror content');
    f.seed('notes/deleted-user.md', 'deleted user note');

    // If FTS tables exist in schema, also seed legacy mirror FTS rows to verify pruning.
    const hasFts = !!f.sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='notes_fts_meta'").get();
    if (hasFts) {
      for (const p of [...legacyMirrors, 'notes/deleted-user.md']) {
        f.sql.prepare('INSERT INTO notes_fts(path, atoms) VALUES(?, ?)').run(p, 'wlegacy');
        f.sql.prepare('INSERT INTO notes_fts_meta(path, indexed_at, normalizer) VALUES(?, ?, ?)').run(p, '2026-01-01T00:00:00Z', 'v1.1-ascii-bigram-trigram');
      }
    }

    const { fetcher, requests } = createVaultFetcher(files);
    for (let i = 0; i < 10; i++) {
      await syncIndex(f.env, fetcher);
      if (f.state().complete) break;
    }

    const state = f.state();
    assert.equal(state.complete, true);
    assert.deepEqual(state.skipped, []);
    assert.equal(state.truncatedDirCount, 0);
    assert.ok(f.sql.prepare("SELECT value FROM index_meta WHERE key='last_full_scan_at'").get(), 'last_full_scan_at must advance');

    // Verify ZERO PROPFIND requests entered any generated mirror directory.
    const propfindPaths = requests.filter(r => r.method === 'PROPFIND').map(r => r.path.replace(/\/$/, ''));
    for (const propPath of propfindPaths) {
      assert.equal(isGeneratedMirrorDir(propPath), false, `must never PROPFIND mirror dir: ${propPath}`);
    }
    assert.ok(propfindPaths.includes('Agent共享'), 'Agent共享 root must still be traversed for user notes');
    assert.ok(propfindPaths.includes('Agent共享/user-notes'), 'non-mirror child folder under Agent共享 must be traversed');

    // Verify ZERO GET requests were issued for any generated mirror path (neither scan nor verify).
    const getPaths = requests.filter(r => r.method === 'GET').map(r => r.path);
    for (const getPath of getPaths) {
      assert.equal(isGeneratedMirrorPath(getPath), false, `must never GET mirror path: ${getPath}`);
    }
    assert.ok(getPaths.includes('notes/deleted-user.md'), 'deleted user note must be verified via GET 404');
    assert.deepEqual(
      state.deletions.map((d: { path: string; reason: string }) => [d.path, d.reason]),
      [['notes/deleted-user.md', 'verified_note_404']],
    );

    // Verify final notes table contains ONLY user notes and ZERO legacy mirror rows.
    const indexedPaths = (f.sql.prepare('SELECT path FROM notes ORDER BY path').all() as { path: string }[]).map(r => r.path);
    assert.deepEqual(indexedPaths, [
      'Agent共享/custom.md',
      'Agent共享/episodes/my-personal-note.md',
      'Agent共享/user-notes/inside.md',
      'notes/alpha.md',
      'notes/beta.md',
    ]);

    if (hasFts) {
      const ftsMetaRows = f.sql.prepare('SELECT path, indexed_at FROM notes_fts_meta ORDER BY path').all() as { path: string; indexed_at: string }[];
      const noteRows = f.sql.prepare('SELECT path, indexed_at FROM notes ORDER BY path').all() as { path: string; indexed_at: string }[];
      assert.deepEqual(ftsMetaRows, noteRows, 'notes_fts_meta paths and indexed_at must match notes exactly after mirror pruning and sync');
      const ftsPaths = (f.sql.prepare('SELECT path FROM notes_fts ORDER BY path').all() as { path: string }[]).map(r => r.path);
      assert.deepEqual(ftsPaths, indexedPaths, 'notes_fts must prune legacy mirrors and deleted user notes and index current user notes');
    }
  } finally {
    f.sql.close();
  }
});

test('syncIndex handles pre-0009 DB without FTS tables when indexing, deleting, and pruning legacy mirrors', async () => {
  const f = syncFixture();
  try {
    f.sql.exec('DROP TABLE IF EXISTS notes_fts; DROP TABLE IF EXISTS notes_fts_meta;');
    f.seed('Agent共享/Chat Archive/2026/01/legacy.md', 'legacy mirror');
    f.seed('notes/deleted.md', 'deleted note');
    const files = new Map<string, string>([
      ['notes/fresh.md', 'Fresh note content'],
      ['Agent共享/custom.md', 'Custom user note'],
      ['Agent共享/最近动态.md', 'Generated recent view'],
    ]);
    const { fetcher } = createVaultFetcher(files);
    for (let i = 0; i < 5; i++) {
      await syncIndex(f.env, fetcher);
      if (f.state().complete) break;
    }
    assert.equal(f.state().complete, true);
    assert.ok(f.sql.prepare("SELECT value FROM index_meta WHERE key='last_full_scan_at'").get());
    const indexedPaths = (f.sql.prepare('SELECT path FROM notes ORDER BY path').all() as { path: string }[]).map(r => r.path);
    assert.deepEqual(indexedPaths, ['Agent共享/custom.md', 'notes/fresh.md']);
  } finally {
    f.sql.close();
  }
});

test('syncIndex strips legacy mirror items from in-flight sync_state without WebDAV requests and tracks truncatedDirCount on non-mirror dirs', async () => {
  // 1. In-flight scan state containing legacy mirror queue/pending/deferred items.
  const f1 = syncFixture();
  try {
    f1.sql.prepare("INSERT INTO index_meta VALUES('sync_state', ?)").run(JSON.stringify({
      generation: new Date().toISOString(),
      pruneSafe: true,
      scanVersion: 2,
      rootComplete: true,
      phase: 'scan',
      queue: [{ path: 'Agent共享/活动记录', offset: 200 }, { path: 'Agent共享/Chat Archive/2026', offset: 0 }],
      pending: [
        { path: 'Agent共享/最近动态.md', type: 'note', bytes: 10, lastModified: null },
        { path: 'Agent共享/Evidence/2026/01/e1.md', type: 'note', bytes: 10, lastModified: null },
        { path: 'notes/real.md', type: 'note', bytes: 10, lastModified: null },
      ],
      deferred: [
        { path: 'Agent共享/Episodes', offset: 0 },
        { path: 'Agent共享/个人记忆/主题/t.md', offset: 0, entry: { path: 'Agent共享/个人记忆/主题/t.md', type: 'note', bytes: 10, lastModified: null } },
      ],
      retries: {
        'Agent共享/Episodes': { attempts: 2, after: Date.now() + 3600_000, code: 'webdav_503' },
      },
      complete: false,
      skipped: [],
    }));
    const files = new Map([['notes/real.md', 'Real user note']]);
    const { fetcher, requests } = createVaultFetcher(files);
    await syncIndex(f1.env, fetcher);
    assert.equal(f1.state().complete, true);
    assert.deepEqual(requests, [{ method: 'GET', path: 'notes/real.md' }]);
    assert.equal((f1.sql.prepare("SELECT content FROM notes WHERE path='notes/real.md'").get() as { content: string }).content, 'Real user note');
  } finally {
    f1.sql.close();
  }

  // 2. In-flight verify state containing a legacy mirror path in sweepQueue.
  const f2 = syncFixture();
  try {
    f2.seed('Agent共享/Evidence/2026/01/ev-legacy.md', 'legacy');
    f2.seed('notes/gone.md', 'gone');
    f2.sql.prepare("INSERT INTO index_meta VALUES('sync_state', ?)").run(JSON.stringify({
      generation: new Date().toISOString(),
      pruneSafe: true,
      scanVersion: 2,
      rootComplete: true,
      phase: 'verify',
      queue: [],
      pending: [],
      deferred: [],
      retries: {},
      sweepQueue: [
        { path: 'Agent共享/Evidence/2026/01/ev-legacy.md' },
        { path: 'notes/gone.md' },
      ],
      complete: false,
      skipped: [],
    }));
    const { fetcher, requests } = createVaultFetcher(new Map());
    await syncIndex(f2.env, fetcher);
    assert.equal(f2.state().complete, true);
    assert.deepEqual(requests, [{ method: 'GET', path: 'notes/gone.md' }]);
    assert.equal(f2.sql.prepare("SELECT path FROM notes WHERE path='notes/gone.md'").get(), undefined);
    assert.equal(f2.sql.prepare("SELECT path FROM notes WHERE path='Agent共享/Evidence/2026/01/ev-legacy.md'").get(), undefined, 'legacy mirror pruned on clean verify completion');
  } finally {
    f2.sql.close();
  }

  // 3. Non-mirror truncated directory records truncatedDirCount and resets on next freshScan.
  const f3 = syncFixture();
  try {
    f3.seed('keep.md', 'keep');
    await syncIndex(f3.env, async () => directory(['keep.md'], [], 749));
    assert.equal(f3.state().complete, true);
    assert.equal(f3.state().truncatedDirCount, 1);
    assert.ok(f3.state().skipped.includes('[directory listing may be truncated]'));
    assert.equal(f3.sql.prepare("SELECT value FROM index_meta WHERE key='last_full_scan_at'").get(), undefined);

    // Expire nextScanAfter and run clean scan: truncatedDirCount resets to 0.
    const expired = f3.state();
    expired.nextScanAfter = 0;
    f3.sql.prepare("UPDATE index_meta SET value=? WHERE key='sync_state'").run(JSON.stringify(expired));
    await syncIndex(f3.env, async () => directory(['keep.md']));
    assert.equal(f3.state().complete, true);
    assert.equal(f3.state().truncatedDirCount, 0);
    assert.deepEqual(f3.state().skipped, []);
    assert.ok(f3.sql.prepare("SELECT value FROM index_meta WHERE key='last_full_scan_at'").get());
  } finally {
    f3.sql.close();
  }
});

test('retrieveContext does not leak Chat Archive, Episodes, Evidence, or other mirror rows into filename-discovery or live-source reads', async () => {
  const f = activityFixture();
  try {
    f.sql.prepare("INSERT INTO index_meta VALUES('root', 'fixture')").run();
    const seedNote = (path: string, text: string) => {
      f.sql.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,?,?)')
        .run(path, text, text.toLowerCase(), Buffer.byteLength(text), '2026-01-01T00:00:00Z', 'etag-1', '2026-01-01T00:00:00Z', 'gen-1');
    };

    // Seed all mirror categories with exact matching filenames & contents.
    const mirrorNotes = [
      'Agent共享/Chat Archive/2026/01/aurora-handbook.md',
      'Agent共享/Episodes/2026/01/aurora-handbook.md',
      'Agent共享/Evidence/2026/01/aurora-handbook.md',
      'Agent共享/活动记录/aurora-handbook.md',
      'Agent共享/个人记忆/主题/aurora-handbook.md',
      'Agent共享/项目/aurora-handbook.md',
      'Agent共享/最近动态.md',
    ];
    for (const p of mirrorNotes) {
      seedNote(p, `Mirror content mentioning aurora handbook 手册 (${p})`);
    }

    const fetchedPaths: string[] = [];
    const liveFetcher = (async (url: string | URL | Request) => {
      const rawUrl = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      const path = decodeURIComponent(new URL(rawUrl).pathname).replace(/^\/dav\/fixture\//, '');
      fetchedPaths.push(path);
      const row = f.sql.prepare('SELECT content FROM notes WHERE path=?').get(path) as { content: string } | undefined;
      return row ? new Response(row.content, { headers: { etag: 'live-etag' } }) : new Response(null, { status: 404 });
    }) as typeof fetch;

    // Case 1: Only mirror rows exist -> filename-discovery finds 0 candidates, 0 live reads, 0 matches!
    const mirrorsOnly = await retrieveContext(f.env, { query: 'aurora handbook 手册', limit: 5 }, liveFetcher);
    const discoveryOnly = mirrorsOnly.routing.steps.find(s => s.route === 'filename-discovery');
    assert.ok(discoveryOnly, 'filename-discovery step should run');
    assert.equal(discoveryOnly.matches, 0, 'generated mirrors must never appear in filename-discovery');
    assert.equal(fetchedPaths.length, 0, 'must never live-read generated mirror files');
    assert.equal(mirrorsOnly.routing.steps.filter(s => s.route === 'live-source').length, 0);
    assert.equal(mirrorsOnly.matches.length, 0, 'generated mirrors must never leak into retrieveContext matches');

    // Case 2: Add user-authored notes (including under Agent共享/ and lowercase Agent共享/episodes/)
    // -> ONLY user notes are discovered & live-read!
    seedNote('guides/aurora-handbook.md', 'Official aurora handbook 手册 checklist.');
    seedNote('Agent共享/aurora-handbook-custom.md', 'Owner custom aurora handbook 手册 draft.');
    seedNote('Agent共享/episodes/my-personal-note.md', 'Personal aurora handbook 手册 reflection.');

    const withUserNotes = await retrieveContext(f.env, { query: 'aurora handbook 手册', limit: 5 }, liveFetcher);
    const discoveryWithUser = withUserNotes.routing.steps.find(s => s.route === 'filename-discovery');
    assert.equal(discoveryWithUser?.matches, 2);
    const liveSteps = withUserNotes.routing.steps.filter(s => s.route === 'live-source').map(s => s.path);
    assert.equal(liveSteps.length, 2);
    assert.ok(liveSteps.includes('guides/aurora-handbook.md'));
    assert.ok(liveSteps.includes('Agent共享/aurora-handbook-custom.md'));
    assert.ok(withUserNotes.matches.some(h => h.source.path === 'Agent共享/episodes/my-personal-note.md'), 'lowercase Agent共享/episodes/ user note must remain recallable');
    for (const p of fetchedPaths) {
      assert.equal(isGeneratedMirrorPath(p), false, `live-source must never read mirror path: ${p}`);
    }
    for (const hit of withUserNotes.matches) {
      assert.equal(isGeneratedMirrorPath(hit.source.path), false, `match must never come from mirror path: ${hit.source.path}`);
    }
  } finally {
    f.sql.close();
  }
});
