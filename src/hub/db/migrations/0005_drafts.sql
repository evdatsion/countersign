-- Held answer drafts (book section 5.2): when the head responder produces an answer that
-- records a decision, it is held here for the human lead's one-click approval rather than
-- sent. On approval the answer is delivered to the thread and a pending lesson is drafted;
-- on discard it is dropped. Only the responder (a lead agent token) creates a draft; only a
-- logged-in lead approves or discards it.

CREATE TABLE drafts (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(id),
  thread_id        TEXT NOT NULL REFERENCES threads(id),
  from_agent       TEXT NOT NULL,              -- the responder agent that proposed it
  answer           TEXT NOT NULL,
  refs_json        TEXT,
  cohort_refs_json TEXT,
  confidence       REAL NOT NULL,
  state            TEXT NOT NULL DEFAULT 'pending',  -- pending | sent | discarded
  created_at       TEXT NOT NULL,
  decided_by       TEXT,                       -- the member who approved or discarded it
  decided_at       TEXT
);

CREATE INDEX idx_drafts_project_state ON drafts(project_id, state);
CREATE INDEX idx_drafts_thread ON drafts(thread_id);
