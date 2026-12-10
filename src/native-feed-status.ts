/** Read-only local inspection of authorized native context delivery, without telemetry or value claims. */
import { opendirSync } from "node:fs";
import { join } from "node:path";
import { lastNativeClientBuild, nativeFeedDependencyState } from "../runtime/feed-hooks.mjs";
import {
	readFeedRegistration,
	readFeedSignInGeneration,
	resolveFeedProfile,
} from "../runtime/feed-identity.mjs";
import { feedRoot, privateFeedPath, readFeedJSON } from "../runtime/feed-io.mjs";
import { classifyFeedProfile } from "../runtime/feed-profiles.mjs";
import {
	type FeedRunRecaps,
	liveRecapRevision,
	summarizeFeedRuns,
} from "../runtime/feed-recap.mjs";
import {
	createFeedStore,
	type FeedAccessProof,
	feedProofIdentity,
	summarizeNativeSaves,
} from "../runtime/feed-store.mjs";

const MAX_COHORTS = 32;
const MAX_DIRECTORY_ENTRIES = 64;
const MAX_RESULT_BYTES = 65_536;
const RETENTION_MS = 30 * 60_000;
const HASH = /^[a-f0-9]{64}$/;
const KINDS = new Set(["reported", "proposed", "invalidation", "fact"]);

type RecordValue = Record<string, unknown>;
/** References from one retained event; free-form report text is deliberately excluded. */
export interface NativeFeedStatusEvent {
	/** Finite event kind. */ kind: string;
	/** Repository-relative referenced files. */ references: string[];
	/** Local event creation timestamp. */ createdAt: number;
}

interface FeedCompatibility {
	/** Local compatibility coverage, not proof of model receipt. */
	compatibility: "eligible" | "unavailable" | "unknown";
	/** Reason for the current compatibility result. */
	compatibilityReason:
		| "compatible"
		| "disabled"
		| "incompatible"
		| "no-live-connection"
		| "registration-unavailable"
		| "registry-suppressed"
		| "unavailable";
	/**
	 * Admitted builds from live connection metadata, not worker identities; untested-version is a
	 * later patch without its own fixture.
	 */
	observedProfiles: Array<{
		client: "codex" | "claude-code";
		version: string;
		qualification: "qualified" | "untested-version";
	}>;
}

/** Current, authorized local delivery counts for one cohort. */
export interface NativeFeedStatusCohort extends FeedCompatibility {
	/** Opaque local routing key. */ cohort: string;
	/** Currently authorized canonical repository. */ repo: string;
	/** Retained events; events may already have been claimed by a recipient. */ queuedEvents: number;
	/** Recipients active within local retention. */ recipients: number;
	/** Event claims across recipients, counted once per recipient. */ claimedEvents: number;
	/** Output packets acknowledged by the local transport. */ emittedPackets: number;
	/** Claims whose output handoff has not been acknowledged. */ pendingClaims: number;
	/** Counts per observed native session, kept apart from cohort-wide transport counters. */
	sessionRecap: FeedRunRecaps;
	/** Optional pilot counts under the current authorization and checkout revision. */
	siblingSaves?: NonNullable<ReturnType<typeof summarizeNativeSaves>>;
	/** Recent bounded event references without report contents. */ events: NativeFeedStatusEvent[];
	/** Additional event references were omitted from this view. */ detailsTruncated: boolean;
}
/** Bounded result of local native context inspection. */
/** Claude Code's parallel-agent notices: local state and whether the feed admits the last build seen. */
export interface ParallelAgentsStatus {
	/** Saved choices and registered hooks, with the hook's precedence (nativeFeedDependencyState). */
	state: ReturnType<typeof nativeFeedDependencyState>;
	/** The Claude Code build the proxy last negotiated and whether the feed admits it; null before any. */
	build: { version: string; supported: boolean } | null;
}

/**
 * Whether Claude Code's parallel-agent notices are on and, if a build was recorded, admitted. Reads
 * local files only. A per-session PHARAOH_NATIVE_DEPENDENCY_FEED isn't visible here.
 * @param options - The home (and environment, for CLAUDE_CONFIG_DIR) to read
 */
export function parallelAgentsStatus(
	options: { home?: string; env?: NodeJS.ProcessEnv } = {},
): ParallelAgentsStatus {
	const seen = lastNativeClientBuild("claude-code", options);
	return {
		state: nativeFeedDependencyState("claude-code", options),
		build: seen
			? {
					version: seen.version,
					supported: classifyFeedProfile(seen.name, seen.version, "PostToolUse") !== null,
				}
			: null,
	};
}

