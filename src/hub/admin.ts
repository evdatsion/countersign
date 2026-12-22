import { setRetention } from "./retention.ts";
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
import { ADMIN_OPERATOR } from "./roles.ts";
import { capsFor, setCap, type Caps } from "./caps.ts";
import { dismissEscalation, resolveEscalation } from "./escalation.ts";
import { listEscalations, type Escalation, type EscalationState } from "./db/repo/escalations.ts";
import { createProject, getProject, type Project } from "./db/repo/projects.ts";
import { seedDefaultRoles } from "./db/repo/roles.ts";
import { createMember, type Member } from "./db/repo/members.ts";
import type { HumanRole } from "./roles.ts";
import { createInvite, type Invite } from "./dashboard/auth.ts";
import { CountersignError } from "../shared/errors.ts";

/**
 * Local administration run by the owner on the hub machine (book sections 3.5, 5): lesson
 * approval and escalation rulings are human-only and have no token path. These helpers
 * operate on the database directly and record the operator as the decider in the audit log. There is no HTTP
 * surface for them; the only caller is the admin CLI (`src/hub/admin/cli.ts`). Day-to-day,
 * a project's lead does the same through the dashboard; the CLI also bootstraps a new
 * project and its first lead.
 */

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

/** List a project's escalations, optionally by state. */
export function adminListEscalations(db: Db, projectId: string, state?: EscalationState): Escalation[] {
  return listEscalations(db, projectId, state);
}

/** Settle an escalation with a ruling; also drafts a pending lesson. */
export function adminResolveEscalation(
  db: Db,
  id: string,
  ruling: string,
): { escalation: Escalation; lesson: Lesson } {
  return resolveEscalation(db, id, ruling, ADMIN_OPERATOR);
}

/** Close an escalation without a ruling. */
export function adminDismissEscalation(db: Db, id: string): Escalation {
  return dismissEscalation(db, id, ADMIN_OPERATOR);
}

/** How many days threads are kept after their last message; null keeps them. */
export function adminSetRetention(db: Db, projectId: string, days: number | null): number | null {
  return setRetention(db, projectId, days, ADMIN_OPERATOR);
}

export function adminGetCaps(db: Db, projectId: string): Caps {
  return capsFor(db, projectId);
}

export function adminSetCap(db: Db, projectId: string, name: string, value: number): Caps {
  return setCap(db, projectId, name, value, ADMIN_OPERATOR);
}

/** Create a project with the default role matrix. */
export function adminCreateProject(db: Db, name: string): Project {
  const trimmed = name.trim();
  if (trimmed.length === 0) throw new CountersignError("COUNTERSIGN_E_SCHEMA", "a project name is required");
  return db.transaction(() => {
    const project = createProject(db, trimmed, ADMIN_OPERATOR);
    seedDefaultRoles(db, project.id);
    return project;
  })();
}

/** Add a person to a project and create their invite link. */
export function adminAddMember(
  db: Db,
  projectId: string,
  humanRole: HumanRole,
  displayName: string,
): { member: Member; invite: Invite } {
  if (!getProject(db, projectId)) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "project not found");
  return db.transaction(() => {
    const member = createMember(db, { projectId, displayName: displayName.trim(), humanRole }, ADMIN_OPERATOR);
    return { member, invite: createInvite(db, member.id, ADMIN_OPERATOR) };
  })();
}

/** Create a fresh invite link for a member who has not logged in yet. */
export function adminInvite(db: Db, memberId: string): Invite {
  return createInvite(db, memberId, ADMIN_OPERATOR);
}
