import { RE2JS } from 're2js';
import { z } from 'zod';
import { safeParts, type ReadEnv } from './read.js';
import { retryOnBusy } from './read-diagnostics.js';
import { generatedMirrorSql } from './mirrors.js';
import { buildLiteralFtsMatch, isMissingFtsTableError, NOTES_FTS_NORMALIZER } from './notes-fts.js';
import { sanitizeUntrustedText } from './sanitize.js';

const MAX_REGEX_SCAN_BYTES = 2 * 1024 * 1024;

export interface SearchEnv extends ReadEnv { SEARCH_DB?: D1Database }
export interface SearchOptions {
  query: string; path?: string; glob?: string; regex?: boolean; caseSensitive?: boolean;
  contextLines?: number; limit?: number; cursor?: string;
}
interface IndexedNote { path: string; content: string; indexed_at: string; modified: string | null; etag: string | null }
export function compileQuery(query: string, regex = false, caseSensitive = false) {
  if (!query || query.length > 500 || query.includes('\n') || query.includes('\r')) throw new Error('Note query must be a single-line string of 1–500 characters.');
  try {
    const pattern = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return RE2JS.compile(pattern, caseSensitive ? 0 : RE2JS.CASE_INSENSITIVE);
  } catch { throw new Error('Note regular expression is invalid or unsupported. Use RE2 syntax, without backreferences or lookaround.'); }
}
export function compileGlob(glob?: string) {
  if (!glob) return null;
  if (glob.length > 500 || glob.includes('\\') || glob.split('/').includes('..')) throw new Error('Note glob is invalid.');
  let pattern = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { i++; pattern += '(?:.*/)?'; } else pattern += '.*';
    } else if (c === '*') pattern += '[^/]*';
    else if (c === '?') pattern += '[^/]';
    else pattern += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return RE2JS.compile(pattern + '$');
}
export function sourceReference(path: string, startLine: number, endLine: number) {
  return { path, startLine, endLine, citation: `【${path}:L${startLine}${endLine === startLine ? '' : '-L' + endLine}】` };
}
export function findLines(note: IndexedNote, options: SearchOptions, afterLine = 0, maxHits = 50, compiledMatcher?: ReturnType<typeof compileQuery>) {
  const matcher = compiledMatcher ?? compileQuery(options.query, options.regex, options.caseSensitive);
  const lines = note.content.replace(/\r\n?/g, '\n').split('\n');
  const context = options.contextLines ?? 2;
  const hits = [];
  for (let i = afterLine; i < lines.length && hits.length < maxHits; i++) {
    if (!options.regex && !(options.caseSensitive ? lines[i].includes(options.query) : lines[i].toLowerCase().includes(options.query.toLowerCase()))) continue;
    const match = matcher.matcher(lines[i]);
    if (!match.find()) continue;
    const matchStart = match.start(), matchLength = match.end() - matchStart;
    const from = Math.max(0, i - context), to = Math.min(lines.length - 1, i + context);
    // Keep a bounded window around the actual match on unusually long lines.
    const begin = Math.max(0, matchStart - 300);
    const end = Math.min(lines[i].length, Math.max(begin + 1200, matchStart + Math.min(matchLength, 600)));
    hits.push({
      path: note.path, lineNumber: i + 1, column: matchStart + 1,
      text: sanitizeUntrustedText(lines[i].slice(begin, end)), textColumnStart: begin + 1, lineTruncated: begin > 0 || end < lines[i].length,
      context: lines.slice(from, to + 1).map((text, n) => ({ lineNumber: from + n + 1, text: sanitizeUntrustedText(from + n === i ? text.slice(begin, end) : text.slice(0, 500)) })),
      source: sourceReference(note.path, i + 1, i + 1), indexedAt: note.indexed_at, sourceModified: note.modified, etag: note.etag,
    });
  }
  return hits;
}
interface IndexCounts {
  notes: number;
  oldestIndexedAt: string | null;
  newestIndexedAt: string | null;
  searchableNotes: number;
  ftsIndexedNotes: number;
}
export async function indexStatus(env: SearchEnv) {
  if (!env.SEARCH_DB) throw new Error('Note full-text index is not configured.');
  const db = env.SEARCH_DB;
  const mirrorSql = generatedMirrorSql('notes.path');
  const loadCounts = async (): Promise<IndexCounts | null> => {
    try {
      return await db.prepare(
        `SELECT COUNT(*) AS notes, MIN(notes.indexed_at) AS oldestIndexedAt, MAX(notes.indexed_at) AS newestIndexedAt,
          COALESCE(SUM(CASE WHEN NOT ${mirrorSql} THEN 1 ELSE 0 END), 0) AS searchableNotes,
          COALESCE(SUM(CASE WHEN NOT ${mirrorSql} AND m.path IS NOT NULL AND m.indexed_at = notes.indexed_at AND m.normalizer = ? THEN 1 ELSE 0 END), 0) AS ftsIndexedNotes
          FROM notes LEFT JOIN notes_fts_meta m ON m.path = notes.path`,
      ).bind(NOTES_FTS_NORMALIZER).first<IndexCounts>();
    } catch (error) {
      if (!isMissingFtsTableError(error)) throw error;
      const fallback = await db.prepare(
        `SELECT COUNT(*) AS notes, MIN(indexed_at) AS oldestIndexedAt, MAX(indexed_at) AS newestIndexedAt,
          COALESCE(SUM(CASE WHEN NOT ${mirrorSql} THEN 1 ELSE 0 END), 0) AS searchableNotes
          FROM notes`,
      ).first<Omit<IndexCounts, 'ftsIndexedNotes'>>();
      return fallback ? { ...fallback, ftsIndexedNotes: 0 } : null;
    }
  };
  const [meta, counts] = await retryOnBusy(() => Promise.all([
    db.prepare('SELECT key,value FROM index_meta').all<{ key: string; value: string }>(),
    loadCounts(),
  ]));
  const values = Object.fromEntries(meta.results.map(r => [r.key, r.value]));
  const searchableNotes = Number(counts?.searchableNotes ?? 0);
  const ftsIndexedNotes = Number(counts?.ftsIndexedNotes ?? 0);
  const ftsReady = searchableNotes > 0 && ftsIndexedNotes === searchableNotes;
  return {
    notes: Number(counts?.notes ?? 0),
    oldestIndexedAt: counts?.oldestIndexedAt ?? null,
    newestIndexedAt: counts?.newestIndexedAt ?? null,
    searchableNotes,
    ftsIndexedNotes,
    ftsReady,
    observedAt: new Date().toISOString(),
    root: values.root,
    lastFullScanAt: values.last_full_scan_at || null,
    chat_archive_last_error: JSON.parse(values['chat_archive_last_error:'+env.WEBDAV_ROOT] || 'null'),
    episode_last_error: JSON.parse(values['episode_last_error:'+env.WEBDAV_ROOT] || 'null'),
    diagnostic: values.sync_diagnostic || null,
    initialSource: values.initial_source || null,
    sync: values.sync_state ? JSON.parse(values.sync_state) : null,
  };
}