export interface NativeFeedStatus {
	/** Local status contract version. */ version: 1;
	/** Availability of authorized state, independent of whether an agent is working. */ status:
		| "available"
		| "partial"
		| "empty"
		| "unavailable";
	/** Time this view was read. */ observedAt: number;
	/** Current authorized cohorts only. */ cohorts: NativeFeedStatusCohort[];
	/** State unavailable because of missing proof, unsafe files, or malformed data. */ unavailableCohorts: number;
	/** A fixed read/output bound stopped inspection. */ truncated: boolean;
	/** Claude Code's parallel-agent notices, from local files; independent of sign-in. */ parallelAgents: ParallelAgentsStatus;
	/** Counting semantics; no inference of model consumption or benefit. */ semantics: {
		queued: string;
		claimed: string;
		emitted: string;
		observed: string;
		sessionRecap: string;
		followUp: string;
	};
}

function record(value: unknown): value is RecordValue {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function integer(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function paths(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= 16 &&
		value.every(
			(entry) =>
				typeof entry === "string" &&
				entry.length > 0 &&
				entry.length <= 512 &&
				!entry.startsWith("/") &&
				!/^[A-Za-z]:|\\/.test(entry) &&
				[...entry].every((character) => character.charCodeAt(0) >= 32) &&
				!entry.split("/").includes(".."),
		)
	);
}
function claims(value: unknown): value is string[] {
	return (
		Array.isArray(value) &&
		value.length <= 128 &&
		value.every((entry) => typeof entry === "string" && /^[a-f0-9-]{36}$/.test(entry))
	);
}
function current(value: RecordValue, field: string, now: number): boolean {
	return (
		typeof value[field] === "number" && value[field] > now - RETENTION_MS && value[field] <= now
	);
}
function viewState(
	cohort: string,
	value: unknown,
	proof: FeedAccessProof,
	now: number,
	liveRevision: string | null,
): NativeFeedStatusCohort | null {
	if (
		!record(value) ||
		value.version !== 1 ||
		value.cohort !== cohort ||
		value.proofIdentity !== feedProofIdentity(proof) ||
		!Array.isArray(value.events) ||
		value.events.length > 128 ||
		!Array.isArray(value.recipients) ||
		value.recipients.length > 64
	)
		return null;
	const events: NativeFeedStatusEvent[] = [];
	for (const entry of value.events) {
		if (
			!record(entry) ||
			!KINDS.has(String(entry.kind)) ||
			!paths(entry.references) ||
			!integer(entry.createdAt)
		)
			return null;
		if (String(entry.epoch) !== String(proof.epoch) || !current(entry, "createdAt", now)) continue;
		events.push({
			kind: String(entry.kind),
			references: entry.references.slice(0, 4),
			createdAt: entry.createdAt,
		});
	}
	let recipients = 0,
		claimedEvents = 0,
		emittedPackets = 0,
		pendingClaims = 0;
	for (const entry of value.recipients) {
		if (
			!record(entry) ||
			!integer(entry.lastSeen) ||
			!claims(entry.claimed) ||
			!claims(entry.pendingClaims) ||
			(entry.emitted !== undefined && !integer(entry.emitted))
		)
			return null;
		if (!current(entry, "lastSeen", now)) continue;
		recipients++;
		claimedEvents += new Set(entry.claimed).size;
		emittedPackets += Number(entry.emitted ?? 0);
		pendingClaims += new Set(entry.pendingClaims).size;
	}
	const siblingSaves = summarizeNativeSaves(value, now, liveRevision);
	return {
		...(siblingSaves ? { siblingSaves } : {}),
		cohort,
		repo: proof.repo,
		compatibility: "unknown",
		compatibilityReason: "unavailable",
		observedProfiles: [],
		queuedEvents: events.length,
		recipients,
		claimedEvents,
		emittedPackets,
		pendingClaims,
		sessionRecap: summarizeFeedRuns(value, now, liveRevision),
		events: events.slice(-4),
		detailsTruncated:
			events.length > 4 ||
			value.events.some(
				(entry) => record(entry) && Array.isArray(entry.references) && entry.references.length > 4,
			),
	};
}
function compatibility(
	value: unknown,
	now: number,
	options: { home?: string; credentialsPath?: string },
	cohort: string,
): FeedCompatibility {
	const result = (
		compatibility: FeedCompatibility["compatibility"],
		compatibilityReason: FeedCompatibility["compatibilityReason"],
	): FeedCompatibility => ({ compatibility, compatibilityReason, observedProfiles: [] });
	if (
		!record(value) ||
		value.version !== 1 ||
		!Array.isArray(value.connections) ||
		value.connections.length > 32
	)
		return result("unknown", "unavailable");
	if (value.suppressed === true) return result("unavailable", "registry-suppressed");
	const live = value.connections.filter(
		(entry) =>
			record(entry) && typeof entry.leaseExpiresAt === "number" && entry.leaseExpiresAt > now,
	);
	if (!live.length) return result("unknown", "no-live-connection");
	const client = record(live[0]) ? live[0].client : null;
	if (client !== "codex" && client !== "claude-code") return result("unavailable", "incompatible");
	const registration = readFeedRegistration({ ...options, client });
	if (!registration) return result("unavailable", "registration-unavailable");
	const profile = resolveFeedProfile({
		...options,
		cohort,
		client,
		registration,
		event: "PostToolUse",
		now,
	});
	if (!profile.admit)
		return result(
			"unavailable",
			profile.reason === "disabled" || profile.reason === "incompatible"
				? profile.reason
				: "unavailable",
		);
	const versions = new Map<string, "qualified" | "untested-version">();
	// Never display arbitrary build names or versions reported by a client: only the ones the
	// classifier admits, which are exact qualified versions or bounded numeric later patches.
	for (const entry of live) {
		if (!record(entry) || entry.state !== "initialized") continue;
		const match = classifyFeedProfile(entry.name, entry.clientVersion, "PostToolUse");
		if (match?.client === client) versions.set(match.version, match.qualification ?? "qualified");
	}
	return {
		...result("eligible", "compatible"),
		observedProfiles: [...versions.keys()]
			.sort()
			.map((version) => ({ client, version, qualification: versions.get(version) ?? "qualified" })),
	};
}

/** Reserve every authorized cohort's traditional counters, then event details, then recaps. */
function budgetCohorts(result: NativeFeedStatus, candidates: NativeFeedStatusCohort[]): void {
	// The CLI pretty prints with a newline. Reserve the longest final status representation.
	const fits = () =>
		Buffer.byteLength(
			JSON.stringify({ ...result, status: "unavailable", truncated: false }, null, 2),
		) +
			1 <=
		MAX_RESULT_BYTES;
	const retained: Array<{
		view: NativeFeedStatusCohort;
		original: NativeFeedStatusCohort;
		stopped: boolean;
	}> = [];
	for (const original of candidates) {
		const view: NativeFeedStatusCohort = {
			...original,
			events: [],
			detailsTruncated: original.detailsTruncated || original.events.length > 0,
			sessionRecap: { coverage: original.sessionRecap.coverage, runs: [] },
		};
		delete view.siblingSaves;
		result.cohorts.push(view);
		if (!fits()) {
			result.cohorts.pop();
			result.truncated = true;
			continue;
		}
		retained.push({ view, original, stopped: false });
	}
	for (const { view, original } of retained) {
		// Keep the most recent event details in their original chronological order.
		for (let index = original.events.length - 1; index >= 0; index--) {
			view.events.unshift(original.events[index]);
			view.detailsTruncated = index > 0 || original.detailsTruncated;
			if (!fits()) {
				view.events.shift();
				view.detailsTruncated = true;
				result.truncated = true;
				break;
			}
		}
	}
	// Give each cohort's most recent session a chance before presenting older sessions.
	for (
		let index = 0;
		retained.some(({ original, stopped }) => !stopped && index < original.sessionRecap.runs.length);
		index++
	) {
		for (const item of retained) {
			const run = item.original.sessionRecap.runs[index];
			if (item.stopped || !run) continue;
			item.view.sessionRecap.runs.push(run);
			if (!fits()) {
				item.view.sessionRecap.runs.pop();
				item.view.sessionRecap.coverage = "partial";
				item.stopped = true;
				result.truncated = true;
			}
		}
	}
	// Pilot details can use only the space left after the established views.
	for (const { view, original } of retained) {
		if (!original.siblingSaves) continue;
		view.siblingSaves = { coverage: "partial", runs: [] };
		if (!fits()) {
			delete view.siblingSaves;
			result.truncated = true;
			continue;
		}
		for (const run of original.siblingSaves.runs) {
			view.siblingSaves.runs.push(run);
			if (!fits()) {
				view.siblingSaves.runs.pop();
				result.truncated = true;
				break;
			}
		}
	}
}

function recheckRevision(
	view: NativeFeedStatusCohort,
	proof: FeedAccessProof,
	revision: string | null,
) {
	if (
		(view.sessionRecap.runs.length || view.siblingSaves) &&
		liveRecapRevision(proof) !== revision
	) {
		view.sessionRecap = { coverage: "unknown", runs: [] };
		delete view.siblingSaves;
	}
}

/** Read bounded local delivery counts for the current sign-in; never creates files or uploads data. */
export function nativeFeedStatus(
	options: { home?: string; credentialsPath?: string } = {},
): NativeFeedStatus {
	const now = Date.now();
	const result: NativeFeedStatus = {
		version: 1,
		status: "unavailable",
		observedAt: now,
		cohorts: [],
		unavailableCohorts: 0,
		truncated: false,
		parallelAgents: parallelAgentsStatus({ home: options.home }),
		semantics: {
			queued: "Retained local events; some may already be claimed.",
			claimed: "Per-recipient event claims, not receipt by a model.",
			emitted:
				"Local output packets handed to the transport, not model consumption or improved outcomes.",
			observed: "Model observation of an emitted packet requires independent native evidence.",
			sessionRecap:
				"Counts cover supported callbacks captured for a retained session. Missing IDs or a full deduplication window produce separate boundary counts that may include repeats. Hooks can be missed, including across resumes. Missing coverage is unknown. Multiple workers do not establish simultaneous activity.",
			followUp:
				"A qualified native read or edit callback for the same worker and file was recorded after handoff. Callback order does not establish when the action ran or why. Claude typed file callbacks can qualify. Codex 0.166.0 shell and patch callbacks and graph queries cannot.",
		},
	};
	const generation = readFeedSignInGeneration(options);
	if (!generation) return result;
	const root = feedRoot(options);
	const store = createFeedStore(options);
	const candidates: NativeFeedStatusCohort[] = [];
	const scopes = new Map<
		string,
		{ proofIdentity: string; authorizationIdentity: string | null; revision: string | null }
	>();
	let directory: ReturnType<typeof opendirSync> | undefined;
	try {
		privateFeedPath(root, true);
		const path = join(root, "state");
		privateFeedPath(path, true);
		directory = opendirSync(path);
		let scanned = 0,
			cohorts = 0;
		while (scanned < MAX_DIRECTORY_ENTRIES && cohorts < MAX_COHORTS) {
			const entry = directory.readSync();
			if (!entry) break;
			scanned++;
			const cohort = entry.name.endsWith(".json") ? entry.name.slice(0, -5) : "";
			if (!HASH.test(cohort)) continue;
			cohorts++;
			const proof = store.readAccessProof({ cohort });
			const authorizationIdentity = store.currentAuthorizationIdentity({ cohort });
			if (!proof || proof.signIn !== generation) {
				result.unavailableCohorts++;
				continue;
			}
			const revision = liveRecapRevision(proof);
			const view = viewState(
				cohort,
				readFeedJSON(join(path, entry.name), 262_144),
				proof,
				now,
				revision,
			);
			const profile = compatibility(
				readFeedJSON(join(root, "cohorts", entry.name)),
				now,
				options,
				cohort,
			);
			const after = store.readAccessProof({ cohort });
			if (
				!view ||
				!after ||
				feedProofIdentity(after) !== feedProofIdentity(proof) ||
				authorizationIdentity !== store.currentAuthorizationIdentity({ cohort })
			) {
				result.unavailableCohorts++;
				continue;
			}
			recheckRevision(view, after, revision);
			Object.assign(view, profile);
			candidates.push(view);
			scopes.set(cohort, {
				proofIdentity: feedProofIdentity(proof),
				authorizationIdentity,
				revision,
			});
		}
		if (scanned === MAX_DIRECTORY_ENTRIES || cohorts === MAX_COHORTS)
			result.truncated ||= directory.readSync() !== null;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.unavailableCohorts++;
	} finally {
		try {
			directory?.closeSync();
		} catch {
			result.unavailableCohorts++;
		}
	}
	budgetCohorts(result, candidates);
	// Recheck the older rows after scanning and budgeting the rest of the directory.
	result.cohorts = result.cohorts.filter((view) => {
		const { cohort } = view;
		const scope = scopes.get(cohort);
		const proof = store.readAccessProof({ cohort });
		if (
			!scope ||
			!proof ||
			feedProofIdentity(proof) !== scope.proofIdentity ||
			store.currentAuthorizationIdentity({ cohort }) !== scope.authorizationIdentity
		) {
			result.unavailableCohorts++;
			return false;
		}
		recheckRevision(view, proof, scope.revision);
		return true;
	});
	if (readFeedSignInGeneration(options) !== generation)
		return { ...result, status: "unavailable", cohorts: [], unavailableCohorts: 0 };
	result.status =
		result.unavailableCohorts || result.truncated
			? result.cohorts.length
				? "partial"
				: "unavailable"
			: result.cohorts.length
				? "available"
				: "empty";
	return result;
}
