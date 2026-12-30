/**
 * Automatic updates: when the background updater runs, who it leaves alone, the switch,
 * and which old versions it removes. A proxy the stable launcher started checks a small
 * local file (runtimes/mcp/auto-update.json) and, when a check is due, starts
 * `update --background` as a separate process with no stdio (runBackgroundUpdate in
 * update.ts: the same verifier as an update a person asks for). The session never waits
 * for it and never changes version; the launcher activates the release at the next start.
 */
import { spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	AUTO_STATE,
	automaticUpdatesHeld,
	launcherRuns,
	logUpdate,
	readPointer,
	removePointer,
	withActivateLock,
	withActivateLockSync,
	writePointer,
} from "../runtime/launcher-v1.mjs";
import {
	copyUpdateNoticeHook,
	UPDATE_NOTICE_HOOK,
	updatesItself,
} from "../runtime/update-notice.mjs";
import { getPackageVersion, launcherInfo, PACKAGE_NAME, UPGRADE_COMMAND } from "./version.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const FIRST_CHECK_MS = 10_000;
/** After this many failures in a row on one release, wait for the next release. */
const MAX_FAILURES = 5;
/** How long current.json must have stood before an old version goes: a start reads it, then records itself. */
const SETTLED_MS = 10 * 60_000;
/** Room for one more version (about 50 MB, more while npm unpacks it). */
const MIN_FREE_BYTES = 500 * 1024 * 1024;
/** With this many versions of its own still in use, the updater adds no more. */
const MAX_VERSIONS = 6;

/** What auto-update.json holds; every field is optional and unknown ones are kept. */
export interface AutoUpdateState {
	/** The person switched automatic updates off. */
	off?: boolean;
	/** The exact version the person asked install for; holds while that version is current. */
	pinned?: string;
	/** An administrator sets Pharaoh up on this machine. */
	managed?: boolean;
	/** The version whose session last started a check. */
	seen?: string;
	/** No check before this time (ISO 8601). */
	nextAt?: string;
	/** When this install first ran a version that updates itself. */
	since?: string;
	/** When a check last worked. */
	okAt?: string;
	/** Failed checks in a row, and the release they were for. */
	failures?: number;
	failedVersion?: string;
	/** A check has started and not ended, and the release it is verifying once known. */
	checking?: { version?: string };
}

/** Where administrators put Claude Code's and Codex's settings. */
const PREFERENCES = "/Library/Managed Preferences";
const ADMIN_DIRS =
	process.platform === "darwin"
		? ["/Library/Application Support/ClaudeCode", "/etc/codex", PREFERENCES]
		: ["/etc/claude-code", "/etc/codex"];

/** Every settings file in `directory`: all of them, but only the two clients' own managed preferences. */
function adminFiles(directory: string): string[] {
	if (!existsSync(directory)) return [];
	const preferences = directory.startsWith(PREFERENCES);
	return readdirSync(directory).flatMap((name) => {
		const path = join(directory, name);
		if (statSync(path).isDirectory())
			return name === (preferences ? userInfo().username : "managed-settings.d")
				? adminFiles(path)
				: [];
		return !preferences || /^com\.(anthropic|openai)\./.test(name) ? [path] : [];
	});
}

/** Whether an administrator's settings name Pharaoh, or can't be read, so they decide its version. */
function administratorManaged(root: string, directories: readonly string[]): boolean {
	try {
		if (lstatSync(root).uid !== process.getuid?.()) return true;
		return directories.flatMap(adminFiles).some((path) => {
			// Codex's managed preferences hold encoded settings: their presence alone decides.
			if (basename(path).startsWith("com.openai.")) return true;
			// Without NULs, text a binary plist stores as UTF-16 matches too.
			return /pharaoh/i.test(readFileSync(path, "latin1").replaceAll("\0", ""));
		});
	} catch {
		return true;
	}
}

const readState = (root: string): AutoUpdateState => readPointer(root, AUTO_STATE) ?? {};

/** Merge `change` into the state; the caller holds the activation lock. */
function patchState(root: string, change: AutoUpdateState): void {
	writePointer(root, AUTO_STATE, { ...readState(root), ...change });
}

/**
 * Record whether an administrator manages this install, and that it updates itself from now on.
 *
 * @returns Whether updates may go on: false for an administrator's install, whether or not that
 *   could be recorded, and when a first record couldn't be made
 */
export function observeInstall(root: string, now: number, directories = ADMIN_DIRS): boolean {
	const state = readPointer(root, AUTO_STATE);
	const managed = administratorManaged(root, directories);
	// A state file that can't be read keeps updates off until the person chooses again.
	if (!state && existsSync(join(root, AUTO_STATE))) return false;
	if (state?.since && Boolean(state.managed) === managed) return !managed;
	const recorded = withActivateLockSync(root, () =>
		patchState(root, { since: readState(root).since ?? new Date(now).toISOString(), managed }),
	);
	return recorded.held && !managed;
}

/**
 * Whether `version`, running now, may stage a release by itself: nothing holds it back, it is
 * still the current version, and it has answered a client.
 */
