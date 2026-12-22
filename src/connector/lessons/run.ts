import { HubClient } from "../hubClient.ts";
import { loadConfig } from "../config.ts";
import { proposerFromEnv } from "./start.ts";

/** Entry point of the background proposer: one pass over the approved lessons, then exit. */
const cwd = process.cwd();
try {
  const config = loadConfig(cwd);
  const hub = new HubClient({ baseUrl: config.hubUrl, token: config.token });
  const send = proposerFromEnv(hub, cwd, process.env, (m) => process.stderr.write(`${m}\n`));
  await send?.();
} catch (err) {
  // Whatever was under way is in the journal, and the next pass picks it up.
  process.stderr.write(`lessons: ${err instanceof Error ? err.message : "failed"}\n`);
  process.exitCode = 1;
}
