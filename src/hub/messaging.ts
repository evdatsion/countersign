import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import type { Message } from "./db/repo/messages.ts";
import { createThread, requireThread, setThreadState } from "./db/repo/threads.ts";
import { createMessage } from "./db/repo/messages.ts";
import { queueDelivery, inboxFor, markRead } from "./db/repo/deliveries.ts";
import { appendAudit } from "./audit.ts";
import { capsFor, exchangeCount, requireRate, requireTextSize } from "./caps.ts";
import { denyByPolicy, requireMayAnswer, requireMayMessage } from "./policy.ts";
import { openEscalation, type Escalated } from "./escalation.ts";
import { openEscalationFor } from "./db/repo/escalations.ts";
import { ADMIN_OPERATOR } from "./roles.ts";

interface IdRow {
  id: string;
}

/** Non-revoked agents in a project that hold a given role. */
export function recipientsForRole(db: Db, projectId: string, role: string, exceptAgent: string): string[] {
  const rows = db
    .prepare(
      "SELECT id FROM agents WHERE project_id = ? AND role = ? AND revoked_at IS NULL AND id <> ?",
    )
    .all(projectId, role, exceptAgent) as IdRow[];
  return rows.map((r) => r.id);
}

function threadParticipants(db: Db, threadId: string, creator: string, exceptAgent: string): string[] {
  const rows = db
    .prepare("SELECT DISTINCT from_agent FROM messages WHERE thread_id = ?")
    .all(threadId) as { from_agent: string }[];
  const set = new Set(rows.map((r) => r.from_agent));
  set.add(creator);
  set.delete(exceptAgent);
  set.delete(ADMIN_OPERATOR); // the human operator has no inbox
  return [...set];
}

export interface AskInput {
  toRole: string;
  body: string;
  subject?: string;
  refs?: unknown;
  cohortRefs?: unknown;
  gateReport?: unknown;
}

export interface AskResult {
  threadId: string;
  messageId: string;
  delivered: number;
}

export interface Opening extends Omit<AskInput, "toRole"> {
  kind: "question" | "blocker" | "broadcast" | "done_report";
  toRole: string | null;
}

/** Check size and rate, then open a thread and queue its first message to `recipients`. */
export function openThread(db: Db, ctx: AuthContext, input: Opening, recipients: string[], action: string): AskResult {
  const caps = capsFor(db, ctx.projectId);
  requireTextSize(caps, `${input.subject ?? ""}${input.body}`);
  requireRate(db, ctx, caps);
  const run = db.transaction((): AskResult => {
    const thread = createThread(db, {
      projectId: ctx.projectId,
      kind: input.kind,
      subject: input.subject ?? null,
      createdBy: ctx.agentId,
    });
    const msg = createMessage(db, {
      threadId: thread.id,
      fromAgent: ctx.agentId,
      toRole: input.toRole,
      type: input.kind,
      body: input.body,
      refs: input.refs,
      cohortRefs: input.cohortRefs,
      gateReport: input.gateReport,
    });
    for (const agentId of recipients) queueDelivery(db, msg.id, agentId);
    const waiting = (input.kind === "question" || input.kind === "blocker") && recipients.length > 0;
    setThreadState(db, thread.id, waiting ? "waiting" : "open");
    appendAudit(db, {
      projectId: ctx.projectId,
      actor: ctx.agentId,
      action,
      target: thread.id,
      detail: { toRole: input.toRole, delivered: recipients.length },
    });
    return { threadId: thread.id, messageId: msg.id, delivered: recipients.length };
  });
  return run.immediate();
}

/** Open a thread and send a question to every agent holding `toRole`. */
export function ask(db: Db, ctx: AuthContext, input: AskInput): AskResult {
  requireMayMessage(db, ctx, input.toRole, "message.ask");
  const recipients = recipientsForRole(db, ctx.projectId, input.toRole, ctx.agentId);
  return openThread(db, ctx, { ...input, kind: "question" }, recipients, "message.ask");
}

/** Tell the lead that the sender is stuck. */
export function blocker(db: Db, ctx: AuthContext, input: Omit<AskInput, "toRole">): AskResult {
  requireMayMessage(db, ctx, "lead", "message.blocker");
  const recipients = recipientsForRole(db, ctx.projectId, "lead", ctx.agentId);
  return openThread(db, ctx, { ...input, kind: "blocker", toRole: "lead" }, recipients, "message.blocker");
}

/** Send a message to every other active agent in the project. Lead only. */
export function broadcast(db: Db, ctx: AuthContext, input: Omit<AskInput, "toRole">): AskResult {
  if (ctx.role !== "lead") {
    denyByPolicy(db, ctx, "message.broadcast", ctx.projectId, "only the lead may broadcast");
  }
  const recipients = db
    .prepare("SELECT id FROM agents WHERE project_id = ? AND revoked_at IS NULL AND id <> ?")
    .all(ctx.projectId, ctx.agentId) as IdRow[];
  return openThread(
    db,
    ctx,
    { ...input, kind: "broadcast", toRole: null },
    recipients.map((r) => r.id),
    "message.broadcast",
  );
}

export interface ReplyInput {
  threadId: string;
  body: string;
  refs?: unknown;
  cohortRefs?: unknown;
  gateReport?: unknown;
}

export interface ReplyResult {
  messageId: string;
  delivered: number;
}

/** The reply was refused because a human must settle the thread first. */
export interface ReplyEscalated extends Escalated {
  message: string;
}

/**
 * Reply in a thread; delivers to the thread's participants. A reply past the exchange cap
 * is not stored: it hands the thread to a human instead, as does any reply after that.
 */
export function reply(db: Db, ctx: AuthContext, input: ReplyInput): ReplyResult | ReplyEscalated {
  const thread = requireThread(db, ctx.projectId, input.threadId);
  requireMayAnswer(db, ctx, thread, "message.reply");
  const caps = capsFor(db, ctx.projectId);
  requireTextSize(caps, input.body);
  requireRate(db, ctx, caps);
  const run = db.transaction((): ReplyResult | ReplyEscalated => {
    const open = openEscalationFor(db, thread.id);
    if (open) {
      return { escalation: open, created: false, message: "this thread is waiting for a human ruling" };
    }
    if (exchangeCount(db, thread.id) >= caps.exchangesPerThread) {
      const reason = `exchange cap reached (${String(caps.exchangesPerThread)} agent replies)`;
      const escalated = openEscalation(db, ctx.projectId, thread.id, reason, ctx.agentId);
      return { ...escalated, message: `${reason}; the thread now waits for a human ruling` };
    }
    const msg = createMessage(db, {
      threadId: thread.id,
      fromAgent: ctx.agentId,
      type: "answer",
      body: input.body,
      refs: input.refs,
      cohortRefs: input.cohortRefs,
      gateReport: input.gateReport,
    });
    const recipients = threadParticipants(db, thread.id, thread.createdBy, ctx.agentId);
    for (const agentId of recipients) queueDelivery(db, msg.id, agentId);
    setThreadState(db, thread.id, "answered");
    appendAudit(db, {
      projectId: ctx.projectId,
      actor: ctx.agentId,
      action: "message.reply",
      target: thread.id,
      detail: { delivered: recipients.length },
    });
    return { messageId: msg.id, delivered: recipients.length };
  });
  return run.immediate();
}

export function inbox(db: Db, ctx: AuthContext): Message[] {
  return inboxFor(db, ctx.agentId);
}

export function markMessageRead(db: Db, ctx: AuthContext, messageId: string): boolean {
  return markRead(db, messageId, ctx.agentId);
}
