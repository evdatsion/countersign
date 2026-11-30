import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/hub/db/open.ts";
import { appendAudit, readAudit } from "../../src/hub/audit.ts";

test("audit appends and reads back in append order with decoded detail", () => {
  const db = openDb(":memory:");
  const id1 = appendAudit(db, {
    projectId: "p1",
    actor: "lead",
    action: "create",
    target: "thread:t1",
    detail: { a: 1 },
  });
  const id2 = appendAudit(db, {
    projectId: "p1",
    actor: "engineer",
    action: "ask",
    target: "thread:t1",
  });
  assert.notEqual(id1, id2);

  const rows = readAudit(db, "p1");
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.action, "create");
  assert.deepEqual(rows[0]!.detail, { a: 1 });
  assert.equal(rows[1]!.action, "ask");
  assert.equal(rows[1]!.detail, null);
  db.close();
});

test("audit isolates by project", () => {
  const db = openDb(":memory:");
  appendAudit(db, { projectId: "p1", actor: "a", action: "x", target: "t" });
  appendAudit(db, { projectId: "p2", actor: "b", action: "y", target: "t" });
  assert.equal(readAudit(db, "p1").length, 1);
  assert.equal(readAudit(db, "p2").length, 1);
  db.close();
});
