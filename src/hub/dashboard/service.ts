import type { Db } from "../db/open.ts";
import { appendAudit } from "../audit.ts";
import { getProject } from "../db/repo/projects.ts";
import { createMember, getMember, type Member } from "../db/repo/members.ts";
import { createAgent, getAgent, revokeAgent, type CohortStatus } from "../db/repo/agents.ts";
import { listThreadMessages } from "../db/repo/messages.ts";
import { requireThread, type ThreadState } from "../db/repo/threads.ts";
import { getEscalation, listEscalations, type Escalation, type EscalationState } from "../db/repo/escalations.ts";
import {
  getLesson,
  listLessons,
  approveLesson,
  editLesson,
  dismissLesson,
  retryLesson,
  type Lesson,
  type LessonStatus,
} from "../db/repo/lessons.ts";
import { resolveEscalation, dismissEscalation } from "../escalation.ts";
import { approveDraft, discardDraft } from "../drafts.ts";
import { listDrafts, getDraft, type Draft, type DraftState } from "../db/repo/drafts.ts";
import { listDoneReports, doneReportsInThread, type DoneReport } from "../db/repo/doneReports.ts";
import type { DoneStatus } from "../../shared/donecheck.ts";
import { capsFor, setCap, DEFAULT_CAPS, type Caps } from "../caps.ts";
import { policyFor } from "../policy.ts";
import { deleteThread, exportThread, retentionDays, setArchived, setRetention, type ThreadExport } from "../retention.ts";
import { DEFAULT_ROLES, ADMIN_OPERATOR, HUMAN_SENDER_ROLE, type AgentKind, type HumanRole, type RolePolicy } from "../roles.ts";
import { createInvite, membershipsOf, type Invite, type Membership } from "./auth.ts";
import { CountersignError } from "../../shared/errors.ts";
import { requireTextSize } from "../caps.ts";

/**
 * What a logged-in person may see and do in the dashboard (book sections 7.4, 9 Phase 6).
 * Every member may read their own projects. Only a lead may change anything; refused
 * changes are written to the audit log. The audit actor for a change is the member id.
 */

export const HUMAN_ROLES: readonly HumanRole[] = ["lead", "engineer", "observer"];
export const AGENT_KINDS: readonly AgentKind[] = ["interactive", "background"];

/** The caller's membership in a project, or a refusal that does not reveal the project. */
export function requireMember(db: Db, userId: string, projectId: string): Membership {
  const m = membershipsOf(db, userId).find((x) => x.projectId === projectId);
  if (!m) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "project not found");
  return m;
}

/** Allow a change only for the project's lead; audit and refuse anyone else. */
export function requireLead(db: Db, userId: string, projectId: string, action: string, target: string): Membership {
  const m = requireMember(db, userId, projectId);
  if (m.humanRole !== "lead") {
    appendAudit(db, {
      projectId,
      actor: m.memberId,
      action: `${action}.denied`,
      target,
      detail: { reason: "only a lead can do this", humanRole: m.humanRole },
    });
    throw new CountersignError("COUNTERSIGN_E_FORBIDDEN", "only a lead of this project can do this");
  }
  return m;
}

// ---------------------------------------------------------------------------- reads

export interface Overview {
  project: { id: string; name: string; cohortRequired: boolean };
  you: Membership;
  needsYou: { openEscalations: number; pendingLessons: number; failedLessons: number; pendingDrafts: number };
  liveThreads: number;
}

function count(db: Db, sql: string, ...args: unknown[]): number {
  return (db.prepare(sql).get(...args) as { n: number }).n;
}

export function overview(db: Db, userId: string, projectId: string): Overview {
  const you = requireMember(db, userId, projectId);
  const project = getProject(db, projectId);
  if (!project) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "project not found");
  return {
    project: { id: project.id, name: project.name, cohortRequired: project.cohortRequired },
    you,
    needsYou: {
      openEscalations: count(
        db,
        "SELECT count(*) AS n FROM escalations e JOIN threads t ON t.id = e.thread_id WHERE t.project_id = ? AND e.state = 'open'",
        projectId,
      ),
      pendingLessons: count(db, "SELECT count(*) AS n FROM lessons WHERE project_id = ? AND status = 'pending'", projectId),
      failedLessons: count(db, "SELECT count(*) AS n FROM lessons WHERE project_id = ? AND status = 'failed'", projectId),
      pendingDrafts: count(db, "SELECT count(*) AS n FROM drafts WHERE project_id = ? AND state = 'pending'", projectId),
    },
    liveThreads: count(
      db,
      "SELECT count(*) AS n FROM threads WHERE project_id = ? AND archived_at IS NULL AND state IN ('open', 'waiting', 'escalated')",
      projectId,
    ),
  };
}

