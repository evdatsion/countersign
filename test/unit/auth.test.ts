import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent, revokeAgent } from "../../src/hub/db/repo/agents.ts";
import { authenticate, requireProject } from "../../src/hub/auth.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

// Two projects, several agents each, as a shared fixture.
const db = openDb(":memory:");
const pA = createProject(db, "A", "owner");
const pB = createProject(db, "B", "owner");
const roles = ["lead", "engineer", "engineer", "reviewer", "background"] as const;
const mk = (projectId: string, role: string) =>
  createAgent(
    db,
    { projectId, kind: role === "background" ? "background" : "interactive", role },
    "owner",
  );
const agentsA = roles.map((r) => mk(pA.id, r));
const agentsB = roles.map((r) => mk(pB.id, r));

// Group 1: each token authenticates to its own agent and project (10 cases).
for (const [proj, list] of [
  [pA, agentsA],
  [pB, agentsB],
] as const) {
  list.forEach((c, i) => {
    test(`auth: ${proj.name} agent ${i} authenticates to itself`, () => {
      const ctx = authenticate(db, c.token);
      assert.equal(ctx.agentId, c.agent.id);
      assert.equal(ctx.projectId, proj.id);
      assert.equal(ctx.role, c.agent.role);
    });
  });
}

// Group 2: project scoping, pass for own and fail for the other (20 cases).
for (const [proj, other, list] of [
  [pA, pB, agentsA],
  [pB, pA, agentsB],
] as const) {
  list.forEach((c, i) => {
    test(`scope: ${proj.name} agent ${i} accepted for its own project`, () => {
      const ctx = authenticate(db, c.token);
      assert.doesNotThrow(() => requireProject(ctx, proj.id));
    });
    test(`scope: ${proj.name} agent ${i} rejected for the other project`, () => {
      const ctx = authenticate(db, c.token);
      assert.throws(
        () => requireProject(ctx, other.id),
        (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_SCOPE",
      );
    });
  });
}

// Group 3: unknown or tampered tokens are rejected (5 cases).
for (const bad of ["cs_unknown", "", `cs_${"A".repeat(43)}`, "not-a-token", `${agentsA[0]!.token}x`]) {
  test(`auth: rejects bad token ${JSON.stringify(bad).slice(0, 14)}`, () => {
    assert.throws(
      () => authenticate(db, bad),
      (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_AUTH",
    );
  });
}

// Group 4: revoked tokens are rejected (runs last so earlier groups see live tokens).
test("auth: revoked tokens are rejected", () => {
  for (const c of agentsB) {
    revokeAgent(db, c.agent.id, "lead");
    assert.throws(
      () => authenticate(db, c.token),
      (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_REVOKED",
    );
  }
});
