/**
 * Keeps the stored project-memory hint in step with the account's access now,
 * for sign-ins from before memory existed. A read-only server call: no token
 * rotates, and only the memory fields of the credentials file ever change. The
 * same daily call also brings npm's latest proxy release, which the
 * session-start update notice reads (runtime/update-notice.mjs).
 */
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import { readUpdateState, writeUpdateState } from "../runtime/update-notice.mjs";
import {
	acquireCredentialsLock,
	CREDENTIALS_PATH,
	type Credentials,
	readCredentials,
	writeCredentials,
} from "./credentials.js";
import { DEFAULT_SERVER, validMemoryHint } from "./helpers.js";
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
	}: {
		force?: boolean;
		path?: string;
		rounds?: number;
		background?: boolean;
		onPartial?: (creds: Credentials) => void;
	} = {},
): Promise<Credentials | null> {
	if (server !== DEFAULT_SERVER) return null;
	const now = Date.now();
	const directory = dirname(path);
	const claimed = await withLock(path, () => {
		const creds = readCredentials(path);
		if (!creds || new URL(creds.sse_url).origin !== DEFAULT_SERVER) return null;
		const checked = Date.parse(creds.project_memory_checked_at ?? "") || 0;
		const released = Date.parse(String(readUpdateState(directory)?.release_checked_at ?? "")) || 0;
		const releaseDue = !(now - released < RECHECK_MS);
		if (!force && ((now - checked < RECHECK_MS && !releaseDue) || now < blockedUntil(path)))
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
		project_memory_checked?: unknown;
		project_memory_retry_after_ms?: unknown;
		proxy_release?: { latest?: unknown };
	};
	let partial: Credentials | null = null;
	const failed = () => {
		holdOff(path, Date.now() + RETRY_MS);
		return partial;
	};
	for (let round = 1; ; round++) {
		// Only the first call of a check that claimed the day's release asks for it.
		const asksRelease = round === 1 && releaseDue;
		try {
			const query = asksRelease ? `?proxy=${encodeURIComponent(getPackageVersion())}` : "";
			const res = await pharaohFetch(`${server}/device/project-memory${query}`, {
				headers: { Authorization: `Bearer ${before.access_token}` },
				redirect: "error",
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			if (!res.ok) return failed();
			body = (await res.json()) as typeof body;
		} catch {
			return failed();
		}
		// A failed fetch never reaches here, so the day stays open. failed() holds the next
		// check off for an hour, so a down registry is not asked again in a tight loop.
		const published = body?.proxy_release?.latest;
		const latest =
			typeof published === "string" && /^\d+\.\d+\.\d+$/.test(published) ? published : undefined;
		if (asksRelease)
			await withLock(path, () =>
				writeUpdateState(
					{
						...(latest ? { latest } : {}),
						release_checked_at: new Date(now).toISOString(),
					},
					directory,
				),
			);
		const wait = Number(body?.project_memory_retry_after_ms);
		if (body?.project_memory_checked === true) break;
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
		holdOff(path, Date.now() + Math.min(wait, 120_000) + CLAIM_MS);
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, Math.min(wait, 120_000));
			// A running proxy must not stay up for this wait; the installer must, or Node exits mid-await.
			if (background) timer.unref();
		});
	}
	if (body?.project_memory_checked !== true) return failed();
	return store(path, partial ?? before, body.project_memory, true, now);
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

/** A late response must not restore a repo removed by another check, even for the same login. */
function stillCurrent(current: Credentials, before: Credentials): boolean {
	return (
		sameCredentialSnapshot(current, before) &&
		current.github_login === before.github_login &&
		current.native_feed_generation === before.native_feed_generation &&
		current.runtime_session === before.runtime_session &&
		current.project_memory_session === before.project_memory_session &&
		current.project_memory_capture_session === before.project_memory_capture_session &&
		current.project_memory_undo_session === before.project_memory_undo_session &&
		current.project_memory_signed_in_at === before.project_memory_signed_in_at &&
		current.project_memory_checked_at === before.project_memory_checked_at &&
		JSON.stringify(current.project_memory) === JSON.stringify(before.project_memory)
	);
}

/**
 * Write the memory fields only. A complete check replaces the hint (an empty one
 * clears it) and records the check; an incomplete one adds the repos it proved.
 */
function store(
	path: string,
	before: Credentials,
	incoming: unknown,
	complete: boolean,
	now: number,
): Promise<Credentials | null> {
	return withLock(path, () => {
		const current = readCredentials(path);
		if (!current || !stillCurrent(current, before)) return null;
		// A newer check may have finished while this one was waiting for the initial lock.
		if (Date.parse(current.project_memory_checked_at ?? "") > now) return null;
		const {
			project_memory: stored,
			project_memory_status: status,
			project_memory_session: session,
			project_memory_capture_session: capture = session,
			...rest
		} = current;
		const hint = validMemoryHint(incoming);
		const previous = validMemoryHint(stored);
		if (!complete && !hint.length && !previous.length) return null;
		const key = (entry: { repo: string }) => entry.repo.toLowerCase();
		const prior = new Set(previous.map(key));
		const known = complete
			? hint
			: [...previous, ...hint.filter((entry) => !prior.has(key(entry)))];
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
			new Set(hint.map(key)).size === incoming.length &&
			previous.length === stored?.length &&
			prior.size === previous.length &&
			positions.size === known.length;
		// Readiness includes revisions. Capture depends only on continuous membership.
		// The last previously known position must still fit after serialization.
		let retained = 0;
		for (const repo of prior) {
			const index = positions.get(repo);
			if (!index) {
				retained = 0;
				break;
			}
			retained = Math.max(index, retained);
		}
		const same = continuous && JSON.stringify(previous) === JSON.stringify(known);
		const readiness = same && session ? session : randomUUID();
		// Older grants used capture as their sole identity. Retain it for undo
		// before retiring proof, including when no repositories remain.
		if (
			validBinding &&
			!(retained && continuous) &&
			rest.native_feed_generation === undefined &&
			rest.runtime_session === undefined &&
			rest.project_memory_undo_session === undefined
		) {
			rest.project_memory_undo_session = capture;
		}
		const next: Credentials = {
			...rest,
			...(!complete && !hint.length && status ? { project_memory_status: status } : {}),
			...(known.length
				? {
						project_memory: known,
						project_memory_session: readiness,
						...(retained && continuous && capture !== readiness
							? { project_memory_capture_session: capture }
							: {}),
					}
				: {}),
			...(complete ? { project_memory_checked_at: new Date(now).toISOString() } : {}),
		};
		return writeCredentials(next, path, undefined, retained);
	});
}

/** Run `work` holding the credentials lock; any failure means "nothing changed". */
async function withLock<T>(path: string, work: () => T | null): Promise<T | null> {
	let release: () => void;
	try {
		release = await acquireCredentialsLock(path);
	} catch {
		return null;
	}
	try {
		return work();
	} catch {
		return null;
	} finally {
		release();
	}
}
