import { generatedMirrorSql } from './mirrors.js';
import { normalizeRecallText } from './recall-query.js';
import type { SearchEnv } from './search.js';

export const NOTES_FTS_NORMALIZER = 'v1.1-ascii-bigram-trigram';
export const NOTES_FTS_OVERFLOW_ATOM = 'zoverflow';

const MAX_ATOMS_BYTES = 900_000;
const MAX_WORD_LENGTH = 128;
const MAX_TRIGRAM_WORD_LENGTH = 64;
const MAX_LONG_WORD_TRIGRAMS = 256;
const MAX_LONG_WORD_SCAN = 4096;
const MAX_FTS_OR_ATOMS = 128;
const MAX_LITERAL_AND_ATOMS = 8;

export interface FtsCandidateToken {
  term: string;
  boundary: boolean;
  weight: number;
}

export function isMissingFtsTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such table:\s*notes_fts(?:_meta)?/i.test(message);
}

function isMissingFtsRowidColumnError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such column:\s*fts_rowid|has no column named\s*fts_rowid/i.test(message);
}

function extractAtoms(text: string, atoms: Set<string>): boolean {
  let overflow = false;
  for (const ch of text) {
    if (!/\s/.test(ch)) {
      atoms.add(`c${ch.codePointAt(0)!.toString(16)}`);
    }
  }
  for (const match of text.matchAll(/[\p{Script=Han}]+/gu)) {
    const chars = [...match[0]];
    for (let i = 0; i < chars.length - 1; i++) {
      atoms.add(`h${chars[i].codePointAt(0)!.toString(16)}z${chars[i + 1].codePointAt(0)!.toString(16)}`);
    }
  }
  for (const match of text.matchAll(/[a-z0-9]+/g)) {
    const word = match[0];
    if (word.length <= MAX_WORD_LENGTH) {
      atoms.add(`w${word}`);
    } else {
      overflow = true;
    }
    if (word.length >= 3) {
      if (word.length <= MAX_TRIGRAM_WORD_LENGTH) {
        for (let i = 0; i <= word.length - 3; i++) {
          atoms.add(`a${word.slice(i, i + 3)}`);
        }
      } else {
        let added = 0;
        const total = word.length - 2;
        const limit = Math.min(total, MAX_LONG_WORD_SCAN);
        let i = 0;
        for (; i < limit && added < MAX_LONG_WORD_TRIGRAMS; i++) {
          const atom = `a${word.slice(i, i + 3)}`;
          if (!atoms.has(atom)) {
            atoms.add(atom);
            added++;
          }
        }
        if (i < total) {
          overflow = true;
        }
      }
    }
  }
  return overflow;
}

export function noteAtoms(path: string, content: string): string {
  const raw = `${path}\n${content}`;
  const lowered = raw.toLowerCase();
  const normalized = normalizeRecallText(raw);
  const atoms = new Set<string>();

  let overflow = extractAtoms(lowered, atoms);
  // Preserve uppercase non-ASCII characters (e.g. fullwidth Latin, accented letters)
  // because SQLite lower() only folds ASCII A-Z on paths and empty lower_content rows.
  for (const ch of raw) {
    const cp = ch.codePointAt(0)!;
    if (cp > 0x7f && !/\s/.test(ch) && ch !== ch.toLowerCase()) {
      atoms.add(`c${cp.toString(16)}`);
    }
  }
  if (normalized !== lowered) {
    overflow = extractAtoms(normalized, atoms) || overflow;
  }

  // Reserve room for leading overflow sentinel so byte-budget truncation can never drop it.
  const maxBodyBytes = MAX_ATOMS_BYTES - (NOTES_FTS_OVERFLOW_ATOM.length + 1);
  const parts: string[] = [];
  let bytes = 0;
  let truncated = false;
  for (const atom of atoms) {
    const needed = parts.length === 0 ? atom.length : atom.length + 1;
    if (bytes + needed > maxBodyBytes) {
      truncated = true;
      break;
    }
    parts.push(atom);
    bytes += needed;
  }
  if (overflow || truncated) {
    parts.unshift(NOTES_FTS_OVERFLOW_ATOM);
  }
  return parts.join(' ');
}

