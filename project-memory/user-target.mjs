import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
	lookupMemoryIndex,
	memoryClientRoot,
	projectMemoryCaptureSession,
	projectMemorySession,
	readActiveMemoryClients,
	readHookPreferences,
	readHookSettings,
} from "./client-settings.mjs";
import { hasLegacyHooks, hasPinnedLocalReviewHooks } from "./hook-config.mjs";
import { atomicWrite, checkout, gitBefore } from "./local.mjs";
import { PilotError, PROJECT_MEMORY_ORIGIN, requestMemoryReadiness } from "./memory-api.mjs";

const REVISION = /^(?!0{40}$)[a-f0-9]{40}$/;
const READINESS_RETRY_MS = 15_000;
const LEGACY_SETTINGS = {
	"claude-code": ".claude/settings.local.json",
	codex: ".codex/hooks.json",
};

export function legacySettingsPath(client, root) {
	return join(root, LEGACY_SETTINGS[client]);
}

export function projectMemoryHint(credentials) {
	if (!credentials || !Array.isArray(credentials.project_memory)) return [];
	try {
		if (new URL(credentials.sse_url).origin !== PROJECT_MEMORY_ORIGIN) return [];
	} catch {
		return [];
	}
	return credentials.project_memory;
}

export {
	projectMemoryCaptureSession,
	projectMemorySession,
	readPrivateMemoryCredentials,
} from "./client-settings.mjs";

export function matchingMemoryHint(target, hints) {
	return hints.find(
		(entry) =>
			typeof entry?.repo === "string" && entry.repo.toLowerCase() === target.repo.toLowerCase(),
	);
}

/** The bounded legacy prefix is still the complete list for diagnostic consent. */
export function checkoutMemoryHint(target, credentials, home = homedir()) {
	const inline = matchingMemoryHint(target, projectMemoryHint(credentials));
	if (inline || !credentials?.project_memory_index) return inline;
	return lookupMemoryIndex(join(home, ".pharaoh", "credentials.json"), credentials, target.repo);
}

/** Require the exact mapped commit to exist in this checkout before using hosted evidence. */
export function hasMappedCommit(target, revision, deadline = Infinity) {
	if (typeof revision !== "string" || !REVISION.test(revision)) return false;
	try {
		// An origin URL is editable. Require an actual GitHub-mapped commit
		// locally, without fetching, consulting replace refs, or running hooks.
		return gitBefore(target.root, deadline, "cat-file", "-t", revision) === "commit";
	} catch {
		return false;
	}
}

function hash(value) {
	return createHash("sha256").update(value).digest("hex");
}

function readReadiness(path, binding) {
	try {
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > 512)
			return;
		const state = JSON.parse(readFileSync(path, "utf8"));
		if (state.binding === binding) return state;
	} catch {
		// A missing or unreadable cache cannot authorize a checkout.
	}
}

/** The mapped commit this sign-in already relies on: its saved list's, or its last completed check's. */
function savedRevision(hint, credentials, repo, home) {
	if (hint.revision !== null) return hint.revision;
	const session = projectMemorySession(credentials);
	if (!session) return;
	const path = join(memoryClientRoot(home), `ready-${hash(repo.toLowerCase())}.json`);
	return readReadiness(path, hash(session))?.revision;
}

/** True when the checkout has the newest mapped commit, or the one its memory hooks already accept. */
export function hasAcceptedCommit(target, revision, credentials, home, deadline) {
	if (hasMappedCommit(target, revision, deadline)) return true;
	if (typeof revision !== "string" || !REVISION.test(revision)) return false;
	const hint = checkoutMemoryHint(target, credentials, home);
	return (
		!!hint && hasMappedCommit(target, savedRevision(hint, credentials, target.repo, home), deadline)
	);
}

/** Recheck the actual checkout and choices immediately before dispatch, after any waits. */
export function captureGuard({ root, repo, client, memorySession, home, automatic }) {
	return (current) => {
		const target = checkout(root);
		const choice = readHookPreferences(home)[client];
		if (
			!memorySession ||
			projectMemoryCaptureSession(current) !== memorySession ||
			target?.root !== root ||
			target?.repo.toLowerCase() !== repo.toLowerCase() ||
			!Object.hasOwn(LEGACY_SETTINGS, client) ||
			choice?.memory === false ||
			(automatic && choice?.capture === false)
		)
			throw new PilotError("This checkout or sign-in is no longer eligible for capture.", true);
		const hint = checkoutMemoryHint(target, current, home);
		if (!hint) throw new PilotError("This repository is no longer mapped for capture.", true);
		const revision = savedRevision(hint, current, repo, home);
		if (hint.revision === null && !revision)
			throw new PilotError("Project memory is still checking this repository.");
		if (!hasMappedCommit(target, revision))
			throw new PilotError("The mapped commit is missing from this checkout.", true);
	};
}

function tryReadinessLease(path, now) {
	try {
		try {
			const stat = lstatSync(path);
			if (
				!stat.isFile() ||
				stat.uid !== process.getuid?.() ||
				now - stat.mtimeMs < READINESS_RETRY_MS
			)
				return;
			rmSync(path, { force: true });
		} catch (error) {
			if (error.code !== "ENOENT") return;
		}
		const owner = randomUUID();
		writeFileSync(path, owner, { flag: "wx", mode: 0o600 });
		return () => {
			try {
				if (readFileSync(path, "utf8") === owner) rmSync(path, { force: true });
			} catch {
				// A stale lease expires without blocking ordinary work.
			}
		};
	} catch {
		// Another hook is already checking or private local state is unavailable.
	}
}

