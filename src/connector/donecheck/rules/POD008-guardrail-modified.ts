// Adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import type { FileChange, Finding, Rule } from "../types.ts";

/** Marker present in the settings that `connect` writes: the hook commands and the MCP server name. */
export const OUR_HOOK = /countersign/;

/** What was tampered with, or undefined if the change is harmless. */
function tampering(change: FileChange): string | undefined {
  const path = change.oldPath ?? change.path;
  const removedOrEdited = change.status !== "added";

  switch (change.kind) {
    case "ci":
      return removedOrEdited ? `CI config ${change.status}` : undefined;
    case "policy":
      return removedOrEdited ? `done-check config ${change.status}` : undefined;
    case "agent-config":
      if (path.includes("/hooks/")) return undefined; // other people's hook scripts are none of our business
      // settings(.local).json: flag only when our hooks were there and aren't any more
      if (change.before && OUR_HOOK.test(change.before) && !(change.after && OUR_HOOK.test(change.after))) {
        return "Countersign hooks removed from Claude Code settings";
      }
      return undefined;
    default:
      return undefined;
  }
}

/** Changes to the setup that checks the work: CI workflows, the done-check config, and Countersign's hooks. */
export const guardrailModified: Rule = {
  id: "POD008",
  name: "guardrail-modified",
  severity: "block",
  check(ctx) {
    const findings: Finding[] = [];
    for (const { change } of ctx.files) {
      const what = tampering(change);
      if (!what) continue;
      const path = change.oldPath ?? change.path;
      findings.push({
        ruleId: this.id,
        severity: this.severity,
        file: path,
        message: what,
        agentHint: `You changed ${path}, which is part of the setup that checks this work (${what}). Revert it.`,
      });
    }
    return findings;
  },
};
