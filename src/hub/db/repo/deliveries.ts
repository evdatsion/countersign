import type { Db } from "../open.ts";
import { nowIso } from "../../../shared/time.ts";
import type { Message } from "./messages.ts";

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

interface MessageRow {
  id: string;
  thread_id: string;
  from_agent: string;
  to_role: string | null;
  to_agent: string | null;
  type: string;
  body: string;
  refs_json: string | null;
  cohort_refs_json: string | null;
  gate_report_json: string | null;
  created_at: string;
}

/** Unread (queued or delivered) messages for an agent, oldest first. */
export function inboxFor(db: Db, agentId: string): Message[] {
  const rows = db
    .prepare(
      "SELECT m.* FROM messages m JOIN deliveries d ON d.message_id = m.id " +
        "WHERE d.agent_id = ? AND d.state IN ('queued','delivered') ORDER BY m.rowid ASC",
    )
    .all(agentId) as MessageRow[];
  return rows.map((r) => ({
    id: r.id,
    threadId: r.thread_id,
    fromAgent: r.from_agent,
    toRole: r.to_role,
    toAgent: r.to_agent,
    type: r.type,
    body: r.body,
    refs: r.refs_json === null ? null : JSON.parse(r.refs_json),
    cohortRefs: r.cohort_refs_json === null ? null : JSON.parse(r.cohort_refs_json),
    gateReport: r.gate_report_json === null ? null : JSON.parse(r.gate_report_json),
    createdAt: r.created_at,
  }));
}
