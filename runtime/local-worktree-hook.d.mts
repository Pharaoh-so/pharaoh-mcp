import type { CheckoutEvidence, VerifiedCheckout } from "../src/local/dispatch.js";
import type {
	requestHandoffAuthority,
	requestHandoffCount,
	requestHandoffMirror,
} from "../project-memory/memory-api.mjs";
import type {
	captureHandoffEvidence,
	readHandoffCheckout,
	resumeHandoffEvidence,
	verifyHandoffSourceTree,
} from "../src/local/handoff-evidence.js";
import type { RuntimeScope } from "./runtime-scope.mjs";

/** Opaque identity of one initialized managed stdio connection. */
export interface LocalRuntimeGeneration {
	readonly client: "claude-code" | "codex";
}

/** Private native conversation reference shared with project-memory egress checks. */
export interface LocalMemoryBinding {
	readonly client: "claude-code" | "codex";
	readonly sessionRef: string;
}

/** Native managed runtime identity and trusted checkout resolver. */
interface LocalWorktreeHookOptions {
	/** Observe the native epoch that a prompt or lifecycle boundary replaced. */
	onReset?(nativeSession: string, epoch: string): void;
	/** Recheck this exact prompt epoch before sharing optional project history. */
	onPrompt?(current: () => boolean): void;
	/** Retry only an unentered grant write, still fenced by its original turn. */
	onGrantBusy?(checkout: VerifiedCheckout, retry: () => true | null | undefined): void;
	/** Negotiated native client family. */
	client: "claude-code" | "codex";
	/** Verified launch scope. Omitted for legacy Global callers. */
	scope?: RuntimeScope;
	/** Local hash of the exact managed runtime and current sign-in. */
	binding?: string;
	/** Stable identity of the exact managed launch for ordinary native memory calls. */
	memoryRuntime?: string;
	/** The key for memory calls that Claude's desktop app sends to its own copy. */
	appMemoryRuntime?: string;
	/** Resolver called only on native or previously verified directories. */
	resolveCheckout(cwd: string): CheckoutEvidence;
	/** Eligibility shared with saved-source snapshots. */
	isSourcePath?(path: string): boolean;
	/** Confined source fingerprints. Null is proven absence, missing entries are uncertain. */
	readSourceFingerprints?(
		checkout: VerifiedCheckout,
		paths: readonly string[],
		visit?: (path: string, bytes: Buffer) => void,
	): ReadonlyMap<string, string | null> | undefined;
	/** The confined index and nonignored untracked inventory for additional source. */
	visibleSourcePaths?(checkout: VerifiedCheckout): readonly string[] | undefined;
	/** Override for the private state home. */
	home?: string;
	/** Override for the clock. */
	now?: number;
}

/** Source references that the managed hook can use to match prior decisions on-device. */
export interface FirstPromptDesign {
	/** Local-only component, caller and token references. */
	text: string;
	/** Selected production file in the current checkout. */
	target: string;
	/** When true, require a corroborating symbol for every match. */
	representative: boolean;
	/** The cited symbols and whether each file is a verified dependency. */
	references: Array<{ file: string; name: string; direct: boolean }>;
}

/** Why a visual prompt got no design cue, or a cue without recorded history. Codes only: no path or prompt text. */
export interface FirstPromptOutcome {
	/**
	 * no-target: no production UI file matched; tie: more than one did; non-production: only a test,
	 * example, fixture or build file did; unsupported: the match's file type isn't analyzed; no-facts:
	 * the target has no components, callers or tokens to cite, and no recorded reasons stood in;
	 * no-analyzer: the installed local analyzer doesn't read design facts; unverified: the folder
	 * isn't a Git checkout with one GitHub origin Pharaoh can verify; failed: the local read failed;
	 * unfinished: the read ran out of time, or the checkout or hook settings changed during it.
	 */
	silence?:
		| "no-target"
		| "tie"
		| "non-production"
		| "unsupported"
		| "no-facts"
		| "no-analyzer"
		| "unverified"
		| "failed"
		| "unfinished";
	/**
	 * shallow: a shallow clone; no-default-branch: none of origin/HEAD, main or master; no-reasons:
	 * no commit records a usable reason for the target; unconfirmed: not read or confirmed in time.
	 */
	history?: "shallow" | "no-default-branch" | "no-reasons" | "unconfirmed";
}

