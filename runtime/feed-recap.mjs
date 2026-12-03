/** Bounded, local facts for one authorized feed session. Never inspect command text or results. */
import { readFeedHeadIdentity } from "./feed-identity.mjs";
import { feedHash } from "./feed-io.mjs";

const PHARAOH = new Set([
	"get_codebase_map",
	"pharaoh_recon",
	"get_module_context",
	"get_blast_radius",
	"search_functions",
	"get_unused_code",
	"get_issue",
	"pharaoh_setup",
	"pharaoh_account",
	"pharaoh_manage_repo",
	"pharaoh_update",
	"design_context",
	"pharaoh_local_worktree_status",
	"pharaoh_share",
]);
const NATIVE = new Set(["Read", "Edit", "Write", "MultiEdit", "apply_patch"]);
const TOOLS = new Set([...NATIVE, ...PHARAOH, "shell"]);
const KINDS = new Set(["reported", "proposed", "invalidation", "fact"]);
const ROLES = ["parent", "worker", "unknown"];
const EVENTS = new Set(["SessionStart", "UserPromptSubmit", "SubagentStart", "PostToolUse"]);
const TTL = 30 * 60_000;
const MAX_RUNS = 8;
const MAX_WORKERS = 32;
const MAX_KEYS = 128;
const MAX_FILES = 64;
const MAX_LINKS = 64;
const HEX = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const key = (values) => feedHash(JSON.stringify(values)).slice(0, 32);
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const safeInvocation = (v) => typeof v === "string" && /^[\w.:-]{1,256}$/.test(v);
const knownMap = (v, allowed) =>
	object(v) && Object.entries(v).every(([k, n]) => allowed.has(k) && count(n));
const roleMaps = (v) =>
	object(v) && Object.keys(v).length === ROLES.length && ROLES.every((r) => knownMap(v[r], TOOLS));
const hashes = (v, n) =>
	Array.isArray(v) && v.length <= n && v.every((h) => typeof h === "string" && HEX.test(h));

/** Only named tools actually exposed by this adapter have identities in session counters. */
export function canonicalRecapTool(rawName) {
	if (rawName === "Bash" || rawName === "exec_command") return "shell";
	if (NATIVE.has(rawName)) return rawName;
	if (typeof rawName === "string" && rawName.startsWith("mcp__pharaoh__")) {
		const name = rawName.slice("mcp__pharaoh__".length);
		if (PHARAOH.has(name)) return name;
	}
}

function validRun(r) {
	return (
		object(r) &&
		typeof r.key === "string" &&
		HEX.test(r.key) &&
		count(r.firstSeen) &&
		count(r.lastSeen) &&
		r.firstSeen <= r.lastSeen &&
		typeof r.partial === "boolean" &&
		hashes(r.actors, MAX_WORKERS) &&
		hashes(r.calls, MAX_KEYS) &&
		hashes(r.actions, MAX_KEYS) &&
		hashes(r.files, MAX_FILES) &&
		Array.isArray(r.links) &&
		r.links.length <= MAX_LINKS &&
		r.links.every(
			(l) =>
				Array.isArray(l) &&
				l.length === 3 &&
				hashes(l.slice(0, 2), 2) &&
				Number.isInteger(l[2]) &&
				l[2] >= 0 &&
				l[2] <= 3,
		) &&
		roleMaps(r.toolCalls) &&
		roleMaps(r.unkeyedToolBoundaries) &&
		["published", "claimed", "handedOff"].every((n) => knownMap(r[n], KINDS)) &&
		["acceptedShares", "publishedShares", "gaps"].every((n) => count(r[n])) &&
		object(r.followups) &&
		count(r.followups.read) &&
		count(r.followups.edit)
	);
}
/** Verify the checkout against the branch or exact detached commit captured with local access. */
export function liveRecapRevision(proof) {
	if (!proof || typeof proof.recapRevision !== "string" || !HASH.test(proof.recapRevision))
		return null;
	return readFeedHeadIdentity(proof.checkout) === proof.recapRevision ? proof.recapRevision : null;
}
export function dropOtherRecapRevision(state, revision) {
	if (state.recap && state.recap.revision !== revision) delete state.recap;
}
function fence(s, revision) {
	return object(s) &&
		typeof revision === "string" &&
		HASH.test(revision) &&
		typeof s.proofIdentity === "string" &&
		HASH.test(s.proofIdentity) &&
		typeof s.revision === "string" &&
		UUID.test(s.revision)
		? feedHash(JSON.stringify([s.proofIdentity, s.revision, revision]))
		: null;
}
function validLane(lane, scope) {
	return (
		scope &&
		object(lane) &&
		lane.version === 1 &&
		lane.scope === scope &&
		count(lane.lossAt) &&
		Array.isArray(lane.runs) &&
		lane.runs.length <= MAX_RUNS &&
		lane.runs.every(validRun)
	);
}
/** Remove stale or corrupt accounting independently of operational feed state. */
export function cleanFeedRecap(state, now) {
	if (state.recap === undefined) return;
	const lane = state.recap;
	if (!validLane(lane, fence(state, lane?.revision))) {
		delete state.recap;
		return;
	}
	lane.runs = lane.runs.filter((r) => r.lastSeen > now - TTL && r.lastSeen <= now);
	for (const r of lane.runs) {
		// Invalid correlation can never grant per-event credit or disturb the packet lane.
		r.pending = (Array.isArray(r.pending) ? r.pending : [])
			.slice(0, MAX_WORKERS)
			.filter(
				(p) =>
					object(p) &&
					HEX.test(p.worker ?? "") &&
					UUID.test(p.id ?? "") &&
					Array.isArray(p.events) &&
					p.events.length <= 160 &&
					p.events.every((id) => typeof id === "string" && UUID.test(id)) &&
					new Set(p.events).size === p.events.length,
			);
	}
	if (lane.lossAt <= now - TTL) lane.lossAt = 0;
	if (!lane.runs.length && !lane.lossAt) delete state.recap;
}
/** Accounting never evicts a feed watch, finding or receipt to make room for itself. */
export function trimFeedRecap(state, now) {
	if (!state.recap) return false;
	if (!state.recap.runs.length) delete state.recap;
	else {
		state.recap.runs.sort((a, b) => a.lastSeen - b.lastSeen).shift();
		state.recap.lossAt = now;
	}
	return true;
}

