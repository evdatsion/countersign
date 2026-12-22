import type { Budget } from "./budget.ts";
import { buildPrompt, type PromptMessage } from "./prompt.ts";
import { parseResult, type ResponderResult } from "./result.ts";
import { decide, type PolicyConfig } from "./policy.ts";
import { runGate, type GateConfig, type Ref } from "../gate/gate.ts";
import type { CohortClient } from "../cohort/client.ts";
import { fenceTeamMemory } from "../../shared/fence.ts";
import { isString } from "../../shared/schema.ts";
import { CountersignError } from "../../shared/errors.ts";

/** What the model returns for one question. */
export interface ModelRunResult {
  /** The model's final text; parsed into a {@link ResponderResult}. */
  text: string;
  /** The run's estimated cost in USD. */
  costUsd: number;
}

export interface ModelRunInput {
  prompt: string;
  cwd: string;
  /** The most this run may spend; handed to the SDK so it stops at the cap. */
  maxBudgetUsd: number;
  /** Paths the model must not read. */
  neverShare?: readonly string[];
}

/** The read-only model the responder drives. The real one wraps the Agent SDK; tests fake it. */
export interface ResponderModel {
  run(input: ModelRunInput): Promise<ModelRunResult>;
}

/** The hub operations the responder needs. `HubClient` satisfies this structurally. */
export interface ResponderHub {
  inbox(): Promise<unknown>;
  reply(args: { threadId: string; body: string; refs?: unknown; cohortRefs?: unknown; gateReport?: unknown }): Promise<unknown>;
  escalate(threadId: string, reason: string): Promise<unknown>;
  createDraft(args: {
    threadId: string;
    answer: string;
    refs?: unknown;
    cohortRefs?: unknown;
    confidence: number;
    gateReport?: unknown;
  }): Promise<unknown>;
  read(messageId: string): Promise<unknown>;
}

export interface ResponderDeps {
  hub: ResponderHub;
  model: ResponderModel;
  budget: Budget;
  /** The lead's local checkout; the model reads code there. */
  cwd: string;
  cohort?: CohortClient;
  /** Already-fenced project brief to include in every prompt. */
  brief?: string;
  gate?: GateConfig;
  /** How long a question waits for the lead's own session before the responder takes it. Default: not at all. */
  afterMs?: number;
  policy?: PolicyConfig;
  /** Send approved lessons to Cohort; called once per pass of the loop (book section 6.4). */
  sendLessons?: () => Promise<unknown>;
  log?: (message: string) => void;
}

export interface RespondSummary {
  handled: number;
  sent: number;
  held: number;
  escalated: number;
  /** Questions still left to the lead's own session. */
  waiting: number;
  /** Questions left untouched because the daily budget was exhausted. */
  skippedBudget: number;
}

interface InboxMessage {
  id: string;
  threadId: string;
  fromRole: string;
  type: string;
  body: string;
  createdAt: string;
}

/**
 * Pick the answerable questions out of a loosely-typed inbox response. A thread that someone
 * already answered, or that waits for a person, is not the responder's.
 */
