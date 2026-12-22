import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { loadConfig, type CohortSettings } from "../config.ts";

/**
 * Read-only client for the team's Cohort memory (book sections 3.5, 7.8).
 *
 * Countersign never opens the vault, never writes to it, and never imports Cohort's
 * engine. It only spawns the person's own `cohort-mcp` over stdio and speaks
 * newline-delimited JSON-RPC to it, exactly as the S10 spike proved. The only tools
 * used by {@link CohortClient} are read tools; the one write call lives in `propose.ts`. If Cohort is missing, down or incompatible, every call degrades to a
 * disabled result so the rest of Countersign keeps working.
 */

export interface CohortConfig {
  /** How to launch the person's cohort-mcp (command + args), e.g. node + engine path. */
  command: string;
  args: readonly string[];
  /** Cohort environment: COHORT_VAULT_DIR, COHORT_AGENT_ID, COHORT_AGENT_MODEL. */
  vaultDir: string;
  agentId: string;
  agentModel?: string;
  /** Milliseconds to allow for a single request before giving up. */
  timeoutMs?: number;
}

export interface CohortResult {
  ok: boolean;
  /** Fenced/plain text returned by the tool, or a short reason when unavailable. */
  text: string;
  /** Present and false only when Cohort could not be reached or errored. */
  degraded?: boolean;
}

interface RpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: { content?: { text?: string }[]; isError?: boolean };
  error?: { message?: string };
}

const DEFAULT_TIMEOUT_MS = 15_000;

function degraded(reason: string): CohortResult {
  return { ok: false, degraded: true, text: `team memory unavailable: ${reason}` };
}

/** One short-lived cohort-mcp session: spawn, handshake, call one tool, close. */
export async function callTool(
  cfg: CohortConfig,
  tool: string,
  args: Record<string, unknown>,
): Promise<CohortResult> {
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(cfg.command, [...cfg.args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        COHORT_VAULT_DIR: cfg.vaultDir,
        COHORT_AGENT_ID: cfg.agentId,
        ...(cfg.agentModel ? { COHORT_AGENT_MODEL: cfg.agentModel } : {}),
      },
    });
  } catch (err) {
    return degraded(err instanceof Error ? err.message : "spawn failed");
  }

  return await new Promise<CohortResult>((resolve) => {
    let settled = false;
    let buf = "";
    let nextId = 1;
    const pending = new Map<number, (m: RpcMessage) => void>();

    const finish = (result: CohortResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeAllListeners();
      try {
        child.stdin.end();
        child.kill();
      } catch {
        /* already gone */
      }
      resolve(result);
    };

    const timer = setTimeout(() => finish(degraded("timeout")), timeoutMs);

    const rpc = (method: string, params?: unknown): Promise<RpcMessage> =>
      new Promise((res) => {
        const id = nextId++;
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const notify = (method: string, params?: unknown): void => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    };

    child.on("error", (err: Error) => finish(degraded(err.message)));
    child.on("close", () => finish(degraded("cohort stopped before answering")));
    child.stdin.on("error", () => {
      /* the pipe broke because Cohort stopped; "close" reports it */
    });
    child.stderr.on("data", () => {
      /* swallow Cohort's logs; they are not ours to surface */
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: RpcMessage;
        try {
          msg = JSON.parse(line) as RpcMessage;
        } catch {
          continue;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      }
    });

    void (async () => {
      try {
        await rpc("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "countersign-connector", version: "0" },
        });
        notify("notifications/initialized", {});
        const res = await rpc("tools/call", { name: tool, arguments: args });
        if (res.error) {
          finish(degraded(res.error.message ?? "tool error"));
          return;
        }
        if (res.result?.isError) {
          finish(degraded("cohort reported an error"));
          return;
        }
        const text = (res.result?.content ?? []).map((c) => c.text ?? "").join("\n");
        finish({ ok: true, text });
      } catch (err) {
        finish(degraded(err instanceof Error ? err.message : "call failed"));
      }
    })();
  });
}

/**
 * This machine's Cohort settings: the environment if it names a Cohort, otherwise what
 * `connect` saved for the project. Undefined when Cohort is not set up.
 */
export function cohortSettings(env: NodeJS.ProcessEnv, projectDir: string): CohortSettings | undefined {
  const command = env["COUNTERSIGN_COHORT_CMD"];
  const vaultDir = env["COHORT_VAULT_DIR"];
  const lessonClass = env["COUNTERSIGN_COHORT_LESSON_CLASS"];
  if (command && vaultDir) {
    return {
      command,
      args: (env["COUNTERSIGN_COHORT_ARGS"] ?? "").split(" ").filter((s) => s.length > 0),
      vaultDir,
      agentId: env["COHORT_AGENT_ID"] ?? "countersign",
      agentModel: env["COHORT_AGENT_MODEL"],
      lessonClass,
    };
  }
  try {
    const saved = loadConfig(projectDir).cohort;
    return saved && { ...saved, lessonClass: lessonClass || saved.lessonClass };
  } catch {
    return undefined; // not connected
  }
}

/** A Cohort reader for the project, or undefined when Cohort is not set up. */
export function cohortFor(env: NodeJS.ProcessEnv, projectDir: string): CohortClient | undefined {
  const cfg = cohortSettings(env, projectDir);
  return cfg && new CohortClient(cfg);
}

/** A read-only view of Cohort. Each method opens a short-lived cohort-mcp session. */
export class CohortClient {
  readonly #cfg: CohortConfig;

  constructor(cfg: CohortConfig) {
    this.#cfg = cfg;
  }

  /** The project's verified decisions, for the session-start brief. */
  load(): Promise<CohortResult> {
    return callTool(this.#cfg, "cohort_load", {});
  }

  /** Verified decisions matching a query (cs_context). */
  search(query: string): Promise<CohortResult> {
    return callTool(this.#cfg, "cohort_search", { query });
  }

  /** The provenance of one decision (cs_why). The argument key is `id` (S10). */
  why(id: string): Promise<CohortResult> {
    return callTool(this.#cfg, "cohort_why", { id });
  }

  /** Cohort's own status for this agent. */
  status(): Promise<CohortResult> {
    return callTool(this.#cfg, "cohort_status", {});
  }
}
