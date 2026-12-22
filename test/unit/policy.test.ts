import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { setRole } from "../../src/hub/db/repo/roles.ts";
import { readAudit } from "../../src/hub/audit.ts";
import { ask } from "../../src/hub/messaging.ts";
import {
  policyFor,
  mayMessage,
  mayContribute,
  isParty,
  requireMayMessage,
} from "../../src/hub/policy.ts";
import type { AuthContext } from "../../src/hub/auth.ts";
import { getThread } from "../../src/hub/db/repo/threads.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

function setup() {
  const db = openDb(":memory:");
  const project = createProject(db, "P", "owner");
  const ctxFor = (role: string): AuthContext => {
    const { agent } = createAgent(db, { projectId: project.id, kind: "interactive", role }, "owner");
    return { agentId: agent.id, projectId: project.id, role, kind: "interactive" };
  };
  return { db, project, ctxFor };
}

const isPolicyError = (e: unknown): boolean => isCountersignError(e) && e.code === "COUNTERSIGN_E_POLICY";

test("the default matrix applies when a project stores no policy", () => {
  const { db, project } = setup();
  assert.equal(mayMessage(policyFor(db, project.id, "lead"), "observer"), true);
  assert.equal(mayMessage(policyFor(db, project.id, "engineer"), "lead"), true);
  assert.equal(mayMessage(policyFor(db, project.id, "engineer"), "reviewer"), true);
  assert.equal(mayMessage(policyFor(db, project.id, "engineer"), "engineer"), false);
  assert.equal(mayMessage(policyFor(db, project.id, "reviewer"), "engineer"), false);
  assert.equal(mayMessage(policyFor(db, project.id, "observer"), "lead"), false);
});

test("an unknown role, a prototype key, or a malformed stored policy may do nothing", () => {
  const { db, project } = setup();
  assert.equal(policyFor(db, project.id, "contractor"), undefined);
  assert.equal(policyFor(db, project.id, "toString"), undefined);
  db.prepare("INSERT INTO roles (project_id, name, policy_json) VALUES (?, 'odd', ?)").run(
    project.id,
    JSON.stringify({ canMessage: 7, canAnswer: "everything" }),
  );
  assert.equal(policyFor(db, project.id, "odd"), undefined);
  assert.equal(mayMessage(undefined, "lead"), false);
  assert.equal(mayContribute(undefined), false);
});

test("a stored project policy overrides the default", () => {
  const { db, project, ctxFor } = setup();
  setRole(db, project.id, "engineer", { canMessage: [], canAnswer: "own_threads" });
  const eng = ctxFor("engineer");
  assert.throws(() => ask(db, eng, { toRole: "lead", body: "hi" }), isPolicyError);
  assert.equal(mayContribute(policyFor(db, project.id, "engineer")), false);
});

test("a refused message is audited and nothing is stored", () => {
  const { db, project, ctxFor } = setup();
  const eng = ctxFor("engineer");
  assert.throws(() => requireMayMessage(db, eng, "engineer", "message.ask"), isPolicyError);
  assert.throws(() => ask(db, eng, { toRole: "observer", body: "psst" }), isPolicyError);
  const denied = readAudit(db, project.id).filter((a) => a.action === "message.ask.denied");
  assert.equal(denied.length, 2);
  assert.equal(denied[0]!.actor, eng.agentId);
  const n = db.prepare("SELECT count(*) AS n FROM messages").get() as { n: number };
  assert.equal(n.n, 0);
});

test("party: the creator, a recipient, and a writer; not an outsider", () => {
  const { db, ctxFor } = setup();
  const lead = ctxFor("lead");
  const eng = ctxFor("engineer");
  const outsider = ctxFor("reviewer");
  const { threadId } = ask(db, eng, { toRole: "lead", body: "q" });
  const thread = getThread(db, threadId)!;
  assert.equal(isParty(db, thread, eng.agentId), true);
  assert.equal(isParty(db, thread, lead.agentId), true);
  assert.equal(isParty(db, thread, outsider.agentId), false);
});

test("the human sender role is reserved", () => {
  const { db, project } = setup();
  assert.throws(
    () => setRole(db, project.id, "human", { canMessage: "everyone", canAnswer: "everything" }),
    (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_SCHEMA",
  );
});
