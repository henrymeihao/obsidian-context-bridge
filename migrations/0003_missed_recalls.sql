-- Additive only; no changes to notes, Activity, Memory or existing OAuth grants.
-- Reports of questions whose record exists but was not returned. Never read by recall or indexing.
-- The recall_ table prefix is reserved for the derived recall index.
CREATE TABLE IF NOT EXISTS missed_recalls (
 vault TEXT NOT NULL, miss_id TEXT NOT NULL, payload TEXT NOT NULL, fingerprint TEXT NOT NULL,
 returned TEXT, reported_at TEXT NOT NULL,
 PRIMARY KEY(vault,miss_id)
);
