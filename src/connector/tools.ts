import type { HubClient } from "./hubClient.ts";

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

/**
 * Build the `cs_*` tools the connector exposes to the local agent. Each maps to
 * one hub endpoint through the given client. More tools (blocker, done report,
 * broadcast, shared context) arrive with their phases.
 */
export function buildTools(client: HubClient): McpTool[] {
  return [
    {
      name: "cs_ask",
      description: "Ask a role (for example 'lead') a question. Returns the thread id.",
      inputSchema: {
        type: "object",
        properties: { to: { type: "string" }, question: { type: "string" } },
        required: ["to", "question"],
      },
      handler: (a) => client.ask({ toRole: str(a["to"]), body: str(a["question"]) }),
    },
    {
      name: "cs_reply",
      description: "Reply in an existing thread.",
      inputSchema: {
        type: "object",
        properties: { thread_id: { type: "string" }, body: { type: "string" } },
        required: ["thread_id", "body"],
      },
      handler: (a) => client.reply({ threadId: str(a["thread_id"]), body: str(a["body"]) }),
    },
    {
      name: "cs_inbox",
      description: "List this agent's unread messages.",
      inputSchema: { type: "object", properties: {} },
      handler: () => client.inbox(),
    },
  ];
}
