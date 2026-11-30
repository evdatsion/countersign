import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";
import { HubClient, type HubClientConfig } from "../hubClient.ts";
import { buildTools } from "../tools.ts";
import { runMcpServer } from "./server.ts";
import { CountersignError } from "../../shared/errors.ts";

/** Read the connector's hub URL and token from the environment. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): HubClientConfig {
  const baseUrl = env["COUNTERSIGN_HUB_URL"];
  const token = env["COUNTERSIGN_TOKEN"];
  if (!baseUrl || !token) {
    throw new CountersignError(
      "COUNTERSIGN_E_CONFIG",
      "COUNTERSIGN_HUB_URL and COUNTERSIGN_TOKEN must be set",
    );
  }
  return { baseUrl, token };
}

/** Start the connector's MCP server over the given streams (defaults to stdio). */
export function startFromEnv(
  input: Readable = process.stdin,
  output: Writable = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): void {
  runMcpServer(buildTools(new HubClient(configFromEnv(env))), input, output);
}

// Run only when executed directly, not when imported by tests.
const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  startFromEnv();
}
