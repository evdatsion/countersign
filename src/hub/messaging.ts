import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import type { Message } from "./db/repo/messages.ts";
import { createThread, getThread, setThreadState } from "./db/repo/threads.ts";
import { createMessage } from "./db/repo/messages.ts";
import { queueDelivery, inboxFor, markRead } from "./db/repo/deliveries.ts";
import { appendAudit } from "./audit.ts";
import { CountersignError } from "../shared/errors.ts";

interface IdRow {
  id: string;
}

/** Interactive, non-revoked agents in a project that hold a given role. */
function recipientsForRole(db: Db, projectId: string, role: string, exceptAgent: string): string[] {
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

/** Open a thread and send a question to every agent holding `toRole`. */
export function ask(db: Db, ctx: AuthContext, input: AskInput): AskResult {
  const run = db.transaction((): AskResult => {
    const thread = createThread(db, {
      projectId: ctx.projectId,
      kind: "question",
      subject: input.subject ?? null,
      createdBy: ctx.agentId,
    });
    const msg = createMessage(db, {
      threadId: thread.id,
      fromAgent: ctx.agentId,
      toRole: input.toRole,
      type: "question",
      body: input.body,
      refs: input.refs,
      cohortRefs: input.cohortRefs,
      gateReport: input.gateReport,
    });
    const recipients = recipientsForRole(db, ctx.projectId, input.toRole, ctx.agentId);
    for (const agentId of recipients) queueDelivery(db, msg.id, agentId);
    setThreadState(db, thread.id, recipients.length > 0 ? "waiting" : "open");
    appendAudit(db, {
      projectId: ctx.projectId,
      actor: ctx.agentId,
      action: "message.ask",
      target: thread.id,
      detail: { toRole: input.toRole, delivered: recipients.length },
    });
    return { threadId: thread.id, messageId: msg.id, delivered: recipients.length };
  });
  return run();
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

/** Reply in a thread; delivers to the thread's participants. */
export function reply(db: Db, ctx: AuthContext, input: ReplyInput): ReplyResult {
  const thread = getThread(db, input.threadId);
  if (!thread || thread.projectId !== ctx.projectId) {
    throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "thread not found");
  }
  const run = db.transaction((): ReplyResult => {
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
  return run();
}

export function inbox(db: Db, ctx: AuthContext): Message[] {
  return inboxFor(db, ctx.agentId);
}

export function markMessageRead(db: Db, ctx: AuthContext, messageId: string): boolean {
  return markRead(db, messageId, ctx.agentId);
}