const filenameCursor = z.object({
  signature: z.string(), path: z.string().min(1).max(2048),
});

export async function searchIndexedFilenames(env: SearchEnv, options: SearchOptions) {
  if (!env.SEARCH_DB || env.ACCESS_MODE !== 'vault') throw new Error('Note filename index is not configured; use mode=filename for live lookup.');
  const path = options.path || '', limit = options.limit ?? 30;
  safeParts(path, true);
  const matcher = compileQuery(options.query, options.regex, options.caseSensitive);
  const glob = compileGlob(options.glob);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Note search parameters are invalid.');
  const db = env.SEARCH_DB;
  const meta = await retryOnBusy(() => db.prepare("SELECT key,value FROM index_meta WHERE key IN ('root','last_full_scan_at')").all<{key: string; value: string}>());
  const values = Object.fromEntries(meta.results.map(row => [row.key, row.value]));
  if (values.root !== env.WEBDAV_ROOT) throw new Error('Note search index root does not match the permitted vault.');
  const signature = JSON.stringify(['filename_indexed', env.WEBDAV_ROOT, options.query, path, options.glob || '', !!options.regex, !!options.caseSensitive]);
  let afterPath = '';
  if (options.cursor) {
    try {
      if (options.cursor.length > 12000) throw new Error();
      const cursor = filenameCursor.parse(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(options.cursor), c => c.charCodeAt(0)))));
      safeParts(cursor.path);
      if (cursor.signature !== signature || (path && cursor.path !== path && !cursor.path.startsWith(path + '/'))) throw new Error();
      afterPath = cursor.path;
    } catch { throw new Error('Note filename index cursor is invalid; keep the same mode and search options.'); }
  }
  type FilenameRow = Pick<IndexedNote, 'path' | 'indexed_at' | 'modified' | 'etag'> & {bytes: number};
  const matches: {path: string; type: 'note'; bytes: number; lastModified: string | null; etag: string | null; indexedAt: string}[] = [];
  let scannedFiles = 0, exhausted = false;
  for (let batch = 0; batch < 10 && matches.length < limit; batch++) {
    const rows = await retryOnBusy(() => db.prepare(`SELECT path,bytes,modified,etag,indexed_at FROM notes
      WHERE path > ? AND (? = '' OR path = ? OR instr(path,?) = 1)
      ORDER BY path COLLATE BINARY LIMIT 100`).bind(afterPath, path, path, path + '/').all<FilenameRow>());
    for (const row of rows.results) {
      safeParts(row.path);
      afterPath = row.path; scannedFiles++;
      if (/\.md$/i.test(row.path) && (!glob || glob.test(row.path)) && matcher.test(row.path)) {
        matches.push({path: row.path, type: 'note', bytes: row.bytes, lastModified: row.modified, etag: row.etag, indexedAt: row.indexed_at});
      }
      if (matches.length === limit) break;
    }
    if (matches.length === limit) break;
    if (rows.results.length < 100) { exhausted = true; break; }
  }
  const continuation = exhausted ? null : new TextEncoder().encode(JSON.stringify({signature, path: afterPath}));
  return {query: options.query, mode: 'filename_indexed', matchType: 'filename-and-path', matches,
    nextCursor: continuation ? btoa(String.fromCharCode(...continuation)) : null, scannedFiles, directoriesRequested: 0,
    lastFullScanAt: values.last_full_scan_at || null,
    freshness: 'Indexed paths only; new, changed, oversized or unsuccessfully indexed files may be missing or stale. A completed cursor covers this index, not the live vault. Use mode=filename for live discovery and read_context to verify a file.',
  };
}
export async function searchContent(env: SearchEnv, options: SearchOptions) {
  if (!env.SEARCH_DB || env.ACCESS_MODE !== 'vault') throw new Error('Note full-text index is not configured.');
  const path = options.path || '';
  safeParts(path, true);
  const compiledMatcher = compileQuery(options.query, options.regex, options.caseSensitive);
  const glob = compileGlob(options.glob);
  const limit = options.limit ?? 30, contextLines = options.contextLines ?? 2;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(contextLines) || contextLines < 0 || contextLines > 5) throw new Error('Note search parameters are invalid.');
  const db = env.SEARCH_DB;
  const mirrorSql = generatedMirrorSql('notes.path');
  let root: string | null = null;
  let hasFts = false;
  try {
    const meta = await retryOnBusy(() =>
      db.prepare(`SELECT (SELECT value FROM index_meta WHERE key='root') AS root, EXISTS(SELECT 1 FROM "notes_fts_meta" WHERE normalizer=?) AS hasFts`)
        .bind(NOTES_FTS_NORMALIZER)
        .first<{ root: string | null; hasFts: number }>(),
    );
    root = meta?.root ?? null;
    hasFts = Boolean(meta?.hasFts);
  } catch (error) {
    if (!isMissingFtsTableError(error)) throw error;
    root = await retryOnBusy(() => db.prepare("SELECT value FROM index_meta WHERE key='root'").first<string>('value'));
  }
  if (root !== env.WEBDAV_ROOT) throw new Error('Note search index root does not match the permitted vault.');
  const literalFtsMatch = !options.regex && hasFts ? buildLiteralFtsMatch(options.query) : null;
  let ftsMatch: string | null = null;
  if (literalFtsMatch) {
    try {
      const coverage = await retryOnBusy(() =>
        db.prepare(
          `SELECT COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN m.path IS NOT NULL AND m.indexed_at = notes.indexed_at AND m.normalizer = ? THEN 1 ELSE 0 END), 0) AS indexed
            FROM notes LEFT JOIN notes_fts_meta m ON m.path = notes.path
            WHERE NOT ${mirrorSql}`,
        ).bind(NOTES_FTS_NORMALIZER).first<{ total: number; indexed: number }>(),
      );
      if (coverage && coverage.total > 0 && coverage.indexed === coverage.total) {
        ftsMatch = literalFtsMatch;
      }
    } catch (error) {
      if (!isMissingFtsTableError(error)) throw error;
    }
  }
  const signature = JSON.stringify([options.query, path, options.glob || '', !!options.regex, !!options.caseSensitive, contextLines]);
  let afterPath = '', afterLine = 0;
  if (options.cursor) {
    try {
      if (options.cursor.length > 12000) throw new Error();
      const cursor = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(options.cursor), c => c.charCodeAt(0))));
      if (cursor.signature !== signature || typeof cursor.path !== 'string' || !Number.isInteger(cursor.line) || cursor.line < 0) throw new Error();
      safeParts(cursor.path, true); afterPath = cursor.path; afterLine = cursor.line;
    } catch { throw new Error('Note search cursor is invalid.'); }
  }
  const hits: ReturnType<typeof findLines> = [];
  let scannedFiles = 0, scannedRegexBytes = 0, regexBudgetExhausted = false, exhausted = false, lastPath = afterPath, lastLine = afterLine;
  for (let batch = 0; batch < 20 && hits.length < limit && !regexBudgetExhausted; batch++) {
    const conditions = ['path >= ?', `NOT ${mirrorSql}`];
    const params: (string | number)[] = [afterPath];
    if (path) { conditions.push('(path = ? OR instr(path,?) = 1)'); params.push(path, path + '/'); }
    if (!options.regex) {
      if (ftsMatch) {
        conditions.push('path IN (SELECT path FROM notes_fts WHERE atoms MATCH ?)');
        params.push(ftsMatch);
      }
      conditions.push(`instr(${options.caseSensitive ? 'content' : 'lower_content'},?) > 0`);
      params.push(options.caseSensitive ? options.query : options.query.toLowerCase());
    }
    const rows = await retryOnBusy(() => db.prepare(`SELECT path,content,indexed_at,modified,etag FROM notes WHERE ${conditions.join(' AND ')} ORDER BY path COLLATE BINARY LIMIT 20`).bind(...params).all<IndexedNote>());
    if (!rows.results.length) { exhausted = true; break; }
    for (const note of rows.results) {
      scannedFiles++;
      if (!glob || glob.test(note.path)) {
        const matches = findLines(note, { ...options, contextLines }, note.path === afterPath ? afterLine : 0, limit - hits.length, compiledMatcher);
        hits.push(...matches);
        if (hits.length === limit) { lastPath = note.path; lastLine = matches.at(-1)!.lineNumber; break; }
      }
      lastPath = note.path; lastLine = note.content.replace(/\r\n?/g, '\n').split('\n').length;
      if (options.regex) {
        scannedRegexBytes += note.content.length;
        if (scannedRegexBytes >= MAX_REGEX_SCAN_BYTES) { regexBudgetExhausted = true; break; }
      }
    }
    if (hits.length === limit || regexBudgetExhausted) break;
    if (rows.results.length < 20) { exhausted = true; break; }
    afterPath = lastPath + '\u0001'; afterLine = 0;
  }
  const continuation = exhausted ? null : new TextEncoder().encode(JSON.stringify({ signature, path: lastPath, line: lastLine }));
  return { query: options.query, mode: 'content', regex: !!options.regex, caseSensitive: !!options.caseSensitive,
    matches: hits, nextCursor: continuation ? btoa(String.fromCharCode(...continuation)) : null, scannedFiles,
    freshness: 'Search uses an incrementally refreshed index; indexedAt is included on each hit. read_context reads the live WebDAV file.',
    citationInstruction: 'Cite factual claims using the returned source.citation. Separate quoted note content from your own inference.' };
}
