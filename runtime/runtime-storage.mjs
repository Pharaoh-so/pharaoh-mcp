/**
 * Owner-private, bounded storage shared by the opt-in runtime observer, and the read-only
 * enrollment gate over it. The bundled native feed hook loads this file, so it holds no
 * network code: the hook applies the runtime client's exact gate before it queues locally.
 */
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parseRuntimeEvent, RUNTIME_POLICY_VERSION } from "./runtime-contract.mjs";
import { nativeIdentifier, RUNTIME_CLIENTS, runtimeRef, runtimeUuid } from "./runtime-native.mjs";
import {
	runtimeProfileId,
	runtimeProfilePath,
	runtimeScope,
	runtimeSettingsPath,
	runtimeTargetId,
} from "./runtime-scope.mjs";

// The bundled feed hook loads this module on every boundary; child_process loads on first use.
const builtin = createRequire(import.meta.url);

let windowsPrivatePathHelper;

/** What a default install leaves off on native Windows. A feature's name comes out when it ships there. */
export const WINDOWS_UNAVAILABLE =
	"On Windows, automatic Memory, design cues, Handoff and agent swarm notices aren't available yet.";

const PRIVATE_STORAGE_REFUSED = "PRIVATE_STORAGE_REFUSED";

/** The reader checked this path and would not trust it, so retrying cannot help. */
export function privateStorageRefusal(path) {
	return Object.assign(
		new Error(
			`Saved-file answers are off because Pharaoh couldn't confirm that ${path} is private to your Windows account.`,
		),
		{ code: PRIVATE_STORAGE_REFUSED },
	);
}

/** The refusal's text for the person, or undefined for any other failure. */
export function privateStorageRefusalText(error) {
	return error instanceof Error && error.code === PRIVATE_STORAGE_REFUSED
		? error.message
		: undefined;
}

/** Use only the native helper found by the pinned analyzer loader. */
export function setWindowsPrivatePathHelper(reader) {
	if (process.platform === "win32" && typeof reader === "string" && isAbsolute(reader))
		windowsPrivatePathHelper = reader;
}

function windowsPrivatePath(kind, path) {
	if (!windowsPrivatePathHelper || !isAbsolute(path))
		throw new Error("Private Windows runtime state is unavailable.");
	const { spawnSync } = builtin("node:child_process");
	const result = spawnSync(windowsPrivatePathHelper, ["private-path", kind, path], {
		cwd: dirname(windowsPrivatePathHelper),
		env: {},
		stdio: "ignore",
		timeout: 750,
		windowsHide: true,
	});
	if (result.status === 0 && !result.error) return;
	if (result.status === 2 && !result.error)
		throw Object.assign(new Error("Private runtime path is absent."), { code: "ENOENT" });
	if (result.status === 1 && !result.error) throw privateStorageRefusal(path);
	throw new Error("Private Windows runtime state is unavailable.");
}

/** Resolve the observer's private directory without creating it. */
export function runtimeRoot(home = homedir()) {
	return join(home, ".pharaoh", "runtime-observations");
}

/** Require a regular owner-controlled file/directory, without following links. */
export function privatePath(path, directory = false, retries = 3) {
	const stat = lstatSync(path);
	if (process.platform === "win32") {
		if (directory ? !stat.isDirectory() : !stat.isFile())
			throw new Error("Runtime observations require an owner-private regular path.");
		windowsPrivatePath(directory ? "directory" : "file", path);
		// The check can hand an administrator session's item back to the user, which updates its times.
		const checked = lstatSync(path);
		if (checked.dev === stat.dev && checked.ino === stat.ino) return checked;
		// Another chat replaced the item while it was checked. Check the new one.
		if (retries) return privatePath(path, directory, retries - 1);
		throw new Error("Private Windows runtime state changed during its check.");
	}
	if (
		typeof process.getuid !== "function" ||
		stat.uid !== process.getuid() ||
		(stat.mode & 0o077) !== 0 ||
		(directory ? !stat.isDirectory() : !stat.isFile())
	) {
		throw new Error("Runtime observations require an owner-private regular path.");
	}
	return stat;
}

