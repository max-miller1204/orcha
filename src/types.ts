/**
 * Locked interface contracts for orcha.
 *
 * These shapes are load-bearing for every later wave. Changing them is a
 * spec-level amendment, not a routine refactor — every chunk in Waves 2 and 3
 * imports from this file.
 */

// ---------- Roles ----------

export type TaskRole = "worker" | "reviewer" | "merger";
export type Role = TaskRole | "supervisor";

export type ThinkingBudget = "off" | "low" | "medium" | "high";

export interface RoleConfig {
	model: string | "inherit";
	thinking: ThinkingBudget;
}

export interface RolesConfig {
	worker: RoleConfig;
	reviewer: RoleConfig;
	merger: RoleConfig;
	supervisor: RoleConfig;
}

// ---------- Project config (.claude/orcha/config.json) ----------

export interface OrchaConfig {
	tasksRoot: string;
	roles: RolesConfig;
	tmux: {
		dashboardWindow: string;
		popupSize: string;
	};
	web: {
		port: number;
	};
	// v2 additions — all optional with sensible defaults so v1 configs keep working.
	repos?: Record<string, RepoConfig>;
	defaultRepo?: string;
	integration?: IntegrationConfig;
	mail?: MailConfig;
	review?: ReviewConfig;
}

// ---------- v2: polyrepo ----------

export interface RepoConfig {
	path: string;
	defaultBranch: string;
}

// ---------- v2: auto-integration ----------

export type IntegrationMode = "manual" | "ff-only" | "merge" | "rebase" | "pr";

export interface IntegrationConfig {
	mode: IntegrationMode;
	remote?: string;
	prBase?: string;
}

export type IntegrationResultStatus = "ok" | "conflict" | "failed";

export interface IntegrationState {
	mode: IntegrationMode;
	attemptedAt: string;
	result: IntegrationResultStatus;
	detail?: string;
}

// ---------- v2: mail ----------

export type MailboxMessageType = "steer" | "query" | "abort" | "info" | "reply" | "escalate";

export interface MailboxMessage {
	id: string;
	batchId: string;
	from: string;
	to: string;
	type: MailboxMessageType;
	content: string;
	timestamp: number;
	expectsReply?: boolean;
	replyTo?: string;
}

export interface MailConfig {
	enabled: boolean;
	broadcastEnabled?: boolean;
}

// ---------- v2: inline review_step ----------

export type ReviewLevel = 0 | 1 | 2 | 3;
export type ReviewType = "plan" | "code";
export type ReviewVerdict = "APPROVE" | "REVISE" | "RETHINK" | "UNAVAILABLE";

export interface ReviewConfig {
	defaultLevel: ReviewLevel;
}

// ---------- Task packets (parsed from PROMPT.md frontmatter) ----------

export interface TaskPacket {
	id: string;
	slug: string;
	deps: string[];
	areaPath: string;
	promptPath: string;
	statusPath: string;
	// v2 additions — both optional. `repo` falls back to config.defaultRepo or
	// the implicit "default" repo at the project root. `reviewLevel` falls back
	// to config.review.defaultLevel (or 0).
	repo?: string;
	reviewLevel?: ReviewLevel;
}

// ---------- Per-task runtime state ----------

export type TaskStateName =
	| "pending"
	| "running"
	| "thinking"
	| "blocked"
	| "review"
	| "merge"
	| "done"
	| "failed";

export interface TaskState {
	id: string;
	role: TaskRole;
	state: TaskStateName;
	lane: number;
	paneId?: string;
	lastEvent?: string;
	lastEventAt?: string;
	// v2 additions — optional for backward-compat with v1 BatchState files on disk.
	repo?: string;
	reviewCounter?: number;
}

// ---------- Per-batch state (.claude/orcha/batches/<id>/state.json) ----------

export interface RepoBatchState {
	path: string;
	baseBranch: string;
	orchBranch: string;
}

export interface BatchState {
	id: string;
	createdAt: string;
	waves: string[][];
	laneAssignments: Record<string, number>;
	taskStates: Record<string, TaskState>;
	// v2 additions — optional. v1 single-repo batches may omit `repos`; readers
	// should default to a single implicit "default" repo at projectRoot when
	// absent. `integrationState` is only present after a terminal-hook attempt.
	repos?: Record<string, RepoBatchState>;
	integrationState?: IntegrationState;
}

// ---------- Worker JSON-stream events ----------

export type WorkerEvent =
	| { type: "start"; taskId: string; role: TaskRole; ts: string }
	| { type: "thinking"; taskId: string; ts: string }
	| { type: "tool_use"; taskId: string; tool: string; summary?: string; ts: string }
	| { type: "tool_result"; taskId: string; tool: string; ok: boolean; ts: string }
	| { type: "message"; taskId: string; text: string; ts: string }
	| { type: "status_update"; taskId: string; status: string; ts: string }
	| { type: "exit"; taskId: string; code: number; ts: string }
	| { type: "error"; taskId: string; message: string; ts: string };

// ---------- Locked env-var names ----------
//
// Every spawned role process gets these. Names cannot change without an
// amendment — agent prompts and the dispatcher both refer to them by name.

export const ENV_VARS = {
	BATCH_ID: "ORCHA_BATCH_ID",
	TASK_ID: "ORCHA_TASK_ID",
	LANE: "ORCHA_LANE",
	ROLE: "ORCHA_ROLE",
	WORKTREE: "ORCHA_WORKTREE",
	STATUS_PATH: "ORCHA_STATUS_PATH",
	// v2 additions — only emitted to env when the orchestrator has values for
	// them (i.e. a polyrepo batch / a task with reviewLevel set / a v2-aware
	// orchestrator). v1 batches leave these unset, and worker.md gates v2
	// behavior on their presence.
	REPO: "ORCHA_REPO",
	REVIEW_LEVEL: "ORCHA_REVIEW_LEVEL",
	BATCH_DIR: "ORCHA_BATCH_DIR",
} as const;

export type OrchaEnvKey = keyof typeof ENV_VARS;
export type OrchaEnv = Partial<Record<(typeof ENV_VARS)[OrchaEnvKey], string>>;
