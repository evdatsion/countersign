import { randomBytes } from "node:crypto";
import type { Db } from "../db/open.ts";
import { hashToken, sameHash } from "../tokens.ts";
import { hashPassword, verifyPassword, requirePasswordRules, DUMMY_HASH } from "../passwords.ts";
import { appendAudit } from "../audit.ts";
import { getMember } from "../db/repo/members.ts";
import { newId } from "../../shared/ids.ts";
import { nowIso, nowMs } from "../../shared/time.ts";
import { CountersignError } from "../../shared/errors.ts";
import type { HumanRole } from "../roles.ts";

/**
 * Dashboard login (book section 7.7): an invite link sets a password, a login opens a
 * browser session, and every state change carries the session's CSRF token. Secrets
 * (invite tokens, session ids) are stored only as hashes.
 */

/** Audit lines about a login rather than a project are filed under this id. */
export const HUB_AUDIT = "hub";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
export const MAX_FAILED_LOGINS = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;

const LOGIN_RE = /^[a-z0-9][a-z0-9._-]{2,63}$/i;

function isoIn(ms: number): string {
  return new Date(nowMs() + ms).toISOString();
}

function secret(prefix: string): string {
  return `${prefix}_${randomBytes(32).toString("base64url")}`;
}

export interface Invite {
  inviteId: string;
  /** Shown once to the person creating the invite; only its hash is stored. */
  token: string;
  expiresAt: string;
}

/** Create an invite link for a member. Any earlier unused invite for the member stops working. */
export function createInvite(db: Db, memberId: string, actor: string): Invite {
  const member = getMember(db, memberId);
  if (!member) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "member not found");
  const linked = db.prepare("SELECT user_id FROM members WHERE id = ?").get(memberId) as {
    user_id: string | null;
  };
  if (linked.user_id !== null) {
    throw new CountersignError("COUNTERSIGN_E_STATE", "this member has already accepted an invite");
  }
  const token = secret("inv");
  const inviteId = newId("inv");
  const expiresAt = isoIn(INVITE_TTL_MS);
  const now = nowIso();
  db.transaction(() => {
    db.prepare(
      "UPDATE invites SET revoked_at = ? WHERE member_id = ? AND used_at IS NULL AND revoked_at IS NULL",
    ).run(now, memberId);
    db.prepare(
      "INSERT INTO invites (id, member_id, token_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(inviteId, memberId, hashToken(token), actor, now, expiresAt);
    appendAudit(db, {
      projectId: member.projectId,
      actor,
      action: "invite.create",
      target: memberId,
      detail: { inviteId, expiresAt },
    });
  })();
  return { inviteId, token, expiresAt };
}

interface InviteRow {
  id: string;
  member_id: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
}

interface UserRow {
  id: string;
  login: string;
  password_hash: string;
  failed_logins: number;
  locked_until: string | null;
}

function userByLogin(db: Db, login: string): UserRow | undefined {
  return db
    .prepare("SELECT id, login, password_hash, failed_logins, locked_until FROM users WHERE login = ?")
    .get(login) as UserRow | undefined;
}

/**
 * Check a password, counting failures. After `MAX_FAILED_LOGINS` failures the login is
 * locked for `LOCKOUT_MS`. Unknown logins take the same time as known ones.
 */
function checkPassword(db: Db, login: string, password: string): UserRow {
  const user = userByLogin(db, login);
  if (!user) {
    verifyPassword(password, DUMMY_HASH);
    appendAudit(db, { projectId: HUB_AUDIT, actor: "anonymous", action: "login.failed", target: "-" });
    throw new CountersignError("COUNTERSIGN_E_AUTH", "wrong login or password");
  }
  if (user.locked_until !== null && user.locked_until > nowIso()) {
    appendAudit(db, { projectId: HUB_AUDIT, actor: user.id, action: "login.locked", target: user.id });
    throw new CountersignError("COUNTERSIGN_E_LOCKED", "too many failed attempts; try again later");
  }
  if (!verifyPassword(password, user.password_hash)) {
    const failed = user.failed_logins + 1;
    const lock = failed >= MAX_FAILED_LOGINS;
    db.prepare("UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?").run(
      lock ? 0 : failed,
      lock ? isoIn(LOCKOUT_MS) : null,
      user.id,
    );
    appendAudit(db, {
      projectId: HUB_AUDIT,
      actor: user.id,
      action: lock ? "login.lockout" : "login.failed",
      target: user.id,
    });
    throw new CountersignError("COUNTERSIGN_E_AUTH", "wrong login or password");
  }
  db.prepare("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?").run(user.id);
  return user;
}

/**
 * Accept an invite. A new login is created with the given password; if the login already
 * exists, its password must match and the membership is added to that login.
 */
