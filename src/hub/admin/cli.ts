import { openDb } from "../db/open.ts";
import {
  adminApproveLesson,
  adminEditLesson,
  adminDismissLesson,
  adminRetryLesson,
  adminListLessons,
  adminCreateLesson,
  adminListEscalations,
  adminResolveEscalation,
  adminDismissEscalation,
  adminGetCaps,
  adminSetCap,
  adminSetRetention,
  adminCreateProject,
  adminAddMember,
  adminInvite,
} from "../admin.ts";
import { isCountersignError } from "../../shared/errors.ts";
import { LESSON_SOURCE_KINDS, type LessonSourceKind, type LessonStatus } from "../db/repo/lessons.ts";
import { ESCALATION_STATES, type EscalationState } from "../db/repo/escalations.ts";
import { oneOf } from "../../shared/schema.ts";
import type { HumanRole } from "../roles.ts";
import { HUMAN_ROLES } from "../dashboard/service.ts";

/**
 * Countersign hub admin CLI. Lesson approval and escalation rulings are human-only
 * (book sections 3.5, 5), so they have no network endpoint; the owner runs this on the hub machine, next to the database.
 *
 *   countersign admin <db-path> list <project-id> [status]
 *   countersign admin <db-path> approve <lesson-id>
 *   countersign admin <db-path> edit <lesson-id> <new text...>
 *   countersign admin <db-path> dismiss <lesson-id>
 *   countersign admin <db-path> retry <lesson-id>
 *   countersign admin <db-path> create <project-id> <source-kind> <text...>
 *   countersign admin <db-path> escalations <project-id> [state]
 *   countersign admin <db-path> resolve <escalation-id> <ruling...>
 *   countersign admin <db-path> dismiss-escalation <escalation-id>
 *   countersign admin <db-path> caps <project-id> [<name> <value>]
 *   countersign admin <db-path> retention <project-id> <days|forever>
 *   countersign admin <db-path> create-project <name...>
 *   countersign admin <db-path> add-member <project-id> <lead|engineer|observer> <name...>
 *   countersign admin <db-path> invite <member-id>
 *
 * `add-member` and `invite` print a one-time invite link fragment; the person opens it on
 * the hub's dashboard address to set a login and password.
 */
const USAGE = `countersign admin
  <db-path> list <project-id> [status]
  <db-path> approve <lesson-id>
  <db-path> edit <lesson-id> <new text...>
  <db-path> dismiss <lesson-id>
  <db-path> retry <lesson-id>
  <db-path> create <project-id> <${LESSON_SOURCE_KINDS.join("|")}> <text...>
  <db-path> escalations <project-id> [${ESCALATION_STATES.join("|")}]
  <db-path> resolve <escalation-id> <ruling...>
  <db-path> dismiss-escalation <escalation-id>
  <db-path> caps <project-id> [<name> <value>]
  <db-path> retention <project-id> <days|forever>
  <db-path> create-project <name...>
  <db-path> add-member <project-id> <lead|engineer|observer> <name...>
  <db-path> invite <member-id>`;

function inviteLine(token: string, expiresAt: string): string {
  return `invite link (shown once, valid until ${expiresAt}):\n  <hub address>/#/invite/${token}`;
}

export interface CliResult {
  code: number;
  output: string;
}

