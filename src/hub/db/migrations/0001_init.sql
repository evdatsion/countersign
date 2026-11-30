-- Initial hub schema (book section 4). Ids are text; timestamps are ISO 8601.

CREATE TABLE projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE members (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  display_name TEXT NOT NULL,
  human_role   TEXT NOT NULL CHECK (human_role IN ('lead', 'engineer', 'observer')),
  created_at   TEXT NOT NULL
);

CREATE TABLE agents (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  member_id  TEXT REFERENCES members(id),
  kind       TEXT NOT NULL CHECK (kind IN ('interactive', 'background')),
  role       TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE roles (
  project_id  TEXT NOT NULL REFERENCES projects(id),
  name        TEXT NOT NULL,
  policy_json TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);

CREATE TABLE threads (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  kind       TEXT NOT NULL,
  subject    TEXT,
  state      TEXT NOT NULL CHECK (state IN ('open', 'waiting', 'answered', 'escalated', 'closed')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE messages (
  id               TEXT PRIMARY KEY,
  thread_id        TEXT NOT NULL REFERENCES threads(id),
  from_agent       TEXT NOT NULL,
  to_role          TEXT,
  to_agent         TEXT,
  type             TEXT NOT NULL,
  body             TEXT NOT NULL,
  refs_json        TEXT,
  gate_report_json TEXT,
  created_at       TEXT NOT NULL
);

CREATE TABLE deliveries (
  message_id   TEXT NOT NULL REFERENCES messages(id),
  agent_id     TEXT NOT NULL REFERENCES agents(id),
  state        TEXT NOT NULL CHECK (state IN ('queued', 'delivered', 'read')),
  delivered_at TEXT,
  PRIMARY KEY (message_id, agent_id)
);

CREATE TABLE escalations (
  id              TEXT PRIMARY KEY,
  thread_id       TEXT NOT NULL REFERENCES threads(id),
  reason          TEXT NOT NULL,
  assigned_member TEXT REFERENCES members(id),
  state           TEXT NOT NULL,
  resolution      TEXT,
  created_at      TEXT NOT NULL,
  resolved_at     TEXT
);

CREATE TABLE done_reports (
  id            TEXT PRIMARY KEY,
  thread_id     TEXT NOT NULL REFERENCES threads(id),
  agent_id      TEXT NOT NULL REFERENCES agents(id),
  summary       TEXT NOT NULL,
  claims_json   TEXT,
  donecheck_json TEXT,
  status        TEXT NOT NULL CHECK (status IN ('verified', 'contradicted', 'unverifiable')),
  created_at    TEXT NOT NULL
);

CREATE TABLE decision_drafts (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id  TEXT REFERENCES threads(id),
  text       TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('pending', 'approved_sent', 'dismissed')),
  created_at TEXT NOT NULL
);

-- Append-only; no foreign keys so an audit line always survives.
CREATE TABLE audit (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL,
  target      TEXT NOT NULL,
  detail_json TEXT,
  at          TEXT NOT NULL
);

CREATE INDEX idx_messages_thread ON messages(thread_id);
CREATE INDEX idx_deliveries_agent ON deliveries(agent_id, state);
CREATE INDEX idx_audit_project ON audit(project_id);
