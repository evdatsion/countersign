import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Db } from "../../src/hub/db/open.ts";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent, revokeAgent, getAgent } from "../../src/hub/db/repo/agents.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { readAudit } from "../../src/hub/audit.ts";
import { adminCreateLesson, adminApproveLesson } from "../../src/hub/admin.ts";

interface LessonBody {
  id: string;
  status: string;
}
interface ClaimBody {
  claimToken: string;
}

async function startServer() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  const other = createProject(db, "Other", "owner");
  const lead = createAgent(db, { projectId: project.id, kind: "interactive", role: "lead" }, "owner");
  const eng = createAgent(db, { projectId: project.id, kind: "interactive", role: "engineer" }, "owner");
  const otherLead = createAgent(db, { projectId: other.id, kind: "interactive", role: "lead" }, "owner");
  const { server } = createHubServer(db);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { db, project, lead, eng, otherLead, server, base };
}

function call(
  base: string,
  path: string,
  token: string | undefined,
  method = "GET",
  reqBody?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (reqBody !== undefined) headers["content-type"] = "application/json";
  return fetch(base + path, {
    method,
    headers,
    body: reqBody === undefined ? undefined : JSON.stringify(reqBody),
  });
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** Seed an approved lesson the human way: created + approved on the hub (admin), no token. */
function seedApproved(db: Db, projectId: string): string {
  const lesson = adminCreateLesson(db, {
    projectId,
    sourceKind: "decision_answer",
    text: "never skip the integration suite",
  });
  adminApproveLesson(db, lesson.id);
  return lesson.id;
}

test("after human approval a lesson runs claimed -> proposed through the HTTP API", async () => {
  const { db, project, lead, server, base } = await startServer();
  try {
    const id = seedApproved(db, project.id);

    const listed = await json<{ lessons: LessonBody[] }>(
      await call(base, "/api/lessons?status=approved", lead.token),
    );
    assert.equal(listed.lessons.length, 1);
    assert.equal(listed.lessons[0]!.id, id);

    const claim = await json<ClaimBody>(await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {}));
    assert.ok(claim.claimToken.startsWith("clm_"));

    const outcome = await json<LessonBody>(
      await call(base, `/api/lessons/${id}/outcome`, lead.token, "POST", {
        claimToken: claim.claimToken,
        result: "proposed",
        detail: "accepted by cohort",
      }),
    );
    assert.equal(outcome.status, "proposed");
  } finally {
    server.close();
  }
});

test("approval is human-only: approve/edit/dismiss/retry refuse every agent token (403, audited)", async () => {
  const { db, project, lead, eng, server, base } = await startServer();
  try {
    const pending = adminCreateLesson(db, {
      projectId: project.id,
      sourceKind: "agent_suggestion",
      text: "x",
    });
    for (const token of [lead.token, eng.token]) {
      for (const action of ["approve", "edit", "dismiss", "retry"]) {
        const res = await call(base, `/api/lessons/${pending.id}/${action}`, token, "POST", { text: "t" });
        assert.equal(res.status, 403, `${action} with a ${token === lead.token ? "lead" : "engineer"} token`);
      }
    }
    // the lesson is untouched, still pending
    assert.equal(adminListLessonsStatus(db, pending.id), "pending");
    // each refusal was audited
    const denied = readAudit(db, project.id).filter((a) => a.action.endsWith(".denied"));
    assert.equal(denied.length, 8); // 4 actions x 2 tokens
  } finally {
    server.close();
  }
});

function adminListLessonsStatus(db: Db, id: string): string {
  return (db.prepare("SELECT status FROM lessons WHERE id = ?").get(id) as { status: string }).status;
}

test("a second claim returns 409", async () => {
  const { db, project, lead, server, base } = await startServer();
  try {
    const id = seedApproved(db, project.id);
    assert.equal((await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {})).status, 200);
    assert.equal((await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {})).status, 409);
  } finally {
    server.close();
  }
});

