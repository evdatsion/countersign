import {
  createServer as nodeCreateServer,
  type IncomingMessage,
  type ServerResponse,
  type Server,
} from "node:http";
import type { Db } from "../db/open.ts";
import { authenticate, type AuthContext } from "../auth.ts";
import { ask, blocker, broadcast, reply, inbox, markMessageRead } from "../messaging.ts";
import { SseHub } from "../sse.ts";
import { requireFields, oneOf } from "../../shared/schema.ts";
import { CountersignError, isCountersignError } from "../../shared/errors.ts";
import {
  suggestLesson,
  listLessonsAs,
  claimLessonAs,
  recordOutcomeAs,
  denyManagementAction,
} from "../lessons.ts";
import { type LessonStatus } from "../db/repo/lessons.ts";
import { reportCohortStatus } from "../cohort.ts";
import { denySettle, escalateAs, listEscalationsAs, type Escalated } from "../escalation.ts";
import { ESCALATION_STATES, type EscalationState } from "../db/repo/escalations.ts";

const LESSON_STATUSES: readonly LessonStatus[] = [
  "pending",
  "approved",
  "claimed",
  "proposed",
  "failed",
  "dismissed",
];

const MAX_BODY = 64 * 1024;

function statusFor(code: string): number {
  switch (code) {
    case "COUNTERSIGN_E_AUTH":
    case "COUNTERSIGN_E_REVOKED":
      return 401;
    case "COUNTERSIGN_E_SCOPE":
    case "COUNTERSIGN_E_FORBIDDEN":
    case "COUNTERSIGN_E_POLICY":
      return 403;
    case "COUNTERSIGN_E_NOTFOUND":
      return 404;
    case "COUNTERSIGN_E_JSON":
    case "COUNTERSIGN_E_TOO_LARGE":
    case "COUNTERSIGN_E_SCHEMA":
      return 400;
    case "COUNTERSIGN_E_STATE":
    case "COUNTERSIGN_E_CLAIM":
      return 409;
    case "COUNTERSIGN_E_CAP":
      return 429;
    default:
      return 500;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

function sendError(res: ServerResponse, err: unknown): void {
  if (isCountersignError(err)) {
    sendJson(res, statusFor(err.code), { error: err.message, code: err.code });
  } else {
    sendJson(res, 500, { error: "internal error" });
  }
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers["authorization"];
  if (typeof h === "string" && h.startsWith("Bearer ")) return h.slice(7);
  return null;
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new CountersignError("COUNTERSIGN_E_TOO_LARGE", "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.length === 0) return resolve({});
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== "object" || parsed === null) {
          reject(new CountersignError("COUNTERSIGN_E_JSON", "body must be a json object"));
        } else {
          resolve(parsed as Record<string, unknown>);
        }
      } catch {
        reject(new CountersignError("COUNTERSIGN_E_JSON", "invalid json"));
      }
    });
    req.on("error", reject);
  });
}

function str(v: unknown): string {
  return typeof v === "string" ? v : String(v);
}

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

  const token = bearer(req);
  if (token === null) {
    sendJson(res, 401, { error: "missing bearer token", code: "COUNTERSIGN_E_AUTH" });
    return;
  }
  const ctx: AuthContext = authenticate(db, token);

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
    sse.add(ctx.projectId, res);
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
    // performed through the admin CLI on the hub machine. The call audits, then 403s.
    if (action === "approve" || action === "edit" || action === "dismiss" || action === "retry") {
      denyManagementAction(db, ctx, id, action);
    }
    if (action === "claim") {
      sendJson(res, 200, claimLessonAs(db, ctx, id));
      return;
    }
    if (action === "outcome") {
      const body = requireFields(await readJson(req), ["claimToken", "result"], "outcome");
      const result = oneOf<"proposed" | "failed">(body["result"], ["proposed", "failed"], "result");
      const detail = body["detail"] === undefined ? null : str(body["detail"]);
      sendJson(res, 200, recordOutcomeAs(db, ctx, id, str(body["claimToken"]), result, detail));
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
