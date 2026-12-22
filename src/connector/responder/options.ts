import { CONNECTOR_DIR } from "../config.ts";
import { DEFAULT_NEVER_SHARE_GLOBS } from "../gate/globs.ts";
import type { ModelRunInput } from "./runner.ts";

export interface SdkModelConfig {
  /** The lead's Anthropic API key, from the keychain. */
  apiKey: string;
  /** Claude model id; defaults to the SDK/CLI default when omitted. */
  model?: string;
  /** Turn cap, a safety net on top of the budget. */
  maxTurns?: number;
}

/** All it needs: looking through the checkout. Web tools could carry code to a site a question names. */
const TOOLS = ["Read", "Grep", "Glob"];

/** Tools that could change the checkout or run commands; denied for defence in depth. */
const DENIED_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit", "Bash", "KillShell"];

/** Only model requests leave the machine: no usage data, error reports or update checks. */
const QUIET = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
};

/** The Agent SDK options for one run, kept apart from the SDK so they can be tested without it. */
export function sdkOptions(config: SdkModelConfig, input: ModelRunInput, env: NodeJS.ProcessEnv = process.env) {
  const childEnv: NodeJS.ProcessEnv = { ...env, ...QUIET, ANTHROPIC_API_KEY: config.apiKey };
  delete childEnv["CLAUDE_CODE_ENABLE_TELEMETRY"]; // the person's own exporter is for their sessions
  const hidden = [`${CONNECTOR_DIR}/**`, ...(input.neverShare ?? DEFAULT_NEVER_SHARE_GLOBS)];
  return {
    cwd: input.cwd,
    permissionMode: "plan" as const,
    permissionPrompts: "none" as const,
    tools: TOOLS,
    strictMcpConfig: true, // and no MCP servers, whatever the project or machine configures
    disallowedTools: DENIED_TOOLS,
    // A question comes from another machine; it must not be able to have these files quoted.
    settings: { permissions: { deny: hidden.map((glob) => `Read(${glob})`) } },
    maxBudgetUsd: input.maxBudgetUsd,
    maxTurns: config.maxTurns ?? 12,
    // Do not load the machine's own Claude settings; the responder is self-contained.
    settingSources: [],
    env: childEnv,
    ...(config.model ? { model: config.model } : {}),
  };
}
