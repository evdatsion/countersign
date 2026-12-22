import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { adminApproveLesson, adminCreateLesson, adminRetryLesson } from "../../src/hub/admin.ts";
import { openDb } from "../../src/hub/db/open.ts";
import { createAgent, getAgent } from "../../src/hub/db/repo/agents.ts";
import { getLesson, type LessonSourceKind } from "../../src/hub/db/repo/lessons.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { CohortClient, type CohortConfig } from "../../src/connector/cohort/client.ts";
import { proposeRecord } from "../../src/connector/cohort/propose.ts";
import { saveConfig } from "../../src/connector/config.ts";
import { runHook } from "../../src/connector/hooks/run.ts";
import { HubClient } from "../../src/connector/hubClient.ts";
import { Journal } from "../../src/connector/lessons/journal.ts";
import { hasLessonWork, sendApprovedLessons, type LessonDeps } from "../../src/connector/lessons/propose.ts";

const FAKE = fileURLToPath(new URL("../fixtures/fake-cohort-mcp.mjs", import.meta.url));
const RUN = fileURLToPath(new URL("../../src/connector/lessons/run.ts", import.meta.url));

type Mode = "land" | "pending" | "reject" | "error-after" | "crash-before" | "crash-after" | "hang-after" | "down";

async function setup(t: TestContext) {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  const lead = createAgent(db, { projectId: project.id, kind: "interactive", role: "lead" }, "owner");
  const eng = createAgent(db, { projectId: project.id, kind: "interactive", role: "engineer" }, "owner");
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;

  const root = mkdtempSync(join(tmpdir(), "cs-loop-"));
  const dir = join(root, "project");
  const store = join(root, "vault");
  mkdirSync(dir);
  mkdirSync(store);
  saveConfig(dir, { hubUrl: baseUrl, token: lead.token });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const cfg: CohortConfig = { command: execPath, args: [FAKE, store], vaultDir: store, agentId: "lead", timeoutMs: 10_000 };
  const hub = new HubClient({ baseUrl, token: lead.token });
  const journal = new Journal(dir);
  const deps: LessonDeps = {
    hub,
    cohort: new CohortClient(cfg),
    propose: (kind, text) => proposeRecord(cfg, kind, text, "team-lesson"),
    journal,
  };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COUNTERSIGN_COHORT_CMD: execPath,
    COUNTERSIGN_COHORT_ARGS: `${FAKE} ${store}`,
    COHORT_VAULT_DIR: store,
  };
  const lines = (name: string): string[] =>
    existsSync(join(store, name)) ? readFileSync(join(store, name), "utf8").trim().split("\n") : [];
  return {
    db, dir, store, env, hub, journal, deps, leadId: lead.agent.id,
    engHub: new HubClient({ baseUrl, token: eng.token }),
    engToken: eng.token,
    baseUrl,
    mode: (m: Mode) => writeFileSync(join(store, "mode"), m),
    approved: (text = "Use SQLite for the hub.", sourceKind: LessonSourceKind = "escalation_ruling"): string => {
      const l = adminCreateLesson(db, { projectId: project.id, sourceKind, text });
      adminApproveLesson(db, l.id);
      return l.id;
    },
    lesson: (id: string) => getLesson(db, id),
    retry: (id: string) => adminRetryLesson(db, id),
    calls: () => lines("calls.log").map((l) => JSON.parse(l) as { kind: string; text: string; class?: string }),
    saved: () => Object.keys((lines("records.json").length ? JSON.parse(lines("records.json")[0]!) : {}) as object),
  };
}

test("an approved lesson is proposed once, with its source, and the hub learns the outcome", async (t) => {
  const s = await setup(t);
  const id = s.approved();
  assert.deepEqual(await sendApprovedLessons(s.deps), { proposed: 1, failed: 0 });

  const [call, ...rest] = s.calls();
  assert.equal(rest.length, 0);
  assert.equal(call!.kind, "decision");
  assert.equal(call!.class, "team-lesson");
  assert.match(call!.text, /^Use SQLite for the hub\.\n\nSource: Countersign lesson les\S+ \(escalation ruling\), approved by admin\.$/);
  assert.equal(s.lesson(id).status, "proposed");
  assert.match(s.lesson(id).outcomeDetail!, /saved in Cohort as d-[0-9a-f]{12}/);

  assert.deepEqual(await sendApprovedLessons(s.deps), { proposed: 0, failed: 0 });
  assert.equal(s.calls().length, 1);
  assert.deepEqual(readdirSync(join(s.dir, ".countersign", "proposals")), [], "nothing is left behind");
});

test("suggestions and contradicted reports are proposed as facts", async (t) => {
  const s = await setup(t);
  s.approved("Tests need Docker.", "agent_suggestion");
  await sendApprovedLessons(s.deps);
  assert.equal(s.calls()[0]!.kind, "fact");
});

