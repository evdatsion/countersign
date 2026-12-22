import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

/**
 * Ask for a secret without showing it, or read it from a pipe. Secrets typed as command
 * arguments end up in the shell's history and in the process list; these do not.
 */
export async function readSecret(
  question: string,
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): Promise<string> {
  if (!input.isTTY) {
    let text = "";
    input.setEncoding("utf8");
    for await (const chunk of input) text += String(chunk);
    return text.trim();
  }
  output.write(question);
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input, output: silent, terminal: true });
  try {
    return (await rl.question("")).trim();
  } finally {
    rl.close();
    output.write("\n");
  }
}
