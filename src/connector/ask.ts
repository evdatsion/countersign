/**
 * Ask-and-wait support for `cs_ask` (book sections 3.3, 6.1). A blocking ask must return
 * strictly inside the MCP tool timeout, so the wait is clamped to end at least
 * {@link TIMEOUT_GUARD_MS} before it (spike S4 established that `MCP_TOOL_TIMEOUT` governs
 * a blocking tool, and that the ~60 s default would otherwise abort the call).
 */

/** Finish the wait at least this long before the MCP tool timeout. */
export const TIMEOUT_GUARD_MS = 60_000;

/** Default MCP tool timeout assumed when none is configured. */
export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

/**
 * Clamp a requested wait (in minutes) to a millisecond budget that ends at least
 * {@link TIMEOUT_GUARD_MS} before `timeoutMs`. Returns 0 for a non-positive or missing
 * request (a plain non-blocking ask).
 */
export function clampWaitMs(requestedMinutes: number, timeoutMs: number): number {
  if (!Number.isFinite(requestedMinutes) || requestedMinutes <= 0) return 0;
  const maxMs = Math.max(0, timeoutMs - TIMEOUT_GUARD_MS);
  return Math.min(Math.floor(requestedMinutes * 60_000), maxMs);
}

interface AnswerMessage {
  id: string;
  threadId: string;
  type: string;
  body: string;
}
interface InboxResponse {
  messages?: AnswerMessage[];
}
interface AnswerPoller {
  inbox: () => Promise<unknown>;
  read: (id: string) => Promise<unknown>;
}

export interface WaitOptions {
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** Message types that settle an ask: an agent's answer or a human's ruling. */
const ANSWER_TYPES: readonly string[] = ["answer", "escalation_note"];

/**
 * Poll the agent's inbox for an answer (or a human ruling) in the given thread, up to `waitMs`. Returns the
 * answer body (marking it read) or null if none arrived in time. The clock and sleep are
 * injectable so the loop is testable without real time.
 */
export async function waitForAnswer(
  client: AnswerPoller,
  threadId: string,
  waitMs: number,
  opts: WaitOptions = {},
): Promise<string | null> {
  const pollMs = opts.pollMs ?? 2_000;
  const now = opts.now ?? ((): number => Date.now());
  const sleep = opts.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
  const deadline = now() + waitMs;
  for (;;) {
    const res = (await client.inbox()) as InboxResponse;
    const answer = (res.messages ?? []).find((m) => m.threadId === threadId && ANSWER_TYPES.includes(m.type));
    if (answer) {
      try {
        await client.read(answer.id);
      } catch {
        /* a failed ack is harmless; the message simply redelivers */
      }
      return answer.body;
    }
    const remaining = deadline - now();
    if (remaining <= 0) return null;
    await sleep(Math.min(pollMs, remaining));
  }
}
