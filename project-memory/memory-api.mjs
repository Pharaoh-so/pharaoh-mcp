import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	memoryClientRoot,
	PROJECT_MEMORY_ORIGIN,
	projectMemorySession,
	readPrivateMemoryCredentials,
} from "./client-settings.mjs";
import { memorySwitch, recordMemoryLock } from "./graph-cues.mjs";
import {
	atomicWrite,
	diagnosticEventForEgress,
	memoryEgressDecision,
	REPO,
	updateLocalState,
} from "./local.mjs";

export { PROJECT_MEMORY_ORIGIN, tryCredentialLock } from "./client-settings.mjs";

const READY_TIMEOUT_MS = 1_200;
const REQUEST_TIMEOUT_MS = 12_000;
const BUILD = new URL("runtime/refresh.js", import.meta.url);
// Pharaoh's hybrid-only transport, loaded by its place like the refresh helper: the
// installed bundle keeps it in runtime/ beside refresh.js; setup runs this file
// from the package, where runtime/ is one directory up.
const TRANSPORT = new URL(
	basename(dirname(fileURLToPath(import.meta.url))) === "project-memory"
		? "../runtime/pharaoh-tls.mjs"
		: "runtime/pharaoh-tls.mjs",
	import.meta.url,
);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const HANDOFF_ID = /^[A-Za-z0-9_-]{32}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const STATUS = new Set(["candidate", "approved", "superseded", "retracted", "archived"]);
const UNCONFIRMED_CAPTURE =
	"Pharaoh did not confirm whether this capture was saved. Check the project memory inspector before retrying.";
const UNAVAILABLE = "Pharaoh project memory is temporarily unavailable.";
const PAYLOAD_REJECTED =
	"Pharaoh rejected the memory payload. Check its shape, size, and sensitive content.";
/** Both work with Memory off, so their answers say nothing about the person's switch. */
const WITHOUT_MEMORY = new Set(["forget", "diagnostics/control"]);
/** Refusals by HTTP status: the message, and the status a caller can act on. All are rejections. */
const REFUSALS = new Map([
	// The shared credential file can now name a different OAuth session. Do
	// not reuse an already prepared operation under newly loaded credentials.
	[401, ["Pharaoh rejected this sign-in. Reconnect before trying again.", 401]],
	[404, ["Project memory is unavailable for this repository or account.", 404]],
	[400, [PAYLOAD_REJECTED]],
	[413, [PAYLOAD_REJECTED]],
	[
		409,
		[
			"Pharaoh could not save this candidate because the operation conflicts or the project log is full.",
		],
	],
	[429, ["Pharaoh project memory reached its request limit.", 429]],
]);

export class PilotError extends Error {
	constructor(message, rejected = false, status = undefined) {
		super(message);
		this.rejected = rejected;
		/** The HTTP status Pharaoh answered, when it answered. */
		this.status = status;
	}
}

/** The live authority endpoint explicitly denied this repository scope. */
export class HandoffAuthorityRevoked extends PilotError {
	constructor() {
		super("Pharaoh Handoff access is revoked for this repository scope.", true, 404);
		this.name = "HandoffAuthorityRevoked";
	}
}

/** Local capacity alone deferred an optional publication. No request was sent. */
export class HandoffPublicationDeferred extends Error {}