function tokenSupersetAtom(token: FtsCandidateToken): string | null {
  const { term, boundary } = token;
  if (!term) return null;

  const hanRun = term.match(/[\p{Script=Han}]{2,}/u);
  if (hanRun) {
    const chars = [...hanRun[0]];
    return `h${chars[0].codePointAt(0)!.toString(16)}z${chars[1].codePointAt(0)!.toString(16)}`;
  }

  const hanChar = term.match(/[\p{Script=Han}]/u);
  if (hanChar) {
    return `c${hanChar[0].codePointAt(0)!.toString(16)}`;
  }

  if (boundary && /^[a-z0-9]+$/.test(term) && term.length <= MAX_WORD_LENGTH) {
    return `w${term}`;
  }

  for (const match of term.matchAll(/[a-z0-9]+/g)) {
    const run = match[0];
    if (run.length >= 3 && run.length <= MAX_TRIGRAM_WORD_LENGTH) {
      return `a${run.slice(0, 3)}`;
    }
  }

  // Non-ASCII letters/digits (e.g. fullwidth ASCII emitted by candidateTerms, accented Latin, Kana).
  for (const ch of term) {
    const cp = ch.codePointAt(0)!;
    if (cp > 0x7f && /[\p{L}\p{N}]/u.test(ch)) {
      return `c${cp.toString(16)}`;
    }
  }

  return null;
}

export function buildFtsMatch(tokens: ReadonlyArray<FtsCandidateToken>): string | null {
  if (!tokens.length) return null;
  const atoms = new Set<string>();
  for (const token of tokens) {
    const atom = tokenSupersetAtom(token);
    if (!atom) return null;
    atoms.add(atom);
    if (atoms.size > MAX_FTS_OR_ATOMS) return null;
  }
  if (!atoms.size) return null;
  const expr = [...atoms].map(atom => `"${atom}"`).join(' OR ');
  return `(${expr}) OR "${NOTES_FTS_OVERFLOW_ATOM}"`;
}

export function buildLiteralFtsMatch(query: string): string | null {
  if (!query) return null;
  const lower = query.toLowerCase();
  const atoms = new Set<string>();

  for (const match of lower.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const chars = [...match[0]];
    for (let i = 0; i < chars.length - 1 && atoms.size < MAX_LITERAL_AND_ATOMS; i++) {
      atoms.add(`h${chars[i].codePointAt(0)!.toString(16)}z${chars[i + 1].codePointAt(0)!.toString(16)}`);
    }
    if (atoms.size >= MAX_LITERAL_AND_ATOMS) break;
  }

  if (atoms.size < MAX_LITERAL_AND_ATOMS) {
    for (const match of lower.matchAll(/[a-z0-9]{3,}/g)) {
      const run = match[0];
      if (run.length > MAX_TRIGRAM_WORD_LENGTH) continue;
      const total = run.length - 2;
      const remaining = MAX_LITERAL_AND_ATOMS - atoms.size;
      if (remaining <= 0) break;
      if (total <= remaining) {
        for (let i = 0; i < total; i++) {
          atoms.add(`a${run.slice(i, i + 3)}`);
        }
      } else {
        for (let k = 0; k < remaining; k++) {
          const idx = remaining === 1 ? 0 : Math.floor((k * (total - 1)) / (remaining - 1));
          atoms.add(`a${run.slice(idx, idx + 3)}`);
        }
      }
      if (atoms.size >= MAX_LITERAL_AND_ATOMS) break;
    }
  }

  if (!atoms.size) return null;
  const expr = [...atoms].map(atom => `"${atom}"`).join(' AND ');
  return `(${expr}) OR "${NOTES_FTS_OVERFLOW_ATOM}"`;
}

async function runStatements(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  if (!statements.length) return;
  if (typeof db.batch === 'function') {
    await db.batch(statements);
    return;
  }
  for (const statement of statements) {
    await statement.run();
  }
}

