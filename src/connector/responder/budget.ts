import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { isPlainObject, isNumber, isString } from "../../shared/schema.ts";

/**
 * The head responder's spending guard (book sections 3.4, 9 Phase 7). Two limits:
 * `perRunUsd` is handed to the model for a single question (the SDK stops the run if it is
 * exceeded), and `dailyUsd` caps the total across runs in one UTC day. The running day's
 * total is kept in a small owner-only ledger file so a restart of the responder does not
 * reset it. The hub never sees any of this; money stays on the lead's machine.
 */

export interface BudgetConfig {
  perRunUsd: number;
  dailyUsd: number;
}

export const DEFAULT_BUDGET: Readonly<BudgetConfig> = {
  perRunUsd: 0.5,
  dailyUsd: 5,
};

interface Ledger {
  day: string;
  spentUsd: number;
}

/** The UTC day a timestamp falls in, as YYYY-MM-DD. */
function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function readLedger(path: string): Ledger | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isPlainObject(parsed) && isString(parsed["day"]) && isNumber(parsed["spentUsd"])) {
      return { day: parsed["day"], spentUsd: parsed["spentUsd"] };
    }
  } catch {
    /* no ledger yet, or unreadable: treat as a fresh day */
  }
  return undefined;
}

function writeLedger(path: string, ledger: Ledger): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best effort on filesystems that ignore the mode */
  }
}

/**
 * A persistent per-UTC-day spend ledger. `clock` is injectable for tests; it defaults to
 * `Date.now`. The ledger rolls over automatically when the UTC day changes.
 */
export class Budget {
  readonly #path: string;
  readonly #config: BudgetConfig;
  readonly #clock: () => number;

  constructor(path: string, config: BudgetConfig = DEFAULT_BUDGET, clock: () => number = Date.now) {
    this.#path = path;
    this.#config = config;
    this.#clock = clock;
  }

  /** The most this run may spend: the per-run cap, clamped to what is left today. */
  perRunLimit(): number {
    return Math.max(0, Math.min(this.#config.perRunUsd, this.remainingToday()));
  }

  /** How much of today's budget is still available (never negative). */
  remainingToday(): number {
    const ledger = readLedger(this.#path);
    const today = utcDay(this.#clock());
    const spent = ledger && ledger.day === today ? ledger.spentUsd : 0;
    return Math.max(0, this.#config.dailyUsd - spent);
  }

  /** Whether another run may start at all today. */
  canSpend(): boolean {
    return this.remainingToday() > 0;
  }

  /** Record a run's cost against today's total, rolling the day over if needed. */
  charge(costUsd: number): void {
    const amount = isNumber(costUsd) && costUsd > 0 ? costUsd : 0;
    const today = utcDay(this.#clock());
    const ledger = readLedger(this.#path);
    const spent = ledger && ledger.day === today ? ledger.spentUsd : 0;
    writeLedger(this.#path, { day: today, spentUsd: spent + amount });
  }
}
