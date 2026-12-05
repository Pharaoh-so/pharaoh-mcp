/** Ephemeral local context state with finite leases, authorization checks and atomic per-child claims. */
import { randomUUID } from "node:crypto";
import { existsSync, opendirSync, readdirSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	feedCheckoutIdentity,
	feedServerOrigin,
	readFeedHeadIdentity,
	readFeedSignInGeneration,
} from "./feed-identity.mjs";
import {
	ensureFeedDirectory,
	ensureFeedRoot,
	feedHash,
	feedLock,
	feedRoot,
	privateFeedPath,
	readFeedJSON,
	removeFeedFile,
	retryFeedLock,
	writeFeedJSON,
} from "./feed-io.mjs";
import {
	cleanFeedRecap,
	dropOtherRecapRevision,
	liveRecapRevision,
	markFeedRecapPartial,
	noteFeedBoundary,
	noteFeedCounter,
	noteFeedEvents,
	noteFeedHandoff,
	noteFeedObservation,
	pendingFeedClaim,
	replaceFeedClaim,
	trimFeedRecap,
} from "./feed-recap.mjs";
import {
	appendNativeSave,
	cleanNativeSaves,
	currentSaveClaim,
	drainSavePaths,
	noteSaveDeadline,
	noteSaveFollowup,
	registerSaveMember,
	settleSaveClaim,
	trimNativeSaves,
	withdrawSaveMember,
} from "./feed-saves.mjs";

export { formatNativeSave, summarizeNativeSaves } from "./feed-saves.mjs";

import { readFeedSignIn } from "./feed-signin.mjs";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const COHORT = /^[a-f0-9]{64}$/;
const TTL = 30 * 60_000;
const LEASE = 30_000;
const STATE_LIMIT = 262_144;
const MAX_CONNECTIONS = 1024;
const MAX_EVENTS = 128;
const MAX_PREVIEW_EVENTS = 32;
const GIT_HEAD = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_MODULE_WATCHES = 16;
const PUBLISHED_TTL = 60_000;
const MODULE = /^[@$A-Za-z0-9_][@$A-Za-z0-9_./-]{0,55}$/;
/** Hard UTF-8 packet limit shared by native assembly and store admission. */
export const FEED_PACKET_BYTES = 300;
/** Largest normal event, leaving room for a seed or loss notice in the native packet. */
export const FEED_EVENT_BYTES = 160;
/** Measure encoded output rather than JavaScript character count. */
export function feedPayloadBytes(value) {
	return Buffer.byteLength(value, "utf8");
}
const PRIVATE_TEXT =
	/\b(?:ph(?:at|rt)_|gh[pousr]_|github_pat_|sk-|xox[abprs]-|AKIA|ASIA|glpat-|npm_)|(?:token|secret|passw(?:or)?d|api[_-]?key|auth|credential)\w*\s*[=:]|\bBearer\s+\S+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|https?:\/\/[^\s/]+:[^\s/]+@/i;
