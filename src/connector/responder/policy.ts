import type { ResponderResult } from "./result.ts";

/**
 * The head responder's autonomy policy (book section 5.2). Given a validated result and
 * the question it answers, decide what happens to it. The model is also prompted to
 * escalate the sensitive categories itself; this layer is the deterministic backstop the
 * hub-side policy cannot see, and it errs toward escalation.
 *
 *  - `escalate` — hand the thread to the human lead.
 *  - `hold`     — a decision answer: store it as a draft for the lead's one-click approval.
 *  - `send`     — send the answer to the thread directly.
 */
export type Decision = "send" | "hold" | "escalate";

export interface PolicyConfig {
  /** Answers below this confidence are escalated (book section 5.2). */
  minConfidence?: number;
}

export const DEFAULT_MIN_CONFIDENCE = 0.7;

/**
 * Topics that must always reach a human (book section 5.2). Matched conservatively against
 * the question text as whole words; a false escalation is the safe failure here.
 */
const SENSITIVE = [
  /\bsecret\b/i,
  /\bsecrets\b/i,
  /\bpassword\b/i,
  /\bcredential(s)?\b/i,
  /\bauth(entication|orization)?\b/i,
  /\btoken\b/i,
  /\bapi key\b/i,
  /\bbilling\b/i,
  /\binvoice\b/i,
  /\bpayment\b/i,
  /\bpricing\b/i,
  /\brefund\b/i,
  /\bmigration\b/i,
  /\bmigrate\b/i,
  /\bdrop\b[\s\S]*\btable\b/i,
  /\btruncate\b/i,
  /\bdelete\s+(the\s+)?(data|database|records?|rows?|table)\b/i,
  /\bpurge\b/i,
  /\bscope\b/i,
  /\bpermission(s)?\b/i,
  /\brole policy\b/i,
];

/** Whether the question touches a must-escalate topic (book section 5.2). */
export function touchesSensitiveTopic(question: string): boolean {
  return SENSITIVE.some((re) => re.test(question));
}

/** Whether the result cites any supporting reference — a code ref or a Cohort id. */
function hasSupport(result: ResponderResult): boolean {
  return result.refs.length > 0 || result.cohortRefs.length > 0;
}

/**
 * Decide what to do with a responder result for a given question. Reasons to escalate are
 * checked first so that nothing sensitive, unsupported or low-confidence is ever sent or
 * merely held.
 */
export function decide(
  result: ResponderResult,
  question: string,
  config: PolicyConfig = {},
): { decision: Decision; reason?: string } {
  const minConfidence = config.minConfidence ?? DEFAULT_MIN_CONFIDENCE;

  if (result.action === "escalate") {
    return { decision: "escalate", reason: result.escalateReason ?? "the responder escalated" };
  }
  if (result.confidence < minConfidence) {
    return {
      decision: "escalate",
      reason: `confidence ${result.confidence.toFixed(2)} is below ${minConfidence.toFixed(2)}`,
    };
  }
  if (!hasSupport(result)) {
    return { decision: "escalate", reason: "the answer cites no code or Cohort reference" };
  }
  if (touchesSensitiveTopic(question)) {
    return { decision: "escalate", reason: "the question touches a topic a human must decide" };
  }
  if (result.decision) {
    return { decision: "hold", reason: "a decision answer waits for the lead's approval" };
  }
  return { decision: "send" };
}
