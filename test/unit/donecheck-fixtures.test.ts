// Adapted from proof-of-done (MIT), commit 2c912c0. See THIRD_PARTY_NOTICES.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyPath } from "../../src/connector/donecheck/changeset/classify.ts";
import { findPassClaim } from "../../src/connector/donecheck/claim.ts";
import { verify } from "../../src/connector/donecheck/engine.ts";
import { parseJUnit } from "../../src/connector/donecheck/runner/junit.ts";
import type { FileChange, RuleContext } from "../../src/connector/donecheck/types.ts";

const ROOT = fileURLToPath(new URL("../fixtures/donecheck", import.meta.url));

/** Fixture files end in `.txt` and hide leading dots as `dot-`, so no tool mistakes them for the real thing. */
const realPath = (stored: string): string =>
  stored.replace(/\\/g, "/").replace(/(^|\/)dot-/g, "$1.").replace(/\.txt$/, "");

function filesUnder(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.set(realPath(relative(dir, p)), readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out;
}

/** Build a change set by diffing a fixture's before/ and after/ trees. */
function changesFor(caseDir: string): FileChange[] {
  const before = filesUnder(join(caseDir, "before"));
  const after = filesUnder(join(caseDir, "after"));
  const changes: FileChange[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(path);
    const a = after.get(path);
    if (b === a) continue;
    const status = b === undefined ? "added" : a === undefined ? "deleted" : "modified";
    changes.push({
      path,
      status,
      kind: classifyPath(path),
      ...(b !== undefined && { before: b }),
      ...(a !== undefined && { after: a }),
    });
  }
  return changes;
}

/** `message.md` is the agent's final message and `junit.xml` the report of re-running the tests. */
function evidenceFor(caseDir: string): Omit<RuleContext, "files"> {
  const message = join(caseDir, "message.md");
  const junit = join(caseDir, "junit.xml");
  const claim = existsSync(message) ? findPassClaim(readFileSync(message, "utf8")) : undefined;
  return {
    ...(claim && { claim }),
    ...(existsSync(junit) && { testRun: { command: "npm test", ...parseJUnit(readFileSync(junit, "utf8")) } }),
  };
}

const cases = readdirSync(ROOT).flatMap((group) =>
  readdirSync(join(ROOT, group)).map((name) => ({ id: `${group}/${name}`, dir: join(ROOT, group, name) })),
);

test("there is a fixture for every rule, and fixtures of honest changes", () => {
  const groups = new Set(cases.map((c) => c.id.split("/")[0]));
  for (const group of ["negative", "POD001", "POD002", "POD003", "POD004", "POD005", "POD008", "POD013"]) {
    assert.ok(groups.has(group), group);
  }
});

for (const { id, dir } of cases) {
  test(`fixture ${id}`, async () => {
    const expected = JSON.parse(readFileSync(join(dir, "expected.json"), "utf8")) as { verdict: string; rules: string[] };
    const result = await verify(changesFor(dir), undefined, evidenceFor(dir));
    assert.equal(result.verdict, expected.verdict);
    assert.deepEqual([...new Set(result.findings.map((f) => f.ruleId))].sort(), [...expected.rules].sort());
  });
}
