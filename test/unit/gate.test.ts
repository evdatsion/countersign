import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesNeverShare } from "../../src/connector/gate/globs.ts";
import { runGate } from "../../src/connector/gate/gate.ts";

test("never-share globs match sensitive paths and spare ordinary ones", () => {
  for (const p of [".env", ".env.local", "config/.env", "certs/server.pem", "src/apikey.ts", "app/secrets/db.json"]) {
    assert.ok(matchesNeverShare(p), `${p} should be never-share`);
  }
  for (const p of ["src/index.ts", "README.md", "test/fixtures/sample.txt", "src/parser.ts"]) {
    assert.ok(!matchesNeverShare(p), `${p} should be shareable`);
  }
});

test("the never-share *key* glob is deliberately broad (blocks any name containing 'key')", () => {
  // The book's default `**/*key*` over-blocks on purpose: better to reference than leak.
  assert.ok(matchesNeverShare("monkey.ts"));
  assert.ok(matchesNeverShare("src/apikey.ts"));
});

test("the gate blocks a message carrying a secret and redacts it in the report", () => {
  const secret = "AKIA" + "IOSFODNN7EXAMPLE";
  const g = runGate(`here is the key ${secret}`);
  assert.equal(g.allowed, false);
  assert.match(g.reason ?? "", /secret detected/);
  assert.equal(g.report.secrets.length, 1);
  assert.equal(g.report.secrets[0]!.ruleId, "aws-access-key-id");
  assert.ok(!JSON.stringify(g.report).includes(secret), "the report must not contain the secret");
});

test("the gate blocks a reference to a never-share path", () => {
  const g = runGate("see the config", [{ path: ".env" }]);
  assert.equal(g.allowed, false);
  assert.deepEqual(g.report.blockedPaths, [".env"]);
});

test("the gate blocks over-sized text and asks for a reference", () => {
  const big = "x".repeat(9000);
  const g = runGate(big, [], { maxBytes: 8192 });
  assert.equal(g.allowed, false);
  assert.match(g.reason ?? "", /send a reference/);
  assert.equal(g.report.oversizedBytes, 9000);
});

test("the gate trims an over-long excerpt but still allows the send", () => {
  const excerpt = Array.from({ length: 40 }, (_, i) => `line ${String(i)}`).join("\n");
  const g = runGate("look at this", [{ path: "src/index.ts", excerpt }], { excerptLineLimit: 20 });
  assert.equal(g.allowed, true);
  assert.deepEqual(g.report.trimmedExcerpts, ["src/index.ts"]);
  assert.match(g.refs[0]!.excerpt ?? "", /more lines; send a reference/);
});

test("one very long line is trimmed too, and long notes count towards the size", () => {
  const g = runGate("see", [{ path: "dist/app.js", excerpt: "x".repeat(50_000) }]);
  assert.equal(g.allowed, true);
  assert.deepEqual(g.report.trimmedExcerpts, ["dist/app.js"]);
  assert.ok((g.refs[0]!.excerpt ?? "").length < 2100);
  assert.match(runGate("see", [{ path: "src/a.ts", note: "y".repeat(9000) }]).reason ?? "", /9003 bytes/);
});

test("confirm-before-send can block an otherwise clean message", () => {
  const g = runGate("ship it", [], { confirmBeforeSend: () => false });
  assert.equal(g.allowed, false);
  assert.equal(g.report.confirmRejected, true);
});

test("a clean message passes with an ok gate report", () => {
  const g = runGate("should I add a test for the parser?");
  assert.equal(g.allowed, true);
  assert.equal(g.report.ok, true);
  assert.deepEqual(g.report.secrets, []);
  assert.deepEqual(g.report.blockedPaths, []);
});
