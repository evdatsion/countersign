import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetBaseline } from "../../src/connector/donecheck/baseline.ts";
import { runGate } from "../../src/connector/gate/gate.ts";
import { projectGate } from "../../src/connector/gate/project.ts";

function repo(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "cs-never-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  return {
    dir,
    config: (value: unknown) =>
      writeFileSync(join(dir, "countersign.config.json"), typeof value === "string" ? value : JSON.stringify(value)),
    commit: () => {
      git("add", "-A");
      git("commit", "-q", "-m", "x");
    },
    shares: (path: string, from = dir) => runGate("see this", [{ path }], projectGate(from)).allowed,
  };
}

test("a project adds paths to the defaults and can't take a default away", (t) => {
  const r = repo(t);
  assert.equal(r.shares("internal/plan.md"), true);
  r.config({ neverShare: ["internal/", "/docs/*.draft.md"] });
  assert.equal(r.shares("internal/a/plan.md"), false);
  assert.equal(r.shares("docs/x.draft.md"), false);
  assert.equal(r.shares("docs/x.md"), true);
  assert.equal(r.shares("certs/site.pem"), false);
  r.config({ neverShare: [] });
  assert.equal(r.shares(".env.local"), false);
});

test("removing an entry does not free the path, whether or not the change is committed", (t) => {
  const r = repo(t);
  r.config({ neverShare: ["internal/**"] });
  r.commit();
  resetBaseline(r.dir); // the work starts here
  r.config({});
  assert.equal(r.shares("internal/plan.md"), false);
  r.commit();
  assert.equal(r.shares("internal/plan.md"), false);
  resetBaseline(r.dir); // the next piece of work
  assert.equal(r.shares("internal/plan.md"), true);
});

test("an unreadable config stops the send and says why; a bad test section does not", (t) => {
  const r = repo(t);
  for (const bad of ["{ nope", "[]", { neverShare: "internal" }, { neverShare: [""] }, { neverShare: [1] }]) {
    r.config(bad);
    assert.throws(() => r.shares("src/a.ts"), /countersign\.config\.json: .*Nothing is sent/s);
  }
  r.config({ tests: 1 });
  assert.equal(r.shares("src/a.ts"), true);
});

test("the repository's config also applies in a subfolder, and in a folder without git", (t) => {
  const r = repo(t);
  r.config({ neverShare: ["internal/**"] });
  mkdirSync(join(r.dir, "app"));
  assert.equal(r.shares("internal/plan.md", join(r.dir, "app")), false);
  rmSync(join(r.dir, ".git"), { recursive: true });
  assert.equal(r.shares("internal/plan.md"), false);
});
