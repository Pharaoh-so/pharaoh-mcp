/**
 * Credential storage for Pharaoh MCP proxy — persists device flow tokens to ~/.pharaoh/credentials.json.
 * File permissions: 0600 (credentials.json, its lock and temp files), 0700 (~/.pharaoh/).
 *
 * Every proxy on a machine shares this file and the one OAuth session behind it, so
 * refreshes take a lock (acquireCredentialsLock) and writes are atomic.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	beginFeedSignIn,
	bootstrapFeedSignIn,
	commitFeedSignIn,
	readFeedSignIn,
	withdrawFeedSignIn,
} from "../runtime/feed-signin.mjs";

// Hook pins place credentials.js in runtime/ beside the bundle's memory-api.mjs.
// In the package, credentials.js lives under dist/ and the helper under project-memory/.
const MEMORY_API = new URL(
	new URL(".", import.meta.url).pathname.endsWith("/runtime/")
		? "../memory-api.mjs"
		: "../project-memory/memory-api.mjs",
	import.meta.url,
).href;

/** How long to wait for another proxy's refresh — longer than the 15s stale lock threshold. */
const LOCK_WAIT_MS = 20_000;

/** How often to check whether the lock is free. */
const LOCK_POLL_MS = 50;

/**
 * Current credential schema version. v2 adds refresh_token + refresh_expires_at
 * so the proxy can silently renew access tokens. v1 files parse as null, which
 * forces one re-auth on upgrade — unavoidable because v1 never had a refresh
 * token to upgrade from.
 */
const SCHEMA_VERSION = 2;
// The runtime, memory and feed hooks reject larger files.
export const CREDENTIALS_READ_LIMIT = 65_536;

export type MemoryRow = { repo: string; revision: string | null };
export type MemoryCatalog = {
	version: 1;
	total: number;
	digest: string;
	prefix?: number;
	next?: string;
};
type MemoryIndex = { generation: string; root: string; count: number; binding: string };
// The package and immutable hooks both ship this dependency-free leaf.
export const {
	stageMemoryIndex,
	bindMemoryIndex,
	memoryIndexBound,
	cleanMemoryIndexes,
	purgeMemoryIndexes,
	cleanupStagedMemoryIndex,
	firstMemoryIndexHint,
	lookupMemoryIndex,
	readMemoryIndex,
	memoryIndexDamaged,
	memoryRepairPath,
}: {
	stageMemoryIndex: (path: string, rows: MemoryRow[]) => MemoryIndex;
	bindMemoryIndex: (path: string, creds: Credentials, index: MemoryIndex) => MemoryIndex;
	memoryIndexBound: (path: string, creds: Credentials) => boolean;
	cleanMemoryIndexes: (path: string, keep?: string) => void;
	purgeMemoryIndexes: (path: string) => void;
	cleanupStagedMemoryIndex: (path: string, generation: string) => void;
	firstMemoryIndexHint: (path: string, creds: Credentials) => MemoryRow | undefined;
	lookupMemoryIndex: (path: string, creds: Credentials, repo: string) => MemoryRow | undefined;
	readMemoryIndex: (path: string, creds: Credentials) => MemoryRow[] | undefined;
	memoryIndexDamaged: (path: string, creds: Credentials) => boolean;
	memoryRepairPath: (path: string, generation?: string) => string;
} = await import(new URL("client-settings.mjs", MEMORY_API).href);

/** Stored credential shape. */
export interface Credentials {
	/** Only set on the separate origin-bound design credential. */
	designScope?: "design:read" | "design:draft";
	version: typeof SCHEMA_VERSION;
	access_token: string;
	/** Refresh token used by refreshIfNeeded() to renew the access token. */
	refresh_token: string;
	/** ISO 8601 timestamp when the access token expires. */
	expires_at: string;
	/** ISO 8601 timestamp when the refresh token itself expires. */
	refresh_expires_at: string;
	/** Original access token TTL in seconds (from the token response). */
	expires_in: number;
	sse_url: string;
	github_login: string | null;
	tenant_name: string | null;
	repos: string[];
	/** Full mapped count when the display list on disk is shortened. */
	repo_count?: number;
	/** Device sign-in hint only; the server authorizes every memory operation. */
	project_memory?: MemoryRow[];
	project_memory_catalog?: MemoryCatalog;
	/** Local references only. Device responses never supply a path or generation. */
	project_memory_index?: MemoryIndex;
	project_memory_pending?: MemoryIndex;
	project_memory_status?: "unavailable";
	/** Whether an empty list means the person has Memory off. Absent if an older version saved it. */
	project_memory_off?: boolean;
	/** Local readiness binding, stable only across refreshes of this sign-in. */
	project_memory_session?: string;
	/** Capture can outlive readiness. Absent on older sign-ins, where both used the same UUID. */
	project_memory_capture_session?: string;
	/** Retain a pre-feed sign-in's Undo identity when a map change invalidates capture. */
	project_memory_undo_session?: string;
	/** A legacy receipt can only describe a save started during this sign-in. */
	project_memory_signed_in_at?: number;
	/** When the server last answered the hint completely (memory-hint.ts); absent before 0.3.80. */
	project_memory_checked_at?: string;
	/** Private installation binding, preserved across refresh and replaced on a new sign-in. */
	runtime_session?: string;
	/** Explicit sign-in fence for optional native context; preserved by ordinary refreshes. */
	native_feed_generation?: string;
}

