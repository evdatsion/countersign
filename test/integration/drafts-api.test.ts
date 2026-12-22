import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { seedDefaultRoles } from "../../src/hub/db/repo/roles.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createMember } from "../../src/hub/db/repo/members.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { createInvite, acceptInvite } from "../../src/hub/dashboard/auth.ts";
import { listLessons } from "../../src/hub/db/repo/lessons.ts";
import { readAudit } from "../../src/hub/audit.ts";

type Json = Record<string, unknown>;
const PW = "a long enough password";

async function start() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  seedDefaultRoles(db, project.id);
  const person = (name: string, humanRole: "lead" | "engineer" | "observer") => {
    const m = createMember(db, { projectId: project.id, displayName: name, humanRole }, "owner");
    acceptInvite(db, createInvite(db, m.id, "owner").token, name.toLowerCase(), PW);
    return m;
  };
  const leadM = person("Lena", "lead");
  const engM = person("Eli", "engineer");
  // The head responder: a background agent with the lead role.
  const responder = createAgent(db, { projectId: project.id, memberId: leadM.id, kind: "background", role: "lead" }, "owner");
  const engAgent = createAgent(db, { projectId: project.id, memberId: engM.id, kind: "interactive", role: "engineer" }, "owner");

  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  const agentCall = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: (text.startsWith("{") ? JSON.parse(text) : {}) as Json };
  };

  const browser = () => {
    let cookie = "";
    let csrf = "";
    const call = async (method: string, path: string, body?: unknown) => {
      const headers: Record<string, string> = { origin: base };
      if (cookie) headers["cookie"] = cookie;
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        if (csrf) headers["x-csrf-token"] = csrf;
      }
      const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!.endsWith("=") ? "" : set.split(";")[0]!;
      const text = await res.text();
      const json = (text.startsWith("{") ? JSON.parse(text) : {}) as Json;
      if (typeof json["csrf"] === "string") csrf = json["csrf"];
      return { status: res.status, json };
    };
    return { call, login: (login: string) => call("POST", "/dash/api/login", { login, password: PW }) };
  };

  /** Open a question thread from the engineer to the lead; return its id. */
  const askQuestion = async (body = "Which retry policy should I use?") => {
    const asked = await agentCall(engAgent.token, "POST", "/api/ask", { toRole: "lead", body });
    return asked.json["threadId"] as string;
  };

  const p = `/dash/api/projects/${project.id}`;
  return { db, project, responder, engAgent, server, base, agentCall, browser, askQuestion, p };
}

test("the head responder holds a draft; a lead approves it: the answer is delivered and a lesson is drafted", async () => {
  const h = await start();
  try {
    const threadId = await h.askQuestion();
    const made = await h.agentCall(h.responder.token, "POST", "/api/drafts", {
      threadId,
      answer: "Use three retries with fixed backoff, matching the existing helper.",
      refs: [{ path: "src/retry.ts", lines: [10, 20] }],
      cohortRefs: ["C-9"],
      confidence: 0.86,
    });
    assert.equal(made.status, 200);
    const draftId = made.json["draftId"] as string;
    assert.equal(made.json["state"], "pending");

    const b = h.browser();
    await b.login("lena");
    const overview = await b.call("GET", `${h.p}/overview`);
    assert.equal((overview.json["needsYou"] as Json)["pendingDrafts"], 1);
    const listed = await b.call("GET", `${h.p}/drafts?state=pending`);
    assert.equal((listed.json["drafts"] as Json[]).length, 1);

    const approved = await b.call("POST", `${h.p}/drafts/${draftId}/approve`, {});
    assert.equal(approved.status, 200);
    assert.equal((approved.json["draft"] as Json)["state"], "sent");

    // The engineer receives the answer.
    const inbox = await h.agentCall(h.engAgent.token, "GET", "/api/inbox");
    const msgs = inbox.json["messages"] as Json[];
    assert.ok(msgs.some((m) => m["type"] === "answer" && String(m["body"]).includes("three retries")));

    // A pending lesson was drafted from the decision.
    const lessons = listLessons(h.db, h.project.id, "pending");
    assert.equal(lessons.length, 1);
    assert.equal(lessons[0]!.sourceKind, "decision_answer");
  } finally {
    h.server.close();
  }
});

