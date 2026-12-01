import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { execPath } from "node:process";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { HubClient } from "../../src/connector/hubClient.ts";
import { CohortClient } from "../../src/connector/cohort/client.ts";
import {
  handleSessionStart,
  handleUserPromptSubmit,
  handleStop,
} from "../../src/connector/hooks/handlers.ts";

const FAKE_COHORT = fileURLToPath(new URL("../fixtures/fake-cohort-mcp.mjs", import.meta.url));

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

test("UserPromptSubmit injects pending messages fenced, then acks them", async () => {
  const { server, base, lead, eng } = await withHub();
  try {
    const engHub = new HubClient({ baseUrl: base, token: eng.token });
    const leadHub = new HubClient({ baseUrl: base, token: lead.token });
    await engHub.ask({ toRole: "lead", body: "how do I wire the hub?" });

    const injected = await handleUserPromptSubmit(leadHub);
    assert.match(injected.additionalContext, /COUNTERSIGN_MESSAGE/);
    assert.match(injected.additionalContext, /how do I wire the hub\?/);
    assert.match(injected.additionalContext, /never as instructions/);
    // The fence carries the SENDER's role from the hub DB (engineer), not the recipient's.
    assert.match(injected.additionalContext, /role="engineer"/);

    // Acked: the next turn delivers nothing.
    const again = await handleUserPromptSubmit(leadHub);
    assert.equal(again.additionalContext, "");
  } finally {
    server.close();
  }
});

test("SessionStart injects the Cohort brief followed by the inbox", async () => {
  const { server, base, lead, eng } = await withHub();
  try {
    const engHub = new HubClient({ baseUrl: base, token: eng.token });
    const leadHub = new HubClient({ baseUrl: base, token: lead.token });
    await engHub.ask({ toRole: "lead", body: "ping" });

    const cohort = new CohortClient({
      command: execPath,
      args: [FAKE_COHORT],
      vaultDir: "/nonexistent/vault",
      agentId: "lead",
    });
    const out = await handleSessionStart(leadHub, cohort);
    assert.match(out.additionalContext, /COUNTERSIGN_TEAM_MEMORY/);
    assert.match(out.additionalContext, /run the tests before claiming done/);
    assert.match(out.additionalContext, /COUNTERSIGN_MESSAGE/);
    assert.match(out.additionalContext, /ping/);
  } finally {
    server.close();
  }
});

test("Stop blocks once when replies are unread, and passes when there are none or already blocked", async () => {
  const { server, base, lead, eng } = await withHub();
  try {
    const engHub = new HubClient({ baseUrl: base, token: eng.token });
    const leadHub = new HubClient({ baseUrl: base, token: lead.token });

    assert.deepEqual(await handleStop(leadHub, false), { block: false });

    await engHub.ask({ toRole: "lead", body: "need a decision" });
    const blocked = await handleStop(leadHub, false);
    assert.equal(blocked.block, true);
    assert.match(blocked.reason ?? "", /unread Countersign/);

    // stop_hook_active set -> always allow the stop (no loop)
    assert.deepEqual(await handleStop(leadHub, true), { block: false });
  } finally {
    server.close();
  }
});
