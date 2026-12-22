import { test } from "node:test";
import assert from "node:assert/strict";
import { sdkOptions } from "../../src/connector/responder/options.ts";
import { afterMs } from "../../src/connector/responder/index.ts";

const input = { prompt: "q", cwd: "/work", maxBudgetUsd: 0.5 };

test("the responder's model process sends no usage data, whatever the machine is set to", () => {
  const { env } = sdkOptions({ apiKey: "k" }, input, {
    PATH: "/bin", DISABLE_TELEMETRY: "", CLAUDE_CODE_ENABLE_TELEMETRY: "1", ANTHROPIC_API_KEY: "other",
  });
  assert.deepEqual(env, {
    PATH: "/bin",
    ANTHROPIC_API_KEY: "k",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
  });
});

test("the model is read-only and can't read the connector's folder or never-share paths", () => {
  const o = sdkOptions({ apiKey: "k" }, { ...input, neverShare: ["internal/**"] }, {});
  assert.equal(o.permissionMode, "plan");
  assert.equal(o.permissionPrompts, "none");
  assert.deepEqual(o.tools, ["Read", "Grep", "Glob"]);
  assert.equal(o.strictMcpConfig, true);
  assert.ok(["Write", "Edit", "Bash"].every((tool) => o.disallowedTools.includes(tool)));
  assert.deepEqual(o.settings.permissions.deny, ["Read(.countersign/**)", "Read(internal/**)"]);
  assert.ok(sdkOptions({ apiKey: "k" }, input, {}).settings.permissions.deny.includes("Read(.env*)"));
});

test("the wait before the responder takes a question", () => {
  assert.equal(afterMs(undefined), 300_000);
  assert.equal(afterMs(""), 300_000);
  assert.equal(afterMs("0"), 0);
  assert.equal(afterMs("0.5"), 30_000);
  for (const bad of ["soon", "-1", "Infinity"]) assert.throws(() => afterMs(bad), /number of minutes/);
});
