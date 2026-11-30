import { test } from "node:test";
import assert from "node:assert/strict";
import {
  requireFields,
  oneOf,
  isNonEmptyString,
  isNumber,
} from "../../src/shared/schema.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

test("requireFields passes when all fields are present", () => {
  const o = requireFields({ a: 1, b: 2 }, ["a", "b"]);
  assert.equal(o.a, 1);
});

test("requireFields throws on a missing field or a non-object", () => {
  assert.throws(
    () => requireFields({ a: 1 }, ["a", "b"]),
    (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_SCHEMA",
  );
  assert.throws(() => requireFields(null, ["a"]), (e: unknown) => isCountersignError(e));
});

test("oneOf accepts an allowed value and rejects others", () => {
  assert.equal(oneOf("lead", ["lead", "engineer"] as const), "lead");
  assert.throws(() => oneOf("x", ["lead", "engineer"] as const));
});

test("type guards behave", () => {
  assert.equal(isNonEmptyString("x"), true);
  assert.equal(isNonEmptyString(""), false);
  assert.equal(isNumber(3), true);
  assert.equal(isNumber(Number.NaN), false);
});
