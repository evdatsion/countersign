import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fileBackend,
  chooseBackend,
  storeApiKey,
  loadApiKey,
  type CommandRunner,
} from "../../src/connector/responder/keychain.ts";

function tmpFile(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "cs-key-"));
  return { path: join(dir, "responder-key"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A fake runner with a recorded call log and a small in-memory secret store. */
function fakeRunner(available: string[]): CommandRunner & { calls: { command: string; args: string[]; input?: string }[]; store: Map<string, string> } {
  const store = new Map<string, string>();
  const calls: { command: string; args: string[]; input?: string }[] = [];
  return {
    calls,
    store,
    has: (command) => available.includes(command),
    run(command, args, input) {
      calls.push({ command, args, input });
      if (command === "secret-tool" && args[0] === "store") {
        store.set("k", input ?? "");
        return "";
      }
      if (command === "secret-tool" && args[0] === "lookup") {
        const v = store.get("k");
        if (v === undefined) throw new Error("not found");
        return `${v}\n`;
      }
      if (command === "security" && args[0] === "add-generic-password") {
        store.set("k", args[args.indexOf("-w") + 1] ?? "");
        return "";
      }
      if (command === "security" && args[0] === "find-generic-password") {
        const v = store.get("k");
        if (v === undefined) throw new Error("not found");
        return `${v}\n`;
      }
      throw new Error(`unexpected command ${command}`);
    },
  };
}

test("the file backend stores 0600 and round-trips", () => {
  const { path, cleanup } = tmpFile();
  try {
    const b = fileBackend(path);
    assert.equal(loadApiKey(b), undefined);
    storeApiKey(b, "sk-test-123  ");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(loadApiKey(b), "sk-test-123");
  } finally {
    cleanup();
  }
});

test("storeApiKey refuses an empty key", () => {
  const { path, cleanup } = tmpFile();
  try {
    assert.throws(() => storeApiKey(fileBackend(path), "   "), /empty API key/);
  } finally {
    cleanup();
  }
});

test("chooseBackend uses secret-tool on Linux and builds the right command", () => {
  const runner = fakeRunner(["secret-tool"]);
  const b = chooseBackend("/unused", "linux", runner);
  assert.equal(b.name, "secret-tool");
  storeApiKey(b, "sk-linux");
  assert.equal(loadApiKey(b), "sk-linux");
  const store = runner.calls.find((c) => c.args[0] === "store");
  assert.ok(store);
  assert.deepEqual(store!.args.slice(-4), ["service", "countersign", "account", "anthropic-api-key"]);
  assert.equal(store!.input, "sk-linux");
});

test("chooseBackend uses security on macOS and passes the key by argument", () => {
  const runner = fakeRunner(["security"]);
  const b = chooseBackend("/unused", "darwin", runner);
  assert.equal(b.name, "security");
  storeApiKey(b, "sk-mac");
  assert.equal(loadApiKey(b), "sk-mac");
});

test("chooseBackend falls back to a file when no keychain tool exists", () => {
  const { path, cleanup } = tmpFile();
  try {
    const runner = fakeRunner([]);
    const b = chooseBackend(path, "linux", runner);
    assert.equal(b.name, "file");
    storeApiKey(b, "sk-file");
    assert.equal(loadApiKey(b), "sk-file");
  } finally {
    cleanup();
  }
});
