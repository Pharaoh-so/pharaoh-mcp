/** Validated native event adapter; unknown events produce no context. */
export function runNativeFeedHook(
	payload: unknown,
	options: {
		client: "codex" | "claude-code";
		registration: string;
		server: string;
		serverArgv?: string[];
		home?: string;
		credentialsPath?: string;
		now?: () => number;
		startedAt?: number;
		/** Trusted caller override used for isolated tests, never parsed from a hook payload. */
		hostInstance?: string;
		/** Trusted override of PHARAOH_NATIVE_DEPENDENCY_FEED: "1" delivers, "shadow" never emits. */
		dependencyFeed?: string | null;
		/** The registered command set PHARAOH_DEPENDENCY_HOOKS=1: the default may deliver. */
		dependencyHooks?: boolean;
		launch?: (job: Record<string, unknown>, now?: number) => unknown;
	},
): { hookSpecificOutput: { hookEventName: string; additionalContext: string } } | null;

/** Leave the dependency feed's ambiguity mark for a payload too large to deliver context to. */
export function recordOversizedNativeFeedBoundary(
	payload: unknown,
	options: Parameters<typeof runNativeFeedHook>[1],
): boolean;

/** Content-free dependency feed counts for one native root. None establish model receipt. */
export interface DependencyFeedCounts {
	boundaries: number;
	ambiguousBoundaries: number;
	gapMarks: number;
	backgroundShells: number;
	reads: number;
	readsUncorroborated: number;
	readsIneligible: number;
	ownWrites: number;
	ownWritesQuarantined: number;
	fileChecks: number;
	deltas: number;
	deltasBeforeEdit: number;
	blocked: number;
	quarantined: number;
	reverted: number;
	cancelledByReread: number;
	noSibling: number;
	budgetMissed: number;
	claims: number;
	released: number;
	handoffs: number;
	handoffsUnknown: number;
	shadowHandoffs: number;
	delayBoundaries: number;
	delayMs: number;
	followupReads: number;
	followupEdits: number;
	shadowFollowupReads: number;
	shadowFollowupEdits: number;
}

/** Whether a shell command is plainly read-only for the working tree; unknown means no. */
export function readOnlyShell(command: unknown): boolean;

/** Local dependency feed counts per native root, without paths or contents. */
export function summarizeDependencyFeed(options?: { home?: string; credentialsPath?: string }): {
	version: 1;
	roots: { workers: number; consumers: number; counts: DependencyFeedCounts }[];
};
/** Confirm a successful output handoff once, without claiming model consumption. */
export function confirmNativeFeedEmission(output: object): boolean;

/** Revalidate a pilot save claim immediately before writing its packet. */
export function prepareNativeFeedOutput(output: object): boolean;
