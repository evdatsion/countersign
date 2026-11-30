import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent, revokeAgent } from "../../src/hub/db/repo/agents.ts";
import { createHubServer } from "../../src/hub/http/server.ts";

interface AskBody {
  threadId: string;
  messageId: string;
  delivered: number;
}
interface InboxMessage {
  id: string;
  body: string;
  type: string;
}
interface InboxBody {
  messages: InboxMessage[];
}
interface OkBody {
  ok: boolean;
}

async function body<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function startServer() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  const lead = createAgent(db, { projectId: project.id, kind: "interactive", role: "lead" }, "owner");
  const eng = createAgent(db, { projectId: project.id, kind: "interactive", role: "engineer" }, "owner");
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  return { db, project, lead, eng, server, base: `http://127.0.0.1:${port}`, port };
}

function call(
  base: string,
  path: string,
  token?: string,
  method = "GET",
  reqBody?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (reqBody !== undefined) headers["content-type"] = "application/json";
  return fetch(base + path, {
    method,
    headers,
    body: reqBody === undefined ? undefined : JSON.stringify(reqBody),
  });
}

test("two agents exchange a question and answer through the API", async () => {
  const { eng, lead, server, base } = await startServer();
  try {
    const asked = await body<AskBody>(
      await call(base, "/api/ask", eng.token, "POST", { toRole: "lead", body: "How do I wire the hub?" }),
    );
    assert.equal(asked.delivered, 1);

    const leadInbox = await body<InboxBody>(await call(base, "/api/inbox", lead.token));
    assert.equal(leadInbox.messages.length, 1);
    assert.equal(leadInbox.messages[0]!.body, "How do I wire the hub?");
    assert.equal(leadInbox.messages[0]!.type, "question");

    const replied = await call(base, "/api/reply", lead.token, "POST", {
      threadId: asked.threadId,
      body: "Start the hub, then connect.",
    });
    assert.equal(replied.status, 200);

    const engInbox = await body<InboxBody>(await call(base, "/api/inbox", eng.token));
    assert.equal(engInbox.messages.length, 1);
    assert.equal(engInbox.messages[0]!.type, "answer");
    assert.equal(engInbox.messages[0]!.body, "Start the hub, then connect.");

    const read = await body<OkBody>(
      await call(base, "/api/read", eng.token, "POST", { messageId: engInbox.messages[0]!.id }),
    );
    assert.equal(read.ok, true);
    const after = await body<InboxBody>(await call(base, "/api/inbox", eng.token));
    assert.equal(after.messages.length, 0);
  } finally {
    server.close();
  }
});

test("rejects missing, bad, and revoked tokens, and bad input", async () => {
  const { eng, db, server, base } = await startServer();
  try {
    assert.equal((await call(base, "/api/inbox")).status, 401);
    assert.equal((await call(base, "/api/inbox", "cs_bogus")).status, 401);
    assert.equal((await call(base, "/api/ask", eng.token, "POST", { body: "no role" })).status, 400);
    assert.equal((await call(base, "/health")).status, 200);
    revokeAgent(db, eng.agent.id, "lead");
    assert.equal((await call(base, "/api/inbox", eng.token)).status, 401);
  } finally {
    server.close();
  }
});

test("sse publishes a message event to the project", async () => {
  const { eng, lead, server, base, port } = await startServer();
  try {
    let onConnected = (): void => {};
    const connected = new Promise<void>((r) => {
      onConnected = r;
    });
    const got = new Promise<string>((resolve, reject) => {
      const req = http.get(
        { host: "127.0.0.1", port, path: "/api/events", headers: { authorization: `Bearer ${lead.token}` } },
        (res) => {
          res.setEncoding("utf8");
          let buf = "";
          res.on("data", (c: string) => {
            buf += c;
            if (buf.includes(": connected")) onConnected();
            if (buf.includes("event: message")) {
              resolve(buf);
              req.destroy();
            }
          });
        },
      );
      req.on("error", reject);
      setTimeout(() => {
        req.destroy();
        reject(new Error("sse timeout"));
      }, 5000);
    });
    await connected; // fire only once the SSE stream is registered
    await call(base, "/api/ask", eng.token, "POST", { toRole: "lead", body: "hi" });
    assert.ok((await got).includes("event: message"));
  } finally {
    server.close();
  }
});