/**
 * Write a new Windows file the user owns, even from an administrator session. The reader refuses an
 * existing name, and nothing is written unless the opened file is the one that passed the check, so
 * a link put in its place receives nothing. An older analyzer's reader refuses every create, so
 * the file is then created here. An administrator session's file fails the check, as it did before.
 */
export function writeNewPrivateFile(path, text) {
	try {
		windowsPrivatePath("create-file", path);
	} catch (error) {
		if (!privateStorageRefusalText(error)) throw error;
		try {
			closeSync(openSync(path, "wx"));
		} catch {
			throw error;
		}
	}
	const checked = privatePath(path);
	const fd = openSync(path, "r+");
	try {
		const opened = fstatSync(fd);
		if (opened.dev !== checked.dev || opened.ino !== checked.ino || opened.nlink !== 1)
			throw new Error("Private Windows runtime state changed before it was written.");
		writeFileSync(fd, text);
	} finally {
		closeSync(fd);
	}
}

/** Ensure a single directory exists with an owner-private ACL or mode. */
export function ensurePrivateDirectory(path) {
	if (process.platform === "win32") {
		windowsPrivatePath("ensure-directory", path);
		return;
	}
	try {
		privatePath(path, true);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (race) {
			if (race.code !== "EEXIST") throw race;
		}
		privatePath(path, true);
	}
}

/** Create the fixed private hierarchy; existing links and permissive directories are refused. */
export function ensureRuntimeRoot(home = homedir()) {
	const parent = join(home, ".pharaoh");
	for (const path of [parent, runtimeRoot(home)]) {
		try {
			privatePath(path, true);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
			mkdirSync(path, { mode: 0o700 });
			privatePath(path, true);
		}
	}
	return runtimeRoot(home);
}

