/** Opt-in native save notices. All writes are inside the cohort's existing lock and file. */
import { randomUUID } from "node:crypto";
import { feedHash } from "./feed-io.mjs";

const TTL = 30 * 60_000;
const MAX_PATHS = 64;
const MAX_BYTES = 32_768;
const MAX_ATTEMPTS = 8;
const MAX_ATTEMPT_AGE = 1_000; // Longer than the native stdout deadline.
const MAX_MEMBERS = 64;
const MAX_ROOT_MEMBERS = 16;
const COUNT_NAMES = [
	"captured",
	"paths",
	"opportunities",
	"claimed",
	"emitted",
	"coalesced",
	"expired",
	"capacityMisses",
	"deadlineMisses",
	"noAudience",
	"followupReads",
	"followupEdits",
];
const HEX = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const matches = (re, value) => typeof value === "string" && re.test(value);
const bytes = (v) => Buffer.byteLength(JSON.stringify(v), "utf8");
const key = (v) => feedHash(JSON.stringify(v)).slice(0, 32);
const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const invocation = (v) => typeof v === "string" && /^[\w.:-]{1,256}$/.test(v);
const fence = (s, rev) =>
	matches(HASH, s?.proofIdentity ?? "") &&
	matches(UUID, s?.revision ?? "") &&
	matches(HASH, rev ?? "")
		? feedHash(JSON.stringify([s.proofIdentity, s.revision, rev]))
		: null;
const runKey = (l, root) => key([l.scope, "root", root]);
const actorKey = (l, input) => key([runKey(l, input.rootId), "actor", input.agentId]);
const mask = (n) => (1 << n) - 1;
function bits(n) {
	let total = 0;
	while (n) {
		n &= n - 1;
		total++;
	}
	return total;
}
export const formatNativeSave = (path) => `Sibling saved ${JSON.stringify(path)}`;

const validKeys = (rows) =>
	Array.isArray(rows) &&
	rows.length <= 128 &&
	rows.every((v) => Array.isArray(v) && v.length === 2 && matches(HEX, v[0]) && integer(v[1]));
