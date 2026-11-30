import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject, getProject } from "../../src/hub/db/repo/projects.ts";
import { createMember, getMember } from "../../src/hub/db/repo/members.ts";
import { createAgent, getAgent, revokeAgent } from "../../src/hub/db/repo/agents.ts";
import { seedDefaultRoles, getRole, setRole } from "../../src/hub/db/repo/roles.ts";
import { readAudit } from "../../src/hub/audit.ts";

test("project create and read", () => {
  const db = openDb(":memory:");
  const p = createProject(db, "Demo", "owner");
  assert.match(p.id, /^prj-/);
  assert.deepEqual(getProject(db, p.id), p);
  assert.equal(getProject(db, "prj-missing"), undefined);
  db.close();
});

test("member create and read", () => {
  const db = openDb(":memory:");
  const p = createProject(db, "Demo", "owner");
  const m = createMember(db, { projectId: p.id, displayName: "Alice", humanRole: "lead" }, "owner");
  assert.deepEqual(getMember(db, m.id), m);
  db.close();
});

test("agent create returns a one-time token; getAgent never exposes it", () => {
  const db = openDb(":memory:");
  const p = createProject(db, "Demo", "owner");
  const created = createAgent(db, { projectId: p.id, kind: "interactive", role: "engineer" }, "owner");
  assert.match(created.token, /^cs_/);
  const fetched = getAgent(db, created.agent.id);
  assert.ok(fetched);
  assert.equal("token" in fetched, false);
  assert.equal(fetched.revokedAt, null);
  db.close();
});

test("revokeAgent is idempotent and every write is audited in order", () => {
  const db = openDb(":memory:");
  const p = createProject(db, "Demo", "owner");
  const { agent } = createAgent(db, { projectId: p.id, kind: "interactive", role: "engineer" }, "owner");
  assert.equal(revokeAgent(db, agent.id, "lead"), true);
  assert.equal(revokeAgent(db, agent.id, "lead"), false);
  assert.ok(getAgent(db, agent.id)!.revokedAt);
  assert.deepEqual(
    readAudit(db, p.id).map((a) => a.action),
    ["project.create", "agent.create", "agent.revoke"],
  );
  db.close();
});

test("default roles seed, read, and custom upsert", () => {
  const db = openDb(":memory:");
  const p = createProject(db, "Demo", "owner");
  seedDefaultRoles(db, p.id);
  assert.equal(getRole(db, p.id, "lead")!.canAnswer, "everything");
  assert.equal(getRole(db, p.id, "observer")!.canMessage, "nobody");
  setRole(db, p.id, "engineer", { canMessage: ["lead"], canAnswer: "none" });
  assert.deepEqual(getRole(db, p.id, "engineer"), { canMessage: ["lead"], canAnswer: "none" });
  assert.equal(getRole(db, p.id, "nope"), undefined);
  db.close();
});
