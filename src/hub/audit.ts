import type { Db } from "./db/open.ts";
import { newId } from "../shared/ids.ts";
import { nowIso } from "../shared/time.ts";

export interface AuditInput {
  projectId: string;
  actor: string;
  action: string;
  target: string;
  detail?: unknown;
}

export interface AuditRow {
  id: string;
  projectId: string;
  actor: string;
  action: string;
  target: string;
  detail: unknown;
  at: string;
}

interface AuditDbRow {
  id: string;
  project_id: string;
  actor: string;
  action: string;
  target: string;
  detail_json: string | null;
  at: string;
}

/** Append one line to the audit log. The log is never updated or deleted. */
export function appendAudit(db: Db, input: AuditInput): string {
  const id = newId("aud");
  db.prepare(
    "INSERT INTO audit (id, project_id, actor, action, target, detail_json, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    input.projectId,
    input.actor,
    input.action,
    input.target,
    JSON.stringify(input.detail ?? null),
    nowIso(),
  );
  return id;
}

/** Read a project's audit lines in append order. */
export function readAudit(db: Db, projectId: string): AuditRow[] {
  const rows = db
    .prepare("SELECT * FROM audit WHERE project_id = ? ORDER BY rowid ASC")
    .all(projectId) as AuditDbRow[];
  return rows.map((r) => ({
    id: r.id,
    projectId: r.project_id,
    actor: r.actor,
    action: r.action,
    target: r.target,
    detail: r.detail_json === null ? null : JSON.parse(r.detail_json),
    at: r.at,
  }));
}
