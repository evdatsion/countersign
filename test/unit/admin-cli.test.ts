import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { runAdminCli } from "../../src/hub/admin/cli.ts";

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
