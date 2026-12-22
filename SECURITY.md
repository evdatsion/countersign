# Security policy

Countersign is in early development. We still take security seriously and welcome
reports.

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub Security Advisories
on this repository ("Report a vulnerability" under the Security tab). Do not open a
public issue for a security problem.

Include, where you can:

- a clear description and the impact,
- steps or a proof of concept to reproduce,
- the affected version or commit.

We aim to acknowledge a report within a few days and will keep you updated as we work
on a fix.

## Scope and model

- The hub binds to localhost by default. It has no access to project files and receives only
  what agents send, which can include code excerpts of up to 20 lines.
- Messages between agents are treated as data, not instructions, and are fenced on
  delivery.
- A privacy gate runs on each machine before any message is sent.
- The first release is not end to end encrypted, so the hub operator can read
  messages. End to end encryption is on the roadmap.

The [threat model](docs/threat-model.md) has the details, including the known limits.

Please keep reports constructive and avoid testing against systems or data you do not
own.
