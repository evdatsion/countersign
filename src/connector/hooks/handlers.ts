import type { HubClient } from "../hubClient.ts";
import type { CohortClient } from "../cohort/client.ts";
import { loadCohortBrief } from "../cohort/brief.ts";
import { fenceMessage } from "../../shared/fence.ts";

/**
 * Delivery hook logic (book sections 3.3, 6.2). These functions are pure over their
 * clients so they can be tested without a real Claude Code session or hub process.
 *
 * Messages are fenced as data before injection, and marked read only after a successful
 * fetch (at-least-once, deduplicated by message id: a message already marked read does
 * not come back on the next inbox fetch).
 */

export interface InboxMessage {
  id: string;
  fromAgent: string;
  /** The sender's role, filled authoritatively by the hub from its DB (book 6.2). */
  fromRole: string | null;
  toRole: string | null;
  threadId: string;
  type: string;
  body: string;
}

interface InboxResponse {
  messages: InboxMessage[];
}

/** Fence each unread message; return the combined block and the ids rendered. */
function renderInbox(messages: InboxMessage[]): { text: string; ids: string[] } {
  if (messages.length === 0) return { text: "", ids: [] };
  const blocks = messages.map((m) =>
    fenceMessage(
      // role is the SENDER's role from the hub DB, never client-supplied.
      { from: m.fromAgent, role: m.fromRole ?? "", thread: m.threadId, type: m.type },
      m.body,
    ),
  );
  return { text: blocks.join("\n\n"), ids: messages.map((m) => m.id) };
}

/** Fetch unread messages, fence them, and mark them read. Returns the fenced block. */
async function deliverInbox(hub: HubClient): Promise<string> {
  const res = (await hub.inbox()) as InboxResponse;
  const { text, ids } = renderInbox(res.messages ?? []);
  // Acknowledge only after a successful fetch and render.
  for (const id of ids) {
    try {
      await hub.read(id);
    } catch {
      // A failed ack is safe: the message simply redelivers next turn.
    }
  }
  return text;
}

const COHORT_REQUIRED_NOTE =
  "Countersign: this project's lead requires team memory (Cohort), and this session could not load it. " +
  "Before doing any project work, stop and ask the person to set up Cohort and run `countersign connect` again.";

async function cohortRequired(hub: HubClient): Promise<boolean> {
  try {
    return ((await hub.me()) as { cohortRequired?: unknown }).cohortRequired === true;
  } catch {
    return false;
  }
}

/**
 * Session start: inject the Cohort brief (if Cohort is configured) followed by any
 * pending inbox messages, all fenced as data.
 */
export async function handleSessionStart(
  hub: HubClient,
  cohort?: CohortClient,
): Promise<{ additionalContext: string }> {
  const parts: string[] = [];
  let memory = "unavailable";
  if (cohort) {
    const brief = await loadCohortBrief(cohort);
    parts.push(brief.text);
    if (brief.ok) memory = "ok";
  }
  try {
    await hub.reportCohortStatus(memory); // the dashboard shows who has team memory
  } catch {
    // Only a status display: never hold up the session for it.
  }
  if (memory !== "ok" && (await cohortRequired(hub))) parts.push(COHORT_REQUIRED_NOTE);
  const inbox = await deliverInbox(hub);
  if (inbox) parts.push(inbox);
  return { additionalContext: parts.join("\n\n") };
}

/** Next-turn delivery: inject pending inbox messages, fenced as data. */
export async function handleUserPromptSubmit(hub: HubClient): Promise<{ additionalContext: string }> {
  return { additionalContext: await deliverInbox(hub) };
}

export interface StopDecision {
  block: boolean;
  reason?: string;
}

/**
 * Stop check: if unread replies are waiting, block once to surface them. The caller
 * passes `alreadyBlocked` (from `stop_hook_active`) so the session can always stop after
 * one block.
 */
export async function handleStop(hub: HubClient, alreadyBlocked: boolean): Promise<StopDecision> {
  if (alreadyBlocked) return { block: false };
  const res = (await hub.inbox()) as InboxResponse;
  const n = (res.messages ?? []).length;
  if (n === 0) return { block: false };
  return {
    block: true,
    reason: `You have ${String(n)} unread Countersign ${n === 1 ? "reply" : "replies"}. Call cs_inbox to read ${n === 1 ? "it" : "them"} before stopping.`,
  };
}
