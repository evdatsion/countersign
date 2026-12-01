import type { Db } from "./db/open.ts";
import {
  createLesson,
  getLesson,
  listLessons,
  approveLesson,
  editLesson,
  dismissLesson,
  retryLesson,
  type Lesson,
  type LessonStatus,
  type LessonSourceKind,
} from "./db/repo/lessons.ts";

/**
 * Local administration run by the owner on the hub machine (book section 3.5): lesson
 * approval is human-only and has no token path. These helpers operate on the database
 * directly and record the operator as the decider in the audit log. There is no HTTP
 * surface for them; the only caller is the admin CLI (`src/hub/admin/cli.ts`). Member
 * login in the dashboard (Phase 6) will replace the CLI with an authenticated human.
 */
export const ADMIN_OPERATOR = "admin";

/** Approve a pending lesson (pending -> approved). */
export function adminApproveLesson(db: Db, id: string): Lesson {
  getLesson(db, id); // throws COUNTERSIGN_E_NOTFOUND if absent
  return approveLesson(db, id, ADMIN_OPERATOR);
}

/** Edit a lesson's text while it is still pending. */
export function adminEditLesson(db: Db, id: string, text: string): Lesson {
  return editLesson(db, id, text, ADMIN_OPERATOR);
}

/** Dismiss a pending lesson (pending -> dismissed). */
export function adminDismissLesson(db: Db, id: string): Lesson {
  return dismissLesson(db, id, ADMIN_OPERATOR);
}

/** Retry a failed lesson (failed -> approved). */
export function adminRetryLesson(db: Db, id: string): Lesson {
  return retryLesson(db, id, ADMIN_OPERATOR);
}

/** List a project's lessons, optionally by status. */
export function adminListLessons(db: Db, projectId: string, status?: LessonStatus): Lesson[] {
  return listLessons(db, projectId, status);
}

export interface AdminCreateLessonInput {
  projectId: string;
  sourceKind: LessonSourceKind;
  text: string;
  threadId?: string | null;
  sourceId?: string | null;
  cohortRefs?: unknown;
}

/** Create a lesson manually (e.g. the owner records a decision directly). */
export function adminCreateLesson(db: Db, input: AdminCreateLessonInput): Lesson {
  return createLesson(
    db,
    {
      projectId: input.projectId,
      threadId: input.threadId ?? null,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId ?? null,
      text: input.text,
      cohortRefs: input.cohortRefs,
    },
    ADMIN_OPERATOR,
  );
}