async function resolveRevision(repo, credentials, probe, deadline) {
	const session = projectMemorySession(credentials);
	if (!session) return;
	const binding = hash(session);
	const path = join(memoryClientRoot(), `ready-${hash(repo.toLowerCase())}.json`);
	const saved = readReadiness(path, binding);
	if (typeof saved?.revision === "string" && REVISION.test(saved.revision)) return saved.revision;
	const now = Date.now();
	if (!probe || now - (saved?.checkedAt ?? 0) < READINESS_RETRY_MS) return;
	const release = tryReadinessLease(`${path}.lock`, now);
	if (!release) return;
	try {
		const latest = readReadiness(path, binding);
		if (typeof latest?.revision === "string" && REVISION.test(latest.revision))
			return latest.revision;
		if (now - (latest?.checkedAt ?? 0) < READINESS_RETRY_MS) return;
		atomicWrite(path, JSON.stringify({ binding, checkedAt: now }));
		const revision = await requestMemoryReadiness(repo, credentials, deadline);
		if (typeof revision === "string" && REVISION.test(revision)) {
			atomicWrite(path, JSON.stringify({ binding, checkedAt: now, revision }));
			return revision;
		}
	} catch {
		// A cache failure must not activate memory or block the normal prompt.
	} finally {
		release();
	}
}

async function resolveMappedCheckout(target, credentials, hint, probe, deadline = Infinity) {
	const revision =
		hint.revision === null
			? await resolveRevision(hint.repo, credentials, probe, deadline)
			: hint.revision;
	if (hasMappedCommit(target, revision, deadline)) return target;
}

export async function cachedMemoryCheckout(cwd, credentials) {
	if (!credentials?.project_memory_index && !projectMemoryHint(credentials).length) return;
	const target = checkout(cwd);
	const hint = target && checkoutMemoryHint(target, credentials);
	if (hint) return resolveMappedCheckout(target, credentials, hint, false);
}

function checkoutHookPath(path, directory, storage) {
	const info = lstatSync(path);
	if (
		(directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) ||
		(typeof process.getuid === "function" &&
			(info.uid !== process.getuid() || (info.mode & 0o022) !== 0))
	) {
		throw new Error("Expected an owner-controlled checkout hook path.");
	}
	// POSIX project directories can be readable to other users. On Windows,
	// ask the native reader to check the ACL where the legacy file exists.
	if (process.platform === "win32" && storage) storage.privatePath(path, directory);
	return info;
}

/** Legacy checkout hooks can execute independently of the active managed bundle. */
export function legacyMemoryHooksMayRun(client, root, storage) {
	if (!Object.hasOwn(LEGACY_SETTINGS, client) || !isAbsolute(root)) return true;
	try {
		const path = legacySettingsPath(client, root);
		const parent = dirname(path);
		if (!lstatSync(parent, { throwIfNoEntry: false })) return false;
		checkoutHookPath(parent, true);
		if (!lstatSync(path, { throwIfNoEntry: false })) return false;
		const projectStorage = {
			privatePath: (target, directory) => checkoutHookPath(target, directory, storage),
		};
		const config = readHookSettings(path, projectStorage);
		if (!config || typeof config !== "object" || Array.isArray(config)) return true;
		const { hooks } = config;
		if (
			hooks !== undefined &&
			(!hooks ||
				typeof hooks !== "object" ||
				Array.isArray(hooks) ||
				Object.values(hooks).some(
					(groups) =>
						!Array.isArray(groups) || groups.some((group) => !Array.isArray(group?.hooks)),
				))
		) {
			return true;
		}
		return hasLegacyHooks(config, client, root);
	} catch {
		// An unreadable settings file cannot establish that the old hook is absent.
		return true;
	}
}

/** Ignore orphaned Local activation records when deciding who owns a review. */
export function localReviewHooksInstalled(home, scope, digest) {
	try {
		const directory = join(realpathSync(memoryClientRoot(home)), digest);
		const hook = join(directory, "pharaoh-memory-hook.mjs");
		checkoutHookPath(directory, true);
		checkoutHookPath(hook, false);
		const config = readHookSettings(legacySettingsPath("claude-code", scope.root), {
			privatePath: checkoutHookPath,
		});
		return hasPinnedLocalReviewHooks(config, scope, hook);
	} catch {
		return false;
	}
}

export async function resolveMemoryHookTarget(
	client,
	cwd,
	credentials,
	probe = false,
	deadline = Infinity,
	includeIndex = false,
) {
	if (!Object.hasOwn(LEGACY_SETTINGS, client)) return;
	const hints = projectMemoryHint(credentials);
	if (!hints.length && !(includeIndex && credentials?.project_memory_index)) return;
	const target = checkout(cwd, deadline);
	if (!target) return;
	// The diagnostics sender and diagnostic-only events stay within the consent list.
	const hint = includeIndex
		? checkoutMemoryHint(target, credentials)
		: matchingMemoryHint(target, hints);
	if (!hint) return;
	// Leave a checkout enrolled by the original pilot in charge until setup migrates it.
	if (legacyMemoryHooksMayRun(client, target.root)) return;
	return resolveMappedCheckout(target, credentials, hint, probe, deadline);
}

export function activeMemoryRuntime(client, directory, home = homedir(), scope) {
	const digest = readActiveMemoryClients(home, scope)[client];
	return Boolean(digest && directory === join(realpathSync(memoryClientRoot(home)), digest));
}

export async function readMemoryCredentials() {
	try {
		const { CREDENTIALS_PATH, readCredentials } = await import("./runtime/credentials.js");
		const stat = lstatSync(CREDENTIALS_PATH);
		if (
			stat.isFile() &&
			stat.uid === process.getuid?.() &&
			!(stat.mode & 0o077) &&
			stat.size <= 65_536
		)
			return readCredentials();
	} catch {
		// No current owner-private credential file.
	}
}
