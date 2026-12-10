/** Explicit activation boundary, independent of shared credentials and runtime binaries. */
export type NativeFeedHookScope = { kind: "global" } | { kind: "local"; root: string };
/** Marker identifying only Pharaoh's automatically installed native context handlers. */
export const NATIVE_FEED_MARKER: string;
/** Obtain or create a stable adapter registration in the selected private home. */
export function nativeFeedRegistration(
	client: "claude-code" | "codex",
	options?: { home?: string },
): string;
/** Install/remove native feed hooks without changing trust or other hook definitions. */
export function syncNativeFeedHooks(
	client: "claude-code" | "codex",
	hookPath: string | null,
	options?: {
		node?: string;
		settingsPath?: string;
		home?: string;
		env?: NodeJS.ProcessEnv;
		viaLauncher?: boolean;
		registration?: string;
		serverArgv?: string[];
		scope?: NativeFeedHookScope;
		/** Claude Code Global with viaLauncher: name ~/.pharaoh/bin/pharaoh-hook, not this machine's paths. */
		portable?: boolean;
	},
): void;
/**
 * At session start, rewrite Pharaoh's own Claude Code feed handlers when they are exactly the
 * other shape this version's installer writes for `options.registration`; leaves everything else.
 * @returns Whether the settings were rewritten.
 */
export function refreshNativeFeedHooks(
	client: "claude-code" | "codex",
	options: {
		registration: string;
		settingsPath?: string;
		home?: string;
		env?: NodeJS.ProcessEnv;
		scope?: NativeFeedHookScope;
		/** Asked only once a rewrite is due; false leaves the settings alone. */
		canWrite?: () => boolean;
	},
): boolean;
/** Read-only proof of an unchanged managed registration with enabled hook handlers. */
export function nativeFeedHooksReady(
	client: "claude-code" | "codex",
	hookPath: string,
	options: NonNullable<Parameters<typeof syncNativeFeedHooks>[2]>,
): boolean;
/** Read the independent native context opt-out without changing it. */
export function nativeFeedEnabled(
	client: "claude-code" | "codex",
	options?: { home?: string },
): boolean;
/** Save an explicit independent native context choice. */
export function setNativeFeedEnabled(
	client: "claude-code" | "codex",
	enabled: boolean,
	options?: { home?: string },
): void;
/** Persist the per-client preview choice independently of base feed and hook trust. */
export function setNativeFeedPreviewEnabled(
	client: "claude-code" | "codex",
	enabled: boolean,
	options?: { home?: string },
): void;

/** The dependency feed's mode: "deliver", "shadow", or null when off (on by default for Claude Code). */
export function nativeFeedDependencyMode(
	client: "claude-code" | "codex",
	options?: { home?: string },
): "deliver" | "shadow" | null;
/** Choose the dependency feed's mode, or null for the default; resync hooks afterwards. */
export function setNativeFeedDependencyMode(
	client: "claude-code" | "codex",
	mode: "deliver" | "shadow" | "off" | null,
	options?: { home?: string },
): void;

/** Resolve the native hook settings file in the configured client home. */
export function nativeFeedSettingsPath(
	client: "claude-code" | "codex",
	options?: { home?: string; env?: NodeJS.ProcessEnv; scope?: NativeFeedHookScope },
): string;
/** Why parallel-agent notices are or aren't on, from local files and the hook's precedence. */
export function nativeFeedDependencyState(
	client: "claude-code" | "codex",
	options?: { home?: string; env?: NodeJS.ProcessEnv; settingsPath?: string },
): "on" | "shadow" | "off-choice" | "off-native" | "off-hooks" | "not-installed" | "unsupported";
/**
 * The Node that runs a client's native feed hook here, only when this machine's install wrote
 * that hook exactly (safe settings, the saved registration, an enabled group); otherwise null.
 */
export function nativeFeedHookNode(
	client: "claude-code" | "codex",
	options?: {
		home?: string;
		env?: NodeJS.ProcessEnv;
		settingsPath?: string;
		scope?: NativeFeedHookScope;
	},
): string | null;
/** Remember the client build the proxy last negotiated; refreshed hourly or on a change. */
export function recordNativeClientBuild(
	client: "claude-code" | "codex",
	info: { name?: string; version?: string } | undefined,
	options?: { home?: string; now?: number },
): void;
/** The client build recordNativeClientBuild saved, or null. */
export function lastNativeClientBuild(
	client: "claude-code" | "codex",
	options?: { home?: string },
): { name: string; version: string; seenAt: number } | null;
