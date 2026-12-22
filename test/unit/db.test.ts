import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { openDb } from "../../src/hub/db/open.ts";

// After migration 0002, `decision_drafts` is replaced by `lessons`; 0003 adds caps and indexes;
// 0004 adds dashboard logins, invites and sessions; 0005 adds held answer drafts.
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
  "users",
  "invites",
  "sessions",
  "drafts",
];
const DROPPED_TABLES = ["decision_drafts"];

test("openDb migrates an empty database and creates every table", () => {
  const db = openDb(":memory:");
  const version = db.prepare("SELECT max(version) AS v FROM schema_version").get() as {
    v: number;
  };
  assert.equal(version.v, 6);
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
    assert.equal(rows.c, 6); // migrations 0001-0006 each recorded exactly once
    db2.close();
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  }
});

test("migration 0003 allows only one open escalation per thread", () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p', 'P', 't')").run();
  db.prepare(
    "INSERT INTO threads (id, project_id, kind, state, created_by, created_at) VALUES ('t', 'p', 'question', 'open', 'a', 't')",
  ).run();
  const insert = db.prepare(
    "INSERT INTO escalations (id, thread_id, reason, state, created_at) VALUES (?, 't', 'r', ?, 't')",
  );
  insert.run("e1", "open");
  assert.throws(() => insert.run("e2", "open"), /UNIQUE/);
  insert.run("e3", "resolved"); // settled ones do not count
  const cols = db.prepare("PRAGMA table_info(projects)").all() as { name: string }[];
  assert.ok(cols.some((c) => c.name === "caps_json"));
  db.close();
});

test("migration 0004 lets one login hold only one seat per project", () => {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1', 'P', 'now')").run();
  db.prepare("INSERT INTO users (id, login, password_hash, created_at) VALUES ('u1', 'Ada', 'h', 'now')").run();
  assert.throws(() =>
    db.prepare("INSERT INTO users (id, login, password_hash, created_at) VALUES ('u2', 'ada', 'h', 'now')").run(),
  ); // logins are unique regardless of case
  const seat = db.prepare(
    "INSERT INTO members (id, project_id, display_name, human_role, created_at, user_id) VALUES (?, 'p1', 'A', 'lead', 'now', ?)",
  );
  seat.run("m1", "u1");
  assert.throws(() => seat.run("m2", "u1"));
  seat.run("m3", null);
  seat.run("m4", null); // seats without a login yet are not limited
  db.close();
});

test("only the user who runs the hub can read the database file", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-db-mode-"));
  const path = join(dir, "hub.db");
  const db = openDb(path);
  try {
    for (const file of [path, `${path}-wal`, `${path}-shm`]) assert.equal(statSync(file).mode & 0o077, 0, file);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
