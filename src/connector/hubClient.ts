import { CountersignError } from "../shared/errors.ts";
import { checkHubUrl } from "./config.ts";
import type { DoneCheck } from "../shared/donecheck.ts";

export interface HubClientConfig {
  /** Base URL of the hub, for example `http://127.0.0.1:8787`. */
  baseUrl: string;
  /** The agent's bearer token. */
  token: string;
}

export interface AskArgs {
  toRole: string;
  body: string;
  subject?: string;
  refs?: unknown;
  cohortRefs?: unknown;
  gateReport?: unknown;
}

export interface ReplyArgs {
  threadId: string;
  body: string;
  refs?: unknown;
  cohortRefs?: unknown;
  gateReport?: unknown;
}

export interface SuggestLessonArgs {
  text: string;
  threadId?: string;
  cohortRefs?: unknown;
}

export interface PostArgs {
  body: string;
  subject?: string;
  refs?: unknown;
  cohortRefs?: unknown;
  gateReport?: unknown;
}

export interface DoneReportArgs {
  summary: string;
  done: string[];
  notDone: string[];
  tests: { command: string; result: string }[];
  filesChanged: string[];
  doneCheck: DoneCheck;
  gateReport?: unknown;
}

interface ErrorBody {
  error?: string;
  code?: string;
}

/**
 * A thin HTTP client for the Countersign hub. It carries one agent's bearer
 * token and turns any non-2xx response into a `CountersignError`. The hub only
 * ever sees what the connector sends, so this client does not read local files.
 */
export class HubClient {
  readonly #cfg: HubClientConfig;

  constructor(cfg: HubClientConfig) {
    this.#cfg = { ...cfg, baseUrl: checkHubUrl(cfg.baseUrl) };
  }

  async #send(method: string, path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#cfg.token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(this.#cfg.baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = {};
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }
    if (!res.ok) {
      const e = data as ErrorBody;
      throw new CountersignError(e.code ?? "COUNTERSIGN_E_HUB", `hub ${res.status}: ${e.error ?? text}`);
    }
    return data;
  }

  /** Who this token belongs to. Also the way to check that a token works. */
  me(): Promise<unknown> {
    return this.#send("GET", "/api/me");
  }

  /** Open a thread and ask a role a question. */
  ask(args: AskArgs): Promise<unknown> {
    return this.#send("POST", "/api/ask", {
      toRole: args.toRole,
      body: args.body,
      subject: args.subject,
      refs: args.refs,
      cohortRefs: args.cohortRefs,
      gateReport: args.gateReport,
    });
  }

  /** Reply in an existing thread. */
  reply(args: ReplyArgs): Promise<unknown> {
    return this.#send("POST", "/api/reply", {
      threadId: args.threadId,
      body: args.body,
      refs: args.refs,
      cohortRefs: args.cohortRefs,
      gateReport: args.gateReport,
    });
  }

  /** Tell the lead this agent is blocked. */
  blocker(args: PostArgs): Promise<unknown> {
    return this.#send("POST", "/api/blocker", args);
  }

  /** Send a message to every other agent in the project (lead only). */
  broadcast(args: PostArgs): Promise<unknown> {
    return this.#send("POST", "/api/broadcast", args);
  }

  /** Report finished work with the done-check's evidence. The hub decides the status. */
  reportDone(args: DoneReportArgs): Promise<unknown> {
    return this.#send("POST", "/api/done-reports", args);
  }

  /** List the project's escalations, optionally by state (lead only). */
  listEscalations(state?: string): Promise<unknown> {
    return this.#send("GET", `/api/escalations${state ? `?state=${encodeURIComponent(state)}` : ""}`);
  }

  /** Hand a thread to a human (used by the head responder when policy says escalate). */
  escalate(threadId: string, reason: string): Promise<unknown> {
    return this.#send("POST", "/api/escalations", { threadId, reason });
  }

  /** Store a held answer draft for the lead's approval (head responder, lead token). */
  createDraft(args: {
    threadId: string;
    answer: string;
    refs?: unknown;
    cohortRefs?: unknown;
    confidence: number;
    gateReport?: unknown;
  }): Promise<unknown> {
    return this.#send("POST", "/api/drafts", {
      threadId: args.threadId,
      answer: args.answer,
      refs: args.refs,
      cohortRefs: args.cohortRefs,
      confidence: args.confidence,
      gateReport: args.gateReport,
    });
  }

  /**
   * Follow the project's server-sent events, calling `onEvent` with each event name, until
   * the stream ends or `signal` aborts. Rejects on a non-2xx response.
   */
  async events(onEvent: (event: string) => void, signal?: AbortSignal): Promise<void> {
    const res = await fetch(`${this.#cfg.baseUrl}/api/events`, {
      headers: { authorization: `Bearer ${this.#cfg.token}` },
      signal,
    });
    if (!res.ok || !res.body) {
      throw new CountersignError("COUNTERSIGN_E_HUB", `hub ${String(res.status)}: event stream refused`);
    }
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, end);
        buf = buf.slice(end + 2);
        const line = frame.split("\n").find((l) => l.startsWith("event: "));
        if (line) onEvent(line.slice(7));
      }
    }
  }

  /** Fetch this agent's unread inbox. */
  inbox(): Promise<unknown> {
    return this.#send("GET", "/api/inbox");
  }

  /** Mark a delivered message read. */
  read(messageId: string): Promise<unknown> {
    return this.#send("POST", "/api/read", { messageId });
  }

  /** Suggest a lesson for the lead to approve (the `cs_lesson` path). */
  suggestLesson(args: SuggestLessonArgs): Promise<unknown> {
    return this.#send("POST", "/api/lessons/suggest", {
      text: args.text,
      threadId: args.threadId,
      cohortRefs: args.cohortRefs,
    });
  }

  /** List the project's lessons in one state (lead only). */
  listLessons(status: "approved" | "claimed"): Promise<unknown> {
    return this.#send("GET", `/api/lessons?status=${status}`);
  }

  /** Claim an approved lesson, so that only this machine proposes it (lead only). */
  claimLesson(lessonId: string): Promise<unknown> {
    return this.#send("POST", `/api/lessons/${encodeURIComponent(lessonId)}/claim`, {});
  }

  /** Report what happened to a claimed lesson (lead only). */
  lessonOutcome(lessonId: string, claimToken: string, result: "proposed" | "failed", detail: string): Promise<unknown> {
    return this.#send("POST", `/api/lessons/${encodeURIComponent(lessonId)}/outcome`, { claimToken, result, detail });
  }

  /** Report this agent's own Cohort status to the hub. */
  reportCohortStatus(status: string): Promise<unknown> {
    return this.#send("POST", "/api/cohort-status", { status });
  }
}
