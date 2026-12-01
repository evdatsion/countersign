// Synthetic stand-in for the person's cohort-mcp, used by connector tests. It speaks the
// same newline-delimited JSON-RPC as the real engine but never touches a vault: it just
// echoes canned, fenced-looking text. This lets tests prove the Cohort CLIENT works and
// that Countersign never opens vault files, without depending on the real engine.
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
    if (n === "cohort_load") return send({ jsonrpc: "2.0", id: m.id, result: text("[C-1] verified: run the tests before claiming done.") });
    if (n === "cohort_search") return send({ jsonrpc: "2.0", id: m.id, result: text(`hit C-1 for "${a.query ?? ""}"`) });
    if (n === "cohort_why") return send({ jsonrpc: "2.0", id: m.id, result: text(`provenance for ${a.id ?? "?"}: verified by owner`) });
    if (n === "cohort_status") return send({ jsonrpc: "2.0", id: m.id, result: text("agent ok; 1 verified decision") });
    return send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown tool" } });
  }
  if (m.id) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown method" } });
}
