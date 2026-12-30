/**
 * The session-start update notice, a SessionStart hook for Claude Code and Codex
 * (`node ~/.pharaoh/update-notice-hook.mjs <client> --pharaoh-update-notice-v1`).
 * It reads one local file, ~/.pharaoh/update-notice.json: the installed version,
 * which the installer writes, and npm's latest, which the proxy's daily
 * background check writes. While the install is behind, every session gives the
 * agent the update command, and the first session of each local day also shows
 * the person one line. It never touches the network and always exits 0.
 *
 * The installer copies this file to a stable path, so the hook command (and
 * Codex's trust in it) outlives updates. It imports only Node built-ins for that
 * reason.
 *
 * Behind the stable launcher (runtime/launcher-v1.mjs), the installed version is
 * the one the launcher runs (runtimes/mcp/current.json), since an accepted update
 * changes it without an install; a release already staged for the next session
 * start (pending.json) counts as accepted; and the agent is told to use
 * pharaoh_update, which verifies the release before staging it.
 *
 * An install that updates itself (its package.json says so, and runtimes/mcp/auto-update.json
 * doesn't hold it) needs no such line. It speaks up only when updating has stopped working, or
 * the newest release didn't start.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The marker that ends the hook command, so cleanup removes only this handler. */
export const UPDATE_NOTICE_MARKER = "--pharaoh-update-notice-v1";
/** Where the installer copies this file, inside ~/.pharaoh. */
export const UPDATE_NOTICE_HOOK = "update-notice-hook.mjs";
const STATE = "update-notice.json";
const SHOWN = "update-notice-shown";

// The copied hook runs standalone. Keep this shared guard independent of proxy imports.
const protectedDirectory = new AsyncLocalStorage();

/** Preserve both spellings even if the directory disappears during an asynchronous check. */
export function withProtectedDirectory(directory, work) {
	if (!directory) return work();
	const observed = resolve(directory);
	const paths = new Set([observed]);
	try {
		paths.add(join(realpathSync(dirname(observed)), basename(observed)));
	} catch {
		// A missing home must still be protected at its original path.
	}
	return protectedDirectory.run(paths, work);
}

/** Only startup work for this particular profile must skip directory preparation. */
export function isProtectedDirectory(directory) {
	return protectedDirectory.getStore()?.has(resolve(directory)) ?? false;
}

/** The normal POSIX writer uses an owner-only directory. Never loosen a stricter mode. */
export function writableProfileDirectory(directory) {
	try {
		const stat = lstatSync(directory);
		return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o7777) === 0o700;
	} catch {
		return false;
	}
}
/** The command that installs the newest release, and repairs a damaged one. */
export const UPDATE_COMMAND = "npx @pharaoh-so/mcp@latest install";
const LABELS = { "claude-code": "Claude Code", codex: "Codex" };
const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,6})$/;
/**
 * Broken releases whose hooks need `install`, not `pharaoh_update` (#2002 / #2017).
 * Inclusive floor, exclusive ceiling — keep in sync with src/db/proxy-update-notice.ts.
 * This stable hook copy only updates on install; Claude Desktop and Cursor never run it
 * (they see the /setup banner only).
 */
const INSTALL_NEEDED_FROM = "0.3.91";
const INSTALL_NEEDED_BEFORE = "0.3.102";

/** Remove a temporary file; a leftover only costs disk space. */
function discard(path) {
	try {
		rmSync(path, { force: true });
	} catch {
		// Nothing more to do.
	}
}

function parts(version) {
	const match = typeof version === "string" ? VERSION.exec(version) : null;
	return match ? match.slice(1).map(Number) : null;
}

/**
 * Whether `candidate` is a newer plain x.y.z than `current`.
 * @param {unknown} candidate
 * @param {unknown} current
 * @returns {boolean} false when either isn't a plain x.y.z
 */
export function newerVersion(candidate, current) {
	const a = parts(candidate);
	const b = parts(current);
	if (!a || !b) return false;
	for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
	return false;
}

/**
 * The stored versions, as the installer and the daily check left them.
 * @param {string} directory - ~/.pharaoh, or a test directory
 * @returns {{ version?: unknown, latest?: unknown, release_checked_at?: unknown } | null}
 *   null when the file is missing, oversized or not a JSON object
 */
export function readUpdateState(directory) {
	try {
		const path = join(directory, STATE);
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.size > 4_096) return null;
		const value = JSON.parse(readFileSync(path, "utf8"));
		return value && typeof value === "object" && !Array.isArray(value) ? value : null;
	} catch {
		return null;
	}
}

/**
 * Merge `fields` into the stored versions with an atomic replace. Callers that can
 * race (the installer, the daily check) hold the credentials lock.
 * @param {{ version?: string, latest?: string, release_checked_at?: string }} fields
 * @param {string} directory - ~/.pharaoh, or a test directory
 * @param {{existingOnly?: boolean}} options - Leave a removed or restricted directory untouched.
 * @returns {boolean} true when written; never throws
 */
