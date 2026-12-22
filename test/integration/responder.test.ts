import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { seedDefaultRoles } from "../../src/hub/db/repo/roles.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { createMember } from "../../src/hub/db/repo/members.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { listEscalations } from "../../src/hub/db/repo/escalations.ts";
import { listDrafts } from "../../src/hub/db/repo/drafts.ts";
import { HubClient } from "../../src/connector/hubClient.ts";
import { CohortClient } from "../../src/connector/cohort/client.ts";
import { Budget } from "../../src/connector/responder/budget.ts";
import { respondOnce, type ResponderModel, type ModelRunResult } from "../../src/connector/responder/runner.ts";

const FAKE_COHORT = fileURLToPath(new URL("../fixtures/fake-cohort-mcp.mjs", import.meta.url));

/** A model that returns a scripted reply per call and records how many times it ran. */
class ScriptModel implements ResponderModel {
  calls = 0;
  readonly #scripts: string[];
  constructor(scripts: string[]) {
    this.#scripts = scripts;
  }
  run(): Promise<ModelRunResult> {
    const text = this.#scripts[Math.min(this.calls, this.#scripts.length - 1)] ?? "";
    this.calls += 1;
    return Promise.resolve({ text, costUsd: 0.01 });
  }
}

const answer = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ action: "answer", answer: "Use three retries with fixed backoff.", decision: false, refs: [{ path: "src/retry.ts", lines: [1, 9] }], cohortRefs: [], confidence: 0.9, ...over });

async function start() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  seedDefaultRoles(db, project.id);
  const leadM = createMember(db, { projectId: project.id, displayName: "Lena", humanRole: "lead" }, "owner");
  const engM = createMember(db, { projectId: project.id, displayName: "Eli", humanRole: "engineer" }, "owner");
  const responder = createAgent(db, { projectId: project.id, memberId: leadM.id, kind: "background", role: "lead" }, "owner");
  const engAgent = createAgent(db, { projectId: project.id, memberId: engM.id, kind: "interactive", role: "engineer" }, "owner");

  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const hub = new HubClient({ baseUrl: base, token: responder.token });
  const eng = new HubClient({ baseUrl: base, token: engAgent.token });

  const dir = mkdtempSync(join(tmpdir(), "cs-responder-"));
  const budgetPath = join(dir, "spend.json");

  const ask = async (body: string): Promise<string> => {
    const r = (await eng.ask({ toRole: "lead", body })) as { threadId: string };
    return r.threadId;
  };
  const engInbox = async (): Promise<{ type: string; body: string }[]> => {
    const r = (await eng.inbox()) as { messages: { type: string; body: string }[] };
    return r.messages;
  };

  return {
    db,
    project,
    leadM,
    hub,
    eng,
    ask,
    engInbox,
    budget: (dailyUsd = 5) => new Budget(budgetPath, { perRunUsd: 0.5, dailyUsd }),
    close: () => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("a confident, supported, non-decision answer is sent to the thread", async () => {
  const h = await start();
  try {
    await h.ask("How do I format a date?");
    const model = new ScriptModel([answer()]);
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd() });
    assert.deepEqual({ handled: summary.handled, sent: summary.sent, escalated: summary.escalated, held: summary.held }, { handled: 1, sent: 1, escalated: 0, held: 0 });
    const inbox = await h.engInbox();
    assert.ok(inbox.some((m) => m.type === "answer" && m.body.includes("three retries")));

    // The handled question is marked read, so a second pass does nothing.
    const again = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd() });
    assert.equal(again.handled, 0);
  } finally {
    h.close();
  }
});

test("an escalate result hands the thread to a human", async () => {
  const h = await start();
  try {
    const threadId = await h.ask("Should we switch billing providers?");
    const model = new ScriptModel([JSON.stringify({ action: "escalate", decision: false, refs: [], cohortRefs: [], confidence: 0.3, escalateReason: "a product and billing decision" })]);
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd() });
    assert.equal(summary.escalated, 1);
    const open = listEscalations(h.db, h.project.id, "open");
    assert.equal(open.length, 1);
    assert.equal(open[0]!.threadId, threadId);
  } finally {
    h.close();
  }
});

test("a decision answer is held as a draft, not sent", async () => {
  const h = await start();
  try {
    await h.ask("Which date library should the team standardise on?");
    const model = new ScriptModel([answer({ decision: true, answer: "Standardise on the built-in Intl API." })]);
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd() });
    assert.equal(summary.held, 1);
    assert.equal(summary.sent, 0);
    const drafts = listDrafts(h.db, h.project.id, "pending");
    assert.equal(drafts.length, 1);
    assert.match(String(drafts[0]!.answer), /Intl API/);
    const inbox = await h.engInbox();
    assert.ok(!inbox.some((m) => m.type === "answer"));
  } finally {
    h.close();
  }
});

