import type { IncomingMessage, ServerResponse } from "node:http";
import { CountersignError, isCountersignError } from "../../shared/errors.ts";

const MAX_BODY = 64 * 1024;

export function statusFor(code: string): number {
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
    case "COUNTERSIGN_E_LOCKED":
      return 429;
    default:
      return 500;
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}

export function sendError(res: ServerResponse, err: unknown): void {
  if (isCountersignError(err)) {
    sendJson(res, statusFor(err.code), { error: err.message, code: err.code });
  } else {
    sendJson(res, 500, { error: "internal error" });
  }
}

export function bearer(req: IncomingMessage): string | null {
  const h = req.headers["authorization"];
  if (typeof h === "string" && h.startsWith("Bearer ")) return h.slice(7);
  return null;
}

export function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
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

export function str(v: unknown): string {
  return typeof v === "string" ? v : String(v);
}

/** Whether an access check still passes. */
export function holds(check: () => unknown): boolean {
  try {
    return Boolean(check());
  } catch {
    return false;
  }
}