export function writeUpdateState(fields, directory, { existingOnly = false } = {}) {
	const temporary = join(directory, `${STATE}.${randomUUID()}.tmp`);
	try {
		if (existingOnly || isProtectedDirectory(directory)) {
			if (!writableProfileDirectory(directory)) return false;
		} else {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
		}
		const next = { ...readUpdateState(directory), ...fields };
		writeFileSync(temporary, `${JSON.stringify(next)}\n`, { flag: "wx", mode: 0o600 });
		renameSync(temporary, join(directory, STATE));
		return true;
	} catch {
		discard(temporary);
		return false;
	}
}

/**
 * Copy this file to its stable hook path, replacing an older copy atomically.
 * @param {string} directory - ~/.pharaoh, or a test directory
 * @param {{existingOnly?: boolean}} options - Only write into an existing private profile.
 * @returns {string | null} The hook's path, or null when it couldn't be written
 */
export function copyUpdateNoticeHook(directory, { existingOnly = false } = {}) {
	if (existingOnly && !writableProfileDirectory(directory)) return null;
	const target = join(directory, UPDATE_NOTICE_HOOK);
	const temporary = `${target}.${randomUUID()}.tmp`;
	try {
		const source = readFileSync(fileURLToPath(import.meta.url));
		try {
			if (readFileSync(target).equals(source)) return target;
		} catch {
			// No copy yet.
		}
		if (!existingOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
		writeFileSync(temporary, source, { flag: "wx", mode: 0o600 });
		renameSync(temporary, target);
		return target;
	} catch {
		discard(temporary);
		return null;
	}
}

/**
 * Whether `version` is a known-broken proxy that needs a full install
 * (0.3.91 through 0.3.101 inclusive). Unparseable versions are not.
 * @param {unknown} version
 */
export function isInstallNeededProxy(version) {
	const have = parts(version);
	const from = parts(INSTALL_NEEDED_FROM);
	const before = parts(INSTALL_NEEDED_BEFORE);
	if (!have || !from || !before) return false;
	const olderThan = (a, b) => {
		for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
		return false;
	};
	return !olderThan(have, from) && olderThan(have, before);
}

/**
 * How the agent is told to update. One place, so an install with another update
 * path changes this sentence and nothing else.
 * @param {"claude-code" | "codex"} client
 * @param {boolean} launcher - The install runs behind the stable launcher
 * @param {boolean} installNeeded - Broken release that `pharaoh_update` cannot repair
 */
function howToUpdate(client, launcher, installNeeded) {
	if (installNeeded)
		return `If the person asks to update Pharaoh, run \`${UPDATE_COMMAND}\` (update alone leaves this version's hooks broken), then tell them to restart ${LABELS[client]}.`;
	if (launcher)
		return `If the person asks to update Pharaoh, call pharaoh_update: it checks the release's npm signature and build provenance, and the new version runs when they next start ${LABELS[client]}.`;
	return `If the person asks to update Pharaoh, run \`${UPDATE_COMMAND}\` (and the \`--migrate-legacy\` command it prints, if it prints one), then tell them to restart ${LABELS[client]} to use the new version.`;
}

/**
 * The version in one of the stable launcher's pointer files (current.json, pending.json).
 * @param {string} directory - ~/.pharaoh
 * @param {string} name
 * @returns {string | undefined} undefined without a launcher or a readable version
 */
function launcherVersion(directory, name) {
	const version = launcherFile(directory, name)?.version;
	return parts(version) ? version : undefined;
}

/** A JSON file in the launcher's folder, or null when it is missing, too long or can't be read. */
function launcherFile(directory, name, limit = 4_096) {
	try {
		const path = join(directory, "runtimes", "mcp", name);
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.size > limit) return null;
		const value = JSON.parse(readFileSync(path, "utf8"));
		return value && typeof value === "object" ? value : null;
	} catch {
		return null;
	}
}

/**
 * Whether an installed version updates itself: its own package.json says so. The updater's
 * state file can't tell, since a newer version that fell back, or the switch, may have left it.
 * @param {string} directory - ~/.pharaoh
 * @param {unknown} version
 * @returns {boolean}
 */
export function updatesItself(directory, version) {
	const file = join(String(version), "node_modules", "@pharaoh-so", "mcp", "package.json");
	return launcherFile(directory, file, 65_536)?.pharaohUpdatesItself === true;
}

/** Failed checks in a row, and days without one that worked, before the person hears of it. */
const STUCK_CHECKS = 3;
const STUCK_MS = 3 * 86_400_000;

/**
 * What an install that updates itself has to say about `latest`: undefined when it doesn't
 * update itself (switched off, held at a version, an administrator's, or too old to), null
 * when there is nothing to do, else one line for the person and one for the agent.
 */
