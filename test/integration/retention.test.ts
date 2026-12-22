import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adminAddMember, adminApproveLesson, adminCreateLesson, adminCreateProject, adminResolveEscalation } from "../../src/hub/admin.ts";
import { runAdminCli } from "../../src/hub/admin/cli.ts";
import { readAudit } from "../../src/hub/audit.ts";
import { openDb } from "../../src/hub/db/open.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { claimLesson, dismissLesson } from "../../src/hub/db/repo/lessons.ts";
import { openEscalation } from "../../src/hub/escalation.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { ask, reply } from "../../src/hub/messaging.ts";
import { deleteThread, exportThread, purgeExpired, setArchived, setRetention } from "../../src/hub/retention.ts";

const DAY = 86_400_000;
const MARK = "PLUM-SECRET-TEXT";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "cs-keep-"));
  const db = openDb(join(dir, "hub.db"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const project = adminCreateProject(db, "Demo");
  const agent = (role: string) => {
    const { agent: a } = createAgent(db, { projectId: project.id, kind: "interactive", role }, "owner");
    return { agentId: a.id, projectId: project.id, role, kind: "interactive" };
  };
  const eng = agent("engineer");
  const lead = agent("lead");
  const thread = (body = MARK): string => ask(db, eng, { toRole: "lead", body }).threadId;
  const count = (table: string): number => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  /** Whether the text is anywhere in the database's files. */
  const onDisk = (): boolean => readdirSync(dir).some((f) => readFileSync(join(dir, f)).includes(MARK));
  return { db, dir, project, eng, lead, thread, count, onDisk };
}

test("deleting a thread removes every row and the text itself; only the audit stays", (t) => {
  const s = setup(t);
  const id = s.thread();
  const kept = s.thread("another thread");
  reply(s.db, s.lead, { threadId: id, body: `${MARK} answered` });
  const e = openEscalation(s.db, s.project.id, id, MARK, s.eng.agentId).escalation;
  adminResolveEscalation(s.db, e.id, `${MARK} ruling`);
  assert.equal(s.onDisk(), true);
  deleteThread(s.db, s.project.id, id, "mem-1");

  for (const table of ["messages", "deliveries", "threads"]) assert.equal(s.count(table), 1, table);
  for (const table of ["escalations", "lessons"]) assert.equal(s.count(table), 0, table);
  assert.equal(s.onDisk(), false, "the text is gone from the files too");
  assert.equal((s.db.pragma("foreign_key_check") as unknown[]).length, 0);
  assert.ok(readAudit(s.db, s.project.id).some((a) => a.action === "thread.delete" && a.target === id && a.actor === "mem-1"));
  assert.throws(() => deleteThread(s.db, s.project.id, id, "x"), { code: "COUNTERSIGN_E_NOTFOUND" });
  assert.throws(() => deleteThread(s.db, "prj-other", kept, "x"), { code: "COUNTERSIGN_E_NOTFOUND" });
});

test("a thread can't be deleted while its lesson is on the way to Cohort", (t) => {
  const s = setup(t);
  const id = s.thread();
  const lesson = adminCreateLesson(s.db, { projectId: s.project.id, sourceKind: "agent_suggestion", text: "x", threadId: id });
  adminApproveLesson(s.db, lesson.id);
  const { claimToken } = claimLesson(s.db, lesson.id, s.lead.agentId);
  assert.throws(() => deleteThread(s.db, s.project.id, id, "x"), { code: "COUNTERSIGN_E_STATE" });
  const text = JSON.stringify(exportThread(s.db, s.project.id, id, "x"));
  assert.ok(text.includes(lesson.id) && !text.includes(claimToken), "exports carry no credentials");
});

test("retention deletes only settled threads whose last message is old enough", (t) => {
  const s = setup(t);
  const old = s.thread();
  const active = s.thread();
  const escalated = s.thread();
  const undecided = s.thread();
  const lesson = adminCreateLesson(s.db, { projectId: s.project.id, sourceKind: "agent_suggestion", text: "x", threadId: undecided });
  openEscalation(s.db, s.project.id, escalated, "help", s.eng.agentId);
  const past = new Date(Date.now() - 40 * DAY).toISOString();
  s.db.prepare("UPDATE threads SET created_at = ?").run(past);
  s.db.prepare("UPDATE messages SET created_at = ? WHERE thread_id <> ?").run(past, active);

  assert.equal(purgeExpired(s.db), 0, "nothing expires unless the project says so");
  setRetention(s.db, s.project.id, 30, "admin");
  assert.equal(purgeExpired(s.db), 1);
  const left = (s.db.prepare("SELECT id FROM threads").all() as { id: string }[]).map((r) => r.id);
  assert.deepEqual(left.sort(), [active, escalated, undecided].sort());
  assert.ok(readAudit(s.db, s.project.id).some((a) => a.action === "thread.expire" && a.target === old));

  dismissLesson(s.db, lesson.id, "admin");
  assert.equal(purgeExpired(s.db), 1, "once settled, it expires as well");
});

test("an archived thread is kept, comes back with new activity, and can't hide something undecided", (t) => {
  const s = setup(t);
  const id = s.thread();
  const archived = () => (s.db.prepare("SELECT archived_at AS at FROM threads WHERE id = ?").get(id) as { at: string | null }).at !== null;
  setArchived(s.db, s.project.id, id, true, "mem-1");
  setArchived(s.db, s.project.id, id, true, "mem-1"); // again changes nothing
  assert.equal(readAudit(s.db, s.project.id).filter((a) => a.action === "thread.archive").length, 1);

  const past = new Date(Date.now() - 40 * DAY).toISOString();
  s.db.prepare("UPDATE threads SET created_at = ?").run(past);
  s.db.prepare("UPDATE messages SET created_at = ?").run(past);
  setRetention(s.db, s.project.id, 30, "admin");
  assert.equal(purgeExpired(s.db), 0, "only a person deletes an archived thread");

  reply(s.db, s.lead, { threadId: id, body: "one more thing" });
  assert.equal(archived(), false);
  openEscalation(s.db, s.project.id, id, "help", s.eng.agentId);
  assert.throws(() => setArchived(s.db, s.project.id, id, true, "x"), { code: "COUNTERSIGN_E_STATE" });
  assert.throws(() => setArchived(s.db, "prj-other", id, true, "x"), { code: "COUNTERSIGN_E_NOTFOUND" });
});

test("the keeping time is checked, and the admin command sets it", (t) => {
  const s = setup(t);
  for (const bad of [0, -1, 1.5, Number.NaN, 99_999]) {
    assert.throws(() => setRetention(s.db, s.project.id, bad, "x"), { code: "COUNTERSIGN_E_SCHEMA" });
  }
  const path = join(s.dir, "hub.db");
  assert.match(runAdminCli([path, "retention", s.project.id, "30"]).output, /30 day/);
  assert.match(runAdminCli([path, "retention", s.project.id, "forever"]).output, /until deleted/);
  assert.equal(runAdminCli([path, "retention", s.project.id, "soon"]).code, 1);
  assert.equal(runAdminCli([path, "retention", "prj-nope", "3"]).code, 1);
});

test("in the dashboard any member exports, and only a lead archives, deletes or changes the keeping time", async (t) => {
  const s = setup(t);
  const id = s.thread();
  const { server } = createHubServer(s.db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const person = async (role: "lead" | "engineer", login: string) => {
    const { invite } = adminAddMember(s.db, s.project.id, role, login);
    const headers: Record<string, string> = { origin: base, "content-type": "application/json" };
    const res = await fetch(`${base}/dash/api/invite/accept`, { method: "POST", headers, body: JSON.stringify({ token: invite.token, login, password: "a long enough password" }) });
    headers["cookie"] = res.headers.get("set-cookie")!.split(";")[0]!;
    headers["x-csrf-token"] = ((await res.json()) as { csrf: string }).csrf;
    return async (path: string, body: unknown = {}) => {
      const r = await fetch(`${base}/dash/api/projects/${s.project.id}/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };
  };
  const eli = await person("engineer", "eli");
  const lena = await person("lead", "lena");

  const exported = await eli(`threads/${id}/export`);
  assert.equal(exported.status, 200);
  assert.equal((exported.json["messages"] as { body: string }[])[0]!.body, MARK);
  assert.equal((await eli(`threads/${id}/delete`)).status, 403);
  assert.equal((await eli(`threads/${id}/archive`)).status, 403);
  assert.equal((await lena(`threads/${id}/archive`)).json["archived"], true);
  assert.equal((await lena(`threads/${id}/unarchive`)).json["archived"], false);
  assert.equal((await eli("settings/retention", { days: 1 })).status, 403);
  assert.ok(readAudit(s.db, s.project.id).some((a) => a.action === "thread.delete.denied"));

  assert.equal((await lena("settings/retention", { days: 30 })).json["retentionDays"], 30);
  assert.equal((await lena("settings/retention", { days: "forever" })).json["retentionDays"], null);
  assert.equal((await lena(`threads/${id}/delete`)).status, 200);
  assert.equal(s.count("threads"), 0);
});
