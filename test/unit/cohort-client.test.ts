import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { execPath } from "node:process";
import { CohortClient } from "../../src/connector/cohort/client.ts";
import { buildCohortBrief } from "../../src/connector/cohort/brief.ts";

const FAKE = fileURLToPath(new URL("../fixtures/fake-cohort-mcp.mjs", import.meta.url));
const VAULT = "/nonexistent/synthetic-vault"; // never touched: the client only spawns + reads stdio

function client(): CohortClient {
  return new CohortClient({ command: execPath, args: [FAKE], vaultDir: VAULT, agentId: "test-agent" });
}

test("CohortClient reads load, search, why and status over stdio", async () => {
  const c = client();
  const load = await c.load();
  assert.equal(load.ok, true);
  assert.match(load.text, /run the tests before claiming done/);

  const search = await c.search("done policy");
  assert.match(search.text, /hit C-1 for "done policy"/);

  const why = await c.why("C-1");
  assert.match(why.text, /provenance for C-1: verified by owner/);

  const status = await c.status();
  assert.match(status.text, /1 verified decision/);
});

test("CohortClient degrades gracefully when the engine cannot be spawned", async () => {
  const c = new CohortClient({
    command: execPath,
    args: ["/no/such/cohort-engine.mjs"],
    vaultDir: VAULT,
    agentId: "test-agent",
    timeoutMs: 4000,
  });
  const res = await c.load();
  assert.equal(res.ok, false);
  assert.equal(res.degraded, true);
  assert.match(res.text, /team memory unavailable/);
});

test("the session brief fences Cohort content and honors the size cap", async () => {
  const brief = await buildCohortBrief(client(), { cap: 10_000 });
  assert.match(brief, /COUNTERSIGN_TEAM_MEMORY/);
  assert.match(brief, /run the tests before claiming done/);

  const tiny = await buildCohortBrief(client(), { cap: 8 });
  assert.match(tiny, /trimmed to the 8-character brief cap/);
});

test("the brief degrades to a plain note when Cohort is down", async () => {
  const down = new CohortClient({
    command: execPath,
    args: ["/no/such/engine.mjs"],
    vaultDir: VAULT,
    agentId: "a",
    timeoutMs: 4000,
  });
  const brief = await buildCohortBrief(down);
  assert.match(brief, /team memory unavailable/);
});
