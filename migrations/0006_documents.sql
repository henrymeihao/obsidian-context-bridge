CREATE TABLE IF NOT EXISTS document_operations (
 vault TEXT NOT NULL, op TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
 payload TEXT NOT NULL, prior_etag TEXT NOT NULL, backup TEXT, result_hash TEXT NOT NULL,
 verified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 PRIMARY KEY(vault,op)
);
