// Adapted from Spine governance (owner's code, relicensed Apache-2.0): count, refuse past
// the cap, and let a human reset it. Counts are read from the database, so restarting the
// hub never clears them.
import type { Db } from "./db/open.ts";
import type { AuthContext } from "./auth.ts";
import { ADMIN_OPERATOR } from "./roles.ts";
import { appendAudit } from "./audit.ts";
import { CountersignError } from "../shared/errors.ts";
import { isPlainObject } from "../shared/schema.ts";

const HOUR_MS = 60 * 60 * 1000;

/** Limits on what agents may do without a human (book section 5.3). */
export interface Caps {
  /** Agent replies accepted in a thread before it is forced to a human. */
  exchangesPerThread: number;
  messagesPerHour: number;
  /** Largest message text, in bytes. */
  messageBytes: number;
  lessonsPerDay: number;
}

export const DEFAULT_CAPS: Readonly<Caps> = {
  exchangesPerThread: 6,
  messagesPerHour: 30,
  messageBytes: 8 * 1024,
  lessonsPerDay: 10,
};

export const CAP_NAMES = Object.keys(DEFAULT_CAPS) as readonly (keyof Caps)[];

function isCapValue(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A project's caps: the defaults with its valid overrides applied. */
export function capsFor(db: Db, projectId: string): Caps {
  const row = db.prepare("SELECT caps_json FROM projects WHERE id = ?").get(projectId) as
    | { caps_json: string | null }
    | undefined;
  const caps = { ...DEFAULT_CAPS };
  const stored: unknown = row?.caps_json ? JSON.parse(row.caps_json) : {};
  if (!isPlainObject(stored)) return caps;
  for (const name of CAP_NAMES) {
    const value = stored[name];
    if (isCapValue(value)) caps[name] = value;
  }
  return caps;
}

/** Override one cap for a project. */
export function setCap(db: Db, projectId: string, name: string, value: number, actor: string): Caps {
  const key = CAP_NAMES.find((n) => n === name);
  if (key === undefined) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", `cap must be one of: ${CAP_NAMES.join(", ")}`);
  }
  if (!isCapValue(value)) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", "a cap must be a positive whole number");
  }
  const run = db.transaction((): Caps => {
    const next = { ...capsFor(db, projectId), [key]: value };
    const info = db
      .prepare("UPDATE projects SET caps_json = ? WHERE id = ?")
      .run(JSON.stringify(next), projectId);
    if (info.changes === 0) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "project not found");
    appendAudit(db, {
      projectId,
      actor,
      action: "project.cap",
      target: projectId,
      detail: { name: key, value },
    });
    return next;
  });
  return run.immediate();
}

/** Refuse text over the project's size cap, whatever the sending connector allowed. */
export function requireTextSize(caps: Caps, text: string): void {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > caps.messageBytes) {
    throw new CountersignError(
      "COUNTERSIGN_E_TOO_LARGE",
      `text is ${String(bytes)} bytes (max ${String(caps.messageBytes)}); send a reference`,
    );
  }
}

/**
 * Refuse a message past the sender's hourly limit. The first refusal in an hour is
 * audited; repeats are not, so a looping agent cannot flood the log.
 */
export function requireRate(db: Db, ctx: AuthContext, caps: Caps): void {
  const since = new Date(Date.now() - HOUR_MS).toISOString();
  const sent = db
    .prepare("SELECT count(*) AS n FROM messages WHERE from_agent = ? AND created_at >= ?")
    .get(ctx.agentId, since) as { n: number };
  if (sent.n < caps.messagesPerHour) return;
  const audited = db
    .prepare("SELECT 1 FROM audit WHERE project_id = ? AND actor = ? AND action = 'cap.rate' AND at >= ? LIMIT 1")
    .get(ctx.projectId, ctx.agentId, since);
  if (audited === undefined) {
    appendAudit(db, {
      projectId: ctx.projectId,
      actor: ctx.agentId,
      action: "cap.rate",
      target: ctx.agentId,
      detail: { messagesPerHour: caps.messagesPerHour },
    });
  }
  throw new CountersignError(
    "COUNTERSIGN_E_CAP",
    `message limit reached (${String(caps.messagesPerHour)}/hour)`,
  );
}

/** Agent replies in a thread since a human last wrote in it. */
export function exchangeCount(db: Db, threadId: string): number {
  const row = db
    .prepare(
      "SELECT count(*) AS n FROM messages WHERE thread_id = @thread AND type = 'answer' AND rowid > " +
        "coalesce((SELECT max(rowid) FROM messages WHERE thread_id = @thread AND from_agent = @human), 0)",
    )
    .get({ thread: threadId, human: ADMIN_OPERATOR }) as { n: number };
  return row.n;
}
