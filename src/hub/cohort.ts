import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import { setCohortStatus, COHORT_STATUSES, type CohortStatus } from "./db/repo/agents.ts";
import { oneOf } from "../shared/schema.ts";

/**
 * An agent reports its own Cohort status (book sections 3.5, 4). The hub stores the
 * report and timestamps it; it holds no Cohort code and never contacts Cohort.
 */
export function reportCohortStatus(db: Db, ctx: AuthContext, status: unknown): CohortStatus {
  const value = oneOf(status, COHORT_STATUSES, "status");
  setCohortStatus(db, ctx.agentId, value, ctx.agentId);
  return value;
}
