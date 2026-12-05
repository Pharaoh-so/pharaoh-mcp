/** Closed observer hook settings API for the installed runtime-observations bundle. */

export {
	runtimeScopeFromArguments,
	runtimeScopeMatches,
	runtimeSettingsPath,
} from "./runtime-scope.mjs";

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

/** Check that automatic enrollment can add hooks without replacing a previous observer. */
export function supportsAutomaticRuntimeHooks(
	client: "claude-code" | "codex",
	options?: {
		home?: string;
		env?: NodeJS.ProcessEnv;
		settingsPath?: string;
		scope?: { kind: "global" } | { kind: "local"; root: string };
	},
): boolean;

/** Install or remove independently marked observer hooks. Local scope needs privatePaths. */
export function syncRuntimeHooks(
	client: "claude-code" | "codex",
	hookPath: string | null,
	options?: {
		node?: string;
		settingsPath?: string;
		home?: string;
		env?: NodeJS.ProcessEnv;
		scope?: { kind: "global" } | { kind: "local"; root: string };
		clientBuild?: string;
		generation?: string;
		metadataVersion?: 1 | 2;
		targetId?: string;
		automatic?: boolean;
		privatePaths?: (
			scope: { kind: "local"; root: string },
			paths: string[],
		) => void;
	},
): void;

export function readHookSettings(
	client: "claude-code" | "codex",
	path: string,
	removalMarker?: string,
	local?: boolean,
): { config: Record<string, unknown>; exists: boolean; identity: string | null };

export function writeHookSettings(
	path: string,
	config: Record<string, unknown>,
	next: Record<string, unknown>,
	exists: boolean,
	identity: string | null,
	windows?: boolean,
	scope?: { kind: "global" } | { kind: "local"; root: string },
	privatePaths?: (
		scope: { kind: "local"; root: string },
		paths: string[],
	) => void,
): void;
