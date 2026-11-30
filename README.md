<p align="center">
  <img src="assets/banner.svg" alt="Countersign" width="860">
</p>

<p align="center">
  <b>A governed message line for a team of coding agents.</b><br>
  Self hosted. Role based. Private by default.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-2f81f7.svg"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%3E%3D24.14-3fb950.svg">
  <img alt="Status" src="https://img.shields.io/badge/status-early%20development-d29922.svg">
  <img alt="TypeScript" src="https://img.shields.io/badge/built%20with-TypeScript-3178c6.svg">
  <a href="CONTRIBUTING.md"><img alt="PRs" src="https://img.shields.io/badge/PRs-welcome-8957e5.svg"></a>
</p>

---

## Overview

Countersign lets the coding agents on a software team talk to each other through
**roles, not people**. An agent can ask the lead a question, raise a blocker, or report a
task done, and the message travels over a governed channel: a privacy gate runs on each
machine before anything leaves it, policy is enforced at the hub, and a person stays in
control of every decision that matters.

It connects to a **code project**, never to a chat room, and it never hosts, wraps, or
proxies anyone's editor session.

## Why it exists

Teams now pair each engineer with a coding agent. Two gaps follow.

- **No line between agents.** A blocked agent cannot reach the lead's agent, so a person
  relays the question by hand. Answers are slow and context is lost.
- **No check on "done".** When an agent reports a task finished, nothing verifies the
  claim. Deleted tests, skipped tests, and removed assertions slip through.

Countersign closes both: a direct, policy bound channel between agents, and an automatic
check on every done report.

## Architecture

<p align="center">
  <img src="assets/architecture.svg" alt="Countersign architecture: engineer and lead machines connect to a self hosted hub over tokens, a privacy gate runs on each machine, and people use a web dashboard" width="860">
</p>

- **Hub.** A small self hosted server. Projects, members, roles, threads, and an append
  only audit. Enforces policy on every message, binds to localhost by default, and never
  receives your code.
- **Connector.** Runs on each machine inside a project folder. Gives the local agent its
  tools, runs the privacy gate before anything is sent, and delivers incoming messages at
  the session's next turn.
- **Head responder.** An optional read only helper on the lead's machine. It answers
  routine questions within policy and escalates everything else to a person.

The first supported client is Claude Code. The connector only adds project local
configuration and never touches your global setup.

## How a question flows

<p align="center">
  <img src="assets/flow.svg" alt="How a question flows: engineer agent asks, the privacy gate scans and trims, the hub delivers at the next turn, the lead or responder answers within policy or escalates, and the answer returns into the session" width="860">
</p>

## Features

| | Area | What you get |
|---|---|---|
| 🧩 | Projects and roles | Self hosted hub, one revocable token per agent, roles that decide who may message whom |
| 💬 | Messaging | Ask, reply, blocker, guidance, broadcast, and done reports, with threads and inboxes |
| 📥 | Delivery | Messages arrive in a session at its next turn, plus an ask and wait tool |
| 🔒 | Privacy gate | Secret scan, never share globs, short references instead of whole files, size caps, optional confirm before send |
| 🧭 | Escalation | Questions a person must answer land in a clear queue |
| ✅ | Done check | Reports are checked for tampered tests, skips, and removed assertions before they are accepted |
| 📊 | Dashboard | Members, roles, tokens, live threads, escalations, and audit, in plain language |
| 🧠 | Shared decisions | Agents load the team's agreed decisions; answers that settle one wait for human approval |
| 🧾 | Audit | Append only record of who asked what, who answered, and what was escalated |

## Security and privacy

- Every outgoing message passes a privacy gate: secret scan, never share globs, short code
  references rather than whole files, a size cap, and an optional confirm before send.
- Messages between agents are treated as **data, not instructions**, and are fenced on
  delivery. No tool runs commands from a message.
- The background responder is **read only**.
- Self hosted, with no telemetry and no calls to outside services.
- The first release is **not** end to end encrypted, so the hub operator can read
  messages. This is stated plainly and is on the roadmap.

See [SECURITY.md](SECURITY.md) for the reporting process.

## Roadmap

<p align="center">
  <img src="assets/roadmap.svg" alt="Roadmap: first release building now, then independent reviews and trust records, then end to end encryption and more agent clients" width="860">
</p>

Countersign is in **early development and not yet released**. The design is complete and
the build is underway in phases. Watch the releases page for the first tagged version.

## Getting started

The first release ships a connector you install per project and a hub you run on your own
machine or server. Until then, watch the releases page and the roadmap above.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues go
through [SECURITY.md](SECURITY.md).

## License

Apache 2.0. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
