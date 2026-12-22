import type { Db } from "../open.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import { CountersignError } from "../../../shared/errors.ts";

export type EscalationState = "open" | "resolved" | "dismissed";

export const ESCALATION_STATES: readonly EscalationState[] = ["open", "resolved", "dismissed"];

/** A thread waiting for, or settled by, a human (book section 4). */
export interface Escalation {
  id: string;
  threadId: string;
  projectId: string;
  reason: string;
  /** The human expected to decide: the project's first lead member, if there is one. */
  assignedMember: string | null;
  state: EscalationState;
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

interface EscalationRow {
  id: string;
  thread_id: string;
  project_id: string;
  reason: string;
  assigned_member: string | null;
  state: EscalationState;
  resolution: string | null;
  created_at: string;
  resolved_at: string | null;
}

const SELECT = "SELECT e.*, t.project_id FROM escalations e JOIN threads t ON t.id = e.thread_id";

function map(r: EscalationRow): Escalation {
  return {
    id: r.id,
    threadId: r.thread_id,
    projectId: r.project_id,
    reason: r.reason,
    assignedMember: r.assigned_member,
    state: r.state,
    resolution: r.resolution,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
}

/** Load an escalation, or throw `COUNTERSIGN_E_NOTFOUND`. */
export function getEscalation(db: Db, id: string): Escalation {
  const r = db.prepare(`${SELECT} WHERE e.id = ?`).get(id) as EscalationRow | undefined;
  if (!r) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "escalation not found");
  return map(r);
}

export function openEscalationFor(db: Db, threadId: string): Escalation | undefined {
  const r = db.prepare(`${SELECT} WHERE e.thread_id = ? AND e.state = 'open'`).get(threadId) as
    | EscalationRow
    | undefined;
  return r ? map(r) : undefined;
}

/** List a project's escalations, optionally by state, oldest first. */
export function listEscalations(db: Db, projectId: string, state?: EscalationState): Escalation[] {
  const rows = db
    .prepare(`${SELECT} WHERE t.project_id = @projectId AND (@state IS NULL OR e.state = @state) ORDER BY e.rowid ASC`)
    .all({ projectId, state: state ?? null }) as EscalationRow[];
  return rows.map(map);
}

export function insertEscalation(db: Db, projectId: string, threadId: string, reason: string): Escalation {
  const id = newId("esc");
  const lead = db
    .prepare("SELECT id FROM members WHERE project_id = ? AND human_role = 'lead' ORDER BY rowid ASC LIMIT 1")
    .get(projectId) as { id: string } | undefined;
  db.prepare(
    "INSERT INTO escalations (id, thread_id, reason, assigned_member, state, created_at) VALUES (?, ?, ?, ?, 'open', ?)",
  ).run(id, threadId, reason, lead?.id ?? null, nowIso());
  return getEscalation(db, id);
}

/** Settle an open escalation. Settling twice is `COUNTERSIGN_E_STATE` (HTTP 409). */
export function settleEscalation(
  db: Db,
  id: string,
  state: "resolved" | "dismissed",
  resolution: string | null,
): Escalation {
  const info = db
    .prepare("UPDATE escalations SET state = ?, resolution = ?, resolved_at = ? WHERE id = ? AND state = 'open'")
    .run(state, resolution, nowIso(), id);
  const current = getEscalation(db, id);
  if (info.changes === 0) {
    throw new CountersignError("COUNTERSIGN_E_STATE", `escalation is already ${current.state}`);
  }
  return current;
}
