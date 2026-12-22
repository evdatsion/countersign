import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_FINDINGS, parseDoneCheck, statusOf, type DoneCheck } from "../../src/shared/donecheck.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

const passing = { command: "npm test", total: 3, skipped: 1, failed: 0, failedNames: [] };
const clean: DoneCheck = { filesChecked: 1, findings: [], omitted: 0, testRun: passing, problems: [] };
const finding = { ruleId: "POD001", severity: "block" as const, file: "a.test.ts", message: "removed test" };

test("verified needs a passing re-run and nothing left to question", () => {
  assert.equal(statusOf(clean), "verified");
  assert.equal(statusOf({ ...clean, testRun: undefined }), "unverifiable");
  assert.equal(statusOf({ ...clean, testRun: { ...passing, failed: 1 } }), "unverifiable");
  assert.equal(statusOf({ ...clean, testRun: { ...passing, skipped: 3 } }), "unverifiable", "all tests skipped");
  assert.equal(statusOf({ ...clean, problems: ["no baseline"] }), "unverifiable");
  assert.equal(statusOf({ ...clean, omitted: 1 }), "unverifiable");
  assert.equal(statusOf({ ...clean, findings: [{ ...finding, severity: "warn" }] }), "unverifiable");
});

test("any blocking finding contradicts the report, even when the tests pass", () => {
  assert.equal(statusOf({ ...clean, findings: [finding] }), "contradicted");
});

test("parseDoneCheck keeps valid evidence and drops unknown fields", () => {
  const full = { ...clean, base: "abc", findings: [{ ...finding, line: 4 }] };
  assert.deepEqual(parseDoneCheck({ ...full, status: "verified", extra: 1 }), full);
});

test("parseDoneCheck rejects malformed evidence", () => {
  const bad: unknown[] = [
    null,
    {},
    { ...clean, findings: Array.from({ length: MAX_FINDINGS + 1 }, () => finding) },
    { ...clean, findings: [{ ...finding, severity: "fine" }] },
    { ...clean, findings: [{ ...finding, message: "x".repeat(5000) }] },
    { ...clean, filesChecked: -1 },
    { ...clean, omitted: 0.5 },
    { ...clean, testRun: { ...passing, failed: 9 } },
    { ...clean, problems: "none" },
  ];
  for (const value of bad) {
    assert.throws(() => parseDoneCheck(value), (e) => isCountersignError(e) && e.code === "COUNTERSIGN_E_SCHEMA");
  }
});
