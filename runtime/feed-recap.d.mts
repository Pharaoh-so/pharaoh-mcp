import type { FeedAccessProof } from "./feed-store.mjs";
/** The supported profile's attribution for one observed native hook. */
export type FeedRecapActor = "parent" | "worker" | "unknown";
/** Only hook-owned fields. Neither arguments nor command output are accepted. */
export interface FeedRecapBoundary {
	actor: FeedRecapActor;
	event: string;
	tool?: string;
	toolUseId?: string;
}
/** A hard-bounded summary of one supported native root. Counts never assert comprehension. */
export interface FeedRunRecap {
	runRef: string;
	firstSeen: number;
	lastSeen: number;
	workers: number;
	partial: boolean;
	toolCalls: Record<FeedRecapActor, Record<string, number>>;
	/** Observed boundaries without a retained invocation ID, including repeats when keys are exhausted. */
	unkeyedToolBoundaries: Record<FeedRecapActor, Record<string, number>>;
	acceptedShares: number;
	publishedShares: number;
	published: Record<string, number>;
	claimed: Record<string, number>;
	handedOff: Record<string, number>;
	distinctFiles: number;
	followups: { read: number; edit: number };
	gaps: number;
}
/** Aggregate coverage under the exact proof, sign-in, and checkout admitted by the caller. */
export interface FeedRunRecaps {
	coverage: "partial" | "unknown";
	runs: FeedRunRecap[];
}
export function canonicalRecapTool(rawName: unknown): string | undefined;
export function liveRecapRevision(proof: FeedAccessProof | null): string | null;
export function summarizeFeedRuns(
	state: unknown,
	now: number,
	liveRevision: string | null,
): FeedRunRecaps;
