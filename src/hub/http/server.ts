import {
  createServer as nodeCreateServer,
  type IncomingMessage,
  type ServerResponse,
  type Server,
} from "node:http";
import type { Db } from "../db/open.ts";
import { authenticate, type AuthContext } from "../auth.ts";
import { ask, reply, inbox, markMessageRead } from "../messaging.ts";
import { SseHub } from "../sse.ts";
import { requireFields } from "../../shared/schema.ts";
import { CountersignError, isCountersignError } from "../../shared/errors.ts";

const MAX_BODY = 64 * 1024;

function statusFor(code: string): number {
  switch (code) {
    case "COUNTERSIGN_E_AUTH":
    case "COUNTERSIGN_E_REVOKED":
      return 401;
    case "COUNTERSIGN_E_SCOPE":
      return 403;
    case "COUNTERSIGN_E_NOTFOUND":
      return 404;
    case "COUNTERSIGN_E_JSON":
    case "COUNTERSIGN_E_TOO_LARGE":
    case "COUNTERSIGN_E_SCHEMA":
      return 400;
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
    });
    sse.publish(ctx.projectId, "message", { kind: "reply", threadId: str(body["threadId"]) });
    sendJson(res, 200, result);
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
    sse.add(ctx.projectId, res);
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
