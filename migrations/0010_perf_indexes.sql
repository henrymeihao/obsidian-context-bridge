-- Additive v1.1.2 performance index migration:
-- O(log N) FTS5 rowid maintenance, covering/composite note & vector indexes, and partial queue/backup/error indexes.
ALTER TABLE notes_fts_meta ADD COLUMN fts_rowid INTEGER;
CREATE INDEX IF NOT EXISTS notes_path_indexed_at ON notes(path, indexed_at);
CREATE INDEX IF NOT EXISTS semantic_vectors_vault_model ON semantic_vectors(vault, model, kind, topic, updated_at DESC);
CREATE INDEX IF NOT EXISTS document_ops_stale_backup ON document_operations(vault, created_at) WHERE verified = 1 AND backup IS NOT NULL;
CREATE INDEX IF NOT EXISTS chat_archive_captures_pending ON chat_archive_captures(vault) WHERE vault_synced = 0;
CREATE INDEX IF NOT EXISTS memory_views_errors ON memory_views(vault) WHERE sync_error IS NOT NULL;
