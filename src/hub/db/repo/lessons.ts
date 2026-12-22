import { randomBytes } from "node:crypto";
import type { Db } from "../open.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import { appendAudit } from "../../audit.ts";
import { CountersignError } from "../../../shared/errors.ts";

/**
 * A lesson is a candidate team-memory entry (book section 3.5): a settled question,
 * escalation ruling, contradicted done report, or agent suggestion that a human lead
 * may approve back into Cohort. The hub only stores and governs lessons; it never
 * writes to Cohort itself.
 */

/** Where a lesson came from (book section 4). */
export type LessonSourceKind =
  | "decision_answer"
  | "escalation_ruling"
  | "contradicted_done"
  | "agent_suggestion";

export const LESSON_SOURCE_KINDS: readonly LessonSourceKind[] = [
  "decision_answer",
  "escalation_ruling",
  "contradicted_done",
  "agent_suggestion",
];

/** A lesson's lifecycle state (book section 4). */
export type LessonStatus =
  | "pending"
  | "approved"
  | "claimed"
  | "proposed"
  | "failed"
  | "dismissed";

export const LESSON_STATUSES: readonly LessonStatus[] = [
  "pending",
  "approved",
  "claimed",
  "proposed",
  "failed",
  "dismissed",
];

/**
 * The only permitted status moves. Everything else is rejected with
 * `COUNTERSIGN_E_STATE`. `failed -> approved` is reachable only through
 * {@link retryLesson}, which the lead drives.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<LessonStatus, readonly LessonStatus[]>> = {
  pending: ["approved", "dismissed"],
  approved: ["claimed"],
  claimed: ["proposed", "failed"],
  failed: ["approved"],
  proposed: [],
  dismissed: [],
};

/** Throw `COUNTERSIGN_E_STATE` (HTTP 409) if `to` is not reachable from `from`. */
export function assertTransition(from: LessonStatus, to: LessonStatus): void {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new CountersignError(
      "COUNTERSIGN_E_STATE",
      `invalid lesson transition: ${from} -> ${to}`,
    );
  }
}

export interface Lesson {
  id: string;
  projectId: string;
  threadId: string | null;
  sourceKind: LessonSourceKind;
  sourceId: string | null;
  text: string;
  cohortRefs: unknown;
  status: LessonStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  claimToken: string | null;
  claimedByAgent: string | null;
  claimedAt: string | null;
  outcomeDetail: string | null;
  createdAt: string;
}

export interface NewLesson {
  projectId: string;
  threadId?: string | null;
  sourceKind: LessonSourceKind;
  /** The originating entity (message/escalation/done-report id), or, for an
   * agent suggestion, the suggesting agent's id (used by the per-agent cap). */
  sourceId?: string | null;
  text: string;
  cohortRefs?: unknown;
}

interface LessonRow {
  id: string;
  project_id: string;
  thread_id: string | null;
  source_kind: LessonSourceKind;
  source_id: string | null;
  text: string;
  cohort_refs_json: string | null;
  status: LessonStatus;
  decided_by: string | null;
  decided_at: string | null;
  claim_token: string | null;
  claimed_by_agent: string | null;
  claimed_at: string | null;
  outcome_detail: string | null;
  created_at: string;
}

function map(r: LessonRow): Lesson {
  return {
    id: r.id,
    projectId: r.project_id,
    threadId: r.thread_id,
    sourceKind: r.source_kind,
    sourceId: r.source_id,
    text: r.text,
    cohortRefs: r.cohort_refs_json === null ? null : JSON.parse(r.cohort_refs_json),
    status: r.status,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at,
    claimToken: r.claim_token,
    claimedByAgent: r.claimed_by_agent,
    claimedAt: r.claimed_at,
    outcomeDetail: r.outcome_detail,
    createdAt: r.created_at,
  };
}

/** Load a lesson, or throw `COUNTERSIGN_E_NOTFOUND`. */
export function getLesson(db: Db, id: string): Lesson {
  const r = db.prepare("SELECT * FROM lessons WHERE id = ?").get(id) as LessonRow | undefined;
  if (!r) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "lesson not found");
  return map(r);
}

/** Create a pending lesson from any of the four source kinds. */
export function createLesson(db: Db, input: NewLesson, actor: string): Lesson {
  const id = newId("les");
  const createdAt = nowIso();
  db.prepare(
    "INSERT INTO lessons (id, project_id, thread_id, source_kind, source_id, text, cohort_refs_json, status, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
  ).run(
    id,
    input.projectId,
    input.threadId ?? null,
    input.sourceKind,
    input.sourceId ?? null,
    input.text,
    input.cohortRefs === undefined ? null : JSON.stringify(input.cohortRefs),
    createdAt,
  );
  appendAudit(db, {
    projectId: input.projectId,
    actor,
    action: "lesson.create",
    target: id,
    detail: { sourceKind: input.sourceKind },
  });
  return getLesson(db, id);
}