function runFor(s, rootId) {
	const l = s.recap;
	return l?.runs.find((r) => r.key === key([l.scope, "root", rootId]));
}
const emptyRoles = () => ({ parent: {}, worker: {}, unknown: {} });
function begin(s, rootId, now, revision) {
	const scope = fence(s, revision);
	if (!scope) return;
	s.recap ??= { version: 1, scope, revision, lossAt: 0, runs: [] };
	let r = runFor(s, rootId);
	if (!r) {
		if (s.recap.runs.length >= MAX_RUNS) trimFeedRecap(s, now);
		r = {
			key: key([scope, "root", rootId]),
			firstSeen: now,
			lastSeen: now,
			// Start callbacks, including resumes, cannot establish uninterrupted capture.
			partial: true,
			pending: [],
			actors: [],
			calls: [],
			actions: [],
			files: [],
			links: [],
			toolCalls: emptyRoles(),
			unkeyedToolBoundaries: emptyRoles(),
			acceptedShares: 0,
			publishedShares: 0,
			gaps: 0,
			published: {},
			claimed: {},
			handedOff: {},
			followups: { read: 0, edit: 0 },
		};
		s.recap.runs.push(r);
	}
	r.lastSeen = now;
	return r;
}
function add(r, list, value, limit) {
	if (list.includes(value)) return false;
	// Stop rather than evict idempotency keys and count retries twice.
	if (list.length >= limit) {
		r.partial = true;
		return false;
	}
	list.push(value);
	return true;
}
function increment(r, target, name) {
	const n = target[name] ?? 0;
	if (n === Number.MAX_SAFE_INTEGER) r.partial = true;
	else target[name] = n + 1;
}
/** Collect only authorized caller, role, allowlisted name and opaque invocation identity. */
export function noteFeedBoundary(state, input, now, revision) {
	const { rootId, agentId, event, actor, tool, toolUseId } = input;
	if (!EVENTS.has(event) || !ROLES.includes(actor) || (actor === "worker" && !agentId)) return;
	const r = begin(state, rootId, now, revision);
	if (!r) return;
	if (actor === "worker") add(r, r.actors, key([r.key, agentId]), MAX_WORKERS);
	if (actor === "unknown") r.partial = true;
	if (event !== "PostToolUse" || !TOOLS.has(tool)) return;
	if (safeInvocation(toolUseId)) {
		const invocation = key([r.key, actor, agentId ?? null, toolUseId]);
		if (r.calls.includes(invocation)) return;
		if (r.calls.length < MAX_KEYS) {
			r.calls.push(invocation);
			increment(r, r.toolCalls[actor], tool);
			return;
		}
	}
	// Missing or unretained invocation IDs can establish a boundary, never a distinct tool call.
	r.partial = true;
	increment(r, r.unkeyedToolBoundaries[actor], tool);
}
/** Event kind totals survive pruning the operational event ring. */
export function noteFeedEvents(state, rootId, phase, events) {
	const r = runFor(state, rootId);
	if (!r) return;
	for (const e of events) if (KINDS.has(e.kind)) increment(r, r[phase], e.kind);
}
/** Preserve a lower bound for observed gaps or different stages of an explicit share. */
export function noteFeedCounter(state, rootId, counter) {
	const r = runFor(state, rootId);
	if (r) increment(r, r, counter);
}
/** Only correlation is disposable. The authorization-bound pending packet remains transport-owned. */
export function replaceFeedClaim(state, input, id, events) {
	const r = runFor(state, input.rootId);
	if (!r) return;
	const worker = key([r.key, input.agentId]);
	if (!Array.isArray(r.pending)) r.pending = [];
	r.pending = r.pending.filter((item) => item?.worker !== worker);
	if (id && r.pending.length < MAX_WORKERS)
		r.pending.push({ worker, id, events: events.map((e) => e.id) });
}
export function pendingFeedClaim(state, input) {
	const r = runFor(state, input.rootId);
	const worker = r && key([r.key, input.agentId]);
	if (!Array.isArray(r?.pending) || r.pending.length > MAX_WORKERS) return null;
	return r.pending.find((p) => p?.worker === worker && p.id === input.claimId)?.events ?? null;
}
/** A filtered-out claimed event never creates a follow-up link. Keep only scoped digests. */
export function noteFeedHandoff(state, input, events) {
	const r = runFor(state, input.rootId);
	if (!r) return;
	noteFeedEvents(state, input.rootId, "handedOff", events);
	const worker = key([r.key, input.agentId]);
	for (const e of events)
		for (const path of e.references) {
			const file = key([r.key, "file", path]);
			add(r, r.files, file, MAX_FILES);
			const link = r.links.find((l) => l[0] === worker && l[1] === file);
			if (link) link[2] = 0;
			else if (r.links.length < MAX_LINKS) r.links.push([worker, file, 0]);
			else r.partial = true;
		}
}
/** Count the first corroborated native callback of each kind recorded after handoff for this worker and file. */
export function noteFeedObservation(state, input) {
	const r = runFor(state, input.rootId);
	if (!r || !input.qualified || !["read", "edit"].includes(input.kind)) return;
	const worker = key([r.key, input.agentId]);
	if (!safeInvocation(input.toolUseId)) {
		if (r.links.some((l) => l[0] === worker)) r.partial = true;
		return;
	}
	if (!add(r, r.actions, key([worker, input.toolUseId]), MAX_KEYS)) return;
	const paths = new Set(input.paths.map((p) => key([r.key, "file", p])));
	const bit = input.kind === "read" ? 1 : 2;
	let linked = false;
	for (const l of r.links)
		if (l[0] === worker && paths.has(l[1]) && (l[2] & bit) === 0) {
			l[2] |= bit;
			linked = true;
		}
	if (linked) increment(r, r.followups, input.kind);
}
/** Return only allowed public aggregates after the status reader validates live repository proof. */
export function summarizeFeedRuns(state, now, liveRevision) {
	if (
		!object(state) ||
		state.recap?.revision !== liveRevision ||
		!validLane(state.recap, fence(state, liveRevision))
	)
		return { coverage: "unknown", runs: [] };
	const lane = state.recap;
	const runs = lane.runs
		.filter((r) => r.lastSeen > now - TTL && r.lastSeen <= now)
		.sort((a, b) => b.lastSeen - a.lastSeen || a.key.localeCompare(b.key))
		.map((r) => ({
			runRef: r.key.slice(0, 12),
			firstSeen: r.firstSeen,
			lastSeen: r.lastSeen,
			workers: r.actors.length,
			partial: true,
			toolCalls: r.toolCalls,
			unkeyedToolBoundaries: r.unkeyedToolBoundaries,
			acceptedShares: r.acceptedShares,
			publishedShares: r.publishedShares,
			published: r.published,
			claimed: r.claimed,
			handedOff: r.handedOff,
			distinctFiles: r.files.length,
			followups: { read: r.followups.read, edit: r.followups.edit },
			gaps: r.gaps,
		}));
	const lost = lane.lossAt > now - TTL && lane.lossAt > 0 && lane.lossAt <= now;
	return {
		coverage: lost || runs.length ? "partial" : "unknown",
		runs,
	};
}
/** Unknown render details, previous claims or other coverage losses cannot be inferred as zero. */
export function markFeedRecapPartial(state, rootId) {
	const r = runFor(state, rootId);
	if (r) r.partial = true;
}
