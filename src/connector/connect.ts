import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { saveConfig, tokenKeychain, CONNECTOR_DIR, type CohortSettings } from "./config.ts";
import type { KeychainBackend } from "./keychain.ts";
import { CountersignError } from "../shared/errors.ts";
import { isPlainObject, isString } from "../shared/schema.ts";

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
  cohort?: CohortSettings;
  /** Have Claude Code ask the person before each message is sent. Undefined keeps the earlier choice. */
  confirmBeforeSend?: boolean;
  /** The OS keychain for the token; without one it goes into a file only the user can read. */
  tokenStore?: KeychainBackend;
}

export interface ConnectResult {
  confirmBeforeSend: boolean;
  /** Files we changed that the project commits to git, so the person can avoid committing our part. */
  trackedFiles: string[];
}

/** The MCP server's name in `.mcp.json` and in `enabledMcpjsonServers`. */
const MCP_SERVER_NAME = "countersign";

/** MCP tool timeout written into the project env; cs_ask waits strictly inside it. */
const MCP_TOOL_TIMEOUT_MS = "660000";

const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"] as const;
/** The connector's folder holds the hub token, which the agent has no reason to read. */
const DENY_RULES = [`Read(./${CONNECTOR_DIR}/**)`, `Edit(./${CONNECTOR_DIR}/**)`];

/** The tools that send text to the hub. */
const ASK_RULES = ["cs_ask", "cs_reply", "cs_blocker", "cs_broadcast", "cs_report_done", "cs_lesson"].map(
  (tool) => `mcp__${MCP_SERVER_NAME}__${tool}`,
);

const EXCLUDE_BEGIN = "# >>> countersign (local connector config, never commit)";
const EXCLUDE_END = "# <<< countersign";

const SETTINGS = ".claude/settings.local.json";
const MCP = ".mcp.json";

type Json = Record<string, unknown>;

/** What we added, so that disconnecting removes exactly that and nothing of the person's. */
interface State {
  hookCommand: string;
  /** Files that did not exist before we wrote them. */
  created: string[];
  addedTimeout: boolean;
  addedEnabled: boolean;
  addedDeny: string[];
  confirmBeforeSend?: boolean;
  addedAsk?: string[];
}

function readJson(projectDir: string, rel: string): Json {
  const path = join(projectDir, rel);
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // handled below
  }
  if (!isPlainObject(value)) {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", `${rel} is not valid JSON; fix it first (nothing was changed)`);
  }
  return value;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readState(projectDir: string): State | undefined {
  try {
    return JSON.parse(readFileSync(join(projectDir, CONNECTOR_DIR, "state.json"), "utf8")) as State;
  } catch {
    return undefined;
  }
}

const object = (v: unknown): Json => (isPlainObject(v) ? v : {});
const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Set `key`, or drop it when nothing is left in it. */
function put(target: Json, key: string, value: Json | unknown[]): void {
  if ((Array.isArray(value) ? value : Object.keys(value)).length > 0) target[key] = value;
  else delete target[key];
}

function removeFromSettings(settings: Json, state: State): void {
  const hooks = object(settings["hooks"]);
  for (const event of Object.keys(hooks)) {
    const groups = array(hooks[event]).flatMap((group) => {
      if (!isPlainObject(group) || !Array.isArray(group["hooks"])) return [group];
      const kept = group["hooks"].filter((h) => !(isPlainObject(h) && h["command"] === state.hookCommand));
      if (kept.length === group["hooks"].length) return [group];
      return kept.length > 0 ? [{ ...group, hooks: kept }] : [];
    });
    put(hooks, event, groups);
  }
  put(settings, "hooks", hooks);

  if (state.addedEnabled) {
    put(settings, "enabledMcpjsonServers", array(settings["enabledMcpjsonServers"]).filter((s) => s !== MCP_SERVER_NAME));
  }
  const env = object(settings["env"]);
  if (state.addedTimeout && env["MCP_TOOL_TIMEOUT"] === MCP_TOOL_TIMEOUT_MS) delete env["MCP_TOOL_TIMEOUT"];
  put(settings, "env", env);
  const permissions = object(settings["permissions"]);
  put(permissions, "deny", array(permissions["deny"]).filter((r) => !(isString(r) && state.addedDeny.includes(r))));
  put(permissions, "ask", array(permissions["ask"]).filter((r) => !(isString(r) && state.addedAsk?.includes(r))));
  put(settings, "permissions", permissions);
}

function removeFromMcp(mcp: Json): void {
  const servers = object(mcp["mcpServers"]);
  delete servers[MCP_SERVER_NAME];
  put(mcp, "mcpServers", servers);
}

/** Quote a path for the shell that runs hook commands. */
function quote(path: string): string {
  return process.platform === "win32" ? `"${path}"` : `'${path.replaceAll("'", "'\\''")}'`;
}

/**
 * Connect a project: add our hooks and MCP server to its local Claude config, store the hub
 * URL and token under `.countersign/`, and keep all of it out of git. The person's own
 * settings stay in place and in effect. User-level Claude config is never touched.
 */
