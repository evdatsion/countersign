import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { HubClient, type HubClientConfig } from "../hubClient.ts";
import { buildTools } from "../tools.ts";
import { loadConfig } from "../config.ts";
import { cohortFor } from "../cohort/client.ts";
import { projectGate } from "../gate/project.ts";
import { ensureBaseline } from "../donecheck/baseline.ts";
import { runMcpServer } from "./server.ts";

/**
 * Resolve the connector's hub URL and token. Environment variables win (handy
 * for tests and ad-hoc runs); otherwise the project-local `.countersign` config
 * written by `connect` is used.
 */
export function resolveConfig(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): HubClientConfig {
  const baseUrl = env["COUNTERSIGN_HUB_URL"];
  const token = env["COUNTERSIGN_TOKEN"];
  if (baseUrl && token) return { baseUrl, token };
  const cfg = loadConfig(cwd);
  return { baseUrl: cfg.hubUrl, token: cfg.token };
}

/** Start the connector's MCP server over the given streams (defaults to stdio). */
export function startFromEnv(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): void {
  const toolTimeoutMs = Number(env["MCP_TOOL_TIMEOUT"]) || undefined;
  try {
    ensureBaseline(cwd); // in case the SessionStart hook did not run
  } catch {
    // Without a baseline the done-check says so; messaging still works.
  }
  runMcpServer(
    buildTools(new HubClient(resolveConfig(cwd, env)), cohortFor(env, cwd), { toolTimeoutMs, projectDir: cwd, gate: projectGate(cwd) }),
    input,
    output,
  );
}

// Run only when executed directly, not when imported by tests.
const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  startFromEnv();
}
