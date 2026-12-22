import { scanSecrets, type SecretFinding } from "./scanner.ts";
import { matchesNeverShare, DEFAULT_NEVER_SHARE_GLOBS } from "./globs.ts";

/**
 * The privacy gate (book section 7). It runs on the sending machine, before anything
 * reaches the hub: it scans for secrets, blocks never-share paths, caps size, trims code
 * excerpts, optionally asks a human to confirm, and records a gate report. The hub only
 * ever sees content the gate allowed, so a secret can never reach it.
 */

/** A code reference carried with a message (book section 6.1). */
export interface Ref {
  path: string;
  commit?: string;
  lines?: [number, number];
  note?: string;
  /** An optional short excerpt; whole files are never sent. */
  excerpt?: string;
}

export interface GateConfig {
  /** Paths matching any of these are never shared. */
  neverShareGlobs?: readonly string[];
  /** Max lines of any single excerpt (book 7.1c). */
  excerptLineLimit?: number;
  /** Max bytes of message text after the gate (book 5.3). */
  maxBytes?: number;
  /** Optional human confirm-before-send (book 7.1e). Return false to block. */
  confirmBeforeSend?: (preview: { text: string; refs: Ref[] }) => boolean;
}

export const DEFAULT_EXCERPT_LINE_LIMIT = 20;
/** Also cuts code with very long lines, such as a minified file. */
export const EXCERPT_CHAR_LIMIT = 2000;
export const DEFAULT_MAX_BYTES = 8 * 1024;

/** A record of what the gate checked and removed. It never contains a secret. */
export interface GateReport {
  ok: boolean;
  checkedBytes: number;
  secrets: SecretFinding[];
  oversizedBytes?: number;
  blockedPaths: string[];
  trimmedExcerpts: string[];
  confirmRejected?: boolean;
}

export interface GateOutcome {
  allowed: boolean;
  reason?: string;
  /** The text to send (unchanged; the gate blocks rather than rewriting message bodies). */
  text: string;
  /** The refs to send, with over-long excerpts trimmed. */
  refs: Ref[];
  report: GateReport;
}

/** Trim an excerpt to at most `limit` lines and {@link EXCERPT_CHAR_LIMIT} characters, noting whether it was trimmed. */
function trimExcerpt(excerpt: string, limit: number): { text: string; trimmed: boolean } {
  const lines = excerpt.split("\n");
  const kept = lines.slice(0, limit).join("\n");
  if (lines.length <= limit && kept.length <= EXCERPT_CHAR_LIMIT) return { text: excerpt, trimmed: false };
  const more = lines.length > limit ? `${String(lines.length - limit)} more lines` : "cut";
  return { text: `${kept.slice(0, EXCERPT_CHAR_LIMIT)}\n… (${more}; send a reference)`, trimmed: true };
}

/**
 * Run the gate over outgoing text, refs and any `extra` strings sent alongside them. Returns whether the send is allowed, the
 * (possibly excerpt-trimmed) payload, and a gate report to store with the message.
 */
export function runGate(
  text: string,
  refs: Ref[] = [],
  config: GateConfig = {},
  extra: readonly string[] = [],
): GateOutcome {
  const globs = config.neverShareGlobs ?? DEFAULT_NEVER_SHARE_GLOBS;
  const excerptLimit = config.excerptLineLimit ?? DEFAULT_EXCERPT_LINE_LIMIT;
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES;

  // Scan everything that would leave the machine: the text, each ref's path, commit, note
  // and excerpt, and any other strings the caller sends (subject, Cohort ids).
  const scanTarget = [
    text,
    ...extra,
    ...refs.map((r) => [r.path, r.commit ?? "", r.note ?? "", r.excerpt ?? ""].join("\n")),
  ].join("\n");
  const secrets = scanSecrets(scanTarget);

  const blockedPaths = refs.filter((r) => matchesNeverShare(r.path, globs)).map((r) => r.path);

  // Notes count too, or they would be a way around the cap.
  const checkedBytes = Buffer.byteLength([text, ...refs.map((r) => r.note ?? "")].join(""), "utf8");
  const oversized = checkedBytes > maxBytes;

  const trimmedExcerpts: string[] = [];
  const outRefs: Ref[] = refs.map((r) => {
    if (r.excerpt === undefined) return r;
    const { text: ex, trimmed } = trimExcerpt(r.excerpt, excerptLimit);
    if (trimmed) trimmedExcerpts.push(r.path);
    return { ...r, excerpt: ex };
  });

  const reasons: string[] = [];
  if (secrets.length > 0) {
    reasons.push(
      `secret detected (${secrets.map((s) => s.ruleId).join(", ")}); redacted: ${secrets.map((s) => s.redacted).join(", ")}`,
    );
  }
  if (blockedPaths.length > 0) reasons.push(`never-share path(s): ${blockedPaths.join(", ")}`);
  if (oversized) reasons.push(`text is ${String(checkedBytes)} bytes (max ${String(maxBytes)}); send a reference`);

  let confirmRejected = false;
  // Only ask a human once the automated checks passed (don't prompt on a doomed send).
  if (reasons.length === 0 && config.confirmBeforeSend) {
    if (!config.confirmBeforeSend({ text, refs: outRefs })) {
      confirmRejected = true;
      reasons.push("sender declined to confirm the message");
    }
  }

  const allowed = reasons.length === 0;
  const report: GateReport = {
    ok: allowed,
    checkedBytes,
    secrets,
    blockedPaths,
    trimmedExcerpts,
    ...(oversized ? { oversizedBytes: checkedBytes } : {}),
    ...(confirmRejected ? { confirmRejected: true } : {}),
  };
  return { allowed, reason: allowed ? undefined : reasons.join("; "), text, refs: outRefs, report };
}