async function responseJson(response) {
	if (!response.body) throw new PilotError("Pharaoh returned an incomplete response.");
	const chunks = [];
	let bytes = 0;
	for await (const chunk of response.body) {
		bytes += chunk.length;
		if (bytes > 32_768) throw new PilotError("Pharaoh returned an oversized response.");
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** What a 403 says of the person's switch. It's checked before the plan, so a plan's lock means on. */
const switchedOff = (body) => (body?.error === "locked" ? body.reason === "memory_off" : undefined);

/** For a caller that shows no refusal: true for Memory off, false for on, undefined for neither. */
export async function refusedMemoryOff(response) {
	if (response.status === 403) return switchedOff(await responseJson(response).catch(() => null));
	await response.body?.cancel();
}

/** A request's own time limit, ended early when its caller stops. */
export function requestSignal(timeoutMs, signal) {
	const timeout = AbortSignal.timeout(timeoutMs);
	return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/** fetch over Pharaoh's hybrid-only TLS (runtime/pharaoh-tls.mjs). */
async function pharaohFetch(url, init) {
	const { pharaohFetch: send } = await import(TRANSPORT.href);
	return send(url, init);
}

export async function refreshHelper() {
	try {
		const helper = await import(BUILD.href);
		if (typeof helper.originBoundRefresh === "function") return helper;
	} catch {
		// Missing or incomplete build.
	}
	throw new PilotError(
		"The installed project memory bundle has no compatible refresh helper. Rerun normal Pharaoh setup.",
	);
}

/** Check only mapping metadata using the current device session. Normal proxy
 * startup handles token refresh; the prompt hook never waits on a refresh lock. */
export async function requestMemoryReadiness(
	repo,
	credentials,
	deadline = Infinity,
	clientName,
	metadata = false,
	home,
	limit = READY_TIMEOUT_MS,
	signal,
) {
	const expiresAt = Date.parse(credentials?.expires_at);
	if (typeof credentials?.access_token !== "string" || !(expiresAt > Date.now())) return;
	const timeout = Math.min(limit, Math.floor(deadline - performance.now()));
	if (timeout < 1) return;
	try {
		if (new URL(credentials.sse_url).origin !== PROJECT_MEMORY_ORIGIN) return;
		const heard = memorySwitch(credentials, home);
		const response = await pharaohFetch(`${PROJECT_MEMORY_ORIGIN}/api/project-memory/readiness`, {
			method: "POST",
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${credentials.access_token}`,
			},
			body: JSON.stringify({ repo, ...(clientName && { clientName }) }),
			signal: requestSignal(timeout, signal),
		});
		if (!response.ok) {
			heard(await refusedMemoryOff(response));
			return;
		}
		const result = await responseJson(response);
		heard(false);
		return metadata ? result : result?.revision;
	} catch {
		// Pending, denied, unavailable and timed-out lookups leave hooks dormant.
	}
}

/** Server policy is independent of local consent; absent policy never enables collection. */
export async function requestMemoryPolicy(
	repo,
	credentials,
	deadline = Infinity,
	clientName,
	home,
) {
	const result = await requestMemoryReadiness(repo, credentials, deadline, clientName, true, home);
	const policy = result?.diagnosticsPolicy;
	if (!policy || typeof policy !== "object") return;
	if (!clientName) return policy;
	const control = result?.diagnosticsControl;
	return {
		...policy,
		generation: control?.enabled === true ? control.generation : undefined,
		control,
	};
}

/** Verify the current actor and owning plan using only the repository slug. */
export async function requestHandoffAuthority(
	repo,
	credentials,
	{
		server = PROJECT_MEMORY_ORIGIN,
		fetcher = pharaohFetch,
		timeoutMs = REQUEST_TIMEOUT_MS,
		background,
		home,
		canSend,
		rateClock,
		launchId,
		recovery,
		patience,
		// For a caller that sends outside the shared request window.
		denialHome = home,
		signal,
	} = {},
) {
	const origin = authenticatedHandoffOrigin(repo, credentials, server);
	const operation = "handoff/authority";
	const response = await send(
		fetcher,
		operation,
		{ repo },
		credentials,
		timeoutMs,
		origin,
		background,
		{ home, canSend, rateClock, launchId, recovery, patience, signal },
	);
	if (!response.ok) throw await handoffRefusal(response, operation, denialHome);
	const result = await responseJson(response).catch(() => null);
	const scope = handoffScope(result);
	if (!scope || typeof result.canOpen !== "boolean")
		throw new PilotError("Pharaoh returned an incomplete Handoff authorization.");
	return { ...scope, canOpen: result.canOpen };
}

function handoffScope(value) {
	const { actor, tenantId, installationId, githubRepoId, repoAccessEpoch } = value ?? {};
	if (
		![actor, installationId, githubRepoId, repoAccessEpoch].every(
			(id) => Number.isSafeInteger(id) && id > 0,
		) ||
		typeof tenantId !== "string" ||
		!tenantId.length ||
		tenantId.length > 256
	)
		return;
	return { actor, tenantId, installationId, githubRepoId, repoAccessEpoch };
}

function authenticatedHandoffOrigin(repo, credentials, server) {
	if (typeof repo !== "string" || !REPO.test(repo))
		throw new PilotError("Invalid Handoff repository.", true, 400);
	const origin = handoffOrigin(server, credentials?.sse_url);
	if (
		!origin ||
		typeof credentials?.access_token !== "string" ||
		!credentials.access_token ||
		!(Date.parse(credentials.expires_at) > Date.now())
	)
		throw new PilotError("A current Pharaoh sign-in is required for Handoff.", true, 401);
	return origin;
}

function validateTaskIds(ids) {
	if (
		!Array.isArray(ids) ||
		ids.length > 16 ||
		Array.from(ids).some((id) => typeof id !== "string" || !HANDOFF_ID.test(id)) ||
		new Set(ids).size !== ids.length
	)
		throw new PilotError("Invalid Handoff task identifiers.", true, 400);
	return [...ids];
}

async function requestHandoffMetadata(
	operation,
	repo,
	authority,
	metadata,
	credentials,
	{
		server = PROJECT_MEMORY_ORIGIN,
		fetcher,
		timeoutMs = READY_TIMEOUT_MS,
		canSend,
		background,
		home,
		rateClock,
		launchId,
		recovery,
	} = {},
) {
	const operationEnd = recovery && performance.now() + timeoutMs;
	const scope = handoffScope(authority);
	if (!scope) throw new PilotError("Invalid Handoff authority.", true, 400);
	const transport = fetcher ?? (await import(TRANSPORT.href)).pharaohFetch;
	const origin = authenticatedHandoffOrigin(repo, credentials, server);
	// Recheck the native turn, consent and physical checkout after loading TLS,
	// directly before sending this fixed metadata envelope.
	if (canSend?.() !== true) throw new PilotError("Handoff no longer has a current scope.", true);
	const response = await send(
		transport,
		operation,
		{ repo, scope, ...metadata },
		credentials,
		timeoutMs,
		origin,
		background,
		{ home, canSend, rateClock, launchId, recovery, operationEnd },
	);
	if (!response.ok) throw await handoffRefusal(response, operation, home);
	return responseJson(response);
}

function isSha256Hex(value) {
	return typeof value === "string" && SHA256_HEX.test(value);
}

function parseHandoffReceipt(value) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== 2 ||
		!Object.hasOwn(value, "expiresAt") ||
		!Object.hasOwn(value, "mac")
	)
		throw new PilotError("Invalid Handoff receipt.");
	const { expiresAt, mac } = value;
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || !isSha256Hex(mac))
		throw new PilotError("Invalid Handoff receipt.");
	return { expiresAt, mac };
}

/** Null asks for a new receipt. Verification must confirm the original receipt without extending it. */
export async function requestHandoffReceipt(
	repo,
	authority,
	digest,
	receiptOrNull,
	credentials,
	options,
) {
	if (!isSha256Hex(digest)) throw new PilotError("Invalid Handoff digest.", true, 400);
	const receipt = receiptOrNull === null ? null : parseHandoffReceipt(receiptOrNull);
	const result = parseHandoffReceipt(
		await requestHandoffMetadata(
			"handoff/authority",
			repo,
			authority,
			{ digest, receipt },
			credentials,
			options,
		),
	);
	if (receipt && (result.expiresAt !== receipt.expiresAt || result.mac !== receipt.mac))
		throw new PilotError("Pharaoh returned a different Handoff receipt.");
	return result;
}

/** Send an opaque installation manifest. No checkpoint, paths or transcript are accepted. */
export async function requestHandoffMirror(repo, authority, manifest, credentials, options) {
	const { installationRef, sequence, taskIds } = manifest ?? {};
	if (
		typeof installationRef !== "string" ||
		!HANDOFF_ID.test(installationRef) ||
		!Number.isSafeInteger(sequence) ||
		sequence < 1
	)
		throw new PilotError("Invalid Handoff mirror manifest.", true, 400);
	const { status } =
		(await requestHandoffMetadata(
			"handoff/mirror",
			repo,
			authority,
			{ installationRef, sequence, taskIds: validateTaskIds(taskIds) },
			credentials,
			options,
		)) ?? {};
	if (!["mirrored", "unchanged", "stale"].includes(status))
		throw new PilotError("Pharaoh returned an incomplete Handoff mirror result.");
	return { status };
}

/** Count hosted task IDs and their overlap with the current local view. */
export async function requestHandoffCount(repo, authority, taskIds, credentials, options) {
	const localTaskIds = validateTaskIds(taskIds);
	const { count, overlap } =
		(await requestHandoffMetadata(
			"handoff/count",
			repo,
			authority,
			{ localTaskIds },
			credentials,
			options,
		)) ?? {};
	if (
		!Number.isSafeInteger(count) ||
		count < 0 ||
		!Number.isSafeInteger(overlap) ||
		overlap < 0 ||
		overlap > Math.min(count, localTaskIds.length)
	)
		throw new PilotError("Pharaoh returned an incomplete Handoff count.");
	return { count, overlap };
}

function handoffOrigin(server, sseUrl) {
	try {
		const configured = new URL(server);
		const signedIn = new URL(sseUrl);
		if (configured.username || configured.password || signedIn.username || signedIn.password)
			return;
		if (configured.origin !== signedIn.origin) return;
		const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(configured.hostname);
		if (
			configured.origin === PROJECT_MEMORY_ORIGIN ||
			(loopback && ["http:", "https:"].includes(configured.protocol))
		)
			return configured.origin;
	} catch {
		// Invalid or out-of-scope credentials cannot authorize a request.
	}
}

function diagnosticResponseFields(result) {
	return {
		...(result?.recallId === null ||
		(typeof result?.recallId === "string" && UUID.test(result.recallId))
			? { recallId: result.recallId }
			: {}),
		...(typeof result?.collection === "string" && { collection: result.collection }),
		...(result?.feedbackRequest &&
			typeof result.feedbackRequest === "object" && { feedbackRequest: result.feedbackRequest }),
	};
}

export function requireMemoryEgress(binding, operation, options) {
	if (memoryEgressDecision(binding, operation, options) === "blocked") {
		throw new PilotError(
			"Project Memory is paused for this conversation's local worktree context.",
			true,
		);
	}
}

/** Send one project memory operation and return Pharaoh's answer once it has the operation's shape. */
export async function requestMemory(
	operation,
	payload,
	{
		fetcher = pharaohFetch,
		helper,
		credentials,
		client,
		binding,
		guard,
		home,
		timeoutMs = REQUEST_TIMEOUT_MS,
	} = {},
) {
	if (
		![
			"recall",
			"anchored",
			"capture",
			"forget",
			"expand",
			"diagnostics",
			"diagnostics/control",
			"feedback",
		].includes(operation)
	)
		throw new PilotError("Unknown memory request.");
	const privacy = { home };
	const anchored = operation === "anchored" && guard;
	const deadline = anchored ? performance.now() + timeoutMs : undefined;
	requireMemoryEgress(binding, operation, privacy);
	const session = await signedIn(credentials, helper);
	payload = await withClientDiagnostics(operation, payload, client, home);
	requireMemoryEgress(binding, operation, privacy);
	if (operation === "diagnostics") {
		payload = diagnosticsForEgress(payload, privacy);
		if (!payload) return { acceptedEventIds: [], rejectedEventIds: [] };
	}
	let dispatched;
	let heard;
	const dispatch = (transport, current) => {
		const remaining = anchored ? Math.floor(deadline - performance.now()) : timeoutMs;
		if (anchored && remaining < 1) throw new PilotError(UNAVAILABLE);
		dispatched = projectMemorySession(current);
		if (!WITHOUT_MEMORY.has(operation)) heard = memorySwitch(current, home);
		return send(transport, operation, payload, current, remaining);
	};
	let response;
	if (guard) {
		// Resolve all async dependencies before the final check. send() invokes the
		// transport synchronously and the locks release before awaiting its result.
		const { withCaptureLocks } = await import("./preferences.mjs");
		const transport =
			fetcher === pharaohFetch ? (await import(TRANSPORT.href)).pharaohFetch : fetcher;
		response = await withCaptureLocks(
			home,
			() => {
				const current = readPrivateMemoryCredentials(home);
				if (!current)
					throw new PilotError("The previous Pharaoh sign-in is unavailable.", true, 401);
				if (!(Date.parse(current.expires_at) > Date.now())) throw new PilotError(UNAVAILABLE);
				requireMemoryEgress(binding, operation, privacy);
				guard(current);
				return dispatch(transport, current);
			},
			anchored ? Math.min(500, Math.max(0, deadline - performance.now())) : undefined,
		);
	} else {
		response = await dispatch(fetcher, session);
	}
	if (!response.ok) {
		const error = await refusal(response, operation);
		heard?.(error.memoryOff);
		if (error.status === 403 && ["recall", "expand", "anchored"].includes(operation))
			recordMemoryLock(error, {
				repo: payload.repo,
				session: dispatched,
				directory: memoryClientRoot(home),
			});
		throw error;
	}
	const result = await answer(response, operation);
	heard?.(false);
	return checkedAnswer(operation, payload, result, () =>
		memoryEgressDecision(binding, operation, privacy),
	);
}

async function signedIn(credentials, helper) {
	// Capture supplies its session snapshot so dispatch cannot adopt a different sign-in.
	if (!credentials) {
		const { originBoundRefresh } = helper ?? (await refreshHelper());
		const outcome = await originBoundRefresh(PROJECT_MEMORY_ORIGIN).load();
		if (outcome?.ok) credentials = outcome.creds;
	}
	if (!credentials)
		throw new PilotError(
			"Connect to Pharaoh with its device sign-in, or retry if sign-in is temporarily unavailable.",
		);
	return credentials;
}

async function withClientDiagnostics(operation, payload, client, home) {
	if (!["recall", "expand", "capture"].includes(operation) || !(client || payload.client))
		return payload;
	const { memoryDiagnosticsForClient } = await import("./preferences.mjs");
	const diagnostic = memoryDiagnosticsForClient({ name: client ?? payload.client }, home);
	if (!diagnostic && !payload.diagnostics) return payload;
	const claimed = payload.diagnostics;
	const baseline = Object.fromEntries(
		["taskSummary", "intendedNextAction", "turnRef", "sessionRef", "recallId"].flatMap((key) =>
			claimed?.[key] === undefined ? [] : [[key, claimed[key]]],
		),
	);
	return { ...payload, diagnostics: { ...baseline, ...diagnostic } };
}

function diagnosticsForEgress(payload, privacy) {
	const events = (Array.isArray(payload.events) ? payload.events : []).flatMap((event) => {
		const safe = diagnosticEventForEgress(payload.client, event, privacy);
		return safe ? [safe] : [];
	});
	return events.length ? { ...payload, events } : null;
}

// GitHub authorization (src/github/app.ts) counts both priorities against
// the same tenant and installation window. The last four checks are explicit.
const WINDOW_MS = 60_000;
const BACKGROUND = 24;
const EXPLICIT = 28;
const BUSY_MS = 15;
// How long to wait for another hook on this computer to finish its own local update.
const BUSY_LIMIT_MS = 3_000;
// How long one hook sits out the pause after a refusal. The first pause is a second, so a brief
// refusal still recovers, and an outage never holds an edit for the longer pauses after it.
export const REFUSAL_PATIENCE_MS = 1_000;

// The scheduling reference is derived locally by the verified supervisor or
// bound hook. A reservation controls timing only. It never grants access.
function consumer(launchId) {
	if (typeof launchId === "string" && launchId)
		return createHash("sha256").update(launchId).digest("hex");
}

function windowState({ home, rateClock }, change, { readOnly, observation, canDebit } = {}) {
	let snapshot;
	const saved = updateLocalState(
		memoryClientRoot(home),
		"request-window.json",
		(before) => {
			// Refuse without rewriting even an expired hold or leasing a probe.
			if (canDebit && !canDebit()) throw new PilotError(UNAVAILABLE, true);
			const now = rateClock?.() ?? Date.now();
			const recent = (values = []) => values.filter((at) => at > now - WINDOW_MS);
			// Keep earlier releases' timestamps, including explicit traffic.
			const state = {
				all: recent(before?.all),
				automatic: recent(before?.automatic),
				hold: before?.hold?.until > now ? before.hold : undefined,
				cooldown: before?.cooldown,
			};
			const context = change(state, now);
			// Waiting for capacity also leaves the recovered window byte-for-byte intact.
			if (!readOnly && !(canDebit && context > 0)) return { state, context };
			snapshot = context;
		},
		Date.now(),
		observation,
	);
	return snapshot ?? saved;
}

function slotDelay(state, now, owner, count, background) {
	const { hold, cooldown } = state;
	const calls = state.all.toSorted((a, b) => a - b);
	const availableAt = (limit) => {
		if (count > limit) return Infinity;
		const excess = calls.length + count - limit;
		return excess > 0 ? calls[excess - 1] + WINDOW_MS : 0;
	};
	let capacity = availableAt(background ? BACKGROUND : EXPLICIT);
	if (hold && hold.owner !== owner) {
		// Even an explicit request could push a protected background receipt
		// over its limit. Use spare slots now or the ordinary limit after expiry.
		capacity = Math.min(availableAt(BACKGROUND - hold.remaining), Math.max(hold.until, capacity));
	}
	return Math.max(0, Math.max(capacity, cooldown?.until ?? 0, cooldown?.probeUntil ?? 0) - now);
}

/** Inspect remaining capacity without consuming a request or a probe. */
export function handoffWindowDelay(pacing, count = 1, background = true) {
	const owner = consumer(pacing.launchId);
	return (
		windowState(pacing, (state, now) => slotDelay(state, now, owner, count, background), {
			readOnly: true,
		}) ?? BUSY_MS
	);
}

/** One batch launch at a time. Top up the same holder without double counting. */
export function reserveHandoffLaunch(pacing, launchId, count) {
	const owner = consumer(launchId);
	if (!owner || !Number.isSafeInteger(count) || count < 1 || count > BACKGROUND) return false;
	return (
		windowState(pacing, (state, now) => {
			if (state.hold && state.hold.owner !== owner) return false;
			if (slotDelay(state, now, owner, count, true)) return false;
			state.hold = {
				owner,
				remaining: Math.max(count, state.hold?.remaining ?? 0),
				until: now + 65_000,
			};
			return true;
		}) === true
	);
}

export function releaseHandoffLaunch(pacing, launchId) {
	const owner = consumer(launchId);
	windowState(pacing, (state) => {
		if (owner && state.hold?.owner === owner) delete state.hold;
	});
}

function handoffDelay(pacing, background, observation, canDebit) {
	const owner = consumer(pacing.launchId);
	return windowState(
		pacing,
		(state, now) => {
			const wait = slotDelay(state, now, owner, 1, background);
			if (pacing.patience) {
				// A full window isn't a refusal. It keeps its own rules below.
				const { until = 0, probeUntil = 0 } = state.cooldown ?? {};
				const pause = until - now;
				if (pause > 0) {
					const at = performance.now();
					pacing.patience.end ??= at + REFUSAL_PATIENCE_MS;
					if (at + pause > pacing.patience.end) throw tooBusy(pause);
				} else if (probeUntil > now) {
					// Another hook is finding out whether Pharaoh is back. Its answer decides this one, so
					// look again soon, as for a window it holds, instead of sleeping through its lease.
					return undefined;
				}
			}
			if (wait) return wait;
			// Never reserve a slot. Check the cost of this call plus the final
			// evidence check against the same snapshot, then charge only this call.
			if (pacing.recovery?.optional && slotDelay(state, now, owner, 2, background))
				throw new HandoffPublicationDeferred();
			// First request after a refusal is the only probe. A dead sender's
			// lease expires even if no response is ever received.
			if (state.cooldown) {
				pacing.probe = { until: state.cooldown.until, lease: now + REQUEST_TIMEOUT_MS };
				state.cooldown.probeUntil = pacing.probe.lease;
			}
			if (owner && state.hold?.owner === owner && --state.hold.remaining === 0) delete state.hold;
			state.all.push(now);
			if (background) state.automatic.push(now);
			return 0;
		},
		{ observation, canDebit },
	);
}

const tooBusy = (wait) =>
	Object.assign(new PilotError(REFUSALS.get(429)[0], true, 429), { retryAfterMs: wait });

function retryDelay(response) {
	const value = response?.headers.get("retry-after");
	if (!value) return;
	const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
	if (Number.isSafeInteger(ms) && ms >= 0) return ms;
}

async function recordHandoffResponse(pacing, response, sent = true) {
	const busy = response?.status === 429 || response?.status === 503;
	if (!pacing?.home || (!pacing.probe && !busy)) return;
	const hint = retryDelay(response) ?? 0;
	for (let attempt = 0; attempt < 5; attempt++) {
		const saved = windowState(pacing, (state, now) => {
			const prior = state.cooldown;
			const ownsProbe = pacing.probe && pacing.probe.lease === prior?.probeUntil;
			if (!sent) {
				// Nothing reached Pharaoh, so the next request may try instead of waiting out our lease.
				if (ownsProbe) delete prior.probeUntil;
			} else if (busy || !response) {
				// Concurrent refusals belong to one round. Only a failed probe
				// increases the backoff, even when several requests were in flight.
				const backoff =
					prior && !ownsProbe ? prior.backoff : Math.min(WINDOW_MS, 2 * (prior?.backoff ?? 500));
				state.cooldown = {
					until: Math.max(prior?.until ?? 0, now + Math.max(hint, backoff)),
					backoff,
					probeUntil: ownsProbe ? undefined : prior?.probeUntil,
				};
			} else if (ownsProbe) {
				// A late refusal extends the deadline beyond the one we probed.
				// Release our lease but keep that new cooldown in force.
				if (pacing.probe.until === prior.until) delete state.cooldown;
				else delete prior.probeUntil;
			}
			return true;
		});
		if (saved) return;
		await delay(BUSY_MS);
	}
}

async function paceHandoff(
	pacing,
	background,
	wait,
	{ observation, canDebit, current, deadline, end },
) {
	let retries = 0;
	let polls = 0;
	let busyUntil;
	// Zero may send. Undefined means another hook on this computer holds the window.
	while (wait !== 0) {
		// Readers of the same dead owner wake together. Its grace period is
		// separate from the four ordinary retries behind a new live owner.
		const readyAt = observation?.readyAt;
		if (readyAt) {
			// An initially live sender can exit during any ordinary retry. Only a
			// verified death permits using the remaining native recovery window.
			if (!canDebit && !pacing.recovery.arm()) throw new PilotError(UNAVAILABLE, true);
			canDebit = current;
			deadline = end;
			wait = Math.max(0, readyAt - Date.now());
			busyUntil = undefined;
		} else if (wait === undefined) {
			// That hook can be slow on a loaded computer. It isn't a limit at Pharaoh, so it
			// has its own time and never uses up the retries.
			busyUntil ??= performance.now() + BUSY_LIMIT_MS;
			wait = canDebit ? BUSY_MS * 2 ** Math.min(++polls, 4) : BUSY_MS;
		} else retries++;
		if (retries > 4 || performance.now() + wait >= Math.min(deadline, busyUntil ?? deadline))
			throw tooBusy(wait);
		if (wait) await delay(wait, undefined, { signal: pacing.recovery?.signal });
		if (performance.now() >= deadline) throw new PilotError(UNAVAILABLE);
		if (canDebit && !(await pacing.recovery.refresh())) throw new PilotError(UNAVAILABLE, true);
		wait = handoffDelay(pacing, background, observation, canDebit);
		if (wait !== undefined) busyUntil = undefined;
	}
	return deadline;
}

async function send(
	fetcher,
	operation,
	payload,
	credentials,
	timeoutMs,
	origin = PROJECT_MEMORY_ORIGIN,
	background = false,
	pacing,
) {
	let remaining = Math.min(REQUEST_TIMEOUT_MS, Math.max(1, timeoutMs));
	if (pacing?.home) {
		const { recovery } = pacing;
		const start = performance.now();
		const end = Math.min(pacing.operationEnd ?? start + timeoutMs, recovery?.deadline ?? Infinity);
		const observation = recovery?.arm ? {} : undefined;
		const current = () =>
			!recovery.signal.aborted &&
			pacing.canSend?.() === true &&
			recovery.canDebit() &&
			Date.parse(credentials.expires_at) > Date.now() &&
			performance.now() + 1 <= end;
		let canDebit;
		if (recovery && (!observation || recovery.armed)) {
			if (!(await recovery.refresh())) throw new PilotError(UNAVAILABLE, true);
			canDebit = current;
		}
		const wait = handoffDelay(pacing, background, observation, canDebit);
		// Recovered calls share the original native deadline. Bound transport
		// separately so waiting for the dead owner cannot consume its 12s cap.
		let deadline = canDebit ? end : start + remaining;
		if (wait !== 0) {
			deadline = await paceHandoff(pacing, background, wait, {
				observation,
				canDebit,
				current,
				deadline,
				end,
			});
			if (pacing.canSend && !pacing.canSend()) {
				await recordHandoffResponse(pacing, undefined, false);
				throw new PilotError("Handoff no longer has a current scope.", true);
			}
		}
		remaining = Math.min(REQUEST_TIMEOUT_MS, Math.floor(deadline - performance.now()));
		if (remaining < 1) {
			await recordHandoffResponse(pacing, undefined, false);
			throw new PilotError(UNAVAILABLE);
		}
	}
	let response;
	try {
		response = await fetcher(`${origin}/api/project-memory/${operation}`, {
			method: "POST",
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${credentials.access_token}`,
				...(background === true && { "X-Pharaoh-Handoff-Priority": "background" }),
			},
			body: JSON.stringify(payload),
			signal: requestSignal(remaining, pacing?.signal),
		});
	} catch {
		throw new PilotError(
			operation === "capture"
				? UNCONFIRMED_CAPTURE
				: "Pharaoh project memory could not respond before the request ended.",
		);
	} finally {
		await recordHandoffResponse(pacing, response);
	}
	return response;
}

const denialPath = (home) => join(memoryClientRoot(home), "handoff-v1", "denied-at");

/** When Pharaoh last refused a Handoff request here. A passed check from before it is void. */
export function handoffDeniedAt(home) {
	try {
		const at = Number(readFileSync(denialPath(home), "utf8"));
		return Number.isSafeInteger(at) ? at : Infinity;
	} catch (error) {
		return error.code === "ENOENT" ? 0 : Infinity;
	}
}

async function handoffRefusal(response, operation, home) {
	if (home && [401, 403, 404].includes(response.status)) {
		try {
			// No lock: a busy one must not keep a refused account's earlier check in use.
			atomicWrite(denialPath(home), String(Date.now()));
		} catch {
			// No directory means no saved check. A disk that can't be written can't take a save either.
		}
	}
	return refusal(response, operation);
}

async function refusal(response, operation) {
	if (operation === "handoff/mirror" && response.status === 409) {
		const body = await responseJson(response).catch(() => null);
		const error = new PilotError(UNAVAILABLE, true, 409);
		// No server text crosses into task results. Only a confirmed sequence
		// conflict authorizes a client to advance the exact current manifest.
		if (body?.error === "full" || body?.error === "conflict") error.mirrorFailure = body.error;
		return error;
	}
	if (operation.startsWith("handoff/") && (response.status === 429 || response.status >= 500)) {
		await response.body?.cancel();
		const error = new PilotError(
			REFUSALS.get(response.status)?.[0] ?? UNAVAILABLE,
			response.status === 429,
			response.status,
		);
		error.retryAfterMs = retryDelay(response);
		return error;
	}
	if (response.status === 403) {
		// The repo's plan keeps memories without giving them back: show Pharaoh's one line.
		const body = await responseJson(response).catch(() => null);
		const locked = body?.error === "locked" && typeof body.message === "string";
		const error = locked
			? new PilotError(body.message.slice(0, 500), true, 403)
			: new PilotError(UNAVAILABLE, true);
		error.memoryOff = switchedOff(body);
		return error;
	}
	if (operation === "handoff/authority" && response.status === 404) {
		const body = await responseJson(response).catch(() => null);
		if (body?.error === "access_revoked") return new HandoffAuthorityRevoked();
	} else {
		await response.body?.cancel();
	}
	const known = REFUSALS.get(response.status);
	if (known) return new PilotError(known[0], true, known[1]);
	if (operation === "capture" && response.status >= 500) return new PilotError(UNCONFIRMED_CAPTURE);
	return new PilotError(UNAVAILABLE, response.status >= 400 && response.status < 500);
}

async function answer(response, operation) {
	try {
		return await responseJson(response);
	} catch (error) {
		if (operation === "capture") throw new PilotError(UNCONFIRMED_CAPTURE);
		throw error;
	}
}

/** `egress` is asked only once an answer may carry a feedback request. */
function checkedAnswer(operation, payload, result, egress) {
	if (["diagnostics", "diagnostics/control", "feedback"].includes(operation)) return result;
	if (operation === "forget") return { forgotten: result?.forgotten === true };
	if (operation === "anchored" && Array.isArray(result?.records))
		return { records: result.records.filter((record) => UUID.test(record?.id ?? "")) };
	if (result && typeof result === "object" && egress() === "blocked") delete result.feedbackRequest;
	const shaped = shapedAnswer(operation, payload, result);
	if (shaped) return shaped;
	throw new PilotError(
		operation === "capture" ? UNCONFIRMED_CAPTURE : "Pharaoh returned an incomplete response.",
	);
}

function shapedAnswer(operation, payload, result) {
	if (operation === "recall" && isRecall(result)) return recallAnswer(payload, result);
	if (operation === "expand" && isExpansion(payload, result)) return expansionAnswer(result);
	if (
		operation === "capture" &&
		typeof result?.record?.id === "string" &&
		UUID.test(result.record.id)
	)
		return captureAnswer(result);
}

function isRecall(result) {
	return (
		Array.isArray(result?.records) &&
		result.records.length <= 5 &&
		result.records.every((record) => typeof record?.id === "string" && UUID.test(record.id))
	);
}

function recallAnswer(payload, result) {
	if (payload.format !== "compact-v1")
		return { records: result.records, graph: result.graph, ...diagnosticResponseFields(result) };
	if (
		result.format === "compact-v1" &&
		typeof result.repo === "string" &&
		result.repo.toLowerCase() === payload.repo.toLowerCase() &&
		typeof result.moreMatches === "boolean" &&
		Number.isInteger(result.omittedRecords) &&
		result.omittedRecords >= 0 &&
		result.records.every(
			(record) =>
				Number.isInteger(record.version) &&
				record.version >= 1 &&
				record.version <= 1_000_000 &&
				STATUS.has(record.status),
		)
	)
		return result;
	throw new PilotError("Pharaoh returned an incomplete compact recall packet.");
}

function isExpansion(payload, result) {
	return (
		result?.record?.id === payload.id &&
		result.record.version === payload.version &&
		STATUS.has(result.record.status) &&
		Number.isInteger(result.current?.version) &&
		result.current.version >= payload.version &&
		STATUS.has(result.current.status)
	);
}

function expansionAnswer(result) {
	const omitted = result.omittedHistoricalEvidence;
	return {
		record: result.record,
		current: result.current,
		...diagnosticResponseFields(result),
		...(Number.isInteger(omitted) && omitted >= 0 && { omittedHistoricalEvidence: omitted }),
	};
}

function captureAnswer(result) {
	return {
		record: {
			id: result.record.id,
			status: result.record.status,
			...(Number.isInteger(result.record.version) && { version: result.record.version }),
		},
		...diagnosticResponseFields(result),
	};
}
