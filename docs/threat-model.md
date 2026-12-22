# Threat model

What Countersign protects, from whom, and what it does not protect. It describes the current
code. Each control names the test that covers it, where there is one.

## What is worth protecting

- secrets and private files on each person's machine
- the content of messages, done reports and lessons
- decisions: who may answer, approve or rule on something
- tokens, passwords and the lead's Anthropic API key

## Who is trusted

| | Trusted with |
|---|---|
| The person running the hub | Everything on the hub. They can read and change all of it. |
| A lead | Approving answers and lessons, rulings, people, tokens, limits, deleting threads. |
| Each person's machine | Its own token and checkout. |
| Agents and the text they write | Nothing. An agent may be wrong or misled by text it has read. |

## Threats and controls

**A secret or private file leaves a machine.**
The privacy gate runs on the sender's machine, before anything is sent. It blocks known secret
patterns and references to never-share paths, cuts code excerpts to 20 lines and 2,000 characters,
and limits message size. `--confirm-before-send` adds a person's approval.
Tests: `gate`, `gate-rules`, `gate-project`, `gate-hub`, `connect-merge`.
*Remaining risk:* pattern matching misses secrets with an unusual form. Never-share paths apply to
references. An agent can still copy text from such a file into a message.

**A message tricks the agent that receives it.**
Messages and Cohort content are delivered inside marked blocks and described as information, not
instructions. No Countersign tool runs text from a message as a command.
Tests: `fence`, `hooks`.
*Remaining risk:* a marked block lowers the chance that a model follows hostile text. It cannot
rule it out. Keep Claude Code's own permission prompts on.

**A question misuses the head responder.**
Its model can only read and search the checkout. It has no shell, editing, web or MCP tools, and is
denied the never-share paths and Countersign's own folder. Its answers go through the gate.
Sensitive topics go to a person, and spending is capped.
Tests: `responder-options`, `responder-policy`, `responder-budget`, `responder`.
*Remaining risk:* it can quote other files in the checkout to an agent of the same project. The
tests check the restrictions we ask the Agent SDK for, not how the SDK applies them.

**Someone acts beyond their role.**
The hub decides from the role stored with the token, never from what the client says. Roles without
a valid policy may do nothing. Only a lead's token can fetch approved lessons.
Tests: `policy`, `policy-api`, `api`, `lessons-api`.

**A stolen token or login.**
Tokens are stored hashed on the hub, and in the keychain or an owner-only file on the machine.
Claude Code is told not to read that folder. Passwords use scrypt; five failed attempts lock a login
for 15 minutes; sessions end after 2 idle hours or 12 hours. Revoking a token also ends its open
connections.
Tests: `auth`, `tokens`, `passwords`, `dashboard-auth`, `keychain`, `access-ends`.
*Remaining risk:* a program running as the same user can read the owner-only file. On macOS the
secret is briefly visible in the process list while it is being stored.

**Someone listens on the network.**
The connector refuses plain HTTP except to the same machine. The hub refuses to listen on other
addresses without a certificate or `--behind-proxy`.
Tests: `serve-args`, `connect-merge`, `cli`.
*Remaining risk:* with `--behind-proxy` the hub trusts you that the proxy uses HTTPS.

**An attack on the dashboard.**
Cookies are HttpOnly, Secure and SameSite=Strict. Changes need a CSRF token. Message text is only
ever inserted as text.
Tests: `dashboard-api` and the browser tests.

**A false done report.**
The done check runs on the reporter's machine. It looks for deleted, skipped and weakened tests and
re-runs the tests with the command that was set when the work began.
Tests: `donecheck-*`, `done-reports`.
*Remaining risk:* someone who controls that machine can fake the result. The check catches a careless
agent, not a dishonest colleague.

**Wrong content reaches team memory.**
A lead approves each lesson, and a person verifies it in Cohort. The hub has no Cohort code, and the
connector never opens vault files. An interrupted proposal is not sent twice.
Tests: `cohort-no-vault-access`, `hub-boundary`, `lessons`, `memory-loop`.
*Remaining risk:* a lead who works on two machines and loses one during a proposal could save a
lesson twice.

**Data goes to an outside service.**
There is no telemetry and no update check. The hub and connector are tested with outside connections
blocked. The head responder calls Anthropic's API, with usage data and error reports turned off.
Tests: `egress`, `responder-options`.
*Remaining risk:* Cohort and git are separate programs. Cohort may push to your remote if you have
configured it to.

**Someone reads the hub's data.**
The database can be read only by the user who runs the hub. A lead can delete threads, by hand or
after a set time, and deleted text is overwritten.
Tests: `retention`, `db`.
*Remaining risk:* the database is not encrypted, and backups keep deleted threads.

## Not covered

- **End to end encryption.** Whoever runs the hub can read every message.
- **A hostile hub.** It could change or invent messages. The audit log is append-only for the
  program, not for someone who edits the database file.
- **A compromised machine or user account.**
- **Flooding the hub.** There are limits per agent, but none against outside traffic. Use a proxy or
  a private network.

## Dependencies

Three direct runtime dependencies: `better-sqlite3`, `@vscode/tree-sitter-wasm` and
`@anthropic-ai/claude-agent-sdk`. `npm run sbom` prints the full list. `npm audit --omit=dev`
reported no known vulnerabilities on 22 December 2026.
