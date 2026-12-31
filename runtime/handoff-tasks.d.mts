import type { HandoffScope, NativeHandoffPrompt } from "../project-memory/handoff-store.mjs";
import type { requestHandoffAuthority } from "../project-memory/memory-api.mjs";

export type HandoffTaskState = "ready" | "later" | "archived" | "finished";

export interface HandoffTaskRequest {
	action:
		| "list"
		| "detail"
		| "select"
		| "archive"
		| "restore"
		| "snooze"
		| "pin"
		| "unpin"
		| "delete";
	/** Exact current checkpoint pins. Never resolved to later heads. */
	pins?: string[];
	/** Epoch milliseconds. */
	until?: number;
	/** The current head pin of the exact subtree requested for detail. */
	branch?: string;
	state?: HandoffTaskState;
	sourceClient?: "claude-code" | "codex";
	version?: string;
	cursor?: string;
	purge?: true;
	confirmation?: string;
}

export interface HandoffTaskSummary {
	taskId: string;
	pin: string;
	title: string;
	state: HandoffTaskState;
	pinned: boolean;
	updatedAt: number;
	logicalId?: string;
	parentId?: string;
	groupId?: string;
	interruptionId?: string;
	blockedBy: string[];
	reason?: string;
	/** The catalog lists this task as ready with only a dependency warning. */
	dependencyOnly?: true;
	until?: number;
	nextAction?: string;
	/** Only on successful selection. Execution is a separate user action. */
	command?: string;
	sourceClient?: "codex" | "claude-code";
	verification?: "Verified live" | "Awaiting verification";
	result?: {
		summary: string;
		reference?: string;
		stage?: "local_commit" | "merged" | "published" | "live_verified";
	};
}

export function handoffResultSummary(
	result: NonNullable<HandoffTaskSummary["result"]>,
): NonNullable<HandoffTaskSummary["result"]>;
export function handoffVerification(
	task: Pick<HandoffTaskSummary, "state" | "result">,
): HandoffTaskSummary["verification"];

export interface HandoffTaskResult {
	status: "ok" | "confirm" | "denied" | "stale" | "blocked" | "limit" | "invalid" | "unavailable";
	message?: string;
	migrationRequired?: true;
	/** Internal acknowledgment consumed by the native reply renderer. */
	continuation?: string;
	counts?: Record<HandoffTaskState, number>;
	canOpen?: boolean;
	/** The checkout has no branch. Tasks open here, but manager commands are refused. */
	noBranch?: true;
	tasks?: HandoffTaskSummary[];
	confirmation?: string;
	version?: string;
	nextCursor?: string;
}

export interface HandoffCatalogSession {
	home: string;
	taskScope: HandoffScope;
	generation: string;
	head: string;
	canOpen: boolean;
	current(): boolean;
	confirm(): Promise<boolean>;
	withConsent<T>(action: () => T): T | false | undefined;
	reconcile(): Promise<boolean>;
}

/** Shown where someone moves saved work or starts workers in a checkout that has no branch. */
export const NO_BRANCH: string;
/** Shown where someone asks for saved work during a rebase. */
export const REBASING: string;
export function validHandoffTaskRequest(request: unknown): request is HandoffTaskRequest;
export function parseHandoffTaskArgs(args: string[]): HandoffTaskRequest | undefined;
export function runHandoffTasks(
	request: HandoffTaskRequest,
	deps: {
		access: () => Promise<HandoffCatalogSession>;
		current?: () => boolean;
		managerSelection?: boolean;
		native?: NativeHandoffPrompt;
	},
): Promise<HandoffTaskResult>;

/** Runs the live access check and remembers its answer on this device. */
export function rememberHandoffPlan(
	check: typeof requestHandoffAuthority,
	...request: Parameters<typeof requestHandoffAuthority>
): ReturnType<typeof requestHandoffAuthority>;
