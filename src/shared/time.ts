/** Wall-clock timestamp as an ISO 8601 string (millisecond precision, UTC). */
export function nowIso(): string {
  return new Date().toISOString();
}

/** Wall-clock milliseconds since the epoch. */
export function nowMs(): number {
  return Date.now();
}

/** Monotonic milliseconds, for measuring durations (never goes backwards). */
export function monotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}