export interface AgentView {
  id: string;
  kind: AgentKind;
  role: string;
  revokedAt: string | null;
  cohortStatus: CohortStatus;
  cohortCheckedAt: string | null;
  createdAt: string;
}

export interface MemberView {
  id: string;
  displayName: string;
  humanRole: HumanRole;
  hasLogin: boolean;
  invitePending: boolean;
  agents: AgentView[];
}

export interface PeopleView {
  members: MemberView[];
  /** Agents not tied to a person, such as the head responder. */
  background: AgentView[];
  roles: string[];
}

interface AgentRow {
  id: string;
  member_id: string | null;
  kind: AgentKind;
  role: string;
  revoked_at: string | null;
  cohort_status: CohortStatus;
  cohort_checked_at: string | null;
  created_at: string;
}

function agentView(r: AgentRow): AgentView {
  return {
    id: r.id,
    kind: r.kind,
    role: r.role,
    revokedAt: r.revoked_at,
    cohortStatus: r.cohort_status,
    cohortCheckedAt: r.cohort_checked_at,
    createdAt: r.created_at,
  };
}

/** Role names an agent may be given in a project: stored roles plus the defaults. */
export function roleNames(db: Db, projectId: string): string[] {
  const stored = (db.prepare("SELECT name FROM roles WHERE project_id = ?").all(projectId) as { name: string }[]).map(
    (r) => r.name,
  );
  return [...new Set([...Object.keys(DEFAULT_ROLES), ...stored])].sort();
}

export function people(db: Db, userId: string, projectId: string): PeopleView {
  requireMember(db, userId, projectId);
  const now = new Date().toISOString();
  const members = db
    .prepare(
      "SELECT m.id, m.display_name, m.human_role, m.user_id, " +
        "EXISTS (SELECT 1 FROM invites i WHERE i.member_id = m.id AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ?) AS pending " +
        "FROM members m WHERE m.project_id = ? ORDER BY m.created_at",
    )
    .all(now, projectId) as {
    id: string;
    display_name: string;
    human_role: HumanRole;
    user_id: string | null;
    pending: number;
  }[];
  const agents = db
    .prepare(
      "SELECT id, member_id, kind, role, revoked_at, cohort_status, cohort_checked_at, created_at FROM agents WHERE project_id = ? ORDER BY created_at",
    )
    .all(projectId) as AgentRow[];
  return {
    members: members.map((m) => ({
      id: m.id,
      displayName: m.display_name,
      humanRole: m.human_role,
      hasLogin: m.user_id !== null,
      invitePending: m.pending === 1,
      agents: agents.filter((a) => a.member_id === m.id).map(agentView),
    })),
    background: agents.filter((a) => a.member_id === null).map(agentView),
    roles: roleNames(db, projectId),
  };
}

export interface ThreadSummary {
  id: string;
  kind: string;
  subject: string | null;
  state: ThreadState;
  createdAt: string;
  lastAt: string;
  messageCount: number;
  archived: boolean;
}

/** The project's threads, newest activity first: the normal list, or the archive. */
export function threads(db: Db, userId: string, projectId: string, archived = false): ThreadSummary[] {
  requireMember(db, userId, projectId);
  const rows = db
    .prepare(
      "SELECT t.id, t.kind, t.subject, t.state, t.created_at, " +
        "coalesce(max(m.created_at), t.created_at) AS last_at, count(m.id) AS n " +
        "FROM threads t LEFT JOIN messages m ON m.thread_id = t.id WHERE t.project_id = ? " +
        `AND t.archived_at IS ${archived ? "NOT NULL" : "NULL"} ` +
        "GROUP BY t.id ORDER BY last_at DESC LIMIT 200",
    )
    .all(projectId) as {
    id: string;
    kind: string;
    subject: string | null;
    state: ThreadState;
    created_at: string;
    last_at: string;
    n: number;
  }[];
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    subject: r.subject,
    state: r.state,
    createdAt: r.created_at,
    lastAt: r.last_at,
    messageCount: r.n,
    archived,
  }));
}