/** Run one admin command. Pure over its arguments so tests can drive it directly. */
export function runAdminCli(argv: readonly string[]): CliResult {
  const [dbPath, command, ...rest] = argv;
  if (!dbPath || !command) return { code: 2, output: USAGE };

  const db = openDb(dbPath);
  try {
    switch (command) {
      case "list": {
        const [projectId, status] = rest;
        if (!projectId) return { code: 2, output: USAGE };
        const lessons = adminListLessons(db, projectId, status as LessonStatus | undefined);
        const lines = lessons.map((l) => `${l.id}\t${l.status}\t${l.sourceKind}\t${l.text}`);
        return { code: 0, output: lines.join("\n") || "(no lessons)" };
      }
      case "approve": {
        const [id] = rest;
        if (!id) return { code: 2, output: USAGE };
        return { code: 0, output: `approved ${adminApproveLesson(db, id).id}` };
      }
      case "edit": {
        const [id, ...textParts] = rest;
        if (!id || textParts.length === 0) return { code: 2, output: USAGE };
        return { code: 0, output: `edited ${adminEditLesson(db, id, textParts.join(" ")).id}` };
      }
      case "dismiss": {
        const [id] = rest;
        if (!id) return { code: 2, output: USAGE };
        return { code: 0, output: `dismissed ${adminDismissLesson(db, id).id}` };
      }
      case "retry": {
        const [id] = rest;
        if (!id) return { code: 2, output: USAGE };
        return { code: 0, output: `retried ${adminRetryLesson(db, id).id}` };
      }
      case "create": {
        const [projectId, sourceKind, ...textParts] = rest;
        if (!projectId || !sourceKind || textParts.length === 0) return { code: 2, output: USAGE };
        if (!LESSON_SOURCE_KINDS.includes(sourceKind as LessonSourceKind)) {
          return { code: 2, output: `unknown source kind: ${sourceKind}\n${USAGE}` };
        }
        const lesson = adminCreateLesson(db, {
          projectId,
          sourceKind: sourceKind as LessonSourceKind,
          text: textParts.join(" "),
        });
        return { code: 0, output: `created ${lesson.id} (pending)` };
      }
      case "escalations": {
        const [projectId, state] = rest;
        if (!projectId) return { code: 2, output: USAGE };
        const filter =
          state === undefined ? undefined : oneOf<EscalationState>(state, ESCALATION_STATES, "state");
        const lines = adminListEscalations(db, projectId, filter).map(
          (e) => `${e.id}\t${e.state}\t${e.threadId}\t${e.reason}`,
        );
        return { code: 0, output: lines.join("\n") || "(no escalations)" };
      }
      case "resolve": {
        const [id, ...ruling] = rest;
        if (!id || ruling.length === 0) return { code: 2, output: USAGE };
        const { escalation, lesson } = adminResolveEscalation(db, id, ruling.join(" "));
        return { code: 0, output: `resolved ${escalation.id}; drafted lesson ${lesson.id} (pending)` };
      }
      case "dismiss-escalation": {
        const [id] = rest;
        if (!id) return { code: 2, output: USAGE };
        return { code: 0, output: `dismissed ${adminDismissEscalation(db, id).id}` };
      }
      case "caps": {
        const [projectId, name, value] = rest;
        if (!projectId || (name !== undefined && value === undefined)) return { code: 2, output: USAGE };
        const caps =
          name === undefined
            ? adminGetCaps(db, projectId)
            : adminSetCap(db, projectId, name, Number(value));
        return { code: 0, output: Object.entries(caps).map(([k, v]) => `${k}\t${String(v)}`).join("\n") };
      }
      case "retention": {
        const [projectId, days] = rest;
        if (!projectId || !days) return { code: 2, output: USAGE };
        const set = adminSetRetention(db, projectId, days === "forever" ? null : Number(days));
        return { code: 0, output: set === null ? "threads are kept until deleted" : `threads are kept for ${String(set)} day(s) after their last message` };
      }
      case "create-project": {
        if (rest.length === 0) return { code: 2, output: USAGE };
        const project = adminCreateProject(db, rest.join(" "));
        return { code: 0, output: `created project ${project.id}` };
      }
      case "add-member": {
        const [projectId, role, ...nameParts] = rest;
        if (!projectId || !role || nameParts.length === 0) return { code: 2, output: USAGE };
        const humanRole = oneOf<HumanRole>(role, HUMAN_ROLES, "role");
        const { member, invite } = adminAddMember(db, projectId, humanRole, nameParts.join(" "));
        return { code: 0, output: `added member ${member.id}\n${inviteLine(invite.token, invite.expiresAt)}` };
      }
      case "invite": {
        const [memberId] = rest;
        if (!memberId) return { code: 2, output: USAGE };
        const invite = adminInvite(db, memberId);
        return { code: 0, output: inviteLine(invite.token, invite.expiresAt) };
      }
      default:
        return { code: 2, output: `unknown command: ${command}\n${USAGE}` };
    }
  } catch (err) {
    if (isCountersignError(err)) return { code: 1, output: `error ${err.code}: ${err.message}` };
    throw err;
  } finally {
    db.close();
  }
}
