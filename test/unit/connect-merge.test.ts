import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHubUrl, loadConfig } from "../../src/connector/config.ts";
import type { KeychainBackend } from "../../src/connector/keychain.ts";
import { connect, disconnect } from "../../src/connector/connect.ts";

const SETTINGS = ".claude/settings.local.json";

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cs-merge-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const dir = join(root, "repo");
  mkdirSync(join(dir, ".claude"), { recursive: true });
  git(dir, "init", "-q");
  return {
    root, dir, git,
    write: (rel: string, value: unknown) => writeFileSync(join(dir, rel), typeof value === "string" ? value : JSON.stringify(value)),
    read: (rel: string) => JSON.parse(readFileSync(join(dir, rel), "utf8")) as Record<string, unknown>,
    connect: (over: Record<string, unknown> = {}) =>
      connect({ projectDir: dir, hubUrl: "http://127.0.0.1:1", token: "cs_tok", nodePath: "/opt/my node/node", mcpEntry: "/opt/cs/mcp.js", hookEntry: "/opt/cs/hook.js", ...over }),
  };
}

const MINE = {
  permissions: { allow: ["Bash(ls)"], deny: ["Read(./.env)"] },
  enabledMcpjsonServers: ["other"],
  env: { FOO: "1" },
  hooks: { Stop: [{ hooks: [{ type: "command", command: "my-hook" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard" }] }] },
};
const SERVERS = { mcpServers: { other: { command: "other-mcp" } } };

test("the person's settings and MCP servers stay in effect, and come back unchanged", (t) => {
  const p = project(t);
  p.write(SETTINGS, MINE);
  p.write(".mcp.json", SERVERS);
  p.connect();
  const s = p.read(SETTINGS) as typeof MINE;
  assert.deepEqual(s.permissions.allow, ["Bash(ls)"]);
  assert.ok(s.permissions.deny.includes("Read(./.env)") && s.permissions.deny.includes("Read(./.countersign/**)"));
  assert.deepEqual(s.enabledMcpjsonServers, ["other", "countersign"]);
  assert.equal(s.env.FOO, "1");
  assert.equal(s.hooks.Stop[0]!.hooks[0]!.command, "my-hook");
  assert.equal(s.hooks.Stop.length, 2);
  assert.deepEqual(s.hooks.PreToolUse, MINE.hooks.PreToolUse);
  assert.deepEqual(Object.keys((p.read(".mcp.json") as typeof SERVERS).mcpServers), ["other", "countersign"]);
  disconnect(p.dir);
  assert.deepEqual(p.read(SETTINGS), MINE);
  assert.deepEqual(p.read(".mcp.json"), SERVERS);
});

test("connecting twice adds nothing twice, and disconnect still restores the originals", (t) => {
  const p = project(t);
  p.write(SETTINGS, MINE);
  p.connect();
  p.connect({ hookEntry: "/opt/newer/hook.js" });
  const hooks = (p.read(SETTINGS) as typeof MINE).hooks;
  assert.equal(hooks.Stop.length, 2);
  assert.match(hooks.Stop[1]!.hooks[0]!.command, /newer/);
  disconnect(p.dir);
  assert.deepEqual(p.read(SETTINGS), MINE);
  assert.equal(existsSync(join(p.dir, ".mcp.json")), false, "we created it, so it goes");
});

test("changes made while connected survive disconnecting", (t) => {
  const p = project(t);
  p.connect();
  const s = p.read(SETTINGS);
  p.write(SETTINGS, { ...s, model: "x" });
  disconnect(p.dir);
  assert.deepEqual(p.read(SETTINGS), { model: "x" });
});

test("a broken settings file stops connect before anything changes", (t) => {
  const p = project(t);
  p.write(SETTINGS, "{ not json");
  assert.throws(() => p.connect(), /not valid JSON/);
  assert.equal(existsSync(join(p.dir, ".countersign")), false);
  assert.equal(existsSync(join(p.dir, ".mcp.json")), false);
});

test("someone else's server named countersign is not overwritten", (t) => {
  const p = project(t);
  p.write(".mcp.json", { mcpServers: { countersign: { command: "theirs" } } });
  assert.throws(() => p.connect(), /already has a server/);
});

test("the hook command runs from a folder with spaces", { skip: process.platform === "win32" }, (t) => {
  const p = project(t);
  p.connect();
  const s = p.read(SETTINGS) as typeof MINE;
  assert.equal(s.hooks.Stop[0]!.hooks[0]!.command, "'/opt/my node/node' '/opt/cs/hook.js'");
});

test("git never sees our files: repository root, subfolder and worktree", (t) => {
  const p = project(t);
  p.git(p.dir, "commit", "-q", "--allow-empty", "-m", "start");
  const tree = join(p.root, "tree");
  p.git(p.dir, "worktree", "add", "-q", tree);
  const sub = join(p.dir, "packages", "app");
  mkdirSync(sub, { recursive: true });
  for (const dir of [p.dir, sub, tree]) {
    p.connect({ projectDir: dir });
    assert.equal(p.git(dir, "status", "--porcelain", "-uall"), "", dir);
  }
  const exclude = (): string => readFileSync(join(p.dir, ".git", "info", "exclude"), "utf8");
  disconnect(sub);
  assert.ok(!exclude().includes("packages/app"));
  assert.ok(exclude().includes("/.mcp.json"), "the other project's lines stay");
});

test("connect reports files that the project commits", (t) => {
  const p = project(t);
  p.write(".mcp.json", SERVERS);
  p.git(p.dir, "add", ".mcp.json");
  assert.deepEqual(p.connect().trackedFiles, [".mcp.json"]);
});

test("Cohort settings are saved with the project", (t) => {
  const p = project(t);
  const cohort = { command: "cohort-mcp", args: ["a b"], vaultDir: "/v", agentId: "agt-1" };
  p.connect({ cohort });
  assert.deepEqual(loadConfig(p.dir).cohort, cohort);
});

test("the token is never sent over plain HTTP, except to this machine", () => {
  assert.equal(checkHubUrl("https://hub.example.com/"), "https://hub.example.com");
  assert.equal(checkHubUrl("http://localhost:8787"), "http://localhost:8787");
  assert.equal(checkHubUrl("http://[::1]:8787"), "http://[::1]:8787");
  for (const bad of ["http://hub.example.com", "http://127.0.0.1.example.com", "ftp://localhost", "hub.example.com", "https://a:b@hub.example.com"]) {
    assert.throws(() => checkHubUrl(bad), { code: "COUNTERSIGN_E_CONFIG" }, bad);
  }
});

/** A keychain in memory; `quiet` accepts a secret and loses it, like a locked keyring service. */
function memoryKeychain(quiet = false): KeychainBackend & { value?: string } {
  return {
    name: "memory",
    available: () => true,
    store(secret) {
      if (!quiet) this.value = secret;
    },
    load() {
      return this.value;
    },
    remove() {
      this.value = undefined;
    },
  };
}

test("the token goes into the keychain, not a file, and disconnect removes it", (t) => {
  const p = project(t);
  const keychain = memoryKeychain();
  p.connect(); // first in a file, as on a machine without a keychain
  p.connect({ tokenStore: keychain });
  assert.equal(existsSync(join(p.dir, ".countersign", "token")), false);
  assert.equal(loadConfig(p.dir, () => keychain).token, "cs_tok");
  assert.throws(() => loadConfig(p.dir, () => memoryKeychain()), /keychain did not give the hub token/);
  disconnect(p.dir, keychain);
  assert.equal(keychain.value, undefined);
});

test("a keychain that loses the token falls back to the file", (t) => {
  const p = project(t);
  p.connect({ tokenStore: memoryKeychain(true) });
  assert.equal(loadConfig(p.dir, () => undefined).token, "cs_tok");
});

test("asking before each send is kept on reconnect, can be turned off, and leaves the person's own rules", (t) => {
  const p = project(t);
  const mine = { permissions: { ask: ["Bash(git push)", "mcp__countersign__cs_ask"] } };
  p.write(SETTINGS, mine);
  const ask = () => (p.read(SETTINGS)["permissions"] as { ask?: string[] }).ask ?? [];
  assert.equal(p.connect().confirmBeforeSend, false);
  assert.deepEqual(ask(), mine.permissions.ask);

  p.connect({ confirmBeforeSend: true });
  const sending = ["cs_ask", "cs_reply", "cs_blocker", "cs_broadcast", "cs_report_done", "cs_lesson"].map((n) => `mcp__countersign__${n}`);
  assert.deepEqual(ask().toSorted(), ["Bash(git push)", ...sending].toSorted());
  assert.equal(p.connect().confirmBeforeSend, true);
  assert.equal(ask().length, 7);

  p.connect({ confirmBeforeSend: false });
  assert.deepEqual(ask(), mine.permissions.ask);
  p.connect({ confirmBeforeSend: true });
  disconnect(p.dir);
  assert.deepEqual(p.read(SETTINGS), mine);
});
