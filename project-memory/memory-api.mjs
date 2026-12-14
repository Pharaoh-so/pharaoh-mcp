import { basename, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { memoryClientRoot } from "./client-settings.mjs";
import {
	diagnosticEventForEgress,
	memoryEgressDecision,
	REPO,
	updateLocalState,
} from "./local.mjs";

export const PROJECT_MEMORY_ORIGIN = "https://mcp.pharaoh.so";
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
) {
	const expiresAt = Date.parse(credentials?.expires_at);
	if (typeof credentials?.access_token !== "string" || !(expiresAt > Date.now())) return;
	const timeout = Math.min(READY_TIMEOUT_MS, Math.floor(deadline - performance.now()));
	if (timeout < 1) return;
	try {
		if (new URL(credentials.sse_url).origin !== PROJECT_MEMORY_ORIGIN) return;
		const response = await pharaohFetch(`${PROJECT_MEMORY_ORIGIN}/api/project-memory/readiness`, {
			method: "POST",
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${credentials.access_token}`,
			},
			body: JSON.stringify({ repo, ...(clientName && { clientName }) }),
			signal: AbortSignal.timeout(timeout),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return;
		}
		const result = await responseJson(response);
		return metadata ? result : result?.revision;
	} catch {
		// Pending, denied, unavailable and timed-out lookups leave hooks dormant.
	}
}

/** Server policy is independent of local consent; absent policy never enables collection. */
export async function requestMemoryPolicy(repo, credentials, deadline = Infinity, clientName) {
	const result = await requestMemoryReadiness(repo, credentials, deadline, clientName, true);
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
		{ home, canSend, rateClock },
	);
	if (!response.ok) throw await refusal(response, operation);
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
	} = {},
) {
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
		{ home, canSend, rateClock },
	);
	if (!response.ok) throw await refusal(response, operation);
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
	requireMemoryEgress(binding, operation, privacy);
	const session = await signedIn(credentials, helper);
	payload = await withClientDiagnostics(operation, payload, client, home);
	requireMemoryEgress(binding, operation, privacy);
	if (operation === "diagnostics") {
		payload = diagnosticsForEgress(payload, privacy);
		if (!payload) return { acceptedEventIds: [], rejectedEventIds: [] };
	}
	const response = await send(fetcher, operation, payload, session, timeoutMs);
	if (!response.ok) throw await refusal(response, operation);
	const result = await answer(response, operation);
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

// Hooks, supervisors and foreground commands run in separate processes. Count
// real HTTP sends under a short installation lock, including repeated access
// checks and mirror retries. Store only timestamps, never repo or account data.
// Host limits per minute are 120 / 60 (address, all / background) and
// 100 / 50 (tenant). Leave headroom and protect the last 12 explicit requests.
const WINDOW_MS = 60_000;
function handoffDelay({ home, rateClock }, background) {
	const now = rateClock?.() ?? Date.now();
	return updateLocalState(memoryClientRoot(home), "request-window.json", (before) => {
		const recent = (values = []) => values.filter((at) => at > now - WINDOW_MS);
		const all = recent(before?.all);
		const automatic = recent(before?.automatic);
		const state = { all, automatic };
		const next = (calls, max) =>
			calls.length < max ? 0 : calls[calls.length - max] + WINDOW_MS - now;
		const wait = Math.max(next(all, background ? 84 : 96), background ? next(automatic, 48) : 0);
		if (!wait) {
			all.push(now);
			if (background) automatic.push(now);
		}
		return { state, context: wait };
	});
}

async function paceHandoff(pacing, background, deadline, wait) {
	for (let attempt = 0; wait; attempt++) {
		if (attempt >= 4 || performance.now() + wait >= deadline)
			throw Object.assign(new PilotError(REFUSALS.get(429)[0], true, 429), { retryAfterMs: wait });
		await delay(wait);
		if (performance.now() >= deadline) throw new PilotError(UNAVAILABLE);
		wait = handoffDelay(pacing, background) ?? 15;
	}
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
		const deadline = performance.now() + remaining;
		const wait = handoffDelay(pacing, background) ?? 15;
		if (wait) {
			await paceHandoff(pacing, background, deadline, wait);
			if (pacing.canSend && !pacing.canSend())
				throw new PilotError("Handoff no longer has a current scope.", true);
		}
		remaining = Math.floor(deadline - performance.now());
		if (remaining < 1) throw new PilotError(UNAVAILABLE);
	}
	try {
		return await fetcher(`${origin}/api/project-memory/${operation}`, {
			method: "POST",
			redirect: "error",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${credentials.access_token}`,
				...(background === true && { "X-Pharaoh-Handoff-Priority": "background" }),
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(remaining),
		});
	} catch {
		throw new PilotError(
			operation === "capture"
				? UNCONFIRMED_CAPTURE
				: "Pharaoh project memory could not respond before the request ended.",
		);
	}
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
		const delay = response.headers.get("retry-after");
		if (delay) {
			const ms = /^\d+$/.test(delay) ? Number(delay) * 1000 : Date.parse(delay) - Date.now();
			if (Number.isSafeInteger(ms) && ms >= 0) error.retryAfterMs = ms;
		}
		return error;
	}
	if (response.status === 403) {
		// The repo's plan keeps memories without giving them back: show Pharaoh's one line.
		const body = await responseJson(response).catch(() => null);
		const locked = body?.error === "locked" && typeof body.message === "string";
		return locked
			? new PilotError(body.message.slice(0, 500), true, 403)
			: new PilotError(UNAVAILABLE, true);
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
