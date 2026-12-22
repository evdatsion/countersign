import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb, type Db } from "../../src/hub/db/open.ts";
import { createProject } from "../../src/hub/db/repo/projects.ts";
import { createMember } from "../../src/hub/db/repo/members.ts";
import { readAudit } from "../../src/hub/audit.ts";
import {
  createInvite,
  acceptInvite,
  login,
  sessionFor,
  csrfMatches,
  endSession,
  changePassword,
  membershipsOf,
  HUB_AUDIT,
  MAX_FAILED_LOGINS,
} from "../../src/hub/dashboard/auth.ts";

const PW = "a long enough password";

function setup() {
  const db = openDb(":memory:");
  const project = createProject(db, "Demo", "owner");
  const member = createMember(db, { projectId: project.id, displayName: "Ada", humanRole: "lead" }, "owner");
  return { db, project, member };
}

function invitedUser(db: Db, memberId: string, name = "ada"): string {
  const { token } = createInvite(db, memberId, "owner");
  return acceptInvite(db, token, name, PW);
}

test("an invite creates a login, links the member, and works only once", () => {
  const { db, project, member } = setup();
  const { token } = createInvite(db, member.id, "owner");
  const userId = acceptInvite(db, token, "ada", PW);
  assert.deepEqual(
    membershipsOf(db, userId).map((m) => [m.projectId, m.memberId, m.humanRole]),
    [[project.id, member.id, "lead"]],
  );
  assert.throws(() => acceptInvite(db, token, "ada2", PW), { code: "COUNTERSIGN_E_AUTH" });
  assert.ok(readAudit(db, project.id).some((a) => a.action === "invite.accept" && a.target === member.id));
});

test("invite tokens are stored only as hashes", () => {
  const { db, member } = setup();
  const { token } = createInvite(db, member.id, "owner");
  const rows = db.prepare("SELECT * FROM invites").all() as Record<string, unknown>[];
  assert.ok(!JSON.stringify(rows).includes(token));
});

