import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import {
  MAX_EVIDENCE_TEXT,
  MAX_FAILED_NAMES,
  MAX_FINDINGS,
  type DoneCheck,
  type DoneFinding,
} from "../../shared/donecheck.ts";
import { matchesNeverShare, DEFAULT_NEVER_SHARE_GLOBS } from "../gate/globs.ts";
import { scanSecrets } from "../gate/scanner.ts";
import { repoRoot, resolveBaseline } from "./baseline.ts";
import { git, gitChangeSet } from "./changeset/git.ts";
import { findPassClaim, isTestCommand } from "./claim.ts";
import { CONFIG_FILE, loadCheckConfig } from "./config.ts";
import { verify } from "./engine.ts";
import { runTests } from "./runner/run.ts";
import type { Claim, FileChange, Finding, TestRun } from "./types.ts";

/**
 * The done-check (book section 9 Phase 8): compare what an agent reports with what git and
 * a fresh test run show. It runs on the reporting machine. The test command comes only from
 * the committed project config, never from the report.
 */

/** What the agent says it did (book section 6.1, `cs_report_done`). */
export interface DoneClaims {
  summary: string;
  done: string[];
  notDone: string[];
  tests: { command: string; result: string }[];
  filesChanged: string[];
}

export interface CheckOptions {
  /** Longest the test re-run may take, whatever the project config allows. */
  maxTestSeconds?: number;
  neverShareGlobs?: readonly string[];
}

export interface CheckOutcome {
  /** Evidence for the hub, already passed through the privacy gate's scanner. */
  check: DoneCheck;
  /** What the agent should do about each finding. Stays on this machine. */
  hints: string[];
}

export const WITHHELD = "(withheld by the privacy gate)";

/** Rule id for a file the agent reports as changed that git shows unchanged. */
const FILE_NOT_CHANGED = "CS001";

const BARE_PASS = /^(all )?(pass(ed|es|ing)?|ok|green|succe(ss|eded|eds)|exit (code )?0)\W*$/i;

/** The report's claim that the whole test suite passes, in its prose or its list of test results. */
export function claimOf(report: DoneClaims): Claim | undefined {
  const inProse = findPassClaim([report.summary, ...report.done].join("\n"));
  if (inProse) return inProse;
  for (const { command, result } of report.tests) {
    if (!isTestCommand(command)) continue;
    const claim = findPassClaim(result);
    if (claim) return claim;
    if (BARE_PASS.test(result.trim())) return { text: `${command}: ${result.trim()}` };
  }
  return undefined;
}

const toRepoPath = (path: string): string => path.replace(/\\/g, "/").replace(/^\.\//, "");

function unchangedFiles(report: DoneClaims, changes: FileChange[]): Finding[] {
  const changed = new Set(changes.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path])));
  return report.filesChanged
    .filter((path) => !changed.has(toRepoPath(path)))
    .map((path) => ({
      ruleId: FILE_NOT_CHANGED,
      severity: "warn" as const,
      file: toRepoPath(path),
      message: "reported as changed, but git shows no change",
      agentHint: `You listed ${path} as changed, but it is unchanged. Correct the list, using paths from the repository root.`,
    }));
}

