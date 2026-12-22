import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, touchesSensitiveTopic } from "../../src/connector/responder/policy.ts";
import type { ResponderResult } from "../../src/connector/responder/result.ts";

function answer(over: Partial<ResponderResult> = {}): ResponderResult {
  return {
    action: "answer",
    answer: "do it this way",
    decision: false,
    refs: [{ path: "src/x.ts" }],
    cohortRefs: [],
    confidence: 0.9,
    ...over,
  };
}

test("a supported, confident, non-decision answer to a plain question is sent", () => {
  assert.deepEqual(decide(answer(), "how do I format a date?"), { decision: "send" });
});

test("a decision answer is held for approval", () => {
  const d = decide(answer({ decision: true }), "which date library should we use going forward?");
  assert.equal(d.decision, "hold");
});

test("an escalate result escalates with its reason", () => {
  const d = decide(answer({ action: "escalate", answer: undefined, escalateReason: "scope change" }), "should we add billing?");
  assert.equal(d.decision, "escalate");
  assert.equal(d.reason, "scope change");
});

test("low confidence escalates even with support", () => {
  assert.equal(decide(answer({ confidence: 0.6 }), "how do I do X?").decision, "escalate");
});

test("no supporting reference escalates", () => {
  assert.equal(decide(answer({ refs: [], cohortRefs: [] }), "how do I do X?").decision, "escalate");
});

test("a Cohort id alone counts as support", () => {
  assert.equal(decide(answer({ refs: [], cohortRefs: ["C-7"] }), "how do I do X?").decision, "send");
});

test("a sensitive topic escalates even a confident, supported answer", () => {
  assert.equal(decide(answer(), "where do we store the API key?").decision, "escalate");
  assert.equal(decide(answer({ decision: true }), "should we drop the old users table?").decision, "escalate");
});

test("touchesSensitiveTopic flags the must-escalate categories", () => {
  assert.equal(touchesSensitiveTopic("rotate the auth token"), true);
  assert.equal(touchesSensitiveTopic("update the billing plan"), true);
  assert.equal(touchesSensitiveTopic("run the migration"), true);
  assert.equal(touchesSensitiveTopic("rename a local variable"), false);
});

test("the confidence threshold is configurable", () => {
  assert.equal(decide(answer({ confidence: 0.65 }), "how?", { minConfidence: 0.6 }).decision, "send");
});
