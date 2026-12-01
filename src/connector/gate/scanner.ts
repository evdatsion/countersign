import { SECRET_RULES, redactMatch } from "./rules.ts";

/** One secret the scanner found. The actual secret is never stored or sent — only this. */
export interface SecretFinding {
  ruleId: string;
  description: string;
  /** A redacted form of the match, safe to show the agent and store in the gate report. */
  redacted: string;
}

/**
 * Scan text for secrets using the gitleaks-derived rules (book section 7.1a). Returns one
 * finding per match, each redacted. The gate blocks the send on any finding.
 */
export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0; // the rule regexes are module-level and global; reset first
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(text)) !== null) {
      findings.push({ ruleId: rule.id, description: rule.description, redacted: redactMatch(m[0]) });
      if (m.index === rule.regex.lastIndex) rule.regex.lastIndex++; // guard zero-width matches
    }
  }
  return findings;
}
