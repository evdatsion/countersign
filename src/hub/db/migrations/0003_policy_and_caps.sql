-- Policy, caps and escalation (book section 5).

-- Per-project cap overrides; NULL means the defaults in caps.ts.
ALTER TABLE projects ADD COLUMN caps_json TEXT;

-- A thread has at most one open escalation.
CREATE UNIQUE INDEX idx_escalations_open ON escalations(thread_id) WHERE state = 'open';

-- The hourly rate limit counts an agent's recent messages.
CREATE INDEX idx_messages_sender ON messages(from_agent, created_at);