export async function upsertNoteFts(
  db: D1Database,
  path: string,
  content: string,
  indexedAt: string,
): Promise<void> {
  const atoms = noteAtoms(path, content);
  try {
    const existing = await db.prepare('SELECT fts_rowid FROM notes_fts_meta WHERE path=?')
      .bind(path)
      .first<{ fts_rowid: number | null }>();
    const statements: D1PreparedStatement[] = [];
    if (existing) {
      if (existing.fts_rowid != null) {
        statements.push(db.prepare('DELETE FROM notes_fts WHERE rowid=?').bind(existing.fts_rowid));
      } else {
        statements.push(db.prepare('DELETE FROM notes_fts WHERE path=?').bind(path));
      }
    }
    statements.push(
      db.prepare('INSERT INTO notes_fts(path,atoms) VALUES(?,?)').bind(path, atoms),
      db.prepare(
        `INSERT INTO notes_fts_meta(path,indexed_at,normalizer,fts_rowid) VALUES(?,?,?,last_insert_rowid())
         ON CONFLICT(path) DO UPDATE SET indexed_at=excluded.indexed_at,normalizer=excluded.normalizer,fts_rowid=excluded.fts_rowid`,
      ).bind(path, indexedAt, NOTES_FTS_NORMALIZER),
    );
    await runStatements(db, statements);
  } catch (error) {
    if (isMissingFtsTableError(error)) return;
    if (isMissingFtsRowidColumnError(error)) {
      try {
        await runStatements(db, [
          db.prepare('DELETE FROM notes_fts WHERE path=?').bind(path),
          db.prepare('INSERT INTO notes_fts(path,atoms) VALUES(?,?)').bind(path, atoms),
          db.prepare(
            `INSERT INTO notes_fts_meta(path,indexed_at,normalizer) VALUES(?,?,?)
             ON CONFLICT(path) DO UPDATE SET indexed_at=excluded.indexed_at,normalizer=excluded.normalizer`,
          ).bind(path, indexedAt, NOTES_FTS_NORMALIZER),
        ]);
        return;
      } catch (fallbackError) {
        if (isMissingFtsTableError(fallbackError)) return;
        throw fallbackError;
      }
    }
    throw error;
  }
}

export async function deleteNoteFts(db: D1Database, path: string): Promise<void> {
  try {
    const existing = await db.prepare('SELECT fts_rowid FROM notes_fts_meta WHERE path=?')
      .bind(path)
      .first<{ fts_rowid: number | null }>();
    if (existing?.fts_rowid != null) {
      await runStatements(db, [
        db.prepare('DELETE FROM notes_fts WHERE rowid=?').bind(existing.fts_rowid),
        db.prepare('DELETE FROM notes_fts_meta WHERE path=?').bind(path),
      ]);
      return;
    }
    await runStatements(db, [
      db.prepare('DELETE FROM notes_fts WHERE path=?').bind(path),
      db.prepare('DELETE FROM notes_fts_meta WHERE path=?').bind(path),
    ]);
  } catch (error) {
    if (isMissingFtsTableError(error)) return;
    if (isMissingFtsRowidColumnError(error)) {
      try {
        await runStatements(db, [
          db.prepare('DELETE FROM notes_fts WHERE path=?').bind(path),
          db.prepare('DELETE FROM notes_fts_meta WHERE path=?').bind(path),
        ]);
        return;
      } catch (fallbackError) {
        if (isMissingFtsTableError(fallbackError)) return;
        throw fallbackError;
      }
    }
    throw error;
  }
}

export async function backfillNotesFtsBatch(
  env: SearchEnv,
  limit = 25,
): Promise<{ indexed: number; pruned: number }> {
  const db = env.SEARCH_DB;
  if (!db || env.ACCESS_MODE !== 'vault' || limit <= 0) {
    return { indexed: 0, pruned: 0 };
  }
  const batchLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  let indexed = 0;
  let pruned = 0;

  try {
    const orphanMirrorSql = generatedMirrorSql('m.path');
    const orphans = await db.prepare(
      `SELECT m.path FROM notes_fts_meta m
       LEFT JOIN notes n ON n.path = m.path
       WHERE n.path IS NULL OR ${orphanMirrorSql}
       ORDER BY m.path
       LIMIT ?`,
    ).bind(batchLimit).all<{ path: string }>();

    for (const row of orphans.results) {
      await deleteNoteFts(db, row.path);
      pruned++;
    }

    const noteMirrorSql = generatedMirrorSql('n.path');
    const pending = await db.prepare(
      `SELECT n.path, n.content, n.indexed_at FROM notes n
       LEFT JOIN notes_fts_meta m ON m.path = n.path
       WHERE NOT ${noteMirrorSql}
         AND (m.path IS NULL OR m.indexed_at <> n.indexed_at OR m.normalizer <> ?)
       ORDER BY n.path
       LIMIT ?`,
    ).bind(NOTES_FTS_NORMALIZER, batchLimit).all<{ path: string; content: string; indexed_at: string }>();

    for (const row of pending.results) {
      await upsertNoteFts(db, row.path, row.content, row.indexed_at);
      indexed++;
    }
  } catch (error) {
    if (isMissingFtsTableError(error)) {
      return { indexed: 0, pruned: 0 };
    }
    throw error;
  }

  return { indexed, pruned };
}
