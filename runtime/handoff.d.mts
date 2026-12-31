import type { HandoffScope } from "../project-memory/handoff-store.mjs";
import type { HandoffAuthority, requestHandoffAuthority } from "../project-memory/memory-api.mjs";
import type { VerifiedCheckout } from "../src/local/dispatch.js";
import type { LocalAnalyzer } from "../src/local/worker-host.js";
import type { LocalMemoryBinding, LocalWorktreeAnalysis } from "./local-worktree-hook.mjs";
import type { RuntimeScope } from "./runtime-scope.mjs";

interface NativeCheckout {
	client: LocalMemoryBinding["client"];
	home: string;
	entry: string;
	scope: RuntimeScope;
	checkout: VerifiedCheckout;
}

export function handoffSessionNotice(
	options: NativeCheckout & {
		origin: string;
		credentials: object;
		newChat: boolean;
		readCheckout(): { branch: string | null; rebasing?: true } | undefined;
	},
): string | undefined;

export function handoffMoveConsent(
	options: NativeCheckout & {
		origin: string;
		authority: HandoffAuthority;
		branch: string;
		current(): boolean;
	},
): Promise<
	| {
			taskScope: HandoffScope;
			generation: string;
			current(): boolean;
			/** Run a synchronous action while the consent generation is locked. */
			withConsent<T>(action: () => T): T | undefined;
	  }
	| undefined
>;

export const handoffCatalogConsent: typeof handoffMoveConsent;
export function handoffListTarget(taskScope: HandoffScope, generation: string): string;
export function handoffListDigest(taskScope: HandoffScope, home: string): string | undefined;
export function handoffListPass(options: {
	home: string;
	localInstallation: string;
	server?: string;
	checkout: { repoSlug: string; worktreeId: string };
	client: string;
	owner: string;
	generation: string;
	credentials: { access_token: string };
}): ReturnType<typeof handoffPass>;
export function reconcileHandoff(
	taskScope: HandoffScope,
	home: string,
	publish: (
		manifest: import("../project-memory/handoff-store.mjs").HandoffManifest,
		getManifest: typeof import("../project-memory/handoff-store.mjs").handoffManifest,
		afterConfirmedWrite: boolean,
	) => Promise<boolean>,
	afterConfirmedWrite?: boolean,
): Promise<boolean>;

type HandoffAnalysisPort = Pick<
	LocalWorktreeAnalysis,
	| "handoffAuthority"
	| "handoffMirror"
	| "handoffCount"
	| "captureHandoffEvidence"
	| "resumeHandoffEvidence"
	| "readHandoffCheckout"
	| "verifyHandoffSourceTree"
>;

type Fingerprints = ReadonlyArray<readonly [path: string, digest: string | null]> | undefined;

interface ResumeGrantOrigin {
	worktreeId: string;
	root: string;
	head: string;
	branch: string | null;
	owner: string;
	generation: string;
}

export function retryResumeGrant(
	input: Record<string, unknown>,
	options: NativeCheckout &
		Pick<NativeTurn, "analysis" | "analyzer" | "credentials" | "deadline"> & {
			server?: string;
			first: NonNullable<ReturnType<NonNullable<LocalWorktreeAnalysis["readHandoffCheckout"]>>>;
		},
	issue: () => boolean | null | undefined,
): Promise<ResumeGrantOrigin | undefined>;

interface NativeTurn extends NativeCheckout {
	grantOrigin?: ResumeGrantOrigin;
	configuredServer?: string;
	credentials: Parameters<typeof requestHandoffAuthority>[1];
	analyzer?: LocalAnalyzer;
	analysis: HandoffAnalysisPort;
	binding: LocalMemoryBinding;
	nativeTurn: string | null;
	turnRef: string;
	epoch: string;
	expiresAt: number;
	deadline: number;
	current(): boolean;
	resumeCurrent?(): boolean;
	protect(): boolean;
	eligibleCheckpoint?: boolean;
	eligibleTaskCard?: string | false | null;
	automaticPrompt?: string;
	directPrompt?: boolean;
	automaticEdit?: boolean;
	globalGrant?(): string | undefined;
	rawGlobal?(): boolean;
	completeEdit?(): string | undefined;
	validEditResponse?(): boolean;
	managedEdit?(admitted: boolean): void;
	quota?: boolean;
	editFingerprints?(successful: boolean): Fingerprints;
	pendingFingerprints?(paths: readonly string[]): Fingerprints;
	env?: NodeJS.ProcessEnv;
}

/** The managed hook invokes a deferred resume only after its last synchronous grant check. */
export function runHandoff(
	input: Record<string, unknown> & { hook_event_name: string },
	options: NativeTurn & { deferResume: true },
): Promise<string | undefined | (() => string | undefined | Promise<string | undefined>)>;
export function runHandoff(
	input: Record<string, unknown> & { hook_event_name: string },
	options: NativeTurn,
): Promise<string | undefined>;