export function acceptInvite(db: Db, token: string, login: string, password: string): string {
  const invite = db
    .prepare("SELECT id, member_id, expires_at, used_at, revoked_at FROM invites WHERE token_hash = ?")
    .get(hashToken(token)) as InviteRow | undefined;
  if (!invite || invite.used_at !== null || invite.revoked_at !== null || invite.expires_at <= nowIso()) {
    throw new CountersignError("COUNTERSIGN_E_AUTH", "this invite link is not valid; ask for a new one");
  }
  const member = getMember(db, invite.member_id);
  if (!member) throw new CountersignError("COUNTERSIGN_E_AUTH", "this invite link is not valid");

  // A new login is checked and hashed before the transaction (hashing is slow); an existing
  // login must present its own password.
  const existing = userByLogin(db, login);
  let newHash: string | null = null;
  if (existing) {
    checkPassword(db, login, password);
  } else {
    if (!LOGIN_RE.test(login)) {
      throw new CountersignError(
        "COUNTERSIGN_E_SCHEMA",
        "login must be 3-64 letters, digits, dots, dashes or underscores",
      );
    }
    requirePasswordRules(password);
    newHash = hashPassword(password);
  }
  const userId = existing ? existing.id : newId("usr");

  db.transaction(() => {
    if (newHash !== null) {
      db.prepare(
        "INSERT INTO users (id, login, password_hash, failed_logins, locked_until, created_at) VALUES (?, ?, ?, 0, NULL, ?)",
      ).run(userId, login, newHash, nowIso());
    }
    const taken = db
      .prepare("SELECT 1 FROM members WHERE user_id = ? AND project_id = ?")
      .get(userId, member.projectId);
    if (taken) {
      throw new CountersignError("COUNTERSIGN_E_STATE", "this login is already a member of the project");
    }
    const used = db
      .prepare("UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL")
      .run(nowIso(), invite.id);
    if (used.changes !== 1) {
      throw new CountersignError("COUNTERSIGN_E_AUTH", "this invite link is not valid; ask for a new one");
    }
    db.prepare("UPDATE members SET user_id = ? WHERE id = ?").run(userId, member.id);
    appendAudit(db, {
      projectId: member.projectId,
      actor: userId,
      action: "invite.accept",
      target: member.id,
      detail: { inviteId: invite.id },
    });
  }).immediate();
  return userId;
}

export interface NewSession {
  /** The cookie value; only its hash is stored. */
  sessionId: string;
  csrf: string;
  expiresAt: string;
}

function openSession(db: Db, userId: string): NewSession {
  const sessionId = secret("ses");
  const csrf = randomBytes(32).toString("base64url");
  const now = nowIso();
  const expiresAt = isoIn(SESSION_TTL_MS);
  db.prepare(
    "INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(hashToken(sessionId), userId, csrf, now, now, expiresAt);
  return { sessionId, csrf, expiresAt };
}

/** Log in with a password and open a session. */
export function login(db: Db, loginName: string, password: string): NewSession {
  const user = checkPassword(db, loginName, password);
  appendAudit(db, { projectId: HUB_AUDIT, actor: user.id, action: "login", target: user.id });
  return openSession(db, user.id);
}

/** Open a session right after accepting an invite (the password was just checked). */
export function sessionAfterInvite(db: Db, userId: string): NewSession {
  return openSession(db, userId);
}

export interface Session {
  userId: string;
  login: string;
  csrf: string;
}

/** Resolve a session cookie. Expired or idle sessions are deleted and return undefined. */
export function sessionFor(db: Db, sessionId: string, touch = true): Session | undefined {
  const idHash = hashToken(sessionId);
  const row = db
    .prepare(
      "SELECT s.user_id, s.csrf_token, s.last_seen_at, s.expires_at, u.login FROM sessions s " +
        "JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?",
    )
    .get(idHash) as
    | { user_id: string; csrf_token: string; last_seen_at: string; expires_at: string; login: string }
    | undefined;
  if (!row) return undefined;
  const now = nowMs();
  if (Date.parse(row.expires_at) <= now || Date.parse(row.last_seen_at) + SESSION_IDLE_MS <= now) {
    db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(idHash);
    return undefined;
  }
  if (touch) db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").run(nowIso(), idHash);
  return { userId: row.user_id, login: row.login, csrf: row.csrf_token };
}

/** Constant-time CSRF check. */
export function csrfMatches(session: Session, presented: string | undefined): boolean {
  return typeof presented === "string" && presented.length > 0 && sameHash(presented, session.csrf);
}

export function endSession(db: Db, sessionId: string): void {
  db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(hashToken(sessionId));
}

/** Change a password; every session of that login ends, including the current one. */
export function changePassword(db: Db, userId: string, current: string, next: string): void {
  const row = db.prepare("SELECT login FROM users WHERE id = ?").get(userId) as
    | { login: string }
    | undefined;
  if (!row) throw new CountersignError("COUNTERSIGN_E_AUTH", "not logged in");
  checkPassword(db, row.login, current);
  requirePasswordRules(next);
  db.transaction(() => {
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(next), userId);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    appendAudit(db, { projectId: HUB_AUDIT, actor: userId, action: "password.change", target: userId });
  })();
}

export interface Membership {
  projectId: string;
  projectName: string;
  memberId: string;
  displayName: string;
  humanRole: HumanRole;
}

/** The projects a login belongs to, and its role in each. */
export function membershipsOf(db: Db, userId: string): Membership[] {
  const rows = db
    .prepare(
      "SELECT m.project_id, p.name, m.id, m.display_name, m.human_role FROM members m " +
        "JOIN projects p ON p.id = m.project_id WHERE m.user_id = ? ORDER BY p.name",
    )
    .all(userId) as {
    project_id: string;
    name: string;
    id: string;
    display_name: string;
    human_role: HumanRole;
  }[];
  return rows.map((r) => ({
    projectId: r.project_id,
    projectName: r.name,
    memberId: r.id,
    displayName: r.display_name,
    humanRole: r.human_role,
  }));
}
