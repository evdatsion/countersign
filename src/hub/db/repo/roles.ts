import type { Db } from "../open.ts";
import type { RolePolicy } from "../../roles.ts";
import { DEFAULT_ROLES } from "../../roles.ts";

interface RoleRow {
  policy_json: string;
}

/** Upsert a role's policy for a project. */
export function setRole(db: Db, projectId: string, name: string, policy: RolePolicy): void {
  db.prepare(
    "INSERT INTO roles (project_id, name, policy_json) VALUES (?, ?, ?) " +
      "ON CONFLICT(project_id, name) DO UPDATE SET policy_json = excluded.policy_json",
  ).run(projectId, name, JSON.stringify(policy));
}

export function getRole(db: Db, projectId: string, name: string): RolePolicy | undefined {
  const r = db
    .prepare("SELECT policy_json FROM roles WHERE project_id = ? AND name = ?")
    .get(projectId, name) as RoleRow | undefined;
  return r ? (JSON.parse(r.policy_json) as RolePolicy) : undefined;
}

/** Seed the default role matrix (book 5.1) for a new project. */
export function seedDefaultRoles(db: Db, projectId: string): void {
  const insert = db.prepare(
    "INSERT INTO roles (project_id, name, policy_json) VALUES (?, ?, ?) " +
      "ON CONFLICT(project_id, name) DO NOTHING",
  );
  const tx = db.transaction(() => {
    for (const [name, policy] of Object.entries(DEFAULT_ROLES)) {
      insert.run(projectId, name, JSON.stringify(policy));
    }
  });
  tx();
}
