/** Canonical native wire types; validation is implemented once in runtime-contract.mjs. */
export const RUNTIME_POLICY_VERSION: "runtime-v1";
export const FEED_COUNT_FIELDS: readonly FeedCountField[];
export const FEED_COUNT_MAX: 10000;
export const FEED_WORKERS_MAX: 64;
/** Pharaoh's question tools, the only names a tool call or search follow-up may carry. */
export const RUNTIME_TOOL_NAMES: readonly RuntimeToolName[];
export type RuntimeToolName =
	| "get_codebase_map"
	| "get_module_context"
	| "search_functions"
	| "pharaoh_recon"
	| "get_blast_radius"
	| "get_unused_code";
export const SEARCH_FOLLOWUP_FIELDS: readonly SearchFollowupField[];
/** A search_followups integer: answers, then the searches and reads that followed them. */
export type SearchFollowupField =
	| "answers"
	| "testSearch"
	| "callerSearch"
	| "literalSearch"
	| "bodyRead"
	| "notSearch"
	| "fileReads"
	| "firstWithin60s";
/** A feed_counts integer: agents, qualified reads, changes, suppressions, notices, follow-ups. */
export type FeedCountField =
	| "workers"
	| "reads"
	| "deltas"
	| "blocked"
	| "budgetMissed"
	| "noSibling"
	| "notices"
	| "followupReads"
	| "followupEdits";
export const RUNTIME_MODELS: readonly string[];
export const RUNTIME_PROFILES: readonly string[];
export const EXPLORATION_MODELS: readonly string[];
/** Finite v2 provenance, separately negotiated from the unchanged v1 policy. */
export interface RuntimeExplorationMetadata {
	/** Metadata wire version. */
	version: 2;
	/** Registered exact model identifier; recognition does not grant calibration. */
	modelId: string | null;
	/** Missing and unrecognized identifiers remain distinct. */
	modelState: "known" | "absent" | "unrecognized";
	/** Anchored family for technical reach diagnostics. */
	modelFamily: "opus" | "gpt6" | "other" | "unknown";
	/** Session-selected models are not request execution attestations. */
	modelBasis: "session_selected" | "request_observed" | "unknown";
	/** Generation-scoped HMAC of local selection identity. */
	selectionGeneration: string | null;
	/** Capability established at hook registration, not from model naming. */
	capability: "claude-session-switch-v2" | "codex-uncorrelated-v2" | "unsupported";
	/** Build evidence is installation discovery only. */
	buildBasis: "installation_observed" | "unknown";
	/** Discovery time, expires after one day. */
	buildObservedAt: string | null;
	/** Installed executable build or unknown; never inferred from a Desktop label. */
	clientBuild: string;
	/** Observed installing/proxy package build or unknown. */
	proxyBuild: string;
	/** Emitting adapter contract. */
	adapterVersion: "native-v2";
}
export interface RuntimeEvent {
	eventId: string;
	observedAt: string;
	sessionRef: string;
	episodeRef: string;
	kind:
		| "episode_start"
		| "episode_end"
		| "instruction_load"
		| "skill_request"
		| "skill_success"
		| "skill_expansion_request"
		| "tool_call"
		| "model_request"
		| "session_state"
		| "feed_counts"
		| "search_followups";
	/** Optional negotiated v2 metadata; absence remains legacy evidence. */
	exploration?: RuntimeExplorationMetadata;
	/** Previous ambiguous selection to invalidate, never retroactively reattribute. */
	invalidateGeneration?: string;
	/** Conservative consent-generation fence when bounded local invalidations overflow. */
	invalidateAll?: true;
	/** Finite lifecycle transition; contains no native input. */
	lifecycle?: "start" | "switch" | "end" | "expired" | "evicted" | "ambiguous";
	ancestry: "root" | "child" | "unknown";
	parentRef?: string;
	nativeCallRef?: string;
	receipt?: string;
	profileId?: string;
	controlRef?: string;
	clientBuild?: string;
	proxyBuild?: string;
	model?: string;
	outcome?:
		| "completed"
		| "failed"
		| "cancelled"
		| "interrupted"
		| "session_end"
		| "stop_observed"
		| "unknown";
	instructionScope?: "User" | "Project" | "Local" | "Managed" | "unknown";
	loadReason?:
		| "session_start"
		| "nested_traversal"
		| "path_glob_match"
		| "include"
		| "compact"
		| "unknown";
	marker?: "exact" | "mention" | "none" | "unknown";
	skill?: "pharaoh" | "plan" | "review" | "refactor" | "debug" | "verify" | "brainstorm" | "tdd";
	/** feed_counts only: distinct agents, capped at 64. */
	workers?: number;
	/** feed_counts only: qualified reads. Every feed count is capped at 10,000. */
	reads?: number;
	/** feed_counts only: changes detected after a read. */
	deltas?: number;
	/** feed_counts only: changes withheld as possibly the reader's own. */
	blocked?: number;
	/** feed_counts only: first eligible boundaries with no room for the notice. */
	budgetMissed?: number;
	/** feed_counts only: changes withheld because no sibling was live. */
	noSibling?: number;
	/** feed_counts only: notices delivered. */
	notices?: number;
	/** feed_counts only: notices followed by the recipient's reread of that file. */
	followupReads?: number;
	/** feed_counts only: notices followed by the recipient's edit of that file. */
	followupEdits?: number;
	/** search_followups only: the Pharaoh tool whose answers the counts follow. */
	tool?: RuntimeToolName;
	/** search_followups only: answers this tool gave in the session. Every count is capped at 10,000. */
	answers?: number;
	/** search_followups only: searches for test or spec files after an answer. */
	testSearch?: number;
	/** search_followups only: searches for a code symbol (definitions, callers, call sites). */
	callerSearch?: number;
	/** search_followups only: other code searches (strings, tables, regexes). */
	literalSearch?: number;
	/** search_followups only: shell prints of a code body (sed -n, head, cat, wide grep context). */
	bodyRead?: number;
	/** search_followups only: greps of other output or inside scripts, not code searches. */
	notSearch?: number;
	/** search_followups only: file reads with the client's Read tool. */
	fileReads?: number;
	/** search_followups only: answers whose first code search came within 60 seconds. */
	firstWithin60s?: number;
	tokens?: null | {
		input: number | null;
		cachedInput: number | null;
		cacheWriteInput: number | null;
		output: number | null;
		reasoningOutput: number | null;
		total: number | null;
	};
}
export function parseRuntimeEvent(raw: unknown): Readonly<RuntimeEvent>;
