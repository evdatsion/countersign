import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { CountersignError } from "../shared/errors.ts";

export interface ConnectorConfig {
  hubUrl: string;
  token: string;
  /** This machine's Cohort, when the project uses it. */
  cohort?: CohortSettings;
}

/** How to reach the person's own Cohort, as saved by `connect`. */
export interface CohortSettings {
  command: string;
  args: string[];
  vaultDir: string;
  agentId: string;
  agentModel?: string;
  /** The Cohort policy class for lessons; without one Cohort never saves by itself. */
  lessonClass?: string;
}

/**
 * The hub's address, checked: the token travels with every request, so plain HTTP is
 * allowed only to this machine (book section 7.2).
 */
export function checkHubUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", `not a web address: ${raw}`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", "the hub address must start with https:// (http:// works only for a hub on this machine)");
  }
  if (url.username || url.password) {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", "the hub address must not contain a user name or password");
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** The project-local directory that holds connector state. */
export const CONNECTOR_DIR = ".countersign";

/**
 * Persist connector config for a project: the hub URL in `config.json` and the
 * bearer token in a separate `token` file with owner-only permissions (the
 * token never goes into a Claude settings file or any committed file).
 */
export function saveConfig(projectDir: string, cfg: ConnectorConfig): void {
  const dir = join(projectDir, CONNECTOR_DIR);
  mkdirSync(dir, { recursive: true });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort; some filesystems ignore the mode */
  }
  writeFileSync(join(dir, ".gitignore"), "*\n"); // the token stays out of git whatever the project's rules
  writeFileSync(join(dir, "config.json"), `${JSON.stringify({ hubUrl: cfg.hubUrl, cohort: cfg.cohort }, null, 2)}\n`);
  const tokenPath = join(dir, "token");
  writeFileSync(tokenPath, cfg.token, { mode: 0o600 });
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    /* best effort */
  }
}

/** Load connector config from a project's `.countersign` directory. */
export function loadConfig(projectDir: string): ConnectorConfig {
  const dir = join(projectDir, CONNECTOR_DIR);
  const cfgPath = join(dir, "config.json");
  const tokenPath = join(dir, "token");
  if (!existsSync(cfgPath) || !existsSync(tokenPath)) {
    throw new CountersignError(
      "COUNTERSIGN_E_CONFIG",
      `not connected: no ${CONNECTOR_DIR}/ config in ${projectDir}`,
    );
  }
  const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as { hubUrl?: string; cohort?: CohortSettings };
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!parsed.hubUrl || token.length === 0) {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", "incomplete connector config");
  }
  return { hubUrl: parsed.hubUrl, token, ...(parsed.cohort ? { cohort: parsed.cohort } : {}) };
}

export function isConnected(projectDir: string): boolean {
  return existsSync(join(projectDir, CONNECTOR_DIR, "config.json"));
}
