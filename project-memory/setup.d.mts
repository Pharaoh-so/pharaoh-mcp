import type { MemoryInstallScope } from "./install-scope.mjs";

type MemoryCredentials = {
	sse_url: string;
	access_token?: string;
	expires_at?: string;
	project_memory?: Array<{ repo: string; revision: string | null }>;
	project_memory_status?: "unavailable";
	/** Set by a completed hint check; without it, no hint means "not checked yet". */
	project_memory_checked_at?: string;
};

type MemoryHookChoices = {
	accepted: string[];
	declined: string[];
	graphClients: string[];
	/** Clients whose selected installation may retain or enable diagnostic hooks. */
	diagnosticClients?: string[];
	notices: string[];
	removeUnentitled?: boolean;
};

/** Managed Global registration to check again before publishing a stable Codex command. */
export type CodexMemoryLaunch = {
	node: string;
	launcher: string;
	entry: string;
	/** Re-read the active release and its signed evidence at every publication check. */
	selectVersion: (
		root: string,
		options: { log: false },
	) => { version: string; entry: string } | null;
	stagedReleaseVerified: (root: string, version: string) => boolean;
	registered: (version: string) => boolean;
};

type MemoryHookSetup = {
	credentials?: MemoryCredentials;
	home?: string;
	env?: NodeJS.ProcessEnv;
	cwd?: string;
	node?: string;
	packageRoot?: URL;
	scope?: MemoryInstallScope;
	/** Write Claude Code's Global hooks as portable entries; install sets it once its probe passed. */
	portable?: boolean;
	codexLaunch?: CodexMemoryLaunch;
};

export function chooseMemoryHooks(options: {
	credentials?: MemoryCredentials;
	clients: string[];
	requested?: boolean;
	ask: (question: string, defaultAnswer: boolean) => Promise<boolean | null>;
	home?: string;
	env?: NodeJS.ProcessEnv;
	scope?: MemoryInstallScope;
}): Promise<MemoryHookChoices>;

export function applyMemoryHookChoices(
	decision: MemoryHookChoices,
	options?: MemoryHookSetup,
): string[];

export function syncMemoryHooks(
	options?: MemoryHookSetup & {
		clients?: string[];
		graphClients?: string[];
		diagnosticClients?: string[];
		enable?: boolean;
	},
): string[];

export function ensureMemoryHooks(
	info: { name?: string; version?: string } | undefined,
	credentials: MemoryCredentials | null | undefined,
	options?: MemoryHookSetup & { onlyIfAbsent?: (projectRoot: string) => boolean },
): string[];

/** Check an existing portable Claude installation and publish only its selected bundle. */
export function refreshInstalledClaudeMemory(
	credentials: MemoryCredentials,
	options: Pick<CodexMemoryLaunch, "selectVersion" | "stagedReleaseVerified"> & {
		home: string;
		env?: NodeJS.ProcessEnv;
		node: string;
		packageRoot: URL;
		recheck: () => void;
		verifyRelease: (
			version: string,
			digest: (packageRoot: URL) => string,
		) => Promise<{
			version: string;
			entry: string;
			integrity: string;
			sha256: string;
			recheck: () => void;
		}>;
	},
): Promise<void>;

/** Returns only verified clients with no existing installation. */
export function repairInstalledMemoryRuntimes(
	credentials: MemoryCredentials,
	options: MemoryHookSetup & {
		savedCredentials: () => MemoryCredentials | null;
		current: () => boolean;
		verifiedClients: (projectRoot: string) => string[];
		/** Without a feed registration only the identified caller may be maintained. */
		onlyClient?: "codex" | "claude-code";
		/** Called when files need a repair, before any request. A Codex prompt can wait from here on. */
		starting?: (repo: string, deadline: number) => void;
		feedAccess: (repo: string, deadline: number) => Promise<boolean | "map-only">;
		/** Called when the repair is done or shown to be unneeded, or when its time ran out first. */
		ended?: (how: "done" | "late") => void;
		/** All the time it has, in milliseconds. */
		limit?: number;
		/** Ends its requests early. */
		signal?: AbortSignal;
	},
): Promise<string[]>;

/**
 * What takes the retired change review's hooks out of Claude Code's settings in one scope;
 * undefined when none are there. Call it inside withMemoryInstallLock.
 */
export function retiredReviewHooks(
	home: string,
	env: NodeJS.ProcessEnv,
	scope: MemoryInstallScope,
): (() => void) | undefined;
