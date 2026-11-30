import { test } from "node:test";
import assert from "node:assert/strict";
import { newToken, hashToken, sameHash } from "../../src/hub/tokens.ts";

test("newToken mints a prefixed token with a matching sha-256 hash", () => {
  const { token, hash } = newToken();
  assert.match(token, /^cs_[A-Za-z0-9_-]{43}$/);
  assert.equal(hash, hashToken(token));
  assert.match(hash, /^[0-9a-f]{64}$/);
});

test("tokens are unique", () => {
  const set = new Set(Array.from({ length: 500 }, () => newToken().token));
  assert.equal(set.size, 500);
});

test("sameHash is true only for identical hashes", () => {
  const a = hashToken("x");
  assert.equal(sameHash(a, hashToken("x")), true);
  assert.equal(sameHash(a, hashToken("y")), false);
  assert.equal(sameHash(a, "short"), false);
});
