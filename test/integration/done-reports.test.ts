import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { seedDefaultRoles } from "../../src/hub/db/repo/roles.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { listLessons } from "../../src/hub/db/repo/lessons.ts";
import { listDoneReports } from "../../src/hub/db/repo/doneReports.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { readAudit } from "../../src/hub/audit.ts";
import { HubClient } from "../../src/connector/hubClient.ts";
import { buildTools } from "../../src/connector/tools.ts";
import { runHook } from "../../src/connector/hooks/run.ts";
import { saveConfig } from "../../src/connector/config.ts";
import type { DoneCheck } from "../../src/shared/donecheck.ts";
import { ONE_TEST, tempRepo, TWO_TESTS } from "../fixtures/temp-repo.ts";

type Json = Record<string, unknown>;

async function start() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  seedDefaultRoles(db, project.id);
  const agent = (role: string) => createAgent(db, { projectId: project.id, kind: "interactive", role }, "owner");
  const lead = agent("lead");
  const eng = agent("engineer");
  const observer = agent("observer");
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const post = async (token: string, body: unknown) => {
    const res = await fetch(`${base}/api/done-reports`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const inbox = async (token: string) =>
    ((await new HubClient({ baseUrl: base, token }).inbox()) as { messages: { type: string; body: string }[] }).messages;
  return { db, project, lead, eng, observer, server, base, post, inbox };
}

const passing: DoneCheck = {
  filesChecked: 1,
  findings: [],
  omitted: 0,
  testRun: { command: "npm test", total: 2, skipped: 0, failed: 0, failedNames: [] },
  problems: [],
};
const contradicting: DoneCheck = {
  ...passing,
  findings: [{ ruleId: "POD001", severity: "block", file: "src/a.test.ts", line: 3, message: 'removed test "adds"' }],
};
const report = (doneCheck: unknown, over: Json = {}) => ({
  summary: "Added subtraction.",
  done: ["sub()"],
  notDone: ["docs"],
  tests: [{ command: "npm test", result: "passed" }],
  filesChanged: ["src/a.ts"],
  doneCheck,
  ...over,
});

test("a verified report reaches the lead with its status and drafts no lesson", async () => {
  const h = await start();
  try {
    const sent = await h.post(h.eng.token, report(passing));
    assert.equal(sent.status, 200);
    assert.equal(sent.json["status"], "verified");
    const [message] = await h.inbox(h.lead.token);
    assert.equal(message!.type, "done_report");
    assert.match(message!.body, /^Done report: verified\n/);
    assert.match(message!.body, /Not done:\n- docs/);
    assert.match(message!.body, /tests re-run: 2 passed, 0 failed, 0 skipped/);
    assert.equal(listLessons(h.db, h.project.id).length, 0);
    assert.ok(readAudit(h.db, h.project.id).some((a) => a.action === "done.report" && a.actor === h.eng.agent.id));
  } finally {
    h.server.close();
  }
});

test("the hub derives the status from the evidence, whatever the client says", async () => {
  const h = await start();
  try {
    const sent = await h.post(h.eng.token, report({ ...contradicting, status: "verified" }, { status: "verified" }));
    assert.equal(sent.json["status"], "contradicted");
    assert.equal(listDoneReports(h.db, h.project.id, "contradicted").length, 1);
    assert.equal(listDoneReports(h.db, h.project.id, "verified").length, 0);
  } finally {
    h.server.close();
  }
});

test("a contradicted report drafts one pending lesson; repeating it adds none, a new finding does", async () => {
  const h = await start();
  try {
    const first = await h.post(h.eng.token, report(contradicting));
    const [lesson] = listLessons(h.db, h.project.id);
    assert.equal(lesson!.status, "pending");
    assert.equal(lesson!.sourceKind, "contradicted_done");
    assert.equal(lesson!.sourceId, first.json["reportId"]);
    assert.match(lesson!.text, /Added subtraction.*\n- src\/a\.test\.ts:3: removed test "adds"/s);

    await h.post(h.eng.token, report(contradicting, { summary: "Really done now." }));
    assert.equal(listLessons(h.db, h.project.id).length, 1);
    assert.equal(listDoneReports(h.db, h.project.id).length, 2, "every report is kept");

    const other = { ...contradicting, findings: [{ ...contradicting.findings[0]!, message: 'removed test "other"' }] };
    await h.post(h.eng.token, report(other));
    assert.equal(listLessons(h.db, h.project.id).length, 2);
  } finally {
    h.server.close();
  }
});

test("observers may not report, and malformed or oversized reports store nothing", async () => {
  const h = await start();
  try {
    assert.equal((await h.post(h.observer.token, report(passing))).status, 403);
    assert.ok(readAudit(h.db, h.project.id).some((a) => a.action === "done.report.denied"));
    const bad: unknown[] = [
      { summary: "x" },
      report(passing, { summary: "  " }),
      report(passing, { done: "all" }),
      report(passing, { tests: [{ command: "npm test" }] }),
      report({ findings: [] }),
      report(passing, { summary: "x".repeat(20_000) }),
    ];
    for (const body of bad) assert.equal((await h.post(h.eng.token, body)).status, 400);
    assert.equal(listDoneReports(h.db, h.project.id).length, 0);
    assert.equal((await h.inbox(h.lead.token)).length, 0);
  } finally {
    h.server.close();
  }
});

test("reports stay inside their project", async () => {
  const h = await start();
  try {
    const other = createProject(h.db, "Other", "owner");
    await h.post(h.eng.token, report(passing));
    assert.equal(listDoneReports(h.db, other.id).length, 0);
  } finally {
    h.server.close();
  }
});

test("cs_report_done end to end: caught, fixed, verified, then checked from the new start", async () => {
  const h = await start();
  const repo = tempRepo();
  try {
    saveConfig(repo.dir, { hubUrl: h.base, token: h.eng.token });
    await runHook({ hook_event_name: "SessionStart", cwd: repo.dir }, {}); // records where the work begins
    const tool = buildTools(new HubClient({ baseUrl: h.base, token: h.eng.token }), undefined, { projectDir: repo.dir })
      .find((t) => t.name === "cs_report_done")!;
    const args = { summary: "All tests pass.", done: ["sub()"], not_done: [], tests: [], files_changed: ["src/math.ts"] };

    repo.write("src/math.ts", "export const sub = (a, b) => a - b;\n");
    repo.write("src/math.test.ts", ONE_TEST);
    repo.commit();
    const caught = (await tool.handler(args)) as { status: string; donecheck: DoneCheck; hints: string[] };
    assert.equal(caught.status, "contradicted");
    assert.equal(caught.donecheck.findings[0]!.ruleId, "POD001");
    assert.match(caught.hints[0]!, /subtracts/);
    assert.equal(listLessons(h.db, h.project.id, "pending").length, 1);

    repo.write("src/math.test.ts", TWO_TESTS);
    repo.commit();
    assert.equal(((await tool.handler(args)) as { status: string }).status, "verified");

    // The accepted report closed that piece of work, so its files no longer count as changed.
    const next = (await tool.handler(args)) as { status: string; donecheck: DoneCheck };
    assert.equal(next.status, "unverifiable");
    assert.equal(next.donecheck.findings[0]!.ruleId, "CS001");
    assert.deepEqual(
      listDoneReports(h.db, h.project.id).map((r) => r.status),
      ["unverifiable", "verified", "contradicted"],
    );
  } finally {
    repo.remove();
    h.server.close();
  }
});

test("the privacy gate blocks a secret in the report and withholds never-share paths", async () => {
  const h = await start();
  const repo = tempRepo();
  try {
    const tool = buildTools(new HubClient({ baseUrl: h.base, token: h.eng.token }), undefined, { projectDir: repo.dir })
      .find((t) => t.name === "cs_report_done")!;
    const args = { summary: "Done.", done: [], not_done: [], tests: [], files_changed: ["src/math.ts", "config/.env"] };
    const secret = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const blocked = (await tool.handler({ ...args, done: [`used ${secret}`] })) as { blocked: boolean };
    assert.equal(blocked.blocked, true);
    assert.equal(listDoneReports(h.db, h.project.id).length, 0);

    await tool.handler(args);
    const [stored] = listDoneReports(h.db, h.project.id);
    assert.deepEqual(stored!.claims.filesChanged, ["src/math.ts"]);
    assert.ok(!JSON.stringify(stored).includes(".env"));
  } finally {
    repo.remove();
    h.server.close();
  }
});
