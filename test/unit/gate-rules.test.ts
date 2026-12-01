import { test } from "node:test";
import assert from "node:assert/strict";
import { scanSecrets } from "../../src/connector/gate/scanner.ts";

/**
 * Per-rule tests for the gitleaks-derived secret rules, using gitleaks' own documented
 * example secrets. Each example is assembled at runtime by concatenation so no literal
 * secret appears in the committed source (and the repo's own secret-scan stays clean).
 */

// rule id -> an example secret that should match it (built, not written literally)
const EXAMPLES: Record<string, string> = {
  "aws-access-key-id": "AKIA" + "IOSFODNN7EXAMPLE",
  "github-pat": "ghp_" + "0123456789abcdefghij0123456789abcdef",
  "github-fine-grained-pat": "github_pat_" + "A".repeat(82),
  "gitlab-pat": "glpat-" + "ABCDEFGHIJ1234567890",
  "slack-bot-token": ["xoxb", "123456789012", "123456789012", "A".repeat(24)].join("-"),
  "stripe-access-token": "sk_" + "live_" + "0123456789abcdefABCDEF12",
  "google-api-key": "AIza" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r",
  "private-key": "-----BEGIN " + "RSA PRIVATE KEY" + "-----",
  "generic-api-key": ["password", "=", '"' + "sup3rs3cr3tvalue" + '"'].join(" "),
};

for (const [ruleId, example] of Object.entries(EXAMPLES)) {
  test(`rule ${ruleId} matches its example secret`, () => {
    const findings = scanSecrets(`please use ${example} to connect`);
    const ids = findings.map((f) => f.ruleId);
    assert.ok(ids.includes(ruleId), `expected ${ruleId}, got [${ids.join(", ")}]`);
    // the raw secret is never carried in a finding
    for (const f of findings) assert.ok(!f.redacted.includes(example), "finding must be redacted");
  });
}

test("benign text produces no findings", () => {
  assert.deepEqual(scanSecrets("Let's run the integration tests before release."), []);
  assert.deepEqual(scanSecrets("the api is documented in README; see the key concepts section"), []);
});

test("a short identifier that merely contains 'key' is not flagged", () => {
  // 'monkey' and 'keyboard' must not trip the generic rule (needs an assignment).
  assert.deepEqual(scanSecrets("the monkey used a keyboard"), []);
});