export function handoffPromptIntent(
	input: Record<string, unknown>,
):
	| { kind: "discover"; sourceClient?: "claude-code" | "codex" }
	| { kind: "manage"; count: number }
	| undefined;
export interface HandoffBatchRequest {
	action: "batch";
	grant: string;
	op: "start" | "wait" | "review" | "finish" | "continue";
	pin?: string;
	snapshot?: string;
	verdict?: "pass" | "retry";
	check?: string;
}
export interface HandoffBatchResult {
	status: HandoffManagerResult["status"] | "waiting";
	retryAfterMs?: number;
	grant?: string;
	count?: number;
	message?: string;
	runId?: string;
	paused?: boolean;
	complete?: boolean;
	syncPending?: boolean;
	tasks?: Array<{
		title: string;
		taskId: string;
		pin: string;
		destination?: string;
		objective?: string;
		phase: string;
		opened: boolean;
		exited?: boolean;
		progressAt?: number;
		failure?: string;
		failedPrerequisite?: string;
		unresolvedOperations?: number;
		reviewableEdit?: boolean;
		writerReleased: boolean;
		terminal: boolean;
		snapshot?: string;
		verdict?: "pass" | "retry";
		check?: string;
	}>;
}

export type HandoffManagerRequest =
	| {
			action: "prepare";
			provider: "codex" | "claude-code";
			version: string;
			pins: string[];
			parents?: Array<{ child: number; parent: number }>;
			afterCommit?: Array<{ child: number; prerequisite: number }>;
	  }
	| { action: "start"; runId: string }
	| { action: "review" | "handback" | "finish"; runId: string; pin: string }
	| { action: "status"; runId?: string }
	| { action: "status"; runId: string; selectionMode: "all" }
	| { action: "status"; runId: string; selectionMode: "selected"; pins: string[] }
	| { action: "pause" | "recover" | "retry"; runId: string }
	| {
			action: "dispatch";
			runId: string;
			provider: "codex" | "claude-code";
			version: string;
			selection: { pin: string; destination: string }[];
			parents?: Array<{ child: number; parent: number }>;
			afterCommit?: Array<{ child: number; prerequisite: number }>;
	  };
export interface HandoffManagerResult {
	status:
		| "ok"
		| "terminal_required"
		| "invalid"
		| "blocked"
		| "unavailable"
		| "denied"
		| "stale"
		| "limit";
	message?: string;
	runId?: string;
	runs?: string[];
	planned?: Array<{
		title: string;
		role: string;
		destination?: string;
		state?: "finished";
		verification?: "Verified live" | "Awaiting verification";
		blockedBy: string[];
	}>;
	paused?: boolean;
	tasks?: Array<{
		taskId: string;
		pin: string;
		phase: string;
		terminal: boolean;
		writerReleased: boolean;
		title?: string;
		role?: string;
		failure?: string;
		exited?: boolean;
		unresolvedOperations?: number;
		provider: "codex" | "claude";
		coverage?: "partial";
		parentId?: string;
		logicalId?: string;
		groupId?: string;
		interruptionId?: string;
		blockedBy: string[];
		afterCommit?: string;
		unresolvedDependencies?: string[];
		opened: boolean;
		progressAt?: number;
		proof?: { stage: "live_verified"; summary: string; reference: string };
		external?: {
			stage: "finished" | "local_commit" | "merged" | "published";
			summary?: string;
			reference?: string;
		};
	}>;
}
export type HandoffManagerSession = import("./handoff-tasks.mjs").HandoffCatalogSession & {
	root: string;
	client: "codex" | "claude-code";
	server?: string;
	mirrorFailure?(): string | undefined;
	projectLocal?: boolean;
	nativeReady?: boolean;
	pendingSignIn?(): string | undefined;
	tryWithConsent?<T>(action: () => T): T | false | undefined | null;
};
export interface HandoffManagerServices {
	access: () => Promise<HandoffManagerSession>;
	/** Independently verified root-user action. Never derive this from model-generated tool arguments. */
	rootIntent: () => HandoffManagerRequest | undefined | Promise<HandoffManagerRequest | undefined>;
}
export function runAuthorizedHandoffManager(
	request: HandoffBatchRequest,
	services: Pick<HandoffManagerServices, "access"> & {
		nativeSessionRef: string;
		current?(): boolean;
		home?: string;
	},
): Promise<HandoffBatchResult>;
export function runAuthorizedHandoffManager(
	request: HandoffManagerRequest,
	services: HandoffManagerServices,
): Promise<HandoffManagerResult>;
export function runHandoffSupervisor(
	launchId: string,
	client: string,
	server?: string,
): Promise<void>;
