/**
 * Keeps the stored project-memory hint in step with the account's access now,
 * for sign-ins from before memory existed. A read-only server call: no token
 * rotates, and only the memory fields of the credentials file ever change. The
 * same daily call also brings npm's latest proxy release, which the
 * session-start update notice reads (runtime/update-notice.mjs).
 */
import { randomUUID } from "node:crypto";
import { readFileSync, watch, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import { readUpdateState, writeUpdateState } from "../runtime/update-notice.mjs";
import { boundedJson } from "./auth.js";
import {
	acquireCredentialsLock,
	CREDENTIALS_PATH,
	CREDENTIALS_READ_LIMIT,
	type Credentials,
	cleanMemoryIndexes,
	cleanupStagedMemoryIndex,
	type MemoryCatalog,
	type MemoryRow,
	memoryIndexBound,
	memoryIndexDamaged,
	memoryRepairPath,
	readCredentials,
	readMemoryIndex,
	stageCoverage,
	writeCredentials,
} from "./credentials.js";
import { DEFAULT_SERVER, memoryCatalog, memoryDigest, validMemoryHint } from "./helpers.js";
import { sameCredentialSnapshot } from "./refresh.js";
import { getPackageVersion } from "./version.js";

/** Re-check a complete hint once a day; after a failed or incomplete check, wait an hour. */
const RECHECK_MS = 24 * 3_600_000;
const RETRY_MS = 3_600_000;
/** How long a check in flight holds off other proxies; one cut short by its session ending frees up after it. */
const CLAIM_MS = 3 * 60_000;
const TIMEOUT_MS = 5_000;
const SESSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The time before which no proxy sharing this file starts another check (recorded beside it). */
function blockedUntil(path: string): number {
	try {
		return Number(readFileSync(`${path}.memory-check`, "utf8")) || 0;
	} catch {
		return 0;
	}
}

/** Never throws: a marker that can't be written only means another check may start sooner. */
function holdOff(path: string, until: number): void {
	try {
		writeFileSync(`${path}.memory-check`, String(until), { mode: 0o600 });
	} catch {
		// ALLOWED-CATCH: the marker is an optimization; the check itself is optional
	}
}

type Coverage = { rows: MemoryRow[]; catalog: MemoryCatalog; prefix: MemoryRow[] };
const key = (row: MemoryRow) => row.repo.toLowerCase();
const cursorValid = (value: unknown): value is string =>
	typeof value === "string" && /^[!-~]{1,256}$/.test(value);

/** Bind each continuation to one ordered, authorized result. Never merge two snapshots. */
function extend(raw: unknown, inline: unknown, prior?: Coverage): Coverage | undefined {
	const catalog = memoryCatalog(raw);
	const page = raw as { offset: unknown; entries: unknown; next: unknown };
	const prefix = validMemoryHint(inline);
	if (
		!catalog ||
		(inline !== undefined && (!Array.isArray(inline) || prefix.length !== inline.length)) ||
		prefix.length > 200 ||
		!Array.isArray(page.entries) ||
		page.entries.length > 200
	)
		return;
	const entries = validMemoryHint(page.entries);
	if (entries.length !== page.entries.length) return;
	// The legacy byte budget can change even if the eligible repos do not.
	// A new boundary restarts the ordered stream at its own validated prefix.
	const resume =
		prior &&
		prior.catalog.digest === catalog.digest &&
		!(page.offset === prefix.length && prefix.length !== prior.catalog.prefix);
	const start = resume ? prior.rows : prefix;
	if (
		page.offset !== start.length ||
		(resume &&
			(prior.catalog.total !== catalog.total ||
				memoryDigest(prefix) !== memoryDigest(start.slice(0, prefix.length))))
	)
		return;
	const rows = start.concat(entries);
	if (rows.length > catalog.total || new Set(rows.map(key)).size !== rows.length) return;
	if (rows.length === catalog.total) {
		if (page.next !== null || memoryDigest(rows) !== catalog.digest) return;
	} else {
		if (!entries.length || !cursorValid(page.next) || (resume && page.next === prior.catalog.next))
			return;
		catalog.next = page.next;
		catalog.prefix = prefix.length;
	}
	return { catalog, rows, prefix };
}

function resumeCoverage(path: string, creds: Credentials): Coverage | undefined {
	const catalog = creds.project_memory_catalog;
	if (!memoryCatalog(catalog) || !catalog || !cursorValid(catalog.next)) return;
	const rows = readMemoryIndex(path, creds);
	if (rows && rows.length < catalog.total) return { rows, catalog, prefix: [] };
}

function needsCoverage(path: string, creds: Credentials): boolean {
	const catalog = creds.project_memory_catalog;
	if (!catalog || !memoryCatalog(catalog) || catalog.next) return true;
	// An older version saved this empty list without its reason. Ask once: Memory may be off.
	if (catalog.total === 0 && creds.project_memory_off === undefined) return true;
	if (
		!creds.project_memory_index &&
		(!Array.isArray(creds.project_memory ?? []) ||
			(creds.project_memory?.length ?? 0) !== catalog.total ||
			validMemoryHint(creds.project_memory).length !== catalog.total)
	)
		return true;
	return creds.project_memory_index
		? !memoryIndexBound(path, creds) ||
				creds.project_memory_index.count !== catalog.total ||
				memoryIndexDamaged(path, creds)
		: memoryDigest(creds.project_memory ?? []) !== catalog.digest;
}

/**
 * Ask the server for this sign-in's current memory hint and store it.
 *
 * @param server - Pharaoh server origin; only production carries hints
 * @param options.force - Skip the daily and hourly waits (the installer)
 * @param options.path - Credentials file (tests)
 * @param options.rounds - Calls allowed when the server asks to retry (about a minute apart)
 * @param options.background - Inside a running proxy: the waits never keep the process alive
 * @param options.onPartial - Called when an incomplete answer adds proven repos, so hooks turn on before the check finishes
 * @returns The updated credentials, or null when nothing changed on disk
 */
export async function updateMemoryHint(
	server: string,
	{
		force = false,
		path = CREDENTIALS_PATH,
		rounds = 12,
		background = false,
		onPartial,
		expected,
	}: {
		force?: boolean;
		path?: string;
		rounds?: number;
		background?: boolean;
		onPartial?: (creds: Credentials) => void;
		expected?: Credentials;
	} = {},
): Promise<Credentials | null> {
	if (server !== DEFAULT_SERVER) return null;
	const now = Date.now();
	const directory = dirname(path);
	const claimed = await withLock(path, () => {
		const creds = readCredentials(path);
		if (
			!creds ||
			new URL(creds.sse_url).origin !== DEFAULT_SERVER ||
			(expected && !sameSignIn(creds, expected))
		)
			return null;
		const checked = Date.parse(creds.project_memory_checked_at ?? "") || 0;
		const released = Date.parse(String(readUpdateState(directory)?.release_checked_at ?? "")) || 0;
		const releaseDue = !(now - released < RECHECK_MS);
		if (
			!force &&
			((now - checked < RECHECK_MS && !releaseDue && !(expected && needsCoverage(path, creds))) ||
				now < blockedUntil(path))
		)
			return null;
		// One check at a time across every proxy sharing this file. The claim is short,
		// so a check cut short (its session ended) doesn't hold the next one off for an hour.
		// The day's release stamp is written only after a successful response, so an outage stays retryable.
		holdOff(path, now + CLAIM_MS);
		return { creds, releaseDue };
	});
	if (!claimed) return null;
	const { creds: before, releaseDue } = claimed;
	// A check of many repos completes over several calls: follow the server's retry hint.
	let body: {
		project_memory?: unknown;
		project_memory_index?: unknown;
		project_memory_checked?: unknown;
		project_memory_off?: unknown;
		project_memory_retry_after_ms?: unknown;
		proxy_release?: { latest?: unknown };
	};
	let partial: Credentials | null = null;
	let coverage = resumeCoverage(path, before);
	let unsaved: Coverage | undefined;
	let restarts = 0;
	const finish = async (delay: number) => {
		// A throttled or interrupted GET must not discard the latest accepted cursor.
		if (unsaved) {
			const committed = await store(path, partial ?? before, unsaved.rows, true, now, unsaved);
			if (!committed) return null;
			partial = committed;
			onPartial?.(committed);
		}
		await withLock(path, () => {
			const current = readCredentials(path);
			if (current && stillCurrent(current, partial ?? before)) holdOff(path, Date.now() + delay);
		});
		return partial;
	};
	for (let round = 1; ; round++) {
		// Only the first call of a check that claimed the day's release asks for it.
		const asksRelease = round === 1 && releaseDue;
		try {
			const query = asksRelease ? `?proxy=${encodeURIComponent(getPackageVersion())}` : "";
			const res = await pharaohFetch(`${server}/device/project-memory${query}`, {
				headers: {
					Authorization: `Bearer ${before.access_token}`,
					"X-Pharaoh-Memory-Index": "1",
					...(coverage?.catalog.next ? { "X-Pharaoh-Memory-Cursor": coverage.catalog.next } : {}),
				},
				redirect: "error",
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			if (!res.ok) {
				void res.body?.cancel().catch(() => undefined);
				const retry = Number(res.headers.get("retry-after"));
				if (res.status === 429) return finish(Math.min(RETRY_MS, (retry > 0 ? retry : 60) * 1000));
				return finish(RETRY_MS);
			}
			body = (await boundedJson(res, 128 * 1024)) as typeof body;
		} catch {
			return finish(RETRY_MS);
		}
		// A failed fetch never reaches here, so the day stays open. The retry marker holds the next
		// check off for an hour, so a down registry is not asked again in a tight loop.
		const published = body?.proxy_release?.latest;
		const latest =
			typeof published === "string" && /^\d+\.\d+\.\d+$/.test(published) ? published : undefined;
		if (asksRelease)
			await withLock(path, () => {
				const current = readCredentials(path);
				if (!current || !stillCurrent(current, before)) return;
				return writeUpdateState(
					{
						...(latest ? { latest } : {}),
						release_checked_at: new Date(now).toISOString(),
					},
					directory,
				);
			});
		const wait = Number(body?.project_memory_retry_after_ms);
		if (body?.project_memory_checked === true) {
			unsaved = undefined;
			const negotiated = body.project_memory_index !== undefined;
			const off = body.project_memory_off === true;
			const previous = partial ?? before;
			const batch = negotiated
				? extend(body.project_memory_index, body.project_memory, coverage)
				: undefined;
			// A legacy answer or invalid extension cannot vouch for old overflow.
			if (!batch) {
				partial = await store(
					path,
					previous,
					body.project_memory,
					true,
					now,
					undefined,
					negotiated,
					off,
				);
				return finish(RETRY_MS);
			}
			const restarted =
				!!coverage &&
				(coverage.catalog.digest !== batch.catalog.digest ||
					coverage.catalog.prefix !== batch.prefix.length);
			coverage = batch;
			const more = !!batch.catalog.next;
			// Publish first positives promptly. Checkpoint large assemblies at each batch boundary.
			if (!more || round === 1 || restarted || round >= rounds) {
				partial = await store(path, previous, batch.rows, true, now, batch, false, off);
				if (!partial) return null;
				if (!partial.project_memory_catalog) return finish(RETRY_MS);
				if (!more) return finish(0);
				onPartial?.(partial);
				if (restarted && ++restarts >= 2) return finish(60000);
				if (round >= rounds) return finish(100);
			} else unsaved = batch;
			continue;
		}
		coverage = undefined;
		unsaved = undefined;
		// Proven repos turn their hooks on now; the check carries on for the rest.
		const incoming = body?.project_memory;
		if (Array.isArray(incoming) && incoming.length) {
			const stored = await store(path, partial ?? before, incoming, false, now);
			if (stored) {
				partial = stored;
				onPartial?.(stored);
			}
		}
		if (!(wait > 0) || round >= rounds) break;
		// Still checking: keep the claim alive through the wait.
		const active = await withLock(path, () => {
			const disk = readCredentials(path);
			if (!disk || !stillCurrent(disk, partial ?? before)) return false;
			holdOff(path, Date.now() + Math.min(wait, 120_000) + CLAIM_MS);
			return true;
		});
		if (!active) return null;
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, Math.min(wait, 120_000));
			// A running proxy must not stay up for this wait; the installer must, or Node exits mid-await.
			if (background) timer.unref();
		});
	}
	return finish(RETRY_MS);
}