// Keep the same source/credential shape boundary as project-memory/execute-turn.mjs
// without importing that network-capable module into the native hook.
const SOURCE_TEXT =
	/```|~~~|=>|[{}]|^\s*(?:assistant|user|system|tool)\s*:|^\s*(?:import\s.+\sfrom\s+["']|(?:const|let|var)\s+\w+\s*=|(?:export\s+)?(?:async\s+)?function\s+\w+\s*\(|def\s+\w+\s*\()/im;
const BIDI_CONTROL = /\p{Bidi_Control}/u;
// Any UTF-16 unit below 32 or equal to 127 is a C0 control or DEL; surrogates never are.
function hasControlCharacter(value) {
	for (let index = 0; index < value.length; index++) {
		const unit = value.charCodeAt(index);
		if (unit < 32 || unit === 127) return true;
	}
	return false;
}
// safeFeedText is a pure function of the string, and each load re-checks every retained event.
// Only accepted text is kept, so refused credential-shaped text never outlives its check.
const safeTextResults = new Set();
/** Whether data-only text is safe to retain or render in a feed notice. */
export function safeFeedText(value) {
	if (typeof value !== "string") return false;
	if (safeTextResults.has(value)) return true;
	const safe =
		!PRIVATE_TEXT.test(value) &&
		!SOURCE_TEXT.test(value) &&
		!hasControlCharacter(value) &&
		!BIDI_CONTROL.test(value);
	if (safe && value.length <= 512) {
		if (safeTextResults.size >= 1024) safeTextResults.clear();
		safeTextResults.add(value);
	}
	return safe;
}
const safeText = safeFeedText;
const safeId = (value) =>
	typeof value === "string" && value.length > 0 && value.length <= 256 && safeText(value);
/** Published module selectors are bounded names, independent of local file interests. */
export function isHostedFeedModule(value) {
	return (
		safeId(value) &&
		MODULE.test(value) &&
		!value.split("/").some((part) => !part || part === "." || part === "..")
	);
}

export const HOSTED_MODULE_WATCH_KEY = "pharaoh/hosted-module-watch-v1";
export const HOSTED_MODULE_WATCH_PREFIX = "[pharaoh/hosted-module-watch-";

/** Validate the exact hosted success identity against its original tool arguments. */
export function boundHostedModuleWatch(marker, input) {
	if (
		!marker ||
		typeof marker !== "object" ||
		Array.isArray(marker) ||
		Object.keys(marker).length !== 3 ||
		marker.version !== 1 ||
		typeof marker.repo !== "string" ||
		!/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(marker.repo) ||
		typeof input?.repo !== "string" ||
		input.repo.toLowerCase() !== marker.repo.toLowerCase() ||
		!isHostedFeedModule(input.module) ||
		marker.module !== input.module
	)
		return null;
	return { repo: marker.repo, module: input.module };
}

/** Versioned standalone receipt for a host that flattens outer MCP metadata. */
export function hostedModuleWatchText(repo, module) {
	return `[${HOSTED_MODULE_WATCH_KEY}] ${JSON.stringify({ version: 1, repo, module })}`;
}

function validStamp(value) {
	return (
		value &&
		typeof value.commit === "string" &&
		/^[a-f0-9]{40}$/.test(value.commit) &&
		typeof value.signature === "string" &&
		/^[a-f0-9]{16}$/.test(value.signature) &&
		typeof value.time === "string" &&
		value.time.length <= 64 &&
		Number.isFinite(Date.parse(value.time)) &&
		Number.isSafeInteger(value.generation) &&
		value.generation >= 0
	);
}

function stampKey({ commit, signature, time, generation }) {
	return feedHash(JSON.stringify([generation, commit, time, signature]));
}

function validWatch(input) {
	return (
		input &&
		UUID.test(input.id ?? "") &&
		safeId(input.agentId) &&
		safeId(input.rootId) &&
		isHostedFeedModule(input.module) &&
		Number.isFinite(input.seenAt) &&
		Number.isFinite(input.checkedAt) &&
		(input.missedNotice === undefined ||
			input.missedNotice === true ||
			(typeof input.missedNotice === "string" && UUID.test(input.missedNotice))) &&
		(input.baseline === null ||
			(input.baseline &&
				COHORT.test(input.baseline.stamp ?? "") &&
				(input.baseline.digest === null || COHORT.test(input.baseline.digest ?? ""))))
	);
}

function edgeDigest(module, edges) {
	if (edges === null) return null;
	if (!Array.isArray(edges) || edges.length > 24) return undefined;
	const pairs = [];
	for (const edge of edges) {
		if (
			!Array.isArray(edge) ||
			edge.length !== 2 ||
			!edge.every(isHostedFeedModule) ||
			!edge.includes(module)
		)
			return undefined;
		pairs.push(JSON.stringify(edge));
	}
	return feedHash(JSON.stringify([...new Set(pairs)].sort()));
}

function publicationDigests(publication) {
	if (
		!validStamp(publication) ||
		!Array.isArray(publication.modules) ||
		publication.modules.length === 0 ||
		publication.modules.length > 4
	)
		return null;
	const digests = new Map();
	for (const row of publication.modules) {
		if (!row || !isHostedFeedModule(row.module) || digests.has(row.module)) return null;
		const digest = edgeDigest(row.module, row.edges);
		if (digest === undefined) return null;
		digests.set(row.module, digest);
	}
	return digests;
}
// Repository-relative and bounded, so the content check below never sees unbounded input.
const pathShape = (path) =>
	typeof path === "string" &&
	path.length > 0 &&
	path.length <= 512 &&
	!path.startsWith("/") &&
	!/^[A-Za-z]:|\\/.test(path) &&
	!path.split("/").includes("..");
const safePaths = (values) =>
	Array.isArray(values) &&
	values.length <= 16 &&
	values.every((path) => pathShape(path) && safeText(path));
const boundedInterests = (paths) => {
	const retained = [];
	for (const path of [...new Set(paths)].slice(-32).reverse()) {
		if (feedPayloadBytes(JSON.stringify([path, ...retained])) <= 1024) retained.unshift(path);
	}
	return retained;
};
const containsCapability = (state, value) =>
	state.recipients.some(
		(entry) =>
			UUID.test(entry.capability ?? "") && JSON.stringify(value).includes(entry.capability),
	);
const validEventIds = (ids) =>
	Array.isArray(ids) &&
	ids.length <= MAX_EVENTS + MAX_PREVIEW_EVENTS &&
	ids.every((id) => typeof id === "string" && UUID.test(id)) &&
	new Set(ids).size === ids.length;
const sameEpoch = (left, right) => String(left) === String(right);
// Proof, scope and recipient keys hash identifiers only (IDs, paths, hashes, never file
// content) and repeat many times within one delivery.
const keyDigests = new Map();
function keyHash(value) {
	let digest = keyDigests.get(value);
	if (digest === undefined) {
		digest = feedHash(value);
		if (value.length > 4096) return digest;
		if (keyDigests.size >= 512) keyDigests.clear();
		keyDigests.set(value, digest);
	}
	return digest;
}
/** Stable authorization scope, excluding renewal time but including physical checkout identity. */
export function feedProofIdentity(value) {
	return keyHash(
		JSON.stringify([
			value.actor,
			value.owner,
			value.repo,
			value.epoch,
			value.signIn,
			value.checkout,
			value.checkoutIdentity,
		]),
	);
}
const proofKey = feedProofIdentity;
const scopeKey = (proofIdentity, revision) => keyHash(JSON.stringify([proofIdentity, revision]));
/** Authorization identity carried by an original proof, never borrowed from a newer proof. */
export function feedAuthorizationIdentity(value) {
	return typeof value?.scopeRevision === "string" && UUID.test(value.scopeRevision)
		? scopeKey(proofKey(value), value.scopeRevision)
		: null;
}
const safeSavePath = (path) =>
	safePaths([path]) && path.split("/").every((part) => part && part !== ".");
const attempt = (operation, fallback = false) => {
	try {
		return operation();
	} catch {
		return fallback;
	}
};
const blank = (cohort) => ({
	version: 1,
	cohort,
	sequence: 0,
	revision: randomUUID(),
	updatedAt: Date.now(),
	eviction: 0,
	events: [],
	previewEviction: 0,
	previewEvents: [],
	recipients: [],
	observations: [],
	receipts: [],
	producer: {},
	hostedWatches: [],
});
const recipientKey = ({ rootId, agentId }) => keyHash(JSON.stringify([rootId, agentId]));
const watchRecipient = (state, watch) =>
	state.recipients.some(
		(entry) => entry.key === recipientKey(watch) && entry.proofIdentity === state.proofIdentity,
	);
const currentHostedWatch = (state, event) =>
	event.stamp === state.hostedStamp?.stamp
		? state.hostedWatches.find(
				(watch) =>
					watch.id === event.hosted &&
					watch.rootId === event.rootId &&
					watch.agentId === event.agentId &&
					watchRecipient(state, watch),
			)
		: undefined;

/** An agent-authored event names its author by the last characters of its agent ID. */
const AUTHOR_CHARS = 8;
/** Render only useful event data; private routing IDs and timestamps do not consume context. */
export function formatFeedEvent(event) {
	const kind = ["reported", "proposed", "invalidation", "fact"].includes(event?.kind)
		? event.kind
		: "update";
	const author = event?.hosted
		? "map"
		: safeId(event?.agentId)
			? event.agentId.slice(-AUTHOR_CHARS)
			: "unknown";
	const refs = safePaths(event?.references) ? event.references.join(",") : "";
	const summary =
		typeof event?.summary === "string"
			? JSON.stringify(event.summary.replace(/\p{Cc}/gu, " "))
			: "";
	const head =
		typeof event?.provenance?.head === "string" ? ` @${event.provenance.head.slice(0, 12)}` : "";
	return `[${kind} ${author}] ${summary}${refs ? ` (${refs})` : ""}${head}`;
}

const WIDEST_AUTHOR = "x".repeat(AUTHOR_CHARS);
/** Longest summary, or single reference, any native report can carry beside a minimal other. */
export const SHARE_TEXT_MAX =
	FEED_EVENT_BYTES -
	feedPayloadBytes(
		formatFeedEvent({ kind: "reported", agentId: WIDEST_AUTHOR, summary: "", references: ["x"] }),
	);

/**
 * Why a native report cannot become a feed event, or null when it can. The share tool and
 * the receipt both ask here, so the tool never accepts a report the store would refuse.
 * @param finding - The report's kind, trimmed summary and references
 * @returns null, or the refusal: "invalid", "unsafe_text", or "too_long" with its formatted size
 */
export function shareFindingRefusal(finding) {
	const references = finding?.references;
	if (
		!["reported", "proposed"].includes(finding?.kind) ||
		typeof finding.summary !== "string" ||
		!finding.summary ||
		!Array.isArray(references) ||
		references.length === 0 ||
		references.length > 16 ||
		!references.every(pathShape)
	)
		return { reason: "invalid" };
	// Size first: it is linear, and the content patterns backtrack on long input.
	const bytes = feedPayloadBytes(
		formatFeedEvent({
			kind: finding.kind,
			summary: finding.summary,
			references,
			agentId: WIDEST_AUTHOR,
		}),
	);
	if (bytes > FEED_EVENT_BYTES) return { reason: "too_long", bytes, limit: FEED_EVENT_BYTES };
	return safeText(finding.summary) && references.every(safeText) ? null : { reason: "unsafe_text" };
}

/** Create a bounded feed store. A busy/unsafe local store quietly refuses optional context work. */
export function createFeedStore(options = {}) {
	const now = options.now ?? Date.now;
	// Required writes wait their turn for a held lock; a hook passes its deadline here.
	const lock = (dir, operation, name) => retryFeedLock(dir, operation, name, now, options.late);
	const root = feedRoot(options);
	const directory = (name, create = false) =>
		create ? ensureFeedDirectory(join(ensureFeedRoot(options), name)) : join(root, name);
	const marker = () =>
		readFeedSignIn(
			options.credentialsPath ?? join(options.home ?? homedir(), ".pharaoh", "credentials.json"),
		);
	const statePath = (cohort) => join(directory("state"), `${cohort}.json`);
	function retainedEvent(event) {
		return (
			event &&
			event.createdAt > now() - TTL &&
			safePaths(event.references) &&
			(event.summary === undefined || safeText(event.summary)) &&
			feedPayloadBytes(formatFeedEvent(event)) <= FEED_EVENT_BYTES
		);
	}
	function clearPreview(state) {
		state.previewEvents = [];
		state.previewEviction = 0;
		delete state.previewScope;
		for (const recipient of state.recipients) {
			delete recipient.previewClaimed;
			delete recipient.seenPreviewEviction;
		}
	}
	function clearHosted(state) {
		if (state.hostedScope !== undefined)
			for (const recipient of state.recipients) {
				delete recipient.pendingHostedGapClaim;
				delete recipient.pendingHostedNoticeIds;
				delete recipient.emittedHostedNoticeIds;
			}
		state.hostedWatches = [];
		delete state.hostedStamp;
		delete state.hostedScope;
		delete state.dormantHostedProof;
	}
	function noteHostedLoss(state, event, watch = currentHostedWatch(state, event)) {
		if (!watch || !UUID.test(event.id ?? "")) return;
		const entry = state.recipients.find((recipient) => recipient.key === recipientKey(watch));
		if (
			entry &&
			!(
				Array.isArray(entry.emittedHostedNoticeIds) &&
				entry.emittedHostedNoticeIds.includes(event.id)
			)
		)
			watch.missedNotice = true;
	}
	function retireHostedNotices(state, liveStamp) {
		state.previewEvents = state.previewEvents.filter((event) => {
			if (!event.hosted || event.stamp === liveStamp) return true;
			noteHostedLoss(state, event);
			return false;
		});
	}
	function validState(state, cohort) {
		return (
			state.version === 1 &&
			state.cohort === cohort &&
			UUID.test(state.revision ?? "") &&
			Number.isSafeInteger(state.sequence) &&
			["events", "recipients", "observations", "receipts"].every((key) => Array.isArray(state[key]))
		);
	}
	/**
	 * The fields a proof check and a producer read use, validated as load() validates them.
	 * load()'s cleanup never changes them, except that it drops a dormant proof whose hosted
	 * lane is not bound to the current proof scope. A missing state has no proof scope.
	 */
	function readScope(cohort) {
		const state = readFeedJSON(statePath(cohort), STATE_LIMIT);
		if (!state || !validState(state, cohort)) return null;
		const dormant =
			state.dormantHostedProof &&
			COHORT.test(state.proofIdentity ?? "") &&
			state.hostedScope === scopeKey(state.proofIdentity, state.revision) &&
			Array.isArray(state.hostedWatches);
		return {
			revision: state.revision,
			proofIdentity: state.proofIdentity,
			dormantHostedProof: dormant ? state.dormantHostedProof : undefined,
			producer: state.producer,
		};
	}
	function load(cohort) {
		const state = readFeedJSON(statePath(cohort), STATE_LIMIT);
		if (!state)
			return existsSync(statePath(cohort)) ? null : { ...blank(cohort), updatedAt: now() };
		if (!validState(state, cohort)) return null;
		const count = state.events.length;
		// A pre-preview launcher reads only v1 events, so this collection must always be base-only.
		state.events = state.events
			.filter((event) => retainedEvent(event) && event.previewOnly !== true && !event.hosted)
			.slice(-MAX_EVENTS);
		if (state.events.length < count) state.eviction = (state.eviction ?? 0) + 1;
		const scope = COHORT.test(state.proofIdentity ?? "")
			? scopeKey(state.proofIdentity, state.revision)
			: null;
		// A v1 fallback can rotate the base proof while preserving unknown preview fields.
		if (
			(state.previewScope !== undefined || state.previewEvents?.length) &&
			(!scope || state.previewScope !== scope)
		)
			clearPreview(state);
		// An overlap-only fallback can rebind the preview lane while preserving older hosted watches.
		const hostedCurrent = scope && state.hostedScope === scope;
		if (hostedCurrent && Array.isArray(state.hostedWatches))
			state.hostedWatches = state.hostedWatches
				.slice(-MAX_MODULE_WATCHES)
				.filter((watch) => validWatch(watch) && watch.seenAt > now() - TTL);
		else clearHosted(state);
		state.recipients = state.recipients.filter((entry) => entry.lastSeen > now() - TTL);
		const previewEvents = (Array.isArray(state.previewEvents) ? state.previewEvents : []).filter(
			(event) => {
				if (!event?.hosted) return true;
				if (!hostedCurrent || !UUID.test(event.hosted) || !COHORT.test(event.stamp ?? ""))
					return false;
				const watch = currentHostedWatch(state, event);
				if (!watch) return false;
				if (event.createdAt > now() - PUBLISHED_TTL) return true;
				noteHostedLoss(state, event, watch);
				return false;
			},
		);
		if (!Number.isSafeInteger(state.previewEviction) || state.previewEviction < 0)
			state.previewEviction = 0;
		state.previewEvents = previewEvents
			.filter(
				(event) =>
					retainedEvent(event) &&
					event.previewOnly === true &&
					Number.isSafeInteger(event.sequence),
			)
			.slice(-MAX_PREVIEW_EVENTS);
		if (state.previewEvents.length < previewEvents.length)
			state.previewEviction = (state.previewEviction ?? 0) + 1;
		state.observations = state.observations
			.filter((entry) => entry.createdAt > now() - TTL)
			.slice(-MAX_EVENTS);
		state.receipts = state.receipts.filter((entry) => entry.expiresAt > now()).slice(-64);
		// Older builds may have left disposable correlation on operational recipient rows.
		for (const recipient of state.recipients) delete recipient.recapClaim;
		cleanFeedRecap(state, now());
		cleanNativeSaves(state, now(), safeSavePath);
		return state;
	}
	function writeState(state, touch = true) {
		if (touch) state.updatedAt = now();
		// Count limits alone are insufficient for long paths or many concurrent workers.
		while (state.nativeSaves && feedPayloadBytes(JSON.stringify(state.nativeSaves)) > 32_768)
			trimNativeSaves(state);
		let text = JSON.stringify(state);
		for (; feedPayloadBytes(text) > STATE_LIMIT; text = JSON.stringify(state)) {
			if (trimNativeSaves(state)) continue;
			if (trimFeedRecap(state, now())) continue;
			if (state.hostedWatches.length) state.hostedWatches.shift();
			else if (state.previewEvents.length) {
				state.previewEvents.shift();
				state.previewEviction = (state.previewEviction ?? 0) + 1;
			} else if (state.observations.length) {
				state.observations.shift();
				state.eviction = (state.eviction ?? 0) + 1;
			} else if (state.events.length) {
				state.events.shift();
				state.eviction = (state.eviction ?? 0) + 1;
			} else if (state.receipts.length) state.receipts.shift();
			else if (state.recipients.length) {
				state.recipients.shift();
				state.eviction = (state.eviction ?? 0) + 1;
			} else return false;
		}
		writeFeedJSON(directory("state", true), `${state.cohort}.json`, state, STATE_LIMIT, text);
		return true;
	}
	function matchesProofScope(state, value) {
		const active = marker();
		if (
			!active ||
			!state ||
			!value ||
			value.version !== 1 ||
			value.signIn !== active.generation ||
			value.issuer !== active.server ||
			!Number.isSafeInteger(value.actor) ||
			value.actor < 1 ||
			!(
				(typeof value.owner === "string" && value.owner.length > 0) ||
				(Number.isSafeInteger(value.owner) && value.owner > 0)
			) ||
			typeof value.repo !== "string" ||
			!/^[\w.-]+\/[\w.-]+$/.test(value.repo) ||
			!["string", "number"].includes(typeof value.epoch) ||
			typeof value.checkout !== "string" ||
			!COHORT.test(value.checkoutIdentity ?? "") ||
			feedCheckoutIdentity(value.checkout) !== value.checkoutIdentity ||
			value.scopeRevision !== state.revision ||
			state.proofIdentity !== proofKey(value) ||
			!Number.isFinite(value.requestedAt) ||
			!Number.isFinite(value.expiresAt) ||
			value.expiresAt <= value.requestedAt ||
			value.requestedAt > now() ||
			value.expiresAt > value.requestedAt + 60_000
		)
			return false;
		return true;
	}
	function proof(cohort, state) {
		if (!COHORT.test(cohort ?? "")) return null;
		state ??= readScope(cohort);
		if (state?.dormantHostedProof) return null;
		const value = readFeedJSON(join(directory("proofs"), `${cohort}.json`), 4096);
		return matchesProofScope(state, value) && value.expiresAt > now() ? value : null;
	}
	function authorizationIdentity(cohort, state) {
		const access = proof(cohort, state);
		return access ? scopeKey(proofKey(access), access.scopeRevision) : null;
	}
	function mutate(cohort, operation, guard = {}) {
		if (!COHORT.test(cohort ?? "")) return false;
		return attempt(() => {
			const dir = directory("state", true);
			return (
				lock(
					dir,
					() => {
						if (
							!existsSync(statePath(cohort)) &&
							boundedNames(dir, MAX_CONNECTIONS + 1).filter((name) => name.endsWith(".json"))
								.length >= MAX_CONNECTIONS
						)
							return false;
						const state = load(cohort);
						if (!state) return false;
						const requiresAuthorization = guard.authorize !== false;
						const access = requiresAuthorization ? proof(cohort, state) : null;
						const identity = access ? scopeKey(proofKey(access), access.scopeRevision) : null;
						if (
							requiresAuthorization &&
							(!identity ||
								(guard.authorizationIdentity && identity !== guard.authorizationIdentity))
						)
							return false;
						if (guard.expectedRevision && guard.expectedRevision !== state.revision) return false;
						// Check the caller's root against this lock's proof rather than a separate earlier read.
						if (guard.root && !(identity && authorized(guard.root, access))) return false;
						// Operational transport can continue when the independent checkout scope for recap is gone.
						const needsHead =
							requiresAuthorization &&
							Boolean(guard.capture || guard.saveRevision || state.recap || state.nativeSaves);
						const revision = needsHead ? liveRecapRevision(access) : null;
						if (needsHead) {
							dropOtherRecapRevision(state, revision);
							if (state.nativeSaves && state.nativeSaves.revision !== revision)
								delete state.nativeSaves;
						}
						if (guard.saveRevision && guard.saveRevision !== revision) return false;
						const result = operation(state, revision, access, identity);
						if (result === false || result === null) return result;
						const after = requiresAuthorization ? proof(cohort, state) : null;
						if (
							requiresAuthorization &&
							(!after || scopeKey(proofKey(after), after.scopeRevision) !== identity)
						)
							return false;
						const stableHead = !needsHead || (revision && liveRecapRevision(after) === revision);
						if (!stableHead) {
							dropOtherRecapRevision(state, null);
							delete state.nativeSaves;
							if (guard.saveRevision) return false;
						}
						if (guard.readOnly) return result;
						if (result === "irrelevant") return result;
						if (!writeState(state)) return false;
						return guard.captureOnly && !stableHead ? false : result;
					},
					`${cohort}.lock`,
				) ?? false
			);
		});
	}
	/** A live root record bound to `verified`, or to the current proof when none is given. */
	function rootRecord(input, verified) {
		if (!COHORT.test(input.cohort ?? "") || !safeId(input.rootId)) return null;
		const record = readFeedJSON(
			join(directory("roots"), input.cohort, `${feedHash(input.rootId)}.json`),
			4096,
		);
		const access = verified ?? proof(input.cohort);
		if (
			!record ||
			!access ||
			record.version !== 1 ||
			record.rootId !== input.rootId ||
			record.cohort !== input.cohort ||
			record.lastSeen <= now() - TTL ||
			record.checkout !== access.checkout ||
			record.checkoutIdentity !== access.checkoutIdentity ||
			record.signIn !== access.signIn
		)
			return null;
		return record;
	}
	function authorized(input, verified) {
		return safeId(input.agentId) && rootRecord(input, verified);
	}
	function append(state, input) {
		if (input.dedupeKey !== undefined && !COHORT.test(input.dedupeKey)) return null;
		if (containsCapability(state, { summary: input.summary, references: input.references }))
			return null;
		const preview = input.previewOnly === true;
		const events = preview ? state.previewEvents : state.events;
		if (input.dedupeKey) {
			const existing = events.find(
				(event) => event.rootId === input.rootId && event.dedupeKey === input.dedupeKey,
			);
			if (existing) return existing;
		}
		if (
			!["reported", "proposed", "invalidation", "fact"].includes(input.kind) ||
			!safePaths(input.references) ||
			(input.summary !== undefined &&
				(typeof input.summary !== "string" ||
					feedPayloadBytes(input.summary) > FEED_EVENT_BYTES ||
					!safeText(input.summary)))
		)
			return null;
		if (input.hosted && (!preview || !UUID.test(input.hosted) || !COHORT.test(input.stamp ?? "")))
			return null;
		const access = proof(input.cohort);
		if (!access) return null;
		const provenance = {};
		for (const key of ["branch", "head", "fingerprint"])
			if (safeId(input.provenance?.[key]) && safeText(input.provenance[key]))
				provenance[key] = input.provenance[key];
		const event = {
			id: randomUUID(),
			...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
			sequence: state.sequence + 1,
			cohort: input.cohort,
			rootId: input.rootId,
			agentId: input.agentId,
			...(preview ? { previewOnly: true } : {}),
			...(input.hosted ? { hosted: input.hosted, stamp: input.stamp } : {}),
			kind: input.kind,
			references: [...new Set(input.references)].slice(0, 8),
			...(input.summary ? { summary: input.summary } : {}),
			provenance,
			createdAt: now(),
			epoch: access.epoch,
		};
		if (feedPayloadBytes(formatFeedEvent(event)) > FEED_EVENT_BYTES) return null;
		if (preview) {
			const previewScope = scopeKey(state.proofIdentity, state.revision);
			// Include the next sequence, touch and eviction counter when checking capacity.
			const kept = [...events, event].slice(-MAX_PREVIEW_EVENTS);
			let evictions = (state.previewEviction ?? 0) + events.length + 1 - kept.length;
			while (
				kept.length &&
				feedPayloadBytes(
					JSON.stringify({
						...state,
						recap: undefined,
						nativeSaves: undefined,
						sequence: event.sequence,
						updatedAt: now(),
						previewScope,
						previewEviction: evictions,
						previewEvents: kept,
					}),
				) > STATE_LIMIT
			) {
				kept.shift();
				evictions++;
			}
			if (!kept.length) return null;
			state.previewScope = previewScope;
			state.previewEvents = kept;
			state.previewEviction = evictions;
		} else {
			state.events.push(event);
			state.events = state.events.slice(-MAX_EVENTS);
		}
		state.sequence = event.sequence;
		noteFeedEvents(state, input.rootId, "published", [event]);
		return event;
	}
	function rebuild(cohort) {
		const dir = directory("cohorts", true);
		const names = readdirSync(directory("connections", true));
		const connections = [];
		let suppressed = names.length > MAX_CONNECTIONS;
		for (const name of names.slice(0, MAX_CONNECTIONS)) {
			if (!/^[a-f0-9-]{36}\.json$/.test(name)) {
				suppressed = true;
				continue;
			}
			const entry = readFeedJSON(join(directory("connections"), name), 2048);
			if (!entry || !COHORT.test(entry.cohort ?? "") || !Number.isFinite(entry.leaseExpiresAt)) {
				suppressed = true;
				continue;
			}
			if (entry.leaseExpiresAt <= now()) {
				attempt(() => removeFeedFile(join(directory("connections"), name)));
				continue;
			}
			if (entry.cohort === cohort) connections.push(entry);
		}
		if (connections.length > 32) suppressed = true;
		const summary = {
			version: 1,
			cohort,
			suppressed,
			connections: suppressed ? [] : connections,
			updatedAt: now(),
		};
		try {
			writeFeedJSON(dir, `${cohort}.json`, summary, 16_384);
		} catch {
			writeFeedJSON(dir, `${cohort}.json`, {
				version: 1,
				cohort,
				suppressed: true,
				connections: [],
				updatedAt: now(),
			});
		}
		return !suppressed;
	}
	function boundedNames(path, max = MAX_CONNECTIONS) {
		let handle;
		const names = [];
		try {
			privateFeedPath(path, true);
			handle = opendirSync(path);
			for (let i = 0; i < max; i++) {
				const entry = handle.readSync();
				if (!entry) break;
				names.push(entry.name);
			}
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		} finally {
			handle?.closeSync();
		}
		return names;
	}
	function pruneExpired(limit) {
		return attempt(() => {
			const candidates = [
				...new Set(
					["state", "proofs", "roots", "cohorts"]
						.flatMap((name) =>
							boundedNames(directory(name)).map((file) => file.replace(/\.json$/, "")),
						)
						.filter((name) => COHORT.test(name)),
				),
			].sort();
			if (!candidates.length) return 0;
			const cursor = readFeedJSON(join(root, "gc.json"), 1024)?.cursor ?? 0;
			let removed = 0;
			for (let i = 0; i < Math.min(limit, candidates.length); i++) {
				const cohort = candidates[(cursor + i) % candidates.length];
				// Optional cleanup: a cohort held by a hook waits for the next sweep.
				feedLock(
					directory("state", true),
					() => {
						const state = load(cohort);
						const proofFile = join(directory("proofs"), `${cohort}.json`);
						const rawProof = readFeedJSON(proofFile, 4096);
						const dormantProof = state?.dormantHostedProof;
						const scopedProof = matchesProofScope(state, dormantProof ?? rawProof);
						const expired = Boolean(dormantProof) || rawProof?.expiresAt <= now();

						const roots = join(directory("roots"), cohort);
						for (const file of boundedNames(roots, 64)) {
							if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
							const record = readFeedJSON(join(roots, file), 4096);
							if (!record || record.lastSeen <= now() - TTL) {
								attempt(() => removeFeedFile(join(roots, file)));
								removed++;
							}
						}
						if (!state || state.updatedAt <= now() - TTL) {
							// Removing a stale state cannot revive its old revision: the next read mints a fresh UUID.
							removeFeedFile(proofFile);
							removeFeedFile(statePath(cohort));
							attempt(() => removeFeedFile(join(directory("cohorts"), `${cohort}.json`)));
							attempt(() => rmdirSync(roots));
							removed++;
						} else {
							if (scopedProof && expired && state.hostedWatches.length) {
								// Keep scope evidence outside the proof file and fence it before unlinking.
								state.dormantHostedProof = dormantProof ?? rawProof;
								for (const event of state.previewEvents) {
									if (event.hosted) noteHostedLoss(state, event);
								}
							} else delete state.dormantHostedProof;
							if (!scopedProof || expired) clearPreview(state);
							if (!scopedProof) {
								clearHosted(state);
								delete state.nativeSaves;
							}
							if (writeState(state, false) && expired && rawProof) {
								removeFeedFile(proofFile);
								removed++;
							}
						}
					},
					`${cohort}.lock`,
					now(),
				);
			}
			writeFeedJSON(
				ensureFeedRoot(options),
				"gc.json",
				{ cursor: (cursor + limit) % candidates.length },
				1024,
			);
			return removed;
		}, 0);
	}

	function saveMutation(input, operation, readOnly = false) {
		if (
			!COHORT.test(input.authorizationIdentity ?? "") ||
			!COHORT.test(input.revision ?? "") ||
			!authorized(input)
		)
			return false;
		return mutate(input.cohort, (state) => watchRecipient(state, input) && operation(state), {
			authorizationIdentity: input.authorizationIdentity,
			saveRevision: input.revision,
			readOnly,
		});
	}
	function registry(operation) {
		return attempt(() => lock(ensureFeedRoot(options), operation, "registry.lock") ?? false);
	}
	const api = {
		recordFeedConnection(connection) {
			if (
				!connection ||
				!UUID.test(connection.id ?? "") ||
				!COHORT.test(connection.cohort ?? "") ||
				!["codex", "claude-code"].includes(connection.client) ||
				!["pending", "initialized"].includes(connection.state) ||
				connection.signIn !== readFeedSignInGeneration(options) ||
				!safeId(connection.checkout)
			)
				return false;
			return registry(() => {
				const dir = directory("connections", true);
				// Suppress first: a crash cannot leave a summary hiding this new live connection.
				writeFeedJSON(directory("cohorts", true), `${connection.cohort}.json`, {
					version: 1,
					cohort: connection.cohort,
					suppressed: true,
					connections: [],
					updatedAt: now(),
				});
				const record = {
					version: 1,
					id: connection.id,
					...(typeof connection.hostInstance === "string" &&
						COHORT.test(connection.hostInstance) && { hostInstance: connection.hostInstance }),
					cohort: connection.cohort,
					client: connection.client,
					signIn: connection.signIn,
					checkout: connection.checkout,
					state: connection.state,
					name: typeof connection.name === "string" ? connection.name.slice(0, 128) : null,
					clientVersion:
						typeof connection.clientVersion === "string"
							? connection.clientVersion.slice(0, 64)
							: null,
					leaseExpiresAt: now() + LEASE,
				};
				writeFeedJSON(dir, `${connection.id}.json`, record, 2048);
				rebuild(connection.cohort);
				return true;
			});
		},
		renewFeedConnection(id) {
			if (!UUID.test(id ?? "")) return false;
			return registry(() => {
				const dir = directory("connections", true);
				const record = readFeedJSON(join(dir, `${id}.json`), 2048);
				if (
					!record ||
					record.state !== "initialized" ||
					record.signIn !== readFeedSignInGeneration(options)
				)
					return false;
				record.leaseExpiresAt = now() + LEASE;
				writeFeedJSON(dir, `${id}.json`, record, 2048);
				return rebuild(record.cohort);
			});
		},
		removeFeedConnection(id) {
			if (!UUID.test(id ?? "")) return false;
			return registry(() => {
				const file = join(directory("connections", true), `${id}.json`);
				const record = readFeedJSON(file, 2048);
				removeFeedFile(file);
				return record ? rebuild(record.cohort) : true;
			});
		},
		readCohort(cohort) {
			return COHORT.test(cohort ?? "")
				? readFeedJSON(join(directory("cohorts"), `${cohort}.json`))
				: null;
		},
		registerFeedRoot(input) {
			if (!COHORT.test(input.cohort ?? "") || !safeId(input.rootId) || !safeId(input.checkout))
				return false;
			return mutate(
				input.cohort,
				() => {
					const signIn = readFeedSignInGeneration(options),
						checkoutIdentity = feedCheckoutIdentity(input.checkout);
					if (!signIn || !checkoutIdentity) return false;
					const dir = ensureFeedDirectory(join(directory("roots", true), input.cohort));
					if (
						!existsSync(join(dir, `${feedHash(input.rootId)}.json`)) &&
						boundedNames(dir, 65).length >= 64
					)
						return false;
					writeFeedJSON(
						dir,
						`${feedHash(input.rootId)}.json`,
						{
							version: 1,
							cohort: input.cohort,
							rootId: input.rootId,
							checkout: input.checkout,
							checkoutIdentity,
							signIn,
							basis: input.basis === "exact" ? "exact" : "cohort",
							exactVersion:
								input.basis === "exact" && safeId(input.exactVersion)
									? input.exactVersion
									: "unknown",
							lastSeen: now(),
						},
						4096,
					);
					return true;
				},
				{ authorize: false },
			);
		},
		recordRecapBoundary(input) {
			if (!rootRecord(input) || !["parent", "unknown"].includes(input.actor)) return false;
			return mutate(
				input.cohort,
				(state, revision) => {
					noteFeedBoundary(state, input, now(), revision);
					return true;
				},
				{ capture: true, captureOnly: true },
			);
		},
		registerRecipient(input) {
			if (!safeId(input.agentId) || !safePaths(input.interests ?? [])) return false;
			return mutate(
				input.cohort,
				(state, revision) => {
					const key = recipientKey(input);
					let entry = state.recipients.find((item) => item.key === key);
					if (!entry) {
						if (state.recipients.length >= 64) return false;
						entry = {
							key,
							rootId: input.rootId,
							agentId: input.agentId,
							interests: [],
							claimed: [],
							pendingClaims: [],
							lastSeen: now(),
						};
						state.recipients.push(entry);
					}
					entry.proofIdentity = state.proofIdentity;
					entry.interests = boundedInterests([...entry.interests, ...(input.interests ?? [])]);
					// Unproven host identity on this boundary preserves prior membership without new authority.
					if (input.savePilot === true) registerSaveMember(state, input, now(), revision);
					else if (input.savePilot === false) withdrawSaveMember(state, input);
					if (input.recapBoundary)
						noteFeedBoundary(
							state,
							{
								...input.recapBoundary,
								rootId: input.rootId,
								agentId: input.agentId,
								actor: "worker",
							},
							now(),
							revision,
						);
					entry.lastSeen = now();
					return true;
				},
				{ capture: Boolean(input.recapBoundary || input.savePilot === true), root: input },
			);
		},
		recordNativeSave(input) {
			if (
				!Array.isArray(input.paths) ||
				!input.paths.length ||
				input.paths.length > 20 ||
				!input.paths.every(safeSavePath)
			)
				return false;
			return (
				saveMutation(
					input,
					(s) =>
						!containsCapability(s, input.paths) && appendNativeSave(s, input, now(), STATE_LIMIT),
				) === "stored"
			);
		},
		recordNativeSaveMiss(input) {
			return saveMutation(input, (s) => noteSaveDeadline(s, input));
		},
		drainNativeSaves(input) {
			const batch = saveMutation(input, (s) => drainSavePaths(s, input, STATE_LIMIT));
			return batch && typeof batch === "object" ? batch : null;
		},
		isNativeSaveClaimCurrent(input) {
			return saveMutation(input, (s) => currentSaveClaim(s, input), true);
		},
		releaseNativeSaveClaim(input) {
			return saveMutation(input, (s) => settleSaveClaim(s, input, false, now()));
		},
		markNativeSaveEmitted(input) {
			return saveMutation(input, (s) => settleSaveClaim(s, input, true, now()));
		},
		recordObservation(input) {
			if (!safeId(input.agentId) || !safePaths(input.paths) || !input.paths.length) return false;
			return mutate(
				input.cohort,
				(state) => {
					const entry = state.recipients.find((item) => item.key === recipientKey(input));
					if (!entry) return false;
					entry.interests = boundedInterests([...entry.interests, ...input.paths]);
					noteFeedObservation(state, input);
					if (input.savePilot === true) noteSaveFollowup(state, input, now(), STATE_LIMIT);
					entry.lastSeen = now();
					state.observations.push({
						id: randomUUID(),
						cohort: input.cohort,
						rootId: input.rootId,
						agentId: input.agentId,
						paths: [...new Set(input.paths)],
						kind: input.kind === "edit" ? "edit" : "read",
						createdAt: now(),
					});
					state.observations = state.observations.slice(-MAX_EVENTS);
					return true;
				},
				{ root: input },
			);
		},
		recordHostedModuleWatch(input) {
			if (
				!authorized(input) ||
				!isHostedFeedModule(input.module) ||
				!COHORT.test(input.authorizationIdentity ?? "")
			)
				return false;
			return mutate(
				input.cohort,
				(state) => {
					if (!watchRecipient(state, input) || containsCapability(state, input.module))
						return false;
					state.hostedScope = input.authorizationIdentity;
					const old = state.hostedWatches.find(
						(entry) =>
							entry.rootId === input.rootId &&
							entry.agentId === input.agentId &&
							entry.module === input.module,
					);
					state.hostedWatches = [
						...state.hostedWatches.filter((entry) => entry !== old),
						{
							id: old?.id ?? randomUUID(),
							rootId: input.rootId,
							agentId: input.agentId,
							module: input.module,
							seenAt: now(),
							checkedAt: old?.checkedAt ?? 0,
							baseline: old?.baseline ?? null,
							...(old?.missedNotice ? { missedNotice: old.missedNotice } : {}),
						},
					].slice(-MAX_MODULE_WATCHES);
					return true;
				},
				{ authorizationIdentity: input.authorizationIdentity },
			);
		},
		readHostedModuleWatches({ cohort, authorizationIdentity: expected }) {
			if (!COHORT.test(cohort ?? "")) return [];
			const state = load(cohort);
			if (!state || !expected || authorizationIdentity(cohort, state) !== expected) return [];
			return [
				...new Set(
					state.hostedWatches
						.filter((watch) => watchRecipient(state, watch))
						.sort((left, right) => left.checkedAt - right.checkedAt)
						.map(({ module }) => module),
				),
			].slice(0, 4);
		},
		retireHostedModuleNotices({ cohort, authorizationIdentity: expected }) {
			if (!COHORT.test(expected ?? "")) return false;
			return mutate(
				cohort,
				(state) => {
					retireHostedNotices(state);
					return true;
				},
				{ authorizationIdentity: expected },
			);
		},
		currentHostedModuleNoticeIds({ cohort, authorizationIdentity: expected, ids }) {
			if (
				!COHORT.test(cohort ?? "") ||
				!COHORT.test(expected ?? "") ||
				!Array.isArray(ids) ||
				!ids.length
			)
				return [];
			const state = load(cohort);
			if (!state?.hostedStamp) return [];
			const access = proof(cohort, state);
			if (!access || scopeKey(state.proofIdentity, state.revision) !== expected) return [];
			const requested = new Set(ids);
			return state.previewEvents
				.filter(
					(event) =>
						event.hosted &&
						requested.has(event.id) &&
						sameEpoch(event.epoch, access.epoch) &&
						event.createdAt > now() - PUBLISHED_TTL,
				)
				.map((event) => event.id);
		},
		applyHostedModulePublication({ cohort, authorizationIdentity: expected, publication }) {
			const digests = publicationDigests(publication);
			if (!digests || !COHORT.test(expected ?? "")) return false;
			const stamp = stampKey(publication);
			return mutate(
				cohort,
				(state) => {
					const current = state.hostedStamp;
					if (
						current &&
						(publication.generation < current.generation ||
							(publication.generation === current.generation &&
								Date.parse(publication.time) < Date.parse(current.time)))
					)
						return false;
					retireHostedNotices(state, stamp);
					state.hostedStamp = { stamp, generation: publication.generation, time: publication.time };
					state.hostedScope = expected;
					for (const watch of state.hostedWatches) {
						if (!watchRecipient(state, watch) || !digests.has(watch.module)) continue;
						const digest = digests.get(watch.module);
						const prior = watch.baseline;
						const advanced = prior && prior.stamp !== stamp;
						const incomplete = digest === null || prior?.digest === null;
						if (advanced && (incomplete || digest !== prior.digest)) {
							const summary = `Published default branch g${publication.generation}: ${watch.module} ${incomplete ? "needs a dependency recheck." : "dependencies changed."}`;
							const event = append(state, {
								cohort,
								rootId: watch.rootId,
								agentId: watch.agentId,
								hosted: watch.id,
								stamp,
								previewOnly: true,
								kind: incomplete ? "invalidation" : "fact",
								summary,
								references: [],
								provenance: { head: publication.commit },
								dedupeKey: feedHash(JSON.stringify([watch.id, stamp])),
							});
							if (!event) continue;
						}
						watch.checkedAt = now();
						// The latest sampled stamp and most recent complete digest advance independently.
						watch.baseline = { stamp, digest: digest ?? prior?.digest ?? null };
					}
					return true;
				},
				{ authorizationIdentity: expected },
			);
		},
		publishFinding(input) {
			if (!authorized(input)) return null;
			return (
				mutate(input.cohort, (state) => append(state, input), {
					authorizationIdentity: input.authorizationIdentity,
				}) || null
			);
		},
		publishOverlap(input) {
			const { head, fingerprint } = input.provenance ?? {};
			if (
				!safeId(input.agentId) ||
				!safeId(input.rootId) ||
				!UUID.test(input.observationId ?? "") ||
				!safePaths([input.path]) ||
				!COHORT.test(input.authorizationIdentity ?? "") ||
				typeof fingerprint !== "string" ||
				!COHORT.test(fingerprint) ||
				typeof head !== "string" ||
				!GIT_HEAD.test(head)
			)
				return "irrelevant";
			if (!authorized(input)) return "retry";
			return (
				mutate(
					input.cohort,
					(state) => {
						const observation = state.observations.find(
							(entry) => entry.id === input.observationId,
						);
						if (
							observation?.kind !== "read" ||
							observation.rootId !== input.rootId ||
							observation.agentId !== input.agentId ||
							!observation.paths.includes(input.path) ||
							!state.recipients.some(
								(entry) =>
									entry.rootId === input.rootId &&
									entry.agentId === input.agentId &&
									entry.proofIdentity === state.proofIdentity &&
									entry.interests.includes(input.path),
							) ||
							!state.recipients.some(
								(entry) =>
									entry.rootId === input.rootId &&
									entry.agentId !== input.agentId &&
									entry.proofIdentity === state.proofIdentity &&
									entry.interests.includes(input.path),
							)
						)
							return "irrelevant";
						return append(state, {
							cohort: input.cohort,
							rootId: input.rootId,
							agentId: input.agentId,
							previewOnly: true,
							kind: "fact",
							summary: "Sibling referenced this saved file.",
							references: [input.path],
							provenance: input.provenance,
							dedupeKey: feedHash(
								JSON.stringify(["saved-overlap", input.agentId, input.path, head, fingerprint]),
							),
						})
							? "published"
							: "irrelevant";
					},
					{ authorizationIdentity: input.authorizationIdentity },
				) || "retry"
			);
		},
		drainRecipient(input) {
			if (!safeId(input.agentId)) return null;
			return (
				mutate(
					input.cohort,
					// mutate verified `access` under this lock and rechecks it before writing.
					(state, _revision, access, identity) => {
						const entry = state.recipients.find((item) => item.key === recipientKey(input));
						if (!entry) return false;
						const claimed = new Set(entry.claimed);
						const preview = input.preview === true;
						const missed =
							preview && entry.proofIdentity === state.proofIdentity
								? state.hostedWatches.filter(
										(watch) =>
											watch.rootId === input.rootId &&
											watch.agentId === input.agentId &&
											(watch.missedNotice === true || UUID.test(watch.missedNotice ?? "")),
									)
								: [];
						const hostedGap = missed.length > 0;
						const previewClaimed = new Set(
							preview && Array.isArray(entry.previewClaimed) ? entry.previewClaimed : [],
						);
						const events = preview
							? [...state.events, ...state.previewEvents].sort((a, b) => a.sequence - b.sequence)
							: state.events;
						const candidates = events.filter(
							(event) =>
								event.rootId === input.rootId &&
								sameEpoch(event.epoch, access.epoch) &&
								!(event.previewOnly === true ? previewClaimed : claimed).has(event.id) &&
								(event.hosted
									? event.agentId === input.agentId && currentHostedWatch(state, event)
									: event.agentId !== input.agentId &&
										event.references.some((path) => entry.interests.includes(path))),
						);
						const gap =
							entry.pendingClaims.length > 0 ||
							(entry.seenEviction ?? 0) < (state.eviction ?? 0) ||
							(preview && (entry.seenPreviewEviction ?? 0) < (state.previewEviction ?? 0));
						const seedNeeded = entry.seeded !== true;
						const budget = Math.max(
							0,
							Math.min(input.maxChars ?? FEED_PACKET_BYTES, FEED_PACKET_BYTES) -
								(seedNeeded ? Math.max(0, input.seedChars ?? 0) : 0) -
								(gap || hostedGap ? Math.max(0, input.gapChars ?? 0) : 0),
						);
						const selected = [];
						let size = 0;
						for (const event of candidates) {
							const length = feedPayloadBytes(formatFeedEvent(event)) + 1;
							if (length > budget || size + length > budget) continue;
							selected.push(event);
							size += length;
						}
						const packetClaim = selected.length || seedNeeded || gap;
						const claimId = packetClaim || hostedGap ? randomUUID() : null;
						const hosted = [];
						noteFeedEvents(state, input.rootId, "claimed", selected);
						if (gap || hostedGap) noteFeedCounter(state, input.rootId, "gaps");
						// The transport has one current claim; a later drain replaces any outstanding packet.
						replaceFeedClaim(state, input, claimId, selected);
						for (const event of selected) {
							(event.previewOnly === true ? previewClaimed : claimed).add(event.id);
							if (event.hosted) hosted.push(event.id);
						}
						if (hosted.length) entry.pendingHostedNoticeIds = hosted;
						else delete entry.pendingHostedNoticeIds;
						entry.claimed = [...claimed].slice(-MAX_EVENTS);
						if (preview) {
							entry.previewClaimed = [...previewClaimed].slice(-MAX_PREVIEW_EVENTS);
							entry.seenPreviewEviction = state.previewEviction ?? 0;
							for (const watch of missed) watch.missedNotice = claimId;
						}
						entry.pendingClaims = packetClaim ? [claimId] : [];
						// Keep hosted-only gap claims out of the legacy packet claim lane.
						if (hostedGap && !packetClaim) entry.pendingHostedGapClaim = claimId;
						else delete entry.pendingHostedGapClaim;
						entry.pendingAuthorization = identity;
						entry.seenEviction = state.eviction ?? 0;
						entry.lastSeen = now();
						return {
							events: selected,
							gap,
							hostedGap,
							claimId,
							seedNeeded,
							authorizationIdentity: identity,
						};
					},
					{ root: input },
				) || null
			);
		},
		markEmitted(input) {
			if (!safeId(input.agentId) || !UUID.test(input.claimId ?? "")) return false;
			return mutate(
				input.cohort,
				(state, _revision, _access, identity) => {
					const entry = state.recipients.find((item) => item.key === recipientKey(input));
					if (
						!entry ||
						(!entry.pendingClaims.includes(input.claimId) &&
							entry.pendingHostedGapClaim !== input.claimId) ||
						entry.pendingAuthorization !== identity
					)
						return false;
					const pending = pendingFeedClaim(state, input);
					const ids = input.renderedEventIds;
					if (ids !== undefined && !validEventIds(ids)) return false;
					if (!validEventIds(pending)) {
						// A previous launcher can create a valid transport claim without recording its rows.
						// Acknowledge that packet but never infer per-event credit from caller-supplied IDs.
						markFeedRecapPartial(state, input.rootId);
					} else if (ids !== undefined) {
						if (!ids.every((id) => pending.includes(id))) return false;
						const requested = new Set(ids);
						const rendered = [...state.events, ...state.previewEvents].filter(
							(e) => e.rootId === input.rootId && requested.has(e.id),
						);
						if (rendered.length !== ids.length) markFeedRecapPartial(state, input.rootId);
						noteFeedHandoff(state, input, rendered);
					} else if (pending.length) markFeedRecapPartial(state, input.rootId);
					replaceFeedClaim(state, input, null, []);
					entry.pendingClaims = entry.pendingClaims.filter((id) => id !== input.claimId);
					delete entry.pendingHostedGapClaim;
					// A claim can contain notices that the hook subsequently filters out.
					if (Array.isArray(entry.pendingHostedNoticeIds) && Array.isArray(input.hostedNoticeIds)) {
						const emitted = entry.pendingHostedNoticeIds.filter((id) =>
							input.hostedNoticeIds.includes(id),
						);
						if (emitted.length) {
							const prior = Array.isArray(entry.emittedHostedNoticeIds)
								? entry.emittedHostedNoticeIds
								: [];
							entry.emittedHostedNoticeIds = [...new Set([...prior, ...emitted])].slice(
								-MAX_PREVIEW_EVENTS,
							);
						}
					}
					delete entry.pendingHostedNoticeIds;
					if (input.hostedGap === true)
						for (const watch of state.hostedWatches) {
							if (
								watch.rootId === input.rootId &&
								watch.agentId === input.agentId &&
								watch.missedNotice === input.claimId
							)
								delete watch.missedNotice;
						}
					entry.emitted = (entry.emitted ?? 0) + 1;
					entry.seeded = true;
					return true;
				},
				{ authorizationIdentity: input.authorizationIdentity, root: input },
			);
		},
		readScopeRevision({ cohort }) {
			return mutate(cohort, (state) => state.revision, { authorize: false }) || null;
		},
		currentAuthorizationIdentity({ cohort }) {
			return authorizationIdentity(cohort);
		},
		putAccessProof({ cohort, proof: value, expectedRevision }) {
			if (
				!COHORT.test(cohort ?? "") ||
				!value ||
				value.signIn !== readFeedSignInGeneration(options) ||
				feedServerOrigin(value.issuer) !== value.issuer ||
				value.issuer !== marker()?.server ||
				!COHORT.test(value.checkoutIdentity ?? "") ||
				feedCheckoutIdentity(value.checkout) !== value.checkoutIdentity
			)
				return false;
			return mutate(
				cohort,
				(state) => {
					if (
						value.signIn !== readFeedSignInGeneration(options) ||
						feedCheckoutIdentity(value.checkout) !== value.checkoutIdentity
					)
						return false;
					const identity = proofKey(value);
					if (state.proofIdentity !== identity) {
						state.events = [];
						delete state.recap;
						delete state.nativeSaves;
						clearPreview(state);
						clearHosted(state);
						state.observations = [];
						state.receipts = [];
						state.producer = {};
						state.revision = randomUUID();
						for (const recipient of state.recipients) {
							recipient.seeded = false;
							delete recipient.recapClaim;
							recipient.claimed = [];
							recipient.pendingClaims = [];
							recipient.capability = null;
							recipient.proofIdentity = identity;
						}
					}
					state.proofIdentity = identity;
					delete state.dormantHostedProof;
					const stored = {
						...value,
						scopeRevision: state.revision,
						recapRevision: readFeedHeadIdentity(value.checkout),
					};
					if (state.nativeSaves && state.nativeSaves.revision !== stored.recapRevision)
						delete state.nativeSaves;
					writeFeedJSON(directory("proofs", true), `${cohort}.json`, stored, 4096);
					if (!proof(cohort, state)) {
						removeFeedFile(join(directory("proofs"), `${cohort}.json`));
						return false;
					}
					return true;
				},
				{ authorize: false, expectedRevision },
			);
		},
		readAccessProof({ cohort }) {
			return proof(cohort);
		},
		readObservations({ cohort }) {
			const access = proof(cohort);
			const state = access && load(cohort);
			return state && state.proofIdentity === proofKey(access) ? state.observations : [];
		},
		acknowledgeObservations({ cohort, ids, authorizationIdentity: expectedIdentity }) {
			if (!proof(cohort) || !Array.isArray(ids)) return false;
			const completed = new Set(ids);
			return mutate(
				cohort,
				(state) => {
					state.observations = state.observations.filter((entry) => !completed.has(entry.id));
					return true;
				},
				{ authorizationIdentity: expectedIdentity },
			);
		},
		readProducerState({ cohort }) {
			if (!COHORT.test(cohort ?? "")) return null;
			const state = readScope(cohort);
			return state && proof(cohort, state) ? state.producer : null;
		},
		currentScope({ cohort }) {
			if (!COHORT.test(cohort ?? "")) return null;
			const state = readScope(cohort);
			const access = state && proof(cohort, state);
			return access
				? {
						authorizationIdentity: scopeKey(proofKey(access), access.scopeRevision),
						producer: state.producer,
					}
				: null;
		},
		updateProducerState({ cohort, state: value, signIn, authorizationIdentity: expectedIdentity }) {
			if (
				!proof(cohort) ||
				signIn !== readFeedSignInGeneration(options) ||
				feedPayloadBytes(JSON.stringify(value)) > 65_536
			)
				return false;
			return mutate(
				cohort,
				(state) => {
					state.producer = value;
					return true;
				},
				{ authorizationIdentity: expectedIdentity },
			);
		},
		recipientCapability(input) {
			if (!safeId(input.agentId)) return null;
			return (
				mutate(
					input.cohort,
					(state) => {
						const entry = state.recipients.find((item) => item.key === recipientKey(input));
						if (!entry || entry.proofIdentity !== state.proofIdentity) return false;
						entry.capability ??= randomUUID();
						return entry.capability;
					},
					{ root: input },
				) || null
			);
		},
		createShareReceipt({ cohort, recipientToken, finding }) {
			if (!UUID.test(recipientToken ?? "") || shareFindingRefusal(finding)) return null;
			return (
				mutate(cohort, (state) => {
					const recipient = state.recipients.find(
						(item) =>
							item.capability === recipientToken && item.proofIdentity === state.proofIdentity,
					);
					if (
						!recipient ||
						!authorized({ cohort, ...recipient }) ||
						containsCapability(state, finding)
					)
						return false;
					const clean = {
						kind: finding.kind,
						summary: finding.summary,
						references: [...finding.references],
					};
					if (clean.summary.includes(recipientToken)) return false;
					const receiptId = randomUUID();
					state.receipts.push({
						receiptId,
						finding: clean,
						rootId: recipient.rootId,
						agentId: recipient.agentId,
						recipientToken,
						proofIdentity: state.proofIdentity,
						expiresAt: Math.min(now() + 60_000, proof(cohort, state).expiresAt),
					});
					state.receipts = state.receipts.slice(-64);
					noteFeedCounter(state, recipient.rootId, "acceptedShares");
					return receiptId;
				}) || null
			);
		},
		consumeShareReceipt(input) {
			if (!authorized(input) || !UUID.test(input.receiptId ?? "")) return null;
			return (
				mutate(input.cohort, (state) => {
					const recipient = state.recipients.find((item) => item.key === recipientKey(input));
					const index = state.receipts.findIndex(
						(entry) =>
							entry.receiptId === input.receiptId &&
							entry.rootId === input.rootId &&
							entry.agentId === input.agentId &&
							entry.recipientToken === recipient?.capability &&
							entry.expiresAt > now() &&
							entry.proofIdentity === state.proofIdentity,
					);
					if (index < 0) return false;
					const [receipt] = state.receipts.splice(index, 1);
					// The author named these paths, so a sibling's report on them is relevant to it,
					// even when it only read them through a command the hook does not observe.
					recipient.interests = boundedInterests([
						...recipient.interests,
						...receipt.finding.references,
					]);
					const event = append(state, { ...receipt.finding, ...input });
					if (event) noteFeedCounter(state, input.rootId, "publishedShares");
					return event;
				}) || null
			);
		},
		clearFeedScope(input = {}) {
			if (input.cohort) {
				if (!COHORT.test(input.cohort)) return false;
				return attempt(
					() =>
						lock(
							directory("state", true),
							() => {
								const current = load(input.cohort);
								if (input.expectedRevision && current?.revision !== input.expectedRevision)
									return false;
								if (
									input.authorizationIdentity &&
									authorizationIdentity(input.cohort, current) !== input.authorizationIdentity
								)
									return false;
								const state = { ...blank(input.cohort), updatedAt: now() };
								// Publish the fence first. Even an unlink failure cannot leave an old proof usable.
								writeState(state);
								removeFeedFile(join(directory("proofs"), `${input.cohort}.json`));
								return true;
							},
							`${input.cohort}.lock`,
						) ?? false,
				);
			}
			return attempt(() => {
				const names = boundedNames(directory("state"));
				let cleared = true;
				for (const file of names) {
					if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
					const cohort = file.slice(0, -5);
					const access =
						readFeedJSON(join(directory("proofs"), file), 4096) ??
						(input.signIn ? load(cohort)?.dormantHostedProof : null);
					if (input.signIn && access?.signIn !== input.signIn) continue;
					cleared = api.clearFeedScope({ cohort }) && cleared;
				}
				return cleared;
			});
		},
		suppressCohort({ cohort }) {
			if (!COHORT.test(cohort ?? "")) return false;
			return attempt(() => {
				writeFeedJSON(
					ensureFeedRoot(options),
					`registry-failure-${cohort}.json`,
					{ until: now() + LEASE },
					1024,
				);
				return true;
			});
		},
		pruneExpired({ limit = 32 } = {}) {
			return pruneExpired(Math.min(Math.max(limit, 1), 64));
		},
	};
	return api;
}
