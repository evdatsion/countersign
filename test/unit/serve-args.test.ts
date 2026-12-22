import { test } from "node:test";
import assert from "node:assert/strict";
import { parseServeArgs } from "../../src/hub/main.ts";

test("serve binds 127.0.0.1:8787 by default and needs a database path", () => {
  assert.deepEqual(parseServeArgs(["--db", "hub.db"]), {
    db: "hub.db",
    host: "127.0.0.1",
    port: 8787,
    tlsCert: undefined,
    tlsKey: undefined,
  });
  assert.throws(() => parseServeArgs([]), /--db/);
});

test("serve rejects a bad port, a lone TLS file and unknown flags", () => {
  assert.throws(() => parseServeArgs(["--db", "x", "--port", "70000"]), /--port/);
  assert.throws(() => parseServeArgs(["--db", "x", "--tls-cert", "c.pem"]), /go together/);
  assert.throws(() => parseServeArgs(["--db", "x", "--open-to-all"]));
  assert.equal(parseServeArgs(["--db", "x", "--tls-cert", "c", "--tls-key", "k"]).tlsKey, "k");
});

test("serve refuses to put tokens on the network unencrypted", () => {
  assert.throws(() => parseServeArgs(["--db", "x", "--host", "0.0.0.0"]), /unencrypted/);
  assert.equal(parseServeArgs(["--db", "x", "--host", "0.0.0.0", "--behind-proxy"]).host, "0.0.0.0");
  assert.equal(parseServeArgs(["--db", "x", "--host", "0.0.0.0", "--tls-cert", "c", "--tls-key", "k"]).host, "0.0.0.0");
});
