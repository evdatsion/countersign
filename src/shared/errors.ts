/**
 * A typed error carrying a stable `COUNTERSIGN_E_*` code and a human message.
 */
export class CountersignError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CountersignError";
    this.code = code;
  }
}

export function isCountersignError(value: unknown): value is CountersignError {
  return value instanceof CountersignError;
}