export function connect(opts: ConnectOptions): ConnectResult {
  const { projectDir } = opts;
  // Read everything first, so a broken file stops us before anything changes.
  const settings = readJson(projectDir, SETTINGS);
  const mcp = readJson(projectDir, MCP);
  const before = readState(projectDir);
  if (before) {
    removeFromSettings(settings, before);
    removeFromMcp(mcp);
  } else if (MCP_SERVER_NAME in object(mcp["mcpServers"])) {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", `${MCP} already has a server named "${MCP_SERVER_NAME}" that this program did not add; remove it first`);
  }

  const env = object(settings["env"]);
  const permissions = object(settings["permissions"]);
  const enabled = array(settings["enabledMcpjsonServers"]);
  const deny = array(permissions["deny"]);
  const ask = array(permissions["ask"]);
  const confirmBeforeSend = opts.confirmBeforeSend ?? before?.confirmBeforeSend ?? false;
  const state: State = {
    hookCommand: `${quote(opts.nodePath)} ${quote(opts.hookEntry)}`,
    created: [SETTINGS, MCP].filter((f) => before?.created.includes(f) || !existsSync(join(projectDir, f))),
    addedTimeout: env["MCP_TOOL_TIMEOUT"] === undefined,
    addedEnabled: !enabled.includes(MCP_SERVER_NAME),
    addedDeny: DENY_RULES.filter((r) => !deny.includes(r)),
    confirmBeforeSend,
    addedAsk: confirmBeforeSend ? ASK_RULES.filter((r) => !ask.includes(r)) : [],
  };

  // Our state goes first: if anything below fails, `disconnect` can still clean up.
  saveConfig(projectDir, { hubUrl: opts.hubUrl, token: opts.token, cohort: opts.cohort }, opts.tokenStore);
  writeJson(join(projectDir, CONNECTOR_DIR, "state.json"), state);
  updateGitExclude(projectDir);

  const hooks = object(settings["hooks"]);
  for (const event of HOOK_EVENTS) {
    hooks[event] = [...array(hooks[event]), { hooks: [{ type: "command", command: state.hookCommand }] }];
  }
  settings["hooks"] = hooks;
  // Enable only our own project-scope MCP server by name (spike S1): the broad
  // `enableAllProjectMcpServers` does not load it headlessly, and would allow others.
  if (state.addedEnabled) settings["enabledMcpjsonServers"] = [...enabled, MCP_SERVER_NAME];
  // Raise the MCP tool timeout so a blocking cs_ask can wait for a reply (spike S4: the
  // ~60 s default would abort it). cs_ask clamps its wait to end before this.
  if (state.addedTimeout) settings["env"] = { ...env, MCP_TOOL_TIMEOUT: MCP_TOOL_TIMEOUT_MS };
  permissions["deny"] = [...deny, ...state.addedDeny];
  put(permissions, "ask", [...ask, ...(state.addedAsk ?? [])]);
  settings["permissions"] = permissions;
  writeJson(join(projectDir, SETTINGS), settings);

  mcp["mcpServers"] = { ...object(mcp["mcpServers"]), [MCP_SERVER_NAME]: { command: opts.nodePath, args: [opts.mcpEntry] } };
  writeJson(join(projectDir, MCP), mcp);

  return { confirmBeforeSend, trackedFiles: [SETTINGS, MCP].filter((f) => git(projectDir, ["ls-files", "--error-unmatch", "--", f]) !== undefined) };
}

/** Disconnect a project: take out what we added and leave the rest as it is now. */
export function disconnect(projectDir: string, keychain = tokenKeychain(projectDir)): void {
  const state = readState(projectDir);
  if (state) {
    const settings = readJson(projectDir, SETTINGS);
    const mcp = readJson(projectDir, MCP);
    removeFromSettings(settings, state);
    removeFromMcp(mcp);
    for (const [rel, value] of [[SETTINGS, settings], [MCP, mcp]] as const) {
      const path = join(projectDir, rel);
      if (!existsSync(path)) continue;
      if (Object.keys(value).length === 0 && state.created.includes(rel)) rmSync(path);
      else writeJson(path, value);
    }
    try {
      if (state.created.includes(SETTINGS)) rmdirSync(join(projectDir, dirname(SETTINGS))); // only succeeds when empty
    } catch {
      // the person keeps other files there
    }
  }
  keychain?.remove();
  removeGitExclude(projectDir);
  rmSync(join(projectDir, CONNECTOR_DIR), { recursive: true, force: true });
}

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined; // not a git project, or git is missing
  }
}

/** The repository's local exclude file (shared by its worktrees) and this project's place in the repository. */
function excludeFile(projectDir: string): { path: string; begin: string; prefix: string } | undefined {
  const rel = git(projectDir, ["rev-parse", "--git-path", "info/exclude"]);
  const top = git(projectDir, ["rev-parse", "--show-toplevel"]);
  const prefix = top ? relative(realpathSync(top), realpathSync(projectDir)).replaceAll("\\", "/") : "";
  const path = rel ? resolve(projectDir, rel) : join(projectDir, ".git", "info", "exclude");
  if (!rel && !existsSync(path)) return undefined;
  return { path, prefix, begin: prefix ? `${EXCLUDE_BEGIN} in ${prefix}` : EXCLUDE_BEGIN };
}

function updateGitExclude(projectDir: string): void {
  const file = excludeFile(projectDir);
  if (!file) return;
  const current = existsSync(file.path) ? readFileSync(file.path, "utf8") : "";
  if (current.split("\n").includes(file.begin)) return; // already present
  const root = file.prefix ? `/${file.prefix}/` : "/";
  const block = [file.begin, `${root}${SETTINGS}`, `${root}${MCP}`, `${root}${CONNECTOR_DIR}/`, EXCLUDE_END, ""].join("\n");
  mkdirSync(dirname(file.path), { recursive: true });
  writeFileSync(file.path, `${current === "" || current.endsWith("\n") ? current : `${current}\n`}${block}`);
}

function removeGitExclude(projectDir: string): void {
  const file = excludeFile(projectDir);
  if (!file || !existsSync(file.path)) return;
  const lines = readFileSync(file.path, "utf8").split("\n");
  const start = lines.indexOf(file.begin);
  if (start < 0) return;
  const end = lines.indexOf(EXCLUDE_END, start);
  if (end < 0) return; // edited by hand; leave it alone
  lines.splice(start, end - start + 1);
  writeFileSync(file.path, lines.join("\n"));
}
