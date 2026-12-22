import { fileURLToPath } from "node:url";
import { HubClient } from "../hubClient.ts";
import { cohortFor } from "../cohort/client.ts";
import { isConnected, loadConfig } from "../config.ts";
import { ensureBaseline } from "../donecheck/baseline.ts";
import { Journal } from "../lessons/journal.ts";
import { hasLessonWork } from "../lessons/propose.ts";
import { startProposer } from "../lessons/start.ts";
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

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c: string) => (raw += c));
    process.stdin.on("end", () => resolve(raw));
    process.stdin.on("error", () => resolve(raw));
  });
}

/** Start the lesson proposer in the background when approved lessons are waiting (book section 6.4). */
async function sendLessons(
  hub: HubClient,
  cwd: string,
  env: NodeJS.ProcessEnv,
  start: typeof startProposer,
  sessionStart: boolean,
): Promise<void> {
  if (!cohortFor(env, cwd)) return; // lessons stay queued until this machine has Cohort
  try {
    if (await hasLessonWork(hub, new Journal(cwd), sessionStart)) start(cwd, env);
  } catch {
    // Not the lead, or the hub is unreachable: the next turn tries again.
  }
}

export async function runHook(
  input: HookInput,
  env: NodeJS.ProcessEnv,
  start: typeof startProposer = startProposer,
): Promise<string> {
  const event = input.hook_event_name ?? input.hookEventName ?? "";
  let cwd = input.cwd ?? process.cwd();
  // The session may have moved into a subfolder; Claude Code still names the project's folder.
  const projectDir = env["CLAUDE_PROJECT_DIR"];
  if (!isConnected(cwd) && projectDir) cwd = projectDir;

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
    const out = await handleSessionStart(hub, cohortFor(env, cwd));
    await sendLessons(hub, cwd, env, start, true);
    return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: out.additionalContext } });
  }
  if (event === "UserPromptSubmit") {
    const out = await handleUserPromptSubmit(hub);
    await sendLessons(hub, cwd, env, start, false);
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