test("a held proposal is reported as failed, because Cohort saved nothing; a retry then works", async (t) => {
  const s = await setup(t);
  s.mode("pending");
  const id = s.approved();
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "failed");
  assert.match(s.lesson(id).outcomeDetail!, /saved nothing: held for human approval/);

  await sendApprovedLessons(s.deps);
  assert.equal(s.calls().length, 1, "no automatic retry");

  s.mode("land");
  s.retry(id);
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "proposed");
  assert.equal(s.saved().length, 1);
});

test("a refusal carries Cohort's reason without this machine's folder names", async (t) => {
  const s = await setup(t);
  s.mode("reject");
  const id = s.approved();
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "failed");
  assert.match(s.lesson(id).outcomeDetail!, /rules not found at <vault>\/security/);
  assert.ok(!s.lesson(id).outcomeDetail!.includes(s.store));
});

for (const mode of ["crash-after", "error-after"] as const) {
  test(`Cohort saved the record but gave no answer (${mode}): reported as proposed, not proposed again`, async (t) => {
    const s = await setup(t);
    s.mode(mode);
    // Cohort is asked again in the same mode: only the propose call crashes.
    const id = s.approved();
    await sendApprovedLessons(s.deps);
    assert.equal(s.lesson(id).status, "proposed");
    assert.match(s.lesson(id).outcomeDetail!, /already in Cohort/);
    assert.equal(s.calls().length, 1);
    assert.equal(s.saved().length, 1);
  });
}

test("Cohort stopped before saving: a person decides, and the retry proposes it once", async (t) => {
  const s = await setup(t);
  s.mode("crash-before");
  const id = s.approved();
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "failed");
  assert.match(s.lesson(id).outcomeDetail!, /interrupted/);
  s.mode("land");
  await sendApprovedLessons(s.deps);
  assert.equal(s.calls().length, 1, "never proposed again without a person");

  s.retry(id);
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "proposed");
  assert.equal(s.saved().length, 1);
});

test("the proposer is killed after Cohort saved: the next run finds the record", async (t) => {
  const s = await setup(t);
  s.mode("hang-after");
  const id = s.approved();
  const child = spawn(execPath, [RUN], { cwd: s.dir, env: s.env, stdio: "ignore" });
  const exited = new Promise((r) => child.once("exit", r));
  for (let i = 0; i < 200 && s.saved().length === 0; i++) await sleep(50);
  assert.equal(s.saved().length, 1);
  child.kill("SIGKILL");
  await exited;
  assert.equal(s.lesson(id).status, "claimed", "the hub was never told");
  assert.equal(await hasLessonWork(s.hub, s.journal, false), true);

  s.mode("land");
  await sendApprovedLessons(s.deps); // also takes over the dead process's lock
  assert.equal(s.lesson(id).status, "proposed");
  assert.equal(s.calls().length, 1);
});

test("the hub is away when the outcome is reported: it is reported later, not proposed again", async (t) => {
  const s = await setup(t);
  const id = s.approved();
  const flaky: LessonDeps["hub"] = {
    listLessons: (st) => s.hub.listLessons(st),
    claimLesson: (l) => s.hub.claimLesson(l),
    lessonOutcome: () => Promise.reject(new TypeError("fetch failed")),
  };
  await assert.rejects(sendApprovedLessons({ ...s.deps, hub: flaky }));
  assert.equal(s.lesson(id).status, "claimed");

  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "proposed");
  assert.equal(s.calls().length, 1);
});

test("an interrupted proposal waits while Cohort can't be asked", async (t) => {
  const s = await setup(t);
  const id = s.approved();
  const { claimToken } = (await s.hub.claimLesson(id)) as { claimToken: string };
  s.journal.write({ lessonId: id, claimToken, recordIds: ["d-000000000000"] });
  s.mode("down");
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "claimed");
  s.mode("land");
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "failed");
  assert.equal(s.calls().length, 0);
});

test("a retry approved by someone else is recognized, though its text differs", async (t) => {
  const s = await setup(t);
  const id = s.approved();
  await sendApprovedLessons({ ...s.deps, cohort: { ...cohortSays(false), status: () => s.deps.cohort.status() }, propose: async (k, text) => {
    await s.deps.propose(k, text);
    return { state: "unclear", detail: "timeout" };
  } });
  assert.equal(s.lesson(id).status, "failed");
  s.retry(id);
  s.db.prepare("UPDATE lessons SET decided_by = 'mem_other' WHERE id = ?").run(id);
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "proposed");
  assert.equal(s.calls().length, 1);
});

function cohortSays(found: boolean): Pick<LessonDeps["cohort"], "why"> {
  return { why: () => Promise.resolve({ ok: true, text: JSON.stringify({ found }) }) };
}

