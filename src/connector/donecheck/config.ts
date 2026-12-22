// Adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import { isAbsolute, normalize } from "node:path";
import { isPlainObject } from "../../shared/schema.ts";
import { git } from "./changeset/git.ts";

/** How to run the project's tests so the result can be read as JUnit XML. */
export interface TestsConfig {
  /** Shell command. `{junit}` is replaced with a path the done-check chooses for the JUnit XML report. */
  command: string;
  /** Where the command writes JUnit XML, relative to the repository root, when `{junit}` can't be used. */
  junitPath?: string;
  timeoutSeconds: number;
}

export interface DoneCheckConfig {
  tests?: TestsConfig;
}

/** Committed at the repository root, so the whole team shares one definition of "the tests pass". */
export const CONFIG_FILE = "countersign.config.json";
export const DEFAULT_TEST_TIMEOUT = 300;
export const MAX_TEST_TIMEOUT = 540;

/** Parse and validate the config. Throws with a readable message when it's invalid. Unknown keys are ignored. */
export function parseConfig(text: string): DoneCheckConfig {
  const raw: unknown = JSON.parse(text);
  if (!isPlainObject(raw)) throw new Error("expected an object at the top level");
  if (raw["tests"] === undefined) return {};
  if (!isPlainObject(raw["tests"])) throw new Error("tests: expected an object");

  const { command, junitPath, timeoutSeconds = DEFAULT_TEST_TIMEOUT } = raw["tests"];
  if (typeof command !== "string" || !command.trim()) throw new Error("tests.command: expected a command");
  if (junitPath !== undefined) {
    if (typeof junitPath !== "string" || !junitPath.trim()) throw new Error("tests.junitPath: expected a path");
    // The report file is deleted before each run, so it must not point outside the repository.
    if (isAbsolute(junitPath) || /^\.\.([\\/]|$)/.test(normalize(junitPath))) {
      throw new Error("tests.junitPath: expected a path inside the repository");
    }
  }
  if (!command.includes("{junit}") && junitPath === undefined) {
    throw new Error("tests: put {junit} in the command where the JUnit XML report should go, or set junitPath");
  }
  if (typeof timeoutSeconds !== "number" || !(timeoutSeconds > 0 && timeoutSeconds <= MAX_TEST_TIMEOUT)) {
    throw new Error(`tests.timeoutSeconds: expected a number of seconds up to ${String(MAX_TEST_TIMEOUT)}`);
  }
  return { tests: { command, timeoutSeconds, ...(junitPath !== undefined && { junitPath }) } };
}

/**
 * The config as it is in `base`, never the working tree: an agent can't weaken its own checks
 * (editing the file is reported as a finding). No file means no config.
 */
export function loadCheckConfig(root: string, base: string): DoneCheckConfig {
  let text: string;
  try {
    text = git(root, ["show", `${base}:${CONFIG_FILE}`]);
  } catch {
    return {}; // not in base
  }
  try {
    return parseConfig(text);
  } catch (err) {
    throw new Error(`${CONFIG_FILE}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}
