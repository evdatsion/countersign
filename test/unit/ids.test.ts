import { test } from "node:test";
import assert from "node:assert/strict";
import { newId, newUuid } from "../../src/shared/ids.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

test("newId uses the prefix and stays unique", () => {
  assert.match(newId("msg"), /^msg-[0-9a-f]{18}$/);
  const many = new Set(Array.from({ length: 1000 }, () => newId("t")));
  assert.equal(many.size, 1000);
});

test("newId rejects bad prefixes", () => {
  for (const bad of ["", "Msg", "with-dash", "toolongprefix", "a1"]) {
    assert.throws(
      () => newId(bad),
      (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_ID_PREFIX",
    );
  }
});

test("newUuid is a v4 uuid", () => {
  assert.match(
    newUuid(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});
