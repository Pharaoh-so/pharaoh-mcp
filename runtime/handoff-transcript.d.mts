import type { ConversationMemoryBinding } from "../project-memory/local.mjs";

export interface HandoffTranscriptCursor {
	readonly fileRef: string;
	readonly end: number;
	readonly digest: string;
}

export type HandoffTranscriptGap =
	| "card-evidence-unavailable"
	| "card-evidence-pair-unavailable"
	| "compaction-summary-rejected"
	| "compaction-summary-unmatched"
	| "compaction-summary-unavailable"
	| "tool-event-unavailable"
	| "transcript-binding-mismatch"
	| "transcript-changed"
	| "transcript-records-omitted"
	| "transcript-stale"
	| "transcript-unavailable";

interface HandoffNativeTaskObservation {
	readonly tool: "TaskCreate" | "TaskUpdate";
	readonly taskId: string;
	readonly subject?: string;
	readonly status?: "pending" | "in_progress" | "completed" | "deleted";
	readonly blockedBy?: readonly string[];
	readonly blocks?: readonly string[];
	readonly toolPosition: number;
	readonly resultPosition: number;
}

interface HandoffNativeCard {
	readonly id: string;
	readonly label: string;
	readonly status: NonNullable<HandoffNativeTaskObservation["status"]>;
	readonly blockedBy: readonly string[];
	readonly evidence: {
		readonly source: "claude-task";
		readonly toolPosition: number;
		readonly resultPosition: number;
	};
}

interface HandoffCard {
	readonly id: string;
	readonly label: string;
	readonly state: "suggested" | "started" | "blocked" | "completed" | "withdrawn";
	readonly evidence?: HandoffNativeCard["evidence"];
}

export interface HandoffTranscriptEvidence {
	readonly sessionRef?: string;
	readonly cursor?: HandoffTranscriptCursor;
	readonly toolPosition?: number;
	readonly card?: HandoffNativeTaskObservation;
	readonly compaction?: {
		readonly trigger: "auto" | "manual";
		readonly position: number;
		readonly summary: string;
	};
	readonly gaps: readonly HandoffTranscriptGap[];
}

/** Requires the current native grant's binding and the verified checkout root. */
export function captureHandoffTranscript(
	input: Record<string, unknown>,
	options: {
		binding: ConversationMemoryBinding | undefined;
		checkoutRoot: string;
		home?: string;
		env?: NodeJS.ProcessEnv;
		cursor?: HandoffTranscriptCursor;
		previous?: HandoffTranscriptEvidence;
		cardCursor?: HandoffTranscriptCursor;
		signal?: AbortSignal;
	},
): HandoffTranscriptEvidence;

/** Reports whether the new compaction observation warrants a revision on unchanged Git. */
export function mergeHandoffTranscript(
	previous: HandoffTranscriptEvidence | undefined,
	captured: HandoffTranscriptEvidence,
	event: string,
): { evidence: HandoffTranscriptEvidence; changed: boolean };

export function projectHandoffCards(
	cards: readonly HandoffNativeCard[] | undefined,
	observation: HandoffNativeTaskObservation,
	sessionRef: string,
): readonly HandoffNativeCard[] | undefined;

export function displayHandoffCards(
	authored?: readonly HandoffCard[],
	native?: readonly HandoffNativeCard[],
): readonly HandoffCard[];
