import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { seedDefaultRoles } from "../../src/hub/db/repo/roles.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createMember } from "../../src/hub/db/repo/members.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { readAudit } from "../../src/hub/audit.ts";
import { createInvite, acceptInvite } from "../../src/hub/dashboard/auth.ts";
import { getLesson } from "../../src/hub/db/repo/lessons.ts";

type Json = Record<string, unknown>;
const PW = "a long enough password";

async function start() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  seedDefaultRoles(db, project.id);
  const other = createProject(db, "Other", "owner");
  const person = (projectId: string, name: string, humanRole: "lead" | "engineer" | "observer") => {
    const m = createMember(db, { projectId, displayName: name, humanRole }, "owner");
    acceptInvite(db, createInvite(db, m.id, "owner").token, name.toLowerCase(), PW);
    return m;
  };
  const leadM = person(project.id, "Lena", "lead");
  const engM = person(project.id, "Eli", "engineer");
  person(project.id, "Olga", "observer");
  person(other.id, "Xavier", "lead");
  const leadAgent = createAgent(db, { projectId: project.id, memberId: leadM.id, kind: "interactive", role: "lead" }, "owner");
  const engAgent = createAgent(db, { projectId: project.id, memberId: engM.id, kind: "interactive", role: "engineer" }, "owner");

  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  /** A browser stand-in: keeps the session cookie and CSRF token. */
  const browser = () => {
    let cookie = "";
    let csrf = "";
    const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const headers: Record<string, string> = { origin: base, ...extra };
      if (cookie) headers["cookie"] = cookie;
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        if (csrf && !("x-csrf-token" in extra)) headers["x-csrf-token"] = csrf;
      }
      const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0]!.endsWith("=") ? "" : set.split(";")[0]!;
      const text = await res.text();
      const json = (text.startsWith("{") ? JSON.parse(text) : {}) as Json;
      if (typeof json["csrf"] === "string") csrf = json["csrf"];
      return { status: res.status, json, headers: res.headers, text };
    };
    return {
      call,
      login: (login: string, password = PW) => call("POST", "/dash/api/login", { login, password }),
      get cookie() {
        return cookie;
      },
    };
  };
  const agentCall = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const p = `/dash/api/projects/${project.id}`;
  return { db, project, other, leadM, engM, leadAgent, engAgent, server, base, browser, agentCall, p };
}

test("login sets a hardened session cookie; logout ends it", async () => {
  const h = await start();
  try {
    const b = h.browser();
    const res = await b.login("lena");
    assert.equal(res.status, 200);
    const set = res.headers.get("set-cookie") ?? "";
    assert.match(set, /^__Host-cs_session=ses_/);
    for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(set.includes(flag), flag);
    assert.equal((res.json["projects"] as Json[])[0]?.["projectName"], "Demo");
    assert.equal((await b.call("GET", "/dash/api/session")).status, 200);
    assert.equal((await b.call("POST", "/dash/api/logout", {})).status, 200);
    assert.equal((await b.call("GET", "/dash/api/session")).status, 401);
  } finally {
    h.server.close();
  }
});

test("wrong passwords are refused, then the login locks", async () => {
  const h = await start();
  try {
    const b = h.browser();
    for (let i = 0; i < 5; i++) assert.equal((await b.login("lena", "the wrong password")).status, 401);
    const locked = await b.login("lena");
    assert.equal(locked.status, 429);
    assert.equal(locked.json["code"], "COUNTERSIGN_E_LOCKED");
  } finally {
    h.server.close();
  }
});

test("state changes need this origin and the CSRF token", async () => {
  const h = await start();
  try {
    const b = h.browser();
    await b.login("lena");
    const body = { name: "messagesPerHour", value: 12 };
    const noCsrf = await b.call("POST", `${h.p}/settings/caps`, body, { "x-csrf-token": "" });
    assert.equal(noCsrf.status, 403);
    const wrongCsrf = await b.call("POST", `${h.p}/settings/caps`, body, { "x-csrf-token": "forged" });
    assert.equal(wrongCsrf.status, 403);
    const foreign = await b.call("POST", `${h.p}/settings/caps`, body, { origin: "http://evil.example" });
    assert.equal(foreign.status, 403);
    const loginElsewhere = await h.browser().call("POST", "/dash/api/login", { login: "lena", password: PW }, { origin: "http://evil.example" });
    assert.equal(loginElsewhere.status, 403);
    const ok = await b.call("POST", `${h.p}/settings/caps`, body);
    assert.equal(ok.status, 200);
    assert.equal((ok.json["caps"] as Json)["messagesPerHour"], 12);
  } finally {
    h.server.close();
  }
});

