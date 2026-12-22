import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CountersignError } from "../../shared/errors.ts";
import { isPlainObject, isString } from "../../shared/schema.ts";
import { git } from "../donecheck/changeset/git.ts";
import { repoRoot, resolveBaseline } from "../donecheck/baseline.ts";
import { CONFIG_FILE } from "../donecheck/config.ts";
import type { GateConfig } from "./gate.ts";
import { DEFAULT_NEVER_SHARE_GLOBS } from "./globs.ts";

/** The project's own never-share paths from the text of its config file. Throws when they are invalid. */
export function parseNeverShare(text: string): string[] {
  const raw: unknown = JSON.parse(text);
  if (!isPlainObject(raw)) throw new Error("expected an object at the top level");
  const globs = raw["neverShare"] ?? [];
  if (!Array.isArray(globs) || !globs.every((g): g is string => isString(g) && g.trim() !== "")) {
    throw new Error("neverShare: expected a list of paths");
  }
  // A folder means everything in it; a leading slash means the repository root, where paths start anyway.
  return globs.map((g) => g.trim().replace(/^\.?\//, "").replace(/\/$/, "/**"));
}

/**
 * The default never-share paths plus the project's own. An entry counts if it is in the config
 * file now, in the last commit or at the start of the current work, so an agent can't share a
 * path by editing the file. An unreadable config stops the send: its paths would be unknown.
 */
export function neverShareFor(projectDir: string): readonly string[] {
  const root = repoRoot(projectDir);
  const file = join(root ?? projectDir, CONFIG_FILE);
  const globs = new Set(DEFAULT_NEVER_SHARE_GLOBS);
  try {
    if (existsSync(file)) for (const g of parseNeverShare(readFileSync(file, "utf8"))) globs.add(g);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new CountersignError("COUNTERSIGN_E_CONFIG", `${CONFIG_FILE}: ${why}. Nothing is sent until it is fixed`);
  }
  if (root) {
    for (const commit of new Set(["HEAD", resolveBaseline(projectDir, root)?.commit ?? "HEAD"])) {
      try {
        for (const g of parseNeverShare(git(root, ["show", `${commit}:${CONFIG_FILE}`]))) globs.add(g);
      } catch {
        // not in that commit, or it was invalid there and has been fixed since
      }
    }
  }
  return [...globs];
}

/** The privacy gate's settings for a project, read again for every send. */
export function projectGate(projectDir: string): GateConfig {
  return {
    get neverShareGlobs() {
      return neverShareFor(projectDir);
    },
  };
}
