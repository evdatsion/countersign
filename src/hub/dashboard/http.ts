import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import type { Db } from "../db/open.ts";
import type { SseHub } from "../sse.ts";
import { sendJson, readJson, str, holds } from "../http/util.ts";
import { requireFields, oneOf } from "../../shared/schema.ts";
import { CountersignError } from "../../shared/errors.ts";
import { ESCALATION_STATES, type EscalationState } from "../db/repo/escalations.ts";
import { LESSON_STATUSES, type LessonStatus } from "../db/repo/lessons.ts";
import { type DraftState } from "../db/repo/drafts.ts";
import { DONE_STATUSES, type DoneStatus } from "../../shared/donecheck.ts";
import type { HumanRole, AgentKind } from "../roles.ts";
import {
  login,
  acceptInvite,
  sessionAfterInvite,
  sessionFor,
  csrfMatches,
  endSession,
  changePassword,
  membershipsOf,
  SESSION_TTL_MS,
  type NewSession,
  type Session,
} from "./auth.ts";
import * as svc from "./service.ts";

/**
 * The dashboard's routes (book sections 7.7, 9 Phase 6). Static files are served from
 * `src/dashboard/`; the JSON API lives under `/dash/api/`. People authenticate with a
 * session cookie; every POST must come from this origin and, once logged in, carry the
 * session's CSRF token in `x-csrf-token`.
 */

export const SESSION_COOKIE = "__Host-cs_session";

