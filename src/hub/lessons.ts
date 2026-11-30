import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import {
  createLesson,
  listLessons,
  approveLesson,
  editLesson,
  dismissLesson,
  retryLesson,
  claimLesson,
  recordOutcome,
  getLesson,
  countRecentSuggestions,
  type Lesson,
  type LessonSourceKind,
  type LessonStatus,
  type Claim,
  type OutcomeResult,
} from "./db/repo/lessons.ts";
import { CountersignError } from "../shared/errors.ts";

/** Book section 5.3: lesson suggestions per agent per day. */
export const SUGGESTION_CAP_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Lesson governance lives at the hub (book sections 3.5, 5.1, 6.4). The lead-member
 * actions (approve, edit, dismiss, retry) and the section 6.4 endpoints (list approved,
 * claim, outcome) all require a lead-role agent token. Member-session auth arrives with
 * the dashboard (Phase 6); until then a lead-role token stands in for the lead member.
 */
function requireLead(ctx: AuthContext): void {
  if (ctx.role !== "lead") {
    throw new CountersignError("COUNTERSIGN_E_SCOPE", "only the lead may manage lessons");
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

export interface CreateLessonInput {
  sourceKind: LessonSourceKind;
  text: string;
  threadId?: string | null;
  sourceId?: string | null;
  cohortRefs?: unknown;
}

/** Create a lesson from any source kind (lead only). Pins it to the caller's project. */
export function createLessonAs(db: Db, ctx: AuthContext, input: CreateLessonInput): Lesson {
  requireLead(ctx);
  return createLesson(
    db,
    {
      projectId: ctx.projectId,
      threadId: input.threadId ?? null,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId ?? null,
      text: input.text,
      cohortRefs: input.cohortRefs,
    },
    ctx.agentId,
  );
}

export interface SuggestLessonInput {
  text: string;
  threadId?: string | null;
  cohortRefs?: unknown;
}

/**
 * The `cs_lesson` path: any agent may suggest a lesson within its role policy, capped at
 * {@link SUGGESTION_CAP_PER_DAY} per agent per rolling 24 hours. Observers, who may not
 * message anyone, may not suggest.
 */
export function suggestLesson(db: Db, ctx: AuthContext, input: SuggestLessonInput): Lesson {
  if (ctx.role === "observer") {
    throw new CountersignError("COUNTERSIGN_E_SCOPE", "observers may not suggest lessons");
  }
  const since = new Date(Date.now() - DAY_MS).toISOString();
  if (countRecentSuggestions(db, ctx.agentId, since) >= SUGGESTION_CAP_PER_DAY) {
    throw new CountersignError(
      "COUNTERSIGN_E_CAP",
      `lesson suggestion cap reached (${String(SUGGESTION_CAP_PER_DAY)}/day)`,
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

/** List the caller project's lessons, optionally by status (lead only). */
export function listLessonsAs(db: Db, ctx: AuthContext, status?: LessonStatus): Lesson[] {
  requireLead(ctx);
  return listLessons(db, ctx.projectId, status);
}

export function approveLessonAs(db: Db, ctx: AuthContext, id: string): Lesson {
  requireLead(ctx);
  inProject(db, ctx, id);
  return approveLesson(db, id, ctx.agentId);
}

export function editLessonAs(db: Db, ctx: AuthContext, id: string, text: string): Lesson {
  requireLead(ctx);
  inProject(db, ctx, id);
  return editLesson(db, id, text, ctx.agentId);
}

export function dismissLessonAs(db: Db, ctx: AuthContext, id: string): Lesson {
  requireLead(ctx);
  inProject(db, ctx, id);
  return dismissLesson(db, id, ctx.agentId);
}

export function retryLessonAs(db: Db, ctx: AuthContext, id: string): Lesson {
  requireLead(ctx);
  inProject(db, ctx, id);
  return retryLesson(db, id, ctx.agentId);
}

export function claimLessonAs(db: Db, ctx: AuthContext, id: string): Claim {
  requireLead(ctx);
  inProject(db, ctx, id);
  return claimLesson(db, id, ctx.agentId);
}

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
  return recordOutcome(db, id, claimToken, result, detail, ctx.agentId);
}