/** Default credential file path (route-grep-hook.ts checks the same file to know Pharaoh is signed in). */
export const CREDENTIALS_PATH = join(homedir(), ".pharaoh", "credentials.json");

/** Size belongs to this read. A second stat could describe a replacement sign-in. */
export interface CredentialSnapshot {
	creds: Credentials;
	bytes?: number;
}

/**
 * The standalone memory hook has no CLI modules. Startup supplies its guard during setup.
 * The guard returns false for other profiles and throws on a missing or restricted target.
 */
export const profileWrites = new AsyncLocalStorage<(directory: string, path?: string) => boolean>();

/** Old sign-ins store the complete list. Later writes may shorten it again. */
export function mappedRepoCount({ repo_count, repos }: Credentials): number {
	return repo_count !== undefined && Number.isSafeInteger(repo_count) && repo_count >= repos.length
		? repo_count
		: repos.length;
}

/** Keep the original Undo owner before adding a binding or retiring a legacy hint. */
export function preserveUndoIdentity(creds: Credentials): void {
	if (
		creds.native_feed_generation === undefined &&
		creds.project_memory_undo_session === undefined
	) {
		for (const field of [
			"runtime_session",
			"project_memory_capture_session",
			"project_memory_session",
		] as const) {
			if (creds[field] !== undefined) {
				creds.project_memory_undo_session = creds[field];
				return;
			}
		}
	}
}

/** Keep the sign-in intact. Only local hints and their bindings can be shortened or retired. */
function serializeCredentials(
	creds: Credentials,
	retained: number,
	indexed = false,
): [Credentials, string] {
	const original = JSON.stringify(creds, null, "\t");
	if (Buffer.byteLength(original) <= CREDENTIALS_READ_LIMIT) return [creds, original];
	const minimal = JSON.stringify(creds);
	if (Buffer.byteLength(minimal) <= CREDENTIALS_READ_LIMIT) return [creds, minimal];

	// Prefer the memory hint to display names. Partial hint refreshes can also
	// accumulate more entries than an ordinary sign-in would return.
	const stored: Credentials = { ...creds, repo_count: mappedRepoCount(creds) };
	for (const key of ["repos", "project_memory"] as const) {
		const entries = stored[key];
		if (!entries?.length) continue;
		// Reserve the legacy identity's bytes before calculating the retained prefix.
		if (key === "project_memory") {
			const compact = JSON.stringify(stored);
			if (Buffer.byteLength(compact) <= CREDENTIALS_READ_LIMIT) return [stored, compact];
			preserveUndoIdentity(stored);
		}
		let low = 0;
		let high = entries.length;
		let best: string | undefined;
		while (low <= high) {
			const count = Math.floor((low + high) / 2);
			const candidate = JSON.stringify({ ...stored, [key]: entries.slice(0, count) });
			if (Buffer.byteLength(candidate) <= CREDENTIALS_READ_LIMIT) {
				best = candidate;
				low = count + 1;
			} else {
				high = count - 1;
			}
		}
		if (best !== undefined) {
			const saved: Credentials = JSON.parse(best);
			// A larger token or a new binding can displace a previously retained repo.
			// Never let adding it back revive proof from before that gap.
			const count = saved.project_memory?.length ?? 0;
			if (
				!indexed &&
				(count < retained || (count === 0 && creds.project_memory?.length)) &&
				(saved.project_memory_session || saved.project_memory_capture_session)
			) {
				saved.project_memory_session = count ? randomUUID() : undefined;
				delete saved.project_memory_capture_session;
				best = JSON.stringify(saved);
				if (Buffer.byteLength(best) > CREDENTIALS_READ_LIMIT) break;
			}
			return [saved, best];
		}
		stored[key] = [];
	}
	throw new Error("Sign-in data exceeds the credentials file size limit.");
}

