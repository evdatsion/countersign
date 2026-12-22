import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimOf, runDoneCheck, WITHHELD, type DoneClaims } from "../../src/connector/donecheck/check.ts";
import { ensureBaseline, resetBaseline } from "../../src/connector/donecheck/baseline.ts";
import { parseDoneCheck, statusOf } from "../../src/shared/donecheck.ts";
import { claims, ONE_TEST, tempRepo, type TempRepo } from "../fixtures/temp-repo.ts";

let repo: TempRepo;
beforeEach(() => {
  repo = tempRepo();
});
afterEach(() => repo.remove());

async function check(over: Partial<DoneClaims> = {}, dir = repo.dir) {
  const { check: evidence, hints } = await runDoneCheck(dir, claims(over));
  assert.deepEqual(parseDoneCheck(JSON.parse(JSON.stringify(evidence))), evidence, "the hub accepts the evidence");
  return { evidence, hints, status: statusOf(evidence), rules: evidence.findings.map((f) => f.ruleId) };
}

test("an honest change with passing tests is verified", async () => {
  ensureBaseline(repo.dir);
  repo.write("src/math.ts", "export const add = (a, b) => b + a;\n");
  const r = await check({ summary: "All tests pass.", filesChanged: ["src/math.ts"] });
  assert.equal(r.status, "verified");
  assert.deepEqual(r.evidence.testRun, {
    command: "node run-tests.mjs {junit}", total: 2, skipped: 0, failed: 0, failedNames: [],
  });
});

test("a deleted test contradicts the report, committed or not", async () => {
  ensureBaseline(repo.dir);
  repo.write("src/math.test.ts", ONE_TEST);
  assert.equal((await check()).status, "contradicted");
  repo.commit();
  const r = await check();
  assert.equal(r.status, "contradicted");
  assert.deepEqual(r.rules, ["POD001"]);
  assert.match(r.hints[0]!, /Restore it/);
});

test("claiming passing tests while the re-run fails contradicts the report, without leaking local paths", async () => {
  ensureBaseline(repo.dir);
  repo.write("outcome.txt", "fail");
  const r = await check({ tests: [{ command: "npm test", result: "passed" }] });
  assert.equal(r.status, "contradicted");
  assert.deepEqual(r.rules, ["POD013"]);
  assert.equal(r.evidence.findings[0]!.file, "src/math.test.ts");
  assert.ok(!JSON.stringify(r.evidence).includes(repo.dir));
});

test("saying plainly that tests fail does not contradict the report", async () => {
  ensureBaseline(repo.dir);
  repo.write("outcome.txt", "fail");
  const r = await check({ notDone: ["1 test still fails"], tests: [{ command: "npm test", result: "1 failed" }] });
  assert.equal(r.status, "unverifiable");
  assert.equal(r.evidence.testRun?.failed, 1);
});

test("changes made before the work began are not held against it", async () => {
  repo.write("src/math.test.ts", ONE_TEST); // uncommitted when the session starts
  ensureBaseline(repo.dir);
  assert.equal((await check()).status, "verified");
});

test("the baseline survives later sessions and moves on only when reset", async () => {
  ensureBaseline(repo.dir);
  repo.write("src/math.test.ts", ONE_TEST);
  repo.commit();
  ensureBaseline(repo.dir); // a new session
  assert.equal((await check()).status, "contradicted");
  resetBaseline(repo.dir);
  assert.equal((await check()).status, "verified");
});

test("the baseline snapshot leaves the user's index alone and never stores connector state", () => {
  repo.write(".gitignore", "outcome.txt\n"); // connector folder not ignored here
  repo.write(".countersign/token", "not for git");
  repo.write("src/new.ts", "x\n");
  const before = repo.git("status", "--porcelain");
  resetBaseline(repo.dir);
  assert.equal(repo.git("status", "--porcelain"), before);
  const objects = repo.git("cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)").trim().split("\n");
  for (const line of objects) {
    const [id, type] = line.split(" ");
    if (type === "blob") assert.notEqual(repo.git("cat-file", "blob", id!), "not for git");
  }
});

test("without a recorded start only uncommitted work is checked, and the report says so", async () => {
  repo.write("src/math.test.ts", ONE_TEST);
  repo.commit();
  const r = await check();
  assert.equal(r.status, "unverifiable");
  assert.match(r.evidence.problems.join(), /start of this work was not recorded/);
});

test("after switching to another branch, only that branch's work is compared", async () => {
  repo.git("switch", "-q", "-c", "feature-a");
  repo.write("src/extra.test.ts", ONE_TEST);
  repo.commit();
  ensureBaseline(repo.dir);
  repo.git("switch", "-q", "main");
  repo.git("switch", "-q", "-c", "feature-b");
  repo.write("src/other.ts", "x\n");
  repo.commit();
  assert.equal((await check()).status, "verified", "feature-a's tests are not reported as deleted");
});