export interface MessageView {
  id: string;
  type: string;
  /** Who wrote it, in words: a person's name and agent role, or "A person (human)". */
  from: { agentId: string | null; role: string; memberName: string | null };
  toRole: string | null;
  body: string;
  refs: unknown;
  cohortRefs: unknown;
  gateReport: unknown;
  createdAt: string;
}

export interface ThreadView {
  thread: ThreadSummary;
  messages: MessageView[];
  escalations: Escalation[];
  doneReports: DoneReport[];
}

export function thread(db: Db, userId: string, projectId: string, threadId: string): ThreadView {
  requireMember(db, userId, projectId);
  const t = requireThread(db, projectId, threadId);
  const senders = new Map<string, { role: string; memberName: string | null }>();
  const sender = (agentId: string): { role: string; memberName: string | null } => {
    let s = senders.get(agentId);
    if (!s) {
      const a = getAgent(db, agentId);
      const m = a?.memberId ? getMember(db, a.memberId) : undefined;
      s = { role: a?.role ?? "unknown", memberName: m?.displayName ?? null };
      senders.set(agentId, s);
    }
    return s;
  };
  const messages = listThreadMessages(db, threadId).map((m) => ({
    id: m.id,
    type: m.type,
    from:
      m.fromAgent === ADMIN_OPERATOR
        ? { agentId: null, role: HUMAN_SENDER_ROLE, memberName: null }
        : { agentId: m.fromAgent, ...sender(m.fromAgent) },
    toRole: m.toRole,
    body: m.body,
    refs: m.refs,
    cohortRefs: m.cohortRefs,
    gateReport: m.gateReport,
    createdAt: m.createdAt,
  }));
  const escalations = listEscalations(db, projectId).filter((e) => e.threadId === threadId);
  const lastAt = messages.at(-1)?.createdAt ?? t.createdAt;
  return {
    thread: {
      id: t.id,
      kind: t.kind,
      subject: t.subject,
      state: t.state,
      createdAt: t.createdAt,
      lastAt,
      messageCount: messages.length,
      archived: t.archivedAt !== null,
    },
    messages,
    escalations,
    doneReports: doneReportsInThread(db, threadId),
  };
}

export function escalations(db: Db, userId: string, projectId: string, state?: EscalationState): Escalation[] {
  requireMember(db, userId, projectId);
  return listEscalations(db, projectId, state);
}

export function lessons(db: Db, userId: string, projectId: string, status?: LessonStatus): Lesson[] {
  requireMember(db, userId, projectId);
  return listLessons(db, projectId, status);
}

/** Held answer drafts for the project (book section 5.2). Any member may read them. */
export function drafts(db: Db, userId: string, projectId: string, state?: DraftState): Draft[] {
  requireMember(db, userId, projectId);
  return listDrafts(db, projectId, state);
}

/** Done reports with their evidence, newest first. Any member may read them. */
export function doneReports(db: Db, userId: string, projectId: string, status?: DoneStatus): DoneReport[] {
  requireMember(db, userId, projectId);
  return listDoneReports(db, projectId, status);
}

export interface AuditView {
  seq: number;
  actor: string;
  action: string;
  target: string;
  detail: unknown;
  at: string;
}

/** Newest first, `limit` lines, older than `before` (a sequence number) when given. */
export function audit(db: Db, userId: string, projectId: string, limit = 100, before?: number): AuditView[] {
  requireMember(db, userId, projectId);
  const n = Math.min(Math.max(1, Math.trunc(limit)), 500);
  const rows = db
    .prepare(
      "SELECT rowid AS seq, actor, action, target, detail_json, at FROM audit WHERE project_id = ? " +
        "AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT ?",
    )
    .all(projectId, before ?? null, before ?? null, n) as {
    seq: number;
    actor: string;
    action: string;
    target: string;
    detail_json: string | null;
    at: string;
  }[];
  return rows.map((r) => ({
    seq: r.seq,
    actor: r.actor,
    action: r.action,
    target: r.target,
    detail: r.detail_json === null ? null : JSON.parse(r.detail_json),
    at: r.at,
  }));
}

