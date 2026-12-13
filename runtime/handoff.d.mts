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
	options: NativeCheckout & { origin: string },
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

interface NativeTurn extends NativeCheckout {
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
	protect(): boolean;
	eligibleCheckpoint?: boolean;
	eligibleTaskCard?: string | false | null;
	automaticPrompt?: string;
	directPrompt?: boolean;
	automaticEdit?: boolean;
	quota?: boolean;
	editFingerprints?(successful: boolean): Fingerprints;
	pendingFingerprints?(paths: readonly string[]): Fingerprints;
	env?: NodeJS.ProcessEnv;
}

/** The managed hook invokes a deferred resume only after its last synchronous grant check. */
export function runHandoff(
	input: Record<string, unknown> & { hook_event_name: string },
	options: NativeTurn & { deferResume: true },
): Promise<string | undefined | (() => string | undefined)>;
export function runHandoff(
	input: Record<string, unknown> & { hook_event_name: string },
	options: NativeTurn,
): Promise<string | undefined>;