test("only a lead changes things; everyone in the project can read; outsiders see nothing", async () => {
  const h = await start();
  try {
    const lead = h.browser();
    const eng = h.browser();
    const obs = h.browser();
    const outsider = h.browser();
    await lead.login("lena");
    await eng.login("eli");
    await obs.login("olga");
    await outsider.login("xavier");

    for (const path of ["overview", "people", "threads", "escalations", "lessons", "audit", "settings"]) {
      for (const b of [lead, eng, obs]) assert.equal((await b.call("GET", `${h.p}/${path}`)).status, 200, path);
      assert.equal((await outsider.call("GET", `${h.p}/${path}`)).status, 404, path);
    }
    assert.equal((await h.browser().call("GET", `${h.p}/overview`)).status, 401);

    const changes: [string, unknown][] = [
      ["members", { displayName: "New", humanRole: "engineer" }],
      [`members/${h.engM.id}/role`, { humanRole: "observer" }],
      ["agents", { memberId: h.engM.id, role: "engineer", kind: "interactive" }],
      [`agents/${h.engAgent.agent.id}/revoke`, {}],
      ["settings/caps", { name: "messagesPerHour", value: 3 }],
      ["settings/cohort", { required: true }],
    ];
    for (const [path, body] of changes) {
      for (const b of [eng, obs]) assert.equal((await b.call("POST", `${h.p}/${path}`, body)).status, 403, path);
      assert.equal((await outsider.call("POST", `${h.p}/${path}`, body)).status, 404, path);
    }
    const denied = readAudit(h.db, h.project.id).filter((a) => a.action.endsWith(".denied"));
    assert.ok(denied.length >= changes.length * 2);
    assert.ok(denied.every((a) => a.actor.startsWith("mem-")));
  } finally {
    h.server.close();
  }
});

test("a lead invites a person, who sets a login and can read the project", async () => {
  const h = await start();
  try {
    const lead = h.browser();
    await lead.login("lena");
    const added = await lead.call("POST", `${h.p}/members`, { displayName: "Nia", humanRole: "engineer" });
    assert.equal(added.status, 200);
    const token = ((added.json["invite"] as Json)["token"]) as string;
    assert.match(token, /^inv_/);

    const nia = h.browser();
    const accepted = await nia.call("POST", "/dash/api/invite/accept", { token, login: "nia", password: PW });
    assert.equal(accepted.status, 200);
    assert.ok(nia.cookie.startsWith("__Host-cs_session="));
    assert.equal((await nia.call("GET", `${h.p}/threads`)).status, 200);
    const again = await h.browser().call("POST", "/dash/api/invite/accept", { token, login: "nia2", password: PW });
    assert.equal(again.status, 401);
  } finally {
    h.server.close();
  }
});

test("tokens issued in the dashboard work on the agent API, and revoking stops them", async () => {
  const h = await start();
  try {
    const lead = h.browser();
    await lead.login("lena");
    const issued = await lead.call("POST", `${h.p}/agents`, { memberId: h.engM.id, role: "engineer", kind: "interactive" });
    assert.equal(issued.status, 200);
    const token = issued.json["token"] as string;
    assert.equal((await h.agentCall(token, "GET", "/api/inbox")).status, 200);
    const bad = await lead.call("POST", `${h.p}/agents`, { memberId: h.engM.id, role: "no-such-role", kind: "interactive" });
    assert.equal(bad.status, 400);
    assert.equal((await lead.call("POST", `${h.p}/agents/${issued.json["agentId"] as string}/revoke`, {})).status, 200);
    assert.equal((await h.agentCall(token, "GET", "/api/inbox")).status, 401);
    const people = await lead.call("GET", `${h.p}/people`);
    assert.ok(!JSON.stringify(people.json).includes(token), "tokens are never shown again");
  } finally {
    h.server.close();
  }
});

test("a project keeps at least one lead", async () => {
  const h = await start();
  try {
    const lead = h.browser();
    await lead.login("lena");
    const res = await lead.call("POST", `${h.p}/members/${h.leadM.id}/role`, { humanRole: "engineer" });
    assert.equal(res.status, 409);
    assert.equal((await lead.call("POST", `${h.p}/members/${h.engM.id}/role`, { humanRole: "lead" })).status, 200);
    assert.equal((await lead.call("POST", `${h.p}/members/${h.leadM.id}/role`, { humanRole: "engineer" })).status, 200);
  } finally {
    h.server.close();
  }
});

