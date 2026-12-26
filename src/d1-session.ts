export type SessionMode = 'read' | 'write';

export interface SessionEnv {
  SEARCH_DB?: D1Database;
  WEBDAV_ROOT: string;
  D1_READ_SESSIONS?: string;
}

interface BookmarkEntry {
  bookmark: string;
  expiresAt: number;
}

export const BOOKMARK_TTL_MS = 15_000;
const MAX_BOOKMARKS = 32;

const recentBookmarks = new Map<string, BookmarkEntry>();

export function resetSessionBookmarks(): void {
  recentBookmarks.clear();
}

export function supportsD1Sessions(db: D1Database | undefined): boolean {
  if (!db) return false;
  const candidate = db as unknown as { withSession?: unknown; getBookmark?: unknown };
  return typeof candidate.withSession === 'function' || typeof candidate.getBookmark === 'function';
}

function recordBookmark(vault: string, bookmark: string, now: number): void {
  for (const [key, entry] of recentBookmarks) {
    if (entry.expiresAt <= now) recentBookmarks.delete(key);
  }
  if (recentBookmarks.has(vault)) {
    recentBookmarks.delete(vault);
  } else if (recentBookmarks.size >= MAX_BOOKMARKS) {
    const oldest = recentBookmarks.keys().next().value;
    if (oldest !== undefined) recentBookmarks.delete(oldest);
  }
  recentBookmarks.set(vault, { bookmark, expiresAt: now + BOOKMARK_TTL_MS });
}

function lookupBookmark(vault: string, now: number): string | undefined {
  const entry = recentBookmarks.get(vault);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    recentBookmarks.delete(vault);
    return undefined;
  }
  return entry.bookmark;
}

export function createSessionEnv<T extends SessionEnv>(
  env: T,
  mode: SessionMode,
): { env: T; finish: () => void } {
  const db = env.SEARCH_DB;
  if (
    !db
    || env.D1_READ_SESSIONS === 'disabled'
    || typeof (db as unknown as { withSession?: unknown }).withSession !== 'function'
  ) {
    return { env, finish: () => {} };
  }
  const now = Date.now();
  const constraint = mode === 'write'
    ? 'first-primary'
    : (lookupBookmark(env.WEBDAV_ROOT, now) ?? 'first-unconstrained');
  const session = db.withSession(constraint);
  return {
    env: { ...env, SEARCH_DB: session as unknown as D1Database },
    finish: () => {
      if (mode !== 'write') return;
      try {
        const bookmark = session.getBookmark();
        if (typeof bookmark === 'string' && bookmark.length > 0) {
          recordBookmark(env.WEBDAV_ROOT, bookmark, Date.now());
        }
      } catch {
        // Never allow bookmark capture failure to mask handler results.
      }
    },
  };
}

export async function withD1Session<T extends SessionEnv, R>(
  env: T,
  mode: SessionMode,
  action: (sessionEnv: T) => Promise<R>,
): Promise<R> {
  const { env: sessionEnv, finish } = createSessionEnv(env, mode);
  try {
    return await action(sessionEnv);
  } finally {
    finish();
  }
}
