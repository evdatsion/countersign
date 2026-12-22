import { test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, verifyPassword, requirePasswordRules, PASSWORD_MIN_LENGTH } from "../../src/hub/passwords.ts";

test("a password hash verifies only the same password", () => {
  const stored = hashPassword("correct horse battery");
  assert.match(stored, /^scrypt\$16384\$8\$1\$[\w-]+\$[\w-]+$/);
  assert.equal(verifyPassword("correct horse battery", stored), true);
  assert.equal(verifyPassword("correct horse batterY", stored), false);
});

test("the same password hashes differently each time (salted)", () => {
  assert.notEqual(hashPassword("same password here"), hashPassword("same password here"));
});

test("malformed stored hashes never verify", () => {
  for (const bad of ["", "plain", "scrypt$1$2$3", "bcrypt$16384$8$1$c2FsdA$a2V5", "scrypt$x$8$1$c2FsdA$a2V5", "scrypt$16384$8$1$c2FsdA$"]) {
    assert.equal(verifyPassword("anything at all", bad), false, bad);
  }
});

test("password rules: minimum and maximum length", () => {
  assert.throws(() => requirePasswordRules("x".repeat(PASSWORD_MIN_LENGTH - 1)), { code: "COUNTERSIGN_E_SCHEMA" });
  assert.doesNotThrow(() => requirePasswordRules("x".repeat(PASSWORD_MIN_LENGTH)));
  assert.throws(() => requirePasswordRules("x".repeat(257)), { code: "COUNTERSIGN_E_SCHEMA" });
});