function inboxQuestions(raw: unknown): InboxMessage[] {
  const messages = (raw as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return [];
  const out: InboxMessage[] = [];
  for (const m of messages) {
    if (typeof m !== "object" || m === null) continue;
    const r = m as Record<string, unknown>;
    const type = typeof r["type"] === "string" ? r["type"] : "";
    if (type !== "question" && type !== "blocker") continue;
    if (isString(r["threadState"]) && r["threadState"] !== "waiting") continue;
    if (typeof r["id"] !== "string" || typeof r["threadId"] !== "string") continue;
    out.push({
      id: r["id"],
      threadId: r["threadId"],
      fromRole: typeof r["fromRole"] === "string" ? r["fromRole"] : "teammate",
      type,
      body: typeof r["body"] === "string" ? r["body"] : "",
      createdAt: isString(r["createdAt"]) ? r["createdAt"] : "",
    });
  }
  return out;
}

/** Run the model once and charge its cost, whatever the outcome. */
async function runAndCharge(deps: ResponderDeps, prompt: string): Promise<ModelRunResult> {
  const run = await deps.model.run({ prompt, cwd: deps.cwd, maxBudgetUsd: deps.budget.perRunLimit(), neverShare: deps.gate?.neverShareGlobs });
  deps.budget.charge(run.costUsd);
  return run;
}

/**
 * Turn the model's text into a validated result, retrying once with a corrective nudge if
 * the first reply does not parse (book section 6.3). Throws `COUNTERSIGN_E_RESULT` if the
 * retry also fails, so the caller escalates.
 */
async function resultWithRetry(deps: ResponderDeps, prompt: string): Promise<ResponderResult> {
  const first = await runAndCharge(deps, prompt);
  try {
    return parseResult(first.text);
  } catch {
    const retryPrompt = `${prompt}\n\nYour last reply did not parse as the required JSON result object. Reply with ONLY that JSON object and nothing else.`;
    const second = await runAndCharge(deps, retryPrompt);
    return parseResult(second.text);
  }
}

/** Fetch the Cohort decisions for a question, fenced, or undefined when Cohort is absent. */
async function cohortFor(deps: ResponderDeps, question: string): Promise<string | undefined> {
  if (!deps.cohort) return undefined;
  const res = await deps.cohort.search(question);
  return fenceTeamMemory("cohort", new Date().toISOString(), res.text);
}

/**
 * Handle one question end to end: run the model, decide, then send, hold or escalate. The
 * answer's text and refs pass through the privacy gate before anything leaves the machine;
 * a gate block becomes an escalation rather than a silent drop.
 */
async function handleOne(all: ResponderDeps, m: InboxMessage): Promise<"sent" | "held" | "escalated"> {
  // Read the gate's settings once and first: a broken config must stop us before the model costs anything.
  const deps = { ...all, gate: { ...all.gate } };
  const cohort = await cohortFor(deps, m.body);
  const prompt = buildPrompt({
    threadId: m.threadId,
    question: { fromRole: m.fromRole, type: m.type, body: m.body } satisfies PromptMessage,
    brief: deps.brief,
    cohort,
  });

  let result: ResponderResult;
  try {
    result = await resultWithRetry(deps, prompt);
  } catch {
    await deps.hub.escalate(m.threadId, "the responder could not produce a valid result");
    return "escalated";
  }

  const choice = decide(result, m.body, deps.policy);
  if (choice.decision === "escalate") {
    await deps.hub.escalate(m.threadId, choice.reason ?? "escalated by policy");
    return "escalated";
  }

  const answer = result.answer ?? "";
  const gated = runGate(answer, result.refs as Ref[], deps.gate, result.cohortRefs);
  if (!gated.allowed) {
    await deps.hub.escalate(m.threadId, `the privacy gate blocked the answer: ${gated.reason ?? "blocked"}`);
    return "escalated";
  }

  if (choice.decision === "hold") {
    await deps.hub.createDraft({
      threadId: m.threadId,
      answer: gated.text,
      refs: gated.refs,
      cohortRefs: result.cohortRefs,
      confidence: result.confidence,
      gateReport: gated.report,
    });
    return "held";
  }

  await deps.hub.reply({
    threadId: m.threadId,
    body: gated.text,
    refs: gated.refs,
    cohortRefs: result.cohortRefs,
    gateReport: gated.report,
  });
  return "sent";
}

/**
 * Respond to every question waiting in the lead's inbox once. Stops taking new questions
 * when the daily budget is exhausted, leaving the rest for the human. A failure on one
 * question is logged and does not stop the others.
 */
export async function respondOnce(deps: ResponderDeps): Promise<RespondSummary> {
  const summary: RespondSummary = { handled: 0, sent: 0, held: 0, escalated: 0, waiting: 0, skippedBudget: 0 };
  const questions = inboxQuestions(await deps.hub.inbox());
  for (const m of questions) {
    if (Date.now() - Date.parse(m.createdAt) < (deps.afterMs ?? 0)) {
      summary.waiting += 1;
      continue;
    }
    if (!deps.budget.canSpend()) {
      summary.skippedBudget += 1;
      continue;
    }
    try {
      const outcome = await handleOne(deps, m);
      summary.handled += 1;
      summary[outcome] += 1;
      await deps.hub.read(m.id);
    } catch (err) {
      const reason = err instanceof CountersignError ? err.message : "failed to handle a question";
      deps.log?.(`responder: ${reason}`);
    }
  }
  return summary;
}

export interface LoopOptions {
  /** Milliseconds between polls. */
  intervalMs?: number;
  /** Stops the loop when it fires. */
  signal?: AbortSignal;
}

/** Poll the inbox on an interval until `signal` aborts. Each pass calls {@link respondOnce}. */
export async function runResponder(deps: ResponderDeps, opts: LoopOptions = {}): Promise<void> {
  const intervalMs = opts.intervalMs ?? 15_000;
  while (!opts.signal?.aborted) {
    try {
      await respondOnce(deps);
    } catch (err) {
      deps.log?.(`responder loop: ${err instanceof Error ? err.message : "error"}`);
    }
    try {
      await deps.sendLessons?.();
    } catch (err) {
      deps.log?.(`lessons: ${err instanceof Error ? err.message : "error"}`);
    }
    if (opts.signal?.aborted) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, intervalMs);
      opts.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}
