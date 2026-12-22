import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { HubClient } from "../hubClient.ts";
import { CohortClient, cohortConfigFromEnv } from "../cohort/client.ts";
import { proposeRecord } from "../cohort/propose.ts";
import { Journal } from "./journal.ts";
import { sendApprovedLessons, type LessonSummary } from "./propose.ts";

const RUN = fileURLToPath(new URL("./run.ts", import.meta.url));

/**
 * Start the proposer in the background. A proposal can commit, push and open a pull request,
 * which must neither hold up the person's prompt nor be cut off by the hook's time limit.
 */
export function startProposer(cwd: string, env: NodeJS.ProcessEnv): void {
  const child = spawn(process.execPath, [RUN], { cwd, env, detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {
    /* the lessons stay queued; the next turn tries again */
  });
  child.unref();
}

/** The proposer for this machine's Cohort, or undefined when Cohort is not configured. */
export function proposerFromEnv(
  hub: HubClient,
  cwd: string,
  env: NodeJS.ProcessEnv,
  log?: (message: string) => void,
): (() => Promise<LessonSummary | undefined>) | undefined {
  const cfg = cohortConfigFromEnv(env);
  if (!cfg) return undefined;
  const className = env["COUNTERSIGN_COHORT_LESSON_CLASS"] || undefined;
  return () =>
    sendApprovedLessons({
      hub,
      cohort: new CohortClient(cfg),
      propose: (kind, text) => proposeRecord(cfg, kind, text, className),
      journal: new Journal(cwd),
      log,
    });
}
