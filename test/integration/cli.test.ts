import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/hub/db/open.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { loadConfig } from "../../src/connector/config.ts";
import { runHook } from "../../src/connector/hooks/run.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "src/cli/index.ts");
const FAKE = join(ROOT, "test/fixtures/fake-cohort-mcp.mjs");

interface Ran {
  code: number | null;
  out: string;
  err: string;
}

function run(cwd: string, args: string[], input = "", program = CLI): Promise<Ran> {
  return new Promise((resolve) => {
    const child = spawn(execPath, [program, ...args], { cwd });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function folder(t: TestContext, name = "project"): string {
  const root = mkdtempSync(join(tmpdir(), "cs-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, name));
  return join(root, name);
}

async function hub(t: TestContext, cohortRequired = false) {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner", { cohortRequired });
  const lead = createAgent(db, { projectId: project.id, kind: "interactive", role: "lead" }, "owner");
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, lead };
}

test("connect takes the token from a pipe, checks it, and disconnect undoes everything", async (t) => {
  const dir = folder(t);
  const h = await hub(t);
  const r = await run(dir, ["connect", h.url, "--token-file"], `${h.lead.token}\n`);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Connected to "Demo" as lead/);
  assert.match(r.out, /Team memory is off/);
  assert.ok(!r.out.includes(h.lead.token));
  assert.deepEqual(loadConfig(dir), { hubUrl: h.url, token: h.lead.token });

  assert.equal((await run(dir, ["disconnect"])).code, 0);
  assert.equal(existsSync(join(dir, ".countersign")), false);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal((await run(dir, ["disconnect"])).code, 2);
});

test("a wrong token, an unreachable hub or plain HTTP writes nothing", async (t) => {
  const dir = folder(t);
  const h = await hub(t);
  const wrong = await run(dir, ["connect", h.url, "--token-file"], "cs_wrong");
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /unknown token/);
  assert.match((await run(dir, ["connect", "http://127.0.0.1:1"], "x")).err, /could not reach the hub/);
  assert.match((await run(dir, ["connect", "http://hub.example.com"], "x")).err, /https:/);
  assert.equal(existsSync(join(dir, ".countersign")), false);
});

test("connect finds the project's Cohort, and connecting again keeps the settings", async (t) => {
  const dir = folder(t);
  const h = await hub(t);
  const vault = join(dir, "..", "vault");
  mkdirSync(vault);
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { cohort: { command: execPath, args: [FAKE, vault], env: { COHORT_VAULT_DIR: vault } } } }));
  const r = await run(dir, ["connect", h.url, "--token-file", "--lesson-class", "team-lesson", "--confirm-before-send"], h.lead.token);
  assert.match(r.out, /ask you before each message/);
  assert.match(r.out, /Team memory is on/, r.err);
  assert.deepEqual(loadConfig(dir).cohort, { command: execPath, args: [FAKE, vault], vaultDir: vault, agentId: h.lead.agent.id, lessonClass: "team-lesson" });
  await run(dir, ["connect", h.url, "--token-file"], h.lead.token);
  assert.equal(loadConfig(dir).cohort?.lessonClass, "team-lesson");

  // The hooks use the saved settings; nothing has to be set in the environment.
  const out = await runHook({ hook_event_name: "SessionStart", cwd: dir }, {}, () => {});
  assert.match(out, /run the tests before claiming done/);
});

test("a session without the team memory its lead requires is told to stop", async (t) => {
  const dir = folder(t);
  const h = await hub(t, true);
  assert.match((await run(dir, ["connect", h.url, "--token-file"], h.lead.token)).out, /requires team memory/);
  assert.match(await runHook({ hook_event_name: "SessionStart", cwd: dir }, {}, () => {}), /requires team memory \(Cohort\)/);
  // A session that moved into a subfolder still belongs to the project.
  const moved = await runHook({ hook_event_name: "SessionStart", cwd: tmpdir() }, { CLAUDE_PROJECT_DIR: dir }, () => {});
  assert.match(moved, /requires team memory/);
});

test("unknown commands and options explain themselves without a stack trace", async (t) => {
  const dir = folder(t);
  const help = await run(dir, []);
  assert.equal(help.code, 0);
  assert.match(help.out, /countersign <command>/);
  const unknown = await run(dir, ["frobnicate"]);
  assert.equal(unknown.code, 2);
  const option = await run(dir, ["connect", "--nope"]);
  assert.notEqual(option.code, 0);
  assert.ok(!/\n\s+at /.test(unknown.err + option.err));
  assert.match((await run(dir, ["responder"])).err, /not connected/);
});

test("the built program works through a link, the way npm installs it", async (t) => {
  execFileSync("npm", ["run", "-s", "build"], { cwd: ROOT, shell: process.platform === "win32" });
  const dir = folder(t, "my project");
  const bin = join(dir, "..", "countersign");
  symlinkSync(join(ROOT, "dist/cli/index.js"), bin);
  const db = join(dir, "..", "hub.db");

  const created = await run(dir, ["admin", db, "create-project", "Demo"], "", bin);
  assert.match(created.out, /created project (\S+)/, created.err);
  const projectId = /created project (\S+)/.exec(created.out)![1]!;
  const handle = openDb(db);
  const { token } = createAgent(handle, { projectId, kind: "interactive", role: "engineer" }, "owner");
  handle.close();
  if (process.platform !== "win32") assert.equal(statSync(db).mode & 0o777, 0o600);

  const server = spawn(execPath, [bin, "hub", "--db", db, "--port", "0"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => server.kill("SIGKILL"));
  const url = await new Promise<string>((resolve) => {
    server.stdout.on("data", (d) => {
      const m = /(http:\S+)/.exec(String(d));
      if (m) resolve(m[1]!);
    });
  });
  assert.match(await (await fetch(url)).text(), /<html/i, "the dashboard is in the build");

  const connected = await run(dir, ["connect", url, "--token-file"], token, bin);
  assert.equal(connected.code, 0, connected.err);

  // Run what Claude Code would run: the hook command through a shell, and the MCP server.
  const settings = JSON.parse(readFileSync(join(dir, ".claude/settings.local.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  const command = settings.hooks["SessionStart"]![0]!.hooks[0]!.command;
  assert.match(command, /dist/);
  const hook = execFileSync(command, { shell: true, cwd: dir, encoding: "utf8", input: JSON.stringify({ hook_event_name: "SessionStart", cwd: dir }) });
  assert.match(hook, /"hookEventName":"SessionStart"/);
  const mcp = (JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")) as { mcpServers: Record<string, { args: string[] }> }).mcpServers["countersign"]!;
  const tools = await run(dir, [], `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`, mcp.args[0]!);
  assert.match(tools.out, /cs_report_done/, tools.err);

  const stopped = new Promise((r) => server.once("exit", r));
  server.kill("SIGTERM");
  assert.equal(await stopped, 0, "the hub stops cleanly");
});
