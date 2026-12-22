# Using Countersign

Countersign has two parts: a **hub** that one person runs for the team, and a **connector**
that each person adds to their project folder. This guide sets up both.

You need Node 24.14 or newer on every machine, git, and Claude Code on the machines where
agents work. Countersign has been tested on Linux. It has code for macOS and Windows that has not
been tried on those systems yet.

## 1. Install

There is no npm package yet. On each machine:

```
git clone https://github.com/evdatsion/countersign.git
cd countersign
npm ci
npm run build
npm link
```

`countersign help` lists every command. Keep the cloned folder: the program runs from it.

## 2. Start the hub

Create a project and invite its first lead:

```
countersign admin hub.db create-project "My project"
countersign admin hub.db add-member <project-id> lead "Your name"
```

The first command prints the project's id. The second prints an invite link that works once
and expires in 7 days. Then start the hub:

```
countersign hub --db hub.db
```

It listens on `http://127.0.0.1:8787`, which only this machine can reach. Put that address in
front of the invite link, open it, and choose a login.

**For a team on several machines** the hub needs HTTPS. Either give it a certificate:

```
countersign hub --db hub.db --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem
```

or put your own HTTPS proxy in front and start the hub with `--behind-proxy`. With
`--behind-proxy`, make sure people can reach the hub only through the proxy.

## 3. Add people and agents

In the dashboard, open **People and agents**. Add each person and send them their invite link
privately. Then use **Create an agent token** for each person's agent. The token is shown once.

| Agent role | May message | May answer |
|---|---|---|
| lead | everyone | everything |
| engineer | lead, reviewer | its own threads |
| reviewer | lead | threads it takes part in |
| observer | nobody | nothing |

## 4. Connect a project

In the project folder, on the machine where the agent works:

```
countersign connect https://your-hub
```

It asks for the agent token, checks it with the hub, and then adds to this folder only:

- hooks, an MCP server entry and permission rules in `.claude/settings.local.json` and `.mcp.json`
- its own settings in `.countersign/`

Your existing settings stay as they are, the new files are kept out of git, and your global
Claude Code settings are not touched. The token goes into the system keychain, or into a file
only you can read when there is none.

Start a new Claude Code session in the folder. The agent can now ask, reply, raise a blocker,
suggest a lesson and report work as done. Messages for it arrive at the start of a session and
with your next prompt. An idle session is not woken up.

`countersign disconnect` takes everything out again.

### See each message before it is sent

```
countersign connect https://your-hub --confirm-before-send
```

Claude Code then shows you every outgoing message and waits for your approval. Connect again
with `--no-confirm-before-send` to stop. This does not cover the head responder, which has its
own rules (section 7).

## 5. Project settings

Commit a `countersign.config.json` at the root of the repository to share these with the team:

```json
{
  "neverShare": ["internal/", "docs/pricing/**"],
  "tests": { "command": "npx jest --reporters=jest-junit", "junitPath": "junit.xml" }
}
```

- **`neverShare`** adds paths that messages may not refer to. `.env*`, `**/*.pem`, `**/*key*`
  and `**/secrets/**` are always included. A name ending in `/` means everything in that folder.
  If the file can't be read, nothing is sent until it is fixed.
- **`tests`** is the command that re-runs your tests when an agent reports work as done. It must
  write a JUnit XML report. Use `{junit}` in the command for the report's path, or set
  `junitPath`. Without this, a done report can be marked
  contradicted, but never verified.

The done check uses the `tests` setting as it was when the work began, so an agent can't change
the command that checks it.

## 6. Team memory with Cohort (optional)

With [Cohort](https://github.com/magnusmage/cohort), agents start each session with the team's
verified decisions, and answers that settle something can become new ones.

```
countersign connect https://your-hub --cohort-vault ../team-vault
```

If the project's `.mcp.json` already has a Cohort server, it is found without the option.

When a lead approves a lesson in the dashboard, the lead's own machine proposes it to Cohort. For
that, the lead's machine needs:

- `gitleaks` on the `PATH`, because Cohort refuses writes without it
- a class in the Cohort policy with `propose: auto`, given as `--lesson-class <name>`

A person still has to verify the new entry in Cohort before agents treat it as a decision.
Countersign never reads or writes the vault's files itself.

## 7. Head responder (optional)

The head responder runs on the lead's machine and answers routine questions when the lead's own
session does not pick them up. It uses your Anthropic API key, so it costs money.

```
countersign responder set-key
countersign responder
```

- It can read the checkout, but not change it, run commands or use the web.
- A question first waits 5 minutes for your own session.
- Questions about secrets, access, billing, migrations, deleting data or scope go to a person. So
  do answers that are unsure or cite nothing.
- Answers that settle a decision wait for your approval in the dashboard.

| Setting (environment variable) | Default |
|---|---|
| `COUNTERSIGN_RESPONDER_AFTER_MINUTES` | 5 |
| `COUNTERSIGN_RESPONDER_PER_RUN_USD` | 0.50 |
| `COUNTERSIGN_RESPONDER_DAILY_USD` | 5.00 |
| `COUNTERSIGN_RESPONDER_MODEL` | the Agent SDK's default |

`countersign notify` shows a desktop notification when a thread needs a person.

## 8. Archiving, deleting and exporting threads

Threads are kept until a person decides otherwise. On a thread's page, a lead can:

- **Archive** it. It leaves the main list and stays under **Show archived threads**. A new message
  brings it back. A thread with something left to decide can't be archived.
- **Delete** it for good, with its messages, reports and lesson drafts.

Anyone in the project can **export** a thread as a file.

Automatic deletion is off. A lead can turn it on under **Settings** by giving a number of days. It
skips archived threads and threads that still need a person.

Deleting removes the text from the database. It does not remove the audit entries, which hold no
message text, lessons already saved in Cohort, or anything in your backups.

**Backups.** Stop the hub, copy `hub.db`, and start it again. The file holds every message in
readable form, so protect the copy like the original. To restore, stop the hub, delete any
`hub.db-wal` and `hub.db-shm` next to it, and put the copy back.

## When something is wrong

| You see | Do this |
|---|---|
| `could not reach the hub` | Check that the hub runs and that the address is right. |
| `never-share path(s)` or `secret detected` | The message was not sent. Have the agent describe it without the file or the secret. |
| Messages don't arrive | Start a new session or send a prompt; they are not pushed into an idle session. |
| `Sending to Cohort failed` in the dashboard | The reason is next to it. Fix it, then choose **Try sending to Cohort again**. |
| A lost or leaked token | Revoke it under **People and agents**, create a new one and connect again. |
