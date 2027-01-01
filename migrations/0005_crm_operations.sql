CREATE TABLE IF NOT EXISTS lead_assignments (
    lead_id TEXT PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
    assigned_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    assigned_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_lead_assignments_user
ON lead_assignments(assigned_user_id, assigned_at);

CREATE TABLE IF NOT EXISTS lead_activity (
    id TEXT PRIMARY KEY,
    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_lead_activity_lead
ON lead_activity(lead_id, created_at);
