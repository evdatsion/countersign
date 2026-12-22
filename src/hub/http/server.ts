import {
  createServer as nodeCreateServer,
  type IncomingMessage,
  type ServerResponse,
  type Server,
} from "node:http";
import type { Db } from "../db/open.ts";
import { getProject } from "../db/repo/projects.ts";
import { authenticate, type AuthContext } from "../auth.ts";
import { ask, blocker, broadcast, reply, inbox, markMessageRead } from "../messaging.ts";
import { SseHub } from "../sse.ts";
import { requireFields, oneOf } from "../../shared/schema.ts";
import { sendJson, sendError, readJson, str, bearer, holds } from "./util.ts";
import { handleDashboard } from "../dashboard/http.ts";
import {
  suggestLesson,
  listLessonsAs,
  claimLessonAs,
  recordOutcomeAs,
  denyManagementAction,
} from "../lessons.ts";
import { LESSON_STATUSES, type LessonStatus } from "../db/repo/lessons.ts";
import { reportCohortStatus } from "../cohort.ts";
import { denySettle, escalateAs, listEscalationsAs, type Escalated } from "../escalation.ts";
import { createDraftAs } from "../drafts.ts";
import { reportDone } from "../doneReports.ts";
import { ESCALATION_STATES, type EscalationState } from "../db/repo/escalations.ts";

/** Tell open dashboards and notifiers. Events carry ids only, never message text. */
function publishEscalation(sse: SseHub, projectId: string, { escalation, created }: Escalated): void {
  if (!created) return;
  sse.publish(projectId, "escalation", {
    kind: "created",
    escalationId: escalation.id,
    threadId: escalation.threadId,
  });
}

