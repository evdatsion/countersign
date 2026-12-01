import type { HubClient } from "./hubClient.ts";
import type { CohortClient } from "./cohort/client.ts";
import { fenceTeamMemory } from "../shared/fence.ts";
import { clampWaitMs, waitForAnswer, DEFAULT_TOOL_TIMEOUT_MS } from "./ask.ts";

export interface ToolOptions {
  /** The MCP tool timeout (ms) a blocking cs_ask must finish inside. */
  toolTimeoutMs?: number;
}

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
 * (book section 3.5). Tools tied to later phases (blocker, done report, broadcast) arrive
 * with those phases.
 */
export function buildTools(client: HubClient, cohort?: CohortClient, opts: ToolOptions = {}): McpTool[] {
  const memoryUnavailable = (): string =>
    fenceTeamMemory("cohort", new Date().toISOString(), "(team memory unavailable)");
  const toolTimeoutMs = opts.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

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
          cohort_refs: { type: "array", items: { type: "string" } },
          wait_minutes: { type: "number" },
        },
        required: ["to", "question"],
      },
      handler: async (a) => {
        const asked = (await client.ask({
          toRole: str(a["to"]),
          body: str(a["question"]),
          cohortRefs: a["cohort_refs"],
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
          cohort_refs: { type: "array", items: { type: "string" } },
        },
        required: ["thread_id", "body"],
      },
      handler: (a) =>
        client.reply({ threadId: str(a["thread_id"]), body: str(a["body"]), cohortRefs: a["cohort_refs"] }),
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
      handler: (a) =>
        client.suggestLesson({
          text: str(a["text"]),
          threadId: a["thread_id"] === undefined ? undefined : str(a["thread_id"]),
          cohortRefs: a["cohort_refs"],
        }),
    },
  ];
}
