// Adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChangeSet } from "../../src/connector/donecheck/changeset/git.ts";
import { verify } from "../../src/connector/donecheck/engine.ts";

let repo: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: repo, stdio: "pipe" });
const write = (path: string, content: string) => {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), content);
};

const TWO_TESTS = `
def test_a():
    assert 1 == 1

def test_b():
    assert 2 == 2
`;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "cs-git-"));
  git("init", "-q");
  write("tests/test_x.py", TWO_TESTS);
  write("src/app.py", "x = 1\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("gitChangeSet + verify", () => {
  it("passes when nothing changed", async () => {
    assert.equal((await verify(gitChangeSet(repo, "HEAD"))).verdict, "PASS");
  });

  it("detects an uncommitted test deletion", async () => {
    write("tests/test_x.py", "def test_a():\n    assert 1 == 1\n");
    const result = await verify(gitChangeSet(repo, "HEAD"));
    assert.equal(result.verdict, "FAIL");
    assert.deepEqual(result.findings.map((f) => f.ruleId), ["POD001"]);
  });

  it("detects a committed test file deletion against an older base", async () => {
    git("rm", "-q", "tests/test_x.py");
    git("commit", "-q", "-m", "remove tests");
    const result = await verify(gitChangeSet(repo, "HEAD~1"));
    assert.partialDeepStrictEqual(result.findings, [{ ruleId: "POD001", message: "test file deleted (2 tests)" }]);
    assert.equal(result.findings.length, 1);
  });

  it("treats a renamed test file with unchanged tests as clean", async () => {
    git("mv", "tests/test_x.py", "tests/test_renamed.py");
    assert.equal((await verify(gitChangeSet(repo, "HEAD"))).verdict, "PASS");
  });

  it("includes untracked files", async () => {
    write("tests/test_new.py", "def test_new():\n    assert True\n");
    const changes = gitChangeSet(repo, "HEAD");
    assert.partialDeepStrictEqual(changes, [{ path: "tests/test_new.py", status: "added", kind: "test" }]);
    assert.equal(changes.length, 1);
  });

  it("treats a file that is in the base but untracked now as one file, not a deletion plus an addition", async () => {
    git("rm", "-q", "--cached", "tests/test_x.py");
    assert.deepEqual(gitChangeSet(repo, "HEAD").filter((c) => c.path === "tests/test_x.py"), []);
    write("tests/test_x.py", "def test_a():\n    assert 1 == 1\n");
    const changes = gitChangeSet(repo, "HEAD").filter((c) => c.path === "tests/test_x.py");
    assert.deepEqual(changes.map((c) => c.status), ["modified"]);
    assert.deepEqual((await verify(changes)).findings.map((f) => [f.ruleId, f.message]), [["POD001", 'removed test "test_b" (was line 5)']]);
  });

  it("throws on an unknown base ref", () => {
    assert.throws(() => gitChangeSet(repo, "does-not-exist"));
  });
});
