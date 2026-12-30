/**
 * Pharaoh's stable launcher: the one path client registrations and hook
 * commands name, so an accepted update changes which version runs without
 * touching any client's settings (Codex asks to re-trust a changed hook).
 * Install copies this file alone to ~/.pharaoh/runtimes/mcp/launcher-v1.mjs,
 * so it imports nothing but Node built-ins. A change older registrations
 * can't run needs a new file name (launcher-v2.mjs) and a new migration.
 *
 * Proxy mode, `node launcher-v1.mjs [proxy flags]`: applies a staged, verified
 * update (pending.json) to current.json under .activate-lock, then runs the
 * current version, or the previous one when current is unusable. Nothing from
 * a version directory runs before the launcher has validated that directory.
 * An update stays on trial until it answers its client; one that can't start
 * gives way to the previous version by itself (watchStart).
 * Hook mode, `node launcher-v1.mjs hook <family> [args]`: runs that hook of the
 * current version (memory and update-notice: the files Pharaoh keeps in its home),
 * never activates, and stays silent on any failure. `hook probe` prints the
 * families it runs, as JSON. ~/.pharaoh/bin/pharaoh-hook calls this mode, so
 * Claude Code settings synced between machines name no machine's paths.
 *
 * The runtime imports the same helpers from its own copy of this file
 * (src/update.ts, src/install.ts), so one lock and one pointer format serve both.
 */
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, verify } from "node:crypto";
import {
	appendFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The launcher's own file name, as registrations and hook commands name it. */
export const LAUNCHER_NAME = "launcher-v1.mjs";
const PACKAGE_DIR = ["node_modules", "@pharaoh-so", "mcp"];
const PACKAGE_NAME = "@pharaoh-so/mcp";
/** Hook families a hook command can name, and their script in a version's package. */
const HOOKS = {
	"local-worktree": "runtime/local-worktree-hook.mjs",
	"native-feed": "runtime/native-feed-hook.mjs",
};
const MEMORY_CLIENTS = ["claude-code", "codex"];

/** A file (or directory) this user owns that no one else can read or write; never a link. */
function ownerPrivate(path, directory, limit = Number.POSITIVE_INFINITY) {
	try {
		const stat = lstatSync(path);
		return (
			(directory ? stat.isDirectory() : stat.isFile()) &&
			stat.uid === process.getuid?.() &&
			(stat.mode & 0o077) === 0 &&
			stat.size <= limit
		);
	} catch {
		return false;
	}
}

/**
 * Hook families whose script Pharaoh keeps in its home (~/.pharaoh), not in a version's
 * package: the files today's absolute commands name, so a portable command runs the same
 * one. Each gives the script for that home and the command's client, or null.
 */
const HOME_HOOKS = {
	// The hook of the active project memory bundle, with the checks project memory's own
	// readers apply (client-settings.mjs readActivePath, bundle.mjs privateMemoryPath).
	memory: (home, client) => {
		const memory = join(home, "project-memory-client");
		const active = join(memory, "active.json");
		if (!MEMORY_CLIENTS.includes(client) || !ownerPrivate(memory, true)) return null;
		if (!ownerPrivate(active, false, 512)) return null;
		let digest;
		try {
			digest = JSON.parse(readFileSync(active, "utf8"))?.[client];
		} catch {
			return null;
		}
		if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return null;
		const hook = join(memory, digest, "pharaoh-memory-hook.mjs");
		return ownerPrivate(join(memory, digest), true) && ownerPrivate(hook, false) ? hook : null;
	},
	// The stable copy install keeps (update-notice.mjs copyUpdateNoticeHook).
	"update-notice": (home) => {
		const hook = join(home, "update-notice-hook.mjs");
		return ownerPrivate(hook, false) ? hook : null;
	},
};
const FEED_REGISTRATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A portable native-feed command (runtime/feed-hooks.mjs) names no registration, so the one
 * this machine's install saved is added here: every runtime's hook, including one the
 * launcher falls back to, reads it from its arguments. A command naming one, a machine that
 * never registered, or a record that isn't owner-private and valid passes `args` unchanged.
 * @param {string} home - Pharaoh's home (~/.pharaoh)
 * @param {string[]} args - The hook's arguments after its family
 * @returns {string[]}
 */
export function nativeFeedArguments(home, args) {
	const client = args[args.indexOf("--client") + 1];
	if (args.includes("--feed-registration") || !MEMORY_CLIENTS.includes(client)) return args;
	const feed = join(home, "private", "feed");
	const path = join(feed, `registration-${client}.json`);
	if (!ownerPrivate(feed, true) || !ownerPrivate(path, false, 1024)) return args;
	try {
		const saved = JSON.parse(readFileSync(path, "utf8"));
		return saved?.version === 1 &&
			saved.client === client &&
			FEED_REGISTRATION.test(saved.registration ?? "")
			? [...args, "--feed-registration", saved.registration]
			: args;
	} catch {
		return args;
	}
}
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const LOCK = ".activate-lock";
const LOCK_STALE_MS = 60_000;
const POINTER_LIMIT = 16_384;
const LOG_LIMIT = 262_144;

/** `[major, minor, patch]` of a plain x.y.z version, or null. */
function parts(version) {
	return typeof version === "string" && VERSION.test(version)
		? version.split(".").map(Number)
		: null;
}

/**
 * Whether `candidate` is a plain x.y.z newer than `current` (anything newer than nothing).
 * @param {string} candidate
 * @param {string | undefined} current
 */
export function newerVersion(candidate, current) {
	const a = parts(candidate);
	if (!a) return false;
	const b = parts(current);
	if (!b) return current === undefined;
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return false;
}

/** A regular, non-link file's bytes, at most `limit` of them; null otherwise. */
function readSmallFile(path, limit = POINTER_LIMIT) {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.size > limit) return null;
		return readFileSync(path);
	} catch {
		return null;
	}
}

/**
 * Read one of the launcher's pointer files (current.json, pending.json, release.json).
 * @param {string} root - The runtimes directory (~/.pharaoh/runtimes/mcp)
 * @param {string} name - File name inside it
 * @returns {Record<string, unknown> | null} The parsed object, or null when absent or invalid
 */
