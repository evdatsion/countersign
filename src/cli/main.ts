import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CohortClient } from "../connector/cohort/client.ts";
import { CONNECTOR_DIR, checkHubUrl, isConnected, loadConfig, tokenKeychain, type CohortSettings } from "../connector/config.ts";
import { connect, disconnect } from "../connector/connect.ts";
import { HubClient } from "../connector/hubClient.ts";
import { CountersignError, isCountersignError } from "../shared/errors.ts";
import { siblingFile } from "../shared/paths.ts";
import { isPlainObject, isString } from "../shared/schema.ts";
import { readSecret } from "./secret.ts";

const USAGE = `countersign <command>

On the machine that runs the hub:
  hub --db <file> [--host 127.0.0.1] [--port 8787] [--tls-cert <file> --tls-key <file>] [--behind-proxy]
      Start the hub and its dashboard. Other machines need HTTPS: give a certificate, or use
      --behind-proxy when your own HTTPS proxy is in front.
  admin <db-file> <action> ...
      Create projects and invites, and manage lessons. Run it without an action for the list.

In your project folder:
  connect <hub-url> [--cohort-vault <folder>] [--cohort-command <program>] [--lesson-class <name>] [--token-file]
          [--confirm-before-send]
      Connect this project to a hub. Asks for the agent token, or reads it from a pipe. The token
      is kept in this machine's keychain, or with --token-file in a file only you can read.
      With --confirm-before-send Claude Code shows you each message and asks before it is sent;
      --no-confirm-before-send turns that off again.
  disconnect
      Take everything out again.

On the lead's machine, in the project folder:
  responder set-key
      Store the Anthropic API key for the head responder. Asks for it, or reads it from a pipe.
  responder
      Answer routine questions in the background until stopped. A question first waits 5 minutes
      for your own session; COUNTERSIGN_RESPONDER_AFTER_MINUTES changes that.
  notify
      Show a desktop notification when a thread needs a person.
`;

const print = (text: string): void => void process.stdout.write(`${text}\n`);

function usageError(message: string): CountersignError {
  return new CountersignError("COUNTERSIGN_E_USAGE", message);
}

/** Aborts on Ctrl+C or a stop request, so loops end cleanly. */
function untilStopped(): AbortSignal {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.once("SIGTERM", () => controller.abort());
  return controller.signal;
}

/** Commands other than `connect` work in the folder that was connected. */
function connectedProject(): string {
  const dir = process.cwd();
  loadConfig(dir); // says so when this folder is not connected
  return dir;
}

/** The Cohort server in the project's own `.mcp.json`, if it names a vault. */
function cohortInProject(projectDir: string): Pick<CohortSettings, "command" | "args" | "vaultDir"> | undefined {
  let config: unknown;
  try {
    config = JSON.parse(readFileSync(join(projectDir, ".mcp.json"), "utf8"));
  } catch {
    return undefined;
  }
  const servers = isPlainObject(config) && isPlainObject(config["mcpServers"]) ? Object.values(config["mcpServers"]) : [];
  for (const s of servers) {
    if (!isPlainObject(s) || !isString(s["command"]) || !isPlainObject(s["env"])) continue;
    const vault = s["env"]["COHORT_VAULT_DIR"];
    if (!isString(vault) || vault.includes("${")) continue;
    const args = Array.isArray(s["args"]) ? s["args"].filter(isString) : [];
    return { command: s["command"], args, vaultDir: resolve(projectDir, vault) };
  }
  return undefined;
}

