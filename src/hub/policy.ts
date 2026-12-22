import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import type { Thread } from "./db/repo/threads.ts";
import { DEFAULT_ROLES, type RolePolicy } from "./roles.ts";
import { getRole } from "./db/repo/roles.ts";
import { appendAudit } from "./audit.ts";
import { CountersignError } from "../shared/errors.ts";
import { isPlainObject, isString } from "../shared/schema.ts";

/**
 * Role policy enforcement (book sections 5.1, 7.4). Decisions use the role stored for the
 * authenticated agent, never anything the client claims, and default to refusal: a role
 * with no policy, or a malformed one, may do nothing.
 */

const ANSWER_SCOPES: readonly unknown[] = ["everything", "own_threads", "review_replies", "none"];

function isRolePolicy(value: unknown): value is RolePolicy {
  if (!isPlainObject(value)) return false;
  const to = value["canMessage"];
  const messageOk = to === "everyone" || to === "nobody" || (Array.isArray(to) && to.every(isString));
  return messageOk && ANSWER_SCOPES.includes(value["canAnswer"]);
}

/** The project's stored policy for a role, else the built-in default, else undefined. */
export function policyFor(db: Db, projectId: string, role: string): RolePolicy | undefined {
  const stored: unknown = getRole(db, projectId, role);
  if (stored !== undefined) return isRolePolicy(stored) ? stored : undefined;
  return Object.hasOwn(DEFAULT_ROLES, role) ? DEFAULT_ROLES[role] : undefined;
}

export function mayMessage(policy: RolePolicy | undefined, toRole: string): boolean {
  if (!policy || policy.canMessage === "nobody") return false;
  return policy.canMessage === "everyone" || policy.canMessage.includes(toRole);
}

/** Whether a role may send anything at all (used for lesson suggestions). */
export function mayContribute(policy: RolePolicy | undefined): boolean {
  if (!policy || policy.canMessage === "nobody") return false;
  return policy.canMessage === "everyone" || policy.canMessage.length > 0;
}

/** Whether an agent created the thread, wrote in it, or was delivered a message in it. */
export function isParty(db: Db, thread: Thread, agentId: string): boolean {
  if (thread.createdBy === agentId) return true;
  const row = db
    .prepare(
      "SELECT 1 FROM messages m LEFT JOIN deliveries d ON d.message_id = m.id AND d.agent_id = ? " +
        "WHERE m.thread_id = ? AND (m.from_agent = ? OR d.agent_id IS NOT NULL) LIMIT 1",
    )
    .get(agentId, thread.id, agentId);
  return row !== undefined;
}

/** Audit a refused action, then throw `COUNTERSIGN_E_POLICY` (HTTP 403). */
export function denyByPolicy(
  db: Db,
  ctx: AuthContext,
  action: string,
  target: string,
  message: string,
): never {
  appendAudit(db, {
    projectId: ctx.projectId,
    actor: ctx.agentId,
    action: `${action}.denied`,
    target,
    detail: { role: ctx.role },
  });
  throw new CountersignError("COUNTERSIGN_E_POLICY", message);
}

/** Refuse unless the caller's role may open a message to `toRole`. */
export function requireMayMessage(db: Db, ctx: AuthContext, toRole: string, action: string): void {
  if (mayMessage(policyFor(db, ctx.projectId, ctx.role), toRole)) return;
  denyByPolicy(db, ctx, action, toRole.slice(0, 64), `role ${ctx.role} may not message that role`);
}

/** Refuse unless the caller's role may write in this thread. */
export function requireMayAnswer(db: Db, ctx: AuthContext, thread: Thread, action: string): void {
  const scope = policyFor(db, ctx.projectId, ctx.role)?.canAnswer ?? "none";
  if (scope === "everything") return;
  if (scope !== "none" && isParty(db, thread, ctx.agentId)) return;
  denyByPolicy(db, ctx, action, thread.id, `role ${ctx.role} may not write in this thread`);
}
