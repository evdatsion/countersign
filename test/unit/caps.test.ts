import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createMessage } from "../../src/hub/db/repo/messages.ts";
import { createThread } from "../../src/hub/db/repo/threads.ts";
import { readAudit } from "../../src/hub/audit.ts";
import {
  DEFAULT_CAPS,
  capsFor,
  setCap,
  requireTextSize,
  requireRate,
  exchangeCount,
} from "../../src/hub/caps.ts";
import { ADMIN_OPERATOR } from "../../src/hub/roles.ts";
import type { AuthContext } from "../../src/hub/auth.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

const code = (c: string) => (e: unknown): boolean => isCountersignError(e) && e.code === c;

function setup() {
  const db = openDb(":memory:");
  const project = createProject(db, "P", "owner");
  const { agent } = createAgent(db, { projectId: project.id, kind: "interactive", role: "engineer" }, "owner");
  const ctx: AuthContext = { agentId: agent.id, projectId: project.id, role: "engineer", kind: "interactive" };
  return { db, project, ctx };
}

test("the book's defaults apply until a project overrides them", () => {
  const { db, project } = setup();
  assert.deepEqual(capsFor(db, project.id), {
    exchangesPerThread: 6,
    messagesPerHour: 30,
    messageBytes: 8192,
    lessonsPerDay: 10,
  });
  const next = setCap(db, project.id, "messagesPerHour", 5, "admin");
  assert.equal(next.messagesPerHour, 5);
  assert.equal(capsFor(db, project.id).messagesPerHour, 5);
  assert.equal(capsFor(db, project.id).exchangesPerThread, DEFAULT_CAPS.exchangesPerThread);
  assert.ok(readAudit(db, project.id).some((a) => a.action === "project.cap"));
});

test("invalid cap names and values are refused; invalid stored values fall back", () => {
  const { db, project } = setup();
  assert.throws(() => setCap(db, project.id, "speed", 3, "admin"), code("COUNTERSIGN_E_SCHEMA"));
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => setCap(db, project.id, "messageBytes", bad, "admin"), code("COUNTERSIGN_E_SCHEMA"));
  }
  assert.throws(() => setCap(db, "prj-missing", "messageBytes", 9, "admin"), code("COUNTERSIGN_E_NOTFOUND"));
  db.prepare("UPDATE projects SET caps_json = ? WHERE id = ?").run(
    JSON.stringify({ messageBytes: "big", lessonsPerDay: 2 }),
    project.id,
  );
  assert.equal(capsFor(db, project.id).messageBytes, DEFAULT_CAPS.messageBytes);
  assert.equal(capsFor(db, project.id).lessonsPerDay, 2);
});

test("text size is measured in bytes", () => {
  const caps = { ...DEFAULT_CAPS, messageBytes: 4 };
  requireTextSize(caps, "abcd");
  assert.throws(() => requireTextSize(caps, "abcde"), code("COUNTERSIGN_E_TOO_LARGE"));
  assert.throws(() => requireTextSize(caps, "ééé"), code("COUNTERSIGN_E_TOO_LARGE")); // 6 bytes
});

test("the hourly rate refuses past the cap and audits the first refusal only", () => {
  const { db, project, ctx } = setup();
  const caps = { ...DEFAULT_CAPS, messagesPerHour: 2 };
  const thread = createThread(db, { projectId: project.id, kind: "question", createdBy: ctx.agentId });
  for (let i = 0; i < 2; i++) {
    requireRate(db, ctx, caps);
    createMessage(db, { threadId: thread.id, fromAgent: ctx.agentId, type: "question", body: "q" });
  }
  assert.throws(() => requireRate(db, ctx, caps), code("COUNTERSIGN_E_CAP"));
  assert.throws(() => requireRate(db, ctx, caps), code("COUNTERSIGN_E_CAP"));
  assert.equal(readAudit(db, project.id).filter((a) => a.action === "cap.rate").length, 1);
  // messages older than an hour no longer count
  db.prepare("UPDATE messages SET created_at = ?").run(new Date(Date.now() - 2 * 3_600_000).toISOString());
  requireRate(db, ctx, caps);
});

test("the exchange count restarts after a human writes in the thread", () => {
  const { db, project, ctx } = setup();
  const thread = createThread(db, { projectId: project.id, kind: "question", createdBy: ctx.agentId });
  const post = (fromAgent: string, type: string) =>
    createMessage(db, { threadId: thread.id, fromAgent, type, body: "." });
  post(ctx.agentId, "question");
  post(ctx.agentId, "answer");
  post(ctx.agentId, "answer");
  assert.equal(exchangeCount(db, thread.id), 2);
  post(ADMIN_OPERATOR, "escalation_note");
  assert.equal(exchangeCount(db, thread.id), 0);
  post(ctx.agentId, "answer");
  assert.equal(exchangeCount(db, thread.id), 1);
});