async function runConnect(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      token: { type: "string" },
      "cohort-vault": { type: "string" },
      "cohort-command": { type: "string" },
      "lesson-class": { type: "string" },
      "token-file": { type: "boolean", default: false },
      "confirm-before-send": { type: "boolean" },
    },
  });
  if (positionals.length !== 1) throw usageError("usage: countersign connect <hub-url>");
  const projectDir = process.cwd();
  const hubUrl = checkHubUrl(positionals[0]!);
  const token = values.token ?? process.env["COUNTERSIGN_TOKEN"] ?? (await readSecret("Agent token (from the dashboard, not shown): "));
  if (!token) throw usageError("no agent token given");

  // Nothing is written until the hub has accepted the token.
  let me: { agentId: string; role: string; projectName: string; cohortRequired: boolean };
  try {
    me = (await new HubClient({ baseUrl: hubUrl, token }).me()) as typeof me;
  } catch (err) {
    if (isCountersignError(err)) throw err;
    throw new CountersignError("COUNTERSIGN_E_HUB", `could not reach the hub at ${hubUrl}`);
  }

  const vault = values["cohort-vault"];
  const saved = isConnected(projectDir) ? loadConfig(projectDir).cohort : undefined; // connecting again keeps it
  const found = vault === undefined ? (cohortInProject(projectDir) ?? saved) : { command: "cohort-mcp", args: [], vaultDir: resolve(vault) };
  if (vault !== undefined && !existsSync(resolve(vault))) throw usageError(`no such folder: ${vault}`);
  const cohort: CohortSettings | undefined = found && {
    ...found,
    ...(values["cohort-command"] ? commandOf(values["cohort-command"]) : {}),
    agentId: me.agentId,
    lessonClass: values["lesson-class"] ?? saved?.lessonClass,
  };

  const { trackedFiles, confirmBeforeSend } = connect({
    projectDir,
    hubUrl,
    token,
    nodePath: process.execPath,
    mcpEntry: siblingFile(import.meta.url, "../connector/mcp/index"),
    hookEntry: siblingFile(import.meta.url, "../connector/hooks/run"),
    cohort,
    confirmBeforeSend: values["confirm-before-send"],
    tokenStore: values["token-file"] ? undefined : tokenKeychain(projectDir),
  });

  print(`Connected to "${me.projectName}" as ${me.role}.`);
  if (!cohort) {
    print("Team memory is off: no Cohort was found. Add --cohort-vault <folder> to turn it on.");
  } else if ((await new CohortClient(cohort).status()).ok) {
    print(`Team memory is on (${cohort.vaultDir}).`);
  } else {
    print(`Team memory is set up but Cohort did not answer. Check that "${cohort.command}" runs and that ${cohort.vaultDir} is a Cohort vault.`);
  }
  if (confirmBeforeSend) print("Claude Code will ask you before each message is sent.");
  if (!cohort && me.cohortRequired) print("This project's lead requires team memory, so sessions will ask you to set it up.");
  if (cohort && me.role === "lead" && !cohort.lessonClass) {
    print("Approved lessons can't be saved yet: add --lesson-class <name>, a class your Cohort policy lets agents propose automatically.");
  }
  for (const f of trackedFiles) print(`Note: ${f} is committed in this project. Leave the countersign entry out of your commits.`);
  if (import.meta.url.includes("/_npx/")) {
    print("Note: this ran from npx's temporary folder, which npm may clear. Install countersign globally and connect again.");
  }
  print("Start a new Claude Code session in this folder to use it.");
  return 0;
}

/** A program name or path; a script path is run with this Node. */
function commandOf(value: string): Pick<CohortSettings, "command" | "args"> {
  if (!/\.[cm]?js$/.test(value)) return { command: value, args: [] };
  return { command: process.execPath, args: [isAbsolute(value) ? value : resolve(value)] };
}

async function runResponder(argv: string[]): Promise<number> {
  const { startResponder, keyBackend } = await import("../connector/responder/index.ts");
  const dir = connectedProject();
  if (argv[0] === "set-key" && argv.length === 1) {
    const { storeApiKey } = await import("../connector/keychain.ts");
    const backend = keyBackend(dir);
    storeApiKey(backend, await readSecret("Anthropic API key (not shown): "));
    print(backend.name === "file" ? `Stored in ${CONNECTOR_DIR}/, readable only by you.` : "Stored in this machine's keychain.");
    return 0;
  }
  if (argv.length > 0) throw usageError("usage: countersign responder [set-key]");
  await startResponder(dir, process.env, untilStopped());
  return 0;
}

async function run(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "hub": {
      const { parseServeArgs, serve } = await import("../hub/main.ts");
      const options = parseServeArgs(rest);
      const signal = untilStopped();
      const server = serve(options);
      await new Promise<void>((done, fail) => {
        server.once("error", fail);
        signal.addEventListener("abort", () => {
          server.close(() => done());
          server.closeAllConnections(); // event streams never end by themselves
        });
      });
      return 0;
    }
    case "admin": {
      const { runAdminCli } = await import("../hub/admin/cli.ts");
      const result = runAdminCli(rest);
      print(result.output);
      return result.code;
    }
    case "connect":
      return runConnect(rest);
    case "disconnect":
      if (!isConnected(process.cwd())) throw usageError("this folder is not connected");
      disconnect(process.cwd());
      print("Disconnected. Your lead can revoke this agent's token in the dashboard.");
      return 0;
    case "responder":
      return runResponder(rest);
    case "notify": {
      const { watch } = await import("../connector/notify.ts");
      const { hubUrl, token } = loadConfig(connectedProject());
      await watch(new HubClient({ baseUrl: hubUrl, token }), untilStopped());
      return 0;
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      print(USAGE.trimEnd());
      return 0;
    default:
      throw usageError(`unknown command: ${command}\n\n${USAGE.trimEnd()}`);
  }
}

/** Run one command. Returns the exit code; expected problems are printed without a stack trace. */
export async function main(argv: readonly string[]): Promise<number> {
  try {
    return await run(argv);
  } catch (err) {
    process.stderr.write(`countersign: ${err instanceof Error ? err.message : String(err)}\n`);
    return isCountersignError(err) && err.code === "COUNTERSIGN_E_USAGE" ? 2 : 1;
  }
}