function validRun(r) {
	return (
		r &&
		matches(HEX, r.key ?? "") &&
		integer(r.at) &&
		r.counts &&
		COUNT_NAMES.every((n) => integer(r.counts[n])) &&
		validKeys(r.seen) &&
		validKeys(r.actions) &&
		integer(r.actionGapAt)
	);
}
function validMember(m) {
	return (
		m &&
		matches(HEX, m.root ?? "") &&
		matches(HEX, m.actor ?? "") &&
		matches(UUID, m.id ?? "") &&
		integer(m.at) &&
		integer(m.startedAt) &&
		m.startedAt <= m.at &&
		(m.producerClosed === undefined || m.producerClosed === true) &&
		Array.isArray(m.attempts) &&
		m.attempts.length <= MAX_ATTEMPTS &&
		m.attempts.every(
			(a) =>
				a &&
				matches(UUID, a.token) &&
				matches(HEX, a.key) &&
				integer(a.at) &&
				Array.isArray(a.audience) &&
				a.audience.length < MAX_ROOT_MEMBERS &&
				a.audience.every((id) => matches(UUID, id) && id !== m.id),
		) &&
		Array.isArray(m.links) &&
		m.links.length <= 64 &&
		m.links.every(
			(l) =>
				Array.isArray(l) &&
				l.length === 3 &&
				matches(HEX, l[0]) &&
				integer(l[2]) &&
				Number.isInteger(l[1]) &&
				l[1] >= 0 &&
				l[1] <= 3,
		) &&
		(m.pending === undefined ||
			(matches(UUID, m.pending?.id ?? "") &&
				Array.isArray(m.pending.refs) &&
				m.pending.refs.length <= MAX_PATHS &&
				m.pending.refs.every(
					(r) =>
						Array.isArray(r) &&
						matches(HEX, r[0]) &&
						Number.isInteger(r[1]) &&
						r[1] > 0 &&
						r[1] <= mask(20),
				) &&
				Array.isArray(m.pending.paths) &&
				m.pending.paths.length > 0 &&
				m.pending.paths.length <= 8 &&
				m.pending.paths.every((p) => matches(HEX, p)) &&
				integer(m.pending.suppressed)))
	);
}
function validOp(o, validPath) {
	return (
		o &&
		matches(HEX, o.id ?? "") &&
		matches(HEX, o.root ?? "") &&
		matches(UUID, o.sender ?? "") &&
		integer(o.at) &&
		Array.isArray(o.paths) &&
		o.paths.length > 0 &&
		o.paths.length <= 20 &&
		o.paths.every(validPath) &&
		new Set(o.paths).size === o.paths.length &&
		o.audience &&
		typeof o.audience === "object" &&
		!Array.isArray(o.audience) &&
		Object.keys(o.audience).length <= MAX_ROOT_MEMBERS - 1 &&
		Object.entries(o.audience).every(
			([id, available]) =>
				matches(UUID, id) &&
				id !== o.sender &&
				Number.isInteger(available) &&
				available >= 0 &&
				available <= mask(o.paths.length),
		)
	);
}
function bump(l, root, name, n = 1) {
	const counts = l.runs.find((r) => r.key === root)?.counts;
	if (counts) counts[name] = Math.min(Number.MAX_SAFE_INTEGER, counts[name] + n);
}
function dropOp(l, o, counter) {
	l.ops.splice(l.ops.indexOf(o), 1);
	for (const m of l.members) if (m.pending?.refs.some(([id]) => id === o.id)) delete m.pending;
	if (counter)
		bump(
			l,
			o.root,
			counter,
			counter === "capacityMisses" ? 1 : Object.values(o.audience).reduce((t, n) => t + bits(n), 0),
		);
}

/** Optional data never forces an existing finding, receipt, watch, recap or claim out of storage. */
export function trimNativeSaves(s) {
	const l = s.nativeSaves;
	if (!l) return false;
	if (l.ops.length) dropOp(l, l.ops[0], "capacityMisses");
	else delete s.nativeSaves;
	return true;
}

/** Invalid pilot data disables only the pilot. Fence even when an older launcher rewrote the file. */
export function cleanNativeSaves(s, now, validPath) {
	const l = s.nativeSaves;
	if (!l) return;
	if (
		l.version !== 2 ||
		!l.scope ||
		l.scope !== fence(s, l.revision) ||
		bytes(l) > MAX_BYTES ||
		!Array.isArray(l.members) ||
		l.members.length > MAX_MEMBERS ||
		!l.members.every(validMember) ||
		!Array.isArray(l.ops) ||
		l.ops.length > MAX_PATHS ||
		!l.ops.every((o) => validOp(o, validPath)) ||
		l.ops.reduce((n, o) => n + o.paths.length, 0) > MAX_PATHS ||
		!Array.isArray(l.runs) ||
		l.runs.length > MAX_MEMBERS ||
		!l.runs.every(validRun)
	) {
		delete s.nativeSaves;
		return;
	}
	const live = (row) => row.at > now - TTL && row.at <= now;
	l.members = l.members.filter((m) => live(m) && m.startedAt > now - TTL);
	for (const m of l.members) {
		m.links = m.links.filter((v) => v[2] > now - TTL && v[2] <= now);
		m.attempts = m.attempts.filter((a) => a.at > now - MAX_ATTEMPT_AGE && a.at <= now);
	}
	const active = new Map(l.members.map((m) => [m.id, m.root]));
	for (const o of [...l.ops]) {
		if (!live(o)) {
			dropOp(l, o, "expired");
			continue;
		}
		for (const [id, available] of Object.entries(o.audience))
			if (active.get(id) !== o.root) {
				bump(l, o.root, "expired", bits(available));
				delete o.audience[id];
			}
	}
	l.runs = l.runs.filter(live);
	for (const r of l.runs) {
		const liveKey = (v) => v[1] > now - TTL && v[1] <= now;
		r.seen = r.seen.filter(liveKey);
		r.actions = r.actions.filter(liveKey);
	}
}

