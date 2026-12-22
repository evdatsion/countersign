import { chmodSync } from "node:fs";
import Database from "better-sqlite3";
import { migrate } from "./migrate.ts";

export type Db = Database.Database;

/**
 * Open the hub's SQLite database, enable WAL and foreign keys, tighten the file
 * permissions to the owner only, and apply any pending migrations.
 */
export function openDb(path: string): Db {
  const db: Db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("secure_delete = ON"); // deleted text is overwritten, not left in free pages
  if (path !== ":memory:") {
    try {
      chmodSync(path, 0o600);
    } catch {
      // Best effort: some filesystems ignore the mode. Not fatal.
    }
  }
  migrate(db);
  return db;
}
