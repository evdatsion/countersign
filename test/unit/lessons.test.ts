import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import {
  createLesson,
  approveLesson,
  editLesson,
  dismissLesson,
  retryLesson,
  claimLesson,
  recordOutcome,
  getLesson,
  assertTransition,
  LESSON_SOURCE_KINDS,
  type LessonStatus,
} from "../../src/hub/db/repo/lessons.ts";
import { suggestLesson, SUGGESTION_CAP_PER_DAY } from "../../src/hub/lessons.ts";
import { createAgent } from "../../src/hub/db/repo/agents.ts";
import { isCountersignError } from "../../src/shared/errors.ts";

function freshProject() {
  const db = openDb(":memory:");
  const project = createProject(db, "P", "owner");
  return { db, project };
}

function seedLesson(db: ReturnType<typeof openDb>, projectId: string) {
  return createLesson(
    db,
    { projectId, sourceKind: "decision_answer", text: "never skip the integration suite" },
    "owner",
  );
}

test("a lesson can be created from each of the four source kinds", () => {
  const { db, project } = freshProject();
  for (const kind of LESSON_SOURCE_KINDS) {
    const lesson = createLesson(db, { projectId: project.id, sourceKind: kind, text: `t-${kind}` }, "owner");
    assert.equal(lesson.sourceKind, kind);
    assert.equal(lesson.status, "pending");
  }
});

test("the happy path runs pending -> approved -> claimed -> proposed", () => {
  const { db, project } = freshProject();
  const lesson = seedLesson(db, project.id);
  approveLesson(db, lesson.id, "lead");
  assert.equal(getLesson(db, lesson.id).status, "approved");
  const { claimToken } = claimLesson(db, lesson.id, "lead-agent");
  assert.equal(getLesson(db, lesson.id).status, "claimed");
  recordOutcome(db, lesson.id, claimToken, "proposed", "ok", "lead-agent");
  assert.equal(getLesson(db, lesson.id).status, "proposed");
});

test("pending -> dismissed is allowed; a dismissed lesson is terminal", () => {
  const { db, project } = freshProject();
  const lesson = seedLesson(db, project.id);
  dismissLesson(db, lesson.id, "lead");
  assert.equal(getLesson(db, lesson.id).status, "dismissed");
  assert.throws(() => approveLesson(db, lesson.id, "lead"), isStateError);
});

test("failed -> approved is reachable only via retry; then it can be re-claimed", () => {
  const { db, project } = freshProject();
  const lesson = seedLesson(db, project.id);
  approveLesson(db, lesson.id, "lead");
  const first = claimLesson(db, lesson.id, "lead-agent");
  recordOutcome(db, lesson.id, first.claimToken, "failed", "cohort write gate rejected it", "lead-agent");
  assert.equal(getLesson(db, lesson.id).status, "failed");
  retryLesson(db, lesson.id, "lead");
  const after = getLesson(db, lesson.id);
  assert.equal(after.status, "approved");
  assert.equal(after.claimToken, null, "retry clears the previous claim");
  const second = claimLesson(db, lesson.id, "lead-agent");
  assert.notEqual(second.claimToken, first.claimToken);
});

function isStateError(e: unknown): boolean {
  return isCountersignError(e) && e.code === "COUNTERSIGN_E_STATE";
}

test("every disallowed transition is rejected", () => {
  const all: LessonStatus[] = ["pending", "approved", "claimed", "proposed", "failed", "dismissed"];
  const allowed: Record<LessonStatus, LessonStatus[]> = {
    pending: ["approved", "dismissed"],
    approved: ["claimed"],
    claimed: ["proposed", "failed"],
    failed: ["approved"],
    proposed: [],
    dismissed: [],
  };
  let checked = 0;
  for (const from of all) {
    for (const to of all) {
      if (allowed[from].includes(to)) {
        assert.doesNotThrow(() => assertTransition(from, to), `${from}->${to} should be allowed`);
      } else {
        assert.throws(() => assertTransition(from, to), isStateError, `${from}->${to} should be rejected`);
        checked++;
      }
    }
  }
  // 36 pairs minus 6 allowed moves = 30 rejected transitions.
  assert.equal(checked, 30);
});

test("a second claim on the same lesson is rejected (already claimed)", () => {
  const { db, project } = freshProject();
  const lesson = seedLesson(db, project.id);
  approveLesson(db, lesson.id, "lead");
  claimLesson(db, lesson.id, "lead-agent");
  assert.throws(() => claimLesson(db, lesson.id, "lead-agent"), isStateError);
});

test("outcome with a wrong claim token is rejected", () => {
  const { db, project } = freshProject();
  const lesson = seedLesson(db, project.id);
  approveLesson(db, lesson.id, "lead");
  claimLesson(db, lesson.id, "lead-agent");
  assert.throws(
    () => recordOutcome(db, lesson.id, "clm_wrong", "proposed", null, "lead-agent"),
    (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_CLAIM",
  );
  // still claimed, nothing proposed
  assert.equal(getLesson(db, lesson.id).status, "claimed");
});

test("a lesson can be edited only while pending", () => {
  const { db, project } = freshProject();
  const lesson = seedLesson(db, project.id);
  const edited = editLesson(db, lesson.id, "reworded", "lead");
  assert.equal(edited.text, "reworded");
  approveLesson(db, lesson.id, "lead");
  assert.throws(() => editLesson(db, lesson.id, "too late", "lead"), isStateError);
});

test("the suggestion cap is enforced per agent per day", () => {
  const { db, project } = freshProject();
  const eng = createAgent(db, { projectId: project.id, kind: "interactive", role: "engineer" }, "owner");
  const ctx = { agentId: eng.agent.id, projectId: project.id, role: "engineer", kind: "interactive" };
  for (let i = 0; i < SUGGESTION_CAP_PER_DAY; i++) {
    const l = suggestLesson(db, ctx, { text: `idea ${String(i)}` });
    assert.equal(l.status, "pending");
    assert.equal(l.sourceKind, "agent_suggestion");
  }
  assert.throws(
    () => suggestLesson(db, ctx, { text: "one too many" }),
    (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_CAP",
  );
});

test("observers may not suggest lessons", () => {
  const { db, project } = freshProject();
  const obs = createAgent(db, { projectId: project.id, kind: "interactive", role: "observer" }, "owner");
  const ctx = { agentId: obs.agent.id, projectId: project.id, role: "observer", kind: "interactive" };
  assert.throws(
    () => suggestLesson(db, ctx, { text: "no" }),
    (e: unknown) => isCountersignError(e) && e.code === "COUNTERSIGN_E_SCOPE",
  );
});
