import { listDirectory, readNote, readNoteRaw, type Entry } from './read.js';
import { type SearchEnv } from './search.js';
import { isGeneratedMirrorDir, isGeneratedMirrorPath, generatedMirrorSql } from './mirrors.js';
import { upsertNoteFts, deleteNoteFts } from './notes-fts.js';
export interface SyncEnv extends SearchEnv {
  SYNC_INTERVAL_MINUTES?: string;
}
function syncIntervalMinutes(env: SyncEnv): number {
  const raw = env.SYNC_INTERVAL_MINUTES;
  if (raw == null || raw.trim() === '') return 10;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 10;
  return Math.min(60, Math.max(2, parsed));
}
interface SyncState {
 generation: string; queue: { path: string; offset: number }[]; pending: Entry[];
 complete: boolean; skipped: string[]; nextScanAfter?: number; lastError?: string;
 retries?: Record<string, { attempts: number; after: number; code: string }>;
 deferred?: { path: string; offset: number; entry?: Entry }[];
 checkpointAt?: string; lastProgressAt?: string;
 retiredDirectories?: number;
 truncatedDirCount?: number;
 // Only a traversal started at the root by this implementation may prune.
 pruneSafe?: boolean; rescanReason?: string;
 scanVersion?: number; rootComplete?: boolean; sweepBlocked?: boolean;
 phase?: 'scan' | 'verify'; sweepQueue?: {path:string;after?:number}[];
 deletions?: {path:string;reason:'verified_note_404';verifiedAt:string}[];
}
const MAX_SCAN_AGE_MS = 24 * 60 * 60 * 1000;
function freshScan(previous?: SyncState): SyncState {
  return {generation:new Date().toISOString(),queue:[{path:'',offset:0}],pending:[],complete:false,skipped:[],truncatedDirCount:0,pruneSafe:true,scanVersion:2,rootComplete:false,phase:'scan',retries:{},deferred:[],
    ...(previous?{rescanReason:'expired_or_untrusted_generation',retiredDirectories:previous.retiredDirectories,lastProgressAt:previous.lastProgressAt}:{})};
}
async function pruneLegacyMirrorRows(db: D1Database) {
  const mirrorWhere = generatedMirrorSql('path');
  const legacyNote = await db.prepare(`SELECT 1 FROM notes WHERE ${mirrorWhere} LIMIT 1`).first();
  if (legacyNote) {
    await db.prepare(`DELETE FROM notes WHERE ${mirrorWhere}`).run();
  }
  try {
    const legacyFtsMeta = await db.prepare(`SELECT 1 FROM notes_fts_meta WHERE ${mirrorWhere} LIMIT 1`).first();
    if (legacyNote || legacyFtsMeta) {
      await db.prepare(`DELETE FROM notes_fts WHERE ${mirrorWhere}`).run();
      await db.prepare(`DELETE FROM notes_fts_meta WHERE ${mirrorWhere}`).run();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/no such table/i.test(message)) throw error;
  }
}
const isoTime = (value:string|null|undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
export function syncErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const status = /^WebDAV read failed \((\d{3})\)\.$/.exec(message)?.[1];
  if (status) return `webdav_${status}`;
  if (error instanceof Error && /Timeout|Abort/.test(error.name)) return 'timeout';
  if (message === 'File changed during indexing') return 'source_changed';
  if (/^WebDAV returned /.test(message)) return 'directory_format';
  if (/^Note or directory exceeds/.test(message)) return 'response_size';
  return 'storage_or_network';
}
export async function syncIndex(env: SyncEnv, fetcher: typeof fetch = fetch) {
  const db = env.SEARCH_DB;
  if (!db || env.ACCESS_MODE !== 'vault') return;
  const now = Date.now();
  const fastMetaRows = await db.prepare("SELECT key,value FROM index_meta WHERE key IN ('root','sync_state','sync_diagnostic')").all<{ key: string; value: string }>();
  const fastMeta = Object.fromEntries(fastMetaRows.results.map(r => [r.key, r.value]));
  if (fastMeta.root === env.WEBDAV_ROOT && fastMeta.sync_diagnostic === undefined && fastMeta.sync_state) {
    try {
      const fastState = JSON.parse(fastMeta.sync_state) as SyncState;
      if (fastState.complete && fastState.nextScanAfter && now < fastState.nextScanAfter) return;
    } catch {}
  }
  const lease = String(now + 120000);
  const acquired = await db.prepare(`INSERT INTO index_meta(key,value) VALUES('sync_lock',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(index_meta.value AS INTEGER)<? RETURNING value`).bind(lease, now).first();
  if (!acquired) return;
  try { await runSync(env, fetcher); }
  finally { await db.prepare("DELETE FROM index_meta WHERE key='sync_lock' AND value=?").bind(lease).run(); }
}
async function runSync(env: SyncEnv, fetcher: typeof fetch) {
  const db = env.SEARCH_DB;
  if (!db || env.ACCESS_MODE !== 'vault') return;
  const metaRows = await db.prepare("SELECT key,value FROM index_meta WHERE key IN ('root','sync_state','sync_diagnostic')").all<{ key: string; value: string }>();
  const meta = Object.fromEntries(metaRows.results.map(r => [r.key, r.value]));
  if (meta.root !== env.WEBDAV_ROOT) {
    if (meta.sync_diagnostic !== 'root_mismatch') {
      await db.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('sync_diagnostic',?)").bind('root_mismatch').run();
    }
    return;
  }
  if (meta.sync_diagnostic !== undefined) {
    await db.prepare("DELETE FROM index_meta WHERE key='sync_diagnostic'").run();
  }
  const saved = meta.sync_state;
  let state: SyncState = saved ? JSON.parse(saved) : { generation: '', queue: [], pending: [], complete: true, skipped: [] };
  let isFresh = false;
  if (state.complete) {
    if (state.nextScanAfter && Date.now() < state.nextScanAfter) return;
    state = freshScan();
    isFresh = true;
  }
  let requests = 0;
  state.retries ??= {}; state.deferred ??= [];
  const snapshot = () => {
    const { checkpointAt: _checkpointAt, ...rest } = state;
    return JSON.stringify(rest);
  };
  let lastSnapshot = saved && !isFresh ? snapshot() : '';
  for (const item of [...state.deferred]) {
    if (item.entry ? isGeneratedMirrorPath(item.entry.path) : isGeneratedMirrorDir(item.path)) {
      state.deferred.splice(state.deferred.indexOf(item), 1);
      delete state.retries[item.path];
      continue;
    }
    if ((state.retries[item.path]?.after ?? 0) <= Date.now()) {
      if (item.entry) state.pending.push(item.entry); else state.queue.push({path:item.path,offset:item.offset});
      state.deferred.splice(state.deferred.indexOf(item),1);
    }
  }
  const checkpoint = async () => {
    const snap = snapshot();
    if (snap === lastSnapshot) return;
    state.checkpointAt = new Date().toISOString();
    await db.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('sync_state',?)").bind(JSON.stringify(state)).run();
    lastSnapshot = snap;
  };
  const deadline = Date.now() + 25000;
  const deleteVerifiedMissing = async (path:string) => {
    // No absence inference from a directory listing: this path just returned GET 404.
    const deleted=await db.prepare('DELETE FROM notes WHERE path=? AND seen_generation<>? RETURNING path').bind(path,state.generation).first<{path:string}>();
    if(deleted){
      await deleteNoteFts(db, path);
      (state.deletions??=[]).push({path,reason:'verified_note_404',verifiedAt:new Date().toISOString()});
    }
  };
  try {
    while (requests < 10 && Date.now() < deadline && (state.pending.length || state.queue.length || state.sweepQueue?.length)) {
      if (state.phase==='verify') {
        const age=Date.now()-Date.parse(state.generation);
        if(state.scanVersion!==2 || !state.pruneSafe || !state.rootComplete || state.sweepBlocked || state.skipped.length || !Number.isFinite(age) || age<0 || age>MAX_SCAN_AGE_MS) {
          state=freshScan(state);await checkpoint();break;
        }
        for (let i = state.sweepQueue!.length - 1; i >= 0; i--) {
          if (isGeneratedMirrorPath(state.sweepQueue![i].path)) {
            delete state.retries[state.sweepQueue![i].path];
            state.sweepQueue!.splice(i, 1);
          }
        }
        if (!state.sweepQueue!.length) break;
        const index=state.sweepQueue!.findIndex(item=>!item.after||item.after<=Date.now());
        if(index<0)break;
        const item=state.sweepQueue![index];
        requests++;
        try {
          await readNote(env,item.path,fetcher,{length:1});
          // Still exists: preserve its indexed content; the next scan can refresh it.
          state.sweepQueue!.splice(index,1);delete state.retries[item.path];
        } catch(error) {
          const code=syncErrorCode(error);
          if(code==='webdav_404') {await deleteVerifiedMissing(item.path);state.sweepQueue!.splice(index,1);delete state.retries[item.path];}
          else {
            const attempts=(state.retries[item.path]?.attempts??0)+1;
            item.after=Date.now()+Math.min(3600000,30000*2**Math.min(attempts-1,7));
            state.retries[item.path]={attempts,after:item.after,code};state.lastError=code;
          }
        }
        await checkpoint();continue;
      }
      const workPath = state.pending[0]?.path ?? state.queue[0].path;
      try {
      if (state.pending.length) {
        const entry = state.pending[0];
        if (isGeneratedMirrorPath(entry.path)) {
          state.pending.shift();
          delete state.retries[entry.path];
          continue;
        }
        requests++;
        try {
          // Two copies (original and folded) must fit in one D1 row.
          // Read the entire file in one bounded GET instead of re-downloading per 30k-char page.
          if (entry.bytes != null && entry.bytes > 500 * 1024) throw new Error('Index size limit');
          let note: Awaited<ReturnType<typeof readNoteRaw>>;
          try {
            note = await readNoteRaw(env, entry.path, fetcher, 500 * 1024);
          } catch (readError) {
            if (readError instanceof Error && readError.message.startsWith('Note or directory exceeds')) {
              throw new Error('Index size limit');
            }
            throw readError;
          }
          const content = note.text;
          const byteLength = new TextEncoder().encode(content).length;
          if (byteLength > 500 * 1024) throw new Error('Index size limit');
          const indexedAt = new Date().toISOString();
          await db.prepare(`INSERT INTO notes(path,content,lower_content,bytes,modified,etag,indexed_at,seen_generation) VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(path) DO UPDATE SET content=excluded.content,lower_content=excluded.lower_content,bytes=excluded.bytes,modified=excluded.modified,etag=excluded.etag,indexed_at=excluded.indexed_at,seen_generation=excluded.seen_generation`)
            .bind(entry.path, content, content.toLowerCase(), byteLength, isoTime(note.lastModified || entry.lastModified), note.etag || entry.etag || null, indexedAt, state.generation).run();
          await upsertNoteFts(db, entry.path, content, indexedAt);
          state.pending.shift();
          delete state.retries[entry.path]; state.lastProgressAt = new Date().toISOString();
        } catch (error) {
          if (error instanceof Error && (error.message === 'Index size limit' || /WebDAV read failed \(404\)/.test(error.message))) {
            state.skipped.push(entry.path);
            state.pending.shift();
            // Oversized is not evidence of deletion. Only an independent GET 404
            // permits precise removal, including during an interrupted old scan.
            if(syncErrorCode(error)==='webdav_404')await deleteVerifiedMissing(entry.path);
          } else throw error;
        }
        await checkpoint(); continue;
      }
      const current = state.queue[0];
      if (isGeneratedMirrorDir(current.path)) {
        state.queue.shift();
        delete state.retries[current.path];
        continue;
      }
      requests++;
      const page = await listDirectory(env, current.path, current.offset, 200, fetcher);
      if (page.serverMayHaveMore) {
        if (current.offset === 0 || !state.truncatedDirCount) state.truncatedDirCount = (state.truncatedDirCount ?? 0) + 1;
        if (!state.skipped.includes('[directory listing may be truncated]')) state.skipped.push('[directory listing may be truncated]');
      }
      if(current.path==='' && page.nextOffset==null)state.rootComplete=true;
      const entries = page.entries.filter(e => e.type === 'note' && !isGeneratedMirrorPath(e.path));
      const old = entries.length ? await db.prepare('SELECT path,bytes,modified,etag FROM notes WHERE path IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(entries.map(e => e.path))).all<{ path: string; bytes: number; modified: string | null; etag: string | null }>() : { results: [] };
      const map = new Map(old.results.map(r => [r.path, r]));
      const unchanged: { path: string; etag: string | null; modified:string|null }[] = [];
      for (const entry of entries) {
        const previous = map.get(entry.path);
        const same = previous && (previous.etag && entry.etag ? previous.etag === entry.etag
          : previous.bytes === entry.bytes && previous.modified && entry.lastModified && Math.floor(Date.parse(previous.modified) / 1000) === Math.floor(Date.parse(entry.lastModified) / 1000));
        if (same) unchanged.push({ path: entry.path, etag: entry.etag || previous.etag, modified:isoTime(entry.lastModified||previous.modified) });
        else state.pending.push(entry);
      }
      if (unchanged.length) await db.prepare(`UPDATE notes
        SET seen_generation = ?,
            etag = COALESCE(json_extract(j.value, '$.etag'), notes.etag),
            modified = COALESCE(json_extract(j.value, '$.modified'), notes.modified)
        FROM json_each(?) AS j
        WHERE notes.path = json_extract(j.value, '$.path')`).bind(state.generation, JSON.stringify(unchanged)).run();
      for (const entry of page.entries) if (entry.type === 'directory' && !isGeneratedMirrorDir(entry.path)) state.queue.push({ path: entry.path, offset: 0 });
      if (page.nextOffset == null) state.queue.shift(); else current.offset = page.nextOffset;
      delete state.retries[workPath]; state.lastProgressAt = new Date().toISOString();
      } catch (error) {
        const previous = state.retries[workPath]?.attempts ?? 0;
        const code = syncErrorCode(error);
        state.sweepBlocked=true;
        if(code==='webdav_404' && workPath!=='' && !state.pending.length) {
          // A queued folder may have been renamed/deleted since the earlier listing.
          // Root 404 is never interpreted as an empty vault.
          state.queue.shift(); delete state.retries[workPath];
          state.retiredDirectories=(state.retiredDirectories??0)+1;
          state.lastProgressAt=new Date().toISOString(); await checkpoint(); continue;
        }
        state.retries[workPath] = {attempts:previous+1,after:Date.now()+Math.min(3600000,30000*2**Math.min(previous,7)),code};
        state.lastError = code;
        if (state.pending.length && state.pending[0].path === workPath) state.deferred.push({path:workPath,offset:0,entry:state.pending.shift()!});
        else state.deferred.push(state.queue.shift()!);
      }
      await checkpoint();
    }
    if (!state.deferred?.length && !state.sweepQueue?.length) delete state.lastError;
    if (!state.queue.length && !state.pending.length && !state.deferred?.length && !state.sweepQueue?.length) {
      const age = Date.now() - Date.parse(state.generation);
      if (!state.pruneSafe || state.scanVersion!==2 || !Number.isFinite(age) || age < 0 || age > MAX_SCAN_AGE_MS) {
        // Preserve indexed content and completed updates from an old/interrupted scan.
        // Queue a new root traversal for the next invocation; never loop here or
        // advance last_full_scan_at using stale directory evidence.
        state = freshScan(state);
      } else {
        const eligible=state.rootComplete && !state.sweepBlocked && !state.skipped.length;
        if(eligible && state.phase!=='verify') {
          const candidates=await db.prepare(`SELECT path FROM notes WHERE seen_generation<>? AND NOT ${generatedMirrorSql('path')} ORDER BY path`).bind(state.generation).all<{path:string}>();
          state.phase='verify';state.sweepQueue=candidates.results.map(r=>({path:r.path}));
        }
        if(!state.sweepQueue?.length) {
          // No global DELETE: every removed index row has its own live GET 404.
          if(eligible){
            await pruneLegacyMirrorRows(db);
            await db.prepare("INSERT OR REPLACE INTO index_meta(key,value) VALUES('last_full_scan_at',?)").bind(new Date().toISOString()).run();
          }
          state.complete = true;
          state.nextScanAfter = Date.now() + syncIntervalMinutes(env) * 60000;
        }
      }
    }
  } catch (error) {
    // Retain the work item and retry later. Do not persist credentials or upstream response bodies.
    state.lastError = syncErrorCode(error);
    state.sweepBlocked=true;
  }
  await checkpoint();
}
