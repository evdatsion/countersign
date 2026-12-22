-- Dashboard login (book section 7.7): people log in with a password set through an
-- invite link. One login may hold memberships in several projects.

CREATE TABLE users (
  id              TEXT PRIMARY KEY,
  login           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash   TEXT NOT NULL,
  failed_logins   INTEGER NOT NULL DEFAULT 0,
  locked_until    TEXT,
  created_at      TEXT NOT NULL
);

-- A member row is one person's seat in one project; user_id links it to a login.
ALTER TABLE members ADD COLUMN user_id TEXT REFERENCES users(id);
CREATE UNIQUE INDEX idx_members_user_project ON members(user_id, project_id) WHERE user_id IS NOT NULL;

-- Invite links carry a one-time token; only its hash is stored.
CREATE TABLE invites (
  id          TEXT PRIMARY KEY,
  member_id   TEXT NOT NULL REFERENCES members(id),
  token_hash  TEXT NOT NULL UNIQUE,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT,
  revoked_at  TEXT
);

-- Browser sessions; the cookie value is never stored, only its hash.
CREATE TABLE sessions (
  id_hash      TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  csrf_token   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL
);

CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_invites_member ON invites(member_id);
