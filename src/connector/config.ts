import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { chooseBackend, type KeychainBackend } from "./keychain.ts";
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

/** The OS keychain entry for a project's hub token, or undefined on a machine without a keychain. */
export function tokenKeychain(projectDir: string): KeychainBackend | undefined {
  const id = createHash("sha256").update(resolve(projectDir)).digest("hex").slice(0, 16);
  const backend = chooseBackend("", undefined, undefined, `hub-token-${id}`);
  return backend.name === "file" ? undefined : backend;
}

/** Store the token and read it back: a locked or missing keychain service can fail quietly. */
function storedIn(keychain: KeychainBackend | undefined, token: string): boolean {
  try {
    keychain?.store(token);
    return keychain?.load() === token;
  } catch {
    return false;
  }
}

/**
 * Persist connector config for a project: the hub URL in `config.json`, and the bearer
 * token in `keychain` or, without one, in a separate `token` file with owner-only permissions
 * (the token never goes into a Claude settings file or any committed file).
 */
export function saveConfig(projectDir: string, cfg: ConnectorConfig, keychain?: KeychainBackend): void {
  const dir = join(projectDir, CONNECTOR_DIR);
  mkdirSync(dir, { recursive: true });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort; some filesystems ignore the mode */
  }
  const inKeychain = storedIn(keychain, cfg.token);
  writeFileSync(join(dir, ".gitignore"), "*\n"); // the token stays out of git whatever the project's rules
  writeFileSync(join(dir, "config.json"), `${JSON.stringify({ hubUrl: cfg.hubUrl, tokenInKeychain: inKeychain || undefined, cohort: cfg.cohort }, null, 2)}\n`);
  const tokenPath = join(dir, "token");
  if (inKeychain) {
    rmSync(tokenPath, { force: true });
    return;
  }
  writeFileSync(tokenPath, cfg.token, { mode: 0o600 });
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    /* best effort */
  }
}

/** Load connector config from a project's `.countersign` directory. */
export function loadConfig(projectDir: string, keychain = tokenKeychain): ConnectorConfig {
  const dir = join(projectDir, CONNECTOR_DIR);
  const cfgPath = join(dir, "config.json");
  const tokenPath = join(dir, "token");
  if (!existsSync(cfgPath)) {
    throw new CountersignError(
      "COUNTERSIGN_E_CONFIG",
      `not connected: no ${CONNECTOR_DIR}/ config in ${projectDir}`,
    );
  }
  const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as {
    hubUrl?: string;
    tokenInKeychain?: boolean;
    cohort?: CohortSettings;
  };
  const token = parsed.tokenInKeychain
    ? (keychain(projectDir)?.load() ?? "")
    : existsSync(tokenPath) ? readFileSync(tokenPath, "utf8").trim() : "";
  if (parsed.tokenInKeychain && token === "") {
    throw new CountersignError(
      "COUNTERSIGN_E_CONFIG",
      "this machine's keychain did not give the hub token; unlock it, or run `countersign connect` again with --token-file",
    );
  }
  if (!parsed.hubUrl || token.length === 0) {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", "incomplete connector config");
  }
  return { hubUrl: parsed.hubUrl, token, ...(parsed.cohort ? { cohort: parsed.cohort } : {}) };
}

export function isConnected(projectDir: string): boolean {
  return existsSync(join(projectDir, CONNECTOR_DIR, "config.json"));
}
