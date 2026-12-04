/** Merge the observer's marked groups into a native user hook configuration. */
export function updateRuntimeHooks(
	config: Record<string, unknown>,
	client: "claude-code" | "codex",
	hookPath: string | null,
	node?: string,
	clientBuild?: string,
	generation?: string,
	selectionId?: string,
	metadataVersion?: 1 | 2,
	targetId?: string,
): Record<string, unknown>;

/** Install or remove the managed local-worktree hooks without changing client trust. */
export function syncLocalWorktreeHooks(
	client: "claude-code" | "codex",
	hookPath: string | null,
	options?: {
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
	},
): void;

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