export function mayUpdateItself(root: string, version: string): boolean {
	const current = readPointer(root, "current.json");
	return (
		process.platform !== "win32" &&
		current?.version === version &&
		!current.trial &&
		!automaticUpdatesHeld(root, version)
	);
}

/** Whether a check is due: once a day, and at a new version's first session. */
export function checkDue(root: string, version: string, now: number): boolean {
	const { seen, nextAt } = readState(root);
	return mayUpdateItself(root, version) && (seen !== version || !(now < Date.parse(nextAt ?? "")));
}

/** One more failure in a row for the same release, or the first for another one. */
function countFailure(state: AutoUpdateState, version: string | undefined): AutoUpdateState {
	const { failures = 0, failedVersion } = state;
	return { failures: version === failedVersion ? failures + 1 : 1, failedVersion: version };
}

/**
 * Set the next check before working on this one, so a check cut short isn't repeated at once.
 * One that left no outcome, stopped by the time limit or a shutdown, counts as failed here.
 */
export async function beginCheck(root: string, version: string, now: number): Promise<void> {
	await withActivateLock(
		root,
		() => {
			const state = readState(root);
			const unfinished = state.checking && countFailure(state, state.checking.version);
			const { failures = 0 } = { ...state, ...unfinished };
			patchState(root, {
				...unfinished,
				checking: {},
				seen: version,
				nextAt: new Date(now + Math.min(DAY_MS, HOUR_MS * 2 ** failures)).toISOString(),
			});
		},
		{ waitMs: 5_000 },
	);
}

/** Name the release the check under way is about to verify, for when it is cut short. */
export async function checkingRelease(root: string, version: string): Promise<void> {
	await withActivateLock(root, () => patchState(root, { checking: { version } }), {
		waitMs: 5_000,
	});
}

/** Record a check's outcome: it worked, it is to look again later, or the release it failed on. */
export async function endCheck(
	root: string,
	now: number,
	outcome: "worked" | "later" | { failed: string | undefined },
): Promise<void> {
	await withActivateLock(
		root,
		() =>
			patchState(root, {
				checking: undefined,
				...(outcome === "worked" && {
					failures: 0,
					failedVersion: undefined,
					okAt: new Date(now).toISOString(),
					nextAt: new Date(now + DAY_MS).toISOString(),
				}),
				...(typeof outcome === "object" && countFailure(readState(root), outcome.failed)),
			}),
		{ waitMs: 5_000 },
	);
}

/** Why the updater leaves npm's newest release alone, or null to go ahead. */
export function skipRelease(root: string, version: string): "did-not-start" | "gave-up" | null {
	const failed = readPointer(root, "current.json")?.failed;
	if (Array.isArray(failed) && failed.includes(version)) return "did-not-start";
	const { failures = 0, failedVersion } = readState(root);
	return failures >= MAX_FAILURES && failedVersion === version ? "gave-up" : null;
}

/** Take back a staged release that was withdrawn before it ran; false when the lock stayed busy. */
export async function dropWithdrawn(root: string, version: string): Promise<boolean> {
	const dropped = await withActivateLock(
		root,
		() => {
			if (readPointer(root, "pending.json")?.version === version)
				removePointer(root, "pending.json");
		},
		{ waitMs: 5_000 },
	);
	return dropped.held;
}

/** Whether there is room for one more version. */
export function hasRoom(root: string): boolean {
	const { bavail, bsize } = statfsSync(root);
	return bavail * bsize >= MIN_FREE_BYTES && ownVersions(root).length < MAX_VERSIONS;
}

/** Versions the background updater installed: only the launcher ever names them. */
function ownVersions(root: string): string[] {
	return readdirSync(root).filter(
		(name) =>
			/^\d+\.\d+\.\d+$/.test(name) &&
			readPointer(join(root, name), ".pharaoh-verified.json")?.source === "auto",
	);
}

/**
 * Remove versions the background updater installed that nothing uses any more: not current,
 * previous or waiting, and no running process. Versions a person installed stay, since an
 * older registration may still name them.
 *
 * @param root - The runtimes directory
 * @param now - Current time in ms
 */
export function pruneVersions(root: string, now = Date.now()): void {
	const doomed = withActivateLockSync(root, () => {
		const current = readPointer(root, "current.json");
		if (!current || now - Date.parse(String(current.appliedAt)) < SETTLED_MS) return [];
		const runs = launcherRuns(root);
		for (const run of runs)
			if (!run.live && run.version !== current.version) removePointer(root, run.file);
		const kept = new Set([
			current.version,
			current.previous,
			readPointer(root, "pending.json")?.version,
			...runs.filter((run) => run.live).map((run) => run.version),
		]);
		return ownVersions(root)
			.filter((version) => !kept.has(version))
			.map((version) => {
				const aside = join(root, `.removed-${version}`);
				rmSync(aside, { recursive: true, force: true });
				renameSync(join(root, version), aside);
				return aside;
			});
	});
	if (doomed.held) for (const path of doomed.value) rmSync(path, { recursive: true, force: true });
}

/**
 * Hold `version` until the person installs without naming one, or updates; undefined lets go.
 * The caller holds the activation lock when it needs one.
 *
 * @param root - The runtimes directory
 * @param version - The exact version the person asked for
 */
