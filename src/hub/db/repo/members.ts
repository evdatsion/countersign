import type { Db } from "../open.ts";
import type { HumanRole } from "../../roles.ts";
import { newId } from "../../../shared/ids.ts";
import { nowIso } from "../../../shared/time.ts";
import { appendAudit } from "../../audit.ts";

export interface Member {
  id: string;
  projectId: string;
  displayName: string;
  humanRole: HumanRole;
  createdAt: string;
}

interface MemberRow {
  id: string;
  project_id: string;
  display_name: string;
  human_role: HumanRole;
  created_at: string;
}

export interface NewMember {
  projectId: string;
  displayName: string;
  humanRole: HumanRole;
}

export function createMember(db: Db, input: NewMember, actor: string): Member {
  const id = newId("mem");
  const createdAt = nowIso();
  db.prepare(
    "INSERT INTO members (id, project_id, display_name, human_role, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, input.projectId, input.displayName, input.humanRole, createdAt);
  appendAudit(db, {
    projectId: input.projectId,
    actor,
    action: "member.create",
    target: id,
    detail: { humanRole: input.humanRole },
  });
  return { id, ...input, createdAt };
}

export function getMember(db: Db, id: string): Member | undefined {
  const r = db
    .prepare("SELECT id, project_id, display_name, human_role, created_at FROM members WHERE id = ?")
    .get(id) as MemberRow | undefined;
  return r
    ? {
        id: r.id,
        projectId: r.project_id,
        displayName: r.display_name,
        humanRole: r.human_role,
        createdAt: r.created_at,
      }
    : undefined;
}
