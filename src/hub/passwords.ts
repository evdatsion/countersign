import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { CountersignError } from "../shared/errors.ts";

/** scrypt cost parameters (book section 7.7). Stored with each hash so they can be raised later. */
const N = 16384;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const MAXMEM = 64 * 1024 * 1024;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

/** Reject passwords that are too short or too long to hash safely. */
export function requirePasswordRules(password: string): void {
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new CountersignError(
      "COUNTERSIGN_E_SCHEMA",
      `password must be at least ${String(PASSWORD_MIN_LENGTH)} characters`,
    );
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    throw new CountersignError(
      "COUNTERSIGN_E_SCHEMA",
      `password must be at most ${String(PASSWORD_MAX_LENGTH)} characters`,
    );
  }
}

/** Hash a password as `scrypt$N$r$p$salt$key` (base64url parts). */
export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_BYTES);
  const key = scryptSync(password, salt, KEY_LENGTH, { N, r: R, p: P, maxmem: MAXMEM });
  return ["scrypt", N, R, P, salt.toString("base64url"), key.toString("base64url")].join("$");
}

/** Check a password against a stored hash in constant time. Malformed hashes never match. */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltText, keyText] = parts;
  const cost = { N: Number(n), r: Number(r), p: Number(p), maxmem: MAXMEM };
  if (![cost.N, cost.r, cost.p].every((v) => Number.isInteger(v) && v > 0)) return false;
  const expected = Buffer.from(keyText ?? "", "base64url");
  if (expected.length === 0) return false;
  const actual = scryptSync(password, Buffer.from(saltText ?? "", "base64url"), expected.length, cost);
  return timingSafeEqual(actual, expected);
}

/** A fixed hash used to spend the same time on unknown logins as on real ones. */
export const DUMMY_HASH = hashPassword(randomBytes(18).toString("base64url"));
