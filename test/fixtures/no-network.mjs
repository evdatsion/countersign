// Loaded with `node --import` into every process of the egress test. Any attempt to reach
// something other than this machine is written to NO_NETWORK_LOG and refused.
import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url);
const net = require("node:net");
const dns = require("node:dns");
const dgram = require("node:dgram");
const LOCAL = new Set(["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"]);

function refuse(kind, host) {
  appendFileSync(process.env.NO_NETWORK_LOG, `${kind} ${host} from ${process.argv[1] ?? "?"}\n`);
  return Object.assign(new Error(`network blocked by the test: ${kind} ${host}`), { code: "ENETUNREACH" });
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const o = typeof first === "object" && first !== null ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
  const isPath = o.path !== undefined || (typeof first === "string" && Number.isNaN(Number(first)));
  const host = o.host ?? "localhost";
  if (isPath || LOCAL.has(host)) return connect.apply(this, args);
  this.destroy(refuse("connect", host));
  return this;
};
for (const target of [dns, dns.promises]) {
  for (const name of Object.keys(target)) {
    if (!/^(lookup|resolve|reverse)/.test(name) || typeof target[name] !== "function") continue;
    const original = target[name];
    target[name] = function (host, ...rest) {
      if (LOCAL.has(host)) return original.call(this, host, ...rest);
      throw refuse("dns", String(host));
    };
  }
}
dgram.Socket.prototype.send = function () {
  throw refuse("udp", "send");
};
syncBuiltinESMExports();