test("a sensitive question escalates even when the model answered confidently", async () => {
  const h = await start();
  try {
    await h.ask("Where should we store the production API key?");
    const model = new ScriptModel([answer({ answer: "Put it in a .env file." })]);
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd() });
    assert.equal(summary.escalated, 1);
    assert.equal(listEscalations(h.db, h.project.id, "open").length, 1);
  } finally {
    h.close();
  }
});

test("an invalid result is retried once, then escalated", async () => {
  const h = await start();
  try {
    await h.ask("How do I do X?");
    const model = new ScriptModel(["not json", "still not json"]);
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd() });
    assert.equal(summary.escalated, 1);
    assert.equal(model.calls, 2); // one try plus one retry
    assert.equal(listEscalations(h.db, h.project.id, "open").length, 1);
  } finally {
    h.close();
  }
});

test("when the daily budget is exhausted the question is left untouched", async () => {
  const h = await start();
  try {
    await h.ask("How do I do X?");
    const budget = h.budget(0.02);
    budget.charge(0.02); // use up the day
    const model = new ScriptModel([answer()]);
    const summary = await respondOnce({ hub: h.hub, model, budget, cwd: process.cwd() });
    assert.equal(summary.skippedBudget, 1);
    assert.equal(summary.handled, 0);
    assert.equal(model.calls, 0); // the model was never called
    const inbox = await h.engInbox();
    assert.ok(!inbox.some((m) => m.type === "answer"));
  } finally {
    h.close();
  }
});

test("Cohort grounding is wired without breaking the answer path", async () => {
  const h = await start();
  try {
    await h.ask("What retry count does the team use?");
    const cohort = new CohortClient({ command: process.execPath, args: [FAKE_COHORT], vaultDir: "/unused", agentId: "countersign" });
    const model = new ScriptModel([answer({ cohortRefs: ["C-1"] })]);
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd(), cohort });
    assert.equal(summary.sent, 1);
  } finally {
    h.close();
  }
});

test("a question first waits for the lead's own session, and the model is not run meanwhile", async () => {
  const h = await start();
  try {
    await h.ask("How do I format a date?");
    const model = new ScriptModel([answer()]);
    const deps = { hub: h.hub, model, budget: h.budget(), cwd: process.cwd(), afterMs: 60_000 };
    const early = await respondOnce(deps);
    assert.deepEqual([early.waiting, early.handled, model.calls], [1, 0, 0]);
    h.db.prepare("UPDATE messages SET created_at = ?").run(new Date(Date.now() - 61_000).toISOString());
    const late = await respondOnce(deps);
    assert.deepEqual([late.waiting, late.sent], [0, 1]);
  } finally {
    h.close();
  }
});

test("a question the lead answered or handed to a person is not answered again", async () => {
  const h = await start();
  try {
    const answered = await h.ask("How do I format a date?");
    const escalated = await h.ask("Which provider?");
    await h.hub.reply({ threadId: answered, body: "Use ISO 8601." }); // the message itself stays unread
    await h.hub.escalate(escalated, "needs the owner");
    const model = new ScriptModel([answer()]);
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd() });
    assert.deepEqual([summary.handled, model.calls], [0, 0]);
  } finally {
    h.close();
  }
});

test("the project's never-share paths reach the model and stop an answer that refers to them", async () => {
  const h = await start();
  try {
    await h.ask("Where is the plan?");
    let seen: readonly string[] | undefined;
    const model: ResponderModel = {
      run: (input) => {
        seen = input.neverShare;
        return Promise.resolve({ text: answer({ refs: [{ path: "internal/plan.md" }] }), costUsd: 0.01 });
      },
    };
    const gate = { neverShareGlobs: ["internal/**"] };
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd(), gate });
    assert.deepEqual(seen, ["internal/**"]);
    assert.equal(summary.escalated, 1);
  } finally {
    h.close();
  }
});

test("a broken project config stops the responder before the model costs anything", async () => {
  const h = await start();
  try {
    await h.ask("How do I format a date?");
    const model = new ScriptModel([answer()]);
    const gate = { get neverShareGlobs(): string[] { throw new Error("broken"); } };
    const summary = await respondOnce({ hub: h.hub, model, budget: h.budget(), cwd: process.cwd(), gate });
    assert.deepEqual([summary.handled, model.calls], [0, 0]);
  } finally {
    h.close();
  }
});
