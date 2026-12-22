import { test } from "node:test";
import assert from "node:assert/strict";
import { parseResult } from "../../src/connector/responder/result.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

const isResultError = (e: unknown): boolean => isCountersignError(e) && e.code === "COUNTERSIGN_E_RESULT";

test("parses a valid answer result, bare JSON", () => {
  const r = parseResult(
    JSON.stringify({
      action: "answer",
      answer: "Use the existing retry helper.",
      decision: false,
      refs: [{ path: "src/x.ts", lines: [1, 10], note: "the helper" }],
      cohortRefs: ["C-1"],
      confidence: 0.9,
    }),
  );
  assert.equal(r.action, "answer");
  assert.equal(r.answer, "Use the existing retry helper.");
  assert.equal(r.decision, false);
  assert.equal(r.refs.length, 1);
  assert.deepEqual(r.refs[0]!.lines, [1, 10]);
  assert.deepEqual(r.cohortRefs, ["C-1"]);
  assert.equal(r.confidence, 0.9);
});

test("parses a result wrapped in a ```json fence and prose", () => {
  const text = 'Here is my result:\n```json\n{"action":"escalate","decision":false,"refs":[],"cohortRefs":[],"confidence":0.4,"escalateReason":"product call"}\n```\nThanks.';
  const r = parseResult(text);
  assert.equal(r.action, "escalate");
  assert.equal(r.escalateReason, "product call");
});

test("accepts snake_case cohort_refs and escalate_reason", () => {
  const r = parseResult(
    JSON.stringify({ action: "escalate", decision: false, refs: [], cohort_refs: ["C-2"], confidence: 0.5, escalate_reason: "needs the lead" }),
  );
  assert.deepEqual(r.cohortRefs, ["C-2"]);
  assert.equal(r.escalateReason, "needs the lead");
});

test("rejects an answer with no answer text", () => {
  assert.throws(
    () => parseResult(JSON.stringify({ action: "answer", answer: "  ", decision: false, refs: [], cohortRefs: [], confidence: 0.9 })),
    isResultError,
  );
});

test("rejects an escalate with no reason", () => {
  assert.throws(
    () => parseResult(JSON.stringify({ action: "escalate", decision: false, refs: [], cohortRefs: [], confidence: 0.3 })),
    isResultError,
  );
});

test("rejects an unknown action, a bad confidence, and non-JSON", () => {
  assert.throws(() => parseResult(JSON.stringify({ action: "maybe", decision: false, refs: [], cohortRefs: [], confidence: 0.9 })), isResultError);
  assert.throws(() => parseResult(JSON.stringify({ action: "answer", answer: "x", decision: false, refs: [], cohortRefs: [], confidence: 2 })), isResultError);
  assert.throws(() => parseResult("not json at all"), isResultError);
});

test("drops malformed refs rather than throwing", () => {
  const r = parseResult(
    JSON.stringify({ action: "answer", answer: "ok", decision: true, refs: [{ note: "no path" }, { path: "a.ts" }], cohortRefs: [1, "C-3"], confidence: 0.8 }),
  );
  assert.equal(r.refs.length, 1);
  assert.equal(r.refs[0]!.path, "a.ts");
  assert.deepEqual(r.cohortRefs, ["C-3"]);
  assert.equal(r.decision, true);
});
