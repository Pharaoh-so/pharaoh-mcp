import type { HandoffEvidence } from "../src/local/handoff-evidence.js";
import type {
	PortableBrief,
	ProjectChallenge,
	ProjectCapsule,
	ProjectEditProof,
} from "./handoff-portable.mjs";

/** The scope's branch for ordinary work saved in a checkout that has none. */
export const DETACHED_SCOPE: string;

/** Stable locally verified installation and current server-authorized repository identity. */
export interface HandoffScope {
	localInstallation: string;
	tenantId: string | number;
	installationId: number | string;
	githubRepoId: number | string;
	repoAccessEpoch: number;
	actorId: number | string;
	repo: string;
	branch: string;
	checkout: string;
}

/** Trusted native submission metadata. Never parsed from task arguments. */
export interface NativeHandoffPrompt {
	client: "codex" | "claude-code";
	sessionRef: string;
	turnRef?: string;
	generation: string;
	head: string;
	canOpen: boolean;
}

interface StoreOptions {
	home?: string;
}

interface SelectionOptions extends StoreOptions {
	pin?: string;
}

interface DraftHeader {
	binding: string;
	group: string;
	ref: string;
	expiresAt: number;
}

export function handoffDraftLocator(
	installation: string,
	envelope: DraftHeader & { scope: string; sealed: string },
	home: string,
):
	| (Pick<HandoffScope, "tenantId" | "installationId" | "githubRepoId" | "repoAccessEpoch"> & {
			actor: string | number;
	  })
	| undefined;

/** Returns null for a busy store lock and undefined for an unavailable cipher. */
export function handoffDraftCipher(
	scope: HandoffScope,
	options?: StoreOptions & { create?: boolean },
):
	| {
			readonly scopeDigest: string;
			seal(header: DraftHeader, draft: object): string;
			open<T>(header: DraftHeader, sealed: string): T | undefined;
	  }
	| null
	| undefined;

type HandoffAccess = Pick<
	HandoffScope,
	"tenantId" | "installationId" | "githubRepoId" | "repoAccessEpoch"
> & { actor: number };
export interface HandoffPass {
	readonly id: string;
	readonly scope: HandoffAccess;
	readonly checkedAt: number;
	readonly mirrored?: string;
}

export function handoffPass(
	installation: string,
	binding: readonly unknown[],
	options?: StoreOptions,
): {
	read(): HandoffPass | undefined;
	save(authority: HandoffAccess, checkedAt: number): HandoffPass | undefined;
	mark(id: string, mirrored?: string): boolean;
};

type Absent = "missing" | "retired" | "invalidated";
type WriteFailure = "busy" | "limit";
type SavedHandoff = { status: "saved" | "unchanged"; taskId: string; pin: string };
type OpenedHandoff<Checkpoint> = {
	status: "available";
	taskId: string;
	pin: string;
	cursor: number;
	currentPin: string;
	writerRef?: string;
	writerSession: string;
	legacyWriter?: boolean;
	recovered?: boolean;
	sessionRef: string;
	checkpoint: Checkpoint & { imported?: Omit<PortableBrief, "salt"> };
};

export interface HandoffManifest {
	readonly installationRef: string;
	readonly sequence: number;
	readonly taskIds: string[];
}

export function importHandoff(
	scope: HandoffScope,
	input: {
		brief: PortableBrief;
		baseline: HandoffEvidence;
		/** SHA-256 of the canonical portable brief, including its salt. */
		digest: string;
		/** Server-authorized expiry in Unix milliseconds. */
		expiresAt: number;
	},
	options?: StoreOptions,
): SavedHandoff | { status: "expired" | "retired" | "invalidated" | WriteFailure };

export function saveHandoff<Checkpoint extends object>(
	scope: HandoffScope,
	input: {
		sourceClient?: "codex" | "claude-code";
		progress?: boolean;
		parentTaskId?: string;
		links?: {
			logicalId?: string;
			parentId?: string;
			blockedBy?: string[];
			groupId?: string;
			interruptionId?: string;
		};
		sessionRef: string;
		cursor: number;
		eventId?: string;
		turnRef?: string;
		receiptId?: string;
		grantRef?: string;
		checkpoint: Checkpoint;
	} & (
		| { taskId: string; expectedPin: string; writerRef?: string }
		| { taskId?: never; expectedPin?: never; writerRef?: never }
	),
	options?: StoreOptions,
): SavedHandoff | { status: Absent | WriteFailure | "stale" };

