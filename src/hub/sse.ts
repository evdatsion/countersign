import type { ServerResponse } from "node:http";

interface Client {
  projectId: string;
  res: ServerResponse;
}

/** Tracks open server-sent-event streams and fans events out per project. */
export class SseHub {
  private readonly clients = new Set<Client>();

  /** Register a response as an SSE stream for a project. Returns a remover. */
  add(projectId: string, res: ServerResponse): () => void {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    const client: Client = { projectId, res };
    this.clients.add(client);
    const remove = (): void => {
      this.clients.delete(client);
    };
    res.on("close", remove);
    return remove;
  }

  publish(projectId: string, event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.clients) {
      if (client.projectId === projectId) client.res.write(payload);
    }
  }

  get size(): number {
    return this.clients.size;
  }
}