/** A failed optional write must never cost a user a consumed device grant or token rotation. */
function inlineFallback(creds: Credentials): Credentials {
	const copy = { ...creds };
	delete copy.project_memory_catalog;
	delete copy.project_memory_pending;
	delete copy.project_memory_checked_at;
	if (copy.project_memory_index) {
		preserveUndoIdentity(copy);
		delete copy.project_memory_index;
		delete copy.project_memory_capture_session;
		if (copy.project_memory?.length) copy.project_memory_session = randomUUID();
		else delete copy.project_memory_session;
	}
	return copy;
}

/** Call before taking the publication lock. The generation isn't discoverable until rename. */
export function stageCoverage(
	creds: Credentials,
	path: string,
	rows: MemoryRow[],
	pending = false,
): boolean {
	let staged: MemoryIndex | undefined;
	try {
		staged = stageMemoryIndex(path, rows);
		const index = bindMemoryIndex(path, creds, staged);
		if (pending) creds.project_memory_pending = index;
		else creds.project_memory_index = index;
		return true;
	} catch {
		if (staged) cleanupStagedMemoryIndex(path, staged.generation);
		return false;
	}
}

function serializeProfile(
	creds: Credentials,
	path: string,
	retained: number,
): [Credentials, string] {
	const { project_memory_index: index, project_memory_pending: pending } = creds;
	if (!index && !pending && !creds.project_memory_catalog)
		return serializeCredentials(creds, retained);
	try {
		if (
			(index && !memoryIndexBound(path, creds)) ||
			(pending && !memoryIndexBound(path, { ...creds, project_memory_index: pending }))
		)
			throw new Error("Stale memory reference.");
		const [saved, raw] = serializeCredentials(creds, retained, !!index);
		if (saved.project_memory?.length === creds.project_memory?.length) return [saved, raw];
		if (index) {
			saved.project_memory_index = bindMemoryIndex(path, saved, index);
			if (pending) saved.project_memory_pending = bindMemoryIndex(path, saved, pending);
			return [saved, JSON.stringify(saved)];
		}
	} catch {
		// Retry without the optional metadata under the same byte ceiling.
	}
	return serializeCredentials(inlineFallback(creds), retained);
}

/** Read valid v2 credentials, returning null for absent, malformed or old records. */
export function readCredentials(path = CREDENTIALS_PATH): Credentials | null {
	return readCredentialSnapshot(path)?.creds ?? null;
}

/** Validate one file image, keeping the byte count for first reuse after upgrade. */
export function readCredentialSnapshot(path = CREDENTIALS_PATH): CredentialSnapshot | null {
	try {
		const raw = readFileSync(path);
		const parsed: unknown = JSON.parse(raw.toString("utf8"));
		if (!isValidCredentials(parsed)) return null;
		return { creds: parsed, bytes: raw.byteLength };
	} catch {
		return null;
	}
}

/** Recheck the original directory on every lock attempt and before the final rename. */
function prepareCredentialWrite(path: string, existingOnly: boolean) {
	const directory = dirname(path);
	const guard = profileWrites.getStore();
	if (!guard?.(directory, path)) {
		if (existingOnly) throw new Error("Missing upgrade profile.");
		ensurePharaohHome(directory);
	}
	return () => guard?.(directory, path);
}

/**
 * Replace the 0600 file atomically. During upgrade, the caller must be able to
 * identify the original sign-in immediately before the rename.
 * @param retained Minimum hint length needed to keep all previously known repos.
 * @returns The credentials actually persisted, including any shortened lists.
 */
export function writeCredentials(
	creds: Credentials,
	path = CREDENTIALS_PATH,
	beforeReplace?: () => boolean,
	retained = creds.project_memory?.length ?? 0,
	verify?: () => boolean,
): Credentials {
	const recheck = prepareCredentialWrite(path, !!beforeReplace);
	const [saved, contents] = serializeProfile(creds, path, retained);
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmp, contents, { mode: 0o600, flag: "wx" });
		// Optional hints must not perform a repair that startup declined or could not finish.
		if (recheck() && !beforeReplace && lstatSync(path).size > CREDENTIALS_READ_LIMIT)
			throw new Error("Saved sign-in still needs verification.");
		if ((beforeReplace && !beforeReplace()) || (verify && !verify()))
			throw new Error("Saved sign-in changed during setup.");
		renameSync(tmp, path);
	} catch (err) {
		rmSync(tmp, { force: true });
		throw err;
	}
	syncMemoryTrim(creds, saved);
	return saved;
}

