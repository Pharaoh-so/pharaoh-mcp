export {
	supportsAutomaticRuntimeHooks,
	syncRuntimeHooks,
	updateRuntimeHooks,
} from "./runtime-hook-settings.d.mts";

interface LocalWorktreeHookOptions {
	node?: string;
	settingsPath?: string;
	viaLauncher?: boolean;
	home?: string;
	env?: NodeJS.ProcessEnv;
	scope?: { kind: "global" } | { kind: "local"; root: string };
	/** The explicit server flag in the registered proxy launch, when present. */
	server?: string;
	/** Write the portable entry (Claude Code, Global, not Windows) and guard another machine's. */
	portable?: boolean;
	/** The checkout whose Claude settings can override the user profile. */
	projectRoot?: string;
	/** Claude's launch directory, even when the checkout root or current directory differs. */
	primaryCwd?: string;
	currentCwd?: string;
	workspaceRoot?: string;
}

/** Absolute deadline in milliseconds on the hook process's performance clock. */
export function handoffDeadline(
	input: { hook_event_name: string; prompt?: string },
	batch?: boolean,
): number;

/** Install or remove the managed local-worktree hooks without changing client trust. */
export function syncLocalWorktreeHooks(
	client: "claude-code" | "codex",
	hookPath: string | null,
	options?: LocalWorktreeHookOptions,
): void;

/** Maintain the shared subfolder route for a verified Local Claude installation. */
export function reconcileClaudeLinks(
	hookPath: string | null,
	options: LocalWorktreeHookOptions,
): "ready" | "disabled" | "failed";

/** Repair only an already-verified managed registration, without changing host trust. */
export function repairLocalWorktreeHooks(
	client: "claude-code" | "codex",
	hookPath: string,
	options?: LocalWorktreeHookOptions,
): void;

/** Verify the exact status command and incumbent before observing a quota payload. */
export function claudeQuotaEntryOwned(
	hookPath: string,
	incumbent: string,
	options?: LocalWorktreeHookOptions,
): boolean;

/** Whether Codex's installed prompt hook has today's time limit, not an older install's three seconds. */
export function codexPromptHookHasTime(
	hookPath: string,
	options?: LocalWorktreeHookOptions,
): boolean;

/** Add or remove the session-start update notice's one SessionStart handler. */
export function syncUpdateNoticeHook(
	client: "claude-code" | "codex",
	hookPath: string | null,
	options?: {
		node?: string;
		settingsPath?: string;
		home?: string;
		env?: NodeJS.ProcessEnv;
		scope?: { kind: "global" } | { kind: "local"; root: string };
		/** Write the portable entry (Claude Code, Global, not Windows) and guard another machine's. */
		portable?: boolean;
	},
): void;

/** The client's settings folder and file that Windows reader checks refuse; empty elsewhere. */
export function refusedHookSettings(
	client: "claude-code" | "codex",
	options?: {
		settingsPath?: string;
		home?: string;
		env?: NodeJS.ProcessEnv;
		scope?: { kind: "global" } | { kind: "local"; root: string };
	},
): string[];

/** Pharaoh-marked hooks whose absolute Node or script path is missing: one entry per handler. */
export function deadPharaohHooks(
	client: "claude-code" | "codex",
	options?: {
		settingsPath?: string;
		home?: string;
		env?: NodeJS.ProcessEnv;
		scope?: { kind: "global" } | { kind: "local"; root: string };
	},
): Array<{ event: string; missing: string }>;

/** How many Pharaoh-marked hooks name this machine's own absolute paths, which a portable install replaces. */
export function ownAbsolutePharaohHooks(
	client: "claude-code" | "codex",
	options?: { settingsPath?: string; home?: string; env?: NodeJS.ProcessEnv },
): number;
/** How many Pharaoh-marked hooks are another machine's, guarded so they do nothing here. */
export function guardedPharaohHooks(
	client: "claude-code" | "codex",
	options?: {
		settingsPath?: string;
		home?: string;
		env?: NodeJS.ProcessEnv;
		scope?: { kind: "global" } | { kind: "local"; root: string };
	},
): number;

/** Write this machine's hook entry, ~/.pharaoh/bin/pharaoh-hook; returns its path. */
export function writePortableHookShim(options: {
	home?: string;
	node: string;
	launcher: string;
}): string;

export function runtimeScopeMatches(
	scope: { kind: "global" } | { kind: "local"; root: string },
	options?: { cwd?: string; inputCwd?: string },
): boolean;
export function runtimeScopeFromArguments(
	args: string[],
): { kind: "global" } | { kind: "local"; root: string } | null;
