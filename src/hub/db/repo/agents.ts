import type { Db } from "../open.ts";
import type { AgentKind } from "../../roles.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import { newToken } from "../../tokens.ts";
import { appendAudit } from "../../audit.ts";

/** An agent's self-reported Cohort state (book section 4). */
export type CohortStatus = "unknown" | "ok" | "unavailable" | "incompatible";

export const COHORT_STATUSES: readonly CohortStatus[] = [
  "unknown",
  "ok",
  "unavailable",
  "incompatible",
];

export interface Agent {
  id: string;
  projectId: string;
  memberId: string | null;
  kind: AgentKind;
  role: string;
  revokedAt: string | null;
  cohortStatus: CohortStatus;
  cohortCheckedAt: string | null;
  createdAt: string;
}

export interface CreatedAgent {
  agent: Agent;
  /** The bearer token, shown to the caller once and never retrievable again. */
  token: string;
}

export interface NewAgent {
  projectId: string;
  memberId?: string | null;
  kind: AgentKind;
  role: string;
}

interface AgentRow {
  id: string;
  project_id: string;
  member_id: string | null;
  kind: AgentKind;
  role: string;
  revoked_at: string | null;
  cohort_status: CohortStatus;
  cohort_checked_at: string | null;
  created_at: string;
}

export function createAgent(db: Db, input: NewAgent, actor: string): CreatedAgent {
  const id = newId("agt");
  const createdAt = nowIso();
  const { token, hash } = newToken();
  const memberId = input.memberId ?? null;
  db.prepare(
    "INSERT INTO agents (id, project_id, member_id, kind, role, token_hash, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, input.projectId, memberId, input.kind, input.role, hash, null, createdAt);
  appendAudit(db, {
    projectId: input.projectId,
    actor,
    action: "agent.create",
    target: id,
    detail: { kind: input.kind, role: input.role },
  });
  return {
    agent: {
      id,
      projectId: input.projectId,
      memberId,
      kind: input.kind,
      role: input.role,
      revokedAt: null,
      cohortStatus: "unknown",
      cohortCheckedAt: null,
      createdAt,
    },
    token,
  };
}

export function getAgent(db: Db, id: string): Agent | undefined {
  const r = db
    .prepare(
      "SELECT id, project_id, member_id, kind, role, revoked_at, cohort_status, cohort_checked_at, created_at FROM agents WHERE id = ?",
    )
    .get(id) as AgentRow | undefined;
  return r
    ? {
        id: r.id,
        projectId: r.project_id,
        memberId: r.member_id,
        kind: r.kind,
        role: r.role,
        revokedAt: r.revoked_at,
        cohortStatus: r.cohort_status,
        cohortCheckedAt: r.cohort_checked_at,
        createdAt: r.created_at,
      }
    : undefined;
}

/**
 * Record an agent's self-reported Cohort status and stamp the time it was checked.
 * The hub only stores the report; it never talks to Cohort itself.
 */
export function setCohortStatus(db: Db, agentId: string, status: CohortStatus, actor: string): void {
  const checkedAt = nowIso();
  const info = db
    .prepare("UPDATE agents SET cohort_status = ?, cohort_checked_at = ? WHERE id = ?")
    .run(status, checkedAt, agentId);
  if (info.changes === 0) return;
  const agent = getAgent(db, agentId);
  if (agent) {
    appendAudit(db, {
      projectId: agent.projectId,
      actor,
      action: "cohort.status",
      target: agentId,
      detail: { status, checkedAt },
    });
  }
}

/** Revoke an agent's token. Idempotent: revoking twice keeps the first time. */
export function revokeAgent(db: Db, id: string, actor: string): boolean {
  const info = db
    .prepare("UPDATE agents SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
    .run(nowIso(), id);
  if (info.changes > 0) {
    const agent = getAgent(db, id);
    if (agent) {
      appendAudit(db, { projectId: agent.projectId, actor, action: "agent.revoke", target: id });
    }
    return true;
  }
  return false;
}