// Sign-in and renewal return their own copies. Hooks compare the hint and
// readiness UUID to disk, while callers still need their full display list.
function syncMemoryTrim(creds: Credentials, saved: Credentials): void {
	if (creds === saved) return;
	for (const key of [
		"native_feed_generation",
		"project_memory_signed_in_at",
		"project_memory",
		"project_memory_session",
		"project_memory_capture_session",
		"project_memory_undo_session",
		"project_memory_index",
		"project_memory_catalog",
		"project_memory_pending",
		"project_memory_checked_at",
	] as const) {
		if (saved[key] === undefined) delete creds[key];
		else Object.assign(creds, { [key]: saved[key] });
	}
}

/** Preserve the write-only API. An older caller may reuse its grant in another profile.
 * Report a shortened hint, but never attach a local sign-in identity to the input.
 */
export async function saveAuthorizedCredentials(
	credentials: Credentials,
	path = CREDENTIALS_PATH,
): Promise<void> {
	const saved = await publishAuthorizedCredentials(credentials, path);
	if (credentials.project_memory?.length !== saved.project_memory?.length) {
		credentials.project_memory = saved.project_memory;
		credentials.project_memory_session = saved.project_memory_session;
		if (!saved.project_memory_capture_session) delete credentials.project_memory_capture_session;
	}
}

/** Return the committed sign-in to the installer or gateway without rereading a racing writer. */
export async function publishAuthorizedCredentials(
	credentials: Credentials,
	path = CREDENTIALS_PATH,
): Promise<Credentials> {
	const generation = randomUUID();
	const fresh: Credentials = {
		...credentials,
		native_feed_generation: generation,
		project_memory_undo_session: undefined,
		project_memory_signed_in_at: Date.now(),
	};
	delete fresh.project_memory_pending;
	delete fresh.project_memory_index;
	if (
		fresh.project_memory_catalog &&
		fresh.project_memory?.length &&
		Buffer.byteLength(JSON.stringify(fresh)) > CREDENTIALS_READ_LIMIT
	) {
		prepareCredentialWrite(path, false);
		stageCoverage(fresh, path, fresh.project_memory);
	}
	const staged = fresh.project_memory_index as MemoryIndex | undefined;
	let release: Awaited<ReturnType<typeof acquireCredentialsLock>> | undefined;
	try {
		release = await acquireCredentialsLock(path);
		// The credential write fences old feed state even when optional marker IO fails.
		// A fresh sign-in has no previous repo proof to retire.
		const saved = writeCredentials(fresh, path, undefined, 0, release.owned);
		purgeMemoryIndexes(path);
		try {
			rmSync(path + ".memory-check", { force: true });
		} catch {
			// An old claim will expire. The new sign-in is already committed.
		}
		if (process.platform !== "win32") {
			try {
				const pending = beginFeedSignIn(credentials.sse_url, path, generation);
				commitFeedSignIn(pending, path);
			} catch {
				// Native context is optional; a mismatching marker stays unreadable.
			}
		}
		return { ...saved, repos: credentials.repos };
	} finally {
		release?.();
		if (staged) cleanupStagedMemoryIndex(path, staged.generation);
	}
}

/**
 * Initialize native feed identity for a legacy sign-in already validated by install.
 * Acquires the credential lock and refuses a different saved authorization or server.
 * @returns The committed generation, or null when the sign-in changed or was withdrawn.
 */
export async function bootstrapLegacyFeedSignIn(
	validated: Credentials,
	server: string,
	path = CREDENTIALS_PATH,
): Promise<string | null> {
	if (process.platform === "win32") return null;
	const release = await acquireCredentialsLock(path);
	try {
		const current = readCredentials(path);
		if (
			!current ||
			current.access_token !== validated.access_token ||
			current.refresh_token !== validated.refresh_token ||
			current.sse_url !== validated.sse_url ||
			new URL(current.sse_url).origin !== new URL(server).origin
		)
			return null;
		const active = readFeedSignIn(path);
		if (active) return active.server === new URL(server).origin ? active.generation : null;
		// Existing generation without a readable marker is an incomplete publication, not legacy.
		if (current.native_feed_generation) return null;
		try {
			return bootstrapFeedSignIn(server, path, (generation) => {
				preserveUndoIdentity(current);
				const next = { ...current, native_feed_generation: generation };
				for (const field of ["project_memory_index", "project_memory_pending"] as const) {
					const ref = current[field];
					if (ref && memoryIndexBound(path, { ...current, project_memory_index: ref }))
						next[field] = bindMemoryIndex(path, next, ref);
				}
				writeCredentials(next, path, undefined, undefined, release.owned);
			});
		} catch {
			// A failed optional bootstrap must not prevent the working client setup.
			return null;
		}
	} finally {
		release();
	}
}

