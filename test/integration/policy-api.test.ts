import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createMember } from "../../src/hub/db/repo/members.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { readAudit } from "../../src/hub/audit.ts";
import { setCap } from "../../src/hub/caps.ts";
import { getThread } from "../../src/hub/db/repo/threads.ts";
import { getEscalation, listEscalations } from "../../src/hub/db/repo/escalations.ts";
import { listLessons } from "../../src/hub/db/repo/lessons.ts";
import { adminDismissEscalation, adminResolveEscalation } from "../../src/hub/admin.ts";

interface Json {
  [k: string]: unknown;
}
interface Msg {
  id: string;
  threadId: string;
  type: string;
  body: string;
  fromRole: string | null;
}

async function start() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  const other = createProject(db, "Other", "owner");
  const leadMember = createMember(db, { projectId: project.id, displayName: "Lead", humanRole: "lead" }, "owner");
  const mk = (role: string, projectId = project.id) =>
    createAgent(db, { projectId, kind: "interactive", role }, "owner");
  const lead = mk("lead");
  const eng = mk("engineer");
  const eng2 = mk("engineer");
  const obs = mk("observer");
  const foreign = mk("lead", other.id);
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${String(port)}`;
  const call = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const inbox = async (token: string) => (await call(token, "GET", "/api/inbox")).json["messages"] as Msg[];
  const askLead = async (body = "q") =>
    (await call(eng.token, "POST", "/api/ask", { toRole: "lead", body })).json["threadId"] as string;
  return { db, project, leadMember, lead, eng, eng2, obs, foreign, server, port, call, inbox, askLead };
}

test("who may message whom follows the role matrix, enforced at the hub", async () => {
  const h = await start();
  try {
    assert.equal((await h.call(h.eng.token, "POST", "/api/ask", { toRole: "lead", body: "a" })).status, 200);
    assert.equal((await h.call(h.eng.token, "POST", "/api/ask", { toRole: "reviewer", body: "b" })).status, 200);
    const denied = await h.call(h.eng.token, "POST", "/api/ask", { toRole: "engineer", body: "c" });
    assert.equal(denied.status, 403);
    assert.equal(denied.json["code"], "COUNTERSIGN_E_POLICY");
    assert.equal((await h.call(h.obs.token, "POST", "/api/ask", { toRole: "lead", body: "d" })).status, 403);
    assert.equal((await h.call(h.lead.token, "POST", "/api/ask", { toRole: "engineer", body: "e" })).status, 200);
    const bodies = (h.db.prepare("SELECT body FROM messages").all() as { body: string }[]).map((r) => r.body);
    assert.deepEqual(bodies.sort(), ["a", "b", "e"]);
    const audit = readAudit(h.db, h.project.id).filter((a) => a.action === "message.ask.denied");
    assert.equal(audit.length, 2);
  } finally {
    h.server.close();
  }
});

test("only parties may reply in a thread; the lead may reply anywhere; other projects see nothing", async () => {
  const h = await start();
  try {
    const t = await h.askLead();
    const outsider = await h.call(h.eng2.token, "POST", "/api/reply", { threadId: t, body: "me too" });
    assert.equal(outsider.status, 403);
    assert.equal((await h.call(h.obs.token, "POST", "/api/reply", { threadId: t, body: "x" })).status, 403);
    assert.equal((await h.call(h.foreign.token, "POST", "/api/reply", { threadId: t, body: "x" })).status, 404);
    assert.equal((await h.call(h.lead.token, "POST", "/api/reply", { threadId: t, body: "ok" })).status, 200);
    assert.equal((await h.call(h.eng.token, "POST", "/api/reply", { threadId: t, body: "thanks" })).status, 200);
    // an engineer the lead asked by role may answer in that thread
    const leadAsk = await h.call(h.lead.token, "POST", "/api/ask", { toRole: "engineer", body: "status?" });
    const lt = leadAsk.json["threadId"] as string;
    assert.equal((await h.call(h.eng2.token, "POST", "/api/reply", { threadId: lt, body: "green" })).status, 200);
  } finally {
    h.server.close();
  }
});

test("the hub enforces the size and rate caps whatever the connector sent", async () => {
  const h = await start();
  try {
    const big = await h.call(h.eng.token, "POST", "/api/ask", { toRole: "lead", body: "x".repeat(8 * 1024 + 1) });
    assert.equal(big.status, 400);
    assert.equal(big.json["code"], "COUNTERSIGN_E_TOO_LARGE");
    setCap(h.db, h.project.id, "messagesPerHour", 2, "admin");
    await h.askLead("1");
    await h.askLead("2");
    const third = await h.call(h.eng.token, "POST", "/api/ask", { toRole: "lead", body: "3" });
    assert.equal(third.status, 429);
    assert.equal(third.json["code"], "COUNTERSIGN_E_CAP");
    // the lead has its own budget
    assert.equal((await h.call(h.lead.token, "POST", "/api/ask", { toRole: "engineer", body: "go" })).status, 200);
  } finally {
    h.server.close();
  }
});

function nextEscalationEvent(port: number, token: string): { connected: Promise<void>; event: Promise<string> } {
  let onConnected = (): void => {};
  const connected = new Promise<void>((r) => (onConnected = r));
  const event = new Promise<string>((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/api/events", headers: { authorization: `Bearer ${token}` } },
      (res) => {
        res.setEncoding("utf8");
        let buf = "";
        res.on("data", (c: string) => {
          buf += c;
          if (buf.includes(": connected")) onConnected();
          const at = buf.indexOf("event: escalation");
          if (at >= 0 && buf.indexOf("\n\n", at) >= 0) {
            resolve(buf.slice(at));
            req.destroy();
          }
        });
      },
    );
    req.on("error", reject);
    setTimeout(() => {
      req.destroy();
      reject(new Error("no escalation event"));
    }, 5000);
  });
  return { connected, event };
}

test("the exchange cap forces escalation; a human ruling reopens the thread and drafts a lesson", async () => {
  const h = await start();
  try {
    setCap(h.db, h.project.id, "exchangesPerThread", 2, "admin");
    const t = await h.askLead("should we drop the v1 api?");
    const sse = nextEscalationEvent(h.port, h.lead.token);
    await sse.connected;
    assert.equal((await h.call(h.lead.token, "POST", "/api/reply", { threadId: t, body: "maybe" })).status, 200);
    assert.equal((await h.call(h.eng.token, "POST", "/api/reply", { threadId: t, body: "why?" })).status, 200);
    const third = await h.call(h.lead.token, "POST", "/api/reply", { threadId: t, body: "because" });
    assert.equal(third.status, 409);
    assert.equal(third.json["code"], "COUNTERSIGN_E_ESCALATED");
    const escId = third.json["escalationId"] as string;

    const event = await sse.event;
    assert.ok(event.includes(escId));
    assert.ok(!event.includes("v1 api"), "events carry ids, never message text");

    assert.equal(getThread(h.db, t)!.state, "escalated");
    const esc = getEscalation(h.db, escId);
    assert.equal(esc.state, "open");
    assert.equal(esc.assignedMember, h.leadMember.id);
    const stored = h.db.prepare("SELECT count(*) AS n FROM messages WHERE body = 'because'").get() as { n: number };
    assert.equal(stored.n, 0, "the over-cap reply is not stored");

    // nobody writes in an escalated thread, and nobody but a human settles it
    const again = await h.call(h.eng.token, "POST", "/api/reply", { threadId: t, body: "hello?" });
    assert.equal(again.status, 409);
    assert.equal(again.json["escalationId"], escId);
    const agentResolve = await h.call(h.lead.token, "POST", `/api/escalations/${escId}/resolve`, { ruling: "x" });
    assert.equal(agentResolve.status, 403);
    assert.equal((await h.call(h.lead.token, "POST", `/api/escalations/${escId}/dismiss`)).status, 403);
    const denials = readAudit(h.db, h.project.id).filter((a) => a.action.startsWith("escalation.") && a.action.endsWith(".denied"));
    assert.equal(denials.length, 2);

    await h.inbox(h.eng.token).then((ms) => Promise.all(ms.map((m) => h.call(h.eng.token, "POST", "/api/read", { messageId: m.id }))));
    const { lesson } = adminResolveEscalation(h.db, escId, "keep v1 until the March release");
    const delivered = (await h.inbox(h.eng.token)).filter((m) => m.threadId === t);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.type, "escalation_note");
    assert.equal(delivered[0]!.fromRole, "human");
    assert.equal(lesson.status, "pending");
    assert.equal(lesson.sourceKind, "escalation_ruling");
    assert.equal(lesson.sourceId, escId);
    assert.equal(listLessons(h.db, h.project.id, "pending").length, 1);
    assert.equal(getThread(h.db, t)!.state, "answered");

    // the count restarted: replies are accepted again
    assert.equal((await h.call(h.lead.token, "POST", "/api/reply", { threadId: t, body: "noted" })).status, 200);
    assert.throws(() => adminResolveEscalation(h.db, escId, "twice"), /already resolved/);
  } finally {
    h.server.close();
  }
});

test("agents may raise an escalation in their own threads; the lead lists them; dismissal drafts no lesson", async () => {
  const h = await start();
  try {
    const t = await h.askLead("can I delete the audit table?");
    const raised = await h.call(h.eng.token, "POST", "/api/escalations", { threadId: t, reason: "data deletion" });
    assert.equal(raised.status, 200);
    const escId = raised.json["escalationId"] as string;
    const repeat = await h.call(h.eng.token, "POST", "/api/escalations", { threadId: t, reason: "again" });
    assert.equal(repeat.json["escalationId"], escId, "raising twice returns the open escalation");
    assert.equal((await h.call(h.eng2.token, "POST", "/api/escalations", { threadId: t, reason: "x" })).status, 403);
    assert.equal((await h.call(h.obs.token, "POST", "/api/escalations", { threadId: t, reason: "x" })).status, 403);
    assert.equal((await h.call(h.eng.token, "POST", "/api/escalations", { threadId: t, reason: " " })).status, 400);

    const listed = await h.call(h.lead.token, "GET", "/api/escalations?state=open");
    assert.equal((listed.json["escalations"] as unknown[]).length, 1);
    assert.equal((await h.call(h.eng.token, "GET", "/api/escalations")).status, 403);
    assert.equal((await h.call(h.foreign.token, "GET", "/api/escalations")).status, 200);
    assert.equal(((await h.call(h.foreign.token, "GET", "/api/escalations")).json["escalations"] as unknown[]).length, 0);

    adminDismissEscalation(h.db, escId);
    assert.equal(getThread(h.db, t)!.state, "waiting");
    const note = (await h.inbox(h.eng.token)).find((m) => m.threadId === t);
    assert.equal(note?.type, "system");
    assert.equal(listLessons(h.db, h.project.id).length, 0);
    assert.equal(listEscalations(h.db, h.project.id, "dismissed").length, 1);
    assert.equal((await h.call(h.lead.token, "POST", "/api/reply", { threadId: t, body: "no" })).status, 200);
  } finally {
    h.server.close();
  }
});

test("blockers go to the lead; only the lead broadcasts", async () => {
  const h = await start();
  try {
    const b = await h.call(h.eng.token, "POST", "/api/blocker", { body: "tests hang on CI" });
    assert.equal(b.status, 200);
    const leadInbox = await h.inbox(h.lead.token);
    assert.equal(leadInbox[0]!.type, "blocker");
    assert.equal((await h.call(h.obs.token, "POST", "/api/blocker", { body: "x" })).status, 403);

    const bc = await h.call(h.lead.token, "POST", "/api/broadcast", { body: "freeze at 5pm" });
    assert.equal(bc.status, 200);
    assert.equal(bc.json["delivered"], 3); // eng, eng2, observer
    assert.equal((await h.inbox(h.eng2.token)).some((m) => m.type === "broadcast"), true);
    assert.equal((await h.inbox(h.foreign.token)).length, 0);
    assert.equal((await h.call(h.eng.token, "POST", "/api/broadcast", { body: "hi all" })).status, 403);
    assert.ok(readAudit(h.db, h.project.id).some((a) => a.action === "message.broadcast.denied"));
  } finally {
    h.server.close();
  }
});

test("a lesson suggestion may only name a thread of the caller's project", async () => {
  const h = await start();
  try {
    const t = await h.askLead();
    const foreignThread = (
      await h.call(h.foreign.token, "POST", "/api/ask", { toRole: "lead", body: "x" })
    ).json["threadId"] as string;
    assert.equal((await h.call(h.eng.token, "POST", "/api/lessons/suggest", { text: "a", threadId: t })).status, 200);
    const cross = await h.call(h.eng.token, "POST", "/api/lessons/suggest", { text: "b", threadId: foreignThread });
    assert.equal(cross.status, 404);
  } finally {
    h.server.close();
  }
});
