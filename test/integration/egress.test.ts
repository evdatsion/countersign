import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { adminApproveLesson, adminCreateLesson } from "../../src/hub/admin.ts";
import { openDb } from "../../src/hub/db/open.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { getLesson } from "../../src/hub/db/repo/lessons.ts";
import { tempRepo } from "../fixtures/temp-repo.ts";

const file = (rel: string): string => fileURLToPath(new URL(`../../${rel}`, import.meta.url));

/**
 * Book sections 0.2.7 and 7.9: no calls to any outside service. The real programs run as
 * separate processes, each with every connection that leaves this machine refused and logged.
 * The head responder is left out: calling Anthropic's API is its purpose.
 */
test("the hub and connector work with the network blocked, and never try to use it", async (t) => {
  const repo = tempRepo();
  const root = mkdtempSync(join(tmpdir(), "cs-egress-"));
  const log = join(root, "attempts.log");
  const vault = join(root, "vault");
  mkdirSync(vault);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: `--import=${pathToFileURL(file("test/fixtures/no-network.mjs")).href}`,
    NO_NETWORK_LOG: log,
  };
  const run = (args: string[], input = "", cwd = repo.dir) => {
    const r = spawnSync(execPath, args, { cwd, env, input, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const cli = file("src/cli/index.ts");
  const attempts = (): string => (existsSync(log) ? readFileSync(log, "utf8") : "");

  // The guard itself works: all three ways out are refused and logged.
  run(["-e", `
    const quiet = () => {};
    fetch("http://192.0.2.1/").catch(quiet);
    fetch("http://example.com/").catch(quiet);
    try { require("node:dns").resolve("example.com", quiet); } catch {}
    try { require("node:dgram").createSocket("udp4").send("x", 53, "192.0.2.1"); } catch {}
    setTimeout(() => process.exit(0), 300);`]);
  assert.match(attempts(), /connect 192\.0\.2\.1/);
  assert.match(attempts(), /(connect|dns) example\.com/);
  assert.match(attempts(), /dns example\.com/);
  assert.match(attempts(), /udp send/);
  rmSync(log);

  const dbPath = join(root, "hub.db");
  const projectId = /created project (\S+)/.exec(run([cli, "admin", dbPath, "create-project", "Demo"]))![1]!;
  const db = openDb(dbPath);
  const lead = createAgent(db, { projectId, kind: "interactive", role: "lead" }, "owner");
  const hub = spawn(execPath, [cli, "hub", "--db", dbPath, "--port", "0"], { env, stdio: ["ignore", "pipe", "inherit"] });
  t.after(async () => {
    const gone = new Promise((r) => hub.once("exit", r));
    hub.kill("SIGKILL");
    await gone;
    db.close();
    repo.remove();
    rmSync(root, { recursive: true, force: true });
  });
  const url = await new Promise<string>((r) => hub.stdout.on("data", (d) => r(/http:\S+/.exec(String(d))![0])));

  // Connect, with a Cohort, then deliver, ask, report done and send a lesson.
  writeFileSync(join(repo.dir, ".mcp.json"), JSON.stringify({ mcpServers: { cohort: { command: execPath, args: [file("test/fixtures/fake-cohort-mcp.mjs"), vault], env: { COHORT_VAULT_DIR: vault } } } }));
  assert.match(run([cli, "connect", url, "--token-file", "--lesson-class", "x"], lead.token), /Team memory is on/);
  const lesson = adminCreateLesson(db, { projectId, sourceKind: "agent_suggestion", text: "Pin versions." });
  adminApproveLesson(db, lesson.id);
  const hook = (event: string): string => run([file("src/connector/hooks/run.ts")], JSON.stringify({ hook_event_name: event, cwd: repo.dir }));
  assert.match(hook("SessionStart"), /run the tests before claiming done/);
  const call = (id: number, name: string, args: unknown): string =>
    `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`;
  const mcp = spawn(execPath, [file("src/connector/mcp/index.ts")], { cwd: repo.dir, env, stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  mcp.stdout.on("data", (d) => (out += String(d)));
  mcp.stdin.write(call(1, "cs_broadcast", { message: "hello" }) + call(2, "cs_context", { query: "tests" }) +
    call(3, "cs_report_done", { summary: "Nothing changed.", done: [], not_done: [], tests: [], files_changed: [] }));
  for (let i = 0; i < 400 && (out.match(/"id":/g) ?? []).length < 3; i++) await sleep(50);
  mcp.stdin.end();
  mcp.kill();
  assert.match(out, /hit C-1/);
  assert.match(out, /verified|unverifiable/);
  hook("UserPromptSubmit");
  hook("Stop");
  for (let i = 0; i < 200 && getLesson(db, lesson.id).status !== "proposed"; i++) await sleep(50);
  assert.equal(getLesson(db, lesson.id).status, "proposed");

  assert.equal(attempts(), "", "something tried to reach the network");
});
