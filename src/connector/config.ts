import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { CountersignError } from "../shared/errors.ts";

export interface ConnectorConfig {
  hubUrl: string;
  token: string;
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
  writeFileSync(join(dir, "config.json"), `${JSON.stringify({ hubUrl: cfg.hubUrl }, null, 2)}\n`);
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
  const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as { hubUrl?: string };
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!parsed.hubUrl || token.length === 0) {
    throw new CountersignError("COUNTERSIGN_E_CONFIG", "incomplete connector config");
  }
  return { hubUrl: parsed.hubUrl, token };
}

export function isConnected(projectDir: string): boolean {
  return existsSync(join(projectDir, CONNECTOR_DIR, "config.json"));
}
