import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONNECTOR_DIR } from "../config.ts";
import { isPlainObject, isString } from "../../shared/schema.ts";

/**
 * What this machine has tried to send to Cohort (book section 3.5, "proposed at most once").
 * An entry is written before the call and updated before the hub is told, so a crash at any
 * point leaves enough behind to find out what happened instead of proposing again.
 */
export interface JournalEntry {
  lessonId: string;
  /** The hub's claim token while the hub still waits for an outcome. */
  claimToken?: string;
  /** Every Cohort record id this lesson was ever proposed under. */
  recordIds: string[];
  /** The result, once known, until the hub has it. */
  outcome?: Outcome;
}

export interface Outcome {
  result: "proposed" | "failed";
  detail: string;
  /** True when Cohort may have saved the record although we could not confirm it. */
  unclear?: boolean;
}

const LESSON_ID = /^les-[A-Za-z0-9]{1,80}$/;
/** A lock this old is left over, even if its process number is in use again. */
const LOCK_MAX_AGE_MS = 15 * 60_000;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only checks
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseEntry(raw: string): JournalEntry | undefined {
  try {
    const v: unknown = JSON.parse(raw);
    if (!isPlainObject(v) || !isString(v["lessonId"]) || !Array.isArray(v["recordIds"])) return undefined;
    return v as unknown as JournalEntry;
  } catch {
    return undefined;
  }
}

export class Journal {
  readonly #dir: string;
  readonly #lock: string;

  constructor(projectDir: string) {
    this.#dir = join(projectDir, CONNECTOR_DIR, "proposals");
    this.#lock = join(this.#dir, "lock");
  }

  #path(lessonId: string): string {
    if (!LESSON_ID.test(lessonId)) throw new Error("not a lesson id"); // it becomes a file name
    return join(this.#dir, `${lessonId}.json`);
  }

  read(lessonId: string): JournalEntry | undefined {
    const path = this.#path(lessonId);
    try {
      return parseEntry(readFileSync(path, "utf8"));
    } catch {
      return undefined;
    }
  }

  write(entry: JournalEntry): void {
    const path = this.#path(entry.lessonId);
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    writeFileSync(`${path}.tmp`, `${JSON.stringify(entry)}\n`, { mode: 0o600, flush: true });
    renameSync(`${path}.tmp`, path); // never a half-written entry
  }

  remove(lessonId: string): void {
    rmSync(this.#path(lessonId), { force: true });
  }

  /** Entries whose outcome the hub has not been told yet. */
  open(): JournalEntry[] {
    let names: string[];
    try {
      names = readdirSync(this.#dir);
    } catch {
      return [];
    }
    return names
      .filter((n) => n.endsWith(".json") && LESSON_ID.test(n.slice(0, -5)))
      .map((n) => this.read(n.slice(0, -5)))
      .filter((e): e is JournalEntry => e?.claimToken !== undefined);
  }

  /** Become the only proposer for this project, or return undefined when one is running. */
  lock(): { touch: () => void; release: () => void } | undefined {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    if (!this.#take()) {
      if (!this.#leftOver()) return undefined;
      rmSync(this.#lock, { force: true });
      if (!this.#take()) return undefined;
    }
    return {
      touch: () => {
        const now = new Date();
        utimesSync(this.#lock, now, now);
      },
      release: () => rmSync(this.#lock, { force: true }),
    };
  }

  #take(): boolean {
    try {
      const fd = openSync(this.#lock, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  }

  #leftOver(): boolean {
    try {
      const age = Date.now() - statSync(this.#lock).mtimeMs;
      const pid = Number(readFileSync(this.#lock, "utf8"));
      if (!Number.isInteger(pid) || pid <= 0) return age > 5_000; // may be mid-write
      return age > LOCK_MAX_AGE_MS || !processAlive(pid);
    } catch {
      return true; // released just now
    }
  }
}
