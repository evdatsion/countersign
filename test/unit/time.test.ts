import { test } from "node:test";
import assert from "node:assert/strict";
import { nowIso, nowMs, monotonicMs } from "../../src/shared/time.ts";

test("nowIso is an ISO 8601 UTC string", () => {
  assert.match(nowIso(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test("nowMs is a positive number", () => {
  assert.ok(nowMs() > 0);
});

test("monotonicMs does not go backwards", () => {
  const a = monotonicMs();
  const b = monotonicMs();
  assert.ok(b >= a);
});