/** The last visual prompt's outcome, as the hook records it for `--doctor`. */
export interface FirstPromptRecord extends FirstPromptOutcome {
	/** The client whose hook ran. */
	client: "claude-code" | "codex";
	/** When, in milliseconds since the epoch. */
	at: number;
	/** Whether a cue reached the prompt. */
	shown: boolean;
}

/**
 * The record for one visual prompt: no silence when the cue was shown; "unfinished" when a cue
 * came back but wasn't shown, or the read never answered; otherwise the read's own reason.
 */
export function firstPromptRecord(
	client: "claude-code" | "codex",
	at: number,
	cue: unknown,
	shown: boolean,
	outcome: FirstPromptOutcome,
): FirstPromptRecord;

/** Every silence code, as the hook records them. */
export const FIRST_PROMPT_SILENCES: readonly NonNullable<FirstPromptOutcome["silence"]>[];
/** Every history code, as the hook records them. */
export const FIRST_PROMPT_HISTORY_GAPS: readonly NonNullable<FirstPromptOutcome["history"]>[];

/** Record the last visual prompt's outcome under ~/.pharaoh/local-worktree; never throws. */
export function recordFirstPromptOutcome(home: string, record: FirstPromptRecord): void;

/** The last visual prompt's recorded outcome, or undefined when none is readable. */
export function readFirstPromptOutcome(home: string): FirstPromptRecord | undefined;

/** Options for one first-prompt hosted read. */
export interface FirstPromptMemoryOptions {
	client: "codex" | "claude-code";
	home: string;
	scope?: { kind: "global" } | { kind: "local"; root: string };
	credentials: unknown;
	currentTurn: () => boolean;
	deadline: number;
	/** Ends the hook turn: cancels the request and invalidates the renderer. */
	signal: AbortSignal;
	/** Cancels only the request; a renderer already returned stays valid. */
	readWindow?: AbortSignal;
	send?: (url: string, init: RequestInit) => Promise<Response>;
}

/** Read an eligible repository packet and return a consent-checked local matcher. */
export function firstPromptMemory(
	checkout: VerifiedCheckout,
	options: FirstPromptMemoryOptions,
): Promise<((design: FirstPromptDesign) => string) | undefined>;

/**
 * The prompt local targeting reads, and the hosted read it may start. Opt-out wording skips only
 * that read. `prepare` takes the design read's window, which cancels only the request.
 */
export function firstPromptRequest(
	prompt: string,
	memory?: Omit<FirstPromptMemoryOptions, "readWindow">,
): {
	prompt: string;
	prepare?: (
		checkout: VerifiedCheckout,
		readWindow: AbortSignal,
	) => Promise<((design: FirstPromptDesign) => string) | undefined>;
};

/** What the first prompt's recorded history may carry. */
export interface FirstPromptHistoryOptions {
	/** True only while automatic capture runs for this client: the commit-message consent is offered. */
	offerRecord: boolean;
	/** The capture pattern filter every quoted commit text must pass. */
	safe(text: string): boolean;
}

/** Read the capture opt-out and the Memory switch for the first prompt's recorded history. */
export function firstPromptHistory(
	client: "claude-code" | "codex",
	home: string,
	scope: { kind: "global" } | { kind: "local"; root: string } | undefined,
	credentials: object | undefined,
): FirstPromptHistoryOptions;

/** Add a first-prompt cue to the prompt's hook result, hosted history only while `managed()`. */
export function renderFirstPromptCue<
	R extends { hookSpecificOutput: { additionalContext?: string } },
>(
	result: R,
	cue: FirstPromptDesign & { recall?: (design: FirstPromptDesign) => string },
	managed: () => boolean,
): R;

/**
 * The compiled analysis a hook command runs with. The hook loads it from this
 * package's build (dist/local-host.js), so runtime/ imports nothing from src/.
 */
