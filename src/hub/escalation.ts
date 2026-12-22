import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import { ADMIN_OPERATOR } from "./roles.ts";
import { appendAudit } from "./audit.ts";
import { capsFor, requireTextSize } from "./caps.ts";
import { requireMayAnswer } from "./policy.ts";
import { requireThread, setThreadState } from "./db/repo/threads.ts";
import { createMessage } from "./db/repo/messages.ts";
import { queueDelivery } from "./db/repo/deliveries.ts";
import { createLesson, type Lesson } from "./db/repo/lessons.ts";
import {
  getEscalation,
  insertEscalation,
  listEscalations,
  openEscalationFor,
  settleEscalation,
  type Escalation,
  type EscalationState,
} from "./db/repo/escalations.ts";
import { CountersignError } from "../shared/errors.ts";

/**
 * Escalation to a human (book sections 5.2, 5.3, 9). While a thread is escalated no agent
 * may write in it. Only a human settles an escalation: until the dashboard login exists
 * that means the admin CLI on the hub machine, and every agent token is refused.
 */

export interface Escalated {
  escalation: Escalation;
  /** False when the thread already had an open escalation. */
  created: boolean;
}

/** Hand a thread to a human. Repeating it returns the escalation already open. */
export function openEscalation(
  db: Db,
  projectId: string,
  threadId: string,
  reason: string,
  actor: string,
): Escalated {
  const run = db.transaction((): Escalated => {
    const existing = openEscalationFor(db, threadId);
    if (existing) return { escalation: existing, created: false };
    const escalation = insertEscalation(db, projectId, threadId, reason);
    setThreadState(db, threadId, "escalated");
    appendAudit(db, {
      projectId,
      actor,
      action: "escalation.create",
      target: escalation.id,
      detail: { threadId },
    });
    return { escalation, created: true };
  });
  return run.immediate();
}

/** An agent hands a thread it may write in to a human. */
export function escalateAs(db: Db, ctx: AuthContext, threadId: string, reason: string): Escalated {
  const thread = requireThread(db, ctx.projectId, threadId);
  requireMayAnswer(db, ctx, thread, "escalation.create");
  if (reason.trim().length === 0) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", "a reason is required");
  }
  requireTextSize(capsFor(db, ctx.projectId), reason);
  return openEscalation(db, ctx.projectId, threadId, reason, ctx.agentId);
}

/** List the caller project's escalations (lead agent token). */
export function listEscalationsAs(db: Db, ctx: AuthContext, state?: EscalationState): Escalation[] {
  if (ctx.role !== "lead") {
    throw new CountersignError("COUNTERSIGN_E_SCOPE", "a lead agent token is required");
  }
  return listEscalations(db, ctx.projectId, state);
}

/** Refuse an agent's attempt to settle an escalation: audit it, then throw 403. */
export function denySettle(db: Db, ctx: AuthContext, id: string, action: "resolve" | "dismiss"): never {
  appendAudit(db, {
    projectId: ctx.projectId,
    actor: ctx.agentId,
    action: `escalation.${action}.denied`,
    target: id.slice(0, 64),
    detail: { reason: "settling an escalation is human-only" },
  });
  throw new CountersignError(
    "COUNTERSIGN_E_FORBIDDEN",
    `escalation ${action} is human-only; run the admin CLI on the hub machine`,
  );
}

/** Send a human's message to every agent that is party to a thread. */
function notifyParties(db: Db, threadId: string, type: "escalation_note" | "system", body: string): void {
  const message = createMessage(db, { threadId, fromAgent: ADMIN_OPERATOR, type, body });
  const parties = db
    .prepare(
      "SELECT id FROM agents WHERE revoked_at IS NULL AND id IN (" +
        "SELECT created_by FROM threads WHERE id = @thread " +
        "UNION SELECT from_agent FROM messages WHERE thread_id = @thread " +
        "UNION SELECT d.agent_id FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.thread_id = @thread)",
    )
    .all({ thread: threadId }) as { id: string }[];
  for (const { id } of parties) queueDelivery(db, message.id, id);
}

/**
 * Settle an escalation with a human ruling. The ruling goes to the thread's agents, the
 * thread reopens with a fresh exchange count, and a pending lesson is drafted from it.
 */
export function resolveEscalation(
  db: Db,
  id: string,
  ruling: string,
  actor: string,
): { escalation: Escalation; lesson: Lesson } {
  if (ruling.trim().length === 0) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", "a ruling is required");
  }
  const run = db.transaction(() => {
    const { projectId, threadId } = getEscalation(db, id);
    requireTextSize(capsFor(db, projectId), ruling);
    const escalation = settleEscalation(db, id, "resolved", ruling);
    notifyParties(db, threadId, "escalation_note", ruling);
    setThreadState(db, threadId, "answered");
    appendAudit(db, { projectId, actor, action: "escalation.resolve", target: id, detail: { threadId } });
    const lesson = createLesson(
      db,
      { projectId, threadId, sourceKind: "escalation_ruling", sourceId: id, text: ruling },
      actor,
    );
    return { escalation, lesson };
  });
  return run.immediate();
}

/** Close an escalation without a ruling: the agents may continue, and no lesson is drafted. */
export function dismissEscalation(db: Db, id: string, actor: string): Escalation {
  const run = db.transaction((): Escalation => {
    const { projectId, threadId } = getEscalation(db, id);
    const escalation = settleEscalation(db, id, "dismissed", null);
    const answered = db
      .prepare("SELECT 1 FROM messages WHERE thread_id = ? AND type IN ('answer', 'escalation_note') LIMIT 1")
      .get(threadId);
    notifyParties(db, threadId, "system", "The escalation was dismissed without a ruling. This thread is open again.");
    setThreadState(db, threadId, answered === undefined ? "waiting" : "answered");
    appendAudit(db, { projectId, actor, action: "escalation.dismiss", target: id, detail: { threadId } });
    return escalation;
  });
  return run.immediate();
}
