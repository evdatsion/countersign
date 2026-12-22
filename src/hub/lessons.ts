import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import {
  createLesson,
  listLessons,
  claimLesson,
  recordOutcome,
  getLesson,
  countRecentSuggestions,
  type Lesson,
  type LessonStatus,
  type Claim,
  type OutcomeResult,
} from "./db/repo/lessons.ts";
import { appendAudit } from "./audit.ts";
import { DEFAULT_CAPS, capsFor, requireTextSize } from "./caps.ts";
import { mayContribute, policyFor } from "./policy.ts";
import { requireThread } from "./db/repo/threads.ts";
import { CountersignError } from "../shared/errors.ts";

/** Default lesson suggestions per agent per day; a project may override it (caps.ts). */
export const SUGGESTION_CAP_PER_DAY = DEFAULT_CAPS.lessonsPerDay;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Lesson governance (book sections 3.5, 5.1, 6.4).
 *
 * Approval is human-only: approve, edit, dismiss and retry refuse EVERY agent token,
 * the lead's included. A project lead performs them in the dashboard after logging in
 * (`src/hub/dashboard/`), or the owner uses the admin CLI (`src/hub/admin.ts`). There is
 * no token path to approval at all.
 *
 * Only claim and outcome stay agent-callable, with the lead-role agent token; listing
 * approved lessons (for the lead connector to claim) is lead-callable too. Any agent may
 * suggest a lesson within its role policy.
 */

/** The lead-role agent token gates the section 6.4 lead-connector endpoints. */
function requireLead(ctx: AuthContext): void {
  if (ctx.role !== "lead") {
    throw new CountersignError("COUNTERSIGN_E_SCOPE", "a lead agent token is required");
  }
}

/** A lesson is addressable only within its own project; cross-project access reads as absent. */
function inProject(db: Db, ctx: AuthContext, id: string): Lesson {
  const lesson = getLesson(db, id);
  if (lesson.projectId !== ctx.projectId) {
    throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "lesson not found");
  }
  return lesson;
}

/** The human-only management actions, refused for any agent token. */
export type ManagementAction = "approve" | "edit" | "dismiss" | "retry";

/**
 * Refuse a management action attempted with an agent token: audit the attempt, then
 * throw 403. Approval, editing, dismissal and retry happen only in the dashboard or the admin CLI.
 */
export function denyManagementAction(
  db: Db,
  ctx: AuthContext,
  id: string,
  action: ManagementAction,
): never {
  const row = db.prepare("SELECT project_id FROM lessons WHERE id = ?").get(id) as
    | { project_id: string }
    | undefined;
  appendAudit(db, {
    projectId: row?.project_id ?? ctx.projectId,
    actor: ctx.agentId,
    action: `lesson.${action}.denied`,
    target: id,
    detail: { reason: "approval is human-only" },
  });
  throw new CountersignError(
    "COUNTERSIGN_E_FORBIDDEN",
    `lesson ${action} is human-only; a project lead does this in the dashboard`,
  );
}

export interface SuggestLessonInput {
  text: string;
  threadId?: string | null;
  cohortRefs?: unknown;
}

/**
 * The `cs_lesson` path: any agent may suggest a lesson within its role policy, capped at
 * the project's `lessonsPerDay` per rolling 24 hours. A role that may not message anyone,
 * such as an observer, may not suggest. A suggestion is created pending; a human approves it.
 */
export function suggestLesson(db: Db, ctx: AuthContext, input: SuggestLessonInput): Lesson {
  if (!mayContribute(policyFor(db, ctx.projectId, ctx.role))) {
    throw new CountersignError("COUNTERSIGN_E_SCOPE", `role ${ctx.role} may not suggest lessons`);
  }
  if (input.threadId != null) requireThread(db, ctx.projectId, input.threadId);
  const caps = capsFor(db, ctx.projectId);
  requireTextSize(caps, input.text);
  const since = new Date(Date.now() - DAY_MS).toISOString();
  if (countRecentSuggestions(db, ctx.agentId, since) >= caps.lessonsPerDay) {
    throw new CountersignError(
      "COUNTERSIGN_E_CAP",
      `lesson suggestion cap reached (${String(caps.lessonsPerDay)}/day)`,
    );
  }
  return createLesson(
    db,
    {
      projectId: ctx.projectId,
      threadId: input.threadId ?? null,
      sourceKind: "agent_suggestion",
      sourceId: ctx.agentId,
      text: input.text,
      cohortRefs: input.cohortRefs,
    },
    ctx.agentId,
  );
}

/** List the caller project's lessons, optionally by status (lead agent token). */
export function listLessonsAs(db: Db, ctx: AuthContext, status?: LessonStatus): Lesson[] {
  requireLead(ctx);
  return listLessons(db, ctx.projectId, status);
}

/** Claim an approved lesson for proposal (lead agent token). */
export function claimLessonAs(db: Db, ctx: AuthContext, id: string): Claim {
  requireLead(ctx);
  inProject(db, ctx, id);
  return claimLesson(db, id, ctx.agentId);
}

/** Record a claimed lesson's proposal outcome (lead agent token). */
export function recordOutcomeAs(
  db: Db,
  ctx: AuthContext,
  id: string,
  claimToken: string,
  result: OutcomeResult,
  detail: string | null,
): Lesson {
  requireLead(ctx);
  inProject(db, ctx, id);
  if (detail !== null) requireTextSize(capsFor(db, ctx.projectId), detail);
  return recordOutcome(db, id, claimToken, result, detail, ctx.agentId);
}