export interface LocalWorktreeAnalysis {
	visualRequest(prompt: string): boolean;
	/**
	 * Return checkout-local design evidence for an identifiable visual request. `prepare` starts
	 * an optional hosted read whose signal aborts when only the final recheck's reserve remains;
	 * `recall` is its value when a completed recheck covered its arrival. With `history`, reasons
	 * recorded in the target's default-branch commits are appended once confirmed current.
	 * `report` hears why there is no cue, or why a cue carries no history.
	 */
	readFirstPromptDesign<T>(
		cwd: string,
		prompt: string,
		signal: AbortSignal,
		deadline?: number,
		prepare?: (checkout: VerifiedCheckout, signal: AbortSignal) => Promise<T | undefined>,
		history?: FirstPromptHistoryOptions,
		report?: (outcome: FirstPromptOutcome) => void,
	): Promise<(FirstPromptDesign & { recall?: T }) | undefined>;
	resolveLocalCheckout(cwd: string): CheckoutEvidence;
	fingerprintLocalSources(
		checkout: VerifiedCheckout,
		reader: string,
		paths: readonly string[],
		deadline: number,
		visit?: (path: string, bytes: Buffer) => void,
	): ReadonlyMap<string, string | null> | undefined;
	listLocalCheckoutPaths(
		checkout: VerifiedCheckout,
		reader: string,
		deadline: number,
	): readonly string[] | undefined;
	isLocalSourcePath(path: string): boolean;
	installedLocalAnalyzer(): { readonly reader: string } | undefined;
	handoffAuthority?: typeof requestHandoffAuthority;
	handoffCount?: typeof requestHandoffCount;
	handoffMirror?: typeof requestHandoffMirror;
	/** Start a process that sends the task list once this hook has answered. */
	sendHandoffList?(root: string, args: string[]): void;
	readHandoffCheckout?: typeof readHandoffCheckout;
	verifyHandoffSourceTree?: typeof verifyHandoffSourceTree;
	captureHandoffEvidence?: typeof captureHandoffEvidence;
	resumeHandoffEvidence?: typeof resumeHandoffEvidence;
	verifiedCodingClients(options: {
		runningLaunch: { command: string; args: string[] };
		rejectProjectOverrides: true;
		scope?: RuntimeScope;
		requireCurrentFeed?: boolean;
	}): ReadonlyArray<"claude-code" | "codex">;
}

/** Derive the opaque, local-only grant generation. */
export function localWorktreeBinding(
	client: string,
	launchEntry: string,
	credentials: { refresh_token: string; sse_url: string } | null | undefined,
	scope?: { kind: "global" } | { kind: "local"; root: string },
): string | undefined;

/** The desktop app's own copy keeps a separate key: the chat's server never takes its records. */
export function appMemoryRuntimeBinding(launchEntry: string): string | undefined;

/** Derive a stable managed launch reference that survives normal sign-in replay. */
export function nativeMemoryRuntimeBinding(
	client: string,
	launchEntry: string,
	scope?: { kind: "global" } | { kind: "local"; root: string },
): string | undefined;

/** Evaluate one native command hook event. */
export function handleLocalWorktreeHook(
	input: unknown,
	options: LocalWorktreeHookOptions,
):
	| {
			hookSpecificOutput: {
				hookEventName: string;
				additionalContext?: string;
				permissionDecision?: "deny";
				permissionDecisionReason?: string;
			};
	  }
	| undefined;

/** The private folder and file of one Claude Code chat's messages, and the latest one. */
export function chatMessages(
	chat: string,
	home?: string,
):
	| {
			directory: string;
			file: string;
			latest: () => { message: string; ended?: boolean } | undefined;
	  }
	| undefined;

/** Observe the exact initialized local connection and its checkout upper bound. */
export function observeRuntimeGeneration(
	client: "claude-code" | "codex",
	binding: string | undefined,
	checkout: VerifiedCheckout,
	options: Pick<LocalWorktreeHookOptions, "resolveCheckout" | "home" | "memoryRuntime">,
): LocalRuntimeGeneration | undefined;

/** Finish the harmless readiness probe using the actual local connection. */
export function verifyRuntimeSession(
	generation: LocalRuntimeGeneration | undefined,
	challenge: unknown,
	options?: { binding?: string; now?: number },
): { checkout: VerifiedCheckout; token: string; memoryBinding: LocalMemoryBinding } | undefined;

/** Check that the observed connection still owns the current native turn. */
export function verifiedSessionRuntime(
	generation: LocalRuntimeGeneration | undefined,
	now?: number,
): boolean;

/** Retain the conversation association for egress protection after binding loss. */
export function runtimeConversationBinding(
	generation: LocalRuntimeGeneration | undefined,
): LocalMemoryBinding | undefined;

