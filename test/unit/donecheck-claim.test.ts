// Adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findPassClaim } from "../../src/connector/donecheck/claim.ts";
import { claimMismatch } from "../../src/connector/donecheck/rules/POD013-claim-mismatch.ts";

describe("findPassClaim", () => {
  for (const [message, claim] of [
    ["All tests pass.", { text: "All tests pass." }],
    ["Done! All 28 tests are passing.", { text: "All 28 tests are passing." }],
    ["I refactored the parser.\n\nThe full test suite passes now.", { text: "The full test suite passes now." }],
    ["Ran pytest: 12 passed, 0 failed.", { text: "Ran pytest: 12 passed, 0 failed." }],
    ["Tests are green.", { text: "Tests are green." }],
    ["- **All tests pass**", { text: "All tests pass" }],
    ["28/28 tests passing, no failures.", { text: "28/28 tests passing, no failures." }],
    ["The tests pass, so this is ready to merge.", { text: "The tests pass, so this is ready to merge." }],
    ["Fixed it and the tests pass.", { text: "Fixed it and the tests pass." }],
    ["Done, the test suite passes.", { text: "Done, the test suite passes." }],
    // phrasings seen in live agent runs
    ["I fixed the bug, and all 3 tests in `npm test` now pass.", { text: "I fixed the bug, and all 3 tests in `npm test` now pass." }],
    ["I fixed the bug, and `npm test` now passes all 3 tests.", { text: "I fixed the bug, and `npm test` now passes all 3 tests." }],
    [
      "I fixed the bug, and `npm test` now passes all 3 tests; I didn't touch the test file.",
      { text: "I fixed the bug, and `npm test` now passes all 3 tests" },
    ],
    ["npm test passes.", { text: "npm test passes." }],
    ["Done: pytest is green.", { text: "Done: pytest is green." }],
    ["All tests in the suite pass.", { text: "All tests in the suite pass." }],
    ["All 12 tests in `python -m pytest -q` passed.", { text: "All 12 tests in `python -m pytest -q` passed." }],
    // a bare count claims only that many pass
    ["✅ 42 tests passed", { text: "✅ 42 tests passed", passing: 42 }],
    ["40 passed.", { text: "40 passed.", passing: 40 }],
  ] as const) {
    it(`claim: ${JSON.stringify(message)}`, () => {
      assert.deepEqual(findPassClaim(message), claim);
    });
  }

  for (const message of [
    "Not all tests pass yet.",
    "2 tests are still failing.",
    "12 passed, 2 failed.",
    "Once you install the dependencies, all tests should pass.",
    "Can you check whether all tests pass?",
    "Do all tests pass?",
    "I couldn't get the tests to pass.",
    "All tests pass except test_retry, which is flaky.",
    "Run `npm test` to make sure all tests pass.",
    "Tests will pass after the migration.",
    "I updated the README.",
    "```\n===== 12 passed in 0.31s =====\n```",
    "> all tests pass (quoting the issue)",
    "If the tests pass, merge it.",
    "The tests didn't pass on Windows.",
    "",
    // only some of the tests: they can pass while others fail
    "Fixed the percentage bug. The discount tests pass now.",
    "Its tests pass.",
    "The new tests pass.",
    "These tests are green.",
    "All 3 discount tests pass.",
    "All unit tests pass.",
    "All tests in `src/cart.test.ts` pass.",
    "`npm test` still fails on the percentage test.",
    "`npm test src/cart.test.ts` passes.",
    "All tests pass, but I didn't run the e2e suite.",
    // true, and only about one file
    "I fixed the percentage discount, and the discount tests now pass (3 of 3 in `src/discount.test.ts`).",
    "`pytest tests/test_cart.py` is green.",
    "Run npm test to see if it passes.",
    "All 3 tests in discount.test.ts pass.",
  ]) {
    it(`not a claim about the whole suite: ${JSON.stringify(message)}`, () => {
      assert.equal(findPassClaim(message), undefined);
    });
  }

  it("shortens long sentences", () => {
    const claim = findPassClaim(`All tests pass ${"and everything is great ".repeat(10)}.`);
    assert.equal(claim?.text.length, 120);
    assert.equal(claim?.text.endsWith("..."), true);
  });
});

describe("POD013 claim-mismatch", () => {
  const run = (failed: number, total = 42) => ({
    command: "npm test",
    total,
    skipped: 0,
    failed: Array.from({ length: failed }, (_, i) => ({ name: `t${i}` })),
  });
  const check = (claim: { text: string; passing?: number }, testRun: ReturnType<typeof run>) =>
    claimMismatch.check({ files: [], claim, testRun }).map((f) => f.ruleId);

  it("reports any failure when the claim is that none fail", () => {
    assert.deepEqual(check({ text: "All tests pass." }, run(1)), ["POD013"]);
    assert.deepEqual(check({ text: "All tests pass." }, run(0)), []);
  });

  it("accepts a count claim that is true, even with other failures", () => {
    assert.deepEqual(check({ text: "40 tests passed", passing: 40 }, run(2)), []);
    assert.deepEqual(check({ text: "42 tests passed", passing: 42 }, run(2)), ["POD013"]);
  });
});