export interface SettingsView {
  name: string;
  cohortRequired: boolean;
  caps: Caps;
  retentionDays: number | null;
  defaultCaps: Caps;
  roles: { name: string; policy: RolePolicy | undefined }[];
}

export function settings(db: Db, userId: string, projectId: string): SettingsView {
  requireMember(db, userId, projectId);
  const project = getProject(db, projectId);
  if (!project) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "project not found");
  return {
    name: project.name,
    cohortRequired: project.cohortRequired,
    caps: capsFor(db, projectId),
    retentionDays: retentionDays(db, projectId),
    defaultCaps: { ...DEFAULT_CAPS },
    roles: roleNames(db, projectId).map((name) => ({ name, policy: policyFor(db, projectId, name) })),
  };
}

// ---------------------------------------------------------------------------- changes (lead only)

export function addMember(
  db: Db,
  userId: string,
  projectId: string,
  displayName: string,
  humanRole: HumanRole,
): { member: Member; invite: Invite } {
  const lead = requireLead(db, userId, projectId, "member.create", projectId);
  const name = displayName.trim();
  if (name.length === 0 || name.length > 80) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", "a name of 1-80 characters is required");
  }
  return db.transaction(() => {
    const member = createMember(db, { projectId, displayName: name, humanRole }, lead.memberId);
    return { member, invite: createInvite(db, member.id, lead.memberId) };
  })();
}

function memberInProject(db: Db, projectId: string, memberId: string): Member {
  const m = getMember(db, memberId);
  if (!m || m.projectId !== projectId) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "member not found");
  return m;
}

export function reinvite(db: Db, userId: string, projectId: string, memberId: string): Invite {
  const lead = requireLead(db, userId, projectId, "invite.create", memberId);
  memberInProject(db, projectId, memberId);
  return createInvite(db, memberId, lead.memberId);
}

/** Change a person's role. A project always keeps at least one lead. */
export function setMemberRole(db: Db, userId: string, projectId: string, memberId: string, humanRole: HumanRole): Member {
  const lead = requireLead(db, userId, projectId, "member.role", memberId);
  return db
    .transaction((): Member => {
      const m = memberInProject(db, projectId, memberId);
      if (m.humanRole === "lead" && humanRole !== "lead") {
        const leads = count(db, "SELECT count(*) AS n FROM members WHERE project_id = ? AND human_role = 'lead'", projectId);
        if (leads <= 1) throw new CountersignError("COUNTERSIGN_E_STATE", "a project needs at least one lead");
      }
      db.prepare("UPDATE members SET human_role = ? WHERE id = ?").run(humanRole, memberId);
      appendAudit(db, {
        projectId,
        actor: lead.memberId,
        action: "member.role",
        target: memberId,
        detail: { from: m.humanRole, to: humanRole },
      });
      return { ...m, humanRole };
    })
    .immediate();
}

/** Issue an agent token for a person (or a background agent). The token is shown once. */
export function issueToken(
  db: Db,
  userId: string,
  projectId: string,
  input: { memberId: string | null; role: string; kind: AgentKind },
): { agentId: string; token: string } {
  const lead = requireLead(db, userId, projectId, "agent.create", input.memberId ?? projectId);
  if (input.memberId !== null) memberInProject(db, projectId, input.memberId);
  if (!roleNames(db, projectId).includes(input.role)) {
    throw new CountersignError("COUNTERSIGN_E_SCHEMA", `unknown role: ${input.role}`);
  }
  const { agent, token } = createAgent(
    db,
    { projectId, memberId: input.memberId, kind: input.kind, role: input.role },
    lead.memberId,
  );
  return { agentId: agent.id, token };
}

export function revokeToken(db: Db, userId: string, projectId: string, agentId: string): boolean {
  const lead = requireLead(db, userId, projectId, "agent.revoke", agentId);
  const a = getAgent(db, agentId);
  if (!a || a.projectId !== projectId) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "agent not found");
  return revokeAgent(db, agentId, lead.memberId);
}

function escalationInProject(db: Db, projectId: string, id: string): Escalation {
  const e = getEscalation(db, id);
  if (e.projectId !== projectId) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "escalation not found");
  return e;
}

