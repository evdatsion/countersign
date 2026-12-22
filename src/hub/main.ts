import { readFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { openDb } from "./db/open.ts";
import { createHubServer } from "./http/server.ts";

/**
 * Start the hub (book section 3.1). It binds 127.0.0.1 unless told otherwise. Give a
 * TLS certificate and key to serve HTTPS directly, or put the hub behind your own
 * HTTPS reverse proxy. The dashboard's login cookie is marked Secure, so browsers send
 * it only over HTTPS (or to localhost).
 *
 *   node src/hub/main.ts --db <path> [--host 127.0.0.1] [--port 8787] [--tls-cert f --tls-key f]
 */
export interface ServeOptions {
  db: string;
  host: string;
  port: number;
  tlsCert?: string;
  tlsKey?: string;
}

export function parseServeArgs(argv: readonly string[]): ServeOptions {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      db: { type: "string" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "8787" },
      "tls-cert": { type: "string" },
      "tls-key": { type: "string" },
    },
    strict: true,
  });
  if (values.db === undefined) throw new Error("--db <path> is required");
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be 0-65535");
  if ((values["tls-cert"] === undefined) !== (values["tls-key"] === undefined)) {
    throw new Error("--tls-cert and --tls-key go together");
  }
  return { db: values.db, host: values.host, port, tlsCert: values["tls-cert"], tlsKey: values["tls-key"] };
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === entry) {
  const opts = parseServeArgs(process.argv.slice(2));
  const db = openDb(opts.db);
  const { server: plain } = createHubServer(db);
  const server =
    opts.tlsCert !== undefined && opts.tlsKey !== undefined
      ? createHttpsServer(
          { cert: readFileSync(opts.tlsCert), key: readFileSync(opts.tlsKey) },
          (req, res) => plain.emit("request", req, res),
        )
      : plain;
  server.listen(opts.port, opts.host, () => {
    const scheme = server === plain ? "http" : "https";
    process.stdout.write(`countersign hub listening on ${scheme}://${opts.host}:${String(opts.port)}\n`);
  });
}
