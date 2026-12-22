import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { HubClient } from "../hubClient.ts";
import { resolveConfig } from "../mcp/index.ts";
import { cohortFromEnv } from "../cohort/client.ts";
import { buildCohortBrief } from "../cohort/brief.ts";
import { CONNECTOR_DIR } from "../config.ts";
import { proposerFromEnv } from "../lessons/start.ts";
import { Budget, DEFAULT_BUDGET } from "./budget.ts";
import { chooseBackend, loadApiKey } from "./keychain.ts";
import { SdkResponderModel } from "./sdk.ts";
import { runResponder, type ResponderDeps } from "./runner.ts";

/**
 * Assemble and start the head responder on the lead's machine (book section 3.4). Config and
 * the hub token come from the project-local `.countersign` (or the environment); the API key
 * comes from the OS keychain; Cohort, when present, grounds and briefs the answers. Nothing
 * here prints the token or the key.
 */
export async function startResponder(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<void> {
  const hub = new HubClient(resolveConfig(cwd, env));
  const cohort = cohortFromEnv(env);

  const backend = chooseBackend(join(cwd, CONNECTOR_DIR, "responder-key"));
  const apiKey = loadApiKey(backend);
  if (!apiKey) {
    throw new Error(
      "no Anthropic API key stored; run the responder's set-key step first (stored in the OS keychain, never on the hub)",
    );
  }

  const budget = new Budget(join(cwd, CONNECTOR_DIR, "responder-spend.json"), {
    perRunUsd: Number(env["COUNTERSIGN_RESPONDER_PER_RUN_USD"]) || DEFAULT_BUDGET.perRunUsd,
    dailyUsd: Number(env["COUNTERSIGN_RESPONDER_DAILY_USD"]) || DEFAULT_BUDGET.dailyUsd,
  });

  const model = new SdkResponderModel({ apiKey, model: env["COUNTERSIGN_RESPONDER_MODEL"] });
  const brief = cohort ? await buildCohortBrief(cohort) : undefined;

  const deps: ResponderDeps = {
    hub,
    model,
    budget,
    cwd,
    cohort,
    brief,
    sendLessons: proposerFromEnv(hub, cwd, env),
    log: (message) => process.stderr.write(`${message}\n`),
  };

  await runResponder(deps, { signal });
}

// Run only when executed directly, not when imported by tests.
const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  process.on("SIGTERM", () => ac.abort());
  void startResponder(process.cwd(), process.env, ac.signal).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : "responder failed"}\n`);
    process.exit(1);
  });
}