/**
 * Serialize refresh and setup. Only the owner can release the lock before it goes stale.
 * Set existingOnly inside a protected profile to refuse ordinary directory preparation.
 * @returns A release function for this caller's lock.
 * @throws If a waiter times out or the guarded profile can no longer be written.
 */
export async function acquireCredentialsLock(
	path = CREDENTIALS_PATH,
	{ existingOnly = false }: { existingOnly?: boolean } = {},
): Promise<(() => void) & { owned: () => boolean }> {
	const recheck = prepareCredentialWrite(path, existingOnly);
	const { tryCredentialLock }: typeof import("../project-memory/memory-api.mjs") = await import(
		MEMORY_API
	);
	const owner = `${process.pid}:${randomUUID()}`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		recheck();
		const release = tryCredentialLock(path, owner);
		if (release)
			return Object.assign(release, {
				owned: () => readFileSync(`${path}.lock`, "utf8") === owner,
			});
		if (Date.now() >= deadline) {
			throw new Error(
				`Another Pharaoh process has held ${path}.lock for over ${LOCK_WAIT_MS / 1000}s`,
			);
		}
		await sleep(LOCK_POLL_MS);
	}
}

function isMissing(err: unknown): boolean {
	return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/** Keep credentials and plugin state private. Never recreate or chmod a guarded profile. */
export function ensurePharaohHome(dir = join(homedir(), ".pharaoh")): void {
	if (profileWrites.getStore()?.(dir)) return;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
}

/** Delete the credential file. No-op if it doesn't exist. */
export function deleteCredentials(path = CREDENTIALS_PATH): void {
	try {
		if (process.platform !== "win32") withdrawFeedSignIn(path);
	} catch {
		// Missing or unsafe private state already prevents a scoped feed read.
	}
	try {
		unlinkSync(path);
	} catch {
		// Cleanup below also covers an interrupted logout with no credentials left.
	}
	purgeMemoryIndexes(path);
}

/**
 * Snapshot credentials for same-origin revocation and delete them under the refresh lock.
 * `stored` is whether a credentials file was on disk, including one that did not parse.
 * @param path - Credentials file (defaults to `~/.pharaoh/credentials.json`)
 * @returns The parsed credentials, when they were valid, and whether a file was stored
 */
export async function takeCredentialsForLogout(
	path = CREDENTIALS_PATH,
): Promise<{ credentials: Credentials | null; stored: boolean }> {
	const release = await acquireCredentialsLock(path);
	try {
		const stored = credentialsFileStored(path);
		const credentials = readCredentials(path);
		deleteCredentials(path);
		return { credentials, stored };
	} finally {
		release();
	}
}

/** Whether a credentials file is present. The caller holds the refresh lock. */
function credentialsFileStored(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (err) {
		if (isMissing(err)) return false;
		throw err;
	}
}

/**
 * Check if the access token is expired or within 10% of expiry.
 * The 10% buffer prevents connecting with a token that will expire mid-session.
 */
export function isExpired(creds: Credentials): boolean {
	const expiresAt = new Date(creds.expires_at).getTime();
	if (Number.isNaN(expiresAt)) return true;

	const now = Date.now();
	const totalTtlMs = creds.expires_in * 1000;
	const bufferMs = totalTtlMs * 0.1;

	return now >= expiresAt - bufferMs;
}

/**
 * Check if the refresh token itself has expired. When this returns true, even
 * refresh cannot rescue the session — the user must re-authenticate.
 */
export function isRefreshExpired(creds: Credentials): boolean {
	const refreshExpiresAt = new Date(creds.refresh_expires_at).getTime();
	if (Number.isNaN(refreshExpiresAt)) return true;
	return Date.now() >= refreshExpiresAt;
}

/** Type guard for valid credential objects. */
function isValidCredentials(value: unknown): value is Credentials {
	if (typeof value !== "object" || value === null) return false;
	const obj = value as Record<string, unknown>;
	return (
		obj.version === SCHEMA_VERSION &&
		typeof obj.access_token === "string" &&
		typeof obj.refresh_token === "string" &&
		typeof obj.expires_at === "string" &&
		typeof obj.refresh_expires_at === "string" &&
		typeof obj.expires_in === "number" &&
		typeof obj.sse_url === "string" &&
		Array.isArray(obj.repos)
	);
}
