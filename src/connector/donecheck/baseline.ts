// The snapshot is adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONNECTOR_DIR } from "../config.ts";
import { isPlainObject, isString } from "../../shared/schema.ts";

/**
 * Where the work being reported began. It is recorded when a session starts, including
 * changes that were already uncommitted, so an agent isn't blamed for them. It is kept across
 * sessions until a done report is accepted, so work spread over several sessions is checked whole.
 */
interface Baseline {
  /** The last commit when the baseline was recorded. */
  head: string;
  /** `head`, or a commit on top of it holding the uncommitted changes of that moment. */
  base: string;
}

export interface ResolvedBaseline {
  commit: string;
  /** False when no starting point is known, so already committed work can't be checked. */
  recorded: boolean;
}

const BASELINE_FILE = "done-baseline.json";
const COMMIT_ID = /^[0-9a-f]{40,64}$/;

const IDENTITY = {
  GIT_AUTHOR_NAME: "Countersign",
  GIT_AUTHOR_EMAIL: "countersign@localhost",
  GIT_COMMITTER_NAME: "Countersign",
  GIT_COMMITTER_EMAIL: "countersign@localhost",
};

function run(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function attempt(cwd: string, args: string[]): string | undefined {
  try {
    return run(cwd, args);
  } catch {
    return undefined;
  }
}

/** The repository's top folder, or undefined outside a git repository. */
export function repoRoot(projectDir: string): string | undefined {
  return attempt(projectDir, ["rev-parse", "--show-toplevel"]);
}

/**
 * The working tree as it is now, uncommitted and untracked (not ignored) files included, as a commit on top of `head`.
 * Built in a throwaway copy of the index, so the user's index, working tree and branches are untouched.
 * Returns `head` itself when nothing is uncommitted. Connector state, which holds the token, is left out.
 */
function snapshot(root: string, head: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cs-index-"));
  try {
    const index = join(dir, "index");
    const real = resolve(root, run(root, ["rev-parse", "--git-path", "index"]));
    if (existsSync(real)) copyFileSync(real, index); // keeps git's stat cache, so only changed files are hashed
    const env = { ...process.env, ...IDENTITY, GIT_INDEX_FILE: index };
    run(root, ["add", "-A", "--", ".", `:(exclude,glob)**/${CONNECTOR_DIR}/**`], env);
    const tree = run(root, ["write-tree"], env);
    if (tree === run(root, ["rev-parse", `${head}^{tree}`])) return head;
    return run(root, ["commit-tree", "--no-gpg-sign", tree, "-p", head, "-m", "Countersign: start of work"], env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const baselinePath = (projectDir: string): string => join(projectDir, CONNECTOR_DIR, BASELINE_FILE);

function readBaseline(projectDir: string): Baseline | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(baselinePath(projectDir), "utf8"));
    if (!isPlainObject(v)) return undefined;
    const { head, base } = v;
    if (!isString(head) || !isString(base) || !COMMIT_ID.test(head) || !COMMIT_ID.test(base)) return undefined;
    return { head, base };
  } catch {
    return undefined;
  }
}

/** Record the current state as the start of the next piece of work. Does nothing outside git. */
export function resetBaseline(projectDir: string): void {
  const root = repoRoot(projectDir);
  const head = root && attempt(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!root || !head) return; // not a git repository, or no commits yet
  let base = head;
  try {
    base = snapshot(root, head);
  } catch {
    // Fall back to the last commit: uncommitted changes then count as this work's.
  }
  mkdirSync(join(projectDir, CONNECTOR_DIR), { recursive: true });
  writeFileSync(baselinePath(projectDir), `${JSON.stringify({ head, base })}\n`);
}

/** Record a baseline unless one is already waiting for a done report. */
export function ensureBaseline(projectDir: string): void {
  if (readBaseline(projectDir) === undefined) resetBaseline(projectDir);
}

/** The commit to compare the work against, or undefined when the repository has no commits. */
export function resolveBaseline(projectDir: string, root: string): ResolvedBaseline | undefined {
  const head = attempt(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head) return undefined;
  const saved = readBaseline(projectDir);
  if (saved) {
    const exists = attempt(root, ["cat-file", "-e", `${saved.base}^{commit}`]) !== undefined;
    const fork = attempt(root, ["merge-base", saved.head, "HEAD"]);
    if (exists && fork === saved.head) return { commit: saved.base, recorded: true };
    // The branch was switched or rewritten since: compare from where the two histories part.
    if (fork) return { commit: fork, recorded: true };
  }
  return { commit: head, recorded: false };
}
