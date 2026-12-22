import type { Ref } from "../gate/gate.ts";
import { CountersignError } from "../../shared/errors.ts";
import { isPlainObject, isNumber } from "../../shared/schema.ts";

/**
 * The head responder's structured result (book section 6.3). The model is asked to
 * emit exactly this shape as JSON; {@link parseResult} reads it back and validates it.
 * Anything that does not validate is rejected so the caller can retry once and then
 * escalate — a malformed answer never reaches a teammate.
 */
export interface ResponderResult {
  action: "answer" | "escalate";
  /** The answer text, required when `action` is "answer". */
  answer?: string;
  /** True when the answer records a decision; such answers are held for lead approval. */
  decision: boolean;
  /** Code references the answer relies on (repo-relative). */
  refs: Ref[];
  /** Cohort decision ids the answer relies on. */
  cohortRefs: string[];
  /** The model's confidence, 0..1. */
  confidence: number;
  /** Why the responder escalated, required when `action` is "escalate". */
  escalateReason?: string;
}

function toRefs(v: unknown): Ref[] {
  if (!Array.isArray(v)) return [];
  const out: Ref[] = [];
  for (const r of v) {
    if (!isPlainObject(r) || typeof r["path"] !== "string" || r["path"].length === 0) continue;
    const lines =
      Array.isArray(r["lines"]) && r["lines"].length === 2 && r["lines"].every(isNumber)
        ? ([Number(r["lines"][0]), Number(r["lines"][1])] as [number, number])
        : undefined;
    out.push({
      path: r["path"],
      commit: typeof r["commit"] === "string" ? r["commit"] : undefined,
      note: typeof r["note"] === "string" ? r["note"] : undefined,
      excerpt: typeof r["excerpt"] === "string" ? r["excerpt"] : undefined,
      lines,
    });
  }
  return out;
}

function toStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.length > 0);
}

/** Pull the result object out of the model's text: a fenced JSON block, or the whole text. */
function extractJson(text: string): unknown {
  const trimmed = text.trim();
  // Prefer a ```json fenced block if present; fall back to the last {...} span.
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidates: string[] = [];
  if (fence?.[1]) candidates.push(fence[1].trim());
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  candidates.push(trimmed);
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      /* try the next candidate */
    }
  }
  throw new CountersignError("COUNTERSIGN_E_RESULT", "the responder returned no JSON object");
}

/**
 * Parse and validate the model's text into a {@link ResponderResult}. Throws
 * `COUNTERSIGN_E_RESULT` on any shape problem: a missing/blank answer on an "answer",
 * a confidence outside 0..1, an unknown action, or no escalate reason on an "escalate".
 */
export function parseResult(text: string): ResponderResult {
  const raw = extractJson(text);
  if (!isPlainObject(raw)) {
    throw new CountersignError("COUNTERSIGN_E_RESULT", "the result must be a JSON object");
  }
  const action = raw["action"];
  if (action !== "answer" && action !== "escalate") {
    throw new CountersignError("COUNTERSIGN_E_RESULT", "action must be 'answer' or 'escalate'");
  }
  const confidence = raw["confidence"];
  if (!isNumber(confidence) || confidence < 0 || confidence > 1) {
    throw new CountersignError("COUNTERSIGN_E_RESULT", "confidence must be a number in 0..1");
  }
  const decision = raw["decision"] === true;
  const refs = toRefs(raw["refs"]);
  const cohortRefs = toStringArray(raw["cohortRefs"] ?? raw["cohort_refs"]);

  if (action === "answer") {
    const answer = raw["answer"];
    if (typeof answer !== "string" || answer.trim().length === 0) {
      throw new CountersignError("COUNTERSIGN_E_RESULT", "an 'answer' result needs non-empty answer text");
    }
    return { action, answer, decision, refs, cohortRefs, confidence };
  }

  const reason = raw["escalateReason"] ?? raw["escalate_reason"];
  if (typeof reason !== "string" || reason.trim().length === 0) {
    throw new CountersignError("COUNTERSIGN_E_RESULT", "an 'escalate' result needs an escalateReason");
  }
  return { action, decision, refs, cohortRefs, confidence, escalateReason: reason };
}
