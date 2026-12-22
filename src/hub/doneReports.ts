import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import { appendAudit } from "./audit.ts";
import { openThread, recipientsForRole } from "./messaging.ts";
import { requireMayMessage } from "./policy.ts";
import { createLesson, type Lesson } from "./db/repo/lessons.ts";
import {
  insertDoneReport,
  reportsWithPendingLesson,
  type DoneReport,
  type DoneReportClaims,
} from "./db/repo/doneReports.ts";
import { parseDoneCheck, statusOf, type DoneCheck, type DoneFinding, type DoneStatus } from "../shared/donecheck.ts";
import { CountersignError } from "../shared/errors.ts";
import { isNonEmptyString, isString, requireFields, requireObject } from "../shared/schema.ts";

/**
 * Done reports (book sections 6.1, 9 Phase 8). An agent reports finished work together with
 * the evidence its connector gathered. The hub derives the status from that evidence, sends
 * the report to the lead's agents, and drafts a pending lesson when the evidence denies it.
 */

const MAX_ITEMS = 200;
/** Findings written out in the message and the lesson; the full evidence is stored with the report. */
const SHOWN_FINDINGS = 5;

function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.length > MAX_ITEMS || !value.every(isString)) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", `${what} must be a list of at most ${String(MAX_ITEMS)} texts`);
  }
  return value;
}

function parseClaims(body: Record<string, unknown>): DoneReportClaims {
  const tests = body["tests"];
  if (!Array.isArray(tests) || tests.length > MAX_ITEMS) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", `tests must be a list of at most ${String(MAX_ITEMS)} results`);
  }
  return {
    done: strings(body["done"], "done"),
    notDone: strings(body["notDone"], "notDone"),
    tests: tests.map((t) => {
      const { command, result } = requireObject(t, "test");
      if (!isString(command) || !isString(result)) {
        throw new CountersignError("COUNTERSIGN_E_SCHEMA", "each test needs a command and a result");
      }
      return { command, result };
    }),
    filesChanged: strings(body["filesChanged"], "filesChanged"),
  };
}

/** Longest finding line in the message and the lesson. */
const LINE_CHARS = 240;

function findingLine(f: DoneFinding): string {
  const line = `- ${f.file}${f.line === undefined ? "" : `:${String(f.line)}`}: ${f.message}`;
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 3)}...` : line;
}

function findingLines(findings: DoneFinding[], omitted: number): string[] {
  const more = findings.length - SHOWN_FINDINGS + omitted;
  return [...findings.slice(0, SHOWN_FINDINGS).map(findingLine), ...(more > 0 ? [`- and ${String(more)} more`] : [])];
}

function section(title: string, lines: string[]): string[] {
  return lines.length === 0 ? [] : ["", `${title}:`, ...lines];
}

/** The report as the lead's agents read it. The status line comes first and is the hub's own. */
function renderReport(summary: string, claims: DoneReportClaims, check: DoneCheck, status: DoneStatus): string {
  const run = check.testRun;
  const rerun = run
    ? [`- tests re-run: ${String(run.total - run.failed - run.skipped)} passed, ${String(run.failed)} failed, ${String(run.skipped)} skipped`]
    : [];
  const item = (s: string): string => `- ${s}`;
  return [
    `Done report: ${status}`,
    "",
    summary,
    ...section("Done", claims.done.map(item)),
    ...section("Not done", claims.notDone.map(item)),
    ...section("Tests, as reported", claims.tests.map((t) => `- ${t.command}: ${t.result}`)),
    ...section("Files changed, as reported", claims.filesChanged.map(item)),
    ...section("Done-check", [...rerun, ...findingLines(check.findings, check.omitted), ...check.problems.map(item)]),
  ].join("\n");
}

function lessonText(summary: string, check: DoneCheck): string {
  const short = summary.length > 200 ? `${summary.slice(0, 197)}...` : summary;
  const blocking = check.findings.filter((f) => f.severity === "block");
  return [`A done report was contradicted by the done-check. Reported: "${short}". Found:`, ...findingLines(blocking, 0)].join("\n");
}

const findingsKey = (r: DoneReport): string =>
  JSON.stringify(r.doneCheck.findings.filter((f) => f.severity === "block").map((f) => [f.ruleId, f.file, f.message]));

/** Store a done report and send it to the lead's agents. */
export function reportDone(db: Db, ctx: AuthContext, input: unknown): { report: DoneReport; lesson?: Lesson } {
  requireMayMessage(db, ctx, "lead", "done.report");
  const body = requireFields(input, ["summary", "done", "notDone", "tests", "filesChanged", "doneCheck"], "done report");
  const summary = body["summary"];
  if (!isNonEmptyString(summary) || summary.trim().length === 0) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", "a done report needs a summary");
  }
  const claims = parseClaims(body);
  const doneCheck = parseDoneCheck(body["doneCheck"]);
  const status = statusOf(doneCheck);

  const run = db.transaction((): { report: DoneReport; lesson?: Lesson } => {
    const { threadId } = openThread(
      db,
      ctx,
      {
        kind: "done_report",
        toRole: "lead",
        subject: `Done report: ${summary.split("\n")[0]!.slice(0, 80)}`,
        body: renderReport(summary, claims, doneCheck, status),
        gateReport: body["gateReport"],
      },
      recipientsForRole(db, ctx.projectId, "lead", ctx.agentId),
      "message.done_report",
    );
    const waiting = status === "contradicted" ? reportsWithPendingLesson(db, ctx.agentId) : [];
    const report = insertDoneReport(db, { threadId, agentId: ctx.agentId, summary, claims, doneCheck, status });
    appendAudit(db, {
      projectId: ctx.projectId,
      actor: ctx.agentId,
      action: "done.report",
      target: report.id,
      detail: { threadId, status },
    });
    // The same contradiction reported again adds nothing for the lead to decide.
    if (status !== "contradicted" || waiting.some((r) => findingsKey(r) === findingsKey(report))) return { report };
    const lesson = createLesson(
      db,
      {
        projectId: ctx.projectId,
        threadId,
        sourceKind: "contradicted_done",
        sourceId: report.id,
        text: lessonText(summary, doneCheck),
      },
      ctx.agentId,
    );
    return { report, lesson };
  });
  return run.immediate();
}
