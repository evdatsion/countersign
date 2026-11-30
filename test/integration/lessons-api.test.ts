import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createAgent, revokeAgent, getAgent } from "../../src/hub/db/repo/agents.ts";
import { createHubServer } from "../../src/hub/http/server.ts";
import { readAudit } from "../../src/hub/audit.ts";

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

async function createApprovedLesson(base: string, leadToken: string): Promise<string> {
  const created = await json<LessonBody>(
    await call(base, "/api/lessons", leadToken, "POST", {
      sourceKind: "decision_answer",
      text: "never skip the integration suite",
    }),
  );
  await call(base, `/api/lessons/${created.id}/approve`, leadToken, "POST", {});
  return created.id;
}

test("a lesson runs pending -> approved -> claimed -> proposed through the HTTP API", async () => {
  const { lead, server, base } = await startServer();
  try {
    const created = await json<LessonBody>(
      await call(base, "/api/lessons", lead.token, "POST", {
        sourceKind: "decision_answer",
        text: "pin donor commits",
      }),
    );
    assert.equal(created.status, "pending");

    const approved = await json<LessonBody>(
      await call(base, `/api/lessons/${created.id}/approve`, lead.token, "POST", {}),
    );
    assert.equal(approved.status, "approved");

    const listed = await json<{ lessons: LessonBody[] }>(
      await call(base, "/api/lessons?status=approved", lead.token),
    );
    assert.equal(listed.lessons.length, 1);

    const claim = await json<ClaimBody>(
      await call(base, `/api/lessons/${created.id}/claim`, lead.token, "POST", {}),
    );
    assert.ok(claim.claimToken.startsWith("clm_"));

    const outcome = await json<LessonBody>(
      await call(base, `/api/lessons/${created.id}/outcome`, lead.token, "POST", {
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

test("a second claim returns 409", async () => {
  const { lead, server, base } = await startServer();
  try {
    const id = await createApprovedLesson(base, lead.token);
    const first = await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {});
    assert.equal(first.status, 200);
    const second = await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {});
    assert.equal(second.status, 409);
  } finally {
    server.close();
  }
});

test("claim and outcome are rejected for an engineer token (403)", async () => {
  const { lead, eng, server, base } = await startServer();
  try {
    const id = await createApprovedLesson(base, lead.token);
    assert.equal((await call(base, `/api/lessons/${id}/claim`, eng.token, "POST", {})).status, 403);
    const claim = await json<ClaimBody>(await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {}));
    const out = await call(base, `/api/lessons/${id}/outcome`, eng.token, "POST", {
      claimToken: claim.claimToken,
      result: "proposed",
    });
    assert.equal(out.status, 403);
    // listing approved lessons is lead-only too
    assert.equal((await call(base, "/api/lessons?status=approved", eng.token)).status, 403);
  } finally {
    server.close();
  }
});

test("a revoked lead token is rejected (401)", async () => {
  const { db, lead, server, base } = await startServer();
  try {
    const id = await createApprovedLesson(base, lead.token);
    revokeAgent(db, lead.agent.id, "owner");
    assert.equal((await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {})).status, 401);
  } finally {
    server.close();
  }
});

test("a lead token from another project cannot reach this project's lesson (404)", async () => {
  const { lead, otherLead, server, base } = await startServer();
  try {
    const id = await createApprovedLesson(base, lead.token);
    assert.equal((await call(base, `/api/lessons/${id}/claim`, otherLead.token, "POST", {})).status, 404);
  } finally {
    server.close();
  }
});

test("outcome with a stale or missing claim token is rejected (409)", async () => {
  const { lead, server, base } = await startServer();
  try {
    const id = await createApprovedLesson(base, lead.token);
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

test("editing after approval is rejected (409)", async () => {
  const { lead, server, base } = await startServer();
  try {
    const id = await createApprovedLesson(base, lead.token);
    const res = await call(base, `/api/lessons/${id}/edit`, lead.token, "POST", { text: "late edit" });
    assert.equal(res.status, 409);
  } finally {
    server.close();
  }
});

test("invalid transitions over HTTP return 409 (dismiss-then-approve, outcome-before-claim)", async () => {
  const { lead, server, base } = await startServer();
  try {
    // dismiss then approve
    const a = await json<LessonBody>(
      await call(base, "/api/lessons", lead.token, "POST", { sourceKind: "agent_suggestion", text: "x" }),
    );
    await call(base, `/api/lessons/${a.id}/dismiss`, lead.token, "POST", {});
    assert.equal((await call(base, `/api/lessons/${a.id}/approve`, lead.token, "POST", {})).status, 409);

    // outcome before claim
    const id = await createApprovedLesson(base, lead.token);
    const res = await call(base, `/api/lessons/${id}/outcome`, lead.token, "POST", {
      claimToken: "clm_any",
      result: "failed",
    });
    assert.equal(res.status, 409);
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
    const audited = readAudit(db, eng.agent.projectId).some((a) => a.action === "cohort.status");
    assert.ok(audited, "a cohort.status audit line was written");

    // an unknown status value is rejected
    assert.equal((await call(base, "/api/cohort-status", eng.token, "POST", { status: "nope" })).status, 400);
  } finally {
    server.close();
  }
});

test("every lesson state change is recorded in the audit log", async () => {
  const { db, lead, server, base, project } = await startServer();
  try {
    const id = await createApprovedLesson(base, lead.token);
    const claim = await json<ClaimBody>(await call(base, `/api/lessons/${id}/claim`, lead.token, "POST", {}));
    await call(base, `/api/lessons/${id}/outcome`, lead.token, "POST", {
      claimToken: claim.claimToken,
      result: "proposed",
    });
    const actions = readAudit(db, project.id)
      .filter((a) => a.target === id)
      .map((a) => a.action);
    assert.deepEqual(actions, ["lesson.create", "lesson.approve", "lesson.claim", "lesson.outcome"]);
  } finally {
    server.close();
  }
});
