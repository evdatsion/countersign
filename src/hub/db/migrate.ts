import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "./open.ts";

interface VersionRow {
  v: number | null;
}

/**
 * Apply numbered `.sql` migrations from `migrations/` that are newer than the
 * stored `schema_version`. Each runs in a transaction and records its version.
 * Applied migrations are never edited; new changes are new numbered files.
 */
export function migrate(db: Db): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  const current =
    (db.prepare("SELECT max(version) AS v FROM schema_version").get() as VersionRow).v ?? 0;

  const dir = fileURLToPath(new URL("./migrations/", import.meta.url));
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const version = Number(file.slice(0, 4));
    if (!Number.isInteger(version) || version <= current) continue;
    const sql = readFileSync(new URL(`./migrations/${file}`, import.meta.url), "utf8");
    const apply = db.transaction(() => {
      db.exec(sql);
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(version);
    });
    apply();
  }
}
