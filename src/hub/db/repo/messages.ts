import type { Db } from "../open.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";

export interface Message {
  id: string;
  threadId: string;
  fromAgent: string;
  /** The sender's current role, joined from the agents table on delivery (inbox only). */
  fromRole?: string | null;
  toRole: string | null;
  toAgent: string | null;
  type: string;
  body: string;
  refs: unknown;
  /** Cohort decision ids this message relies on (book section 3.5). */
  cohortRefs: unknown;
  gateReport: unknown;
  createdAt: string;
}

export interface NewMessage {
  threadId: string;
  fromAgent: string;
  toRole?: string | null;
  toAgent?: string | null;
  type: string;
  body: string;
  refs?: unknown;
  cohortRefs?: unknown;
  gateReport?: unknown;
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

function map(r: MessageRow): Message {
  return {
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
  };
}

export function createMessage(db: Db, input: NewMessage): Message {
  const id = newId("msg");
  const createdAt = nowIso();
  const refsJson = input.refs === undefined ? null : JSON.stringify(input.refs);
  const cohortRefsJson = input.cohortRefs === undefined ? null : JSON.stringify(input.cohortRefs);
  const gateJson = input.gateReport === undefined ? null : JSON.stringify(input.gateReport);
  db.prepare(
    "INSERT INTO messages (id, thread_id, from_agent, to_role, to_agent, type, body, refs_json, cohort_refs_json, gate_report_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    input.threadId,
    input.fromAgent,
    input.toRole ?? null,
    input.toAgent ?? null,
    input.type,
    input.body,
    refsJson,
    cohortRefsJson,
    gateJson,
    createdAt,
  );
  return map({
    id,
    thread_id: input.threadId,
    from_agent: input.fromAgent,
    to_role: input.toRole ?? null,
    to_agent: input.toAgent ?? null,
    type: input.type,
    body: input.body,
    refs_json: refsJson,
    cohort_refs_json: cohortRefsJson,
    gate_report_json: gateJson,
    created_at: createdAt,
  });
}

export function getMessage(db: Db, id: string): Message | undefined {
  const r = db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | undefined;
  return r ? map(r) : undefined;
}

export function listThreadMessages(db: Db, threadId: string): Message[] {
  const rows = db
    .prepare("SELECT * FROM messages WHERE thread_id = ? ORDER BY rowid ASC")
    .all(threadId) as MessageRow[];
  return rows.map(map);
}
