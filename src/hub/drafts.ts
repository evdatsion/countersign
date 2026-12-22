import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import { appendAudit } from "./audit.ts";
import { capsFor, requireTextSize } from "./caps.ts";
import { requireThread, setThreadState } from "./db/repo/threads.ts";
import { createMessage } from "./db/repo/messages.ts";
import { queueDelivery } from "./db/repo/deliveries.ts";
import { createLesson, type Lesson } from "./db/repo/lessons.ts";
import { openEscalationFor } from "./db/repo/escalations.ts";
import { createDraft, getDraft, settleDraft, type Draft } from "./db/repo/drafts.ts";
import { ADMIN_OPERATOR } from "./roles.ts";
import { CountersignError } from "../shared/errors.ts";

/**
 * Held answer drafts (book section 5.2). The head responder (a lead agent token) proposes a
 * decision answer; a logged-in lead then approves it — delivering the answer to the thread
 * and drafting a pending lesson — or discards it. Approval is never done by an agent token;
 * creation is never done by a non-lead.
 */

export interface NewDraftInput {
  threadId: string;
  answer: string;
  refs?: unknown;
  cohortRefs?: unknown;
  confidence: number;
  gateReport?: unknown;
}

/** The head responder stores a held draft. Lead agent token only; others are refused. */
export function createDraftAs(db: Db, ctx: AuthContext, input: NewDraftInput): Draft {
  if (ctx.role !== "lead") {
    appendAudit(db, {
      projectId: ctx.projectId,
      actor: ctx.agentId,
      action: "draft.create.denied",
      target: input.threadId.slice(0, 64),
      detail: { role: ctx.role },
    });
    throw new CountersignError("COUNTERSIGN_E_SCOPE", "only the head responder (a lead agent) may hold a draft");
  }
  const thread = requireThread(db, ctx.projectId, input.threadId);
  if (input.answer.trim().length === 0) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", "a draft needs answer text");
  }
  if (typeof input.confidence !== "number" || input.confidence < 0 || input.confidence > 1) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", "confidence must be a number in 0..1");
  }
  requireTextSize(capsFor(db, ctx.projectId), input.answer);
  const draft = createDraft(db, {
    projectId: ctx.projectId,
    threadId: thread.id,
    fromAgent: ctx.agentId,
    answer: input.answer,
    refs: input.refs,
    cohortRefs: input.cohortRefs,
    confidence: input.confidence,
  });
  appendAudit(db, {
    projectId: ctx.projectId,
    actor: ctx.agentId,
    action: "draft.create",
    target: draft.id,
    detail: { threadId: thread.id, confidence: input.confidence },
  });
  return draft;
}

/** Agents the answer should reach: everyone party to the thread except the responder itself. */
function recipients(db: Db, threadId: string, createdBy: string, exceptAgent: string): string[] {
  const rows = db
    .prepare(
      "SELECT DISTINCT from_agent AS id FROM messages WHERE thread_id = @t " +
        "UNION SELECT d.agent_id FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.thread_id = @t",
    )
    .all({ t: threadId }) as { id: string }[];
  const set = new Set(rows.map((r) => r.id));
  set.add(createdBy);
  set.delete(exceptAgent);
  set.delete(ADMIN_OPERATOR);
  return [...set];
}

/**
 * A lead approves a held draft. In one transaction: deliver the answer to the thread as the
 * proposing responder agent, mark the thread answered, draft a pending lesson from the
 * decision, and mark the draft sent. Refused if the thread is already with a human.
 */
export function approveDraft(db: Db, id: string, memberId: string): { draft: Draft; lesson: Lesson } {
  const run = db.transaction(() => {
    const draft = getDraft(db, id);
    if (draft.state !== "pending") {
      throw new CountersignError("COUNTERSIGN_E_STATE", `draft already ${draft.state}`);
    }
    if (openEscalationFor(db, draft.threadId)) {
      throw new CountersignError(
        "COUNTERSIGN_E_STATE",
        "this thread is waiting for a human ruling; settle the escalation instead",
      );
    }
    const thread = requireThread(db, draft.projectId, draft.threadId);
    const msg = createMessage(db, {
      threadId: thread.id,
      fromAgent: draft.fromAgent,
      type: "answer",
      body: draft.answer,
      refs: draft.refs,
      cohortRefs: draft.cohortRefs,
    });
    for (const agentId of recipients(db, thread.id, thread.createdBy, draft.fromAgent)) {
      queueDelivery(db, msg.id, agentId);
    }
    setThreadState(db, thread.id, "answered");
    const lesson = createLesson(
      db,
      { projectId: draft.projectId, threadId: thread.id, sourceKind: "decision_answer", sourceId: draft.id, text: draft.answer },
      memberId,
    );
    settleDraft(db, id, "sent", memberId);
    appendAudit(db, {
      projectId: draft.projectId,
      actor: memberId,
      action: "draft.approve",
      target: id,
      detail: { threadId: thread.id, messageId: msg.id, lessonId: lesson.id },
    });
    return { draft: getDraft(db, id), lesson };
  });
  return run.immediate();
}

/** A lead discards a held draft; nothing is delivered and no lesson is drafted. */
export function discardDraft(db: Db, id: string, memberId: string): Draft {
  const run = db.transaction((): Draft => {
    const draft = settleDraft(db, id, "discarded", memberId);
    appendAudit(db, {
      projectId: draft.projectId,
      actor: memberId,
      action: "draft.discard",
      target: id,
      detail: { threadId: draft.threadId },
    });
    return draft;
  });
  return run.immediate();
}
