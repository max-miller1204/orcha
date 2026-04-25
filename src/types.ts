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
}

// ---------- Task packets (parsed from PROMPT.md frontmatter) ----------

export interface TaskPacket {
	id: string;
	slug: string;
	deps: string[];
	areaPath: string;
	promptPath: string;
	statusPath: string;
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
}

// ---------- Per-batch state (.claude/orcha/batches/<id>/state.json) ----------

export interface BatchState {
	id: string;
	createdAt: string;
	waves: string[][];
	laneAssignments: Record<string, number>;
	taskStates: Record<string, TaskState>;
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
} as const;

export type OrchaEnvKey = keyof typeof ENV_VARS;
export type OrchaEnv = Partial<Record<(typeof ENV_VARS)[OrchaEnvKey], string>>;
