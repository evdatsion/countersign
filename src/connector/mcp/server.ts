import type { Readable, Writable } from "node:stream";
import type { McpTool } from "../tools.ts";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

/**
 * A minimal, dependency-free MCP server over a stdio stream pair. It speaks
 * newline-delimited JSON-RPC 2.0 and serves the given tools, and is what Claude
 * Code spawns as the connector's MCP server.
 *
 * Incoming messages are data: a tool only ever does what its handler does.
 */
export function runMcpServer(tools: McpTool[], input: Readable, output: Writable): void {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const send = (o: unknown): void => {
    output.write(`${JSON.stringify(o)}\n`);
  };

  let buf = "";
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length > 0) void dispatch(line);
    }
  });

  async function dispatch(line: string): Promise<void> {
    let msg: JsonRpcRequest;
    try {
      msg = JSON.parse(line) as JsonRpcRequest;
    } catch {
      return;
    }
    const { id, method } = msg;

    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-06-18",
          serverInfo: { name: "countersign", version: "0" },
          capabilities: { tools: {} },
        },
      });
      return;
    }

    if (method === "notifications/initialized") return;

    if (method === "tools/list") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      });
      return;
    }

    if (method === "tools/call") {
      const name = String(msg.params?.["name"] ?? "");
      const args = (msg.params?.["arguments"] as Record<string, unknown> | undefined) ?? {};
      const tool = byName.get(name);
      if (!tool) {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown tool: ${name}` } });
        return;
      }
      try {
        const result = await tool.handler(args);
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: `error: ${message}` }], isError: true },
        });
      }
      return;
    }

    if (id !== undefined) {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method: ${method}` } });
    }
  }
}