/** List a project's lessons, optionally filtered by status, oldest first. */
export function listLessons(db: Db, projectId: string, status?: LessonStatus): Lesson[] {
  const rows = status
    ? (db
        .prepare("SELECT * FROM lessons WHERE project_id = ? AND status = ? ORDER BY rowid ASC")
        .all(projectId, status) as LessonRow[])
    : (db
        .prepare("SELECT * FROM lessons WHERE project_id = ? ORDER BY rowid ASC")
        .all(projectId) as LessonRow[]);
  return rows.map(map);
}

/** Count an agent's suggestions since a given time (for the per-day cap). */
export function countRecentSuggestions(db: Db, agentId: string, sinceIso: string): number {
  const r = db
    .prepare(
      "SELECT count(*) AS n FROM lessons WHERE source_kind = 'agent_suggestion' AND source_id = ? AND created_at >= ?",
    )
    .get(agentId, sinceIso) as { n: number };
  return r.n;
}

function transition(
  db: Db,
  id: string,
  to: LessonStatus,
  apply: (current: Lesson) => void,
  audit: { actor: string; action: string; detail?: unknown },
): Lesson {
  const run = db.transaction(() => {
    const current = getLesson(db, id);
    assertTransition(current.status, to);
    apply(current);
    appendAudit(db, {
      projectId: current.projectId,
      actor: audit.actor,
      action: audit.action,
      target: id,
      detail: audit.detail,
    });
  });
  run();
  return getLesson(db, id);
}

/** Approve a pending lesson (pending -> approved). */
export function approveLesson(db: Db, id: string, decidedBy: string): Lesson {
  return transition(
    db,
    id,
    "approved",
    () => {
      db.prepare("UPDATE lessons SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ?").run(
        decidedBy,
        nowIso(),
        id,
      );
    },
    { actor: decidedBy, action: "lesson.approve" },
  );
}

/** Edit a lesson's text. Allowed only while the lesson is still pending. */
export function editLesson(db: Db, id: string, text: string, actor: string): Lesson {
  const run = db.transaction(() => {
    const current = getLesson(db, id);
    if (current.status !== "pending") {
      throw new CountersignError("COUNTERSIGN_E_STATE", "a lesson can be edited only while pending");
    }
    db.prepare("UPDATE lessons SET text = ? WHERE id = ?").run(text, id);
    appendAudit(db, {
      projectId: current.projectId,
      actor,
      action: "lesson.edit",
      target: id,
    });
  });
  run();
  return getLesson(db, id);
}

/** Dismiss a pending lesson (pending -> dismissed). */
export function dismissLesson(db: Db, id: string, actor: string): Lesson {
  return transition(
    db,
    id,
    "dismissed",
    () => {
      db.prepare("UPDATE lessons SET status = 'dismissed', decided_by = ?, decided_at = ? WHERE id = ?").run(
        actor,
        nowIso(),
        id,
      );
    },
    { actor, action: "lesson.dismiss" },
  );
}

/** Retry a failed lesson (failed -> approved), clearing the previous claim. */
export function retryLesson(db: Db, id: string, actor: string): Lesson {
  return transition(
    db,
    id,
    "approved",
    () => {
      db.prepare(
        "UPDATE lessons SET status = 'approved', decided_by = ?, decided_at = ?, " +
          "claim_token = NULL, claimed_by_agent = NULL, claimed_at = NULL, outcome_detail = NULL WHERE id = ?",
      ).run(actor, nowIso(), id);
    },
    { actor, action: "lesson.retry" },
  );
}

export interface Claim {
  claimToken: string;
}

/**
 * Claim an approved lesson for proposal (approved -> claimed). Returns a one-time
 * claim token. A lesson that is not `approved` cannot be claimed, so a second claim
 * gets `COUNTERSIGN_E_STATE` (HTTP 409).
 */
export function claimLesson(db: Db, id: string, agentId: string): Claim {
  const token = `clm_${randomBytes(24).toString("base64url")}`;
  transition(
    db,
    id,
    "claimed",
    () => {
      db.prepare(
        "UPDATE lessons SET status = 'claimed', claim_token = ?, claimed_by_agent = ?, claimed_at = ? WHERE id = ?",
      ).run(token, agentId, nowIso(), id);
    },
    { actor: agentId, action: "lesson.claim" },
  );
  return { claimToken: token };
}

export type OutcomeResult = "proposed" | "failed";

/**
 * Record the result of a claim (claimed -> proposed | failed). The claim token must
 * match the one issued by {@link claimLesson}; a wrong or missing token is rejected
 * with `COUNTERSIGN_E_CLAIM`. Recording the outcome before any retry makes proposal
 * idempotent: a lesson is proposed at most once.
 */
export function recordOutcome(
  db: Db,
  id: string,
  claimToken: string,
  result: OutcomeResult,
  detail: string | null,
  actor: string,
): Lesson {
  return transition(
    db,
    id,
    result,
    (current) => {
      if (current.claimToken === null || current.claimToken !== claimToken) {
        throw new CountersignError("COUNTERSIGN_E_CLAIM", "wrong or missing claim token");
      }
      db.prepare("UPDATE lessons SET status = ?, outcome_detail = ? WHERE id = ?").run(
        result,
        detail,
        id,
      );
    },
    { actor, action: "lesson.outcome", detail: { result } },
  );
}
