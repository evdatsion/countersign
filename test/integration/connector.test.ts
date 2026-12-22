import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { HubClient } from "../../src/connector/hubClient.ts";
import { buildTools } from "../../src/connector/tools.ts";
import { runMcpServer } from "../../src/connector/mcp/server.ts";

interface AskResult {
  threadId: string;
  delivered: number;
}
interface InboxResult {
  messages: { id: string; body: string; type: string }[];
}

async function withHub() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  const lead = createAgent(db, { projectId: project.id, kind: "interactive", role: "lead" }, "owner");
  const eng = createAgent(db, { projectId: project.id, kind: "interactive", role: "engineer" }, "owner");
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, lead, eng };
}

test("HubClient drives ask, inbox, reply through the hub", async () => {
  const { server, base, lead, eng } = await withHub();
  try {
    const engClient = new HubClient({ baseUrl: base, token: eng.token });
    const leadClient = new HubClient({ baseUrl: base, token: lead.token });
    const asked = (await engClient.ask({ toRole: "lead", body: "q1" })) as AskResult;
    assert.equal(asked.delivered, 1);
    const leadInbox = (await leadClient.inbox()) as InboxResult;
    assert.equal(leadInbox.messages[0]!.body, "q1");
    await leadClient.reply({ threadId: asked.threadId, body: "a1" });
    const engInbox = (await engClient.inbox()) as InboxResult;
    assert.equal(engInbox.messages[0]!.body, "a1");
  } finally {
    server.close();
  }
});

test("HubClient surfaces hub errors", async () => {
  const { server, base } = await withHub();
  try {
    const bad = new HubClient({ baseUrl: base, token: "cs_bogus" });
    await assert.rejects(
      () => bad.inbox(),
      (e: unknown) => e instanceof Error && e.message.includes("hub 401"),
    );
  } finally {
    server.close();
  }
});

test("cs_* tools expose the expected names and map to hub actions", async () => {
  const { server, base, lead, eng } = await withHub();
  try {
    const engTools = buildTools(new HubClient({ baseUrl: base, token: eng.token }));
    const leadTools = buildTools(new HubClient({ baseUrl: base, token: lead.token }));
    assert.deepEqual(engTools.map((t) => t.name), [
      "cs_ask",
      "cs_reply",
      "cs_blocker",
      "cs_broadcast",
      "cs_report_done",
      "cs_inbox",
      "cs_context",
      "cs_why",
      "cs_lesson",
    ]);
    const ask = engTools.find((t) => t.name === "cs_ask")!;
    const asked = (await ask.handler({ to: "lead", question: "hola" })) as AskResult;
    assert.ok(asked.threadId);
    const inboxTool = leadTools.find((t) => t.name === "cs_inbox")!;
    const inbox = (await inboxTool.handler({})) as InboxResult;
    assert.equal(inbox.messages[0]!.body, "hola");
  } finally {
    server.close();
  }
});

interface RpcResponse {
  id?: number;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
}

/** Drive an MCP server over in-memory streams, resolving responses by id. */
function driver() {
  const input = new PassThrough();
  const output = new PassThrough();
  const pending = new Map<number, (m: RpcResponse) => void>();
  let buf = "";
  output.setEncoding("utf8");
  output.on("data", (c: string) => {
    buf += c;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line) as RpcResponse;
      if (m.id !== undefined && pending.has(m.id)) {
        pending.get(m.id)!(m);
        pending.delete(m.id);
      }
    }
  });
  let id = 1;
  const rpc = (method: string, params?: unknown): Promise<RpcResponse> =>
    new Promise((resolve) => {
      const myId = id++;
      pending.set(myId, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: myId, method, params })}\n`);
    });
  return { input, output, rpc };
}

test("MCP server: handshake, tools/list, and tools/call cs_inbox", async () => {
  const { server, base, lead, eng } = await withHub();
  await new HubClient({ baseUrl: base, token: eng.token }).ask({ toRole: "lead", body: "ping" });
  const d = driver();
  runMcpServer(buildTools(new HubClient({ baseUrl: base, token: lead.token })), d.input, d.output);
  try {
    const init = await d.rpc("initialize", {});
    assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, "countersign");

    const list = await d.rpc("tools/list", {});
    const names = (list.result as { tools: { name: string }[] }).tools.map((t) => t.name);
    assert.deepEqual(names, [
      "cs_ask",
      "cs_reply",
      "cs_blocker",
      "cs_broadcast",
      "cs_report_done",
      "cs_inbox",
      "cs_context",
      "cs_why",
      "cs_lesson",
    ]);

    const call = await d.rpc("tools/call", { name: "cs_inbox", arguments: {} });
    const content = (call.result as { content: { text: string }[] }).content;
    const payload = JSON.parse(content[0]!.text) as InboxResult;
    assert.equal(payload.messages[0]!.body, "ping");

    const unknown = await d.rpc("tools/call", { name: "nope", arguments: {} });
    assert.ok(unknown.error);
  } finally {
    server.close();
  }
});
