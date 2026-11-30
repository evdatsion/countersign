import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

export interface NewToken {
  /** The bearer token, shown to the agent once and never stored in the clear. */
  token: string;
  /** The hash stored on the hub. */
  hash: string;
}

/** Mint a new high-entropy bearer token and its stored hash. */
export function newToken(): NewToken {
  const token = `cs_${randomBytes(32).toString("base64url")}`;
  return { token, hash: hashToken(token) };
}

/**
 * Hash a token for storage and lookup. Tokens carry 256 bits of entropy, so a
 * fast one-way hash is sufficient (there is nothing to brute force).
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Constant-time comparison of two hex hashes. */
export function sameHash(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