const STATIC: Readonly<Record<string, { file: string; type: string }>> = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function securityHeaders(res: ServerResponse): void {
  res.setHeader("content-security-policy", CSP);
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("cache-control", "no-store");
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function setSessionCookie(res: ServerResponse, s: NewSession): void {
  res.setHeader(
    "set-cookie",
    `${SESSION_COOKIE}=${s.sessionId}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${String(
      Math.floor(SESSION_TTL_MS / 1000),
    )}`,
  );
}

function clearSessionCookie(res: ServerResponse): void {
  res.setHeader("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
}

/** A state-changing request must name this server as its origin. */
function requireSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin;
  const host = req.headers.host;
  let ok = false;
  if (typeof origin === "string" && typeof host === "string") {
    try {
      ok = new URL(origin).host === host;
    } catch {
      ok = false;
    }
  }
  if (!ok) throw new CountersignError("COUNTERSIGN_E_FORBIDDEN", "request did not come from this dashboard");
}

function requireSession(db: Db, req: IncomingMessage): Session {
  const id = cookie(req, SESSION_COOKIE);
  const session = id === undefined ? undefined : sessionFor(db, id);
  if (!session) throw new CountersignError("COUNTERSIGN_E_AUTH", "please log in");
  return session;
}

function requireCsrf(req: IncomingMessage, session: Session): void {
  const presented = req.headers["x-csrf-token"];
  if (!csrfMatches(session, typeof presented === "string" ? presented : undefined)) {
    throw new CountersignError("COUNTERSIGN_E_FORBIDDEN", "missing or wrong CSRF token; reload the page");
  }
}

async function serveStatic(res: ServerResponse, entry: { file: string; type: string }): Promise<void> {
  const body = await readFile(new URL(`../../dashboard/${entry.file}`, import.meta.url));
  res.writeHead(200, { "content-type": entry.type });
  res.end(body);
}

function sessionBody(db: Db, session: Session): unknown {
  return { login: session.login, csrf: session.csrf, projects: membershipsOf(db, session.userId) };
}

function optionalText(v: unknown): string | undefined {
  return v === undefined ? undefined : str(v);
}

export async function handleDashboard(
  db: Db,
  sse: SseHub,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const path = url.pathname;
  const method = req.method ?? "GET";
  securityHeaders(res);

  const asset = STATIC[path];
  if (method === "GET" && asset) {
    await serveStatic(res, asset);
    return;
  }
  if (!path.startsWith("/dash/api/")) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const route = path.slice("/dash/api/".length);
  if (method === "POST") requireSameOrigin(req);

  // Routes that work without a session.
  if (method === "POST" && route === "login") {
    const body = requireFields(await readJson(req), ["login", "password"], "login");
    const s = login(db, str(body["login"]), str(body["password"]));
    setSessionCookie(res, s);
    const session = sessionFor(db, s.sessionId);
    sendJson(res, 200, session ? sessionBody(db, session) : {});
    return;
  }
  if (method === "POST" && route === "invite/accept") {
    const body = requireFields(await readJson(req), ["token", "login", "password"], "invite");
    const userId = acceptInvite(db, str(body["token"]), str(body["login"]), str(body["password"]));
    const s = sessionAfterInvite(db, userId);
    setSessionCookie(res, s);
    const session = sessionFor(db, s.sessionId);
    sendJson(res, 200, session ? sessionBody(db, session) : {});
    return;
  }

  const session = requireSession(db, req);
  if (method === "POST") requireCsrf(req, session);
  const userId = session.userId;

  if (method === "GET" && route === "session") {
    sendJson(res, 200, sessionBody(db, session));
    return;
  }
  if (method === "POST" && route === "logout") {
    const id = cookie(req, SESSION_COOKIE);
    if (id !== undefined) endSession(db, id);
    clearSessionCookie(res);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (method === "POST" && route === "password") {
    const body = requireFields(await readJson(req), ["current", "next"], "password");
    changePassword(db, userId, str(body["current"]), str(body["next"]));
    clearSessionCookie(res);
    sendJson(res, 200, { ok: true, loggedOut: true });
    return;
  }

  const m = /^projects\/([^/]+)(?:\/(.*))?$/.exec(route);
  if (!m) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const projectId = m[1]!;
  const rest = m[2] ?? "";

  if (method === "GET") {
    if (rest === "overview") return sendJson(res, 200, svc.overview(db, userId, projectId));
    if (rest === "people") return sendJson(res, 200, svc.people(db, userId, projectId));
    if (rest === "threads") return sendJson(res, 200, { threads: svc.threads(db, userId, projectId) });
    if (rest === "threads/archived") return sendJson(res, 200, { threads: svc.threads(db, userId, projectId, true) });
    const t = /^threads\/([^/]+)$/.exec(rest);
    if (t) return sendJson(res, 200, svc.thread(db, userId, projectId, t[1]!));
    if (rest === "escalations") {
      const s = url.searchParams.get("state");
      const state = s === null ? undefined : oneOf<EscalationState>(s, ESCALATION_STATES, "state");
      return sendJson(res, 200, { escalations: svc.escalations(db, userId, projectId, state) });
    }
    if (rest === "lessons") {
      const s = url.searchParams.get("status");
      const status = s === null ? undefined : oneOf<LessonStatus>(s, LESSON_STATUSES, "status");
      return sendJson(res, 200, { lessons: svc.lessons(db, userId, projectId, status) });
    }
    if (rest === "audit") {
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const beforeText = url.searchParams.get("before");
      const before = beforeText === null ? undefined : Number(beforeText);
      if (!Number.isFinite(limit) || (before !== undefined && !Number.isInteger(before))) {
        throw new CountersignError("COUNTERSIGN_E_SCHEMA", "limit and before must be numbers");
      }
      return sendJson(res, 200, { lines: svc.audit(db, userId, projectId, limit, before) });
    }
    if (rest === "drafts") {
      const s = url.searchParams.get("state");
      const state = s === null ? undefined : oneOf<DraftState>(s, ["pending", "sent", "discarded"], "state");
      return sendJson(res, 200, { drafts: svc.drafts(db, userId, projectId, state) });
    }
    if (rest === "done-reports") {
      const s = url.searchParams.get("status");
      const status = s === null ? undefined : oneOf<DoneStatus>(s, DONE_STATUSES, "status");
      return sendJson(res, 200, { reports: svc.doneReports(db, userId, projectId, status) });
    }
    if (rest === "settings") return sendJson(res, 200, svc.settings(db, userId, projectId));
    if (rest === "events") {
      svc.requireMember(db, userId, projectId);
      const id = cookie(req, SESSION_COOKIE) ?? "";
      // Without touching the session: events alone must not keep an idle login alive.
      sse.add(projectId, res, () => holds(() => sessionFor(db, id, false) && svc.requireMember(db, userId, projectId)));
      return;
    }
    return sendJson(res, 404, { error: "not found" });
  }

  if (method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
  const body = await readJson(req);

  if (rest === "members") {
    requireFields(body, ["displayName", "humanRole"], "member");
    const role = oneOf<HumanRole>(body["humanRole"], svc.HUMAN_ROLES, "humanRole");
    const { member, invite } = svc.addMember(db, userId, projectId, str(body["displayName"]), role);
    return sendJson(res, 200, { member, invite: { token: invite.token, expiresAt: invite.expiresAt } });
  }
  const mem = /^members\/([^/]+)\/(invite|role)$/.exec(rest);
  if (mem) {
    if (mem[2] === "invite") {
      const invite = svc.reinvite(db, userId, projectId, mem[1]!);
      return sendJson(res, 200, { invite: { token: invite.token, expiresAt: invite.expiresAt } });
    }
    requireFields(body, ["humanRole"], "role");
    const role = oneOf<HumanRole>(body["humanRole"], svc.HUMAN_ROLES, "humanRole");
    return sendJson(res, 200, { member: svc.setMemberRole(db, userId, projectId, mem[1]!, role) });
  }
  if (rest === "agents") {
    requireFields(body, ["role", "kind"], "agent");
    const kind = oneOf<AgentKind>(body["kind"], svc.AGENT_KINDS, "kind");
    const memberId = body["memberId"] === undefined || body["memberId"] === null ? null : str(body["memberId"]);
    return sendJson(res, 200, svc.issueToken(db, userId, projectId, { memberId, role: str(body["role"]), kind }));
  }
  const agent = /^agents\/([^/]+)\/revoke$/.exec(rest);
  if (agent) return sendJson(res, 200, { revoked: svc.revokeToken(db, userId, projectId, agent[1]!) });

  const esc = /^escalations\/([^/]+)\/(resolve|dismiss)$/.exec(rest);
  if (esc) {
    const id = esc[1]!;
    if (esc[2] === "resolve") {
      requireFields(body, ["ruling"], "resolve");
      const result = svc.resolve(db, userId, projectId, id, str(body["ruling"]));
      sse.publish(projectId, "escalation", { kind: "resolved", escalationId: id, threadId: result.escalation.threadId });
      sse.publish(projectId, "lesson", { kind: "drafted", lessonId: result.lesson.id });
      return sendJson(res, 200, result);
    }
    const escalation = svc.dismiss(db, userId, projectId, id);
    sse.publish(projectId, "escalation", { kind: "dismissed", escalationId: id, threadId: escalation.threadId });
    return sendJson(res, 200, { escalation });
  }
  const draft = /^drafts\/([^/]+)\/(approve|discard)$/.exec(rest);
  if (draft) {
    const id = draft[1]!;
    if (draft[2] === "approve") {
      const result = svc.approveDraftAction(db, userId, projectId, id);
      sse.publish(projectId, "draft", { kind: "approved", draftId: id, threadId: result.draft.threadId });
      sse.publish(projectId, "message", { kind: "reply", threadId: result.draft.threadId });
      sse.publish(projectId, "lesson", { kind: "drafted", lessonId: result.lesson.id });
      return sendJson(res, 200, result);
    }
    const discarded = svc.discardDraftAction(db, userId, projectId, id);
    sse.publish(projectId, "draft", { kind: "discarded", draftId: id, threadId: discarded.threadId });
    return sendJson(res, 200, { draft: discarded });
  }
  const lesson = /^lessons\/([^/]+)\/([a-z]+)$/.exec(rest);
  if (lesson) {
    const action = oneOf<svc.LessonAction>(lesson[2], svc.LESSON_ACTIONS, "action");
    const result = svc.lessonAction(db, userId, projectId, lesson[1]!, action, optionalText(body["text"]));
    sse.publish(projectId, "lesson", { kind: action, lessonId: result.id });
    return sendJson(res, 200, { lesson: result });
  }
  const thread = /^threads\/([^/]+)\/(export|delete|archive|unarchive)$/.exec(rest);
  if (thread) {
    const id = thread[1]!;
    if (thread[2] === "export") return sendJson(res, 200, svc.exportThreadAction(db, userId, projectId, id));
    if (thread[2] !== "delete") {
      const archived = thread[2] === "archive";
      svc.archiveThreadAction(db, userId, projectId, id, archived);
      sse.publish(projectId, "message", { kind: thread[2], threadId: id });
      return sendJson(res, 200, { archived });
    }
    svc.deleteThreadAction(db, userId, projectId, id);
    sse.publish(projectId, "message", { kind: "deleted", threadId: id });
    return sendJson(res, 200, { deleted: true });
  }
  if (rest === "settings/retention") {
    requireFields(body, ["days"], "retention");
    const days = body["days"] === "forever" ? null : Number(body["days"]);
    return sendJson(res, 200, { retentionDays: svc.changeRetention(db, userId, projectId, days) });
  }
  if (rest === "settings/caps") {
    requireFields(body, ["name", "value"], "cap");
    return sendJson(res, 200, { caps: svc.changeCap(db, userId, projectId, str(body["name"]), Number(body["value"])) });
  }
  if (rest === "settings/cohort") {
    requireFields(body, ["required"], "cohort");
    if (typeof body["required"] !== "boolean") {
      throw new CountersignError("COUNTERSIGN_E_SCHEMA", "required must be true or false");
    }
    return sendJson(res, 200, { cohortRequired: svc.setCohortRequired(db, userId, projectId, body["required"]) });
  }
  sendJson(res, 404, { error: "not found" });
}
