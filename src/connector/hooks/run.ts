import { fileURLToPath } from "node:url";
import { HubClient } from "../hubClient.ts";
import { CohortClient } from "../cohort/client.ts";
import { loadConfig } from "../config.ts";
import { ensureBaseline } from "../donecheck/baseline.ts";
import { handleSessionStart, handleUserPromptSubmit, handleStop } from "./handlers.ts";

/**
 * The connector's delivery hook, invoked by Claude Code for SessionStart,
 * UserPromptSubmit and Stop (book sections 3.3, 6.2). It is cwd-guarded: unless the
 * session's cwd is a connected project, it exits silently and does nothing. It never
 * touches user-level config and never reads the Cohort vault directly.
 */

interface HookInput {
  hook_event_name?: string;
  hookEventName?: string;
  cwd?: string;
  session_id?: string;
  stop_hook_active?: boolean;
}

/** Build a Cohort reader from the environment, or undefined if Cohort is not configured. */
export function cohortFromEnv(env: NodeJS.ProcessEnv): CohortClient | undefined {
  const command = env["COUNTERSIGN_COHORT_CMD"];
  const vaultDir = env["COHORT_VAULT_DIR"];
  if (!command || !vaultDir) return undefined;
  const args = (env["COUNTERSIGN_COHORT_ARGS"] ?? "").split(" ").filter((s) => s.length > 0);
  return new CohortClient({
    command,
    args,
    vaultDir,
    agentId: env["COHORT_AGENT_ID"] ?? "countersign",
    agentModel: env["COHORT_AGENT_MODEL"],
  });
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c: string) => (raw += c));
    process.stdin.on("end", () => resolve(raw));
    process.stdin.on("error", () => resolve(raw));
  });
}

export async function runHook(input: HookInput, env: NodeJS.ProcessEnv): Promise<string> {
  const event = input.hook_event_name ?? input.hookEventName ?? "";
  const cwd = input.cwd ?? process.cwd();

  // cwd guard: do nothing unless this is a connected project.
  let config;
  try {
    config = loadConfig(cwd);
  } catch {
    return "";
  }

  const hub = new HubClient({ baseUrl: config.hubUrl, token: config.token });

  if (event === "SessionStart") {
    try {
      ensureBaseline(cwd); // where this work began, for the done-check
    } catch {
      // Delivery matters more than the baseline.
    }
    const out = await handleSessionStart(hub, cohortFromEnv(env));
    return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: out.additionalContext } });
  }
  if (event === "UserPromptSubmit") {
    const out = await handleUserPromptSubmit(hub);
    return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: out.additionalContext } });
  }
  if (event === "Stop") {
    const decision = await handleStop(hub, input.stop_hook_active ?? false);
    if (decision.block) return JSON.stringify({ decision: "block", reason: decision.reason });
    return "";
  }
  return "";
}

// Run only when executed directly, not when imported by tests.
const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  void (async () => {
    const raw = await readStdin();
    let input: HookInput = {};
    try {
      input = JSON.parse(raw || "{}") as HookInput;
    } catch {
      process.exit(0);
    }
    try {
      const output = await runHook(input, process.env);
      if (output) process.stdout.write(output);
    } catch {
      // Delivery must never break the session: fail open with no injection.
    }
    process.exit(0);
  })();
}