test("a new invite cancels the member's earlier one; expired invites fail", () => {
  const { db, member } = setup();
  const first = createInvite(db, member.id, "owner");
  const second = createInvite(db, member.id, "owner");
  assert.throws(() => acceptInvite(db, first.token, "ada", PW), { code: "COUNTERSIGN_E_AUTH" });
  db.prepare("UPDATE invites SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(second.inviteId);
  assert.throws(() => acceptInvite(db, second.token, "ada", PW), { code: "COUNTERSIGN_E_AUTH" });
});

test("an accepted member cannot be invited again", () => {
  const { db, member } = setup();
  invitedUser(db, member.id);
  assert.throws(() => createInvite(db, member.id, "owner"), { code: "COUNTERSIGN_E_STATE" });
});

test("bad logins and short passwords are refused and leave no login behind", () => {
  const { db, member } = setup();
  const { token } = createInvite(db, member.id, "owner");
  assert.throws(() => acceptInvite(db, token, "a b", PW), { code: "COUNTERSIGN_E_SCHEMA" });
  assert.throws(() => acceptInvite(db, token, "ada", "short"), { code: "COUNTERSIGN_E_SCHEMA" });
  assert.equal((db.prepare("SELECT count(*) AS n FROM users").get() as { n: number }).n, 0);
  assert.ok(acceptInvite(db, token, "ada", PW)); // the invite is still usable
});

test("an existing login joins a second project with its own password", () => {
  const { db, member } = setup();
  const userId = invitedUser(db, member.id);
  const p2 = createProject(db, "Second", "owner");
  const m2 = createMember(db, { projectId: p2.id, displayName: "Ada", humanRole: "engineer" }, "owner");
  const inv = createInvite(db, m2.id, "owner");
  assert.throws(() => acceptInvite(db, inv.token, "ADA", "the wrong password!"), { code: "COUNTERSIGN_E_AUTH" });
  assert.equal(acceptInvite(db, inv.token, "ADA", PW), userId); // logins ignore case
  assert.deepEqual(membershipsOf(db, userId).map((m) => m.projectId).sort(), [member.projectId, p2.id].sort());
});

test("login opens a session; the cookie value is stored only as a hash", () => {
  const { db, member } = setup();
  const userId = invitedUser(db, member.id);
  const s = login(db, "ada", PW);
  const found = sessionFor(db, s.sessionId);
  assert.equal(found?.userId, userId);
  assert.equal(found?.login, "ada");
  const rows = JSON.stringify(db.prepare("SELECT * FROM sessions").all());
  assert.ok(!rows.includes(s.sessionId));
  assert.equal(sessionFor(db, "ses_not-a-session"), undefined);
});

test("wrong passwords and unknown logins give the same refusal", () => {
  const { db, member } = setup();
  invitedUser(db, member.id);
  assert.throws(() => login(db, "ada", "the wrong password"), { code: "COUNTERSIGN_E_AUTH", message: "wrong login or password" });
  assert.throws(() => login(db, "nobody", PW), { code: "COUNTERSIGN_E_AUTH", message: "wrong login or password" });
  assert.ok(readAudit(db, HUB_AUDIT).filter((a) => a.action === "login.failed").length >= 2);
});

test("repeated failures lock the login, even for the right password", () => {
  const { db, member } = setup();
  invitedUser(db, member.id);
  for (let i = 0; i < MAX_FAILED_LOGINS; i++) {
    assert.throws(() => login(db, "ada", "the wrong password"), { code: "COUNTERSIGN_E_AUTH" });
  }
  assert.throws(() => login(db, "ada", PW), { code: "COUNTERSIGN_E_LOCKED" });
  assert.ok(readAudit(db, HUB_AUDIT).some((a) => a.action === "login.lockout"));
  db.prepare("UPDATE users SET locked_until = '2000-01-01T00:00:00.000Z'").run();
  assert.ok(login(db, "ada", PW).sessionId); // the lock ends
});

test("a success resets the failure count", () => {
  const { db, member } = setup();
  invitedUser(db, member.id);
  for (let i = 0; i < MAX_FAILED_LOGINS - 1; i++) {
    assert.throws(() => login(db, "ada", "the wrong password"));
  }
  login(db, "ada", PW);
  assert.throws(() => login(db, "ada", "the wrong password"), { code: "COUNTERSIGN_E_AUTH" });
  assert.ok(login(db, "ada", PW).sessionId);
});

test("sessions end when expired, idle, logged out, or the password changes", () => {
  const { db, member } = setup();
  const userId = invitedUser(db, member.id);
  const expired = login(db, "ada", PW);
  db.prepare("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal(sessionFor(db, expired.sessionId), undefined);

  const idle = login(db, "ada", PW);
  db.prepare("UPDATE sessions SET last_seen_at = '2000-01-01T00:00:00.000Z'").run();
  assert.equal(sessionFor(db, idle.sessionId), undefined);

  const out = login(db, "ada", PW);
  endSession(db, out.sessionId);
  assert.equal(sessionFor(db, out.sessionId), undefined);

  const a = login(db, "ada", PW);
  const b = login(db, "ada", PW);
  assert.throws(() => changePassword(db, userId, "the wrong password", "a brand new password"), { code: "COUNTERSIGN_E_AUTH" });
  changePassword(db, userId, PW, "a brand new password");
  assert.equal(sessionFor(db, a.sessionId), undefined);
  assert.equal(sessionFor(db, b.sessionId), undefined);
  assert.throws(() => login(db, "ada", PW), { code: "COUNTERSIGN_E_AUTH" });
  assert.ok(login(db, "ada", "a brand new password").sessionId);
});

test("the CSRF check needs the session's own token", () => {
  const { db, member } = setup();
  invitedUser(db, member.id);
  const s = login(db, "ada", PW);
  const session = sessionFor(db, s.sessionId)!;
  assert.equal(csrfMatches(session, s.csrf), true);
  assert.equal(csrfMatches(session, undefined), false);
  assert.equal(csrfMatches(session, ""), false);
  assert.equal(csrfMatches(session, login(db, "ada", PW).csrf), false);
});
