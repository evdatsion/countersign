import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { adminAddMember, adminCreateLesson, adminApproveLesson, adminCreateProject } from "../../src/hub/admin.ts";
import { openDb } from "../../src/hub/db/open.ts";
import { createAgent, revokeAgent } from "../../src/hub/db/repo/agents.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { HubClient } from "../../src/connector/hubClient.ts";

async function start() {
  const db = openDb(":memory:");
  const project = adminCreateProject(db, "Demo");
  const lead = createAgent(db, { projectId: project.id, kind: "interactive", role: "lead" }, "owner");
  const { server, sse } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return { db, project, lead, server, sse, base };
}

/** Collects a stream until the hub ends it. */
function follow(res: Response): { text: () => string; ended: Promise<void> } {
  let text = "";
  const ended = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of res.body!) text += decoder.decode(chunk);
  })();
  return { text: () => text, ended };
}

test("a revoked token stops receiving events on a stream it already opened", async (t) => {
  const h = await start();
  t.after(() => h.server.close());
  const s = follow(await fetch(`${h.base}/api/events`, { headers: { authorization: `Bearer ${h.lead.token}` } }));
  h.sse.publish(h.project.id, "message", { n: 1 });
  revokeAgent(h.db, h.lead.agent.id, "owner");
  h.sse.publish(h.project.id, "message", { n: 2 });
  await s.ended;
  assert.match(s.text(), /"n":1/);
  assert.doesNotMatch(s.text(), /"n":2/);
});

test("logging out ends the dashboard's stream, and events do not keep a login alive", async (t) => {
  const h = await start();
  t.after(() => h.server.close());
  const { invite } = adminAddMember(h.db, h.project.id, "lead", "Lena");
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${h.base}/dash/api/${path}`, { method: "POST", headers: { origin: h.base, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const login = await post("invite/accept", { token: invite.token, login: "lena", password: "correct horse battery" });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const { csrf } = (await login.json()) as { csrf: string };
  const s = follow(await fetch(`${h.base}/dash/api/projects/${h.project.id}/events`, { headers: { cookie } }));

  const old = new Date(Date.now() - 60_000).toISOString();
  h.db.prepare("UPDATE sessions SET last_seen_at = ?").run(old);
  h.sse.publish(h.project.id, "message", { n: 1 });
  assert.equal((h.db.prepare("SELECT last_seen_at AS at FROM sessions").get() as { at: string }).at, old);

  assert.equal((await post("logout", {}, { cookie, "x-csrf-token": csrf })).status, 200);
  h.sse.publish(h.project.id, "message", { n: 2 });
  await s.ended;
  assert.match(s.text(), /"n":1/);
  assert.doesNotMatch(s.text(), /"n":2/);
});

test("a lesson outcome has the same size limit as other text", async (t) => {
  const h = await start();
  t.after(() => h.server.close());
  const hub = new HubClient({ baseUrl: h.base, token: h.lead.token });
  const lesson = adminCreateLesson(h.db, { projectId: h.project.id, sourceKind: "agent_suggestion", text: "x" });
  adminApproveLesson(h.db, lesson.id);
  const { claimToken } = (await hub.claimLesson(lesson.id)) as { claimToken: string };
  await assert.rejects(hub.lessonOutcome(lesson.id, claimToken, "failed", "x".repeat(9_000)), { code: "COUNTERSIGN_E_TOO_LARGE" });
  await hub.lessonOutcome(lesson.id, claimToken, "failed", "short");
});
