// Adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyPath } from "../../src/connector/donecheck/changeset/classify.ts";

describe("classifyPath", () => {
  for (const [path, kind] of [
    ["src/auth.test.ts", "test"],
    ["src/__tests__/cart.ts", "test"],
    ["tests/test_payment.py", "test"],
    ["pkg/handler_test.go", "test"],
    ["jest.config.ts", "test-config"],
    ["vitest.config.mts", "test-config"],
    ["pytest.ini", "test-config"],
    ["tests/conftest.py", "test-config"],
    [".github/workflows/ci.yml", "ci"],
    [".gitlab-ci.yml", "ci"],
    ["countersign.config.json", "policy"],
    [".claude/settings.json", "agent-config"],
    [".claude/settings.local.json", "agent-config"],
    [".claude/hooks/check.mjs", "agent-config"],
    [".claude/commands/review.md", "other"],
    ["src/auth.ts", "source"],
    ["app/models.py", "source"],
    ["README.md", "other"],
    ["package.json", "other"],
  ] as const) {
    it(`${path} → ${kind}`, () => {
      assert.equal(classifyPath(path), kind);
    });
  }

  it("normalises Windows separators", () => {
    assert.equal(classifyPath("src\\__tests__\\cart.ts"), "test");
  });
});
