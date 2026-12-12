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
		sessionRef: string;
		cursor: number;
		eventId?: string;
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
	options?: StoreOptions,
): (OpenedHandoff<Checkpoint> & { writerRef?: string }) | undefined;

export function continueHandoff(
	scope: HandoffScope,
	selection: {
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
	| { status: "continued"; taskId: string; pin: string; writerRef: string }
	| { status: Absent | WriteFailure | "stale" };

export function retireHandoff(
	scope: HandoffScope,
	taskId: string,
	options?: StoreOptions,
): { status: Absent | WriteFailure };
