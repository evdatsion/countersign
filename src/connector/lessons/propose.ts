import type { HubClient } from "../hubClient.ts";
import type { CohortClient } from "../cohort/client.ts";
import { recordId, type ProposeResult, type RecordKind } from "../cohort/propose.ts";
import { runGate, type GateConfig } from "../gate/gate.ts";
import { CountersignError } from "../../shared/errors.ts";
import { isPlainObject, isString } from "../../shared/schema.ts";
import type { Journal, JournalEntry, Outcome } from "./journal.ts";

/**
 * The lead connector's half of the memory loop (book sections 3.5, 6.4): claim lessons a
 * person approved, propose each to Cohort once, and tell the hub what happened.
 *
 * Nothing is ever proposed again automatically. When the result of a proposal is unknown,
 * Cohort is asked whether it has the record; if that does not settle it, the lesson is
 * marked failed and a person decides.
 */

export interface LessonDeps {
  hub: Pick<HubClient, "listLessons" | "claimLesson" | "lessonOutcome">;
  cohort: Pick<CohortClient, "status" | "why">;
  propose: (kind: RecordKind, text: string) => Promise<ProposeResult>;
  journal: Journal;
  gate?: GateConfig;
  log?: (message: string) => void;
}

export interface LessonSummary {
  proposed: number;
  failed: number;
}

interface ApprovedLesson {
  id: string;
  text: string;
  sourceKind: string;
  threadId: string | null;
  decidedBy: string | null;
  claimToken: string | null;
  claimedAt: string | null;
}

/** A claim this old, with no trace on this machine, belongs to a proposer that is gone. */
const ABANDONED_AFTER_MS = 10 * 60_000;
/** Above the hub's limit on lesson text, so the added source line can't push a full-length lesson over. */
const MAX_RECORD_BYTES = 16 * 1024;

async function lessons(hub: LessonDeps["hub"], status: "approved" | "claimed"): Promise<ApprovedLesson[]> {
  const res = await hub.listLessons(status);
  const list = isPlainObject(res) ? res["lessons"] : undefined;
  if (!Array.isArray(list)) return [];
  const str = (v: unknown): string | null => (isString(v) ? v : null);
  return list.filter(isPlainObject).flatMap((l) =>
    isString(l["id"]) && isString(l["text"]) && isString(l["sourceKind"])
      ? [{
          id: l["id"],
          text: l["text"],
          sourceKind: l["sourceKind"],
          threadId: str(l["threadId"]),
          decidedBy: str(l["decidedBy"]),
          claimToken: str(l["claimToken"]),
          claimedAt: str(l["claimedAt"]),
        }]
      : [],
  );
}

/** Whether the proposer has anything to do. Throws for a token that is not the lead's. */
export async function hasLessonWork(hub: LessonDeps["hub"], journal: Journal, checkClaims: boolean): Promise<boolean> {
  if (journal.open().length > 0) return true;
  if ((await lessons(hub, "approved")).length > 0) return true;
  return checkClaims && (await lessons(hub, "claimed")).some(isAbandoned);
}

function isAbandoned(l: ApprovedLesson): boolean {
  return l.claimedAt !== null && Date.now() - Date.parse(l.claimedAt) > ABANDONED_AFTER_MS;
}

/** A ruling or a decision answer is a decision; the rest are facts. */
function kindOf(l: ApprovedLesson): RecordKind {
  return l.sourceKind === "decision_answer" || l.sourceKind === "escalation_ruling" ? "decision" : "fact";
}

/**
 * The approved text plus where it came from. Cohort has no field for this, so it is part of
 * the text. It must be the same every time for the same approval: Cohort recognizes a repeat by its text.
 */
export function recordText(l: Pick<ApprovedLesson, "id" | "text" | "sourceKind" | "threadId" | "decidedBy">): string {
  const thread = l.threadId ? `, thread ${l.threadId}` : "";
  const source = l.sourceKind.replaceAll("_", " ");
  return `${l.text.trim()}\n\nSource: Countersign lesson ${l.id} (${source})${thread}, approved by ${l.decidedBy ?? "unknown"}.`;
}

/** The first of these records Cohort holds, "none", or "unknown" when Cohort can't say. */
async function findSaved(cohort: LessonDeps["cohort"], ids: readonly string[]): Promise<{ id: string } | "none" | "unknown"> {
  for (const id of ids) {
    const res = await cohort.why(id);
    if (!res.ok) return "unknown";
    let found: unknown;
    try {
      const v: unknown = JSON.parse(res.text);
      found = isPlainObject(v) ? v["found"] : undefined;
    } catch {
      return "unknown";
    }
    if (found === true) return { id };
    if (found !== false) return "unknown";
  }
  return "none";
}

const inCohort = (id: string): Outcome => ({ result: "proposed", detail: `already in Cohort as ${id}` });