export function describeHandoff(
	scope: HandoffScope,
	options?: SelectionOptions,
): { status: "available"; count: number; pin: string } | { status: Absent; count: number };

export function closeHandoffTask(
	scope: HandoffScope,
	expected: { taskId: string; pin: string; writerRef: string },
	options?: StoreOptions,
): { status: "finished"; closureId: string } | { status: "stale" | "invalidated" | WriteFailure };
export function recordHandoffResultReceipt(
	scope: HandoffScope,
	proof: {
		taskId: string;
		closureId: string;
		result: {
			summary: string;
			reference?: string;
			stage?: "local_commit" | "merged" | "published" | "live_verified";
			operationId?: string;
		};
	},
	options?: StoreOptions,
): { status: "recorded" | "stale" | "invalidated" | WriteFailure };
export function catalogHandoff(
	scope: HandoffScope,
	request: import("../runtime/handoff-tasks.mjs").HandoffTaskRequest,
	options: {
		home: string;
		generation: string;
		head: string;
		canOpen: boolean;
		current(): boolean;
		managerSelection?: boolean;
		expectLegacy?: boolean;
		native?: NativeHandoffPrompt;
	},
): import("../runtime/handoff-tasks.mjs").HandoffTaskResult;

export function localHandoffTaskIds(scope: HandoffScope, options?: StoreOptions): string[];

export function handoffManifest(
	scope: HandoffScope,
	options?: StoreOptions,
): HandoffManifest | undefined;

export function handoffRetirementPending(scope: HandoffScope, options?: StoreOptions): boolean;

export function advanceConflictingHandoffManifest(
	scope: HandoffScope,
	manifest: HandoffManifest,
	options?: StoreOptions,
): boolean;

export function openHandoff<Checkpoint = Record<string, unknown>>(
	scope: HandoffScope,
	options?: SelectionOptions,
): OpenedHandoff<Checkpoint> | { status: Absent };

export function activeHandoffTask<Checkpoint = Record<string, unknown>>(
	scope: HandoffScope,
	sessionRef: string,
	options?: StoreOptions & { taskId?: string; turnRef?: string; goalRef?: string },
): (OpenedHandoff<Checkpoint> & { writerRef?: string }) | undefined;

export function admitHandoff(
	scope: HandoffScope,
	selection: {
		taskId: string;
		pin: string;
		sessionRef: string;
		turnRef: string;
		writerRef?: string;
		cardCursor?: { fileRef: string; digest: string; end: number };
	},
	options?: StoreOptions,
): { status: "admitted" | Absent | WriteFailure | "stale" };

export interface HandoffWriterReview {
	readonly version: string;
	close(): void;
}
export function recoverHandoffWriter(
	scope: HandoffScope,
	input: { pin: string; review?: HandoffWriterReview },
	options: {
		home: string;
		head: string;
		generation: string;
		current(): boolean;
		editProof(): ProjectEditProof | false | undefined;
	},
):
	| { status: "review"; review: HandoffWriterReview }
	| { status: "recovered"; pin: string }
	| {
			status:
				| "blocked"
				| "invalidated"
				| "edits-mismatch"
				| "proof-unavailable"
				| "stale"
				| WriteFailure;
	  };

