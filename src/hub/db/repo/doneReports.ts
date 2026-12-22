import type { Db } from "../open.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import type { DoneCheck, DoneStatus } from "../../../shared/donecheck.ts";

/** What the agent reported, apart from its summary. */
export interface DoneReportClaims {
  done: string[];
  notDone: string[];
  tests: { command: string; result: string }[];
  filesChanged: string[];
}

/** An agent's report that work is finished, with the evidence its status rests on (book section 4). */
export interface DoneReport {
  id: string;
  threadId: string;
  agentId: string;
  summary: string;
  claims: DoneReportClaims;
  doneCheck: DoneCheck;
  status: DoneStatus;
  createdAt: string;
}

interface Row {
  id: string;
  thread_id: string;
  agent_id: string;
  summary: string;
  claims_json: string;
  donecheck_json: string;
  status: DoneStatus;
  created_at: string;
}

function map(r: Row): DoneReport {
  return {
    id: r.id,
    threadId: r.thread_id,
    agentId: r.agent_id,
    summary: r.summary,
    claims: JSON.parse(r.claims_json) as DoneReportClaims,
    doneCheck: JSON.parse(r.donecheck_json) as DoneCheck,
    status: r.status,
    createdAt: r.created_at,
  };
}

export function insertDoneReport(db: Db, input: Omit<DoneReport, "id" | "createdAt">): DoneReport {
  const report: DoneReport = { ...input, id: newId("done"), createdAt: nowIso() };
  db.prepare(
    "INSERT INTO done_reports (id, thread_id, agent_id, summary, claims_json, donecheck_json, status, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    report.id,
    report.threadId,
    report.agentId,
    report.summary,
    JSON.stringify(report.claims),
    JSON.stringify(report.doneCheck),
    report.status,
    report.createdAt,
  );
  return report;
}

export function doneReportsInThread(db: Db, threadId: string): DoneReport[] {
  const rows = db.prepare("SELECT * FROM done_reports WHERE thread_id = ? ORDER BY rowid").all(threadId) as Row[];
  return rows.map(map);
}

/** A project's most recent done reports, newest first, optionally by status. */
export function listDoneReports(db: Db, projectId: string, status?: DoneStatus): DoneReport[] {
  const rows = db
    .prepare(
      "SELECT r.* FROM done_reports r JOIN threads t ON t.id = r.thread_id " +
        "WHERE t.project_id = @project AND (@status IS NULL OR r.status = @status) ORDER BY r.rowid DESC LIMIT 200",
    )
    .all({ project: projectId, status: status ?? null }) as Row[];
  return rows.map(map);
}

/** An agent's contradicted reports whose lesson still waits for a lead. */
export function reportsWithPendingLesson(db: Db, agentId: string): DoneReport[] {
  const rows = db
    .prepare(
      "SELECT r.* FROM done_reports r JOIN lessons l ON l.source_id = r.id " +
        "WHERE r.agent_id = ? AND l.source_kind = 'contradicted_done' AND l.status = 'pending'",
    )
    .all(agentId) as Row[];
  return rows.map(map);
}