export function registerSaveMember(state, input, now, revision) {
	const scope = fence(state, revision);
	if (!scope || (!state.nativeSaves && input.saveStart !== true)) return;
	state.nativeSaves ??= { version: 2, scope, revision, members: [], ops: [], runs: [] };
	const l = state.nativeSaves;
	if (l.scope !== scope) return;
	const root = runKey(l, input.rootId);
	const actor = actorKey(l, input);
	let m = member(l, input);
	// A trusted start creates a worker incarnation. A delayed ordinary callback cannot resurrect it.
	if (!m && input.saveStart !== true) return;
	let r = l.runs.find((r) => r.key === root);
	if (!r && l.runs.length < MAX_MEMBERS) {
		r = {
			key: root,
			at: now,
			seen: [],
			actions: [],
			actionGapAt: 0,
			counts: Object.fromEntries(COUNT_NAMES.map((n) => [n, 0])),
		};
		l.runs.push(r);
	}
	if (!r) return;
	r.at = now;
	if (!m) {
		if (
			l.members.length >= MAX_MEMBERS ||
			l.members.filter((m) => m.root === root).length >= MAX_ROOT_MEMBERS
		) {
			bump(l, root, "capacityMisses");
			return;
		}
		m = { root, actor, id: randomUUID(), at: now, startedAt: now, links: [], attempts: [] };
		l.members.push(m);
	}
	m.at = now;
	const boundary = input.recapBoundary;
	if (
		boundary?.event === "PostToolUse" &&
		matches(UUID, input.saveAttempt) &&
		invocation(boundary.toolUseId) &&
		!m.producerClosed
	) {
		const id = key([root, actor, "save", boundary.toolUseId]);
		if (r.seen.some(([seen]) => seen === id)) return;
		// Stop producing for this incarnation when additional tombstones cannot be recorded.
		// Losing an invocation ID must never let a later retry choose a new audience.
		if (r.seen.length >= 128) {
			m.producerClosed = true;
			bump(l, root, "capacityMisses");
			return;
		}
		r.seen.push([id, now]);
		if (m.attempts.length >= MAX_ATTEMPTS) {
			bump(l, root, "capacityMisses");
			return;
		}
		m.attempts.push({
			at: now,
			key: id,
			token: input.saveAttempt,
			audience: l.members
				.filter((sibling) => sibling.root === root && sibling.id !== m.id)
				.map((sibling) => sibling.id),
		});
	}
}

function member(l, input) {
	if (!l) return;
	const root = runKey(l, input.rootId),
		actor = actorKey(l, input);
	return l.members.find((m) => m.root === root && m.actor === actor);
}

/** An explicit disabled hook withdraws this membership, including pre-disable pending notices. */
export function withdrawSaveMember(s, input) {
	const l = s.nativeSaves,
		m = member(l, input);
	if (!m) return;
	l.members.splice(l.members.indexOf(m), 1);
	for (const o of l.ops) delete o.audience[m.id];
}

