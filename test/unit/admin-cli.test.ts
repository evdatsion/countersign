import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { runAdminCli } from "../../src/hub/admin/cli.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { ask } from "../../src/hub/messaging.ts";
import { openEscalation } from "../../src/hub/escalation.ts";

function tempDbWithProject(): { path: string; projectId: string; cleanup: () => void } {
  const path = join(tmpdir(), `cs-admin-${process.pid}-${Date.now()}.db`);
  const db = openDb(path);
  const project = createProject(db, "Demo", "owner");
  db.close();
  return {
    path,
    projectId: project.id,
    cleanup: () => {
      for (const s of ["", "-wal", "-shm"]) rmSync(path + s, { force: true });
    },
  };
}

/** Pull the lesson id out of a "created <id> (pending)" line. */
function idFrom(output: string): string {
  return output.split(" ")[1]!;
}

test("admin CLI creates, approves and lists a lesson; approval is DB-direct", () => {
  const { path, projectId, cleanup } = tempDbWithProject();
  try {
    const created = runAdminCli([path, "create", projectId, "decision_answer", "pin", "donor", "commits"]);
    assert.equal(created.code, 0);
    const id = idFrom(created.output);

    const approved = runAdminCli([path, "approve", id]);
    assert.equal(approved.code, 0);
    assert.match(approved.output, /^approved /);

    const listed = runAdminCli([path, "list", projectId, "approved"]);
    assert.equal(listed.code, 0);
    assert.ok(listed.output.includes(id));
    assert.ok(listed.output.includes("approved"));
  } finally {
    cleanup();
  }
});

test("admin CLI edits only while pending and dismisses", () => {
  const { path, projectId, cleanup } = tempDbWithProject();
  try {
    const id = idFrom(runAdminCli([path, "create", projectId, "agent_suggestion", "draft"]).output);
    assert.equal(runAdminCli([path, "edit", id, "reworded", "text"]).code, 0);
    assert.equal(runAdminCli([path, "dismiss", id]).code, 0);
    // editing after dismissal fails with a non-zero code and a stable error code
    const late = runAdminCli([path, "edit", id, "too", "late"]);
    assert.equal(late.code, 1);
    assert.match(late.output, /COUNTERSIGN_E_STATE/);
  } finally {
    cleanup();
  }
});

test("admin CLI rejects an unknown source kind and a missing lesson", () => {
  const { path, projectId, cleanup } = tempDbWithProject();
  try {
    assert.equal(runAdminCli([path, "create", projectId, "nope", "text"]).code, 2);
    const missing = runAdminCli([path, "approve", "les-missing"]);
    assert.equal(missing.code, 1);
    assert.match(missing.output, /COUNTERSIGN_E_NOTFOUND/);
  } finally {
    cleanup();
  }
});

test("admin CLI prints usage for no command", () => {
  const { path, cleanup } = tempDbWithProject();
  try {
    assert.equal(runAdminCli([path]).code, 2);
  } finally {
    cleanup();
  }
});

test("admin CLI lists, resolves and dismisses escalations and sets caps", () => {
  const { path, projectId, cleanup } = tempDbWithProject();
  try {
    const db = openDb(path);
    const { agent } = createAgent(db, { projectId, kind: "interactive", role: "engineer" }, "owner");
    const ctx = { agentId: agent.id, projectId, role: "engineer", kind: "interactive" };
    const t1 = ask(db, ctx, { toRole: "lead", body: "one" }).threadId;
    const t2 = ask(db, ctx, { toRole: "lead", body: "two" }).threadId;
    const e1 = openEscalation(db, projectId, t1, "scope change", agent.id).escalation.id;
    const e2 = openEscalation(db, projectId, t2, "security", agent.id).escalation.id;
    db.close();

    const listed = runAdminCli([path, "escalations", projectId, "open"]);
    assert.equal(listed.code, 0);
    assert.ok(listed.output.includes(e1) && listed.output.includes(e2));
    assert.equal(runAdminCli([path, "escalations", projectId, "bogus"]).code, 1);

    const resolved = runAdminCli([path, "resolve", e1, "yes,", "in", "scope"]);
    assert.equal(resolved.code, 0);
    assert.match(resolved.output, /drafted lesson les-/);
    assert.equal(runAdminCli([path, "resolve", e1]).code, 2);
    assert.equal(runAdminCli([path, "dismiss-escalation", e2]).code, 0);
    assert.match(runAdminCli([path, "dismiss-escalation", e2]).output, /COUNTERSIGN_E_STATE/);

    assert.match(runAdminCli([path, "caps", projectId]).output, /exchangesPerThread\t6/);
    assert.match(runAdminCli([path, "caps", projectId, "exchangesPerThread", "3"]).output, /exchangesPerThread\t3/);
    assert.equal(runAdminCli([path, "caps", projectId, "exchangesPerThread", "lots"]).code, 1);
    assert.equal(runAdminCli([path, "caps", projectId, "exchangesPerThread"]).code, 2);
  } finally {
    cleanup();
  }
});

test("admin CLI bootstraps a project, its first lead and a fresh invite", () => {
  const { path, cleanup } = tempDbWithProject();
  try {
    const created = runAdminCli([path, "create-project", "New", "project"]);
    assert.equal(created.code, 0);
    const projectId = created.output.split(" ").at(-1)!;
    const db = openDb(path);
    const roles = db.prepare("SELECT name FROM roles WHERE project_id = ? ORDER BY name").all(projectId) as { name: string }[];
    assert.deepEqual(roles.map((r) => r.name), ["engineer", "lead", "observer", "reviewer"]);
    db.close();

    const added = runAdminCli([path, "add-member", projectId, "lead", "Ada", "Lovelace"]);
    assert.equal(added.code, 0);
    assert.match(added.output, /<hub address>\/#\/invite\/inv_[\w-]+/);
    const memberId = added.output.split("\n")[0]!.split(" ").at(-1)!;
    const token = /invite\/(inv_[\w-]+)/.exec(added.output)![1]!;

    const again = runAdminCli([path, "invite", memberId]);
    assert.equal(again.code, 0);
    assert.ok(!again.output.includes(token), "a new invite has a new token");

    assert.equal(runAdminCli([path, "add-member", projectId, "boss", "X"]).code, 1);
    assert.equal(runAdminCli([path, "add-member", "prj-none", "lead", "X"]).code, 1);
    assert.equal(runAdminCli([path, "create-project"]).code, 2);
  } finally {
    cleanup();
  }
});