function selfUpdating(directory, client, installed, latest, now) {
	const state = updatesItself(directory, installed) && launcherFile(directory, "auto-update.json");
	if (!state || state.off || state.managed || state.pinned === installed) return undefined;
	const failed = launcherFile(directory, "current.json")?.failed;
	if (Array.isArray(failed) && failed.includes(latest)) {
		const line = `Pharaoh ${latest} didn't start on this machine, so ${installed} keeps running. The next release installs itself.`;
		return { person: line, agent: line };
	}
	const worked = Date.parse(state.okAt ?? state.since);
	if (!(state.failures >= STUCK_CHECKS && now - worked > STUCK_MS)) return null;
	return {
		person: `Pharaoh couldn't update itself to ${latest}. Run: ${UPDATE_COMMAND}, then restart ${LABELS[client]}.`,
		agent: `Pharaoh couldn't update itself from ${installed} to ${latest}. If the person asks to update Pharaoh, run \`${UPDATE_COMMAND}\`, then tell them to restart ${LABELS[client]}.`,
	};
}

/** The local calendar day of `now`, as YYYY-MM-DD. */
function localDay(now) {
	const day = new Date(now);
	const pad = (value) => String(value).padStart(2, "0");
	return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/**
 * Claim today's visible line on this machine, by creating today's marker
 * exclusively: exactly one session start a day wins, across both clients.
 * Earlier days' markers are removed.
 */
function claimDay(directory, now) {
	const shown = join(directory, SHOWN);
	const today = localDay(now);
	try {
		mkdirSync(shown, { recursive: true, mode: 0o700 });
		// A real directory only, never a link: its other entries are removed below.
		if (!lstatSync(shown).isDirectory()) return false;
		closeSync(openSync(join(shown, today), "wx", 0o600));
	} catch {
		return false;
	}
	try {
		for (const name of readdirSync(shown))
			if (name !== today) rmSync(join(shown, name), { force: true, recursive: true });
	} catch {
		// Another session pruned first; today's claim stands.
	}
	return true;
}

/**
 * This session start's output: nothing while the install is current; while it is
 * behind, the update command for the agent and, once a day, one line for the person.
 * @param {string | undefined} client - "claude-code" or "codex"
 * @param {{ directory?: string, now?: number }} [options]
 * @returns {{ systemMessage?: string, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: string } } | null}
 */
export function updateNotice(
	client,
	{ directory = join(homedir(), ".pharaoh"), now = Date.now() } = {},
) {
	if (!Object.hasOwn(LABELS, client ?? "")) return null;
	const state = readUpdateState(directory);
	if (!state) return null;
	const launched = launcherVersion(directory, "current.json");
	const installed = launched ?? state.version;
	if (!newerVersion(state.latest, installed)) return null;
	const installNeeded = isInstallNeededProxy(installed);
	// Already accepted: the staged version runs from the next session start —
	// except install-needed, where pending/`pharaoh_update` does not repair hooks.
	const staged = launched ? launcherVersion(directory, "pending.json") : undefined;
	if (!installNeeded && staged && !newerVersion(state.latest, staged)) return null;
	const own =
		launched && !installNeeded && selfUpdating(directory, client, installed, state.latest, now);
	if (own === null) return null;
	const context =
		own?.agent ??
		`Pharaoh ${state.latest} is available; this machine has ${installed}. ${howToUpdate(client, Boolean(launched), installNeeded)}`;
	const personLine =
		own?.person ??
		(installNeeded
			? `Pharaoh ${state.latest} is available — you're on ${installed}. Run: ${UPDATE_COMMAND}, then restart ${LABELS[client]}.`
			: launched
				? `Pharaoh ${state.latest} is available — you're on ${installed}. Ask your agent to update Pharaoh, then restart ${LABELS[client]}.`
				: `Pharaoh ${state.latest} is available — you're on ${installed}. Run: ${UPDATE_COMMAND}, then restart ${LABELS[client]}.`);
	return {
		...(claimDay(directory, now) && { systemMessage: personLine }),
		hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context },
	};
}

function invokedDirectly() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

function noticeScopeMatches(args) {
	const index = args.indexOf("--install-scope");
	if (index < 0) return true;
	if (args[index + 1] !== "local" || args[index + 2] !== "--install-root") return false;
	try {
		const expected = realpathSync(args[index + 3]);
		const actual = execFileSync(
			"git",
			[
				"--no-optional-locks",
				"--no-replace-objects",
				"-c",
				"core.fsmonitor=false",
				"-c",
				"core.untrackedCache=false",
				"rev-parse",
				"--show-toplevel",
			],
			{
				encoding: "utf8",
				timeout: 750,
				maxBuffer: 16_384,
				stdio: ["ignore", "pipe", "ignore"],
				env: {
					...Object.fromEntries(
						Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
					),
					GIT_NO_LAZY_FETCH: "1",
					GIT_TERMINAL_PROMPT: "0",
				},
			},
		).trim();
		return expected === args[index + 3] && realpathSync(actual) === expected;
	} catch {
		return false;
	}
}

if (
	invokedDirectly() &&
	process.argv[3] === UPDATE_NOTICE_MARKER &&
	noticeScopeMatches(process.argv.slice(4))
) {
	try {
		const output = updateNotice(process.argv[2]);
		if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
	} catch {
		// A notice is never worth a failed session start.
	}
}
