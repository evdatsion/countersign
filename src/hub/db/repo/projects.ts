import type { Db } from "../open.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import { appendAudit } from "../../audit.ts";

export interface Project {
  id: string;
  name: string;
  createdAt: string;
}

interface ProjectRow {
  id: string;
  name: string;
  created_at: string;
}

export function createProject(db: Db, name: string, actor: string): Project {
  const id = newId("prj");
  const createdAt = nowIso();
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)").run(id, name, createdAt);
  appendAudit(db, { projectId: id, actor, action: "project.create", target: id, detail: { name } });
  return { id, name, createdAt };
}

export function getProject(db: Db, id: string): Project | undefined {
  const r = db.prepare("SELECT id, name, created_at FROM projects WHERE id = ?").get(id) as
    | ProjectRow
    | undefined;
  return r ? { id: r.id, name: r.name, createdAt: r.created_at } : undefined;
}
