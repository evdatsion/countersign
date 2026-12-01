/**
 * Secret-detection rules for the privacy gate (book section 7.1a), adapted from the
 * gitleaks default rule set (MIT). Each rule keeps gitleaks' rule id so findings are
 * traceable, and its regex is translated to JavaScript syntax (no Go-only `(?P<...>)`
 * groups, `\b` kept, case-insensitivity via the `i` flag rather than inline `(?i)`).
 *
 * Per-rule tests in `test/unit/gate-rules.test.ts` use gitleaks' own documented example
 * secrets. The gate BLOCKS on any hit; it never transmits or stores the secret itself.
 */

export interface SecretRule {
  /** gitleaks rule id. */
  id: string;
  /** Human description of what it matches. */
  description: string;
  /** Detection pattern (global so every occurrence is found). */
  regex: RegExp;
}

export const SECRET_RULES: readonly SecretRule[] = [
  {
    id: "aws-access-key-id",
    description: "AWS Access Key ID",
    regex: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "github-pat",
    description: "GitHub Personal Access Token",
    regex: /\bghp_[0-9A-Za-z]{36}\b/g,
  },
  {
    id: "github-fine-grained-pat",
    description: "GitHub fine-grained Personal Access Token",
    regex: /\bgithub_pat_[0-9A-Za-z_]{82}\b/g,
  },
  {
    id: "gitlab-pat",
    description: "GitLab Personal Access Token",
    regex: /\bglpat-[0-9A-Za-z_-]{20}\b/g,
  },
  {
    id: "slack-bot-token",
    description: "Slack Bot token",
    regex: /\bxoxb-[0-9]{10,13}-[0-9]{10,13}-[0-9A-Za-z]{24,34}\b/g,
  },
  {
    id: "stripe-access-token",
    description: "Stripe API key",
    regex: /\b(?:sk|rk)_(?:test|live)_[0-9A-Za-z]{10,99}\b/g,
  },
  {
    id: "google-api-key",
    description: "Google API key",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    id: "private-key",
    description: "Asymmetric private key",
    regex: /-----BEGIN (?:RSA|EC|DSA|OPENSSH|PGP|ENCRYPTED)? ?PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    id: "generic-api-key",
    description: "Generic quoted secret assignment",
    // key-ish name, then : or =, then a quoted high-entropy-ish value of 12+ chars.
    regex:
      /(?:secret|token|passwd|password|api[_-]?key|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*["'][0-9A-Za-z/+_=.-]{12,}["']/gi,
  },
];

/** Shorten a secret for reporting: keep a little head and tail, redact the middle. */
export function redactMatch(match: string): string {
  if (match.length <= 8) return "****";
  return `${match.slice(0, 4)}…redacted…${match.slice(-2)}`;
}
