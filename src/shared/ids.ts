import { randomBytes, randomUUID } from "node:crypto";
import { CountersignError } from "./errors.ts";

const PREFIX_RE = /^[a-z]{1,8}$/;

/**
 * A short, prefixed id such as `msg-1a2b3c...`. The prefix names the kind of
 * record (`msg`, `thr`, `aud`, ...) and is restricted to short lowercase ascii.
 */
export function newId(prefix: string): string {
  if (!PREFIX_RE.test(prefix)) {
    throw new CountersignError(
      "COUNTERSIGN_E_ID_PREFIX",
      `invalid id prefix: ${JSON.stringify(prefix)} (expected 1-8 lowercase letters)`,
    );
  }
  return `${prefix}-${randomBytes(9).toString("hex")}`;
}

export function newUuid(): string {
  return randomUUID();
}