test("a lead settles an escalation in the dashboard: agents get the ruling, a lesson is drafted", async () => {
  const h = await start();
  try {
    const asked = await h.agentCall(h.engAgent.token, "POST", "/api/ask", { toRole: "lead", body: "Which db?", cohortRefs: ["dec-12"] });
    const threadId = asked.json["threadId"] as string;
    const esc = await h.agentCall(h.engAgent.token, "POST", "/api/escalations", { threadId, reason: "needs a person" });
    const escalationId = esc.json["escalationId"] as string;

    const lead = h.browser();
    await lead.login("lena");
    const ov = await lead.call("GET", `${h.p}/overview`);
    assert.equal((ov.json["needsYou"] as Json)["openEscalations"], 1);
    const thread = await lead.call("GET", `${h.p}/threads/${threadId}`);
    const messages = thread.json["messages"] as Json[];
    assert.deepEqual(messages[0]?.["cohortRefs"], ["dec-12"]);
    assert.equal((messages[0]?.["from"] as Json)["memberName"], "Eli");

    const eng = h.browser();
    await eng.login("eli");
    assert.equal((await eng.call("POST", `${h.p}/escalations/${escalationId}/resolve`, { ruling: "Use SQLite." })).status, 403);

    const resolved = await lead.call("POST", `${h.p}/escalations/${escalationId}/resolve`, { ruling: "Use SQLite." });
    assert.equal(resolved.status, 200);
    const inbox = await h.agentCall(h.engAgent.token, "GET", "/api/inbox");
    const ruling = (inbox.json["messages"] as Json[]).find((m) => m["type"] === "escalation_note");
    assert.equal(ruling?.["body"], "Use SQLite.");
    assert.equal(ruling?.["fromRole"], "human");
    const lessonId = (resolved.json["lesson"] as Json)["id"] as string;
    assert.equal(getLesson(h.db, lessonId).status, "pending");
    const audit = readAudit(h.db, h.project.id).find((a) => a.action === "escalation.resolve");
    assert.equal(audit?.actor, h.leadM.id, "the deciding person is recorded");

    // Approve the drafted lesson from the dashboard; the lead agent can then claim it.
    assert.equal((await eng.call("POST", `${h.p}/lessons/${lessonId}/approve`, {})).status, 403);
    const edited = await lead.call("POST", `${h.p}/lessons/${lessonId}/edit`, { text: "Use SQLite for the hub." });
    assert.equal((edited.json["lesson"] as Json)["text"], "Use SQLite for the hub.");
    assert.equal((await lead.call("POST", `${h.p}/lessons/${lessonId}/approve`, {})).status, 200);
    assert.equal(getLesson(h.db, lessonId).decidedBy, h.leadM.id);
    assert.equal((await h.agentCall(h.leadAgent.token, "POST", `/api/lessons/${lessonId}/claim`)).status, 200);
  } finally {
    h.server.close();
  }
});

test("a lead cannot touch another project's records through their own project", async () => {
  const h = await start();
  try {
    const foreignLead = createAgent(h.db, { projectId: h.other.id, kind: "interactive", role: "lead" }, "owner");
    const asked = await h.agentCall(foreignLead.token, "POST", "/api/ask", { toRole: "engineer", body: "x" });
    const threadId = asked.json["threadId"] as string;
    const esc = await h.agentCall(foreignLead.token, "POST", "/api/escalations", { threadId, reason: "r" });
    const lead = h.browser();
    await lead.login("lena");
    assert.equal((await lead.call("GET", `${h.p}/threads/${threadId}`)).status, 404);
    assert.equal((await lead.call("POST", `${h.p}/escalations/${esc.json["escalationId"] as string}/dismiss`, {})).status, 404);
    assert.equal((await lead.call("POST", `${h.p}/agents/${foreignLead.agent.id}/revoke`, {})).status, 404);
  } finally {
    h.server.close();
  }
});

test("agent tokens cannot use the dashboard, and session cookies cannot use the agent API", async () => {
  const h = await start();
  try {
    const viaToken = await fetch(`${h.base}${h.p}/overview`, { headers: { authorization: `Bearer ${h.leadAgent.token}` } });
    assert.equal(viaToken.status, 401);
    const b = h.browser();
    await b.login("lena");
    const viaCookie = await fetch(`${h.base}/api/inbox`, { headers: { cookie: b.cookie } });
    assert.equal(viaCookie.status, 401);
  } finally {
    h.server.close();
  }
});

test("dashboard pages are served with a strict content security policy", async () => {
  const h = await start();
  try {
    for (const path of ["/", "/app.js", "/styles.css"]) {
      const res = await fetch(h.base + path);
      assert.equal(res.status, 200, path);
      const csp = res.headers.get("content-security-policy") ?? "";
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    }
    assert.equal((await fetch(`${h.base}/../package.json`)).status, 404);
    assert.equal((await fetch(`${h.base}/index.html`)).status, 404);
  } finally {
    h.server.close();
  }
});

test("the audit view pages newest first", async () => {
  const h = await start();
  try {
    const b = h.browser();
    await b.login("eli");
    const first = await b.call("GET", `${h.p}/audit?limit=2`);
    const lines = first.json["lines"] as Json[];
    assert.equal(lines.length, 2);
    assert.ok((lines[0]!["seq"] as number) > (lines[1]!["seq"] as number));
    const older = await b.call("GET", `${h.p}/audit?limit=2&before=${String(lines[1]!["seq"])}`);
    assert.ok(((older.json["lines"] as Json[])[0]!["seq"] as number) < (lines[1]!["seq"] as number));
    assert.equal((await b.call("GET", `${h.p}/audit?before=x`)).status, 400);
  } finally {
    h.server.close();
  }
});
