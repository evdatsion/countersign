import type { Db } from "../open.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import { CountersignError } from "../../../shared/errors.ts";

/**
 * A held answer draft (book section 5.2): the head responder's decision answer, waiting for
 * the human lead to approve or discard it. The repo only stores and reads drafts; the
 * delivery of an approved answer and its lesson live in the drafts service.
 */

export type DraftState = "pending" | "sent" | "discarded";

export interface Draft {
  id: string;
  projectId: string;
  threadId: string;
  fromAgent: string;
  answer: string;
  refs: unknown;
  cohortRefs: unknown;
  confidence: number;
  state: DraftState;
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface NewDraft {
  projectId: string;
  threadId: string;
  fromAgent: string;
  answer: string;
  refs?: unknown;
  cohortRefs?: unknown;
  confidence: number;
}

interface DraftRow {
  id: string;
  project_id: string;
  thread_id: string;
  from_agent: string;
  answer: string;
  refs_json: string | null;
  cohort_refs_json: string | null;
  confidence: number;
  state: DraftState;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
}

function map(r: DraftRow): Draft {
  return {
    id: r.id,
    projectId: r.project_id,
    threadId: r.thread_id,
    fromAgent: r.from_agent,
    answer: r.answer,
    refs: r.refs_json === null ? null : JSON.parse(r.refs_json),
    cohortRefs: r.cohort_refs_json === null ? null : JSON.parse(r.cohort_refs_json),
    confidence: r.confidence,
    state: r.state,
    createdAt: r.created_at,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at,
  };
}

export function createDraft(db: Db, input: NewDraft): Draft {
  const id = newId("drf");
  db.prepare(
    "INSERT INTO drafts (id, project_id, thread_id, from_agent, answer, refs_json, cohort_refs_json, confidence, state, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
  ).run(
    id,
    input.projectId,
    input.threadId,
    input.fromAgent,
    input.answer,
    input.refs === undefined ? null : JSON.stringify(input.refs),
    input.cohortRefs === undefined ? null : JSON.stringify(input.cohortRefs),
    input.confidence,
    nowIso(),
  );
  return getDraft(db, id);
}

export function getDraft(db: Db, id: string): Draft {
  const r = db.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as DraftRow | undefined;
  if (!r) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "draft not found");
  return map(r);
}

/** A project's drafts, optionally by state, oldest first. */
export function listDrafts(db: Db, projectId: string, state?: DraftState): Draft[] {
  const rows = state
    ? (db.prepare("SELECT * FROM drafts WHERE project_id = ? AND state = ? ORDER BY rowid ASC").all(projectId, state) as DraftRow[])
    : (db.prepare("SELECT * FROM drafts WHERE project_id = ? ORDER BY rowid ASC").all(projectId) as DraftRow[]);
  return rows.map(map);
}

/** Move a pending draft to a settled state. Only a pending draft can be settled. */
export function settleDraft(db: Db, id: string, state: "sent" | "discarded", decidedBy: string): Draft {
  const current = getDraft(db, id);
  if (current.state !== "pending") {
    throw new CountersignError("COUNTERSIGN_E_STATE", `draft already ${current.state}`);
  }
  db.prepare("UPDATE drafts SET state = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(
    state,
    decidedBy,
    nowIso(),
    id,
  );
  return getDraft(db, id);
}