test("claim and outcome are rejected for an engineer token (403)", async () => {
  const { db, project, lead, eng, server, base } = await startServer();
  try {
    const id = seedApproved(db, project.id);
    assert.equal((await call(base, `/api/lessons/${id}/claim`, eng.token, "POST", {})).status, 403);
    const claim = await json<ClaimBody>(await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {}));
    const out = await call(base, `/api/lessons/${id}/outcome`, eng.token, "POST", {
      claimToken: claim.claimToken,
      result: "proposed",
    });
    assert.equal(out.status, 403);
    assert.equal((await call(base, "/api/lessons?status=approved", eng.token)).status, 403);
  } finally {
    server.close();
  }
});

test("a revoked lead token is rejected (401)", async () => {
  const { db, project, lead, server, base } = await startServer();
  try {
    const id = seedApproved(db, project.id);
    revokeAgent(db, lead.agent.id, "owner");
    assert.equal((await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {})).status, 401);
  } finally {
    server.close();
  }
});

test("a lead token from another project cannot reach this project's lesson (404)", async () => {
  const { db, project, otherLead, server, base } = await startServer();
  try {
    const id = seedApproved(db, project.id);
    assert.equal((await call(base, `/api/lessons/${id}/claim`, otherLead.token, "POST", {})).status, 404);
  } finally {
    server.close();
  }
});

test("outcome with a stale or missing claim token is rejected", async () => {
  const { db, project, lead, server, base } = await startServer();
  try {
    const id = seedApproved(db, project.id);
    await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {});
    const stale = await call(base, `/api/lessons/${id}/outcome`, lead.token, "POST", {
      claimToken: "clm_stale",
      result: "proposed",
    });
    assert.equal(stale.status, 409);
    const missing = await call(base, `/api/lessons/${id}/outcome`, lead.token, "POST", {
      result: "proposed",
    });
    assert.equal(missing.status, 400); // claimToken is a required field
  } finally {
    server.close();
  }
});

test("outcome before claim returns 409 (invalid transition)", async () => {
  const { db, project, lead, server, base } = await startServer();
  try {
    const id = seedApproved(db, project.id);
    const res = await call(base, `/api/lessons/${id}/outcome`, lead.token, "POST", {
      claimToken: "clm_any",
      result: "failed",
    });
    assert.equal(res.status, 409);
  } finally {
    server.close();
  }
});

test("an agent suggests a lesson; the cap is enforced at 10/day (429)", async () => {
  const { eng, server, base } = await startServer();
  try {
    for (let i = 0; i < 10; i++) {
      const res = await json<LessonBody>(
        await call(base, "/api/lessons/suggest", eng.token, "POST", { text: `idea ${String(i)}` }),
      );
      assert.equal(res.status, "pending");
    }
    assert.equal(
      (await call(base, "/api/lessons/suggest", eng.token, "POST", { text: "one too many" })).status,
      429,
    );
  } finally {
    server.close();
  }
});

test("an agent reports its Cohort status; the hub stores, timestamps and audits it", async () => {
  const { db, eng, server, base } = await startServer();
  try {
    const res = await json<{ ok: boolean; status: string }>(
      await call(base, "/api/cohort-status", eng.token, "POST", { status: "ok" }),
    );
    assert.equal(res.status, "ok");
    const agent = getAgent(db, eng.agent.id)!;
    assert.equal(agent.cohortStatus, "ok");
    assert.ok(agent.cohortCheckedAt);
    assert.ok(readAudit(db, eng.agent.projectId).some((a) => a.action === "cohort.status"));
    assert.equal((await call(base, "/api/cohort-status", eng.token, "POST", { status: "nope" })).status, 400);
  } finally {
    server.close();
  }
});

test("every agent-callable lesson state change is audited", async () => {
  const { db, project, lead, server, base } = await startServer();
  try {
    const id = seedApproved(db, project.id);
    const claim = await json<ClaimBody>(await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {}));
    await call(base, `/api/lessons/${id}/outcome`, lead.token, "POST", {
      claimToken: claim.claimToken,
      result: "proposed",
    });
    const actions = readAudit(db, project.id)
      .filter((a) => a.target === id)
      .map((a) => a.action);
    // created + approved by admin, then claimed + outcome by the lead agent
    assert.deepEqual(actions, ["lesson.create", "lesson.approve", "lesson.claim", "lesson.outcome"]);
  } finally {
    server.close();
  }
});
