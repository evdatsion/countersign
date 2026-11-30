import { test } from "node:test";
import assert from "node:assert/strict";
import { CountersignError, isCountersignError } from "../../src/shared/errors.ts";

test("CountersignError carries a code and message", () => {
  const e = new CountersignError("COUNTERSIGN_E_X", "boom");
  assert.equal(e.code, "COUNTERSIGN_E_X");
  assert.equal(e.message, "boom");
  assert.equal(e.name, "CountersignError");
  assert.ok(e instanceof Error);
});

test("isCountersignError narrows correctly", () => {
  assert.equal(isCountersignError(new CountersignError("C", "m")), true);
  assert.equal(isCountersignError(new Error("x")), false);
  assert.equal(isCountersignError(null), false);
});
