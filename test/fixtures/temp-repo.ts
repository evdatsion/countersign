import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DoneClaims } from "../../src/connector/donecheck/check.ts";

/** A throwaway git repository for done-check tests. */
export interface TempRepo {
  dir: string;
  git: (...args: string[]) => string;
  write: (path: string, content: string) => void;
  commit: (message?: string) => void;
  remove: () => void;
}

export const TWO_TESTS = `test("adds", () => {\n  expect(add(1, 2)).toBe(3);\n});\ntest("subtracts", () => {\n  expect(sub(3, 1)).toBe(2);\n});\n`;
export const ONE_TEST = `test("adds", () => {\n  expect(add(1, 2)).toBe(3);\n});\n`;

/** Stands in for a test runner: passes or fails according to the file `outcome.txt`. */
const RUNNER = `import { readFileSync, writeFileSync } from "node:fs";
const failure = readFileSync("outcome.txt", "utf8").trim() === "fail" ? "<failure/>" : "";
writeFileSync(process.argv[2], '<testsuite><testcase name="adds"/><testcase name="subtracts" file="' + process.cwd() + '/src/math.test.ts">' + failure + "</testcase></testsuite>");
`;

/** A repository with two tests, a source file, and a done-check config that runs a fake test runner. */
export function tempRepo(): TempRepo {
  const dir = mkdtempSync(join(tmpdir(), "cs-done-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
    });
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const commit = (message = "change"): void => {
    git("add", "-A");
    git("commit", "-q", "-m", message);
  };
  git("init", "-q", "-b", "main");
  write(".gitignore", ".countersign/\noutcome.txt\n");
  write("src/math.test.ts", TWO_TESTS);
  write("src/math.ts", "export const add = (a, b) => a + b;\n");
  write("run-tests.mjs", RUNNER);
  write("outcome.txt", "pass");
  write("countersign.config.json", JSON.stringify({ tests: { command: "node run-tests.mjs {junit}" } }));
  commit("start");
  return { dir, git, write, commit, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

export const claims = (over: Partial<DoneClaims> = {}): DoneClaims => ({
  summary: "Added subtraction.",
  done: [],
  notDone: [],
  tests: [],
  filesChanged: [],
  ...over,
});
