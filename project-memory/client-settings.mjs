/**
 * Where project memory keeps its per-client state, and how hook settings are
 * read. A leaf: it imports only Node built-ins, so preferences.mjs and
 * user-target.mjs can share it without importing each other.
 */

import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const PROJECT_MEMORY_ORIGIN = "https://mcp.pharaoh.so";
function releaseCredentialLock(path, owner) {
	try {
		if (readFileSync(path, "utf8") === owner) unlinkSync(path);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
}

/** One attempt, shared by token renewal and synchronous local capture updates. */
export function tryCredentialLock(path, owner) {
	const lock = `${path}.lock`;
	try {
		writeFileSync(lock, owner, { flag: "wx", mode: 0o600 });
		return () => {
			try {
				releaseCredentialLock(lock, owner);
			} catch {
				process.stderr.write(`Pharaoh: couldn't remove ${lock}\n`);
			}
		};
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
	}
	try {
		// Never remove a replacement lock based on our observation of a stale holder.
		const holder = readFileSync(lock, "utf8");
		if (Date.now() - statSync(lock).mtimeMs > 15_000) releaseCredentialLock(lock, holder);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	return null;
}

/** Take credentials before installation. Release both before waiting on a response. */
export function withCredentialLockSync(home = homedir(), work, timeoutMs = 20_000) {
	const path = join(home, ".pharaoh", "credentials.json");
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const owner = `${process.pid}:${randomUUID()}`;
	const deadline = performance.now() + timeoutMs;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		const release = tryCredentialLock(path, owner);
		if (release) {
			try {
				return work();
			} finally {
				release();
			}
		}
		if (performance.now() >= deadline)
			throw new Error("Pharaoh sign-in is busy. Retry the command.");
		Atomics.wait(wait, 0, 0, 50);
	}
}

export function projectMemorySession(credentials) {
	const session = credentials?.project_memory_session;
	if (typeof session === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(session))
		return session;
}

/** Older installations bound captures to the readiness session. Never fall back on malformed data. */
export function projectMemoryCaptureSession(credentials) {
	const session = projectMemorySession(credentials);
	if (!session || !Object.hasOwn(credentials, "project_memory_capture_session")) return session;
	return projectMemorySession({
		project_memory_session: credentials.project_memory_capture_session,
	});
}

/** Undo survives map changes. Only sign-in replacement changes its owner. */
export function projectMemoryUndoSession(credentials) {
	for (const key of ["project_memory_undo_session", "native_feed_generation", "runtime_session"]) {
		if (credentials && Object.hasOwn(credentials, key))
			return projectMemorySession({ project_memory_session: credentials[key] });
	}
	return projectMemoryCaptureSession(credentials);
}

/** Synchronous snapshot for the lock holder, including packaged commands without a pinned runtime. */
export function readPrivateMemoryCredentials(home = homedir()) {
	try {
		const path = join(home, ".pharaoh", "credentials.json");
		const info = lstatSync(path);
		if (
			!info.isFile() ||
			info.nlink !== 1 ||
			info.uid !== process.getuid?.() ||
			info.mode & 0o077 ||
			info.size > 65_536
		)
			return;
		const value = JSON.parse(readFileSync(path, "utf8"));
		if (
			value.version === 2 &&
			typeof value.access_token === "string" &&
			value.access_token &&
			typeof value.refresh_token === "string" &&
			value.refresh_token &&
			typeof value.expires_at === "string" &&
			typeof value.refresh_expires_at === "string" &&
			typeof value.expires_in === "number" &&
			Array.isArray(value.repos) &&
			new URL(value.sse_url).origin === PROJECT_MEMORY_ORIGIN &&
			projectMemoryUndoSession(value)
		)
			return value;
	} catch {
		// Invalid or missing sign-in cannot authorize a save or adopt a previous receipt.
	}
}

export const MEMORY_HOOK_CLIENTS = ["claude-code", "codex"];

export function readHookSettings(path, storage) {
	try {
		return readSettings(path, storage, 512 * 1024);
	} catch (error) {
		if (error.code === "ENOENT") return {};
		throw error;
	}
}

function readSettings(path, storage, limit) {
	let fd;
	try {
		if (storage) storage.privatePath(dirname(path), true);
		const info = storage ? storage.privatePath(path, false) : lstatSync(path);
		if (!info.isFile() || (!storage && info.uid !== process.getuid?.()) || info.size > limit)
			throw new Error("Expected a regular owner-controlled hook settings file.");
		if (!storage) return JSON.parse(readFileSync(path, "utf8"));
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const opened = fstatSync(fd);
		if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
			throw new Error("Hook settings changed during inspection.");
		const bytes = Buffer.alloc(opened.size + 1);
		const length = readSync(fd, bytes, 0, bytes.length, 0);
		if (length !== opened.size) throw new Error("Hook settings changed during inspection.");
		return JSON.parse(bytes.toString("utf8", 0, length));
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function memoryClientRoot(home = homedir()) {
	return join(home, ".pharaoh", "project-memory-client");
}

/** Independent activation receipt for each selected checkout. */
export function memoryActivePath(root, scope) {
	const key =
		scope?.kind === "local" ? createHash("sha256").update(scope.root).digest("hex") : null;
	return join(root, key ? `active-local-${key}.json` : "active.json");
}

export function readActiveMemoryClients(home = homedir(), scope) {
	return readActivePath(memoryActivePath(memoryClientRoot(home), scope));
}

/** Startup and delivery must never treat one bad entry as an absent client. */
export function readMemoryActivations(home = homedir(), scope) {
	const root = memoryClientRoot(home);
	return {
		global: readActivePath(memoryActivePath(root), true),
		local: scope?.kind === "local" ? readActivePath(memoryActivePath(root, scope), true) : {},
	};
}

/** The verified checkout can transition its existing Global and Local receipts
 * one launch at a time. Neither launch can change the other scope's hooks.
 * Every unopened checkout must remain compatible with a Global change. */
export function assertMemoryActivationCompatible(home, scope, next, transition) {
	const root = memoryClientRoot(home);
	const checkoutPath =
		transition && memoryActivePath(root, { kind: "local", root: transition.root });
	const check = (other, localPath) => {
		for (const client of MEMORY_HOOK_CLIENTS) {
			if (!next[client] || !other[client] || next[client] === other[client]) continue;
			const previous = transition?.active[client];
			if (previous && previous !== next[client] && localPath === checkoutPath) continue;
			throw new Error("Global and Local memory runtimes would differ.");
		}
	};
	if (scope?.kind === "local")
		return check(readActivePath(memoryActivePath(root), true), memoryActivePath(root, scope));
	if (!lstatSync(root, { throwIfNoEntry: false })) return;
	privatePreferencesPath(root, true);
	for (const name of readdirSync(root)) {
		if (!name.startsWith("active-local-") || !name.endsWith(".json")) continue;
		if (!/^active-local-[a-f0-9]{64}\.json$/.test(name))
			throw new Error("Unknown Local memory activation.");
		const path = join(root, name);
		check(readActivePath(path, true, true), path);
	}
}

/** Whether another installation shares this client's diagnostic consent and queue. */
export function hasOtherActiveMemoryClient(client, home = homedir(), scope) {
	const root = memoryClientRoot(home);
	const current = memoryActivePath(root, scope);
	try {
		return readdirSync(root).some((name) => {
			if (!/^(?:active|active-local-[a-f0-9]{64})\.json$/.test(name)) return false;
			const path = join(root, name);
			return path !== current && Boolean(readActivePath(path)[client]);
		});
	} catch {
		return false;
	}
}

function readActivePath(path, strict = false, required = false) {
	try {
		const active = readSettings(path, { privatePath: privatePreferencesPath }, 512);
		if (!active || typeof active !== "object" || Array.isArray(active))
			throw new Error("Unknown memory activation format.");
		const entries = Object.entries(active);
		const valid = entries.filter(
			([client, digest]) =>
				MEMORY_HOOK_CLIENTS.includes(client) &&
				typeof digest === "string" &&
				/^[a-f0-9]{64}$/.test(digest),
		);
		if (strict && (!entries.length || valid.length !== entries.length))
			throw new Error("Invalid memory activation entry.");
		return Object.fromEntries(valid);
	} catch (error) {
		if (strict && (required || error.code !== "ENOENT")) throw error;
		return {};
	}
}

/** Validate preferences without loading the memory runtime or following a symlink. */
function privatePreferencesPath(path, directory) {
	const stat = lstatSync(path);
	if (
		(directory ? !stat.isDirectory() : !stat.isFile()) ||
		stat.uid !== process.getuid?.() ||
		(stat.mode & 0o077) !== 0
	)
		throw new Error("Project memory needs a regular owner-private preferences path.");
	return stat;
}

/** Read the bounded per-client choices shared by the memory runtime and Claude plugin. */
export function readHookPreferences(home = homedir()) {
	const root = memoryClientRoot(home);
	const path = join(root, "hook-preferences-v1.json");
	try {
		privatePreferencesPath(root, true);
		if (privatePreferencesPath(path, false).size > 1024)
			throw new Error("Project memory preferences are too large.");
		const { version, clients } = JSON.parse(readFileSync(path, "utf8"));
		if (version !== 1 || !clients || typeof clients !== "object" || Array.isArray(clients))
			throw new Error("Project memory preferences have an unknown format.");
		for (const client of MEMORY_HOOK_CLIENTS) {
			if (!Object.hasOwn(clients, client)) continue;
			const choice = clients[client];
			if (
				!choice ||
				typeof choice !== "object" ||
				Array.isArray(choice) ||
				["memory", "graph", "diagnostics", "capture"].some(
					(key) => Object.hasOwn(choice, key) && typeof choice[key] !== "boolean",
				) ||
				(choice.diagnosticsPolicyVersion !== undefined &&
					(typeof choice.diagnosticsPolicyVersion !== "string" ||
						choice.diagnosticsPolicyVersion.length > 128)) ||
				(choice.diagnosticsGeneration !== undefined &&
					(typeof choice.diagnosticsGeneration !== "string" ||
						!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(choice.diagnosticsGeneration)))
			)
				throw new Error("Project memory preferences contain an invalid choice.");
		}
		return clients;
	} catch (error) {
		if (error.code === "ENOENT") return {};
		throw error;
	}
}