export function holdVersion(root: string, version: string | undefined): void {
	if (!version && readState(root).pinned === undefined) return;
	patchState(root, { pinned: version });
	// Whoever staged it, the person has asked for this version since.
	if (version) removePointer(root, "pending.json");
}

/** What install tells someone who asked for an exact version; null when nothing holds it. */
export function heldVersionNote(root: string): string | null {
	const { pinned } = readState(root);
	return pinned
		? `Pharaoh stays on ${pinned}, the version you asked for. For new releases, run ${UPGRADE_COMMAND}`
		: null;
}

/**
 * The switch: `update --off` and `update --on`. Kept outside every version, so updates and
 * reinstalls leave it alone.
 *
 * @param on - Whether Pharaoh updates itself from now on
 * @param home - The home whose ~/.pharaoh to change
 * @returns What to tell the person
 */
export async function setAutomaticUpdates(on: boolean, home = homedir()): Promise<string> {
	if (process.platform === "win32")
		return `Pharaoh doesn't update itself on Windows. To update, run ${UPGRADE_COMMAND}`;
	const root = join(home, ".pharaoh", "runtimes", "mcp");
	if (!existsSync(root)) return `Pharaoh isn't installed here. Run ${UPGRADE_COMMAND}`;
	const set = await withActivateLock(
		root,
		() => {
			patchState(root, { off: !on, ...(on && { pinned: undefined, nextAt: undefined }) });
			// One the person asked for stays.
			if (!on && readPointer(root, "pending.json")?.source === "auto")
				removePointer(root, "pending.json");
		},
		{ waitMs: 5_000 },
	);
	if (!set.held) throw new Error("Pharaoh is applying an update. Try again in a moment.");
	// An older version, or an administrator, may still keep them off.
	return describeAutomaticUpdates(home);
}

/** The --doctor line. Reads files only. */
export function describeAutomaticUpdates(home = homedir()): string {
	const root = join(home, ".pharaoh", "runtimes", "mcp");
	const current = readPointer(root, "current.json");
	if (process.platform === "win32" || !current)
		return `Automatic updates: not available for this install. To update, run ${UPGRADE_COMMAND}`;
	const held = automaticUpdatesHeld(root, current.version);
	const words = {
		off: `off. To turn them on, run npx ${PACKAGE_NAME}@latest update --on`,
		unreadable: `off; the saved choice can't be read. To turn them on, run npx ${PACKAGE_NAME}@latest update --on`,
		managed: "off; an administrator sets up Pharaoh on this machine.",
		pinned: `off; you asked for ${current.version}. To get new releases, run ${UPGRADE_COMMAND}`,
	};
	if (held) return `Automatic updates: ${words[held]}`;
	if (!updatesItself(join(home, ".pharaoh"), current.version))
		return `Automatic updates: not active yet; ${current.version} can't update itself. Run ${UPGRADE_COMMAND}, then restart your client.`;
	const { okAt, failures } = readState(root);
	const last = okAt ? ` Last worked ${okAt.slice(0, 10)}.` : "";
	const failed = `Failed checks${okAt ? " since" : ""}: ${failures}; ~/.pharaoh/runtimes/mcp/update.log says why.`;
	return `Automatic updates: on.${last}${failures ? ` ${failed}` : ""}`;
}

/** Run `update --background` as its own process, apart from the session and its streams. */
function startUpdater(root: string): void {
	const entry = fileURLToPath(new URL("./index.js", import.meta.url));
	spawn(process.execPath, [entry, "update", "--background"], {
		cwd: root,
		detached: true,
		stdio: "ignore",
	})
		.on("error", () =>
			logUpdate(root, { event: "rejected", reason: "not-started", source: "auto" }),
		)
		.unref();
}

/**
 * Keep this install up to date from a running proxy: a check soon after the start, then
 * hourly while the session lasts, and a separate process when one is due. Never delays the
 * session, writes to its streams or keeps it alive. Does nothing without the launcher, on
 * Windows and in CI, whose installs are thrown away.
 *
 * @param start - Fixtures: starts the separate process
 * @param adminDirs - Fixtures: where administrators' settings are
 */
export function armAutomaticUpdates(start = startUpdater, adminDirs?: string[]): void {
	const launcher = launcherInfo();
	if (!launcher || process.platform === "win32" || process.env.CI) return;
	const { root, version } = launcher;
	const check = () => {
		try {
			if (observeInstall(root, Date.now(), adminDirs) && checkDue(root, version, Date.now()))
				start(root);
		} catch {
			// ALLOWED-CATCH: updating is never worth a session; the next check tries again.
		}
	};
	// The hook file install placed keeps its old wording after an update, so bring it along now.
	const pharaoh = dirname(dirname(root));
	if (
		getPackageVersion() === readPointer(root, "current.json")?.version &&
		existsSync(join(pharaoh, UPDATE_NOTICE_HOOK))
	)
		copyUpdateNoticeHook(pharaoh, { existingOnly: true });
	setTimeout(check, FIRST_CHECK_MS).unref();
	setInterval(check, HOUR_MS).unref();
}