/** Read a bounded private JSON file; absent/unsafe/invalid input is unavailable, a replaced one reread. */
export function readRuntimeJSON(path, limit = 16_384, retries = 3) {
	let fd;
	try {
		const stat = privatePath(path);
		if (stat.size > limit) return null;
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const opened = fstatSync(fd);
		// Another chat replaced the file between the check and the open. Check the new one.
		if (retries && (opened.ino !== stat.ino || opened.dev !== stat.dev))
			return readRuntimeJSON(path, limit, retries - 1);
		if (
			!opened.isFile() ||
			opened.ino !== stat.ino ||
			opened.dev !== stat.dev ||
			opened.size > limit
		)
			return null;
		const buffer = Buffer.alloc(limit + 1);
		const length = readSync(fd, buffer, 0, buffer.length, 0);
		if (length > limit) return null;
		if (process.platform === "win32") privatePath(path);
		return JSON.parse(buffer.subarray(0, length).toString("utf8"));
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Atomically replace bounded JSON inside an already-private directory. */
export function writeRuntimeJSON(directory, name, value, limit = 65_536) {
	privatePath(directory, true);
	const text = JSON.stringify(value);
	if (Buffer.byteLength(text) > limit || !/^[a-zA-Z0-9.-]+$/.test(name))
		throw new Error("Invalid runtime record.");
	const target = join(directory, name);
	try {
		privatePath(target);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const temporary = join(directory, `${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
		renameSync(temporary, target);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Serialize local state changes; a busy observer drops this observation instead of blocking work. */
export function runtimeLock(
	directory,
	operation,
	now = Date.now(),
	staleAfter = 60_000,
	name = "observer.lock",
) {
	privatePath(directory, true);
	const path = join(directory, name);
	try {
		mkdirSync(path, { mode: 0o700 });
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		try {
			if (now - privatePath(path, true).mtimeMs > staleAfter) rmSync(path, { recursive: true });
		} catch {
			/* An unsafe lock remains unavailable. */
		}
		return null;
	}
	const owned = privatePath(path, true);
	const release = () => {
		try {
			const current = privatePath(path, true);
			if (current.ino === owned.ino && current.dev === owned.dev)
				rmSync(path, { recursive: true, force: true });
		} catch {
			/* A revoked installation may already have removed this lease. */
		}
	};
	try {
		const result = operation();
		if (result && typeof result.then === "function")
			return Promise.resolve(result).finally(release);
		release();
		return result;
	} catch (error) {
		release();
		throw error;
	}
}

// Enrollment: read-only checks over the stored records, shared with the runtime client.

export const STATE = "state.json";
export const QUEUE = "queue.json";
export const MAX_QUEUE = 256;
export const MAX_QUEUE_BYTES = 1_048_576;
export const REF = /^[a-f0-9]{64}$/;
const SECRET = /^[A-Za-z0-9_-]{32,256}$/;
const KEY = /^[a-f0-9]{64}$/;
const time = (options) => options.now ?? Date.now();
const root = (options) => runtimeRoot(options.home);

/** The client's private runtime directory: the default profile's, or its own per profile. */
export const clientDirectory = (client, options) => {
	const base = join(root(options), client);
	const profile = runtimeProfileId(client, options);
	if (!profile) return base;
	const legacy = readRuntimeJSON(join(base, STATE), 65_536);
	return legacy?.settingsPath === runtimeProfilePath(client, options)
		? base
		: join(root(options), "profiles", `${client}-${profile}`);
};

/** Whether this is a supported native client. */
export const validClient = (client) => RUNTIME_CLIENTS.includes(client);

/** File name of a pending revocation record for this client and profile. */
export function pendingName(client, options) {
	const profile = runtimeProfileId(client, options);
	const name = `revoke-${client}${profile ? `-${profile}` : ""}.json`;
	const legacy = `revoke-${client}.json`;
	return profile &&
		!pathExists(join(root(options), name)) &&
		pathExists(join(root(options), legacy))
		? legacy
		: name;
}

/** File name of the person's local on/off choice for this client and profile. */
export function choiceName(client, options) {
	const profile = runtimeProfileId(client, options);
	const name = `choice-${client}${profile ? `-${profile}` : ""}.json`;
	const legacy = `choice-${client}.json`;
	return profile &&
		!pathExists(join(root(options), name)) &&
		readRuntimeJSON(join(root(options), legacy), 256)?.disabled === true
		? legacy
		: name;
}

/** The hook target this call acts for: explicit, or the one its scope and profile name. */
export function targetId(client, options) {
	return options.targetId ?? runtimeTargetId(client, options);
}

/** The target's id, scope and native settings path. */
export function targetDescriptor(client, options) {
	return {
		id: runtimeTargetId(client, options),
		scope: runtimeScope(options),
		settingsPath: runtimeSettingsPath(client, options),
	};
}

/** The enrollment's committed descriptor for this call's target, or null. */
export function activation(base, client, options) {
	const id = targetId(client, options);
	if (typeof id !== "string" || !REF.test(id)) return null;
	const targets = base.targets;
	const legacy =
		!targets && id === runtimeTargetId(client, { ...options, scope: { kind: "global" } });
	const descriptor = legacy
		? targetDescriptor(client, { ...options, scope: { kind: "global" } })
		: targets?.[id];
	if (
		!descriptor ||
		descriptor.id !== id ||
		descriptor.committed === false ||
		!["global", "local"].includes(descriptor.scope?.kind)
	)
		return null;
	if (
		descriptor.scope.kind === "local" &&
		(typeof descriptor.scope.root !== "string" || !isAbsolute(descriptor.scope.root))
	)
		return null;
	if (
		runtimeTargetId(client, { ...options, scope: descriptor.scope }) !== id ||
		runtimeSettingsPath(client, { ...options, scope: descriptor.scope }) !== descriptor.settingsPath
	)
		return null;
	if (options.scope && runtimeTargetId(client, options) !== id) return null;
	return descriptor;
}

/** An https (or local http) origin without credentials, or null. */
export function serverOrigin(value) {
	try {
		const url = new URL(value);
		const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		return !url.username &&
			!url.password &&
			(url.protocol === "https:" || (local && url.protocol === "http:"))
			? url.origin
			: null;
	} catch {
		return null;
	}
}

/** Whether a stored record names a valid installation, generation, client and server. */
export function validIdentity(value) {
	return (
		value &&
		runtimeUuid(value.installationId) &&
		runtimeUuid(value.generation) &&
		validClient(value.client) &&
		serverOrigin(value.server) === value.server
	);
}

/** The current Pharaoh sign-in, read from the private credentials file. */
export function readOAuthCredentials(options) {
	return options.readOAuthCredentials
		? options.readOAuthCredentials()
		: readRuntimeJSON(join(options.home ?? homedir(), ".pharaoh", "credentials.json"), 65_536);
}

/** Whether an enrollment belongs to the current sign-in. */
export function matchesSignIn(state, credentials) {
	return (
		runtimeUuid(credentials?.runtime_session) &&
		serverOrigin(credentials.sse_url) === state.server &&
		runtimeRef(state.hashKey, "sign-in", credentials.runtime_session) === state.signInRef
	);
}

/** Whether a path exists; errors other than absence propagate. */
export function pathExists(path) {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return false;
	}
}

/** The local on/off choice, or null; an unsafe record throws. */
export function readChoice(client, options) {
	const path = join(root(options), choiceName(client, options));
	if (!pathExists(path)) return null;
	const choice = readRuntimeJSON(path, 256);
	if (!runtimeUuid(choice?.revision) || typeof choice.disabled !== "boolean")
		throw new Error("Unsafe runtime choice.");
	return choice;
}

/** The stored enrollment this profile owns, even after it can no longer collect: cleanup needs it. */
export function readOwnedEnrollment(client, options) {
	if (!validClient(client)) return null;
	try {
		privatePath(join(options.home ?? homedir(), ".pharaoh"), true);
		privatePath(root(options), true);
		const directory = clientDirectory(client, options);
		privatePath(directory, true);
		const value = readRuntimeJSON(join(directory, STATE), 65_536);
		return validIdentity(value) &&
			value.client === client &&
			(options.generation === undefined || options.generation === value.generation) &&
			(value.profileSettingsPath ?? value.settingsPath) === runtimeProfilePath(client, options)
			? value
			: null;
	} catch {
		return null;
	}
}

/** An enrollment that may collect now: on, unexpired, signed in, not pending revocation. */
export function readEnrollment(client, options) {
	try {
		const value = readOwnedEnrollment(client, options);
		if (
			!value ||
			readChoice(client, options)?.disabled ||
			value.policyVersion !== RUNTIME_POLICY_VERSION ||
			typeof value.credential !== "string" ||
			!SECRET.test(value.credential) ||
			typeof value.hashKey !== "string" ||
			!KEY.test(value.hashKey) ||
			!matchesSignIn(value, readOAuthCredentials(options)) ||
			!Number.isFinite(Date.parse(value.activatedAt)) ||
			(value.expiresAt !== null && !(Date.parse(value.expiresAt) > time(options)))
		)
			return null;
		if (options.generation !== undefined && options.generation !== value.generation) return null;
		const pending = readRuntimeJSON(join(root(options), pendingName(client, options)));
		return pending?.generation === value.generation ? null : value;
	} catch {
		return null;
	}
}

/** The global target's active enrollment, as the runtime client's readState resolves it. */
function globalEnrollment(client, options) {
	const enrollment = readEnrollment(client, options);
	const descriptor = enrollment && activation(enrollment, client, options);
	return descriptor?.scope.kind === "global" && enrollment.settingsPath === descriptor.settingsPath
		? { ...enrollment, targetId: descriptor.id }
		: null;
}

const globalScope = (options) => ({
	...options,
	scope: undefined,
	targetId: undefined,
	generation: undefined,
});

/**
 * The global runtime target this process's profile would collect for, while its enrollment
 * may collect. A feed root records the target it ran under; only a match may report it.
 * @param client - The native client.
 * @param options - home, now (ms), env and readOAuthCredentials, as the runtime client takes.
 * @returns the target id (a hash, never a path), or null when this profile is not enrolled.
 */
export function runtimeFeedCountsTarget(client, options = {}) {
	try {
		return (
			(validClient(client) && globalEnrollment(client, globalScope(options))?.targetId) || null
		);
	} catch {
		return null;
	}
}

/**
 * Append one native session's bounded counts to this client's runtime spool, only while its
 * global runtime enrollment may collect, for the same profile the session ran under, and only
 * when that enrollment was already active when the session began. The event rides the standard
 * pseudonymous envelope; its session reference is the one the runtime hook derives for the same
 * native session. Local only: the runtime hook's sender delivers it later.
 * @param kind - feed_counts or search_followups.
 * @param episode - Label deriving the event's episode reference, distinct per event in a session.
 * @param client - The native client the session ran in.
 * @param session - The native session id; it never leaves the machine.
 * @param counts - The bounded fields; validated with the envelope.
 * @param options - home, now (ms), env and readOAuthCredentials, as the runtime client takes;
 * target: the runtime target the session ran under; since: when the session's state began (ms).
 * @returns "queued"; "off" when not enrolled for that target since the session began,
 * disabled, revoked, signed out, full or invalid; "busy" when the spool lock is held (the
 * caller may retry later).
 */
function queueRuntimeCounts(kind, episode, client, session, counts, options) {
	try {
		const scope = globalScope(options);
		const nativeSession = nativeIdentifier(session);
		// Consent is the session's: an enrollment activated after it began, or another profile's
		// enrollment, never covers it. A revoke and re-enable is a new, later activation.
		const covers = (state) =>
			state?.targetId === options.target &&
			Number.isSafeInteger(options.since) &&
			Date.parse(state.activatedAt) <= options.since;
		if (!validClient(client) || !nativeSession || !covers(globalEnrollment(client, scope)))
			return "off";
		const directory = clientDirectory(client, scope);
		const result = runtimeLock(
			directory,
			() => {
				const state = globalEnrollment(client, scope);
				if (!covers(state)) return "off";
				const event = parseRuntimeEvent({
					...counts,
					eventId: randomUUID(),
					observedAt: new Date(time(options)).toISOString(),
					sessionRef: runtimeRef(state.hashKey, "session", nativeSession),
					episodeRef: runtimeRef(state.hashKey, episode, nativeSession),
					kind,
					ancestry: "root",
					clientBuild: state.clientBuild,
					proxyBuild: state.proxyBuild,
				});
				const source = readRuntimeJSON(join(directory, QUEUE), MAX_QUEUE_BYTES);
				const queue = Array.isArray(source) ? source : [];
				if (queue.length >= MAX_QUEUE) return "off";
				queue.push({ ...event, __targetId: state.targetId });
				writeRuntimeJSON(directory, QUEUE, queue, MAX_QUEUE_BYTES);
				return "queued";
			},
			time(options),
		);
		return result ?? "busy";
	} catch {
		return "off";
	}
}

/**
 * Queue one native session's dependency-feed counts (see queueRuntimeCounts).
 * @param client - The native client the session ran in.
 * @param session - The native session id, the feed's root; it never leaves the machine.
 * @param counts - The bounded feed counts.
 * @param options - As queueRuntimeCounts; since: when the session's feed began (ms).
 * @returns "queued", "off" or "busy".
 */
export function queueRuntimeFeedCounts(client, session, counts, options = {}) {
	return queueRuntimeCounts("feed_counts", "feed-counts", client, session, counts, options);
}

/**
 * Queue one native session's search follow-ups after one Pharaoh tool (see queueRuntimeCounts).
 * @param client - The native client the session ran in.
 * @param session - The native session id; it never leaves the machine.
 * @param counts - tool plus the bounded search follow-up fields.
 * @param options - As queueRuntimeCounts; since: when the session's follow-up state began (ms).
 * @returns "queued", "off" or "busy".
 */
export function queueRuntimeSearchFollowups(client, session, counts, options = {}) {
	return queueRuntimeCounts(
		"search_followups",
		`search-followups:${counts?.tool}`,
		client,
		session,
		counts,
		options,
	);
}