export function continueHandoff(
	scope: HandoffScope,
	selection: {
		explicit?: boolean;
		head?: string;
		legacyEnvelope?: LegacyEnvelope;
		installDraft?: (expected: { taskId: string; pin: string; writerRef: string }) => boolean;
		observed?: { taskId: string; writerRef?: string; writerSession?: string };
		handbackRef?: string;
		pin: string;
		sessionRef: string;
		cardCursor?: { fileRef: string; digest: string; end: number };
	} & (
		| { turnRef?: string; claimImport?: never }
		| {
				turnRef: string;
				/** Verify the native privacy fence and checkout synchronously under the catalog lock. */
				claimImport: (previouslyClaimed: boolean) => boolean;
		  }
	),
	options?: StoreOptions,
):
	| {
			status: "continued";
			taskId: string;
			pin: string;
			writerRef: string;
			handbackRef?: string;
			legacySettled?: boolean;
	  }
	| { status: Absent | WriteFailure | "stale" }
	| { status: "assigned"; recoverable?: true; writerChanged?: true }
	| { status: "unresolved"; receipt?: string; client?: "codex" | "claude-code" };

interface NativeClosure {
	native?: NativeHandoffPrompt;
	upgrade?: string;
}

type UpgradePreview = { status: "confirm"; continuation: string };

export function retireHandoff(
	scope: HandoffScope,
	taskId: string,
	options?: StoreOptions &
		NativeClosure & { sessionRef?: string; observed?: { pin: string; writerRef?: string } },
): { status: Absent | WriteFailure | "stale" } | UpgradePreview;
export function finishHandoff(
	scope: HandoffScope,
	taskId: string,
	options: StoreOptions &
		NativeClosure & {
			sessionRef: string;
			observed: { pin: string; writerRef?: string };
		},
): { status: Absent | WriteFailure | "stale" | "finished" } | UpgradePreview;

interface DraftAuthority {
	parentPin?: string;
	goalRef?: string;
	origin: string;
	sessionRef: string;
	turnRef: string;
	grantRef?: string;
	expected?: { taskId: string; pin: string; writerRef?: string };
}

type LegacyEnvelope = DraftHeader & { sealed: string };

export function initializeHandoffDraft(
	scope: HandoffScope,
	authority: DraftAuthority,
	install: (parentTaskId?: string) => boolean,
	options?: StoreOptions,
): boolean | { status: "invalidated" | "busy" | "assigned" };

export function reconcileLegacyHandoff(
	scope: HandoffScope,
	sessionRef: string,
	envelope: LegacyEnvelope,
	options?: StoreOptions,
):
	| { status: "unresolved" | "settled" | "invalidated" | WriteFailure; legacySettled?: boolean }
	| undefined;

export function handoffRetirementTarget(
	scope: HandoffScope,
	reference: string,
	options?: StoreOptions,
): { pin: string; writerRef?: string } | undefined;

interface EditOptions extends StoreOptions {
	guard?: {
		destination: string;
		sessionRef: string;
		origin: string;
		client: "codex" | "claude-code";
		current(): boolean;
		unrouted(): boolean;
		install?(): boolean;
	};
}

export function reserveHandoffEdit(
	scope: HandoffScope,
	admission: DraftAuthority & {
		id: string;
		patchDigest?: string;
		client?: "codex" | "claude-code";
		expiresAt?: number;
	},
	options?: EditOptions,
): { status: "admitted" | "managed" | "completed" | "invalidated" | "stale" | WriteFailure };

export function settleHandoffEdit(
	scope: HandoffScope,
	receipt: {
		id: string;
		sessionRef: string;
		turnRef: string;
		grantRef?: string;
		writerRef?: string;
		patchDigest?: string;
	},
	options?: EditOptions,
): { status: "settled" | "managed" | "stale" | "invalidated" | WriteFailure };

export function committedHandoffEdit(
	scope: HandoffScope,
	id: string,
	sessionRef: string,
	turnRef: string,
	options: StoreOptions & {
		grantRef: string;
		outstanding: { writerRef?: string; patchDigest?: string; reverted(): boolean };
	},
):
	| { status: "unchanged"; pin: string; taskId: string; committedPin: string }
	| { status: "busy" | "invalidated" | "outstanding" | "reverted" }
	| undefined;

export function committedHandoffEdit(
	scope: HandoffScope,
	id: string,
	sessionRef: string,
	turnRef: string,
	options?: StoreOptions & { grantRef?: string },
): { status: "unchanged"; pin: string; taskId: string; committedPin: string } | undefined;

export function discardHandoffReservations(
	installation: string,
	checkout: string,
	home: string,
): boolean | undefined;