/**
 * Record the installed proxy version for the session-start update notice, under
 * the credentials lock the daily check writes under too.
 *
 * @param version - The version the installer registered
 * @param path - Credentials file; the notice's state file sits beside it
 * @returns true when recorded
 */
export async function recordInstalledVersion(
	version: string,
	path = CREDENTIALS_PATH,
): Promise<boolean> {
	return (await withLock(path, () => writeUpdateState({ version }, dirname(path)))) === true;
}

/** A peer may renew both tokens or enable runtime observations on an existing sign-in. */
export function sameSignIn(current: Credentials, before: Credentials): boolean {
	const generation = current.native_feed_generation;
	const bound = typeof generation === "string" && SESSION.test(generation);
	const firstRuntime =
		bound &&
		before.runtime_session === undefined &&
		typeof current.runtime_session === "string" &&
		SESSION.test(current.runtime_session);
	return (
		((sameCredentialSnapshot(current, before) && current.expires_at === before.expires_at) ||
			(bound && current.sse_url === before.sse_url)) &&
		current.github_login === before.github_login &&
		generation === before.native_feed_generation &&
		(current.runtime_session === before.runtime_session || firstRuntime) &&
		current.project_memory_signed_in_at === before.project_memory_signed_in_at
	);
}

/** Require the exact tokens and published coverage before writing or repairing a sign-in. */
export function stillCurrent(current: Credentials, before: Credentials): boolean {
	return (
		sameSignIn(current, before) &&
		current.runtime_session === before.runtime_session &&
		sameCredentialSnapshot(current, before) &&
		current.expires_at === before.expires_at &&
		JSON.stringify(current.project_memory_catalog) ===
			JSON.stringify(before.project_memory_catalog) &&
		JSON.stringify(current.project_memory_index) === JSON.stringify(before.project_memory_index) &&
		JSON.stringify(current.project_memory_pending) ===
			JSON.stringify(before.project_memory_pending) &&
		current.project_memory_status === before.project_memory_status &&
		current.project_memory_session === before.project_memory_session &&
		current.project_memory_capture_session === before.project_memory_capture_session &&
		current.project_memory_undo_session === before.project_memory_undo_session &&
		current.project_memory_checked_at === before.project_memory_checked_at &&
		JSON.stringify(current.project_memory) === JSON.stringify(before.project_memory)
	);
}