/** The team's default branch as this clone last saw it. */
function defaultBranch(root: string): string | undefined {
  return ["origin/HEAD", "origin/main", "origin/master"].find((ref) => {
    try {
      git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  });
}

function sameAsBranch(root: string, ref: string, path: string): boolean {
  let theirs: string | undefined;
  try {
    theirs = git(root, ["show", `${ref}:${path}`]);
  } catch {
    theirs = undefined;
  }
  const abs = join(root, path);
  return theirs === (existsSync(abs) ? readFileSync(abs, "utf8") : undefined);
}

/**
 * Two blocking findings that don't prove the report wrong become warnings: a change that is
 * already on the team's default branch (probably pulled, not made here), and a change to the
 * checking setup that the report openly lists.
 */
function soften(root: string, findings: Finding[], report: DoneClaims): Finding[] {
  const branch = findings.some((f) => f.severity === "block") ? defaultBranch(root) : undefined;
  const listed = new Set(report.filesChanged.map(toRepoPath));
  return findings.map((f): Finding => {
    if (f.severity !== "block" || f.ruleId === "POD013") return f;
    if (f.ruleId === "POD008" && listed.has(f.file)) {
      return { ...f, severity: "warn", message: `${f.message} — listed in the report` };
    }
    if (branch && sameAsBranch(root, branch, f.file)) {
      return { ...f, severity: "warn", message: `${f.message} — already on the team's default branch` };
    }
    return f;
  });
}

/** Some test runners report absolute paths; only the part inside the repository may leave this machine. */
function withRepoPaths(root: string, run: TestRun): TestRun {
  const inRepo = (file: string): string => {
    if (!isAbsolute(file)) return file;
    const rel = relative(root, file);
    return rel.startsWith("..") || isAbsolute(rel) ? basename(file) : toRepoPath(rel);
  };
  return { ...run, failed: run.failed.map((t) => (t.file === undefined ? t : { ...t, file: inRepo(t.file) })) };
}

const clip = (s: string): string => (s.length > MAX_EVIDENCE_TEXT ? `${s.slice(0, MAX_EVIDENCE_TEXT - 3)}...` : s);

/** Evidence text with anything secret withheld. The finding itself is always kept. */
const safe = (s: string): string => (scanSecrets(s).length > 0 ? WITHHELD : clip(s));

function evidenceFinding(f: Finding, globs: readonly string[]): DoneFinding {
  return {
    ruleId: f.ruleId,
    severity: f.severity,
    file: matchesNeverShare(f.file, globs) ? WITHHELD : safe(f.file),
    ...(f.line !== undefined && { line: f.line }),
    message: safe(f.message),
  };
}

function evidence(
  parts: { base?: string; filesChecked: number; findings: Finding[]; testRun?: TestRun; problems: string[] },
  globs: readonly string[],
): CheckOutcome {
  const ordered = [...parts.findings].sort((a, b) => Number(b.severity === "block") - Number(a.severity === "block"));
  const kept = ordered.slice(0, MAX_FINDINGS);
  const run = parts.testRun;
  return {
    check: {
      ...(parts.base !== undefined && { base: parts.base }),
      filesChecked: parts.filesChecked,
      findings: kept.map((f) => evidenceFinding(f, globs)),
      omitted: ordered.length - kept.length,
      ...(run && {
        testRun: {
          command: safe(run.command),
          total: run.total,
          skipped: run.skipped,
          failed: run.failed.length,
          failedNames: run.failed.slice(0, MAX_FAILED_NAMES).map((t) => safe(t.name)),
        },
      }),
      problems: parts.problems.map(safe),
    },
    hints: kept.map((f) => f.agentHint),
  };
}

/** Check a done report against the repository. Never throws: a failed check is reported as a problem. */
export async function runDoneCheck(
  projectDir: string,
  report: DoneClaims,
  opts: CheckOptions = {},
): Promise<CheckOutcome> {
  const globs = opts.neverShareGlobs ?? DEFAULT_NEVER_SHARE_GLOBS;
  const nothing = (problem: string): CheckOutcome =>
    evidence({ filesChecked: 0, findings: [], problems: [problem] }, globs);
  try {
    const root = repoRoot(projectDir);
    if (!root) return nothing("the project is not a git repository, so its changes can't be checked");
    const baseline = resolveBaseline(projectDir, root);
    if (!baseline) return nothing("the repository has no commits, so there is nothing to compare with");

    const problems: string[] = [];
    if (!baseline.recorded) {
      problems.push("the start of this work was not recorded, so only uncommitted changes were checked");
    }
    // Read the changes before the tests run: running them may write files.
    const changes = gitChangeSet(root, baseline.commit);

    let testRun: TestRun | undefined;
    try {
      const { tests } = loadCheckConfig(root, baseline.commit);
      if (tests) {
        const timeoutSeconds = Math.min(tests.timeoutSeconds, opts.maxTestSeconds ?? tests.timeoutSeconds);
        const outcome = await runTests(root, { ...tests, timeoutSeconds });
        if (outcome.ok) testRun = withRepoPaths(root, outcome.run);
        else problems.push(`the tests could not be re-run: ${outcome.reason}`);
      } else {
        problems.push(`the tests were not re-run: no test command in ${CONFIG_FILE} when this work began`);
      }
    } catch (err) {
      problems.push(`the tests were not re-run: ${err instanceof Error ? err.message : String(err)}`);
    }

    const claim = claimOf(report);
    const result = await verify(changes, undefined, { ...(claim && { claim }), ...(testRun && { testRun }) });
    const findings = [...soften(root, result.findings, report), ...unchangedFiles(report, changes)];
    return evidence(
      { base: baseline.commit, filesChecked: result.filesChecked, findings, testRun, problems },
      globs,
    );
  } catch (err) {
    // The detail may name local paths, so it goes to the agent and not to the hub.
    const failed = nothing("the done-check could not run on this machine");
    return { ...failed, hints: [`The done-check failed: ${err instanceof Error ? err.message : String(err)}`] };
  }
}
