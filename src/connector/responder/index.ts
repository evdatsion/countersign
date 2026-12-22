import { join } from "node:path";
import { HubClient } from "../hubClient.ts";
import { resolveConfig } from "../mcp/index.ts";
import { cohortFor } from "../cohort/client.ts";
import { buildCohortBrief } from "../cohort/brief.ts";
import { CONNECTOR_DIR } from "../config.ts";
import { projectGate } from "../gate/project.ts";
import { proposerFromEnv } from "../lessons/start.ts";
import { Budget, DEFAULT_BUDGET } from "./budget.ts";
import { chooseBackend, loadApiKey, type KeychainBackend } from "../keychain.ts";
import { SdkResponderModel } from "./sdk.ts";
import { CountersignError } from "../../shared/errors.ts";
import { runResponder, type ResponderDeps } from "./runner.ts";

/** How long a question waits for the lead's own session (book section 3.3). */
const DEFAULT_AFTER_MINUTES = 5;

/** The wait in milliseconds; 0 answers at once. */
export function afterMs(value: string | undefined): number {
  const minutes = value?.trim() ? Number(value) : DEFAULT_AFTER_MINUTES;
  if (!(minutes >= 0 && Number.isFinite(minutes))) {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", "COUNTERSIGN_RESPONDER_AFTER_MINUTES: expected a number of minutes");
  }
  return minutes * 60_000;
}

/** Where this project's responder key is kept. */
export function keyBackend(cwd: string): KeychainBackend {
  return chooseBackend(join(cwd, CONNECTOR_DIR, "responder-key"));
}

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
  const cohort = cohortFor(env, cwd);

  const backend = keyBackend(cwd);
  const apiKey = loadApiKey(backend);
  if (!apiKey) {
    throw new Error(
      "no Anthropic API key stored; run `countersign responder set-key` first (stored in the OS keychain, never on the hub)",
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
    gate: projectGate(cwd),
    afterMs: afterMs(env["COUNTERSIGN_RESPONDER_AFTER_MINUTES"]),
    sendLessons: proposerFromEnv(hub, cwd, env),
    log: (message) => process.stderr.write(`${message}\n`),
  };

  await runResponder(deps, { signal });
}
