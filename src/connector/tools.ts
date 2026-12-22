import type { HubClient } from "./hubClient.ts";
import type { CohortClient } from "./cohort/client.ts";
import { fenceTeamMemory } from "../shared/fence.ts";
import { clampWaitMs, waitForAnswer, DEFAULT_TOOL_TIMEOUT_MS } from "./ask.ts";
import { runGate, type GateConfig, type Ref } from "./gate/gate.ts";
import { DEFAULT_NEVER_SHARE_GLOBS, matchesNeverShare } from "./gate/globs.ts";
import { runDoneCheck, type DoneClaims } from "./donecheck/check.ts";
import { resetBaseline } from "./donecheck/baseline.ts";
import { MAX_REPORT_BYTES, type DoneStatus } from "../shared/donecheck.ts";

export interface ToolOptions {
  /** The MCP tool timeout (ms) a blocking cs_ask must finish inside. */
  toolTimeoutMs?: number;
  /** Privacy-gate configuration (never-share globs, caps, confirm-before-send). */
  gate?: GateConfig;
  /** The project whose work `cs_report_done` checks. Defaults to the current directory. */
  projectDir?: string;
}

/** Leave this much of the tool timeout for everything in a done report except the tests. */
const DONE_CHECK_GUARD_MS = 60_000;

function parseClaims(a: Record<string, unknown>): DoneClaims {
  const tests = Array.isArray(a["tests"]) ? a["tests"] : [];
  return {
    summary: str(a["summary"]),
    done: strArray(a["done"]),
    notDone: strArray(a["not_done"]),
    tests: tests
      .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null)
      .map((t) => ({ command: str(t["command"]), result: str(t["result"]) })),
    filesChanged: strArray(a["files_changed"]),
  };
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
 * (book section 3.5). `cs_report_done` runs the done-check on this machine before reporting.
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
      name: "cs_report_done",
      description:
        "Report finished work to the lead. Your changes are compared with git and the project's tests are " +
        "re-run first; the report is then marked verified, contradicted or unverifiable. Say plainly what is not done.",
      inputSchema: {
        type: "object",
        properties: {
          summary: { type: "string" },
          done: { type: "array", items: { type: "string" } },
          not_done: { type: "array", items: { type: "string" } },
          tests: {
            type: "array",
            items: {
              type: "object",
              properties: { command: { type: "string" }, result: { type: "string" } },
              required: ["command", "result"],
            },
          },
          files_changed: {
            type: "array",
            items: { type: "string" },
            description: "Paths from the repository root.",
          },
        },
        required: ["summary", "done", "not_done", "tests", "files_changed"],
      },
      handler: async (a) => {
        const claims = parseClaims(a);
        const globs = opts.gate?.neverShareGlobs ?? DEFAULT_NEVER_SHARE_GLOBS;
        const withheldPaths = claims.filesChanged.filter((p) => matchesNeverShare(p, globs));
        const text = [
          claims.summary,
          ...claims.done,
          ...claims.notDone,
          ...claims.tests.flatMap((t) => [t.command, t.result]),
          ...claims.filesChanged,
        ].join("\n");
        const gate = runGate(text, [], { ...opts.gate, maxBytes: Math.min(opts.gate?.maxBytes ?? MAX_REPORT_BYTES, MAX_REPORT_BYTES) });
        if (!gate.allowed) return { blocked: true, reason: gate.reason, gateReport: gate.report };

        const projectDir = opts.projectDir ?? process.cwd();
        const maxTestSeconds = Math.max(toolTimeoutMs - DONE_CHECK_GUARD_MS, toolTimeoutMs / 2) / 1000;
        const { check, hints } = await runDoneCheck(projectDir, claims, { maxTestSeconds, neverShareGlobs: globs });
        const sent = (await client.reportDone({
          ...claims,
          filesChanged: claims.filesChanged.filter((p) => !withheldPaths.includes(p)),
          doneCheck: check,
          gateReport: { ...gate.report, blockedPaths: withheldPaths },
        })) as { threadId: string; reportId: string; status: DoneStatus };

        // A contradicted report leaves the work open: the next report is checked from the same start.
        if (sent.status !== "contradicted") {
          try {
            resetBaseline(projectDir);
          } catch {
            // The report was delivered; the next one simply covers this work again.
          }
        }
        return { ...sent, donecheck: check, hints };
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
