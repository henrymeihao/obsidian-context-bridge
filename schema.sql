CREATE TABLE IF NOT EXISTS notes (
 path TEXT PRIMARY KEY, content TEXT NOT NULL, lower_content TEXT NOT NULL,
 bytes INTEGER NOT NULL, modified TEXT, etag TEXT, indexed_at TEXT NOT NULL,
 seen_generation TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS notes_path_indexed_at ON notes(path, indexed_at);
CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Additive migration: existing notes, index and OAuth grants are unchanged.
CREATE TABLE IF NOT EXISTS shared_activity (
 vault TEXT NOT NULL,
 event_id TEXT NOT NULL,
 payload TEXT NOT NULL,
 fingerprint TEXT NOT NULL,
 project TEXT NOT NULL,
 task_id TEXT NOT NULL,
 occurred_at TEXT NOT NULL,
 recorded_at TEXT NOT NULL,
 vault_synced INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (vault,event_id)
);
CREATE INDEX IF NOT EXISTS shared_activity_recent ON shared_activity(vault,occurred_at DESC,event_id DESC);
CREATE INDEX IF NOT EXISTS shared_activity_project ON shared_activity(vault,project,occurred_at DESC,event_id DESC);
CREATE INDEX IF NOT EXISTS shared_activity_supersedes ON shared_activity(vault, CAST(json_extract(payload, '$.supersedes') AS TEXT), occurred_at) WHERE json_extract(payload, '$.supersedes') IS NOT NULL;
CREATE INDEX IF NOT EXISTS shared_activity_task_evidence ON shared_activity(vault, project, task_id, occurred_at DESC, event_id DESC) WHERE json_extract(payload, '$.evidence') IN ('user_statement', 'observed_action');
CREATE INDEX IF NOT EXISTS shared_activity_pending ON shared_activity(vault, recorded_at, event_id) WHERE vault_synced = 0;

-- Additive only; no changes to Activity, notes or existing OAuth grants.
CREATE TABLE IF NOT EXISTS personal_memory (
 vault TEXT NOT NULL, memory_id TEXT NOT NULL, topic TEXT NOT NULL, type TEXT NOT NULL,
 payload TEXT NOT NULL, fingerprint TEXT NOT NULL, dedup_key TEXT NOT NULL,
 supersedes TEXT, revision INTEGER NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL,
 vault_synced INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
 retry_after INTEGER NOT NULL DEFAULT 0, sync_error TEXT,
 PRIMARY KEY(vault,memory_id), UNIQUE(vault,dedup_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS memory_revision_parent ON personal_memory(vault,supersedes) WHERE supersedes IS NOT NULL;
CREATE INDEX IF NOT EXISTS memory_topic ON personal_memory(vault,topic,type,occurred_at);
CREATE INDEX IF NOT EXISTS memory_queue ON personal_memory(vault,vault_synced,retry_after);
CREATE TABLE IF NOT EXISTS memory_views (
 vault TEXT NOT NULL, topic TEXT NOT NULL, content TEXT NOT NULL, sync_error TEXT,
 PRIMARY KEY(vault,topic)
);
CREATE INDEX IF NOT EXISTS memory_views_errors ON memory_views(vault) WHERE sync_error IS NOT NULL;

-- Additive only; no changes to notes, Activity, Memory or existing OAuth grants.
-- Reports of questions whose record exists but was not returned. Never read by recall or indexing.
-- The recall_ table prefix is reserved for the derived recall index.
CREATE TABLE IF NOT EXISTS missed_recalls (
 vault TEXT NOT NULL, miss_id TEXT NOT NULL, payload TEXT NOT NULL, fingerprint TEXT NOT NULL,
 returned TEXT, reported_at TEXT NOT NULL,
 PRIMARY KEY(vault,miss_id)
);

-- One shared counter per UTC day. No vault identifiers or request data.
CREATE TABLE IF NOT EXISTS semantic_daily_usage (
 utc_day TEXT PRIMARY KEY NOT NULL,
 reserved INTEGER NOT NULL CHECK(typeof(reserved)='integer' AND reserved BETWEEN 1 AND 500)
);

CREATE TABLE IF NOT EXISTS working_context (
 vault TEXT NOT NULL, owner TEXT NOT NULL, project TEXT NOT NULL, task_id TEXT NOT NULL,
 event_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 deny INTEGER NOT NULL CHECK(deny BETWEEN 0 AND 15),
 paused INTEGER NOT NULL CHECK(paused IN (0,1)),
 touched INTEGER NOT NULL, expires INTEGER NOT NULL,
 PRIMARY KEY(vault,owner,project,task_id)
);

CREATE TABLE IF NOT EXISTS document_operations (
 vault TEXT NOT NULL, op TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL,
 payload TEXT NOT NULL, prior_etag TEXT NOT NULL, backup TEXT, result_hash TEXT NOT NULL,
 verified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT (unixepoch()),
 PRIMARY KEY(vault,op)
);
CREATE INDEX IF NOT EXISTS document_ops_stale_backup ON document_operations(vault, created_at) WHERE verified = 1 AND backup IS NOT NULL;

-- Additive only; raw Chat Archive and derived Episode records have independent queues.
CREATE TABLE IF NOT EXISTS chat_archive_captures (
 vault TEXT NOT NULL, capture_id TEXT NOT NULL, payload TEXT NOT NULL, fingerprint TEXT NOT NULL,
 conversation_id TEXT NOT NULL, message_count INTEGER NOT NULL, recorded_at TEXT NOT NULL,
 vault_synced INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
 retry_after INTEGER NOT NULL DEFAULT 0, sync_error TEXT,
 PRIMARY KEY(vault,capture_id)
);
CREATE INDEX IF NOT EXISTS chat_archive_captures_pending ON chat_archive_captures(vault) WHERE vault_synced = 0;
CREATE TABLE IF NOT EXISTS chat_archive_messages (
 vault TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL,
 capture_id TEXT NOT NULL, payload TEXT NOT NULL, fingerprint TEXT NOT NULL,
 occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, vault_synced INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0, retry_after INTEGER NOT NULL DEFAULT 0, sync_error TEXT,
 PRIMARY KEY(vault,conversation_id,message_id)
);
CREATE INDEX IF NOT EXISTS chat_archive_queue ON chat_archive_messages(vault,vault_synced,retry_after);
CREATE INDEX IF NOT EXISTS chat_archive_time ON chat_archive_messages(vault,conversation_id,occurred_at,message_id);

CREATE TABLE IF NOT EXISTS episode_records (
 vault TEXT NOT NULL, episode_id TEXT NOT NULL, revision INTEGER NOT NULL,
 capture_id TEXT NOT NULL, payload TEXT NOT NULL, evidence_payload TEXT NOT NULL,
 fingerprint TEXT NOT NULL, period_start TEXT NOT NULL, period_end TEXT NOT NULL,
 tags TEXT NOT NULL, recorded_at TEXT NOT NULL, vault_synced INTEGER NOT NULL DEFAULT 0,
 attempts INTEGER NOT NULL DEFAULT 0, retry_after INTEGER NOT NULL DEFAULT 0, sync_error TEXT,
 PRIMARY KEY(vault,episode_id,revision), UNIQUE(vault,capture_id)
);
CREATE INDEX IF NOT EXISTS episode_time ON episode_records(vault,period_start,period_end,episode_id,revision);
CREATE INDEX IF NOT EXISTS episode_queue ON episode_records(vault,vault_synced,retry_after);

-- Additive v1.1.0 migration: FTS5 note prefilter and multilingual semantic vector store.
CREATE TABLE IF NOT EXISTS notes_fts_meta (
 path TEXT PRIMARY KEY,
 indexed_at TEXT NOT NULL,
 normalizer TEXT NOT NULL,
 fts_rowid INTEGER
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
CREATE INDEX IF NOT EXISTS semantic_vectors_vault_model ON semantic_vectors(vault, model, kind, topic, updated_at DESC);
