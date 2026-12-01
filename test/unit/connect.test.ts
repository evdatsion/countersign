import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig, loadConfig, isConnected } from "../../src/connector/config.ts";
import { connect, disconnect } from "../../src/connector/connect.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

function tempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "cs-proj-"));
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  writeFileSync(join(dir, ".git", "info", "exclude"), "# existing\n");
  return dir;
}

function opts(dir: string) {
  return {
    projectDir: dir,
    hubUrl: "http://127.0.0.1:8787",
    token: "cs_tok",
    nodePath: "/usr/bin/node",
    mcpEntry: "/opt/countersign/mcp.js",
    hookEntry: "/opt/countersign/hook.js",
  };
}

test("saveConfig/loadConfig round-trips, token file is 0600, no token in config.json", () => {
  const dir = tempProject();
  try {
    saveConfig(dir, { hubUrl: "http://127.0.0.1:1", token: "cs_secret" });
    assert.equal(isConnected(dir), true);
    assert.deepEqual(loadConfig(dir), { hubUrl: "http://127.0.0.1:1", token: "cs_secret" });
    const mode = statSync(join(dir, ".countersign", "token")).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.ok(!readFileSync(join(dir, ".countersign", "config.json"), "utf8").includes("cs_secret"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig throws when not connected", () => {
  const dir = tempProject();
  try {
    assert.throws(
      () => loadConfig(dir),
      (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_CONFIG",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connect writes settings, mcp.json and git exclude, keeping the token out of them", () => {
  const dir = tempProject();
  try {
    connect(opts(dir));
    const settings = readFileSync(join(dir, ".claude", "settings.local.json"), "utf8");
    assert.ok(settings.includes("UserPromptSubmit"));
    assert.ok(settings.includes("SessionStart"));
    assert.ok(!settings.includes("cs_tok"));
    const parsedSettings = JSON.parse(settings) as {
      enabledMcpjsonServers?: string[];
      enableAllProjectMcpServers?: boolean;
      env?: Record<string, string>;
    };
    // Enable only our server by name; never the broad allow-all flag (spike S1).
    assert.deepEqual(parsedSettings.enabledMcpjsonServers, ["countersign"]);
    assert.equal(parsedSettings.enableAllProjectMcpServers, undefined);
    // The MCP tool timeout is raised via local settings env (spike S4) for blocking cs_ask.
    assert.equal(parsedSettings.env?.["MCP_TOOL_TIMEOUT"], "660000");
    const mcpText = readFileSync(join(dir, ".mcp.json"), "utf8");
    assert.ok(!mcpText.includes("cs_tok"));
    const mcp = JSON.parse(mcpText) as { mcpServers: { countersign: { command: string } } };
    assert.equal(mcp.mcpServers.countersign.command, "/usr/bin/node");
    const excl = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
    assert.ok(excl.includes(".countersign/"));
    assert.ok(excl.includes(".mcp.json"));
    assert.deepEqual(loadConfig(dir), { hubUrl: "http://127.0.0.1:8787", token: "cs_tok" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("disconnect restores a pre-existing settings file and removes our additions", () => {
  const dir = tempProject();
  try {
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.local.json"), '{"mine":true}\n');
    connect(opts(dir));
    assert.ok(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8").includes("UserPromptSubmit"));
    disconnect(dir);
    assert.deepEqual(
      JSON.parse(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8")),
      { mine: true },
    );
    assert.equal(existsSync(join(dir, ".mcp.json")), false);
    assert.equal(existsSync(join(dir, ".countersign")), false);
    const excl = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
    assert.ok(!excl.includes(".countersign/"));
    assert.ok(excl.includes("# existing"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("connect does not duplicate the git exclude block", () => {
  const dir = tempProject();
  try {
    connect(opts(dir));
    connect(opts(dir));
    const excl = readFileSync(join(dir, ".git", "info", "exclude"), "utf8");
    const count = (excl.match(/local connector config/g) ?? []).length;
    assert.equal(count, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
