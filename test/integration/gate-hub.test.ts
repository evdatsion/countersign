import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Db } from "../../src/hub/db/open.ts";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { HubClient } from "../../src/connector/hubClient.ts";
import { buildTools, type McpTool } from "../../src/connector/tools.ts";

const SECRET = "AKIA" + "IOSFODNN7EXAMPLE"; // built so no literal secret is in the source

async function withTools() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  const lead = createAgent(db, { projectId: project.id, kind: "interactive", role: "lead" }, "owner");
  const eng = createAgent(db, { projectId: project.id, kind: "interactive", role: "engineer" }, "owner");
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tools = buildTools(new HubClient({ baseUrl: base, token: eng.token }));
  const tool = (name: string): McpTool => tools.find((t) => t.name === name)!;
  return { db, server, tool, leadToken: lead.token, base };
}

/** Count message rows whose stored body contains the secret (must always be 0). */
function messagesWithSecret(db: Db): number {
  const rows = db.prepare("SELECT body FROM messages").all() as { body: string }[];
  return rows.filter((r) => r.body.includes(SECRET)).length;
}

test("a secret in cs_ask is blocked and never reaches the hub DB", async () => {
  const { db, server, tool } = await withTools();
  try {
    const res = (await tool("cs_ask").handler({ to: "lead", question: `token is ${SECRET}` })) as {
      blocked?: boolean;
      reason?: string;
    };
    assert.equal(res.blocked, true);
    assert.match(res.reason ?? "", /secret detected/);
    assert.equal(messagesWithSecret(db), 0, "no message row may contain the secret");
    // nothing was created at all for a blocked ask
    const count = (db.prepare("SELECT count(*) AS n FROM messages").get() as { n: number }).n;
    assert.equal(count, 0);
  } finally {
    server.close();
  }
});

test("a clean cs_ask is sent and stores its gate report", async () => {
  const { db, server, tool } = await withTools();
  try {
    const res = (await tool("cs_ask").handler({ to: "lead", question: "should I add a parser test?" })) as {
      threadId?: string;
      status?: string;
    };
    assert.ok(res.threadId);
    assert.equal(res.status, "sent");
    const row = db.prepare("SELECT gate_report_json FROM messages LIMIT 1").get() as {
      gate_report_json: string | null;
    };
    assert.ok(row.gate_report_json, "the gate report is stored with the message");
    const report = JSON.parse(row.gate_report_json!) as { ok: boolean };
    assert.equal(report.ok, true);
  } finally {
    server.close();
  }
});

test("a secret in cs_lesson is blocked and no lesson is created", async () => {
  const { db, server, tool } = await withTools();
  try {
    const res = (await tool("cs_lesson").handler({ text: `remember the key ${SECRET}` })) as {
      blocked?: boolean;
    };
    assert.equal(res.blocked, true);
    const count = (db.prepare("SELECT count(*) AS n FROM lessons").get() as { n: number }).n;
    assert.equal(count, 0);
  } finally {
    server.close();
  }
});

test("a secret in cs_reply is blocked and never stored", async () => {
  const { db, server, tool, base, leadToken } = await withTools();
  try {
    // open a thread first with a clean question
    const asked = (await tool("cs_ask").handler({ to: "lead", question: "ready to review?" })) as {
      threadId: string;
    };
    // the lead replies with a secret -> must be blocked
    const leadTool = buildTools(new HubClient({ baseUrl: base, token: leadToken })).find(
      (t) => t.name === "cs_reply",
    )!;
    const res = (await leadTool.handler({ thread_id: asked.threadId, body: `creds: ${SECRET}` })) as {
      blocked?: boolean;
    };
    assert.equal(res.blocked, true);
    assert.equal(messagesWithSecret(db), 0);
  } finally {
    server.close();
  }
});

test("a secret in cohort refs or a ref path is blocked too", async () => {
  const { db, server, tool } = await withTools();
  try {
    const viaRefs = (await tool("cs_ask").handler({
      to: "lead",
      question: "see the decision",
      cohort_refs: [SECRET],
    })) as { blocked?: boolean };
    assert.equal(viaRefs.blocked, true);
    const viaPath = (await tool("cs_reply").handler({
      thread_id: "thr-x",
      body: "see file",
      refs: [{ path: `config/${SECRET}.json` }],
    })) as { blocked?: boolean };
    assert.equal(viaPath.blocked, true);
    const viaBlocker = (await tool("cs_blocker").handler({ summary: "stuck", tried: `key ${SECRET}` })) as {
      blocked?: boolean;
    };
    assert.equal(viaBlocker.blocked, true);
    const rows = db.prepare("SELECT body, cohort_refs_json, refs_json FROM messages").all();
    assert.ok(!JSON.stringify(rows).includes(SECRET));
  } finally {
    server.close();
  }
});
