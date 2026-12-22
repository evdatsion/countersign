import type { HubClient } from "./hubClient.ts";
import type { CohortClient } from "./cohort/client.ts";
import { fenceTeamMemory } from "../shared/fence.ts";
import { clampWaitMs, waitForAnswer, DEFAULT_TOOL_TIMEOUT_MS } from "./ask.ts";
import { runGate, type GateConfig, type Ref } from "./gate/gate.ts";

export interface ToolOptions {
  /** The MCP tool timeout (ms) a blocking cs_ask must finish inside. */
  toolTimeoutMs?: number;
  /** Privacy-gate configuration (never-share globs, caps, confirm-before-send). */
  gate?: GateConfig;
}

/** Parse loosely-typed MCP ref input into gate Refs. */
function parseRefs(v: unknown): Ref[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
    .map((r) => ({
      path: str(r["path"]),
      commit: r["commit"] === undefined ? undefined : str(r["commit"]),
      note: r["note"] === undefined ? undefined : str(r["note"]),
      excerpt: r["excerpt"] === undefined ? undefined : str(r["excerpt"]),
      lines: Array.isArray(r["lines"]) && r["lines"].length === 2
        ? [Number(r["lines"][0]), Number(r["lines"][1])]
        : undefined,
    }));
}

const REF_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      path: { type: "string" },
      commit: { type: "string" },
      note: { type: "string" },
      excerpt: { type: "string" },
      lines: { type: "array", items: { type: "number" } },
    },
    required: ["path"],
  },
};

/** One MCP tool: its name, description, JSON input schema, and handler. */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : String(v);
}

function strArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(str);
  if (typeof v === "string") return [v];
  return [];
}

/**
 * Build the `cs_*` tools the connector exposes to the local agent (book section 6.1).
 * Messaging tools map to hub endpoints; `cs_context` and `cs_why` read the team memory
 * through the optional Cohort client and degrade to a plain note when it is absent
 * (book section 3.5). The done report arrives with the done-check phase.
 */