/** Tell the hub, then forget the entry, keeping the record ids while a later retry may need them. */
async function report(deps: LessonDeps, entry: JournalEntry, outcome: Outcome, summary: LessonSummary): Promise<void> {
  const { lessonId, claimToken, recordIds } = entry;
  if (claimToken === undefined) return;
  deps.journal.write({ ...entry, outcome });
  let keepIds = outcome.unclear === true;
  try {
    await deps.hub.lessonOutcome(lessonId, claimToken, outcome.result, outcome.detail);
    summary[outcome.result] += 1;
  } catch (err) {
    const settled = err instanceof CountersignError &&
      ["COUNTERSIGN_E_STATE", "COUNTERSIGN_E_CLAIM", "COUNTERSIGN_E_NOTFOUND"].includes(err.code);
    if (!settled) throw err; // the hub is away: the entry stays and is reported next time
    keepIds = true; // someone else closed this claim, and the lesson may come back
  }
  if (keepIds) deps.journal.write({ lessonId, recordIds });
  else deps.journal.remove(lessonId);
}

/** Close a claim whose proposal was interrupted. Leaves it alone while Cohort can't be asked. */
async function recover(deps: LessonDeps, entry: JournalEntry, summary: LessonSummary): Promise<void> {
  if (entry.outcome) return report(deps, entry, entry.outcome, summary);
  const saved = await findSaved(deps.cohort, entry.recordIds);
  if (saved === "unknown") return;
  const outcome: Outcome = saved === "none"
    ? { result: "failed", detail: "sending was interrupted and Cohort has no record of it; check Cohort's open proposals, then try again", unclear: true }
    : inCohort(saved.id);
  await report(deps, entry, outcome, summary);
}

async function sendOne(deps: LessonDeps, l: ApprovedLesson, summary: LessonSummary): Promise<void> {
  const text = recordText(l);
  const kind = kindOf(l);
  const earlier = deps.journal.read(l.id)?.recordIds ?? [];

  // An earlier try may have been saved after all. Ask before claiming, so an unreachable Cohort leaves it queued.
  const saved = await findSaved(deps.cohort, earlier);
  if (saved === "unknown") return;

  let claim: unknown;
  try {
    claim = await deps.hub.claimLesson(l.id);
  } catch (err) {
    if (err instanceof CountersignError && err.code === "COUNTERSIGN_E_STATE") return; // another machine has it
    throw err;
  }
  const claimToken = isPlainObject(claim) ? claim["claimToken"] : undefined;
  if (!isString(claimToken)) throw new CountersignError("COUNTERSIGN_E_HUB", "the hub's claim has no token");

  const entry: JournalEntry = { lessonId: l.id, claimToken, recordIds: [...new Set([...earlier, recordId(kind, text)])] };
  if (saved !== "none") return report(deps, entry, inCohort(saved.id), summary);

  const gated = runGate(text, [], { maxBytes: MAX_RECORD_BYTES, ...deps.gate });
  if (!gated.allowed) {
    const detail = `the privacy gate stopped it: ${gated.reason ?? "blocked"}`;
    return report(deps, entry, { result: "failed", detail, unclear: earlier.length > 0 }, summary);
  }

  deps.journal.write(entry); // from here on, a crash is recoverable
  const res = await deps.propose(kind, text);
  if (res.state === "saved") return report(deps, entry, { result: "proposed", detail: res.detail }, summary);
  if (res.state === "refused") {
    return report(deps, entry, { result: "failed", detail: res.detail, unclear: earlier.length > 0 }, summary);
  }
  deps.log?.(`lessons: no clear answer from Cohort: ${res.detail}`);
  await recover(deps, entry, summary);
}

/** Finish interrupted proposals, then send every approved lesson. Returns undefined when another proposer is running. */
export async function sendApprovedLessons(deps: LessonDeps): Promise<LessonSummary | undefined> {
  const lock = deps.journal.lock();
  if (!lock) return undefined;
  const summary: LessonSummary = { proposed: 0, failed: 0 };
  try {
    // With the lock held, no one else here is mid-proposal: an open entry was interrupted.
    for (const entry of deps.journal.open()) {
      lock.touch();
      await recover(deps, entry, summary);
    }
    for (const l of await lessons(deps.hub, "claimed")) {
      if (l.claimToken === null || !isAbandoned(l) || deps.journal.read(l.id)?.claimToken !== undefined) continue;
      const recordIds = [...new Set([...(deps.journal.read(l.id)?.recordIds ?? []), recordId(kindOf(l), recordText(l))])];
      await recover(deps, { lessonId: l.id, claimToken: l.claimToken, recordIds }, summary);
    }

    const approved = await lessons(deps.hub, "approved");
    if (approved.length === 0) return summary;
    if (!(await deps.cohort.status()).ok) return summary; // lessons stay queued
    for (const l of approved) {
      lock.touch();
      await sendOne(deps, l, summary);
    }
    return summary;
  } finally {
    lock.release();
  }
}
