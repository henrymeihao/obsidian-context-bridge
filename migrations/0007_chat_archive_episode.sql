-- Additive migration only. Rollback: stop exposing the new scopes and leave these
-- tables unused; do not delete captured evidence without an explicit data-retention decision.
CREATE TABLE IF NOT EXISTS chat_archive_captures (
 vault TEXT NOT NULL, capture_id TEXT NOT NULL, payload TEXT NOT NULL, fingerprint TEXT NOT NULL,
 conversation_id TEXT NOT NULL, message_count INTEGER NOT NULL, recorded_at TEXT NOT NULL,
 vault_synced INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
 retry_after INTEGER NOT NULL DEFAULT 0, sync_error TEXT,
 PRIMARY KEY(vault,capture_id)
);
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
