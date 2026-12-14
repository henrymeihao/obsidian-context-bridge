-- One shared counter per UTC day. No vault identifiers or request data.
CREATE TABLE IF NOT EXISTS semantic_daily_usage (
 utc_day TEXT PRIMARY KEY NOT NULL,
 reserved INTEGER NOT NULL CHECK(typeof(reserved)='integer' AND reserved BETWEEN 1 AND 500)
);