async function handle(db: Db, sse: SseHub, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (method === "GET" && path === "/health") {
    sendJson(res, 200, { ok: true });
    return;
  }

  // The dashboard (people, cookie sessions) and the agent API (bearer tokens) never share routes.
  if (!path.startsWith("/api/")) {
    await handleDashboard(db, sse, req, res, url);
    return;
  }

  const token = bearer(req);
  if (token === null) {
    sendJson(res, 401, { error: "missing bearer token", code: "COUNTERSIGN_E_AUTH" });
    return;
  }
  const ctx: AuthContext = authenticate(db, token);

  if (method === "GET" && path === "/api/me") {
    const project = getProject(db, ctx.projectId);
    sendJson(res, 200, { ...ctx, projectName: project?.name, cohortRequired: project?.cohortRequired ?? false });
    return;
  }

  if (method === "POST" && path === "/api/ask") {
    const body = requireFields(await readJson(req), ["toRole", "body"], "ask");
    const result = ask(db, ctx, {
      toRole: str(body["toRole"]),
      body: str(body["body"]),
      subject: body["subject"] === undefined ? undefined : str(body["subject"]),
      refs: body["refs"],
      cohortRefs: body["cohortRefs"],
      gateReport: body["gateReport"],
    });
    sse.publish(ctx.projectId, "message", { kind: "ask", threadId: result.threadId });
    sendJson(res, 200, result);
    return;
  }

  if (method === "POST" && path === "/api/reply") {
    const body = requireFields(await readJson(req), ["threadId", "body"], "reply");
    const result = reply(db, ctx, {
      threadId: str(body["threadId"]),
      body: str(body["body"]),
      refs: body["refs"],
      cohortRefs: body["cohortRefs"],
      gateReport: body["gateReport"],
    });
    if ("escalation" in result) {
      publishEscalation(sse, ctx.projectId, result);
      sendJson(res, 409, {
        error: result.message,
        code: "COUNTERSIGN_E_ESCALATED",
        escalationId: result.escalation.id,
      });
      return;
    }
    sse.publish(ctx.projectId, "message", { kind: "reply", threadId: str(body["threadId"]) });
    sendJson(res, 200, result);
    return;
  }

  if (method === "POST" && (path === "/api/blocker" || path === "/api/broadcast")) {
    const kind = path === "/api/blocker" ? "blocker" : "broadcast";
    const body = requireFields(await readJson(req), ["body"], kind);
    const send = kind === "blocker" ? blocker : broadcast;
    const result = send(db, ctx, {
      body: str(body["body"]),
      subject: body["subject"] === undefined ? undefined : str(body["subject"]),
      refs: body["refs"],
      cohortRefs: body["cohortRefs"],
      gateReport: body["gateReport"],
    });
    sse.publish(ctx.projectId, "message", { kind, threadId: result.threadId });
    sendJson(res, 200, result);
    return;
  }

  // Done reports (book sections 6.1, 9 Phase 8). The status is derived from the evidence.
  if (method === "POST" && path === "/api/done-reports") {
    const { report, lesson } = reportDone(db, ctx, await readJson(req));
    sse.publish(ctx.projectId, "message", { kind: "done_report", threadId: report.threadId });
    if (lesson) sse.publish(ctx.projectId, "lesson", { kind: "drafted", lessonId: lesson.id });
    sendJson(res, 200, { reportId: report.id, threadId: report.threadId, status: report.status });
    return;
  }

  // Escalations (book section 5). Agents may raise them; only a human settles them.
  if (method === "POST" && path === "/api/escalations") {
    const body = requireFields(await readJson(req), ["threadId", "reason"], "escalation");
    const result = escalateAs(db, ctx, str(body["threadId"]), str(body["reason"]));
    publishEscalation(sse, ctx.projectId, result);
    sendJson(res, 200, { escalationId: result.escalation.id, state: result.escalation.state });
    return;
  }

  if (method === "GET" && path === "/api/escalations") {
    const stateParam = url.searchParams.get("state");
    const state =
      stateParam === null ? undefined : oneOf<EscalationState>(stateParam, ESCALATION_STATES, "state");
    sendJson(res, 200, { escalations: listEscalationsAs(db, ctx, state) });
    return;
  }

  const settle = /^\/api\/escalations\/([^/]+)\/(resolve|dismiss)$/.exec(path);
  if (method === "POST" && settle) {
    denySettle(db, ctx, settle[1]!, settle[2] as "resolve" | "dismiss");
  }

  // Held answer drafts (book section 5.2): the head responder proposes; a lead approves in
  // the dashboard. Creation is a lead agent token only.
  if (method === "POST" && path === "/api/drafts") {
    const body = requireFields(await readJson(req), ["threadId", "answer", "confidence"], "draft");
    const draft = createDraftAs(db, ctx, {
      threadId: str(body["threadId"]),
      answer: str(body["answer"]),
      refs: body["refs"],
      cohortRefs: body["cohortRefs"],
      confidence: Number(body["confidence"]),
      gateReport: body["gateReport"],
    });
    sse.publish(ctx.projectId, "draft", { kind: "created", draftId: draft.id, threadId: draft.threadId });
    sendJson(res, 200, { draftId: draft.id, state: draft.state });
    return;
  }

  if (method === "GET" && path === "/api/inbox") {
    sendJson(res, 200, { messages: inbox(db, ctx) });
    return;
  }

  if (method === "POST" && path === "/api/read") {
    const body = requireFields(await readJson(req), ["messageId"], "read");
    sendJson(res, 200, { ok: markMessageRead(db, ctx, str(body["messageId"])) });
    return;
  }

  if (method === "GET" && path === "/api/events") {
    sse.add(ctx.projectId, res, () => holds(() => authenticate(db, token)));
    return;
  }

  // Agent reports its own Cohort status (book section 3.5).
  if (method === "POST" && path === "/api/cohort-status") {
    const body = requireFields(await readJson(req), ["status"], "cohort-status");
    const status = reportCohortStatus(db, ctx, body["status"]);
    sendJson(res, 200, { ok: true, status });
    return;
  }

  // Lessons (book sections 3.5, 6.4).
  if (method === "POST" && path === "/api/lessons/suggest") {
    const body = requireFields(await readJson(req), ["text"], "suggest");
    const lesson = suggestLesson(db, ctx, {
      text: str(body["text"]),
      threadId: body["threadId"] === undefined ? undefined : str(body["threadId"]),
      cohortRefs: body["cohortRefs"],
    });
    sse.publish(ctx.projectId, "lesson", { kind: "suggested", lessonId: lesson.id });
    sendJson(res, 200, { lessonId: lesson.id, status: lesson.status });
    return;
  }

  if (method === "GET" && path === "/api/lessons") {
    const statusParam = url.searchParams.get("status");
    const status =
      statusParam === null ? undefined : oneOf<LessonStatus>(statusParam, LESSON_STATUSES, "status");
    sendJson(res, 200, { lessons: listLessonsAs(db, ctx, status) });
    return;
  }

  // /api/lessons/:id/<action>
  const lessonAction = /^\/api\/lessons\/([^/]+)\/([a-z]+)$/.exec(path);
  if (method === "POST" && lessonAction) {
    const id = lessonAction[1]!;
    const action = lessonAction[2]!;
    // Approval is human-only (book section 3.5): these refuse every agent token and are
    // performed by a logged-in lead in the dashboard. The call audits, then 403s.
    if (action === "approve" || action === "edit" || action === "dismiss" || action === "retry") {
      denyManagementAction(db, ctx, id, action);
    }
    if (action === "claim") {
      const claim = claimLessonAs(db, ctx, id);
      sse.publish(ctx.projectId, "lesson", { kind: "claimed", lessonId: id });
      sendJson(res, 200, claim);
      return;
    }
    if (action === "outcome") {
      const body = requireFields(await readJson(req), ["claimToken", "result"], "outcome");
      const result = oneOf<"proposed" | "failed">(body["result"], ["proposed", "failed"], "result");
      const detail = body["detail"] === undefined ? null : str(body["detail"]);
      const lesson = recordOutcomeAs(db, ctx, id, str(body["claimToken"]), result, detail);
      sse.publish(ctx.projectId, "lesson", { kind: result, lessonId: id });
      sendJson(res, 200, lesson);
      return;
    }
    sendJson(res, 404, { error: "not found" });
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

export function createHubServer(db: Db): { server: Server; sse: SseHub } {
  const sse = new SseHub();
  const server = nodeCreateServer((req, res) => {
    handle(db, sse, req, res).catch((err: unknown) => sendError(res, err));
  });
  return { server, sse };
}
