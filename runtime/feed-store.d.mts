import type { FeedRecapBoundary } from "./feed-recap.mjs";
/** Public native feed contracts; compatibility metadata never grants repository access. */
/** Whether data-only text is safe to retain or render in a feed notice. */
export function safeFeedText(value: unknown): value is string;

export interface FeedOptions {
	/** Scratch or installed home. */
	home?: string;
	/** Credential file defining the installation. */
	credentialsPath?: string;
	/** Clock used by lifecycle tests. */
	now?: () => number;
	/** The caller's deadline: a held lock is retried briefly until it returns true. */
	late?: () => boolean;
}
export interface FeedConnection {
	/** Optional OS process instance owning this locally negotiated connection. */
	hostInstance?: string;
	/** Opaque unique record identity. */
	id: string;
	/** Hash of the exact local installation and checkout scope. */
	cohort: string;
	/** Explicit registered native adapter. */
	client: "codex" | "claude-code";
	/** Committed local sign-in generation UUID. */
	signIn: string;
	/** Canonical worktree directory. */
	checkout: string;
	/** Whether native MCP metadata has arrived. */
	state: "pending" | "initialized";
	/** Client name from MCP initialization. */
	name?: string;
	/** Client version from this connection, never an installed-version guess. */
	clientVersion?: string;
}
export interface FeedAccessProof {
	/** Local access proof schema. */
	version: 1;
	/** Configured server origin that authorized this proof. */
	issuer: string;
	/** Authenticated GitHub person ID. */
	actor: number;
	/** Owning tenant identity. */
	owner: number | string;
	/** Canonical owner/repository slug. */
	repo: string;
	/** Current server repository access epoch. */
	epoch: number | string;
	/** Committed local sign-in generation UUID. */
	signIn: string;
	/** Canonical worktree directory. */
	checkout: string;
	/** Hash of verified physical checkout and repository identity. */
	checkoutIdentity: string;
	/** Local Git branch or detached commit verified when the proof was saved. */
	recapRevision?: string | null;
	/** Generation bound to the saved local proof. */
	scopeRevision?: string;
	/** Local request start in milliseconds. */
	requestedAt: number;
	/** At most sixty seconds after request start. */
	expiresAt: number;
}
export interface FeedScope {
	/** Hash of the exact installation and checkout. */ cohort: string;
	/** Native root tree identity. */ rootId: string;
	/** Actual native child identity. */ agentId: string;
}
export interface FeedFinding extends FeedScope {
	/** Requires explicit preview enrollment at delivery. */
	previewOnly?: true;
	/** Stable hash identifying one producer transition retry. */
	dedupeKey?: string;
	/** Whether this is a worker assertion or a verified structural observation. */
	kind: "reported" | "proposed" | "invalidation" | "fact";
	/** Bounded data-only sentence, without source or credential shapes. */
	summary?: string;
	/** Safe repository-relative paths relevant to the event. */
	references: string[];
	/** Revision labels supporting this event. */
	provenance?: FeedProvenance;
	/** Captured before asynchronous analysis; stale work cannot publish. */
	authorizationIdentity?: string;
}
/** Revision metadata permitted alongside a bounded data event. */
export interface FeedProvenance {
	/** Branch containing the observed change. */
	branch?: string;
	/** Git revision when the observation was prepared. */
	head?: string;
	/** Saved snapshot hash; never source content. */
	fingerprint?: string;
}
export interface FeedEvent extends FeedFinding {
	/** Opaque recipient-specific watched module identity. */
	hosted?: string;
	/** Event UUID used by deduplicated claims. */ id: string;
	/** Monotonic sequence within this cohort. */ sequence: number;
	/** Creation time in milliseconds. */ createdAt: number;
}
export interface FeedObservation extends FeedScope {
	/** Observation UUID for producer acknowledgements. */ id: string;
	/** Structured repository-relative paths, never command text. */ paths: string[];
	/** Read or edit boundary. */ kind: string;
	/** Observation time in milliseconds. */ createdAt: number;
}
/** One exact hosted map stamp and its bounded watched module edge sets. */
export interface HostedFeedPublication {
	commit: string;
	signature: string;
	time: string;
	generation: number;
	modules: Array<{ module: string; edges: [from: string, to: string][] | null }>;
}
interface NativeSaveScope extends FeedScope {
	authorizationIdentity: string;
	revision: string;
}
interface NativeSaveClaim extends NativeSaveScope {
	claimId: string;
}
export interface NativeSaveRun {
	runRef: string;
	captured: number;
	paths: number;
	opportunities: number;
	claimed: number;
	emitted: number;
	coalesced: number;
	expired: number;
	capacityMisses: number;
	deadlineMisses: number;
	noAudience: number;
	followupReads: number;
	followupEdits: number;
}
export interface FeedStore {
	recordFeedConnection(connection: FeedConnection): boolean;
	renewFeedConnection(id: string): boolean;
	removeFeedConnection(id: string): boolean;
	readCohort(cohort: string): unknown;
	registerFeedRoot(input: {
		cohort: string;
		rootId: string;
		checkout: string;
		basis?: string;
		exactVersion?: string;
	}): boolean;
	/** Optional run counts on an admitted non-worker native hook. */
	recordRecapBoundary(input: FeedRecapBoundary & { cohort: string; rootId: string }): boolean;
	registerRecipient(
		input: FeedScope & {
			checkout: string;
			interests?: string[];
			recapBoundary?: FeedRecapBoundary;
			savePilot?: boolean;
			/** True only on a trusted native child start in this scope. */
			saveStart?: boolean;
			/** Fresh process-local token for the first authenticated post-tool boundary. */
			saveAttempt?: string;
		},
	): boolean;
	recipientCapability(input: FeedScope): string | null;
	recordNativeSave(
		input: NativeSaveScope & { paths: string[]; toolUseId: string; saveAttempt: string },
	): boolean;
	recordNativeSaveMiss(
		input: NativeSaveScope & { reason: "deadline"; toolUseId: string; saveAttempt: string },
	): boolean;
	drainNativeSaves(input: NativeSaveScope & { maxBytes: number }): {
		claimId: string;
		paths: string[];
		overflow: number;
	} | null;
	isNativeSaveClaimCurrent(input: NativeSaveClaim): boolean;
	releaseNativeSaveClaim(input: NativeSaveClaim): boolean;
	markNativeSaveEmitted(input: NativeSaveClaim): boolean;
	recordObservation(
		input: FeedScope & {
			paths: string[];
			kind?: string;
			qualified?: boolean;
			savePilot?: boolean;
			toolUseId?: string;
		},
	): boolean;
	/** Register exact module interest following a verified native child result. */
	recordHostedModuleWatch(
		input: FeedScope & { module: string; authorizationIdentity: string },
	): boolean;
	/** Return up to four live module selectors, oldest sampled first. */
	readHostedModuleWatches(input: { cohort: string; authorizationIdentity: string }): string[];
	/** Retire pending notices when current publication evidence becomes unavailable. */
	retireHostedModuleNotices(input: { cohort: string; authorizationIdentity: string }): boolean;
	/** Return the subset of selected IDs still belonging to the current observed map. */
	currentHostedModuleNoticeIds(input: {
		cohort: string;
		authorizationIdentity: string;
		ids: string[];
	}): string[];
	/** Compare and persist one authorized map read and its recipient claims atomically. */
	applyHostedModulePublication(input: {
		cohort: string;
		authorizationIdentity: string;
		publication: HostedFeedPublication;
	}): boolean;
	publishFinding(input: FeedFinding): FeedEvent | null;
	/** Publish one author's verified reference for matching siblings, or identify a terminal or retryable outcome. */
	publishOverlap(
		input: FeedScope & {
			observationId: string;
			path: string;
			provenance: FeedProvenance & { head: string; fingerprint: string };
			authorizationIdentity: string;
		},
	): "published" | "irrelevant" | "retry";
	drainRecipient(
		input: FeedScope & {
			maxChars?: number;
			seedChars?: number;
			gapChars?: number;
			preview?: boolean;
		},
	): {
		events: FeedEvent[];
		gap: boolean;
		hostedGap: boolean;
		seedNeeded: boolean;
		claimId: string | null;
		authorizationIdentity: string;
	} | null;
	markEmitted(
		input: FeedScope & {
			claimId: string;
			authorizationIdentity?: string;
			hostedGap?: boolean;
			hostedNoticeIds?: string[];
			renderedEventIds?: string[];
		},
	): boolean;
	readScopeRevision(input: { cohort: string }): string | null;
	currentAuthorizationIdentity(input: { cohort: string }): string | null;
	putAccessProof(input: {
		cohort: string;
		proof: FeedAccessProof;
		expectedRevision?: string;
	}): boolean;
	readAccessProof(input: { cohort: string }): FeedAccessProof | null;
	readObservations(input: { cohort: string }): FeedObservation[];
	acknowledgeObservations(input: {
		cohort: string;
		ids: string[];
		authorizationIdentity?: string;
	}): boolean;
	readProducerState(input: { cohort: string }): Record<string, unknown> | null;
	/** The current authorization identity and producer state from one proof-checked read. */
	currentScope(input: {
		cohort: string;
	}): { authorizationIdentity: string; producer?: Record<string, unknown> } | null;
	updateProducerState(input: {
		cohort: string;
		state: Record<string, unknown>;
		signIn: string;
		authorizationIdentity?: string;
	}): boolean;
	createShareReceipt(input: {
		cohort: string;
		recipientToken: string;
		finding: ShareFinding;
	}): string | null;
	consumeShareReceipt(input: FeedScope & { receiptId: string }): FeedEvent | null;
	clearFeedScope(input?: {
		cohort?: string;
		signIn?: string;
		expectedRevision?: string;
		authorizationIdentity?: string;
	}): boolean;
	pruneExpired(input?: { limit?: number }): number;
	suppressCohort(input: { cohort: string }): boolean;
}
/** Create bounded private state operations for one credential installation. */
export function createFeedStore(options?: FeedOptions): FeedStore;
/** Canonical stable proof scope shared by inspection and delivery. */
export function feedProofIdentity(proof: FeedAccessProof): string;
export function feedAuthorizationIdentity(proof: FeedAccessProof | null): string | null;
export function formatNativeSave(path: string): string;
export function summarizeNativeSaves(
	state: unknown,
	now: number,
	liveRevision: string | null,
): {
	coverage: "partial";
	runs: NativeSaveRun[];
} | null;
/** Render only useful event data using the same representation as byte admission. */
export function formatFeedEvent(event: FeedEvent): string;
/** Whether a bounded exact module selector is eligible for a published watch. */
export function isHostedFeedModule(value: unknown): value is string;
export const HOSTED_MODULE_WATCH_KEY: string;
export const HOSTED_MODULE_WATCH_PREFIX: string;
/** Validate a hosted module receipt against the original arguments. */
export function boundHostedModuleWatch(
	marker: unknown,
	input: Record<string, unknown>,
): { repo: string; module: string } | null;
/** Render the exact dedicated text block for a verified watch. */
export function hostedModuleWatchText(repo: string, module: string): string;
/** Maximum encoded native packet size. */
export const FEED_PACKET_BYTES: number;
/** Maximum encoded normal event size. */
export const FEED_EVENT_BYTES: number;
/** Longest summary, or single reference, any native report can carry beside a minimal other. */
export const SHARE_TEXT_MAX: number;
/** A native agent's report, as pharaoh_share passes it to the store. */
export interface ShareFinding {
	/** A worker assertion or a proposal. */
	kind: "reported" | "proposed";
	/** Trimmed, data-only summary. */
	summary: string;
	/** Repository-relative paths the report concerns. */
	references: string[];
}
/** Why a native report cannot become a feed event; null when the store would accept it. */
export type ShareFindingRefusal =
	| { reason: "invalid" | "unsafe_text" }
	| {
			reason: "too_long";
			/** The report's formatted UTF-8 size. */
			bytes: number;
			/** FEED_EVENT_BYTES. */
			limit: number;
	  };
/** The one admission check for native reports, shared by the share tool and the receipt. */
export function shareFindingRefusal(finding: ShareFinding): ShareFindingRefusal | null;
/** UTF-8 byte size for actual output admission. */
export function feedPayloadBytes(value: string): number;
