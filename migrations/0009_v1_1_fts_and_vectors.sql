-- Additive v1.1.0 migration: FTS5 note prefilter and multilingual semantic vector store.
CREATE TABLE IF NOT EXISTS notes_fts_meta (
 path TEXT PRIMARY KEY,
 indexed_at TEXT NOT NULL,
 normalizer TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
 path UNINDEXED,
 atoms,
 tokenize='ascii'
);
CREATE TABLE IF NOT EXISTS semantic_vectors (
 vault TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('memory','activity','episode')),
 record_id TEXT NOT NULL,
 topic TEXT NOT NULL,
 record_type TEXT NOT NULL,
 text_hash TEXT NOT NULL,
 model TEXT NOT NULL,
 dims INTEGER NOT NULL,
 vector BLOB NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(vault, kind, record_id)
);
CREATE INDEX IF NOT EXISTS semantic_vectors_vault_kind ON semantic_vectors(vault, kind, topic);