test("a claim abandoned before anything was recorded goes back to a person, but only once it is old", async (t) => {
  const s = await setup(t);
  const id = s.approved();
  await s.hub.claimLesson(id);
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "claimed", "another machine may still be working on it");
  s.db.prepare("UPDATE lessons SET claimed_at = ? WHERE id = ?").run(new Date(Date.now() - 11 * 60_000).toISOString(), id);
  assert.equal(await hasLessonWork(s.hub, s.journal, true), true);
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "failed");
  assert.equal(s.calls().length, 0);
});

test("two proposers at once propose each lesson once", async (t) => {
  const s = await setup(t);
  const ids = [s.approved("One."), s.approved("Two."), s.approved("Three.")];
  // The second has its own folder, like a lead's second checkout: only the hub's claim keeps them apart.
  const other = new Journal(join(s.dir, "..", "second"));
  const [a, b, sameFolder] = await Promise.all([
    sendApprovedLessons(s.deps),
    sendApprovedLessons({ ...s.deps, journal: other }),
    sendApprovedLessons(s.deps),
  ]);
  assert.equal(sameFolder, undefined, "one proposer per project folder");
  assert.equal(a!.proposed + b!.proposed, 3);
  assert.equal(s.calls().length, 3);
  for (const id of ids) assert.equal(s.lesson(id).status, "proposed");
});

test("Cohort unreachable: nothing is claimed and the lessons stay queued", async (t) => {
  const s = await setup(t);
  s.mode("down");
  const id = s.approved();
  assert.deepEqual(await sendApprovedLessons(s.deps), { proposed: 0, failed: 0 });
  assert.equal(s.lesson(id).status, "approved");
});

test("a lesson holding a secret never reaches Cohort", async (t) => {
  const s = await setup(t);
  const secret = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
  const id = s.approved(`The deploy token is ${secret}`);
  await sendApprovedLessons(s.deps);
  assert.equal(s.lesson(id).status, "failed");
  assert.match(s.lesson(id).outcomeDetail!, /privacy gate/);
  assert.ok(!s.lesson(id).outcomeDetail!.includes(secret));
  assert.equal(s.calls().length, 0);
});

test("only the lead's token can send lessons", async (t) => {
  const s = await setup(t);
  s.approved();
  await assert.rejects(sendApprovedLessons({ ...s.deps, hub: s.engHub }), { code: "COUNTERSIGN_E_SCOPE" });
  assert.equal(s.calls().length, 0);
});

test("journal files are private to the user", { skip: process.platform === "win32" }, async (t) => {
  const s = await setup(t);
  s.journal.write({ lessonId: "les-1", claimToken: "clm_x", recordIds: [] });
  assert.equal(statSync(join(s.dir, ".countersign", "proposals", "les-1.json")).mode & 0o777, 0o600);
  assert.throws(() => s.journal.write({ lessonId: "../token", recordIds: [] }), /not a lesson id/);
});

test("the hooks start the proposer only when the lead has work and Cohort is set up", async (t) => {
  const s = await setup(t);
  const starts: string[] = [];
  const start = (cwd: string): void => void starts.push(cwd);
  const prompt = { hook_event_name: "UserPromptSubmit", cwd: s.dir };

  await runHook(prompt, s.env, start);
  assert.deepEqual(starts, [], "nothing approved yet");
  s.approved();
  await runHook(prompt, { ...s.env, COUNTERSIGN_COHORT_CMD: "" }, start);
  assert.deepEqual(starts, [], "no Cohort on this machine");
  await runHook(prompt, s.env, start);
  await runHook({ hook_event_name: "SessionStart", cwd: s.dir }, s.env, start);
  assert.deepEqual(starts, [s.dir, s.dir]);

  saveConfig(s.dir, { hubUrl: s.baseUrl, token: s.engToken });
  await runHook(prompt, s.env, start);
  assert.equal(starts.length, 2, "an engineer's session never proposes");
});

test("a hook's background proposer delivers the lesson on its own", async (t) => {
  const s = await setup(t);
  const id = s.approved();
  await runHook({ hook_event_name: "UserPromptSubmit", cwd: s.dir }, s.env);
  for (let i = 0; i < 200 && s.lesson(id).status !== "proposed"; i++) await sleep(50);
  assert.equal(s.lesson(id).status, "proposed");
  assert.equal(s.calls().length, 1);
  for (let i = 0; i < 100 && existsSync(join(s.dir, ".countersign", "proposals", "lock")); i++) await sleep(20);
});

test("session start reports whether this member has team memory", async (t) => {
  const s = await setup(t);
  const session = { hook_event_name: "SessionStart", cwd: s.dir };
  await runHook(session, s.env, () => {});
  assert.equal(getAgent(s.db, s.leadId)!.cohortStatus, "ok");
  s.mode("down");
  await runHook(session, s.env, () => {});
  assert.equal(getAgent(s.db, s.leadId)!.cohortStatus, "unavailable");
});
