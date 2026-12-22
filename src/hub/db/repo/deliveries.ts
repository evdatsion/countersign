import type { Db } from "../open.ts";
import { nowIso } from "../../../shared/time.ts";
import type { Message } from "./messages.ts";
import { ADMIN_OPERATOR, HUMAN_SENDER_ROLE } from "../../roles.ts";

export type DeliveryState = "queued" | "delivered" | "read";

export function queueDelivery(db: Db, messageId: string, agentId: string): void {
  db.prepare(
    "INSERT INTO deliveries (message_id, agent_id, state, delivered_at) VALUES (?, ?, 'queued', NULL) " +
      "ON CONFLICT(message_id, agent_id) DO NOTHING",
  ).run(messageId, agentId);
}

export function markDelivered(db: Db, messageId: string, agentId: string): void {
  db.prepare(
    "UPDATE deliveries SET state = 'delivered', delivered_at = ? WHERE message_id = ? AND agent_id = ? AND state = 'queued'",
  ).run(nowIso(), messageId, agentId);
}

/** Mark one delivery read. Returns true if a queued/delivered row was updated. */
export function markRead(db: Db, messageId: string, agentId: string): boolean {
  const info = db
    .prepare(
      "UPDATE deliveries SET state = 'read' WHERE message_id = ? AND agent_id = ? AND state IN ('queued','delivered')",
    )
    .run(messageId, agentId);
  return info.changes > 0;
}

/** An unread message, with the state its thread is in now. */
export interface InboxItem extends Message {
  threadState: string;
}

interface MessageRow {
  id: string;
  thread_id: string;
  from_agent: string;
  from_role: string | null;
  to_role: string | null;
  to_agent: string | null;
  type: string;
  body: string;
  refs_json: string | null;
  cohort_refs_json: string | null;
  gate_report_json: string | null;
  created_at: string;
}

/**
 * Unread (queued or delivered) messages for an agent, oldest first. The sender's current
 * role is joined from the agents table so delivery can fence the message with an
 * authoritative role (book 6.2); it is never taken from client input.
 * Messages the human operator sent carry the reserved human role.
 */
export function inboxFor(db: Db, agentId: string): InboxItem[] {
  const rows = db
    .prepare(
      "SELECT m.*, a.role AS from_role, t.state AS thread_state FROM messages m " +
        "JOIN threads t ON t.id = m.thread_id " +
        "JOIN deliveries d ON d.message_id = m.id " +
        "LEFT JOIN agents a ON a.id = m.from_agent " +
        "WHERE d.agent_id = ? AND d.state IN ('queued','delivered') ORDER BY m.rowid ASC",
    )
    .all(agentId) as (MessageRow & { thread_state: string })[];
  return rows.map((r) => ({
    id: r.id,
    threadId: r.thread_id,
    fromAgent: r.from_agent,
    fromRole: r.from_agent === ADMIN_OPERATOR ? HUMAN_SENDER_ROLE : r.from_role,
    toRole: r.to_role,
    toAgent: r.to_agent,
    type: r.type,
    body: r.body,
    refs: r.refs_json === null ? null : JSON.parse(r.refs_json),
    cohortRefs: r.cohort_refs_json === null ? null : JSON.parse(r.cohort_refs_json),
    gateReport: r.gate_report_json === null ? null : JSON.parse(r.gate_report_json),
    createdAt: r.created_at,
    threadState: r.thread_state,
  }));
}
