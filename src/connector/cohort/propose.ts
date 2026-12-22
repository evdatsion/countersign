import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { callTool, type CohortConfig } from "./client.ts";
import { isPlainObject, isString } from "../../shared/schema.ts";

/**
 * The only call that asks Cohort to save something (book sections 0.2.6, 3.5). It runs on
 * the lead's machine, for lessons a person approved, and Cohort's own write gate still
 * decides. It is kept apart from the read-only `CohortClient` so no reading path can reach it.
 */

export type RecordKind = "decision" | "fact";

export type ProposeResult =
  /** Cohort holds the record, saved now or earlier. */
  | { state: "saved"; detail: string }
  /** Cohort answered and saved nothing. */
  | { state: "refused"; detail: string }
  /** No clear answer: the record may or may not have been saved. */
  | { state: "unclear"; detail: string };

/** A write may commit, push and open a pull request, so it gets longer than a read. */
const PROPOSE_TIMEOUT_MS = 120_000;
const MAX_DETAIL = 400;

/**
 * The id Cohort gives a record: a hash of its kind and text. Knowing it beforehand lets us
 * ask Cohort whether an interrupted proposal was saved. If Cohort ever changes the scheme,
 * the lookup finds nothing and the lesson is handed to a person, never proposed again.
 */
export function recordId(kind: RecordKind, text: string): string {
  const hash = createHash("sha256").update(`${kind}\n${text.trim()}`).digest("hex").slice(0, 12);
  return `${kind === "decision" ? "d" : "f"}-${hash}`;
}

/** Cohort's reason, short, on one line and without this machine's folder names: it goes to the hub. */
function tidy(cfg: CohortConfig, reason: unknown): string {
  const text = isString(reason) ? reason : "no reason given";
  return text.replaceAll(cfg.vaultDir, "<vault>").replaceAll(homedir(), "~").replace(/\s+/g, " ").slice(0, MAX_DETAIL);
}

/** Propose one record. `className` is the Cohort policy class; without one Cohort never saves by itself. */
export async function proposeRecord(
  cfg: CohortConfig,
  kind: RecordKind,
  text: string,
  className?: string,
): Promise<ProposeResult> {
  const item = { kind, text, ...(className ? { class: className } : {}) };
  const res = await callTool({ ...cfg, timeoutMs: cfg.timeoutMs ?? PROPOSE_TIMEOUT_MS }, "cohort_propose", { items: [item] });
  if (!res.ok) return { state: "unclear", detail: tidy(cfg, res.text) };

  let first: unknown;
  try {
    const parsed: unknown = JSON.parse(res.text);
    first = Array.isArray(parsed) ? parsed[0] : undefined;
  } catch {
    // handled below
  }
  if (!isPlainObject(first)) return { state: "unclear", detail: "Cohort's answer could not be read" };

  const id = isString(first["id"]) ? first["id"] : recordId(kind, text);
  const reason = tidy(cfg, first["reason"]);
  switch (first["decision"]) {
    case "landed": {
      const pr = isString(first["prUrl"]) && first["prUrl"] ? ` (${tidy(cfg, first["prUrl"])})` : "";
      return { state: "saved", detail: `saved in Cohort as ${id}${pr}; a person still has to verify it there` };
    }
    case "duplicate":
      return { state: "saved", detail: `already in Cohort as ${id}` };
    case "pending":
      // Cohort returns a one-off handle and stores nothing, so no one could verify it later.
      return {
        state: "refused",
        detail: `Cohort wants a person to approve this write and saved nothing: ${reason}. Allow the lesson class in Cohort's policy, or add the lesson in Cohort by hand`,
      };
    case "conflict":
    case "rejected":
      return { state: "refused", detail: `Cohort refused it: ${reason}` };
    default:
      return { state: "unclear", detail: "Cohort gave an answer this version does not know" };
  }
}
