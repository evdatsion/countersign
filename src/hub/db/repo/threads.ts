import type { Db } from "../open.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import { CountersignError } from "../../../shared/errors.ts";

export type ThreadState = "open" | "waiting" | "answered" | "escalated" | "closed";

export interface Thread {
  id: string;
  projectId: string;
  kind: string;
  subject: string | null;
  state: ThreadState;
  createdBy: string;
  createdAt: string;
  /** When a person archived it; null while it is in the normal list. */
  archivedAt: string | null;
}

interface ThreadRow {
  id: string;
  project_id: string;
  kind: string;
  subject: string | null;
  state: ThreadState;
  created_by: string;
  created_at: string;
  archived_at: string | null;
}

export interface NewThread {
  projectId: string;
  kind: string;
  subject?: string | null;
  createdBy: string;
}

export function createThread(db: Db, input: NewThread): Thread {
  const id = newId("thr");
  const createdAt = nowIso();
  const subject = input.subject ?? null;
  db.prepare(
    "INSERT INTO threads (id, project_id, kind, subject, state, created_by, created_at) VALUES (?, ?, ?, ?, 'open', ?, ?)",
  ).run(id, input.projectId, input.kind, subject, input.createdBy, createdAt);
  return { id, projectId: input.projectId, kind: input.kind, subject, state: "open", createdBy: input.createdBy, createdAt, archivedAt: null };
}

function map(r: ThreadRow): Thread {
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    subject: r.subject,
    state: r.state,
    createdBy: r.created_by,
    createdAt: r.created_at,
    archivedAt: r.archived_at,
  };
}

export function getThread(db: Db, id: string): Thread | undefined {
  const r = db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as ThreadRow | undefined;
  return r ? map(r) : undefined;
}

/** Load a thread of this project, or throw `COUNTERSIGN_E_NOTFOUND`. */
export function requireThread(db: Db, projectId: string, id: string): Thread {
  const thread = getThread(db, id);
  if (!thread || thread.projectId !== projectId) {
    throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "thread not found");
  }
  return thread;
}

/** Record what happened in a thread. New activity also takes it out of the archive, so nobody misses it. */
export function setThreadState(db: Db, id: string, state: ThreadState): void {
  db.prepare("UPDATE threads SET state = ?, archived_at = NULL WHERE id = ?").run(state, id);
}
