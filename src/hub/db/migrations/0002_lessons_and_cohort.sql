-- Book v2.1: Cohort moves into the core. Add Cohort fields to projects, agents and
-- messages, and replace v2.0's `decision_drafts` with the `lessons` table (section 4).
-- `0001_init.sql` is already released, so this is a new migration; applied migrations
-- are never edited and history is never rewritten.

-- New columns. SQLite ADD COLUMN requires a constant default; the defaults keep every
-- existing row valid against the CHECK constraints.
ALTER TABLE projects ADD COLUMN cohort_required INTEGER NOT NULL DEFAULT 0;

ALTER TABLE agents ADD COLUMN cohort_status TEXT NOT NULL DEFAULT 'unknown'
  CHECK (cohort_status IN ('unknown', 'ok', 'unavailable', 'incompatible'));
ALTER TABLE agents ADD COLUMN cohort_checked_at TEXT;

ALTER TABLE messages ADD COLUMN cohort_refs_json TEXT;

-- Lessons: the team-memory loop. Status moves only forward (see repo/lessons.ts):
-- pending -> approved -> claimed -> proposed | failed, or pending -> dismissed;
-- failed -> approved only by the lead's retry.
CREATE TABLE lessons (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(id),
  thread_id        TEXT REFERENCES threads(id),
  source_kind      TEXT NOT NULL CHECK (source_kind IN
                     ('decision_answer', 'escalation_ruling', 'contradicted_done', 'agent_suggestion')),
  source_id        TEXT,
  text             TEXT NOT NULL,
  cohort_refs_json TEXT,
  status           TEXT NOT NULL CHECK (status IN
                     ('pending', 'approved', 'claimed', 'proposed', 'failed', 'dismissed')),
  decided_by       TEXT,
  decided_at       TEXT,
  claim_token      TEXT,
  claimed_by_agent TEXT,
  claimed_at       TEXT,
  outcome_detail   TEXT,
  created_at       TEXT NOT NULL
);

-- Carry any existing decision_drafts rows over as decision_answer lessons, mapping the
-- old statuses onto the new ones, then drop the old table.
INSERT INTO lessons (id, project_id, thread_id, source_kind, source_id, text,
                     cohort_refs_json, status, decided_by, decided_at,
                     claim_token, claimed_by_agent, claimed_at, outcome_detail, created_at)
  SELECT id, project_id, thread_id, 'decision_answer', NULL, text,
         NULL,
         CASE status
           WHEN 'approved_sent' THEN 'approved'
           WHEN 'dismissed'     THEN 'dismissed'
           ELSE 'pending'
         END,
         NULL, NULL, NULL, NULL, NULL, NULL, created_at
  FROM decision_drafts;

DROP TABLE decision_drafts;

CREATE INDEX idx_lessons_project_status ON lessons(project_id, status);
CREATE INDEX idx_lessons_suggestions ON lessons(project_id, source_kind, source_id);