declare const memoryCallProof: unique symbol;
export interface NativeMemoryCallProof {
	readonly [memoryCallProof]: true;
}

/** Claim a single exact native memory call for this initialized runtime. */
export function consumeNativeMemoryCall(
	generation: LocalRuntimeGeneration | undefined,
	name: string,
	args: Readonly<Record<string, unknown>>,
	options?: { now?: number },
): NativeMemoryCallProof | undefined;

/** Admit a memory call the desktop app's copy received; run the returned check before every send. */
export function admitAppMemoryCall(
	launchEntry: string,
	name: string,
	args: Readonly<Record<string, unknown>>,
	options?: { home?: string },
): () => boolean;

/** Recheck a native memory proof before first send or retry. */
export function nativeMemoryCallCurrent(
	proof: NativeMemoryCallProof | undefined,
	options?: { now?: number },
): boolean;

/** Revoke an observed connection when its transport disconnects. */
export function releaseRuntimeGeneration(generation: LocalRuntimeGeneration | undefined): void;

/** Consume one marker for an exact managed MCP invocation. */
export function consumeLocalWorktreeContext(
	token: string,
	args: Readonly<Record<string, unknown>>,
	options: LocalWorktreeHookOptions & { generation: LocalRuntimeGeneration | undefined },
): VerifiedCheckout | undefined;

/** One client's active memory runtime against a Pharaoh version's project-memory files. */
export interface MemoryRuntimeState {
	/** Native client family. */
	client: "claude-code" | "codex";
	/** "current" and "absent" allow local context; any other state withholds it from every client. */
	state: "current" | "absent" | "split" | "unbound" | "stale" | "unreadable";
}

/** Each client's memory runtime against `source` (the hook's own project-memory/ by default). */
export function memoryRuntimeStates(
	home?: string,
	scope?: { kind: "global" } | { kind: "local"; root: string },
	source?: URL,
): MemoryRuntimeState[];

/** Check the diagnostic privacy prerequisites without writing a fence. */
export function localWorktreeDiagnosticsReady(
	home?: string,
	scope?: { kind: "global" } | { kind: "local"; root: string },
): boolean;

/** Require proof that automatic memory hooks are inactive before a local shell answer. */
export function localWorktreeShellReady(root: string, home?: string): boolean;

/** Check whether an already consumed native proof remains current. */
export function localWorktreeClaimCurrent(checkout: VerifiedCheckout, now?: number): boolean;

/** Remember bounded fingerprints for an answer delivered through a live native claim. */
export function recordDeliveredLocalWorktreeAnswer(
	checkout: VerifiedCheckout,
	target: string,
	paths: readonly string[],
	sources: ReadonlyMap<string, Uint8Array>,
	capturedAt: number,
	now?: number,
): "recorded" | "skipped" | "unavailable";

/** Only native SessionStart can await discovery repair. Registration checks stay synchronous. */
export type ClaudeSessionRepair = (
	entry: string,
	scope: RuntimeScope,
	runningLaunch: { command: string; args: string[] },
) => Promise<void>;

/** Answer one native hook event: the command's main path, with its I/O injectable for tests. */
export function runHook(
	client: string,
	loadAnalysis: () => Promise<object>,
	io?: {
		repairClaudeDiscovery?: ClaudeSessionRepair;
		/** Reads the native event; stdin by default. */
		readInput?: () => Promise<unknown>;
		/** The hook command's arguments after the script. */
		argv?: string[];
		home?: string;
		env?: NodeJS.ProcessEnv;
		/** When the design read must end, on `performance.now()`'s clock; 2400 in a hook process, 4000 on Windows. */
		designDeadline?: number;
		/** Recheck ownership of the Claude status-line wrapper before quota recovery. */
		quotaCurrent?: (projectRoot?: string) => boolean;
	},
): Promise<
	| {
			systemMessage?: string;
			hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
	  }
	| undefined
>;

/** Run the managed Claude status-line command with its optional private quota observer. */
export function runQuotaCommand(
	incumbent: string,
	argv: string[],
	io?: {
		loadAnalysis?: () => Promise<object>;
		home?: string;
		env?: NodeJS.ProcessEnv;
		input?: NodeJS.ReadableStream;
		output?: NodeJS.WritableStream;
	},
): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
