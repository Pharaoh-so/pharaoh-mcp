import type { HandoffEvidence } from "../src/local/handoff-evidence.js";
import type { PortableBrief } from "./handoff-portable.mjs";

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

/** Returns null for a busy store lock and undefined for an unavailable cipher. */
export function handoffDraftCipher(
	scope: HandoffScope,
	options?: StoreOptions & { create?: boolean },
):
	| {
			seal(header: DraftHeader, draft: object): string;
			open<T>(header: DraftHeader, sealed: string): T | undefined;
	  }
	| null
	| undefined;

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
	proof: { taskId: string; closureId: string; result: { summary: string; reference?: string } },
	options?: StoreOptions,
): { status: "recorded" | "stale" | "invalidated" | WriteFailure };
export function catalogHandoff(
	scope: HandoffScope,
	request: import("../runtime/handoff-tasks.mjs").HandoffTaskRequest,
	options: { home: string; generation: string; head: string; canOpen: boolean; current(): boolean },
): import("../runtime/handoff-tasks.mjs").HandoffTaskResult;

export function localHandoffTaskIds(scope: HandoffScope, options?: StoreOptions): string[];

export function handoffManifest(
	scope: HandoffScope,
	options?: StoreOptions,
): HandoffManifest | undefined;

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

export function continueHandoff(
	scope: HandoffScope,
	selection: {
		explicit?: boolean;
		legacyEnvelope?: LegacyEnvelope;
		installDraft?: (expected: { taskId: string; pin: string; writerRef: string }) => boolean;
		observed?: { taskId: string; writerRef?: string };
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
	| { status: Absent | WriteFailure | "stale" | "assigned" }
	| { status: "unresolved"; receipt?: string; client?: "codex" | "claude-code" };

export function retireHandoff(
	scope: HandoffScope,
	taskId: string,
	options?: StoreOptions & { sessionRef?: string; observed?: { pin: string; writerRef?: string } },
): { status: Absent | WriteFailure | "stale" };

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

export function reserveHandoffEdit(
	scope: HandoffScope,
	admission: DraftAuthority & { id: string; client?: "codex" | "claude-code"; expiresAt?: number },
	options?: StoreOptions,
): { status: "admitted" | "completed" | "invalidated" | "stale" | WriteFailure };

export function settleHandoffEdit(
	scope: HandoffScope,
	receipt: {
		id: string;
		sessionRef: string;
		turnRef: string;
		grantRef?: string;
		writerRef?: string;
	},
	options?: StoreOptions,
): { status: "settled" | "stale" | "invalidated" | WriteFailure };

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
