import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  copyFileSync,
  rmSync,
} from "node:fs";
import { join, basename } from "node:path";
import { saveConfig, CONNECTOR_DIR } from "./config.ts";

export interface ConnectOptions {
  projectDir: string;
  hubUrl: string;
  token: string;
  /** Absolute path to a Node >= 24.14 binary used for hook and MCP commands. */
  nodePath: string;
  /** Path to the connector's MCP entry file. */
  mcpEntry: string;
  /** Path to the connector's delivery-hook entry file. */
  hookEntry: string;
}

/** The MCP server's name in `.mcp.json`; also the sole entry in `enabledMcpjsonServers`. */
const MCP_SERVER_NAME = "countersign";

/** MCP tool timeout written into the project env; cs_ask waits strictly inside it. */
const MCP_TOOL_TIMEOUT_MS = 660_000;

const EXCLUDE_BEGIN = "# >>> countersign (local connector config, never commit)";
const EXCLUDE_END = "# <<< countersign";
const EXCLUDE_PATHS = [".claude/settings.local.json", ".mcp.json", `${CONNECTOR_DIR}/`];

/** Files we manage, relative to the project directory. */
const MANAGED = [".claude/settings.local.json", ".mcp.json"] as const;

interface State {
  managed: { path: string; hadBackup: boolean }[];
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function backupsDir(projectDir: string): string {
  return join(projectDir, CONNECTOR_DIR, "backups");
}

/**
 * Connect a project: write project-local Claude config (hooks + MCP server),
 * store the hub URL and token under `.countersign/`, and exclude all of it from
 * git. Any pre-existing settings are backed up so `disconnect` can restore them.
 * User-level Claude config is never touched.
 */
export function connect(opts: ConnectOptions): void {
  const { projectDir } = opts;
  saveConfig(projectDir, { hubUrl: opts.hubUrl, token: opts.token });
  mkdirSync(backupsDir(projectDir), { recursive: true });

  const state: State = { managed: [] };
  for (const rel of MANAGED) {
    const abs = join(projectDir, rel);
    const hadBackup = existsSync(abs);
    if (hadBackup) copyFileSync(abs, join(backupsDir(projectDir), basename(rel)));
    state.managed.push({ path: rel, hadBackup });
  }

  mkdirSync(join(projectDir, ".claude"), { recursive: true });
  const hookCmd = { type: "command", command: `${opts.nodePath} ${opts.hookEntry}` };
  // Enable only our own project-scope MCP server by name (spike S1): a project `.mcp.json`
  // plus an explicit `enabledMcpjsonServers` allowlist loads headlessly, where the broad
  // `enableAllProjectMcpServers` does not. We never touch the user-level `~/.claude.json`.
  writeJson(join(projectDir, ".claude", "settings.local.json"), {
    enabledMcpjsonServers: [MCP_SERVER_NAME],
    // Raise the MCP tool timeout so a blocking cs_ask can wait for a reply (spike S4:
    // the ~60 s default would abort it). cs_ask clamps its wait to end before this.
    env: { MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS) },
    hooks: {
      SessionStart: [{ hooks: [hookCmd] }],
      UserPromptSubmit: [{ hooks: [hookCmd] }],
    },
  });
  writeJson(join(projectDir, ".mcp.json"), {
    mcpServers: { [MCP_SERVER_NAME]: { command: opts.nodePath, args: [opts.mcpEntry] } },
  });

  updateGitExclude(projectDir);
  writeJson(join(projectDir, CONNECTOR_DIR, "state.json"), state);
}

/** Disconnect a project: restore backed-up config, remove what we added. */
export function disconnect(projectDir: string): void {
  const statePath = join(projectDir, CONNECTOR_DIR, "state.json");
  if (existsSync(statePath)) {
    const state = JSON.parse(readFileSync(statePath, "utf8")) as State;
    for (const { path: rel, hadBackup } of state.managed) {
      const abs = join(projectDir, rel);
      const backup = join(backupsDir(projectDir), basename(rel));
      if (hadBackup && existsSync(backup)) {
        copyFileSync(backup, abs);
      } else {
        rmSync(abs, { force: true });
      }
    }
  }
  removeGitExclude(projectDir);
  rmSync(join(projectDir, CONNECTOR_DIR), { recursive: true, force: true });
}

function updateGitExclude(projectDir: string): void {
  const excludePath = join(projectDir, ".git", "info", "exclude");
  if (!existsSync(excludePath)) return; // not a git project; nothing to exclude
  const current = readFileSync(excludePath, "utf8");
  if (current.includes(EXCLUDE_BEGIN)) return; // already present
  const block = [EXCLUDE_BEGIN, ...EXCLUDE_PATHS, EXCLUDE_END, ""].join("\n");
  writeFileSync(excludePath, `${current.endsWith("\n") ? current : `${current}\n`}${block}`);
}

function removeGitExclude(projectDir: string): void {
  const excludePath = join(projectDir, ".git", "info", "exclude");
  if (!existsSync(excludePath)) return;
  const lines = readFileSync(excludePath, "utf8").split("\n");
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (line === EXCLUDE_BEGIN) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line === EXCLUDE_END) skipping = false;
      continue;
    }
    out.push(line);
  }
  writeFileSync(excludePath, out.join("\n"));
}
