import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HubClient } from "./hubClient.ts";
import { loadConfig } from "./config.ts";

/**
 * Optional desktop notifier for the lead's machine (book section 9, Phase 5). It follows
 * the hub's event stream and, when an escalation opens, shows a desktop notification.
 * Events only prompt a fresh look at the open escalations; the notification says how many
 * need a human and never includes message text. It needs the lead agent's token.
 *
 *   node src/connector/notify.ts [project-dir]
 */

const TITLE = "Countersign";

/** The notification text: a count only, never anything an agent wrote. */
export function notificationText(count: number): string {
  return `${String(count)} ${count === 1 ? "thread needs" : "threads need"} you. Open the dashboard to see ${count === 1 ? "it" : "them"}.`;
}

/** The command that shows a desktop notification on this platform, or undefined. */
export function toastCommand(
  platform: NodeJS.Platform,
  text: string,
): { file: string; args: string[] } | undefined {
  switch (platform) {
    case "linux":
      return { file: "notify-send", args: [TITLE, text] };
    case "darwin":
      return {
        file: "osascript",
        args: ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", TITLE, text],
      };
    case "win32":
      return { file: "msg", args: ["*", `${TITLE}: ${text}`] };
    default:
      return undefined;
  }
}

/** Show a notification; falls back to a line on stderr if the platform can't. */
export function showToast(text: string, platform: NodeJS.Platform = process.platform): void {
  process.stderr.write(`${TITLE}: ${text}\n`);
  const cmd = toastCommand(platform, text);
  if (cmd) execFile(cmd.file, cmd.args, () => undefined);
}

/**
 * Tracks which open escalations the human was already told about, so each opened
 * escalation is announced once.
 */
export class EscalationWatcher {
  readonly #seen = new Set<string>();
  readonly #hub: Pick<HubClient, "listEscalations">;
  readonly #notify: (text: string) => void;

  constructor(hub: Pick<HubClient, "listEscalations">, notify: (text: string) => void) {
    this.#hub = hub;
    this.#notify = notify;
  }

  /** Look at the open escalations; notify if any are new. Returns how many are new. */
  async check(): Promise<number> {
    const res = (await this.#hub.listEscalations("open")) as { escalations?: { id: string }[] };
    const open = res.escalations ?? [];
    const fresh = open.filter((e) => !this.#seen.has(e.id));
    for (const e of fresh) this.#seen.add(e.id);
    if (fresh.length > 0) this.#notify(notificationText(open.length));
    return fresh.length;
  }
}

/** Follow the hub until stopped, reconnecting after a dropped stream. */
export async function watch(hub: HubClient, signal: AbortSignal, retryMs = 5_000): Promise<void> {
  const watcher = new EscalationWatcher(hub, (t) => showToast(t));
  while (!signal.aborted) {
    try {
      const stream = hub.events((event) => {
        if (event === "escalation") watcher.check().catch(() => undefined);
      }, signal);
      await watcher.check(); // anything opened while disconnected
      await stream;
    } catch (err) {
      if (signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      // A refused token will not start working by retrying.
      if (/hub 40[13]/.test(message)) throw err;
    }
    await new Promise((r) => setTimeout(r, retryMs));
  }
}

// Run only when executed directly, not when imported by tests.
const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  const cfg = loadConfig(process.argv[2] ?? process.cwd());
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());
  watch(new HubClient({ baseUrl: cfg.hubUrl, token: cfg.token }), controller.signal).catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