/**
 * Write the memory fields only. A complete check replaces the hint (an empty one
 * clears it) and records the check; an incomplete one adds the repos it proved.
 */
async function store(
	path: string,
	before: Credentials,
	incoming: unknown,
	complete: boolean,
	now: number,
	batch?: Coverage,
	discontinuity = false,
	off = false,
): Promise<Credentials | null> {
	const indexed = before.project_memory_index ? readMemoryIndex(path, before) : undefined;
	// A newer check may have finished while this one was waiting for the initial lock.
	if (Date.parse(before.project_memory_checked_at ?? "") > now) return null;
	const {
		project_memory: stored,
		project_memory_status: status,
		project_memory_session: session,
		project_memory_capture_session: capture = session,
		...rest
	} = before;
	const hint = validMemoryHint(incoming);
	const previous = indexed ?? validMemoryHint(stored);
	delete rest.project_memory_index;
	delete rest.project_memory_pending;
	delete rest.project_memory_catalog;
	delete rest.project_memory_off;
	if (!complete && !hint.length && !previous.length) return null;

	const prior = new Set(previous.map(key));
	// Old rows are evidence for checking queued capture continuity, never a
	// lookup grant. Keep them separate from the active pages until replacement.
	const pending = before.project_memory_pending
		? readMemoryIndex(path, { ...before, project_memory_index: before.project_memory_pending })
		: undefined;
	const proof = [...previous, ...(pending ?? []).filter((row) => !prior.has(key(row)))];
	const seen = new Set(hint.map(key));
	const remaining = batch?.catalog.next ? proof.filter((row) => !seen.has(key(row))) : [];
	const known = complete ? hint : [...previous, ...hint.filter((entry) => !prior.has(key(entry)))];
	const positions = new Map(known.map((entry, i) => [key(entry), i + 1]));
	const validBinding =
		typeof session === "string" &&
		SESSION.test(session) &&
		typeof capture === "string" &&
		SESSION.test(capture);
	// Every raw row must contribute a distinct, valid repository. Checking only
	// filtered rows would hide a duplicate whose revision was malformed.
	const continuous =
		validBinding &&
		Array.isArray(incoming) &&
		seen.size === incoming.length &&
		!discontinuity &&
		(!before.project_memory_pending || !!pending) &&
		(before.project_memory_index ? !!indexed : previous.length === stored?.length) &&
		prior.size === previous.length &&
		positions.size === known.length;
	// Readiness includes revisions. Capture depends only on continuous membership.
	// The last previously known position must still fit after serialization.
	let retained = 0;
	for (const row of proof) {
		const index = positions.get(key(row));
		if (!index) {
			retained = 0;
			break;
		}
		retained = Math.max(index, retained);
	}
	const keepCapture = continuous && (retained > 0 || remaining.length > 0);
	const same = continuous && JSON.stringify(previous) === JSON.stringify(known);
	const readiness = same && session ? session : randomUUID();
	// Older grants used capture as their sole identity. Retain it for undo
	// before retiring proof, including when no repositories remain.
	if (
		validBinding &&
		!keepCapture &&
		rest.native_feed_generation === undefined &&
		rest.runtime_session === undefined &&
		rest.project_memory_undo_session === undefined
	) {
		rest.project_memory_undo_session = capture;
	}
	const next: Credentials = {
		...rest,
		...(!complete && !hint.length && status ? { project_memory_status: status } : {}),
		...(complete && !known.length ? { project_memory_off: off } : {}),
		...(known.length
			? {
					project_memory: batch?.prefix ?? known,
					project_memory_session: readiness,
					...(keepCapture && capture !== readiness
						? { project_memory_capture_session: capture }
						: {}),
				}
			: {}),
		...(complete
			? { project_memory_checked_at: batch?.catalog.next ? undefined : new Date(now).toISOString() }
			: {}),
	};
	if (batch) next.project_memory_catalog = batch.catalog;
	// A broken extension or a failed disk write proves nothing about absent repos.
	// Keep installed hooks quiet until a complete server answer confirms removal.
	else if (discontinuity) delete next.project_memory_checked_at;
	if (remaining.length && !stageCoverage(next, path, remaining, true))
		return store(path, before, batch?.prefix, true, now, undefined, true);
	if (
		(batch || (!complete && indexed)) &&
		known.length &&
		(!complete ||
			known.length !== batch?.prefix.length ||
			Buffer.byteLength(JSON.stringify(next)) > CREDENTIALS_READ_LIMIT)
	) {
		if (!complete) next.project_memory = stored;
		if (!stageCoverage(next, path, known)) {
			if (next.project_memory_pending)
				cleanupStagedMemoryIndex(path, next.project_memory_pending.generation);
			if (!complete) return null;
			return store(path, before, batch?.prefix, true, now, undefined, true);
		}
	}
	const stages = [next.project_memory_index, next.project_memory_pending];
	const saved = await withLock(path, (owned) => {
		const valid = () => {
			const disk = readCredentials(path);
			return !!disk && stillCurrent(disk, before) && owned();
		};
		if (!valid()) return null;
		return writeCredentials(next, path, undefined, retained, valid);
	});
	for (const stage of stages) {
		if (
			stage &&
			stage.generation !== saved?.project_memory_index?.generation &&
			stage.generation !== saved?.project_memory_pending?.generation
		)
			cleanupStagedMemoryIndex(path, stage.generation);
	}
	if (saved && (saved.project_memory_index || before.project_memory_index))
		cleanMemoryIndexes(path, saved.project_memory_pending?.generation);
	return saved;
}

