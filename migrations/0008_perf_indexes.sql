-- Additive performance indexes for v1.0.0. Safe to apply repeatedly and safe to roll back.
CREATE INDEX IF NOT EXISTS shared_activity_supersedes ON shared_activity(vault, CAST(json_extract(payload, '$.supersedes') AS TEXT), occurred_at) WHERE json_extract(payload, '$.supersedes') IS NOT NULL;
CREATE INDEX IF NOT EXISTS shared_activity_task_evidence ON shared_activity(vault, project, task_id, occurred_at DESC, event_id DESC) WHERE json_extract(payload, '$.evidence') IN ('user_statement', 'observed_action');
CREATE INDEX IF NOT EXISTS shared_activity_pending ON shared_activity(vault, recorded_at, event_id) WHERE vault_synced = 0;