export function readPointer(root, name) {
	const bytes = readSmallFile(join(root, name));
	if (!bytes) return null;
	try {
		const value = JSON.parse(bytes.toString("utf8"));
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch {
		return null;
	}
}

/**
 * Replace a pointer file atomically: a reader sees the old file or the new one, never part of one.
 * @param {string} root - The runtimes directory
 * @param {string} name - File name inside it
 * @param {Record<string, unknown>} value - What to store
 */
export function writePointer(root, name, value) {
	const temporary = join(root, `.${name}.${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
		renameSync(temporary, join(root, name));
	} finally {
		rmSync(temporary, { force: true });
	}
}

/**
 * Remove a pointer file; absent is fine.
 * @param {string} root
 * @param {string} name
 */
export function removePointer(root, name) {
	rmSync(join(root, name), { force: true });
}

/**
 * A version's package directory inside the runtimes directory.
 * @param {string} root
 * @param {string} version
 */
export function packageRoot(root, version) {
	return join(root, version, ...PACKAGE_DIR);
}

/**
 * The entry point of an installed version, when its directory checks out: a real
 * directory (not a link) holding this package at that version, with the
 * installer's marker and a dist/index.js. Reads only; runs nothing.
 * @param {string} root
 * @param {unknown} version
 * @returns {string | null} Absolute path of dist/index.js, or null
 */
export function usableVersion(root, version) {
	if (!parts(version)) return null;
	try {
		const directory = lstatSync(join(root, version));
		if (!directory.isDirectory() || directory.isSymbolicLink()) return null;
		const marker = JSON.parse(String(readSmallFile(join(root, version, ".pharaoh-runtime.json"))));
		const pkg = JSON.parse(
			String(readSmallFile(join(packageRoot(root, version), "package.json"), 65_536)),
		);
		const entry = join(packageRoot(root, version), "dist", "index.js");
		if (
			marker?.package !== PACKAGE_NAME ||
			marker.version !== version ||
			pkg?.name !== PACKAGE_NAME ||
			pkg.version !== version ||
			!lstatSync(entry).isFile()
		)
			return null;
		return entry;
	} catch {
		return null;
	}
}

/**
 * SHA-256 of a version's verification receipt (.pharaoh-verified.json), which the
 * updater writes inside the staged directory before publishing it.
 * @param {string} root
 * @param {string} version
 * @returns {string | null} Hex digest, or null without a receipt
 */
export function receiptDigest(root, version) {
	const bytes = parts(version)
		? readSmallFile(join(root, version, ".pharaoh-verified.json"))
		: null;
	return bytes ? createHash("sha256").update(bytes).digest("hex") : null;
}

function processAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code !== "ESRCH";
	}
}

/** Take the lock once, reclaiming it from a dead or long-silent owner; false when held. */
function tryLock(path, token, now, staleMs = LOCK_STALE_MS) {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			mkdirSync(path, { mode: 0o700 });
			writeFileSync(join(path, "owner.json"), JSON.stringify({ pid: process.pid, token }), {
				mode: 0o600,
				flag: "wx",
			});
			return true;
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
		}
		let owner = null;
		try {
			owner = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
		} catch {
			// An owner still writing its record, or none: judged by the lock's age.
		}
		const dead = Number.isInteger(owner?.pid) && !processAlive(owner.pid);
		let old = false;
		try {
			old = now() - lstatSync(path).mtimeMs > staleMs;
		} catch {
			continue;
		}
		if (!dead && !old) return false;
		try {
			const stale = `${path}.stale-${randomUUID()}`;
			renameSync(path, stale);
			// Another start may have reclaimed it since: that one's lock goes back.
			const moved = readPointer(stale, "owner.json");
			if (moved?.token !== owner?.token) {
				renameSync(stale, path);
				return false;
			}
			rmSync(stale, { recursive: true, force: true });
		} catch {
			// Another process reclaimed it first.
		}
	}
	return false;
}

function unlock(path, token) {
	try {
		if (JSON.parse(readFileSync(join(path, "owner.json"), "utf8")).token === token)
			rmSync(path, { recursive: true, force: true });
	} catch {
		// Reclaimed after going stale; the new owner keeps it.
	}
}

/**
 * Run `work` holding .activate-lock: the one lock every change to current.json,
 * pending.json and the Claude Code plugin takes, so no two of them interleave.
 * @param {string} root - The runtimes directory
 * @param {() => unknown} work - Runs while the lock is held (sync, or a promise)
 * @param {{ waitMs?: number, now?: () => number, name?: string, staleMs?: number }} [options] - How long to
 *   wait for a busy lock (default: not at all); another lock's name, and when its owner counts as gone
 * @returns {Promise<{ held: true, value: unknown } | { held: false }>}
 */
export async function withActivateLock(
	root,
	work,
	{ waitMs = 0, now = Date.now, name = LOCK, staleMs } = {},
) {
	const path = join(root, name);
	const token = randomUUID();
	const deadline = now() + waitMs;
	while (!tryLock(path, token, now, staleMs)) {
		if (now() >= deadline) return { held: false };
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	try {
		return { held: true, value: await work() };
	} finally {
		unlock(path, token);
	}
}

/**
 * {@link withActivateLock} for synchronous work that never waits: a busy lock means "not now".
 * @param {string} root
 * @param {() => unknown} work
 * @returns {{ held: true, value: unknown } | { held: false }}
 */
export function withActivateLockSync(root, work) {
	const path = join(root, LOCK);
	const token = randomUUID();
	if (!tryLock(path, token, Date.now)) return { held: false };
	try {
		return { held: true, value: work() };
	} finally {
		unlock(path, token);
	}
}

/**
 * Append one receipt line to update.log: what the updater and the launcher did
 * and why. Bounded (rotates to update.log.1); never throws.
 * @param {string} root
 * @param {Record<string, unknown>} entry
 */
export function logUpdate(root, entry) {
	try {
		const path = join(root, "update.log");
		try {
			if (lstatSync(path).size > LOG_LIMIT) renameSync(path, `${path}.1`);
		} catch {
			// No log yet.
		}
		appendFileSync(path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, {
			mode: 0o600,
		});
	} catch {
		// Receipts are evidence, not a condition for running.
	}
}

/** Where the automatic updater keeps its choices and schedule (src/auto-update.ts). */
export const AUTO_STATE = "auto-update.json";

/**
 * Why Pharaoh doesn't update itself while `version` is current, or null when it does.
 * @param {string} root
 * @param {unknown} version
 * @returns {"off" | "managed" | "pinned" | "unreadable" | null}
 */
export function automaticUpdatesHeld(root, version) {
	const state = readPointer(root, AUTO_STATE);
	// A choice that can't be read may have been "off".
	if (!state)
		return lstatSync(join(root, AUTO_STATE), { throwIfNoEntry: false }) ? "unreadable" : null;
	if (state.off) return "off";
	if (state.managed) return "managed";
	return state.pinned !== undefined && state.pinned === version ? "pinned" : null;
}

/**
 * Apply a staged update: under .activate-lock (never waiting), a pending version
 * newer than current whose directory checks out and whose receipt is the one the
 * updater recorded becomes current; any other pending is discarded. current.json
 * is written before pending.json is removed, so a crash between them leaves a
 * stale pending the next start discards.
 * Once release keys are pinned, the version must also hold a manifest that
 * verifies under this launcher's own pins over the lockfile it was installed from.
 * @param {string} root
 * @param {{ pins?: { ed25519: readonly string[], mlDsa65: readonly string[] } }} [options] - Tests pin their own keys
 * @returns {Promise<string | null>} The version activated, or null
 */
export async function activatePending(root, { pins = PINNED_SIGNERS.release } = {}) {
	const outcome = await withActivateLock(root, () => {
		const pending = readPointer(root, "pending.json");
		if (!pending) return null;
		const current = readPointer(root, "current.json");
		const version = pending.version;
		let reason = null;
		if (!newerVersion(version, current?.version)) reason = "not-newer";
		else if (!usableVersion(root, version)) reason = "unusable";
		else if (
			typeof pending.receiptDigest !== "string" ||
			receiptDigest(root, version) !== pending.receiptDigest
		)
			reason = "receipt-mismatch";
		else if (releaseSigningRequired(pins) && !stagedReleaseVerified(root, version, pins))
			reason = "release-unverified";
		// Switched off, or held at a version, after the background updater staged it.
		else if (pending.source === "auto" && automaticUpdatesHeld(root, current?.version))
			reason = "automatic-updates-off";
		// It failed here after the background updater had looked. A person may still ask for it.
		else if (pending.source === "auto" && current?.failed?.includes?.(version))
			reason = "did-not-start";
		if (reason) {
			removePointer(root, "pending.json");
			logUpdate(root, { event: "discarded", version, reason });
			return null;
		}
		// A release the person asks for again after it failed gets a fresh trial (see startsFailed).
		for (const run of launcherRuns(root))
			if (!run.live && run.version === version) removePointer(root, run.file);
		writePointer(root, "current.json", {
			version,
			// The last version that answered a client, which one still on trial has not.
			previous:
				current?.trial && usableVersion(root, current.previous)
					? current.previous
					: current?.version,
			appliedAt: new Date().toISOString(),
			trial: true,
			...(current?.failed && { failed: current.failed }),
		});
		removePointer(root, "pending.json");
		logUpdate(root, { event: "activated", version, from: current?.version });
		return version;
	});
	return outcome.held ? outcome.value : null;
}

/**
 * The version to run: current when its directory checks out, else previous.
 * @param {string} root
 * @param {{ log?: boolean }} [options] - Record a fallback in update.log (proxy mode)
 * @returns {{ version: string, entry: string } | null}
 */
export function selectVersion(
	root,
	{ log = true, current = readPointer(root, "current.json") } = {},
) {
	const entry = usableVersion(root, current?.version);
	if (entry) return { version: current.version, entry };
	const previous = usableVersion(root, current?.previous);
	if (!previous) return null;
	if (log)
		logUpdate(root, { event: "fallback", version: current.previous, from: current?.version });
	return { version: current.previous, entry: previous };
}

const RUNS = "runs";
/** The version that crashed and what its client had sent it, for the version that takes over. */
const REPLAY = "PHARAOH_LAUNCHER_REPLAY";
const REPLAY_LIMIT = 65_536;
const SLOW_MS = 20_000;
/** Starts that ended without an answer, or a reason, before a version on trial counts as broken. */
const SILENT_STARTS = 3;
/** The first argument of an MCP launch; anything else is a command, which may fail for its own reasons. */
const SERVES = new Set([
	undefined,
	"--server",
	"--install-scope",
	"--install-root",
	"--feed-client",
	"--feed-registration",
	"claude-worktree",
]);

/**
 * One record per process the launcher started, in runs/: the version it runs and, on trial,
 * how its start is going. A live one also keeps that version's directory from being removed.
 * @param {string} root
 * @returns {{ file: string, version?: string, state?: string, trial?: string, live: boolean }[]}
 */
export function launcherRuns(root) {
	let names = [];
	try {
		names = readdirSync(join(root, RUNS)).filter((name) => name.endsWith(".json"));
	} catch {
		// Nothing has started yet.
	}
	return names.map((name) => {
		const run = readPointer(join(root, RUNS), name);
		return {
			file: join(RUNS, name),
			version: run?.version,
			state: run?.state,
			trial: run?.trial,
			live: Number.isInteger(run?.pid) && processAlive(run.pid),
		};
	});
}

/** The starts of `current` in the trial it is on now. An earlier trial of the same version, which
 * a session still open may belong to, has another `appliedAt` and decides nothing here. */
function trialRuns(root, current) {
	return launcherRuns(root).filter(
		(run) => run.version === current.version && run.trial === current.appliedAt,
	);
}

/** Whether a version on trial has shown it can't start: it crashed or hung, or kept ending unanswered. */
function startsFailed(root, current) {
	const runs = trialRuns(root, current);
	if (runs.some((run) => run.state === "answered")) return false;
	const ended = runs.filter((run) => !run.live);
	return (
		runs.some((run) => run.state === "failed") ||
		ended.some((run) => run.state === "slow") ||
		ended.filter((run) => run.state === "starting").length >= SILENT_STARTS
	);
}

/** {@link selectVersion} for an MCP launch: `trial` when current has yet to answer a client, or
 * the previous version `insteadOf` one that failed its trial or whose directory is unusable.
 * After `crashed` did in this same session nothing is on trial, so the session never starts over
 * twice; nor without a previous version to go back to, but its answer still has to be recorded.
 * All of it goes by one reading of current.json, whose `appliedAt` names the trial; a crash speaks
 * only for the trial it was in, `crashedTrial`, though one that began since isn't tried here either. */
function selectServing(root, crashed, crashedTrial) {
	const current = readPointer(root, "current.json");
	const appliedAt = crashed ? crashedTrial : current?.appliedAt;
	const previous = usableVersion(root, current?.previous);
	if (
		previous &&
		(crashed
			? crashed === current.version || current.trial
			: current.trial && startsFailed(root, current))
	)
		return { version: current.previous, entry: previous, insteadOf: current.version, appliedAt };
	const selected = selectVersion(root, { current });
	if (!selected) return null;
	if (selected.version !== current.version)
		return { ...selected, insteadOf: current.version, appliedAt };
	const unsettled = !!current.trial;
	return { ...selected, appliedAt, unsettled, trial: unsettled && !crashed && !!previous };
}

/** Whether a client's messages can be sent again: whole requests, none a tool call, which may have run. */
function repeatable(text) {
	return text
		.split("\n")
		.filter((line) => line.trim())
		.every((line) => {
			try {
				const { method } = JSON.parse(line);
				return typeof method === "string" && method !== "tools/call";
			} catch {
				return false;
			}
		});
}

/** Settle once a version answered: keep it, or go back to `selected` for good. Until then an
 * unsettled or unusable current stops automatic updates, which only a settled one may start.
 * `onKept` runs once the version this start runs is the current one for good, and never when another
 * session went back first. A start of the previous version never calls it, and nothing there waits
 * for it: that version's memory setup is refused while the other one is current. After a rollback it
 * is allowed again the next time it is asked for, in that session or the next.
 * It runs inside a working session, so it never throws. */
function settleTrial(root, selected, onKept) {
	let wait = 500;
	let kept = false;
	const settle = () => {
		const current = readPointer(root, "current.json");
		if (current?.version !== (selected.insteadOf ?? selected.version)) return;
		const unusable = !usableVersion(root, current.version);
		if (!current.trial && !unusable) {
			kept = true;
			return;
		}
		// The same version, on trial anew: this start says nothing about it.
		if (current.appliedAt !== selected.appliedAt) return;
		const { trial: _, ...settled } = current;
		// Another session's word counts too: one that answered keeps the version, and one
		// still starting is waited for.
		const others = trialRuns(root, current);
		if (!unusable && (!selected.insteadOf || others.some((run) => run.state === "answered"))) {
			writePointer(root, "current.json", settled);
			kept = true;
			return;
		}
		if (!unusable && others.some((run) => run.live && run.state === "starting")) {
			wait = 5_000;
			return;
		}
		writePointer(root, "current.json", {
			version: selected.version,
			appliedAt: new Date().toISOString(),
			failed: [...(Array.isArray(current.failed) ? current.failed : []).slice(-9), current.version],
		});
		logUpdate(root, { event: "rolled-back", version: selected.version, from: current.version });
	};
	try {
		const { held } = withActivateLockSync(root, settle);
		// Another start holds the lock for a moment, or is still deciding; this answer stands till then.
		if (!held || wait > 500) setTimeout(() => settleTrial(root, selected, onKept), wait).unref();
		else if (kept && !selected.insteadOf) onKept();
	} catch {
		// Nothing can be written (a full disk, a read-only home): the next start that answers settles it.
	}
}

/**
 * Record this start, and while a trial is undecided watch for the first JSON-RPC result on
 * stdout, changing nothing on either stream. A version on trial that exits with an error
 * before writing anything is replaced within this same session: the launcher starts again
 * and runs the previous version, which gets what the client had sent. That start is never on
 * trial, so there is only ever one, whatever is or isn't on disk.
 * The release is blamed only when that version answers, so a failure both share (no network)
 * blames nothing. `onAnswer` runs once: at that first result, or when it could be recorded.
 */
function watchStart(root, launcher, selected, onAnswer) {
	const runs = join(root, RUNS);
	const file = `${process.pid}-${randomUUID()}.json`;
	const note = (state) => {
		try {
			writePointer(runs, file, {
				pid: process.pid,
				version: selected.version,
				state,
				trial: selected.appliedAt,
			});
		} catch {
			// Unrecorded, this start still runs; it only can't count.
		}
	};
	const forget = () => {
		try {
			removePointer(runs, file);
		} catch {
			// The updater clears records whose process is gone.
		}
	};
	try {
		mkdirSync(runs, { recursive: true, mode: 0o700 });
	} catch {
		// As above.
	}
	const undecided = selected.unsettled || selected.insteadOf;
	note(selected.trial ? "starting" : undefined);
	if (!undecided) return void process.on("exit", forget);
	let answered = false;
	let wrote = false;
	let slow = false;
	let left = false;
	let sent = [];
	let size = 0;
	const { stdin, stdout } = process;
	// The proxy replaces its own arguments for a Claude worktree; the version that takes over needs these.
	const args = process.argv.slice(2);
	const { push } = stdin;
	const { write } = stdout;
	const timer = setTimeout(() => {
		slow = size > 0 && !!selected.trial;
		if (slow) note("slow");
	}, SLOW_MS).unref();
	stdin.push = function (chunk, encoding) {
		if (chunk === null) left = true;
		else if (chunk && !answered) {
			size += chunk.length;
			if (size <= REPLAY_LIMIT) sent.push(Buffer.from(chunk, encoding));
		}
		return push.call(this, chunk, encoding);
	};
	stdout.write = function (chunk, ...rest) {
		wrote = true;
		const text = answered ? "" : String(chunk);
		if (text.includes('"jsonrpc"') && text.includes('"result"')) {
			answered = true;
			sent = [];
			clearTimeout(timer);
			note("answered");
			settleTrial(root, selected, onAnswer);
		}
		return write.call(this, chunk, ...rest);
	};
	process.on("exit", (code) => {
		if (answered || !selected.trial) return forget();
		// A clean end after the client left early proves nothing. Without that the version
		// quit, or answered nothing for a while, and its record stays to be counted.
		if (!code) return left && !slow ? forget() : undefined;
		note("failed");
		logUpdate(root, { event: "start-failed", version: selected.version, code });
		if (wrote || size > REPLAY_LIMIT || !repeatable(Buffer.concat(sent).toString("utf8"))) return;
		const next = spawnSync(process.execPath, [launcher, ...args], {
			stdio: "inherit",
			env: {
				...process.env,
				[REPLAY]: [
					selected.version,
					Buffer.concat(sent).toString("base64"),
					selected.appliedAt,
				].join(" "),
			},
		});
		if (next.status) forget();
		process.exitCode = next.status ?? 1;
	});
}

/**
 * Signing keys this install trusts, by role: SHA-256 thumbprints (RFC 7638 for
 * Ed25519, RFC 9964 for ML-DSA-65) of the active key and its offline standby.
 * A release or a design policy needs valid signatures from a pinned key of each
 * algorithm. Keys a server or registry serves are only candidates; these decide.
 */
export const PINNED_SIGNERS = Object.freeze({
	// Provisioned 2026-12-03 (docs/pq-runbook.md § Signing keys): active, then the offline standby.
	release: Object.freeze({
		ed25519: Object.freeze([
			"-5fcUGXgDrbtDa5cNJs9_C0RCF13uhk-Ji9cS1fm2uo", // release-ed25519-active-0673c137
			"OyLpT6u6ZVkgpcu_u4NSBbAp2Jxlvo3rRa9DuB_Zj6Y", // release-ed25519-standby-8da44c0e
		]),
		mlDsa65: Object.freeze([
			"BAnB_TbmdLnbh2j3YIHSw1lfBXuAvIyUxoap8sfFE8E", // release-ml-dsa-65-active-0673c137
			"1oVqnsHPVGu2Xh-QqnbVz5T22tL1VQnLtPa6MZS9YOw", // release-ml-dsa-65-standby-8da44c0e
		]),
	}),
	// Design lint's default roots: Ed25519 always (designEd25519Pins), ML-DSA-65 in strict mode
	// (designVerificationPins). A new design key must ship here, or be the standby, before signing.
	design: Object.freeze({
		ed25519: Object.freeze([
			"w8tb4cePXM6ajlqmXT9Np78z5klf-R7qAv7Bj1swEnA", // design-ed25519-active-8da7b81d
			"gSfkQwmUD8SL7Vekqynzrk4BK-DuW6afeG1bhMCp0u8", // design-ed25519-standby-651e8157
		]),
		mlDsa65: Object.freeze([
			"YI8out3PKJe6budfrF6tk_uk-Vx4ZNhFj7fFm5ZWAZw", // design-ml-dsa-65-active-8da7b81d
			"5zbFJTTtX_Q-GIeR3qEvC0xNAXzPgElX-j6YIK1_Y5c", // design-ml-dsa-65-standby-651e8157
		]),
	}),
});
/** Thumbprints of keys withdrawn after a leak: refused whatever pins or settings add them. */
export const REVOKED_SIGNERS = Object.freeze([]);

const B64URL = /^[A-Za-z0-9_-]+$/;
const KID = /^[A-Za-z0-9_.-]{1,80}$/;
/** Canonical unpadded base64url of exactly `bytes` bytes. */
const exact64 = (value, bytes) =>
	typeof value === "string" &&
	value.length === Math.ceil((bytes * 4) / 3) &&
	B64URL.test(value) &&
	Buffer.from(value, "base64url").toString("base64url") === value;
function decodeJson(segment, what) {
	try {
		return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
	} catch {
		throw new Error(`Unreadable ${what}`);
	}
}
/** A protected header with exactly alg, kid and typ, all as expected. */
function header(segment, alg, typ) {
	const value = decodeJson(segment, "protected header");
	if (
		!value ||
		typeof value !== "object" ||
		Object.keys(value).length !== 3 ||
		value.alg !== alg ||
		value.typ !== typ ||
		typeof value.kid !== "string" ||
		!KID.test(value.kid)
	)
		throw new Error(`Invalid ${alg} protected header`);
	return value;
}

/**
 * A public JWK's SHA-256 thumbprint: {crv, kty, x} for Ed25519 (RFC 7638),
 * {alg, kty, pub} for ML-DSA-65 (RFC 9964), base64url.
 * @param {Record<string, unknown>} jwk
 * @returns {string}
 */
export function jwkThumbprint(jwk) {
	const members =
		jwk?.kty === "OKP"
			? { crv: jwk.crv, kty: jwk.kty, x: jwk.x }
			: { alg: jwk?.alg, kty: jwk?.kty, pub: jwk?.pub };
	return createHash("sha256").update(JSON.stringify(members)).digest("base64url");
}

/** The one well-formed public key of `kind` named `kid`, pinned and not revoked. */
function pinnedKey(jwks, kid, kind, pins, revoked) {
	const found = Array.isArray(jwks) ? jwks.filter((key) => key?.kid === kid) : [];
	const key = found.length === 1 ? found[0] : null;
	const wellFormed =
		kind === "Ed25519"
			? key?.kty === "OKP" &&
				key.crv === "Ed25519" &&
				exact64(key.x, 32) &&
				!Object.hasOwn(key, "d")
			: key?.kty === "AKP" &&
				key.alg === "ML-DSA-65" &&
				exact64(key.pub, 1952) &&
				!Object.hasOwn(key, "priv");
	if (!wellFormed) throw new Error(`Missing, ambiguous or malformed ${kind} key`);
	const thumbprint = jwkThumbprint(key);
	if (revoked.includes(thumbprint)) throw new Error(`Revoked ${kind} signing key`);
	if (!pins.includes(thumbprint)) throw new Error(`Untrusted ${kind} signing key`);
	return key;
}

let nativeMlDsa;
/** Whether node:crypto has ML-DSA-65 (Node 24 with OpenSSL 3.5); checked once. */
function hasNativeMlDsa() {
	if (nativeMlDsa === undefined) {
		try {
			generateKeyPairSync("ml-dsa-65");
			nativeMlDsa = true;
		} catch {
			nativeMlDsa = false;
		}
	}
	return nativeMlDsa;
}
let vendoredVerify;
/**
 * Verify a pure ML-DSA-65 signature (FIPS 204, empty context): natively where
 * Node has it, otherwise with the vendored verifier below.
 * @param {string} pub - base64url public key (1952 bytes)
 * @param {Uint8Array} message
 * @param {Uint8Array} signature
 * @param {{ native?: boolean }} [options] - tests choose the implementation
 * @returns {boolean}
 */
export function verifyMlDsa65(pub, message, signature, { native = hasNativeMlDsa() } = {}) {
	try {
		if (native) {
			const key = createPublicKey({ key: { kty: "AKP", alg: "ML-DSA-65", pub }, format: "jwk" });
			return verify(null, message, key, signature);
		}
		vendoredVerify ??= vendoredMlDsa65();
		return vendoredVerify(Buffer.from(pub, "base64url"), message, signature) === true;
	} catch {
		return false;
	}
}

/**
 * Verify claims signed twice: a compact EdDSA JWT, and a detached ML-DSA-65 JWS
 * (RFC 7515 Appendix F, RFC 9964) over the JWT's own payload segment, so both
 * signatures cover the same bytes. Each key comes from `jwks` and must be pinned.
 * @param {unknown} token - JWT with protected header {alg: "EdDSA", kid, typ}
 * @param {unknown} proof - "<header>..<signature>", header {alg: "ML-DSA-65", kid, typ: pqTyp}
 * @param {unknown} jwks - Public keys offered with the document: candidates, not trust
 * @param {{ typ: string, pqTyp: string, pins: { ed25519: readonly string[], mlDsa65: readonly string[] }, revoked?: readonly string[], limit?: number }} policy
 * @returns {Record<string, unknown>} The verified claims
 */
export function verifyDualSigned(
	token,
	proof,
	jwks,
	{ typ, pqTyp, pins, revoked = REVOKED_SIGNERS, limit = 524_288 },
) {
	if (typeof token !== "string" || token.length > limit)
		throw new Error("Missing or oversized signed document");
	const parts = token.split(".");
	if (parts.length !== 3 || !parts.every((part) => B64URL.test(part)))
		throw new Error("Malformed signed document");
	const [head, payload, signature] = parts;
	const edKey = pinnedKey(jwks, header(head, "EdDSA", typ).kid, "Ed25519", pins.ed25519, revoked);
	if (
		!exact64(signature, 64) ||
		!verify(
			null,
			Buffer.from(`${head}.${payload}`, "ascii"),
			createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: edKey.x }, format: "jwk" }),
			Buffer.from(signature, "base64url"),
		)
	)
		throw new Error("Invalid Ed25519 signature");
	const detached = typeof proof === "string" && proof.length <= 4800 ? proof.split(".") : [];
	if (
		detached.length !== 3 ||
		detached[1] !== "" ||
		!/^[A-Za-z0-9_-]{1,320}$/.test(detached[0]) ||
		!exact64(detached[2], 3309)
	)
		throw new Error("Missing or malformed ML-DSA-65 signature");
	const pqKey = pinnedKey(
		jwks,
		header(detached[0], "ML-DSA-65", pqTyp).kid,
		"ML-DSA-65",
		pins.mlDsa65,
		revoked,
	);
	if (
		!verifyMlDsa65(
			pqKey.pub,
			Buffer.from(`${detached[0]}.${payload}`, "ascii"),
			Buffer.from(detached[2], "base64url"),
		)
	)
		throw new Error("Invalid ML-DSA-65 signature");
	const claims = decodeJson(payload, "claims");
	if (!claims || typeof claims !== "object" || Array.isArray(claims))
		throw new Error("Invalid claims");
	return claims;
}

/** The JOSE type of both signatures on a release manifest. */
export const RELEASE_TYP = "pharaoh-release+jwt";
/** Where a staged version keeps its signed release manifest, beside its package-lock.json. */
export const RELEASE_MANIFEST = ".pharaoh-release.json";
/** Size limits for release evidence (manifest, lockfile), in bytes. */
export const RELEASE_LIMITS = Object.freeze({ manifest: 65_536, lock: 4_194_304 });

/**
 * Whether releases must carry signed evidence: once both algorithms have pinned keys.
 * @param {{ ed25519: readonly string[], mlDsa65: readonly string[] }} [pins]
 */
export function releaseSigningRequired(pins = PINNED_SIGNERS.release) {
	return pins.ed25519.length > 0 && pins.mlDsa65.length > 0;
}

/**
 * Verify a release manifest: both signatures from pinned keys, then its claims
 * against this exact version and lockfile. Throws with the reason otherwise.
 * @param {Uint8Array | string} manifest - pharaoh-release.json
 * @param {Uint8Array} lock - The npm lockfile the runtime installs from
 * @param {{ version: string, pins?: { ed25519: readonly string[], mlDsa65: readonly string[] }, revoked?: readonly string[] }} expected
 * @returns {{ version: string, sourceRevision: string, integrity: string }} The verified claims
 */
export function verifyRelease(manifest, lock, { version, pins = PINNED_SIGNERS.release, revoked }) {
	if (manifest.length > RELEASE_LIMITS.manifest || lock.length > RELEASE_LIMITS.lock)
		throw new Error("Oversized release evidence");
	let evidence;
	try {
		evidence = JSON.parse(Buffer.from(manifest).toString("utf8"));
	} catch {
		throw new Error("Unreadable release manifest");
	}
	const claims = verifyDualSigned(evidence?.token, evidence?.proof, evidence?.keys, {
		typ: RELEASE_TYP,
		pqTyp: RELEASE_TYP,
		pins,
		...(revoked ? { revoked } : {}),
	});
	if (
		claims.schemaVersion !== 1 ||
		claims.package !== PACKAGE_NAME ||
		claims.version !== version ||
		claims.platform !== "any" ||
		!/^[0-9a-f]{40}$/.test(String(claims.sourceRevision)) ||
		!/^sha512-[A-Za-z0-9+/]{86}==$/.test(String(claims.integrity))
	)
		throw new Error("The signed release names another package, version or source");
	if (claims.lock !== createHash("sha256").update(lock).digest("hex"))
		throw new Error("The lockfile is not the signed one");
	let entry;
	try {
		entry = JSON.parse(Buffer.from(lock).toString("utf8")).packages[`node_modules/${PACKAGE_NAME}`];
	} catch {
		throw new Error("Unreadable lockfile");
	}
	if (entry?.version !== version || entry.integrity !== claims.integrity)
		throw new Error("The lockfile installs other bytes than the signed release");
	return claims;
}

/**
 * Whether a version directory holds a release manifest that verifies, under `pins`,
 * over the lockfile npm ci installed that directory from.
 * @param {string} root
 * @param {string} version
 * @param {{ ed25519: readonly string[], mlDsa65: readonly string[] }} [pins]
 * @returns {boolean}
 */
export function stagedReleaseVerified(root, version, pins = PINNED_SIGNERS.release) {
	const manifest = readSmallFile(join(root, version, RELEASE_MANIFEST), RELEASE_LIMITS.manifest);
	const lock = readSmallFile(join(root, version, "package-lock.json"), RELEASE_LIMITS.lock);
	try {
		return !!manifest && !!lock && !!verifyRelease(manifest, lock, { version, pins });
	} catch {
		return false;
	}
}

// BEGIN VENDORED ML-DSA-65 VERIFIER: generated by scripts/vendor-ml-dsa-verifier.mjs, do not edit.
// @noble/post-quantum 0.7.1 with @noble/hashes 2.4.0. MIT License,
// Copyright (c) 2024 Paul Miller (https://paulmillr.com). Verify-only: no keys, no randomness.
// biome-ignore-start lint: generated third-party bundle
// biome-ignore format: generated third-party bundle
function vendoredMlDsa65() {var __mldsa=(()=>{var Ht=Object.defineProperty;var Ve=Object.getOwnPropertyDescriptor;var Ze=Object.getOwnPropertyNames;var qe=Object.prototype.hasOwnProperty;var We=(t,e)=>{for(var n in e)Ht(t,n,{get:e[n],enumerable:!0})},Qe=(t,e,n,o)=>{if(e&&typeof e=="object"||typeof e=="function")for(let s of Ze(e))!qe.call(t,s)&&s!==n&&Ht(t,s,{get:()=>e[s],enumerable:!(o=Ve(e,s))||o.enumerable});return t};var Je=t=>Qe(Ht({},"__esModule",{value:!0}),t);var $n={};We($n,{verify:()=>Un});function It(t){return t instanceof Uint8Array||ArrayBuffer.isView(t)&&t.constructor.name==="Uint8Array"&&"BYTES_PER_ELEMENT"in t&&t.BYTES_PER_ELEMENT===1}var St=t=>t?`"${t}" `:"";function v(t,e=""){if(typeof t!="number")throw new TypeError(St(e)+"expected number, got "+typeof t);if(!Number.isSafeInteger(t)||t<0)throw new RangeError(St(e)+"expected integer >= 0, got "+t);return t}function de(t,e=""){if(typeof t!="boolean")throw new TypeError(St(e)+"expected boolean, got type="+typeof t);return t}function L(t,e,n=""){if(It(t)&&(e===void 0||t.length===e))return t;e!==void 0&&v(e,"length");let o=It(t),s=e!==void 0?` of length ${e}`:"",r=o?`length=${t.length}`:`type=${typeof t}`,i=St(n)+"expected Uint8Array"+s+", got "+r;throw o?new RangeError(i):new TypeError(i)}function he(t){if(typeof t!="function"||typeof t.create!="function")throw new TypeError("expected hash wrapped by utils.createHasher");if(v(t.outputLen),v(t.blockLen),t.outputLen<1||t.blockLen<1)throw new Error("hash blockLen / outputLen must be >= 1")}var tn=(t,e)=>{if(t===null||typeof t!="object"||Array.isArray(t))throw new TypeError((e==="object"?"":`"${e}" `)+"expected object, got type="+typeof t)},ae=(t,e)=>{tn(t,e);let n=Object.getPrototypeOf(t);if(n!==Object.prototype&&n!==null)throw new TypeError(`"${e}" expected plain object`);if(Object.hasOwn(t,"__proto__"))throw new TypeError(`"${e}.__proto__" is not allowed`)};function Pt(t,e=!0){if(t.destroyed)throw new Error("hash was destroyed");if(e&&t.finished)throw new Error("digest() was already called")}function ye(t,e){L(t,void 0,"output");let n=e.outputLen;if(!(t.length>=n))throw new RangeError('"output" expected length >= '+n)}function Ct(t){return new Uint32Array(t.buffer,t.byteOffset,Math.floor(t.byteLength/4))}function Ft(...t){for(let e=0;e<t.length;e++)t[e].fill(0)}var ge=new Uint8Array(new Uint32Array([287454020]).buffer)[0]===68;function en(t){return t<<24&4278190080|t<<8&16711680|t>>>8&65280|t>>>24&255}function nn(t){for(let e=0;e<t.length;e++)t[e]=en(t[e]);return t}var Kt=ge?t=>t:nn,on=typeof Uint8Array.from([]).toHex=="function"&&typeof Uint8Array.fromHex=="function",rn=Array.from({length:256},(t,e)=>e.toString(16).padStart(2,"0"));function xe(t){if(L(t),on)return t.toHex();let e="";for(let n=0;n<t.length;n++)e+=rn[t[n]];return e}function zt(...t){let e=0;for(let o=0;o<t.length;o++){let s=t[o];L(s),e+=s.length}let n=new Uint8Array(e);for(let o=0,s=0;o<t.length;o++){let r=t[o];n.set(r,s),s+=r.length}return n}function vt(t,e,n="opts"){return ae(t,"defaults"),e!==void 0&&ae(e,n),Object.assign(Object.create(null),t,e)}function we(t,e={}){if(typeof t!="function")throw new TypeError('"hashCons" expected function, got type='+typeof t);e=vt({},e,"info");let n=(s,r)=>t(r).update(s).digest(),o=t(void 0);return n.outputLen=o.outputLen,n.blockLen=o.blockLen,n.canXOF=o.canXOF,n.create=s=>t(s),Object.assign(n,e),Object.freeze(n)}function be(t=32){v(t,"bytesLength");let e=typeof globalThis=="object"?globalThis.crypto:null;if(typeof e?.getRandomValues!="function")throw new Error("crypto.getRandomValues must be defined");if(t>65536)throw new RangeError(`"bytesLength" expected <= 65536, got ${t}`);return e.getRandomValues(new Uint8Array(t))}var Gt=t=>({oid:Uint8Array.from([6,9,96,134,72,1,101,3,4,2,t])});function Yt(t,e="object"){if(t===null||typeof t!="object"||Array.isArray(t))throw new TypeError(e==="object"?"expected valid options object":`"${e}" expected object, got type=${typeof t}`);return t}var sn=t=>t?`"${t}" `:"";function me(t,e=""){if(typeof t!="boolean")throw new TypeError(sn(e)+"expected boolean, got type="+typeof t);return t}function Ee(t,e={},n={},o="object"){Yt(t,o),Yt(e,"fields"),Yt(n,"optFields");function s(i,h,l){let g=o==="object"?`param "${String(i)}"`:`"${o}.${String(i)}"`,_=t[i];if(!Object.hasOwn(t,i)&&(l?_!==void 0:h!=="function"))throw new TypeError(`${g} is invalid: expected own property`);if(l&&_===void 0)return;let b=typeof _;if(b!==h||_===null)throw new TypeError(`${g} is invalid: expected ${h}, got ${b}`)}let r=(i,h)=>Object.entries(i).forEach(([l,g])=>s(l,g,h));r(e,!1),r(n,!0)}var Mt=BigInt(4294967295),Te=BigInt(32);function cn(t,e=!1){return e?{h:Number(t&Mt),l:Number(t>>Te&Mt)}:{h:Number(t>>Te&Mt)|0,l:Number(t&Mt)|0}}function Ae(t,e=!1){let n=t.length,o=new Uint32Array(n),s=new Uint32Array(n);for(let r=0;r<n;r++){let{h:i,l:h}=cn(t[r],e);[o[r],s[r]]=[i,h]}return[o,s]}var fn=BigInt(0),Et=BigInt(1),un=BigInt(2),ln=BigInt(7),pn=BigInt(256),an=BigInt(113),_e=[],Le=[],ke=[];for(let t=0,e=Et,n=1,o=0;t<24;t++){[n,o]=[o,(2*n+3*o)%5],_e.push(2*(5*o+n)),Le.push((t+1)*(t+2)/2%64);let s=fn;for(let r=0;r<7;r++)e=(e<<Et^(e>>ln)*an)%pn,e&un&&(s^=Et<<(Et<<BigInt(r))-Et);ke.push(s)}var je=Ae(ke,!0),dn=je[0],hn=je[1],yn=(t,e,n)=>t<<n|e>>>32-n,gn=(t,e,n)=>e<<n|t>>>32-n,xn=(t,e,n)=>e<<n-32|t>>>64-n,wn=(t,e,n)=>t<<n-32|e>>>64-n,Oe=(t,e,n)=>n>32?xn(t,e,n):yn(t,e,n),Be=(t,e,n)=>n>32?wn(t,e,n):gn(t,e,n),mt=new Uint32Array(10);function bn(t,e=24){if(!(t instanceof Uint32Array))throw new TypeError('"s" expected Uint32Array(50), got type='+typeof t);if(t.length!==50)throw new RangeError('"s" expected Uint32Array(50), got length='+t.length);if(v(e,"rounds"),e<1||e>24)throw new Error('"rounds" expected integer 1..24');for(let n=24-e;n<24;n++){for(let r=0;r<10;r++)mt[r]=t[r]^t[r+10]^t[r+20]^t[r+30]^t[r+40];for(let r=0;r<10;r+=2){let i=(r+8)%10,h=(r+2)%10,l=mt[h],g=mt[h+1],_=Oe(l,g,1)^mt[i],b=Be(l,g,1)^mt[i+1];for(let I=0;I<50;I+=10)t[r+I]^=_,t[r+I+1]^=b}let o=t[2],s=t[3];for(let r=0;r<24;r++){let i=Le[r],h=Oe(o,s,i),l=Be(o,s,i),g=_e[r];o=t[g],s=t[g+1],t[g]=h,t[g+1]=l}for(let r=0;r<50;r+=10){let i=t[r],h=t[r+1],l=t[r+2],g=t[r+3];t[r]^=~t[r+2]&t[r+4],t[r+1]^=~t[r+3]&t[r+5],t[r+2]^=~t[r+4]&t[r+6],t[r+3]^=~t[r+5]&t[r+7],t[r+4]^=~t[r+6]&t[r+8],t[r+5]^=~t[r+7]&t[r+9],t[r+6]^=~t[r+8]&i,t[r+7]^=~t[r+9]&h,t[r+8]^=~i&l,t[r+9]^=~h&g}t[0]^=dn[n],t[1]^=hn[n]}Ft(mt)}var Dt=class t{state;pos=0;posOut=0;finished=!1;state32;destroyed=!1;blockLen;suffix;outputLen;canXOF;enableXOF=!1;rounds;constructor(e,n,o,s=!1,r=24){if(v(e,"blockLen"),v(n,"suffix"),v(r,"rounds"),de(s,"enableXOF"),this.blockLen=e,this.suffix=n,this.outputLen=o,this.enableXOF=s,this.canXOF=s,this.rounds=r,v(o,"outputLen"),!(0<e&&e<200))throw new Error('"blockLen" must be 1..199');this.state=new Uint8Array(200),this.state32=Ct(this.state)}clone(){return this._cloneInto()}keccak(){Kt(this.state32),bn(this.state32,this.rounds),Kt(this.state32),this.posOut=0,this.pos=0}update(e){Pt(this),L(e);let{blockLen:n,state:o,state32:s}=this,r=e.length,i=n%4===0&&e.byteOffset%4===0,h=n/4,l=i&&r>=n?Ct(e):void 0;for(let g=0;g<r;){if(l!==void 0&&this.pos===0&&g%4===0&&r-g>=n){for(let b=0,I=g/4;b<h;b++)s[b]^=l[I+b];g+=n,this.pos=n,this.keccak();continue}let _=Math.min(n-this.pos,r-g);for(let b=0;b<_;b++)o[this.pos++]^=e[g++];this.pos===n&&this.keccak()}return this}finish(){if(this.finished)return;this.finished=!0;let{state:e,suffix:n,pos:o,blockLen:s}=this;e[o]^=n,(n&128)!==0&&o===s-1&&this.keccak(),e[s-1]^=128,this.keccak()}writeInto(e){Pt(this,!1),L(e),this.finish();let n=this.state,{blockLen:o}=this;for(let s=0,r=e.length;s<r;){this.posOut>=o&&this.keccak();let i=Math.min(o-this.posOut,r-s);e.set(n.subarray(this.posOut,this.posOut+i),s),this.posOut+=i,s+=i}return e}xofInto(e){if(!this.enableXOF)throw new Error("XOF is not enabled");return this.writeInto(e)}xof(e){return v(e),this.xofInto(new Uint8Array(e))}digestInto(e){if(ye(e,this),this.finished)throw new Error("digest() was already called");this.writeInto(e.length===this.outputLen?e:e.subarray(0,this.outputLen)),this.destroy()}digest(){let e=new Uint8Array(this.outputLen);return this.digestInto(e),e}destroy(){this.destroyed=!0,Ft(this.state)}_cloneInto(e){let{blockLen:n,suffix:o,outputLen:s,rounds:r,enableXOF:i}=this;return e||=new t(n,o,s,i,r),e.blockLen=n,e.state32.set(this.state32),e.pos=this.pos,e.posOut=this.posOut,e.finished=this.finished,e.rounds=r,e.suffix=o,e.outputLen=s,e.enableXOF=i,e.canXOF=this.canXOF,e.destroyed=this.destroyed,e}};var Ie=(t,e,n,o={})=>we((s={})=>(s=vt({},s),new Dt(e,t,s.dkLen===void 0?n:s.dkLen,!0)),o),Se=Ie(31,168,16,Gt(11)),G=Ie(31,136,32,Gt(12));function Tt(t,e="n"){if(typeof t!="number")throw new TypeError(`wrong u32 integer "${e}": expected number, got type=${typeof t}`);if(!Number.isSafeInteger(t)||t<0||t>4294967295)throw new RangeError(`wrong u32 integer "${e}": expected 0..4294967295, got ${t}`);return t}function Ue(t){return Tt(t,"x"),(t&t-1)===0&&t!==0}function Xt(t,e){if(Tt(t),typeof e!="number")throw new TypeError('"bits" expected number, got type='+typeof e);if(!Number.isSafeInteger(e)||e<0||e>32)throw new Error(`expected integer 0 <= bits <= 32, got ${e}`);let n=0;for(let o=0;o<e;o++,t>>>=1)n=n<<1|t&1;return n>>>0}function $e(t){return Tt(t),31-Math.clz32(t)}function Me(t){if(!t||typeof t!="object"||typeof t.length!="number")throw new TypeError('"values" expected array-like, got type='+typeof t);let e=t.length;if(!Ue(e))throw new Error("expected positive power-of-two length, got "+e);let n=$e(e);for(let o=0;o<e;o++){let s=Xt(o,n);if(o<s){let r=t[o];t[o]=t[s],t[s]=r}}return t}var Vt=(t,e)=>{Ee(e,{N:"number",roots:"object",dit:"boolean"},{invertButterflies:"boolean",skipStages:"number",brp:"boolean"},"coreOpts");let{N:n,roots:o,dit:s,invertButterflies:r=!1,skipStages:i=0,brp:h=!0}=e;Tt(n,"coreOpts.N");let l=$e(n);if(!Ue(n))throw new Error("FFT: Polynomial size should be power of two");Tt(i,"coreOpts.skipStages");let g=l===0?0:l-1;if(i>g)throw new Error(`FFT: wrong skipStages: expected 0 <= skipStages <= ${g}`);if(o.length!==n)throw new Error(`FFT: wrong roots length: expected ${n}, got ${o.length}`);let _=s!==r;return b=>{if(b.length!==n)throw new Error("FFT: wrong Polynomial length");s&&h&&Me(b);for(let I=0,ut=1;I<l-i;I++){let Q=s?I+1+i:l-I,J=1<<Q,tt=J>>1,wt=n>>Q;for(let lt=0;lt<n;lt+=J)for(let d=0,w=ut++;d<tt;d++){let B=r?s?n-w:w:d*wt,D=lt+d,K=lt+d+tt,S=o[B],z=b[K],R=b[D];if(_){let F=t.mul(z,S);b[D]=t.add(R,F),b[K]=t.sub(R,F)}else r?(b[D]=t.add(z,R),b[K]=t.mul(t.sub(z,R),S)):(b[D]=t.add(R,z),b[K]=t.mul(t.sub(R,z),S))}}return!s&&h&&Me(b),b}};var st=L;var Zt=be;function mn(t,e,n=()=>{}){if(!Array.isArray(t))throw new TypeError(`"${e}" expected array, got type=${typeof t}`);for(let o=0;o<t.length;o++)n(t[o],`${e}[${o}]`);return t}function En(t,e="object"){if(t===null||typeof t!="object"||Array.isArray(t))throw new TypeError(e==="object"?"expected valid options object":`"${e}" expected object, got type=${typeof t}`);return t}function qt(t,e){if(t=L(t),e=L(e),t.length!==e.length)return!1;let n=0;for(let o=0;o<t.length;o++)n|=t[o]^e[o];return n===0}function Tn(t){if(It(t))throw new TypeError('"opts" expected object, got Uint8Array');En(t,"opts");let e=Object.getPrototypeOf(t);if(e!==null&&e!==Object.prototype)throw new TypeError('"opts" expected a plain object')}var An=Object.freeze(["context"]),On=Object.freeze(["context","extraEntropy"]);function Ut(t,e){Tn(t);let n=Object.assign(Object.create(null),t);for(let[o,s]of Object.entries(n))if(s!==void 0&&!e.includes(o))throw new TypeError('unexpected option "'+String(o)+'"; expected one of: '+e.join(", "));return Object.freeze(n)}function Wt(t,e=An){let n=Ut(t,e);return n.context!==void 0&&L(n.context,void 0,"opts.context"),n}function $t(t,e=On){let n=Ut(t,e);return n.context!==void 0&&L(n.context,void 0,"opts.context"),n.extraEntropy!==!1&&n.extraEntropy!==void 0&&L(n.extraEntropy,void 0,"opts.extraEntropy"),n}function At(t,...e){let n=s=>typeof s=="number"?s:s.bytesLen,o=e.reduce((s,r)=>s+n(r),0);return{bytesLen:o,encode:s=>{let r=new Uint8Array(o);for(let i=0,h=0;i<e.length;i++){let l=e[i],g=n(l),_=typeof l=="number"?s[i]:l.encode(s[i]);L(_,g,t),r.set(_,h),typeof l!="number"&&_.fill(0),h+=g}return r},decode:s=>{L(s,o,t);let r=[];for(let i of e){let h=n(i),l=s.subarray(0,h);r.push(typeof i=="number"?l:i.decode(l)),s=s.subarray(h)}return r}}}function gt(t,e){let n=t,o=e*n.bytesLen;return{bytesLen:o,encode:s=>{let r=mn(s,"u");if(r.length!==e)throw new RangeError(`vecCoder.encode: wrong length=${r.length}. Expected: ${e}`);let i=new Uint8Array(o);for(let h=0,l=0;h<r.length;h++){let g=n.encode(r[h]);i.set(g,l),g.fill(0),l+=g.length}return i},decode:s=>{L(s,o);let r=[];for(let i=0;i<s.length;i+=n.bytesLen)r.push(n.decode(s.subarray(i,i+n.bytesLen)));return r}}}function $(...t){for(let e of t)if(Array.isArray(e))for(let n of e)n.fill(0);else e.fill(0)}function Qt(t){if(v(t,"bits"),t>32)throw new RangeError('"bits" expected <= 32, got '+t);return t===32?4294967295:~(-1<<t)>>>0}var Re=Uint8Array.of();function Jt(t,e=Re){if(L(t,void 0,"msg"),L(e,void 0,"ctx"),e.length>255)throw new RangeError("context should be 255 bytes or less");return zt(new Uint8Array([0,e.length]),e,t)}var Bn=Uint8Array.from([6,9,96,134,72,1,101,3,4,2]),_n={"060960864801650304020b":32,"060960864801650304020c":64};function te(t,e=0){if(typeof t!="function"||typeof t.create!="function")throw new TypeError('"hash" expected hash function, got type='+typeof t);he(t),v(e,"requiredStrength");let n=t.oid;if(L(n,void 0,"hash.oid"),!qt(n.subarray(0,10),Bn))throw new Error('"hash.oid" is invalid: expected NIST hash');let o=_n[xe(n)];if(o!==void 0&&t.outputLen!==o)throw new Error("Pre-hash XOF output length must be "+o+" bytes for this OID, got: "+t.outputLen);let s=t.outputLen*8/2;if(e>s)throw new Error("Pre-hash security strength too low: "+s+", required: "+e)}function ee(t,e,n=Re){if(te(t),L(e,void 0,"msg"),L(n,void 0,"ctx"),n.length>255)throw new RangeError("context should be 255 bytes or less");let o=t(e);return zt(new Uint8Array([1,n.length]),n,t.oid,o)}var Ne=t=>{let{newPoly:e,N:n,Q:o,F:s,ROOT_OF_UNITY:r,brvBits:i,isKyber:h}=t,l=(d,w=o)=>{let B=d%w|0;return(B>=0?B|0:w+B|0)|0},g=(d,w=o)=>{let B=l(d,w)|0;return(B>w>>1?B-w|0:B)|0};function _(){let d=e(n);for(let w=0;w<n;w++){let B=Xt(w,i),D=BigInt(r)**BigInt(B)%BigInt(o);d[w]=Number(D)|0}return d}let b=_(),I=d=>{throw new Error("not implemented")},ut=h?{add:(d,w)=>{let B=d+w|0;return B>=o?B-o|0:B},sub:(d,w)=>{let B=d-w|0;return B<0?B+o|0:B},mul:(d,w)=>l((d|0)*(w|0))|0,inv:I}:{add:(d,w)=>l((d|0)+(w|0))|0,sub:(d,w)=>l((d|0)-(w|0))|0,mul:(d,w)=>l((d|0)*(w|0))|0,inv:I},Q={N:n,roots:b,invertButterflies:!0,skipStages:h?1:0,brp:!1},J=Vt(ut,{dit:!1,...Q}),tt=Vt(ut,{dit:!0,...Q}),wt={encode:d=>J(d),decode:d=>{tt(d);for(let w=0;w<d.length;w++)d[w]=l(s*d[w]);return d}};return{mod:l,smod:g,nttZetas:b,NTT:{encode:d=>wt.encode(d),decode:d=>wt.decode(d)},bitsCoder:(d,w)=>{for(let K=0,S=0;K<n;K++)S+=d,S>32&&Qt(S),S%=8;let B=Qt(d),D=d*(n/8);return{bytesLen:D,encode:K=>{let S=K,z=new Uint8Array(D);for(let R=0,F=0,et=0,_t=0;R<S.length;R++)for(F|=(w.encode(S[R])&B)<<et,et+=d;et>=8;et-=8,F>>=8)z[_t++]=F&255;return z},decode:K=>{let S=e(n);for(let z=0,R=0,F=0,et=0;z<K.length;z++)for(R|=K[z]<<F,F+=8;F>=d;F-=d,R>>=d)S[et++]=w.decode(R&B);return S}}}}},He=t=>(e,n)=>{n||(n=t.blockLen);let o=new Uint8Array(e.length+2);o.set(e);let s=e.length,r=new Uint8Array(n),i=t.create({}),h=0,l=0;return{stats:()=>({calls:h,xofs:l}),get:(g,_)=>(o[s+0]=g,o[s+1]=_,i.destroy(),i=t.create({}).update(o),h++,()=>(l++,i.xofInto(r))),clean:()=>{i.destroy(),$(r,o)}}},Pe=He(Se),Ce=He(G);var Fe=Object.freeze(["extraEntropy","externalMu"]),Ln=Object.freeze(["externalMu"]);function Ke(t,e){let n=Ut(t,e);return n.externalMu!==void 0&&me(n.externalMu,"opts.externalMu"),n}var O=256,ft=8380417,kn=1753,jn=8347681,xt=13,ne=Math.floor((ft-1)/88)|0,oe=Math.floor((ft-1)/32)|0,In=Object.freeze({2:Object.freeze({K:4,L:4,D:xt,GAMMA1:2**17,GAMMA2:ne,TAU:39,ETA:2,OMEGA:80}),3:Object.freeze({K:6,L:5,D:xt,GAMMA1:2**19,GAMMA2:oe,TAU:49,ETA:4,OMEGA:55}),5:Object.freeze({K:8,L:7,D:xt,GAMMA1:2**19,GAMMA2:oe,TAU:60,ETA:2,OMEGA:75})}),Y=t=>new Int32Array(t),E=Ne({N:O,Q:ft,F:jn,ROOT_OF_UNITY:kn,newPoly:Y,isKyber:!1,brvBits:8}),ze=t=>t,Ot=(t,e=ze,n=ze)=>E.bitsCoder(t,{encode:o=>e(n(o)),decode:o=>n(e(o))}),ct=(t,e)=>{let n=t,o=e;for(let s=0;s<n.length;s++)n[s]=E.mod(n[s]+o[s]);return n},ve=(t,e)=>{let n=t,o=e;for(let s=0;s<n.length;s++)n[s]=E.mod(n[s]-o[s]);return n},Sn=t=>{let e=t;for(let n=0;n<O;n++)e[n]<<=xt;return e},Bt=(t,e)=>{let n=t;for(let o=0;o<O;o++)if(Math.abs(E.smod(n[o]))>=e)return!0;return!1},it=(t,e)=>{let n=t,o=e,s=Y(O);for(let r=0;r<n.length;r++)s[r]=E.mod(n[r]*o[r]);return s};function Rt(t){let e=t,n=Y(O);for(let o=0;o<O;){let s=e();if(s.length%3)throw new Error("RejNTTPoly: unaligned block");for(let r=0;o<O&&r<=s.length-3;r+=3){let i=(s[r+0]|s[r+1]<<8|s[r+2]<<16)&8388607;i<ft&&(n[o++]=i)}}return n}function Mn(t){let e=t,{K:n,L:o,GAMMA1:s,GAMMA2:r,TAU:i,ETA:h,OMEGA:l}=e,{CRH_BYTES:g,TR_BYTES:_,C_TILDE_BYTES:b,XOF128:I,XOF256:ut,securityLevel:Q}=e;if(![2,4].includes(h))throw new Error("Wrong ETA");if(![1<<17,1<<19].includes(s))throw new Error("Wrong GAMMA1");if(![ne,oe].includes(r))throw new Error("Wrong GAMMA2");let J=i*h,tt=c=>{let p=E.mod(c),f=E.smod(p,2*r)|0;return p-f===ft-1?{r1:0,r0:f-1|0}:{r1:Math.floor((p-f)/(2*r))|0,r0:f}},wt=c=>tt(c).r1,lt=c=>tt(c).r0,d=(c,p)=>c<=r||c>ft-r||c===ft-r&&p===0?0:1,w=Math.floor((ft-1)/(2*r)),B=(c,p)=>{let{r1:f,r0:u}=tt(p);return c===1?u>0?E.mod(f+1,w)|0:E.mod(f-1,w)|0:f|0},D=c=>{let p=E.mod(c),f=E.smod(p,2**xt)|0;return{r1:Math.floor((p-f)/2**xt)|0,r0:f}},K={bytesLen:l+n,encode:c=>{let p=c;if(p===!1)throw new Error("hint.encode: hint is false");let f=new Uint8Array(l+n);for(let u=0,a=0;u<n;u++){for(let y=0;y<O;y++)p[u][y]!==0&&(f[a++]=y);f[l+u]=a}return f},decode:c=>{let p=[],f=0;for(let u=0;u<n;u++){let a=Y(O);if(c[l+u]<f||c[l+u]>l)return!1;for(let y=f;y<c[l+u];y++){if(y>f&&c[y]<=c[y-1])return!1;a[c[y]]=1}f=c[l+u],p.push(a)}for(let u=f;u<l;u++)if(c[u]!==0)return!1;return p}},S=Ot(h===2?3:4,c=>h-c,c=>{if(!(-h<=c&&c<=h))throw new Error(`malformed key s1/s3 ${c} outside of ETA range [${-h}, ${h}]`);return c}),z=Ot(13,c=>(1<<xt-1)-c),R=Ot(10),F=Ot(s===1<<17?18:20,c=>E.smod(s-c)),et=Ot(r===ne?6:4),_t=gt(et,n),Lt=At("publicKey",32,gt(R,n)),kt=At("secretKey",32,32,_,gt(S,o),gt(S,n),gt(z,n)),jt=At("signature",b,gt(F,o),K),re=h===2?c=>c<15?2-c%5:!1:c=>c<9?4-c:!1;function se(c){let p=c,f=Y(O);for(let u=0;u<O;){let a=p();for(let y=0;u<O&&y<a.length;y+=1){let m=re(a[y]&15),k=re(a[y]>>4&15);m!==!1&&(f[u++]=m),u<O&&k!==!1&&(f[u++]=k)}}return f}let ce=c=>{let p=Y(O),f=G.create({}).update(c),u=new Uint8Array(G.blockLen);f.xofInto(u);let a=u.slice(0,8);for(let y=O-i,m=8,k=0,N=0;y<O;y++){let H=y+1;for(;H>y;)H=u[m++],!(m<G.blockLen)&&(f.xofInto(u),m=0);p[y]=p[H],p[H]=1-((a[k]>>N++&1)<<1),N>=8&&(k++,N=0)}return p},ie=c=>{let p=c,f=Y(O),u=Y(O);for(let a=0;a<p.length;a++){let{r0:y,r1:m}=D(p[a]);f[a]=y,u[a]=m}return{r0:f,r1:u}},Ye=(c,p)=>{let f=c,u=p;for(let a=0;a<O;a++)f[a]=B(u[a],f[a]);return f},De=(c,p)=>{let f=c,u=p,a=Y(O),y=0;for(let m=0;m<O;m++){let k=d(f[m],u[m]);a[m]=k,y+=k}return{v:a,cnt:y}},fe=32,ue=At("seed",32,64,32),X=Object.freeze({info:Object.freeze({type:"internal-ml-dsa"}),lengths:Object.freeze({secretKey:kt.bytesLen,publicKey:Lt.bytesLen,seed:32,signature:jt.bytesLen,signRand:fe}),keygen:c=>{let p=new Uint8Array(34),f=c===void 0;f&&(c=Zt(32)),st(c,32,"seed"),p.set(c),f&&$(c),p[32]=n,p[33]=o;let[u,a,y]=ue.decode(G(p,{dkLen:ue.bytesLen})),m=ut(a),k=[];for(let x=0;x<o;x++)k.push(se(m.get(x&255,x>>8&255)));let N=[];for(let x=o;x<o+n;x++)N.push(se(m.get(x&255,x>>8&255)));let H=k.map(x=>E.NTT.encode(x.slice())),P=[],C=[],Z=I(u),M=Y(O);for(let x=0;x<n;x++){$(M);for(let j=0;j<o;j++){let U=Rt(Z.get(j,x));ct(M,it(U,H[j]))}E.NTT.decode(M);let{r0:at,r1:T}=ie(ct(M,N[x]));P.push(at),C.push(T)}let V=Lt.encode([u,C]),nt=G(V,{dkLen:_}),pt=kt.encode([u,y,nt,k,N,P]);return Z.clean(),m.clean(),$(u,a,y,k,N,H,M,P,C,nt,p),{publicKey:V,secretKey:pt}},getPublicKey:c=>{let[p,f,u,a,y,m]=kt.decode(c),k=I(p),N=a.map(C=>E.NTT.encode(C.slice())),H=[],P=Y(O);for(let C=0;C<n;C++){P.fill(0);for(let M=0;M<o;M++){let V=Rt(k.get(M,C));ct(P,it(V,N[M]))}E.NTT.decode(P),ct(P,y[C]);let{r1:Z}=ie(P);H.push(Z)}return k.clean(),$(P,N,m,a,y),Lt.encode([p,H])},sign:(c,p,f={})=>{f=$t(f,Fe),f=Ke(f,Fe);let{extraEntropy:u,externalMu:a=!1}=f;a&&st(c,g,"mu");let y=u===!1||u===void 0,m=u===!1?new Uint8Array(32):u===void 0?Zt(fe):u;st(m,32,"extraEntropy");let k=(()=>{try{return kt.decode(p)}catch(T){throw y&&$(m),T}})(),[N,H,P,C,Z,M]=k,V=[],nt=I(N);for(let T=0;T<n;T++){let j=[];for(let U=0;U<o;U++)j.push(Rt(nt.get(U,T)));V.push(j)}nt.clean();for(let T=0;T<o;T++)E.NTT.encode(C[T]);for(let T=0;T<n;T++)E.NTT.encode(Z[T]),E.NTT.encode(M[T]);let pt=a?c:G.create({dkLen:g}).update(P).update(c).digest(),x=G.create({dkLen:g}).update(H).update(m).update(pt).digest();y&&$(m),st(x,g);let at=ut(x,F.bytesLen);t:for(let T=0;;){let j=[];for(let A=0;A<o;A++,T++)j.push(F.decode(at.get(T&255,T>>8)()));let U=j.map(A=>E.NTT.encode(A.slice())),q=[];for(let A=0;A<n;A++){let yt=Y(O);for(let W=0;W<o;W++)ct(yt,it(V[A][W],U[W]));E.NTT.decode(yt),q.push(yt)}let dt=q.map(A=>A.map(wt)),ht=G.create({dkLen:b}).update(pt).update(_t.encode(dt)).digest(),ot=E.NTT.encode(ce(ht)),rt=C.map(A=>it(A,ot));for(let A=0;A<o;A++)if(ct(E.NTT.decode(rt[A]),j[A]),Bt(rt[A],s-J)){$(ht,rt,ot,dt,q,U,j);continue t}let le=0,bt=[];for(let A=0;A<n;A++){let yt=E.NTT.decode(it(Z[A],ot)),W=ve(q[A],yt).map(lt);if(Bt(W,r-J)){$(ht,rt,ot,dt,q,U,j,bt,yt,W);continue t}let Nt=E.NTT.decode(it(M[A],ot));if(Bt(Nt,r)){$(ht,rt,ot,dt,q,U,j,bt,yt,W,Nt);continue t}ct(W,Nt);let pe=De(W,dt[A]);bt.push(pe.v),le+=pe.cnt}if(le>l){$(ht,rt,ot,dt,q,U,j,bt);continue}at.clean();let Xe=jt.encode([ht,rt,bt]);return $(ht,rt,bt,ot,dt,q,U,j,x,C,Z,M,...V),a||$(pt),Xe}throw new Error("Unreachable code path reached, report this error")},verify:(c,p,f,u={})=>{u=Ke(u,Ln);let{externalMu:a=!1}=u;a&&st(p,g,"mu");let[y,m]=Lt.decode(f),k=G(f,{dkLen:_});if(c.length!==jt.bytesLen)return!1;let[N,H,P]=jt.decode(c);if(P===!1)return!1;for(let x=0;x<o;x++)if(Bt(H[x],s-J))return!1;let C=a?p:G.create({dkLen:g}).update(k).update(p).digest(),Z=E.NTT.encode(ce(N)),M=H.map(x=>x.slice());for(let x=0;x<o;x++)E.NTT.encode(M[x]);let V=[],nt=I(y);for(let x=0;x<n;x++){let at=it(E.NTT.encode(Sn(m[x])),Z),T=Y(O);for(let U=0;U<o;U++){let q=Rt(nt.get(U,x));ct(T,it(q,M[U]))}let j=E.NTT.decode(ve(T,at));V.push(Ye(j,P[x]))}nt.clean();let pt=G.create({dkLen:b}).update(C).update(_t.encode(V)).digest();for(let x of P)if(!(x.reduce((T,j)=>T+j,0)<=l))return!1;for(let x of H)if(Bt(x,s-J))return!1;return qt(N,pt)}});return Object.freeze({info:Object.freeze({type:"ml-dsa"}),internal:X,securityLevel:Q,keygen:X.keygen,lengths:X.lengths,getPublicKey:X.getPublicKey,sign:(c,p,f={})=>{f=$t(f);let u=Jt(c,f.context),a=X.sign(u,p,{extraEntropy:f.extraEntropy,externalMu:!1});return $(u),a},verify:(c,p,f,u={})=>(u=Wt(u),st(c,void 0,"signature"),X.verify(c,Jt(p,u.context),f,{externalMu:!1})),prehash:c=>{te(c,Q);let p=c;return Object.freeze({info:Object.freeze({type:"hashml-dsa"}),securityLevel:Q,lengths:X.lengths,keygen:X.keygen,getPublicKey:X.getPublicKey,sign:(f,u,a={})=>{a=$t(a);let y=ee(p,f,a.context),m=X.sign(y,u,{extraEntropy:a.extraEntropy,externalMu:!1});return $(y),m},verify:(f,u,a,y={})=>(y=Wt(y),st(f,void 0,"signature"),X.verify(f,ee(p,u,y.context),a,{externalMu:!1}))})}})}var Ge=Mn({...In[3],CRH_BYTES:64,TR_BYTES:64,C_TILDE_BYTES:48,XOF128:Pe,XOF256:Ce,securityLevel:192});var Un=(t,e,n)=>Ge.verify(n,e,t);return Je($n);})();return __mldsa.verify}
// biome-ignore-end lint: generated third-party bundle
// END VENDORED ML-DSA-65 VERIFIER

async function main() {
	const launcher = realpathSync(fileURLToPath(import.meta.url));
	const root = dirname(launcher);
	const [mode, family, ...rest] = process.argv.slice(2);
	if (mode === "hook") {
		if (family === "probe") {
			// Install's readiness check for a portable hook entry: the families this launcher runs.
			const hooks = [...Object.keys(HOOKS), ...Object.keys(HOME_HOOKS)].sort();
			process.stdout.write(`${JSON.stringify({ launcher: "v1", hooks })}\n`);
			return;
		}
		let target = null;
		// The parent of the runtimes directory (~/.pharaoh/runtimes/mcp) is Pharaoh's home.
		if (Object.hasOwn(HOME_HOOKS, family))
			target = HOME_HOOKS[family](dirname(dirname(root)), rest[0]);
		else if (Object.hasOwn(HOOKS, family)) {
			// A hook never activates or logs: it runs whatever version is current, or nothing.
			const selected = selectVersion(root, { log: false });
			if (selected) {
				target = join(packageRoot(root, selected.version), HOOKS[family]);
				// The hook names the launch it belongs to, as the proxy does (local-worktree-hook.mjs).
				globalThis[Symbol.for("pharaoh.launcher")] = {
					path: launcher,
					root,
					version: selected.version,
				};
			}
		}
		if (!target) return;
		const args =
			family === "native-feed" ? nativeFeedArguments(dirname(dirname(root)), rest) : rest;
		process.argv = [process.argv[0], target, ...args];
		try {
			await import(pathToFileURL(target).href);
		} catch {
			// A missing hook (or a broken one) never fails the client's session.
		}
		return;
	}
	const [crashed, sent, crashedTrial] = process.env[REPLAY]?.split(" ") ?? [];
	delete process.env[REPLAY];
	try {
		// Standing in for a version that crashed, this start takes the last one that worked, not a new one.
		if (!crashed) await activatePending(root);
	} catch {
		// An update that can't be applied leaves current running.
	}
	const serving = SERVES.has(mode) && !process.stdin.isTTY;
	const selected = serving ? selectServing(root, crashed, crashedTrial) : selectVersion(root);
	if (!selected) {
		process.stderr.write(
			"Pharaoh: no usable runtime is installed. Run npx @pharaoh-so/mcp@latest install.\n",
		);
		process.exit(1);
	}
	// Never import a fallback (including versions that treat unknown commands as install).
	if (
		mode === "recover-claude" &&
		(rest.length !== 1 ||
			selected.version !== family ||
			readPointer(root, "current.json")?.version !== family ||
			!stagedReleaseVerified(root, family))
	) {
		process.stderr.write(
			"Pharaoh could not activate the signed release for Claude recovery. Run update again.\n",
		);
		process.exitCode = 1;
		return;
	}
	let onAnswer;
	const answered = new Promise((resolve) => {
		onAnswer = resolve;
	});
	// The running proxy reads which launcher started it from here (src/version.ts).
	globalThis[Symbol.for("pharaoh.launcher")] = {
		path: launcher,
		root,
		version: selected.version,
		...(selected.trial && { trial: true, answered }),
	};
	watchStart(root, launcher, selected, onAnswer);
	if (serving && sent) process.stdin.unshift(Buffer.from(sent, "base64"));
	await import(pathToFileURL(selected.entry).href);
}

/** Whether node is running this file itself (not a module that imported it for its helpers). */
function invokedDirectly() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (invokedDirectly()) await main();
