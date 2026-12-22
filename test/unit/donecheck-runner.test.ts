// Adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCheckConfig, parseConfig } from "../../src/connector/donecheck/config.ts";
import { runTests } from "../../src/connector/donecheck/runner/run.ts";

let repo: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: repo, stdio: "pipe" });
const write = (path: string, content: string) => {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), content);
};

/** A stand-in test runner: writes a JUnit report with the given outcome to the path in argv[2]. */
const FAKE_RUNNER = `
import { writeFileSync } from "node:fs";
const [out, outcome] = process.argv.slice(2);
if (outcome === "hang") setInterval(() => {}, 1000);
else if (outcome !== "no-report") {
  const failure = outcome === "fail" ? '<failure message="assert 1 == 2"/>' : "";
  writeFileSync(out, '<testsuite><testcase classname="tests.test_x" name="test_a"/><testcase classname="tests.test_x" name="test_b">' + failure + '</testcase></testsuite>');
}
`;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "cs-run-"));
  git("init", "-q");
  write("run-tests.mjs", FAKE_RUNNER);
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("parseConfig", () => {
  const parse = (value: unknown) => parseConfig(JSON.stringify(value));

  it("reads the tests section, with a default timeout", () => {
    assert.deepEqual(parse({ tests: { command: "pytest --junitxml={junit}" } }), {
      tests: { command: "pytest --junitxml={junit}", timeoutSeconds: 300 },
    });
    assert.deepEqual(parse({ tests: { command: "npx jest", junitPath: "reports/junit.xml", timeoutSeconds: 60 } }), {
      tests: { command: "npx jest", junitPath: "reports/junit.xml", timeoutSeconds: 60 },
    });
  });

  it("treats a config without tests as no tests", () => {
    assert.deepEqual(parse({}), {});
    assert.deepEqual(parse({ other: true }), {});
  });

  for (const [value, message] of [
    [["a", "b"], /object at the top level/],
    [{ tests: "npm test" }, /tests: expected an object/],
    [{ tests: { command: "npm test" } }, /\{junit\}/],
    [{ tests: { command: "pytest --junitxml={junit}", timeoutSeconds: 9999 } }, /timeoutSeconds/],
    [{ tests: { command: "npx jest", junitPath: "../outside.xml" } }, /inside the repository/],
    [{ tests: { command: "npx jest", junitPath: "/tmp/outside.xml" } }, /inside the repository/],
  ] as const) {
    it(`rejects ${JSON.stringify(value)}`, () => {
      assert.throws(() => parse(value), message);
    });
  }
});

describe("loadCheckConfig", () => {
  const config = (outcome: string) => JSON.stringify({ tests: { command: `node run-tests.mjs {junit} ${outcome}` } });
  const commit = () => {
    git("add", "-A");
    git("commit", "-q", "-m", "init");
  };

  it("reads the config from the base commit, not the working tree", () => {
    write("countersign.config.json", config("fail"));
    commit();
    write("countersign.config.json", config("pass")); // the agent's edit
    assert.equal(loadCheckConfig(repo, "HEAD").tests?.command, "node run-tests.mjs {junit} fail");
  });

  it("returns no config when the base has none, even if the working tree does", () => {
    write("README.md", "x\n");
    commit();
    write("countersign.config.json", config("pass"));
    assert.deepEqual(loadCheckConfig(repo, "HEAD"), {});
  });

  it("names the file when it is invalid", () => {
    write("countersign.config.json", '{ "tests": [1, 2] }');
    commit();
    assert.throws(() => loadCheckConfig(repo, "HEAD"), /countersign\.config\.json: tests: expected an object/);
  });
});

describe("runTests", () => {
  it("does not pass the hub token to the project's tests", async () => {
    write("env.mjs", 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], `<testcase name="${process.env.COUNTERSIGN_TOKEN ?? "absent"}"><failure/></testcase>`);');
    process.env["COUNTERSIGN_TOKEN"] = "present";
    try {
      const outcome = await runTests(repo, { command: "node env.mjs {junit}", timeoutSeconds: 30 });
      assert.ok(outcome.ok);
      assert.deepEqual(outcome.run.failed, [{ name: "absent" }]);
    } finally {
      delete process.env["COUNTERSIGN_TOKEN"];
    }
  });

  const run = (outcome: string, extra: object = {}) =>
    runTests(repo, { command: `node run-tests.mjs {junit} ${outcome}`, timeoutSeconds: 30, ...extra });

  it("reads failures from the JUnit report", async () => {
    assert.deepEqual(await run("fail"), {
      ok: true,
      run: { command: "node run-tests.mjs {junit} fail", total: 2, skipped: 0, failed: [{ name: "test_b", file: "tests.test_x" }] },
    });
  });

  it("reports a passing run", async () => {
    const outcome = await run("pass");
    assert.ok(outcome.ok);
    assert.equal(outcome.run.total, 2);
    assert.deepEqual(outcome.run.failed, []);
  });

  it("can't verify anything without a report", async () => {
    const outcome = await run("no-report");
    assert.ok(!outcome.ok);
    assert.match(outcome.reason, /no JUnit report/);
  });

  it("gives up after the timeout and stops the test runner", async () => {
    const outcome = await runTests(repo, { command: "node run-tests.mjs {junit} hang", timeoutSeconds: 1 });
    assert.ok(!outcome.ok);
    assert.match(outcome.reason, /timed out/);
  });

  it("with junitPath, ignores a report planted before the run and cleans up after", async () => {
    write("reports/junit.xml", '<testsuite><testcase name="planted"/></testsuite>');
    const outcome = await runTests(repo, { command: "node run-tests.mjs reports/junit.xml no-report", junitPath: "reports/junit.xml", timeoutSeconds: 30 });
    assert.ok(!outcome.ok);
    assert.match(outcome.reason, /no JUnit report/);
    const failing = await runTests(repo, { command: "node run-tests.mjs reports/junit.xml fail", junitPath: "reports/junit.xml", timeoutSeconds: 30 });
    assert.ok(failing.ok);
    assert.equal(failing.run.total, 2);
    assert.equal(existsSync(join(repo, "reports", "junit.xml")), false);
  });
});