export function buildTools(client: HubClient, cohort?: CohortClient, opts: ToolOptions = {}): McpTool[] {
  const memoryUnavailable = (): string =>
    fenceTeamMemory("cohort", new Date().toISOString(), "(team memory unavailable)");
  const toolTimeoutMs = opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  /** Result returned to the agent when the privacy gate blocks a send (nothing is sent). */
  const blocked = (text: string, refs: Ref[], extra: string[] = []): { blocked: true; reason: string; gateReport: unknown } => {
    const g = runGate(text, refs, opts.gate, extra);
    return { blocked: true, reason: g.reason ?? "blocked by the privacy gate", gateReport: g.report };
  };

  return [
    {
      name: "cs_ask",
      description:
        "Ask a role (for example 'lead') a question. Optionally wait up to wait_minutes for a reply.",
      inputSchema: {
        type: "object",
        properties: {
          to: { type: "string" },
          question: { type: "string" },
          refs: REF_SCHEMA,
          cohort_refs: { type: "array", items: { type: "string" } },
          wait_minutes: { type: "number" },
        },
        required: ["to", "question"],
      },
      handler: async (a) => {
        const refs = parseRefs(a["refs"]);
        const extra = [str(a["to"]), ...strArray(a["cohort_refs"])];
        const gate = runGate(str(a["question"]), refs, opts.gate, extra);
        if (!gate.allowed) return blocked(str(a["question"]), refs, extra);
        const asked = (await client.ask({
          toRole: str(a["to"]),
          body: gate.text,
          refs: gate.refs,
          cohortRefs: a["cohort_refs"],
          gateReport: gate.report,
        })) as { threadId: string };
        const waitMs = clampWaitMs(Number(a["wait_minutes"] ?? 0), toolTimeoutMs);
        if (waitMs <= 0) return { ...asked, status: "sent" };
        const answer = await waitForAnswer(client, asked.threadId, waitMs);
        return answer === null
          ? { threadId: asked.threadId, status: "waiting" }
          : { threadId: asked.threadId, answer, status: "answered" };
      },
    },
    {
      name: "cs_reply",
      description: "Reply in an existing thread.",
      inputSchema: {
        type: "object",
        properties: {
          thread_id: { type: "string" },
          body: { type: "string" },
          refs: REF_SCHEMA,
          cohort_refs: { type: "array", items: { type: "string" } },
        },
        required: ["thread_id", "body"],
      },
      handler: (a) => {
        const refs = parseRefs(a["refs"]);
        const extra = strArray(a["cohort_refs"]);
        const gate = runGate(str(a["body"]), refs, opts.gate, extra);
        if (!gate.allowed) return Promise.resolve(blocked(str(a["body"]), refs, extra));
        return client.reply({
          threadId: str(a["thread_id"]),
          body: gate.text,
          refs: gate.refs,
          cohortRefs: a["cohort_refs"],
          gateReport: gate.report,
        });
      },
    },
    {
      name: "cs_blocker",
      description: "Tell the lead you are stuck: what blocks you and what you already tried.",
      inputSchema: {
        type: "object",
        properties: {
          summary: { type: "string" },
          tried: { type: "string" },
          refs: REF_SCHEMA,
        },
        required: ["summary", "tried"],
      },
      handler: (a) => {
        const refs = parseRefs(a["refs"]);
        const text = `${str(a["summary"])}\n\nTried: ${str(a["tried"])}`;
        const gate = runGate(text, refs, opts.gate);
        if (!gate.allowed) return Promise.resolve(blocked(text, refs));
        return client.blocker({ body: gate.text, refs: gate.refs, gateReport: gate.report });
      },
    },
    {
      name: "cs_broadcast",
      description: "Lead only: send a message to every other agent in the project.",
      inputSchema: {
        type: "object",
        properties: {
          body: { type: "string" },
          refs: REF_SCHEMA,
          cohort_refs: { type: "array", items: { type: "string" } },
        },
        required: ["body"],
      },
      handler: (a) => {
        const refs = parseRefs(a["refs"]);
        const extra = strArray(a["cohort_refs"]);
        const gate = runGate(str(a["body"]), refs, opts.gate, extra);
        if (!gate.allowed) return Promise.resolve(blocked(str(a["body"]), refs, extra));
        return client.broadcast({
          body: gate.text,
          refs: gate.refs,
          cohortRefs: a["cohort_refs"],
          gateReport: gate.report,
        });
      },
    },
    {
      name: "cs_inbox",
      description: "List this agent's unread messages.",
      inputSchema: { type: "object", properties: {} },
      handler: () => client.inbox(),
    },
    {
      name: "cs_context",
      description:
        "Fetch the team's verified decisions (Cohort) for the given topics, fenced as data.",
      inputSchema: {
        type: "object",
        properties: { topics: { type: "array", items: { type: "string" } } },
      },
      handler: async (a) => {
        if (!cohort) return { text: memoryUnavailable(), degraded: true };
        const query = strArray(a["topics"]).join(" ") || "project decisions";
        const res = await cohort.search(query);
        return {
          text: fenceTeamMemory("cohort", new Date().toISOString(), res.text),
          degraded: res.degraded ?? false,
        };
      },
    },
    {
      name: "cs_why",
      description: "Explain where a team decision came from (Cohort provenance), fenced as data.",
      inputSchema: {
        type: "object",
        properties: { cohort_id: { type: "string" } },
        required: ["cohort_id"],
      },
      handler: async (a) => {
        if (!cohort) return { text: memoryUnavailable(), degraded: true };
        const res = await cohort.why(str(a["cohort_id"]));
        return {
          text: fenceTeamMemory("cohort", new Date().toISOString(), res.text),
          degraded: res.degraded ?? false,
        };
      },
    },
    {
      name: "cs_lesson",
      description:
        "Suggest a lesson for the lead to approve into the team memory. Never written to Cohort directly.",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string" },
          thread_id: { type: "string" },
          cohort_refs: { type: "array", items: { type: "string" } },
        },
        required: ["text"],
      },
      handler: (a) => {
        const extra = strArray(a["cohort_refs"]);
        const gate = runGate(str(a["text"]), [], opts.gate, extra);
        if (!gate.allowed) return Promise.resolve(blocked(str(a["text"]), [], extra));
        return client.suggestLesson({
          text: gate.text,
          threadId: a["thread_id"] === undefined ? undefined : str(a["thread_id"]),
          cohortRefs: a["cohort_refs"],
        });
      },
    },
  ];
}
