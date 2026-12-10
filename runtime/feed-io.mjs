/** Bounded owner-private filesystem operations for native context. No subprocess or network dependency. */
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { feedRootForCredentials, readOpenedFile } from "./feed-signin.mjs";

/** Hash an opaque local identifier before using it as a filename. */
export function feedHash(value) {
	return createHash("sha256").update(value).digest("hex");
}
/** Locate feed state for the active credentials path, including scratch installations. */
export function feedRoot(options = {}) {
	return feedRootForCredentials(
		options.credentialsPath ?? join(options.home ?? homedir(), ".pharaoh", "credentials.json"),
	);
}
/**
 * Refuse symlinks, foreign ownership, permissive modes and unsupported Windows ACLs.
 * @param optional When true, an absent path returns undefined instead of throwing ENOENT.
 */
export function privateFeedPath(path, directory = false, optional = false) {
	const stat = lstatSync(path, { throwIfNoEntry: !optional });
	if (stat === undefined) return stat;
	if (
		process.platform === "win32" ||
		typeof process.getuid !== "function" ||
		stat.uid !== process.getuid() ||
		(stat.mode & 0o077) !== 0 ||
		(directory ? !stat.isDirectory() : !stat.isFile())
	)
		throw new Error("Native context state is unavailable.");
	return stat;
}
/** Create one private directory without following a pre-existing link. */
export function ensureFeedDirectory(path) {
	try {
		privateFeedPath(path, true);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (race) {
			if (race.code !== "EEXIST") throw race;
		}
		privateFeedPath(path, true);
	}
	return path;
}
/** Create only the private feed hierarchy below an already-private credential directory. */
export function ensureFeedRoot(options = {}) {
	const root = feedRoot(options);
	privateFeedPath(dirname(dirname(root)), true);
	ensureFeedDirectory(dirname(root));
	return ensureFeedDirectory(root);
}
/** Read one regular private JSON file once, never a pipe or an oversized payload. */
export function readFeedJSON(path, limit = 16_384) {
	let fd;
	try {
		privateFeedPath(dirname(path), true);
		const stat = privateFeedPath(path, false, true);
		if (!stat || stat.size > limit) return null;
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const opened = fstatSync(fd);
		if (
			!opened.isFile() ||
			opened.ino !== stat.ino ||
			opened.dev !== stat.dev ||
			opened.size > limit
		)
			return null;
		const bytes = readOpenedFile(fd, opened.size, limit);
		return bytes && JSON.parse(bytes.toString("utf8"));
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
/**
 * Atomically publish bounded data inside an existing private directory.
 * @param text `value` serialized as JSON, when the caller already holds it.
 */
export function writeFeedJSON(
	directory,
	name,
	value,
	limit = 16_384,
	text = JSON.stringify(value),
) {
	privateFeedPath(directory, true);
	if (!/^[a-zA-Z0-9.-]+$/.test(name)) throw new Error("Invalid native context filename.");
	if (Buffer.byteLength(text) > limit) throw new Error("Native context record is oversized.");
	const target = join(directory, name);
	privateFeedPath(target, false, true);
	const temporary = join(directory, `${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
		renameSync(temporary, target);
	} catch (error) {
		// A completed rename leaves no temporary file; only a failed write or rename can.
		rmSync(temporary, { force: true });
		throw error;
	}
}
/** Remove one private regular file; an absent file is already removed. */
export function removeFeedFile(path) {
	try {
		privateFeedPath(path);
		rmSync(path);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}
// Sibling workers and parallel tool calls fire hooks within the same millisecond.
const LOCK_ATTEMPTS = 8;
const LOCK_RETRY_MS = 2;
// A hook can lose a read if the lock holder is paused for longer than eight attempts take.
// The hook's full budget also bounds waits for a caller whose deadline never fires.
const DEADLINE_WAIT_MS = 150;
const SLEEP = new Int32Array(new SharedArrayBuffer(4));

/**
 * Take a filesystem lock, retrying briefly while another process holds it, so concurrent
 * hooks take turns instead of one dropping its boundary. Synchronous, like `feedLock`.
 * @param now Clock read before each attempt, for stale-lock checks.
 * @param late Retry until this deadline predicate returns true or the wait reaches 150 ms.
 *   Callers without a deadline get eight attempts.
 * @returns the operation's result, or null when the lock stayed held.
 */
export function retryFeedLock(directory, operation, name, now, late) {
	const deadlineAt = late ? performance.now() + DEADLINE_WAIT_MS : 0;
	const deadlinePassed = () => late && (late() || performance.now() >= deadlineAt);
	for (let attempt = 1; ; attempt++) {
		// An operation may itself return null, so contention is "never ran", not a null result.
		let ran = false;
		const result = feedLock(
			directory,
			() => {
				ran = true;
				return operation();
			},
			name,
			now(),
		);
		if (ran) return result;
		if ((!late && attempt >= LOCK_ATTEMPTS) || deadlinePassed()) return null;
		Atomics.wait(SLEEP, 0, 0, LOCK_RETRY_MS);
		// A worker can wake after its deadline if the machine is busy.
		if (deadlinePassed()) return null;
	}
}
/** Try one filesystem lock; contention drops optional work instead of waiting. */
export function feedLock(directory, operation, name = "feed.lock", now = Date.now()) {
	privateFeedPath(directory, true);
	if (!/^[a-zA-Z0-9.-]+$/.test(name)) throw new Error("Invalid native context lock.");
	const path = join(directory, name);
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		try {
			if (now - privateFeedPath(path, true).mtimeMs > 10_000) rmSync(path, { recursive: true });
		} catch {
			/* Unsafe locks remain unavailable. */
		}
		return null;
	}
	const owned = privateFeedPath(path, true);
	try {
		const result = operation();
		if (result && typeof result.then === "function")
			throw new Error("Native context locks require synchronous operations.");
		return result;
	} finally {
		try {
			const current = privateFeedPath(path, true);
			if (current.ino === owned.ino && current.dev === owned.dev) rmSync(path, { recursive: true });
		} catch {
			/* Revocation may remove a stale lock. */
		}
	}
}
