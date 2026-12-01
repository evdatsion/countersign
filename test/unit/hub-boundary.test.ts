import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/**
 * Book sections 3.1 and 7.8: the hub has no Cohort code at all. It never imports a
 * connector Cohort module and never names the `cohort-mcp` binary. This guard fails if
 * that boundary is ever crossed.
 */
const hubDir = fileURLToPath(new URL("../../src/hub/", import.meta.url));

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

test("no file under src/hub imports a connector Cohort module or names cohort-mcp", () => {
  const files = tsFiles(hubDir);
  assert.ok(files.length > 0, "expected to scan some hub files");
  const offenders: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    // An import that reaches into the connector (its Cohort client lives there) ...
    const importsConnector = /\bfrom\s+["'][^"']*\/connector\//.test(text);
    // ... or any mention of the cohort-mcp binary the connector spawns.
    const namesCohortMcp = /cohort-mcp/.test(text);
    if (importsConnector || namesCohortMcp) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `hub files crossed the Cohort boundary: ${offenders.join(", ")}`);
});
