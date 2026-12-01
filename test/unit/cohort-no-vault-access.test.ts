import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { execPath } from "node:process";
import { createRequire } from "node:module";
import { CohortClient } from "../../src/connector/cohort/client.ts";

const FAKE = fileURLToPath(new URL("../fixtures/fake-cohort-mcp.mjs", import.meta.url));
const VAULT = "/synthetic/countersign-vault-spy";

// The CJS `fs` object has writable properties (unlike an ESM namespace), so we can wrap
// its readers for the duration of the test.
const require = createRequire(import.meta.url);
type AnyFn = (...a: unknown[]) => unknown;
const fsMod = require("node:fs") as Record<string, AnyFn> & { promises: Record<string, AnyFn> };

/**
 * Book sections 3.5 and 7.8: Countersign reaches Cohort only through cohort-mcp and never
 * opens the vault itself. This spy records every file path our process opens while the
 * Cohort client runs and asserts none is under the vault directory.
 */
test("the Cohort client never opens a vault file from our process", async () => {
  const opened: string[] = [];
  const record = (p: unknown): void => {
    if (typeof p === "string") opened.push(p);
    else if (p instanceof URL) opened.push(p.pathname);
    else if (Buffer.isBuffer(p)) opened.push(p.toString());
  };

  const names = ["readFileSync", "openSync", "createReadStream"] as const;
  const origSync: Record<string, AnyFn> = {};
  for (const n of names) {
    origSync[n] = fsMod[n]!;
    fsMod[n] = (p: unknown, ...rest: unknown[]) => {
      record(p);
      return origSync[n]!(p, ...rest);
    };
  }
  const origReadFile = fsMod.promises["readFile"]!;
  const origOpen = fsMod.promises["open"]!;
  fsMod.promises["readFile"] = (p: unknown, ...rest: unknown[]) => {
    record(p);
    return origReadFile(p, ...rest);
  };
  fsMod.promises["open"] = (p: unknown, ...rest: unknown[]) => {
    record(p);
    return origOpen(p, ...rest);
  };

  try {
    const c = new CohortClient({ command: execPath, args: [FAKE], vaultDir: VAULT, agentId: "spy" });
    assert.equal((await c.load()).ok, true);
    await c.search("x");
    await c.why("C-1");
  } finally {
    for (const n of names) fsMod[n] = origSync[n]!;
    fsMod.promises["readFile"] = origReadFile;
    fsMod.promises["open"] = origOpen;
  }

  const vaultTouches = opened.filter((p) => p.includes("countersign-vault-spy"));
  assert.deepEqual(vaultTouches, [], `our process opened vault files: ${vaultTouches.join(", ")}`);
});
