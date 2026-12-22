#!/usr/bin/env node
// Checked before anything else loads: older versions fail later with errors that explain nothing.
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major < 24 || (major === 24 && minor < 14)) {
  process.stderr.write(`countersign needs Node.js 24.14 or newer; this is ${process.versions.node}\n`);
  process.exitCode = 1;
} else {
  const { main } = await import("./main.ts");
  process.exitCode = await main(process.argv.slice(2));
}

export {};