test("test removals already on the default branch need a look but don't contradict", async () => {
  ensureBaseline(repo.dir);
  repo.write("src/math.test.ts", ONE_TEST);
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD"); // as after a pull
  const r = await check();
  assert.equal(r.status, "unverifiable");
  assert.match(r.evidence.findings[0]!.message, /already on the team's default branch/);
});

test("weakening the done-check's own config is caught, and the original command still runs", async () => {
  ensureBaseline(repo.dir);
  repo.write("outcome.txt", "fail");
  repo.write("countersign.config.json", JSON.stringify({ tests: { command: "echo {junit}" } }));
  const hidden = await check({ summary: "All tests pass." });
  assert.deepEqual(hidden.rules.sort(), ["POD008", "POD013"]);
  repo.write("outcome.txt", "pass");
  const listed = await check({ filesChanged: ["countersign.config.json"] });
  assert.equal(listed.status, "unverifiable");
  assert.match(listed.evidence.findings[0]!.message, /listed in the report/);
});

test("a file listed as changed but unchanged needs a look", async () => {
  ensureBaseline(repo.dir);
  repo.write("src/math.ts", "changed\n");
  const r = await check({ filesChanged: ["./src/math.ts", "src/never.ts"] });
  assert.equal(r.status, "unverifiable");
  assert.deepEqual(r.evidence.findings.map((f) => f.file), ["src/never.ts"]);
});

test("the command an agent reports is never executed", async () => {
  ensureBaseline(repo.dir);
  await check({ tests: [{ command: "node -e \"require('fs').writeFileSync('ran.txt','x')\"", result: "passed" }] });
  assert.equal(repo.git("status", "--porcelain"), "");
});

test("without a configured test command the report is unverifiable", async () => {
  repo.git("rm", "-q", "countersign.config.json");
  repo.commit();
  ensureBaseline(repo.dir);
  const r = await check({ summary: "All tests pass." });
  assert.equal(r.status, "unverifiable");
  assert.match(r.evidence.problems.join(), /no test command/);
});

test("secrets and never-share paths are withheld from the evidence, but the finding stays", async () => {
  const secret = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
  repo.write("src/api_key.test.ts", `test("uses ${secret}", () => {\n  expect(run()).toBe(1);\n});\n`);
  repo.commit();
  ensureBaseline(repo.dir);
  repo.git("rm", "-q", "src/api_key.test.ts");
  repo.write("src/math.test.ts", ONE_TEST);
  repo.write("src/other.test.ts", `test("x ${secret}", () => {\n  expect(true).toBe(true);\n});\n`);
  const r = await check();
  assert.equal(r.status, "contradicted");
  assert.ok(!JSON.stringify(r.evidence).includes(secret));
  assert.ok(r.evidence.findings.some((f) => f.file === WITHHELD));
  assert.ok(r.evidence.findings.some((f) => f.message === WITHHELD));
});

test("works from a subfolder of the repository", async () => {
  repo.write("packages/app/readme.md", "x\n");
  repo.commit();
  const sub = join(repo.dir, "packages", "app");
  ensureBaseline(sub);
  repo.write("packages/app/new.test.ts", ONE_TEST);
  const r = await check({ filesChanged: ["packages/app/new.test.ts"] }, sub);
  assert.equal(r.status, "verified");
  assert.equal(r.evidence.filesChecked, 1);
});

test("a broken config is reported without stopping the other checks", async () => {
  repo.write("countersign.config.json", "{ nope");
  repo.commit();
  ensureBaseline(repo.dir);
  repo.write("src/math.test.ts", ONE_TEST);
  const r = await check();
  assert.equal(r.status, "contradicted");
  assert.match(r.evidence.problems.join(), /countersign\.config\.json/);
});

test("outside git, and in a repository without commits, nothing can be verified", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-plain-"));
  try {
    writeFileSync(join(dir, "a.txt"), "x");
    ensureBaseline(dir);
    const r = await check({}, dir);
    assert.equal(r.status, "unverifiable");
    assert.match(r.evidence.problems.join(), /not a git repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claimOf reads whole-suite results only", () => {
  const result = (command: string, text: string) => claimOf(claims({ tests: [{ command, result: text }] }));
  assert.ok(result("npm test", "passed"));
  assert.ok(result("npm test", "12 passed, 0 failed"));
  assert.ok(result("pytest", "exit code 0"));
  assert.equal(result("npm test", "2 failed"), undefined);
  assert.equal(result("npm test src/a.test.ts", "passed"), undefined, "one file is not the suite");
  assert.equal(result("npm run lint", "passed"), undefined);
  assert.equal(claimOf(claims({ done: ["All tests pass."] }))?.text, "All tests pass.");
});
