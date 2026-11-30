import type { Db } from "../open.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import { appendAudit } from "../../audit.ts";

export interface Project {
  id: string;
  name: string;
  /** Whether sessions in this project require the Cohort team memory (book section 4). */
  cohortRequired: boolean;
  createdAt: string;
}

interface ProjectRow {
  id: string;
  name: string;
  cohort_required: number;
  created_at: string;
}

export interface NewProjectOptions {
  cohortRequired?: boolean;
}

export function createProject(
  db: Db,
  name: string,
  actor: string,
  opts: NewProjectOptions = {},
): Project {
  const id = newId("prj");
  const createdAt = nowIso();
  const cohortRequired = opts.cohortRequired ?? false;
  db.prepare("INSERT INTO projects (id, name, cohort_required, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    name,
    cohortRequired ? 1 : 0,
    createdAt,
  );
  appendAudit(db, { projectId: id, actor, action: "project.create", target: id, detail: { name } });
  return { id, name, cohortRequired, createdAt };
}

export function getProject(db: Db, id: string): Project | undefined {
  const r = db
    .prepare("SELECT id, name, cohort_required, created_at FROM projects WHERE id = ?")
    .get(id) as ProjectRow | undefined;
  return r
    ? { id: r.id, name: r.name, cohortRequired: r.cohort_required !== 0, createdAt: r.created_at }
    : undefined;
}