export function resolve(db: Db, userId: string, projectId: string, id: string, ruling: string): { escalation: Escalation; lesson: Lesson } {
  const lead = requireLead(db, userId, projectId, "escalation.resolve", id);
  escalationInProject(db, projectId, id);
  return resolveEscalation(db, id, ruling, lead.memberId);
}

export function dismiss(db: Db, userId: string, projectId: string, id: string): Escalation {
  const lead = requireLead(db, userId, projectId, "escalation.dismiss", id);
  escalationInProject(db, projectId, id);
  return dismissEscalation(db, id, lead.memberId);
}

function draftInProject(db: Db, projectId: string, id: string): Draft {
  const d = getDraft(db, id);
  if (d.projectId !== projectId) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "draft not found");
  return d;
}

/** A lead approves a held draft: the answer is delivered and a pending lesson is drafted. */
export function approveDraftAction(db: Db, userId: string, projectId: string, id: string): { draft: Draft; lesson: Lesson } {
  const lead = requireLead(db, userId, projectId, "draft.approve", id);
  draftInProject(db, projectId, id);
  return approveDraft(db, id, lead.memberId);
}

/** A lead discards a held draft. */
export function discardDraftAction(db: Db, userId: string, projectId: string, id: string): Draft {
  const lead = requireLead(db, userId, projectId, "draft.discard", id);
  draftInProject(db, projectId, id);
  return discardDraft(db, id, lead.memberId);
}

export type LessonAction = "approve" | "edit" | "dismiss" | "retry";
export const LESSON_ACTIONS: readonly LessonAction[] = ["approve", "edit", "dismiss", "retry"];

export function lessonAction(
  db: Db,
  userId: string,
  projectId: string,
  id: string,
  action: LessonAction,
  text?: string,
): Lesson {
  const lead = requireLead(db, userId, projectId, `lesson.${action}`, id);
  const lesson = getLesson(db, id);
  if (lesson.projectId !== projectId) throw new CountersignError("COUNTERSIGN_E_NOTFOUND", "lesson not found");
  switch (action) {
    case "approve":
      return approveLesson(db, id, lead.memberId);
    case "edit": {
      if (text === undefined || text.trim().length === 0) {
        throw new CountersignError("COUNTERSIGN_E_SCHEMA", "the new lesson text is required");
      }
      requireTextSize(capsFor(db, projectId), text);
      return editLesson(db, id, text, lead.memberId);
    }
    case "dismiss":
      return dismissLesson(db, id, lead.memberId);
    case "retry":
      return retryLesson(db, id, lead.memberId);
  }
}

export function changeCap(db: Db, userId: string, projectId: string, name: string, value: number): Caps {
  const lead = requireLead(db, userId, projectId, "project.cap", projectId);
  return setCap(db, projectId, name, value, lead.memberId);
}

export function changeRetention(db: Db, userId: string, projectId: string, days: number | null): number | null {
  const lead = requireLead(db, userId, projectId, "project.retention", projectId);
  return setRetention(db, projectId, days, lead.memberId);
}

/** Any member may export a thread: they can already read all of it. */
export function exportThreadAction(db: Db, userId: string, projectId: string, threadId: string): ThreadExport {
  return exportThread(db, projectId, threadId, requireMember(db, userId, projectId).memberId);
}

export function deleteThreadAction(db: Db, userId: string, projectId: string, threadId: string): void {
  const lead = requireLead(db, userId, projectId, "thread.delete", threadId);
  deleteThread(db, projectId, threadId, lead.memberId);
}

export function archiveThreadAction(db: Db, userId: string, projectId: string, threadId: string, archived: boolean): void {
  const lead = requireLead(db, userId, projectId, archived ? "thread.archive" : "thread.unarchive", threadId);
  setArchived(db, projectId, threadId, archived, lead.memberId);
}

export function setCohortRequired(db: Db, userId: string, projectId: string, required: boolean): boolean {
  const lead = requireLead(db, userId, projectId, "project.cohort_required", projectId);
  db.prepare("UPDATE projects SET cohort_required = ? WHERE id = ?").run(required ? 1 : 0, projectId);
  appendAudit(db, {
    projectId,
    actor: lead.memberId,
    action: "project.cohort_required",
    target: projectId,
    detail: { required },
  });
  return required;
}
