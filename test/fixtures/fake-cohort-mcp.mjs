// Synthetic stand-in for the person's cohort-mcp, used by connector tests. It speaks the
// same newline-delimited JSON-RPC as the real engine but never touches a vault: it just
// echoes canned, fenced-looking text. This lets tests prove the Cohort CLIENT works and
// that Countersign never opens vault files, without depending on the real engine.
//
// With a folder as its argument it also keeps records there, like the real engine 0.1.0:
//   records.json    what was saved, by content-addressed id
//   calls.log       one line per cohort_propose call
//   mode            land (default) | pending | reject | error-after | crash-before | crash-after | hang-after | down
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const store = process.argv[2];
const at = (name) => join(store, name);
const mode = store && existsSync(at("mode")) ? readFileSync(at("mode"), "utf8").trim() : "land";
if (mode === "down") process.exit(1);
const records = () => (existsSync(at("records.json")) ? JSON.parse(readFileSync(at("records.json"), "utf8")) : {});

function propose(id, item) {
  appendFileSync(at("calls.log"), `${JSON.stringify(item)}\n`);
  if (mode === "crash-before") process.exit(1);
  const rid = `${item.kind[0]}-${createHash("sha256").update(`${item.kind}\n${item.text.trim()}`).digest("hex").slice(0, 12)}`;
  const answer = (o) => send({ jsonrpc: "2.0", id, result: text(JSON.stringify([{ index: 0, kind: item.kind, id: rid, ...o }])) });
  const all = records();
  if (all[rid]) return answer({ decision: "duplicate", reason: "an identical record already exists" });
  if (mode === "pending") return answer({ decision: "pending", handle: "00", reason: "held for human approval" });
  if (mode === "reject") return answer({ decision: "rejected", reason: `rules not found at ${process.env.COHORT_VAULT_DIR}/security` });
  all[rid] = item;
  writeFileSync(at("records.json"), JSON.stringify(all));
  if (mode === "crash-after") process.exit(1);
  if (mode === "hang-after") return;
  if (mode === "error-after") return send({ jsonrpc: "2.0", id, result: { ...text("push failed"), isError: true } });
  answer({ decision: "landed", mode: "direct_commit", commit: "abc" });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (line) handle(line);
  }
});
function send(o) {
  process.stdout.write(JSON.stringify(o) + "\n");
}
function text(t) {
  return { content: [{ type: "text", text: t }] };
}
function handle(line) {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.method === "initialize")
    return send({
      jsonrpc: "2.0",
      id: m.id,
      result: { protocolVersion: "2025-06-18", serverInfo: { name: "fake-cohort", version: "0" }, capabilities: {} },
    });
  if (m.method === "notifications/initialized") return;
  if (m.method === "tools/call") {
    const n = m.params?.name;
    const a = m.params?.arguments || {};
    if (store && n === "cohort_propose") return propose(m.id, a.items[0]);
    if (store && n === "cohort_why") return send({ jsonrpc: "2.0", id: m.id, result: text(JSON.stringify({ found: a.id in records(), id: a.id })) });
    if (n === "cohort_load") return send({ jsonrpc: "2.0", id: m.id, result: text("[C-1] verified: run the tests before claiming done.") });
    if (n === "cohort_search") return send({ jsonrpc: "2.0", id: m.id, result: text(`hit C-1 for "${a.query ?? ""}"`) });
    if (n === "cohort_why") return send({ jsonrpc: "2.0", id: m.id, result: text(`provenance for ${a.id ?? "?"}: verified by owner`) });
    if (n === "cohort_status") return send({ jsonrpc: "2.0", id: m.id, result: text("agent ok; 1 verified decision") });
    return send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown tool" } });
  }
  if (m.id) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown method" } });
}