/** Consume a first-observation reservation once, including a miss. No new audience is read here. */
function takeAttempt(s, input) {
	const l = s.nativeSaves,
		author = member(l, input);
	const r = author && l.runs.find((r) => r.key === author.root);
	if (!r || !invocation(input.toolUseId) || !matches(UUID, input.saveAttempt)) return null;
	const id = key([r.key, author.actor, "save", input.toolUseId]);
	const index = author.attempts.findIndex((a) => a.key === id && a.token === input.saveAttempt);
	if (index < 0 || !r.seen.some(([seen]) => seen === id)) return null;
	const [attempt] = author.attempts.splice(index, 1);
	return { l, author, r, id, audience: attempt.audience };
}
/** Returning a non-false miss allows the transaction to persist diagnostic counts. */
export function appendNativeSave(s, input, now, stateLimit) {
	const receipt = takeAttempt(s, input);
	if (!receipt) return false;
	const { l, author, r, id } = receipt;
	const paths = [...new Set(input.paths)];
	const recipients = receipt.audience.filter((id) =>
		l.members.some((m) => m.root === r.key && m.id === id),
	);

	const miss = () => {
		bump(l, r.key, "capacityMisses");
		return "miss";
	};
	// Remove fully consumed operations only after their stdout claim has settled.
	for (const o of [...l.ops])
		if (
			!Object.values(o.audience).some(Boolean) &&
			!l.members.some((m) => m.pending?.refs.some(([op]) => op === o.id))
		)
			dropOp(l, o);
	if (
		paths.some((p) => 1 + Buffer.byteLength(formatNativeSave(p), "utf8") > 300) ||
		l.ops.reduce((n, o) => n + o.paths.length, 0) + paths.length > MAX_PATHS
	)
		return miss();
	r.at = now;
	if (!recipients.length) {
		bump(l, r.key, "noAudience");
		return "empty";
	}
	const audience = Object.fromEntries(recipients.map((id) => [id, mask(paths.length)]));
	l.ops.push({ id, root: r.key, sender: author.id, at: now, paths, audience });
	bump(l, r.key, "captured");
	bump(l, r.key, "paths", paths.length);
	bump(l, r.key, "opportunities", paths.length * recipients.length);
	if (bytes(l) <= MAX_BYTES && bytes(s) <= stateLimit) return "stored";
	// Admit the whole save with its audience or none of it. Never displace earlier useful work.
	l.ops.pop();
	r.counts.captured--;
	r.counts.paths -= paths.length;
	r.counts.opportunities -= paths.length * recipients.length;
	return miss();
}

export function noteSaveDeadline(s, input) {
	if (input.reason !== "deadline") return false;
	const receipt = takeAttempt(s, input);
	if (!receipt) return false;
	bump(receipt.l, receipt.r.key, "deadlineMisses");
	return true;
}

function restore(l, m, pending) {
	for (const [id, claimed] of pending.refs) {
		const o = l.ops.find((o) => o.id === id && o.root === m.root);
		if (o && Object.hasOwn(o.audience, m.id)) o.audience[m.id] |= claimed;
	}
}

/** Select newest eligible saves and reserve superseded paths in the same locked transaction. */
export function drainSavePaths(s, input, stateLimit) {
	const l = s.nativeSaves;
	const m = member(l, input);
	if (!m || !Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) return false;
	const available = new Map();
	for (const o of l.ops) {
		if (o.root !== m.root || o.sender === m.id) continue;
		const todo = o.audience[m.id] ?? 0;
		for (let i = 0; i < o.paths.length; i++) {
			if (!(todo & (1 << i))) continue;
			const path = o.paths[i];
			const refs = available.get(path) ?? [];
			refs.push([o, i]);
			available.set(path, refs);
		}
	}
	const paths = [];
	const claims = new Map();
	let remaining = Math.min(input.maxBytes, 300),
		suppressed = 0;
	for (const [path, refs] of available) {
		const cost = 1 + Buffer.byteLength(formatNativeSave(path), "utf8");
		if (cost > remaining || paths.length === 8) continue;
		remaining -= cost;
		paths.push(path);
		suppressed += refs.length - 1;
		for (const [o, i] of refs) {
			claims.set(o.id, (claims.get(o.id) ?? 0) | (1 << i));
			o.audience[m.id] &= ~(1 << i);
		}
	}
	if (!paths.length) return false;
	const old = m.pending;
	const pending = {
		id: randomUUID(),
		refs: [...claims],
		paths: paths.map((p) => key([m.root, p])),
		suppressed,
	};
	m.pending = pending;
	if (bytes(l) > MAX_BYTES || bytes(s) > stateLimit) {
		restore(l, m, pending);
		if (old) m.pending = old;
		else delete m.pending;
		bump(l, m.root, "capacityMisses");
		return "miss";
	}
	// An outstanding claim whose stdout outcome is unknown is never requeued.
	bump(l, m.root, "claimed", paths.length);
	return { claimId: pending.id, paths, overflow: available.size - paths.length };
}