test("only the head responder (a lead agent) may hold a draft; an engineer is refused and audited", async () => {
  const h = await start();
  try {
    const threadId = await h.askQuestion();
    const res = await h.agentCall(h.engAgent.token, "POST", "/api/drafts", {
      threadId,
      answer: "I think this is fine",
      confidence: 0.9,
    });
    assert.equal(res.status, 403);
    assert.equal(res.json["code"], "COUNTERSIGN_E_SCOPE");
    const audit = readAudit(h.db, h.project.id).map((a) => a.action);
    assert.ok(audit.includes("draft.create.denied"));
  } finally {
    h.server.close();
  }
});

test("a reader (engineer) cannot approve a draft; it is refused and audited", async () => {
  const h = await start();
  try {
    const threadId = await h.askQuestion();
    const made = await h.agentCall(h.responder.token, "POST", "/api/drafts", { threadId, answer: "do X", confidence: 0.9, refs: [{ path: "a.ts" }] });
    const draftId = made.json["draftId"] as string;

    const b = h.browser();
    await b.login("eli");
    const res = await b.call("POST", `${h.p}/drafts/${draftId}/approve`, {});
    assert.equal(res.status, 403);
    const audit = readAudit(h.db, h.project.id).map((a) => a.action);
    assert.ok(audit.includes("draft.approve.denied"));
  } finally {
    h.server.close();
  }
});

test("discarding a draft delivers nothing and drafts no lesson", async () => {
  const h = await start();
  try {
    const threadId = await h.askQuestion();
    const made = await h.agentCall(h.responder.token, "POST", "/api/drafts", { threadId, answer: "do X", confidence: 0.9, refs: [{ path: "a.ts" }] });
    const draftId = made.json["draftId"] as string;

    const b = h.browser();
    await b.login("lena");
    const res = await b.call("POST", `${h.p}/drafts/${draftId}/discard`, {});
    assert.equal(res.status, 200);
    assert.equal((res.json["draft"] as Json)["state"], "discarded");
    assert.equal(listLessons(h.db, h.project.id).length, 0);

    const inbox = await h.agentCall(h.engAgent.token, "GET", "/api/inbox");
    assert.ok(!(inbox.json["messages"] as Json[]).some((m) => m["type"] === "answer"));
  } finally {
    h.server.close();
  }
});

test("an answer over the size cap is refused", async () => {
  const h = await start();
  try {
    const threadId = await h.askQuestion();
    const res = await h.agentCall(h.responder.token, "POST", "/api/drafts", {
      threadId,
      answer: "x".repeat(9 * 1024),
      confidence: 0.9,
    });
    assert.equal(res.status, 400);
    assert.equal(res.json["code"], "COUNTERSIGN_E_TOO_LARGE");
  } finally {
    h.server.close();
  }
});

test("a draft cannot be approved while the thread is with a human", async () => {
  const h = await start();
  try {
    const threadId = await h.askQuestion();
    const made = await h.agentCall(h.responder.token, "POST", "/api/drafts", { threadId, answer: "do X", confidence: 0.9, refs: [{ path: "a.ts" }] });
    const draftId = made.json["draftId"] as string;
    // The responder then escalates the same thread.
    await h.agentCall(h.responder.token, "POST", "/api/escalations", { threadId, reason: "on second thought, a person should decide" });

    const b = h.browser();
    await b.login("lena");
    const res = await b.call("POST", `${h.p}/drafts/${draftId}/approve`, {});
    assert.equal(res.status, 409);
    assert.equal(res.json["code"], "COUNTERSIGN_E_STATE");
  } finally {
    h.server.close();
  }
});
