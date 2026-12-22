import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Budget } from "../../src/connector/responder/budget.ts";

function tmp(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "cs-budget-"));
  return { path: join(dir, "spend.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("tracks spend within a day and caps the daily total", () => {
  const { path, cleanup } = tmp();
  try {
    const now = Date.parse("2026-12-22T10:00:00Z");
    const b = new Budget(path, { perRunUsd: 0.5, dailyUsd: 1 }, () => now);
    assert.equal(b.remainingToday(), 1);
    assert.equal(b.perRunLimit(), 0.5);
    b.charge(0.3);
    assert.equal(b.remainingToday(), 0.7);
    b.charge(0.6);
    assert.equal(Math.round(b.remainingToday() * 100) / 100, 0.1);
    assert.ok(Math.abs(b.perRunLimit() - 0.1) < 1e-9); // clamped to what is left today
    b.charge(0.2);
    assert.equal(b.remainingToday(), 0);
    assert.equal(b.canSpend(), false);
  } finally {
    cleanup();
  }
});

test("rolls over at the UTC day boundary", () => {
  const { path, cleanup } = tmp();
  try {
    let now = Date.parse("2026-12-22T23:00:00Z");
    const b = new Budget(path, { perRunUsd: 1, dailyUsd: 2 }, () => now);
    b.charge(2);
    assert.equal(b.canSpend(), false);
    now = Date.parse("2026-12-23T00:30:00Z");
    assert.equal(b.remainingToday(), 2);
    assert.equal(b.canSpend(), true);
  } finally {
    cleanup();
  }
});

test("the ledger file is written owner-only", () => {
  const { path, cleanup } = tmp();
  try {
    const b = new Budget(path, { perRunUsd: 1, dailyUsd: 2 });
    b.charge(0.1);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    cleanup();
  }
});

test("ignores non-positive or non-finite charges", () => {
  const { path, cleanup } = tmp();
  try {
    const b = new Budget(path, { perRunUsd: 1, dailyUsd: 2 });
    b.charge(-5);
    b.charge(Number.NaN);
    assert.equal(b.remainingToday(), 2);
  } finally {
    cleanup();
  }
});