export function withHandoffMoveOwnership<T>(
	scope: HandoffScope,
	pin: string,
	operation: () => T,
	options?: StoreOptions & {
		observed?: { taskId: string; currentPin: string; writerRef?: string };
	},
): { value: T } | undefined;

export function unmanagedHandoffReader(
	installation: string,
	options: { home: string; destination: string; sessionRef: string },
): boolean;

export function nativeManagerRoute(
	scope: HandoffScope,
	options: {
		home: string;
		destination: string;
		client: "codex" | "claude-code";
		sessionRef: string;
	},
):
	| undefined
	| { status: "denied" | "starting" }
	| {
			status: "bound";
			origin: string;
			originScope: HandoffScope;
			originBaseline: string;
			baseline: string;
			destinationBranch: string;
			launchId: string;
			generation: number;
			consentGeneration: string;
			head: string;
			destinationIdentity: string;
	  };
export interface HandoffManagerAssignment {
	id: string;
	pin: string;
	launchId: string;
	generation: string | number;
	writer?: string;
}
export interface HandoffManagerRun {
	id: string;
	authority: string;
	memberCount?: number;
	batch?: string;
	assignments: HandoffManagerAssignment[];
}
export interface HandoffManagerStore {
	authority: string;
	unfinishedPin(pin: string): boolean;
	task(id: string): { id: string } | undefined;
	objective(task: { id: string } | undefined): { task?: string; nextAction?: string } | undefined;
	verifiedResult(task: { id: string } | undefined): unknown;
	dependencyResult(id: string): boolean;
	pendingExternal(task: { id: string } | undefined): { stage: string; operationId: string } | null;
	reserveWriter(
		run: Pick<HandoffManagerRun, "authority">,
		assignment: HandoffManagerAssignment,
	): boolean;
	expectSession(
		run: HandoffManagerRun,
		assignment: HandoffManagerAssignment,
		sessionRef: string,
	): boolean;
	openOrigin(
		run: HandoffManagerRun,
		assignment: HandoffManagerAssignment,
		event: {
			session: string;
			pin: string;
			destination: string;
			generation: string | number;
			taskId: string;
		},
	): { pin: string; taskId: string; checkpoint: unknown };
}
export type HandoffManagerTransaction<T> = (
	ledger: {
		runs: HandoffManagerRun[];
		batches?: { runId: string; pins: string[]; taskIds?: string[] }[];
		prepared?: { runId: string; taskIds?: string[]; dispatch: { selection: { pin: string }[] } }[];
	},
	store: HandoffManagerStore,
) => T;
export function withHandoffManagerState<T>(
	scope: HandoffScope,
	options: {
		home: string;
		generation: string;
		head?: string;
		current(): boolean;
		canOpen: boolean;
		supervisorAuthorized?(launchId: string): boolean;
		verifyEvent?(assignment: HandoffManagerAssignment, event: unknown): boolean;
		reviewedSettlement?(assignment: HandoffManagerAssignment, event: unknown): boolean;
	},
	write: boolean,
	operation: HandoffManagerTransaction<T>,
): T;

export type ProjectAction =
	| { action: "challenge"; pin?: string; from?: string }
	| { action: "pending"; message: ProjectChallenge; seal?: string }
	| {
			action: "prepare";
			pin: string;
			challenge: ProjectChallenge;
			head: string;
			edits: ProjectEditProof;
	  }
	| {
			action: "park";
			pin: string;
			challenge: ProjectChallenge;
			message: ProjectCapsule;
			seal: string;
			expiresAt: number;
	  }
	| { action: "retry"; pin: string }
	| { action: "lookup"; message: ProjectCapsule }
	| { action: "accept"; message: ProjectCapsule; baseline: HandoffEvidence; expiresAt: number };

export interface ProjectResult {
	status: string;
	message?: ProjectChallenge | ProjectCapsule;
	seal?: string;
	pin?: string;
	ref?: string;
	state?: string;
}
export function projectHandoff(
	scope: HandoffScope,
	input: ProjectAction,
	options: StoreOptions & { current: () => boolean },
): ProjectResult;