/** Run `work` holding the credentials lock; any failure means "nothing changed". */
async function withLock<T>(
	path: string,
	work: (owned: () => boolean) => T | null,
): Promise<T | null> {
	let release: Awaited<ReturnType<typeof acquireCredentialsLock>>;
	try {
		release = await acquireCredentialsLock(path);
	} catch {
		return null;
	}
	try {
		return work(release.owned);
	} catch {
		return null;
	} finally {
		release();
	}
}

/** One claim per profile, but each running proxy must adopt a peer's publication. */
export function watchMemoryHint(
	server: string,
	publish: (creds: Credentials) => void,
	expected: Credentials,
	path = CREDENTIALS_PATH,
): () => void {
	if (server !== DEFAULT_SERVER) return () => {};
	let closed = false,
		running = false;
	let starting = true;
	let adopted = expected;
	let timer: NodeJS.Timeout | undefined;
	let watcher: ReturnType<typeof watch> | undefined;
	function stop() {
		closed = true;
		clearTimeout(timer);
		watcher?.close();
	}
	function adopt() {
		if (closed) return;
		const current = readCredentials(path);
		if (!current || !sameSignIn(current, adopted)) {
			stop();
			return;
		}
		if (!stillCurrent(current, adopted)) {
			adopted = current;
			publish(current);
		}
		return current;
	}
	function schedule(delay: number) {
		if (closed) return;
		clearTimeout(timer);
		timer = setTimeout(check, delay).unref();
	}
	async function check() {
		if (closed || running) return;
		running = true;
		try {
			const current = adopt();
			if (!current) return;
			const now = Date.now();
			const due =
				needsCoverage(path, current) ||
				!(now - Date.parse(current.project_memory_checked_at ?? "") < RECHECK_MS) ||
				!(
					now - Date.parse(String(readUpdateState(dirname(path))?.release_checked_at)) <
					RECHECK_MS
				);
			if (due && blockedUntil(path) <= now) {
				await updateMemoryHint(server, {
					path,
					expected: current,
					background: true,
					onPartial: adopt,
				});
				adopt();
			}
		} catch {
			// A failed background check never blocks startup or a prompt.
		} finally {
			running = false;
			const left = blockedUntil(path) - Date.now();
			// A peer can finish while the OS is still registering the watch.
			// Reconcile once after startup even when that first event was lost.
			const interval = starting ? 250 : 30_000;
			starting = false;
			schedule(left > 0 ? Math.min(left + 1, interval) : interval);
		}
	}
	try {
		const profile = basename(path);
		const repairs = basename(memoryRepairPath(path));
		watcher = watch(dirname(path), { persistent: false }, (_, file) => {
			if (!file || file === profile || file.startsWith(repairs)) schedule(10);
		});
		watcher.on("error", () => watcher?.close());
	} catch {
		// Periodic reconciliation also covers a missed directory event.
	}
	void check();
	return stop;
}