export function currentSaveClaim(s, input) {
	const l = s.nativeSaves,
		m = member(l, input),
		p = m?.pending;
	return Boolean(
		matches(UUID, input.claimId ?? "") &&
			p?.id === input.claimId &&
			p.refs.every(([id]) =>
				l.ops.some((o) => o.id === id && o.root === m.root && Object.hasOwn(o.audience, m.id)),
			),
	);
}

export function settleSaveClaim(s, input, emitted, now) {
	if (!currentSaveClaim(s, input)) return false;
	const l = s.nativeSaves,
		m = member(l, input),
		p = m.pending;
	if (emitted) {
		bump(l, m.root, "emitted", p.paths.length);
		bump(l, m.root, "coalesced", p.suppressed);
		for (const file of p.paths) {
			const link = m.links.find(([id]) => id === file);
			if (link) {
				link[1] = 0;
				link[2] = now;
			} else if (m.links.length < MAX_PATHS) m.links.push([file, 0, now]);
		}
	} else restore(l, m, p);
	delete m.pending;
	return true;
}

export function noteSaveFollowup(s, input, now, stateLimit) {
	const l = s.nativeSaves,
		m = member(l, input);
	if (!m || !input.qualified || !invocation(input.toolUseId)) return;
	const bit = input.kind === "read" ? 1 : input.kind === "edit" ? 2 : 0;
	if (!bit) return;
	const r = l.runs.find((r) => r.key === m.root);
	const action = key([m.root, m.actor, "follow", input.toolUseId]);
	if (!r || r.actions.some(([seen]) => seen === action)) return;
	// Remember earlier callbacks too. A repeated pre-handoff read must never earn post-handoff credit.
	if (r.actions.length >= 128) {
		r.actionGapAt = now;
		return;
	}
	r.actions.push([action, now]);
	if (bytes(l) > MAX_BYTES || bytes(s) > stateLimit) {
		r.actions.pop();
		r.actionGapAt = now;
		return;
	}
	if (!m.links.length || (r.actionGapAt > 0 && r.actionGapAt > now - TTL)) return;
	const files = new Set(input.paths.map((p) => key([m.root, p])));
	const links = m.links.filter(([file, previous]) => files.has(file) && !(previous & bit));
	if (!links.length) return;
	for (const link of links) link[1] |= bit;
	bump(l, m.root, bit === 1 ? "followupReads" : "followupEdits");
}

/** Emit only aggregate partial evidence for the caller's live checkout revision. */
export function summarizeNativeSaves(s, now, liveRevision) {
	const l = s?.nativeSaves;
	if (
		!l?.scope ||
		l.version !== 2 ||
		l.revision !== liveRevision ||
		l.scope !== fence(s, liveRevision) ||
		!Array.isArray(l.runs) ||
		l.runs.length > MAX_MEMBERS ||
		!l.runs.every(validRun)
	)
		return null;
	const runs = l.runs
		.filter((r) => r.at <= now && r.at > now - TTL)
		.sort((a, b) => b.at - a.at)
		.map((r) => ({
			runRef: r.key.slice(0, 12),
			...Object.fromEntries(COUNT_NAMES.map((n) => [n, r.counts[n]])),
		}));
	return runs.length ? { coverage: "partial", runs } : null;
}
