export type HumanRole = "lead" | "engineer" | "observer";
export type AgentKind = "interactive" | "background";

export type MessageScope = "everyone" | "nobody" | string[];
export type AnswerScope = "everything" | "own_threads" | "review_replies" | "none";

export interface RolePolicy {
  /** Which roles this role may open messages to. */
  canMessage: MessageScope;
  /** What this role may answer. */
  canAnswer: AnswerScope;
}

/**
 * The sender of a human's message in a thread, and the actor when the owner uses the admin
 * CLI. Dashboard changes record the deciding member's id as the audit actor instead.
 */
export const ADMIN_OPERATOR = "admin";

/** The role shown to agents on a human's messages; no agent role may use this name. */
export const HUMAN_SENDER_ROLE = "human";

/** Default role matrix (book 5.1). Editable per project; stored as policy_json. */
export const DEFAULT_ROLES: Readonly<Record<string, RolePolicy>> = {
  lead: { canMessage: "everyone", canAnswer: "everything" },
  engineer: { canMessage: ["lead", "reviewer"], canAnswer: "own_threads" },
  reviewer: { canMessage: ["lead"], canAnswer: "review_replies" },
  observer: { canMessage: "nobody", canAnswer: "none" },
};
