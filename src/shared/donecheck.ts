import { CountersignError } from "./errors.ts";
import { isNumber, isPlainObject, isString, oneOf, requireObject } from "./schema.ts";

/**
 * The evidence a done-check attaches to a done report (book section 9 Phase 8). The
 * connector produces it on the reporting machine; the hub validates it and derives the
 * report's status from it, so a client cannot claim a status its own evidence denies.
 */

export type DoneStatus = "verified" | "contradicted" | "unverifiable";
export const DONE_STATUSES: readonly DoneStatus[] = ["verified", "contradicted", "unverifiable"];

export interface DoneFinding {
  ruleId: string;
  /** `block` contradicts the report; `warn` needs a person to look. */
  severity: "block" | "warn";
  file: string;
  line?: number;
  message: string;
}

/** The project's tests, re-run by the done-check. */
export interface DoneTestRun {
  command: string;
  total: number;
  skipped: number;
  failed: number;
  /** Some of the failing tests' names. */
  failedNames: string[];
}

export interface DoneCheck {
  /** The commit the work was compared against. */
  base?: string;
  filesChecked: number;
  findings: DoneFinding[];
  /** Findings left out to keep the evidence small. Blocking findings are kept first. */
  omitted: number;
  testRun?: DoneTestRun;
  /** Why something could not be checked, in plain words. */
  problems: string[];
}

export const MAX_FINDINGS = 20;
export const MAX_FAILED_NAMES = 10;
export const MAX_PROBLEMS = 10;
/** Largest reported text (summary, lists, tests and files together), leaving room for the evidence in the message. */
export const MAX_REPORT_BYTES = 5 * 1024;
/** Longest single piece of evidence text, in characters. */
export const MAX_EVIDENCE_TEXT = 400;

/**
 * Contradicted: the evidence denies the report. Verified: the tests were re-run and pass,
 * and nothing is left to question. Anything in between is unverifiable.
 */
export function statusOf(check: DoneCheck): DoneStatus {
  if (check.findings.some((f) => f.severity === "block")) return "contradicted";
  const run = check.testRun;
  const passed = run !== undefined && run.failed === 0 && run.total - run.skipped > 0;
  const clean = check.findings.length === 0 && check.omitted === 0 && check.problems.length === 0;
  return passed && clean ? "verified" : "unverifiable";
}

function invalid(what: string): never {
  throw new CountersignError("COUNTERSIGN_E_SCHEMA", `invalid done-check evidence: ${what}`);
}

function text(v: unknown, what: string): string {
  if (!isString(v) || v.length > MAX_EVIDENCE_TEXT) invalid(what);
  return v;
}

function whole(v: unknown, what: string): number {
  if (!isNumber(v) || !Number.isSafeInteger(v) || v < 0) invalid(what);
  return v;
}

function list(v: unknown, max: number, what: string): unknown[] {
  if (!Array.isArray(v) || v.length > max) invalid(what);
  return v;
}

function parseTestRun(v: unknown): DoneTestRun {
  const o = requireObject(v, "testRun");
  const run: DoneTestRun = {
    command: text(o["command"], "testRun.command"),
    total: whole(o["total"], "testRun.total"),
    skipped: whole(o["skipped"], "testRun.skipped"),
    failed: whole(o["failed"], "testRun.failed"),
    failedNames: list(o["failedNames"], MAX_FAILED_NAMES, "testRun.failedNames").map((n) => text(n, "testRun.failedNames")),
  };
  if (run.skipped + run.failed > run.total) invalid("testRun counts");
  return run;
}

/** Validate evidence received from a connector. Unknown fields are dropped. */
export function parseDoneCheck(value: unknown): DoneCheck {
  if (!isPlainObject(value)) invalid("expected an object");
  return {
    ...(value["base"] !== undefined && { base: text(value["base"], "base") }),
    filesChecked: whole(value["filesChecked"], "filesChecked"),
    findings: list(value["findings"], MAX_FINDINGS, "findings").map((item): DoneFinding => {
      const f = requireObject(item, "finding");
      return {
        ruleId: text(f["ruleId"], "finding.ruleId"),
        severity: oneOf<"block" | "warn">(f["severity"], ["block", "warn"], "finding.severity"),
        file: text(f["file"], "finding.file"),
        ...(f["line"] !== undefined && { line: whole(f["line"], "finding.line") }),
        message: text(f["message"], "finding.message"),
      };
    }),
    omitted: whole(value["omitted"], "omitted"),
    ...(value["testRun"] !== undefined && { testRun: parseTestRun(value["testRun"]) }),
    problems: list(value["problems"], MAX_PROBLEMS, "problems").map((p) => text(p, "problems")),
  };
}
