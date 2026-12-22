import { fenceTeamMemory } from "../../shared/fence.ts";
import type { CohortClient } from "./client.ts";

/** Default size cap for the session-start brief (book section 3.3): ~6 KB. */
export const DEFAULT_BRIEF_CAP = 6 * 1024;

export interface BriefOptions {
  /** Maximum characters of Cohort content to inject. */
  cap?: number;
}

/**
 * Build the session-start Cohort brief (book section 3.3): load the project's verified
 * decisions, trim to the size cap keeping Cohort's own ordering (most relevant first),
 * and fence the result as team memory. If Cohort is unavailable the brief is a single
 * line saying so, so the session still starts (graceful degrade, book section 3.5).
 */
export async function buildCohortBrief(cohort: CohortClient, opts: BriefOptions = {}): Promise<string> {
  return (await loadCohortBrief(cohort, opts)).text;
}

/** {@link buildCohortBrief}, also saying whether Cohort could be read. */
export async function loadCohortBrief(
  cohort: CohortClient,
  opts: BriefOptions = {},
): Promise<{ ok: boolean; text: string }> {
  const cap = opts.cap ?? DEFAULT_BRIEF_CAP;
  const loaded = await cohort.load();
  if (!loaded.ok) {
    return { ok: false, text: fenceTeamMemory("cohort", new Date().toISOString(), `(team memory unavailable)`) };
  }
  let body = loaded.text;
  if (body.length > cap) {
    body = `${body.slice(0, cap)}\n(trimmed to the ${String(cap)}-character brief cap)`;
  }
  return { ok: true, text: fenceTeamMemory("cohort", new Date().toISOString(), body) };
}
