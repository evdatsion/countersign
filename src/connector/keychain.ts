import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Storage for this machine's secrets: the lead's Anthropic API key and each project's hub
 * token (book sections 3.4, 7.3). They are never logged, and live in the OS keychain where
 * one exists; otherwise in an owner-only (0600) file. Backends are injectable so tests
 * exercise the logic without touching a real keychain, and the command built for each OS is
 * checked without running it.
 */

const SERVICE = "countersign";
const RESPONDER_ACCOUNT = "anthropic-api-key";

/** A keychain backend: store and load a secret, or report that it is unavailable. */
export interface KeychainBackend {
  readonly name: string;
  available(): boolean;
  store(secret: string): void;
  load(): string | undefined;
  /** Forget the secret; does nothing when there is none. */
  remove(): void;
}

/** How a backend runs an external command; injectable so tests never shell out. */
export interface CommandRunner {
  /** Run a command, passing `input` on stdin, and return stdout. Throws on non-zero exit. */
  run(command: string, args: string[], input?: string): string;
  /** Whether a command exists on PATH. */
  has(command: string): boolean;
}

export const systemRunner: CommandRunner = {
  run(command, args, input) {
    return execFileSync(command, args, {
      input: input ?? "",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    });
  },
  has(command) {
    try {
      execFileSync("command", ["-v", command], { shell: "/bin/sh", stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  },
};

/** Linux Secret Service via `secret-tool`. */
export function secretToolBackend(runner: CommandRunner, account = RESPONDER_ACCOUNT): KeychainBackend {
  const attrs = ["service", SERVICE, "account", account];
  return {
    name: "secret-tool",
    available: () => runner.has("secret-tool"),
    store(secret) {
      runner.run("secret-tool", ["store", `--label=Countersign ${account}`, ...attrs], secret);
    },
    load() {
      try {
        const out = runner.run("secret-tool", ["lookup", ...attrs]).trim();
        return out.length > 0 ? out : undefined;
      } catch {
        return undefined;
      }
    },
    remove() {
      try {
        runner.run("secret-tool", ["clear", ...attrs]);
      } catch {
        /* nothing stored */
      }
    },
  };
}

/** macOS Keychain via `security`. */
export function securityBackend(runner: CommandRunner, account = RESPONDER_ACCOUNT): KeychainBackend {
  return {
    name: "security",
    available: () => runner.has("security"),
    store(secret) {
      runner.run("security", [
        "add-generic-password",
        "-U",
        "-s",
        SERVICE,
        "-a",
        account,
        "-w",
        secret,
      ]);
    },
    load() {
      try {
        const out = runner
          .run("security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"])
          .trim();
        return out.length > 0 ? out : undefined;
      } catch {
        return undefined;
      }
    },
    remove() {
      try {
        runner.run("security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
      } catch {
        /* nothing stored */
      }
    },
  };
}

/** An owner-only (0600) file, the fallback when no OS keychain is present (book 7.3). */
export function fileBackend(path: string): KeychainBackend {
  return {
    name: "file",
    available: () => true,
    store(secret) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, secret, { mode: 0o600 });
      try {
        chmodSync(path, 0o600);
      } catch {
        /* best effort */
      }
    },
    load() {
      if (!existsSync(path)) return undefined;
      const out = readFileSync(path, "utf8").trim();
      return out.length > 0 ? out : undefined;
    },
    remove() {
      rmSync(path, { force: true });
    },
  };
}

/**
 * Choose the backend for this machine: the OS keychain when available, else the file at
 * `fallbackPath`. `platform` and `runner` are injectable for tests.
 */
export function chooseBackend(
  fallbackPath: string,
  platform: NodeJS.Platform = process.platform,
  runner: CommandRunner = systemRunner,
  account = RESPONDER_ACCOUNT,
): KeychainBackend {
  if (platform === "darwin") {
    const mac = securityBackend(runner, account);
    if (mac.available()) return mac;
  } else if (platform === "linux") {
    const linux = secretToolBackend(runner, account);
    if (linux.available()) return linux;
  }
  return fileBackend(fallbackPath);
}

/** Store the API key through the chosen backend. */
export function storeApiKey(backend: KeychainBackend, secret: string): void {
  if (secret.trim().length === 0) {
    throw new Error("refusing to store an empty API key");
  }
  backend.store(secret.trim());
}

/** Load the API key, or undefined when none is stored. */
export function loadApiKey(backend: KeychainBackend): string | undefined {
  return backend.load();
}
