import type { Db } from "./db/open.ts";
import { appendAudit } from "./audit.ts";
import { requireThread, type Thread } from "./db/repo/threads.ts";
import { nowIso } from "../shared/time.ts";
import { CountersignError } from "../shared/errors.ts";

/**
 * Exporting, archiving, deleting and expiring threads (book section 7.6). Deleting removes a thread's
 * content for good. The audit log stays, because it is append-only; it names threads and
 * people by id and never holds message text. A lesson already saved in Cohort stays there:
 * the hub has no way to reach Cohort.
 */

/** Everything that belongs to a thread, children before the rows they point at. */
const OWNED = ["messages", "escalations", "done_reports", "drafts", "lessons"] as const;

/** Lessons and work that still need someone, so the thread must not expire or be put away. */
const UNSETTLED = `
  EXISTS (SELECT 1 FROM escalations e WHERE e.thread_id = t.id AND e.state = 'open')
  OR EXISTS (SELECT 1 FROM drafts d WHERE d.thread_id = t.id AND d.state = 'pending')
  OR EXISTS (SELECT 1 FROM lessons l WHERE l.thread_id = t.id AND l.status IN ('pending', 'approved', 'claimed', 'failed'))`;

const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_RETENTION_DAYS = 3650;

export interface ThreadExport {
  format: "countersign-thread/1";
  exportedAt: string;
  thread: Thread;
  /** The stored rows by table, with JSON columns parsed. */
  [table: string]: unknown;
}

/** Every stored row of a thread. Claim tokens are left out: they are credentials, not content. */
export function exportThread(db: Db, projectId: string, threadId: string, actor: string): ThreadExport {
  const thread = requireThread(db, projectId, threadId);
  const rows = (table: string): unknown[] =>
    (db.prepare(`SELECT * FROM ${table} WHERE thread_id = ? ORDER BY rowid`).all(threadId) as Record<string, unknown>[]).map((row) =>
      Object.fromEntries(
        Object.entries(row)
          .filter(([key]) => key !== "claim_token")
          .map(([key, value]) =>
            key.endsWith("_json") ? [key.slice(0, -5), value === null ? null : (JSON.parse(String(value)) as unknown)] : [key, value],
          ),
      ),
    );
  const result: ThreadExport = { format: "countersign-thread/1", exportedAt: nowIso(), thread };
  for (const table of OWNED) result[table] = rows(table);
  appendAudit(db, { projectId, actor, action: "thread.export", target: threadId });
  return result;
}

function removeThread(db: Db, threadId: string): void {
  db.prepare("DELETE FROM deliveries WHERE message_id IN (SELECT id FROM messages WHERE thread_id = ?)").run(threadId);
  for (const table of OWNED) db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(threadId);
  db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
}

/** Drop deleted text from the write-ahead log too; the main file is overwritten by `secure_delete`. */
function flush(db: Db): void {
  db.pragma("wal_checkpoint(TRUNCATE)");
}

/** Delete one thread and everything in it. Refused while a lesson from it is on its way to Cohort. */
export function deleteThread(db: Db, projectId: string, threadId: string, actor: string): void {
  const run = db.transaction(() => {
    requireThread(db, projectId, threadId);
    if (db.prepare("SELECT 1 FROM lessons WHERE thread_id = ? AND status = 'claimed'").get(threadId) !== undefined) {
      throw new CountersignError("COUNTERSIGN_E_STATE", "a lesson from this thread is being sent to Cohort right now; try again in a few minutes");
    }
    removeThread(db, threadId);
    appendAudit(db, { projectId, actor, action: "thread.delete", target: threadId });
  });
  run.immediate();
  flush(db);
}

/** Move a thread to the archive or back. An archived thread stays until a person deletes it. */
export function setArchived(db: Db, projectId: string, threadId: string, archived: boolean, actor: string): void {
  const run = db.transaction(() => {
    const thread = requireThread(db, projectId, threadId);
    if ((thread.archivedAt !== null) === archived) return;
    if (archived && db.prepare(`SELECT 1 FROM threads t WHERE t.id = ? AND (${UNSETTLED})`).get(threadId) !== undefined) {
      throw new CountersignError("COUNTERSIGN_E_STATE", "this thread still has something for a person to decide; settle that first");
    }
    db.prepare("UPDATE threads SET archived_at = ? WHERE id = ?").run(archived ? nowIso() : null, threadId);
    appendAudit(db, { projectId, actor, action: archived ? "thread.archive" : "thread.unarchive", target: threadId });
  });
  run.immediate();
}

export function retentionDays(db: Db, projectId: string): number | null {
  const row = db.prepare("SELECT retention_days AS days FROM projects WHERE id = ?").get(projectId) as { days: number | null } | undefined;
  if (!row) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "project not found");
  return row.days;
}

/** Set how long threads are kept after their last message, or null to keep them. Takes effect at the next cleanup. */
export function setRetention(db: Db, projectId: string, days: number | null, actor: string): number | null {
  if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= MAX_RETENTION_DAYS)) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", `days must be a whole number from 1 to ${String(MAX_RETENTION_DAYS)}`);
  }
  retentionDays(db, projectId); // the project exists
  const run = db.transaction(() => {
    db.prepare("UPDATE projects SET retention_days = ? WHERE id = ?").run(days, projectId);
    appendAudit(db, { projectId, actor, action: "project.retention", target: projectId, detail: { days } });
  });
  run.immediate();
  return days;
}

/** Delete the threads past their project's retention time. Returns how many went. */
export function purgeExpired(db: Db, now = Date.now()): number {
  const projects = db.prepare("SELECT id, retention_days AS days FROM projects WHERE retention_days IS NOT NULL").all() as {
    id: string;
    days: number;
  }[];
  let removed = 0;
  for (const project of projects) {
    const cutoff = new Date(now - project.days * DAY_MS).toISOString();
    const run = db.transaction(() => {
      const expired = db
        .prepare(
          `SELECT t.id FROM threads t WHERE t.project_id = ? AND t.archived_at IS NULL AND t.created_at < ?
             AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id AND m.created_at >= ?)
             AND NOT (${UNSETTLED})`,
        )
        .all(project.id, cutoff, cutoff) as { id: string }[];
      for (const { id } of expired) {
        removeThread(db, id);
        appendAudit(db, { projectId: project.id, actor: "retention", action: "thread.expire", target: id, detail: { days: project.days } });
      }
      return expired.length;
    });
    removed += run.immediate();
  }
  if (removed > 0) flush(db);
  return removed;
}

const PURGE_EVERY_MS = 6 * 60 * 60 * 1000;

/** Clean up now and every few hours. Returns a function that stops it. */
export function startRetention(db: Db, log: (message: string) => void): () => void {
  const pass = (): void => {
    try {
      const n = purgeExpired(db);
      if (n > 0) log(`retention: deleted ${String(n)} expired thread(s)`);
    } catch (err) {
      log(`retention: ${err instanceof Error ? err.message : "failed"}`);
    }
  };
  pass();
  const timer = setInterval(pass, PURGE_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
