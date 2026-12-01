import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { openDb } from "../../src/hub/db/open.ts";

// After migration 0002, `decision_drafts` is replaced by `lessons`.
const TABLES = [
  "projects",
  "members",
  "agents",
  "roles",
  "threads",
  "messages",
  "deliveries",
  "escalations",
  "done_reports",
  "lessons",
  "audit",
];
const DROPPED_TABLES = ["decision_drafts"];

test("openDb migrates an empty database and creates every table", () => {
  const db = openDb(":memory:");
  const version = db.prepare("SELECT max(version) AS v FROM schema_version").get() as {
    v: number;
  };
  assert.equal(version.v, 2);
  const names = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
        name: string;
      }[]
    ).map((r) => r.name),
  );
  for (const t of TABLES) assert.ok(names.has(t), `missing table: ${t}`);
  for (const t of DROPPED_TABLES) assert.ok(!names.has(t), `table should be dropped: ${t}`);
  db.close();
});

test("migrations are idempotent across a reopen", () => {
  const path = join(tmpdir(), `cs-db-${process.pid}-${Date.now()}.db`);
  try {
    const db1 = openDb(path);
    db1.close();
    const db2 = openDb(path);
    const rows = db2.prepare("SELECT count(*) AS c FROM schema_version").get() as { c: number };
    assert.equal(rows.c, 2); // migrations 0001 and 0002 each recorded exactly once
    db2.close();
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  }
});
