import type { Db } from "./db/open.ts";
import { hashToken } from "./tokens.ts";
import { CountersignError } from "../shared/errors.ts";

export interface AuthContext {
  agentId: string;
  projectId: string;
  role: string;
  kind: string;
}

interface AgentAuthRow {
  id: string;
  project_id: string;
  role: string;
  kind: string;
  revoked_at: string | null;
}

/**
 * Resolve a bearer token to its agent. Throws `COUNTERSIGN_E_AUTH` for an
 * unknown token and `COUNTERSIGN_E_REVOKED` for a revoked one.
 */
export function authenticate(db: Db, token: string): AuthContext {
  const hash = hashToken(token);
  const row = db
    .prepare("SELECT id, project_id, role, kind, revoked_at FROM agents WHERE token_hash = ?")
    .get(hash) as AgentAuthRow | undefined;
  if (!row) {
    throw new CountersignError("COUNTERSIGN_E_AUTH", "unknown token");
  }
  if (row.revoked_at !== null) {
    throw new CountersignError("COUNTERSIGN_E_REVOKED", "token revoked");
  }
  return { agentId: row.id, projectId: row.project_id, role: row.role, kind: row.kind };
}

/** Enforce that an authenticated agent belongs to the given project. */
export function requireProject(ctx: AuthContext, projectId: string): void {
  if (ctx.projectId !== projectId) {
    throw new CountersignError("COUNTERSIGN_E_SCOPE", "token is not valid for this project");
  }
}
