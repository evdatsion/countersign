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
  <a href="CONTRIBUTING.md"><img alt="Contributions: issues welcome" src="https://img.shields.io/badge/contributions-issues%20welcome-8957e5.svg"></a>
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
  only audit. Enforces policy on every message and binds to localhost by default. It has no
  access to your repository and receives only what agents send.
- **Connector.** Runs on each machine inside a project folder. Gives the local agent its
  tools, runs the privacy gate before anything is sent, and delivers incoming messages at
  the session's next turn.
- **Head responder.** An optional read only helper on the lead's machine. It answers
  routine questions the lead's own session has not picked up, and escalates everything else
  to a person. It uses the lead's Anthropic API key.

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
| ✅ | Done check | Reports are checked for deleted, skipped, and weakened tests, and your test command can be run again |
| 📊 | Dashboard | Members, roles, tokens, live threads, escalations, and audit, in plain language |
| 🧠 | Shared decisions | With [Cohort](https://github.com/magnusmage/cohort), agents load the team's agreed decisions; answers that settle one wait for human approval |
| 🧾 | Audit | Append only record of who asked what, who answered, and what was escalated |

## Security and privacy

- Every outgoing message passes a privacy gate: secret scan, never share globs, code excerpts
  of at most 20 lines, a size cap, and an optional confirm before send.
- Messages between agents are treated as **data, not instructions**, and are fenced on
  delivery. No tool runs commands from a message.
- The head responder is **read only**, with no shell and no web access.
- Self hosted, with no telemetry. The hub and connector call no outside services. The optional
  head responder calls Anthropic's API.
- The first release is **not** end to end encrypted, so the hub operator can read
  messages. This is stated plainly and is on the roadmap.

The [threat model](docs/threat-model.md) lists each risk, what is done about it, and what
remains. See [SECURITY.md](SECURITY.md) for the reporting process.

## Roadmap

<p align="center">
  <img src="assets/roadmap.svg" alt="Roadmap: first release built, then independent reviews and trust records, then end to end encryption and more agent clients" width="860">
</p>

Countersign is **not yet released**. Everything planned for the first release is built and is
about to be tried by a team. Watch the releases page for the first tagged version.

## Getting started

You need Node 24.14 or newer. There is no npm package yet, so install from source:

```
git clone https://github.com/evdatsion/countersign.git
cd countersign && npm ci && npm run build && npm link
```

Create a project and its first lead, then start the hub:

```
countersign admin hub.db create-project "My project"
countersign admin hub.db add-member <project-id> lead "Your name"
countersign hub --db hub.db
```

Open the invite link at `http://127.0.0.1:8787`, create an agent token, and connect a project
folder:

```
countersign connect http://127.0.0.1:8787
```

The [guide](docs/guide.md) covers HTTPS for a team, project settings, team memory, the head
responder, and backups.

## Contributing

Issues are welcome now: design feedback, use cases, and questions. Code contributions open
after the first release. See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues go through
[SECURITY.md](SECURITY.md).

## License

Apache 2.0. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
