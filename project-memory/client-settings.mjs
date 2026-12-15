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
	opendirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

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
	if (storage) storage.privatePath(dirname(path), true);
	const info = storage ? storage.privatePath(path, false) : lstatSync(path);
	if (!info.isFile() || (!storage && info.uid !== process.getuid?.()) || info.size > limit)
		throw new Error("Expected a regular owner-controlled hook settings file.");
	return JSON.parse(storage ? readCheckedText(path, info) : readFileSync(path, "utf8"));
}

function readCheckedText(path, info) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size)
			throw new Error("Hook settings changed during inspection.");
		const bytes = Buffer.alloc(opened.size + 1);
		const length = readSync(fd, bytes, 0, bytes.length, 0);
		if (length !== opened.size) throw new Error("Hook settings changed during inspection.");
		return bytes.toString("utf8", 0, length);
	} finally {
		closeSync(fd);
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

// Each page holds up to 128 ranked rows or 128 child references. Even at the
// maximum slug length, either fits in 32 KiB. Only refresh walks the whole tree.
const PAGE = 128;
const DIGEST = /^[a-f0-9]{64}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const hash = (text) => createHash("sha256").update(text).digest("hex");
const validGeneration = (value) => projectMemorySession({ project_memory_session: value });

function privateIndexFile(path, limit) {
	const file = privatePreferencesPath(path, false);
	if (file.nlink !== 1 || file.size > limit) throw new Error("Unsafe memory index file.");
	return file;
}

function indexText(path, limit) {
	return readCheckedText(path, privateIndexFile(path, limit));
}

function indexRoot(path, create = false) {
	if (!isAbsolute(path)) throw new Error("Expected an absolute credential path.");
	privatePreferencesPath(dirname(path), true);
	const root = `${path}.memory-index`;
	if (create) mkdirSync(root, { mode: 0o700, recursive: true });
	privatePreferencesPath(root, true);
	return root;
}

/** Write a new, unreachable generation. Only an atomic credential replacement publishes it. */
export function stageMemoryIndex(path, rows) {
	if (!rows.length) throw new Error("Empty memory index.");
	const seen = new Set();
	const entries = rows.map(({ repo, revision }, rank) => {
		if (
			typeof repo !== "string" ||
			!SLUG.test(repo) ||
			seen.has(repo.toLowerCase()) ||
			(revision !== null &&
				(typeof revision !== "string" || !/^(?!0{40}$)[a-f0-9]{40}$/.test(revision)))
		)
			throw new Error("Invalid or duplicate memory hint.");
		seen.add(repo.toLowerCase());
		return [repo, revision, rank];
	});
	entries.sort(([a], [b]) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
	const generation = randomUUID();
	const dir = join(indexRoot(path, true), generation);
	mkdirSync(dir, { mode: 0o700 });
	try {
		const root = writeIndexPages(dir, entries);
		return { generation, root, count: rows.length, binding: "0".repeat(64) };
	} catch (error) {
		cleanupStagedMemoryIndex(path, generation);
		throw error;
	}
}

function writeIndexPages(dir, entries) {
	for (;;) {
		const parents = [];
		for (let i = 0; i < entries.length; i += PAGE) {
			const page = entries.slice(i, i + PAGE);
			const text = JSON.stringify(page);
			const digest = hash(text);
			writeFileSync(join(dir, digest), text, { mode: 0o600, flag: "wx" });
			// Upper bound, child digest, and the route to the first server-ranked hint.
			parents.push([page.at(-1)[0], digest, page.some(([, , tag]) => tag === true || tag === 0)]);
		}
		if (parents.length === 1) return parents[0][1];
		entries = parents;
	}
}

/** The binding survives token renewal, but an old writer cannot silently replace the prefix. */
export function bindMemoryIndex(path, credentials, { generation, root, count }) {
	const origin = new URL(credentials.sse_url).origin;
	if (
		!isAbsolute(path) ||
		origin !== PROJECT_MEMORY_ORIGIN ||
		!projectMemoryCaptureSession(credentials) ||
		!validGeneration(generation) ||
		typeof root !== "string" ||
		!DIGEST.test(root) ||
		!Number.isSafeInteger(count) ||
		count < 1
	)
		throw new Error("Invalid memory index binding.");
	const binding = hash(
		JSON.stringify([
			join(realpathSync(dirname(path)), basename(path)),
			origin,
			credentials.native_feed_generation,
			credentials.project_memory_signed_in_at,
			credentials.project_memory_session,
			credentials.project_memory_capture_session,
			credentials.project_memory_checked_at,
			credentials.project_memory_catalog,
			credentials.project_memory,
			generation,
			root,
			count,
		]),
	);
	return { generation, root, count, binding };
}

function boundIndexDirectory(path, credentials) {
	const index = credentials.project_memory_index;
	if (!index || bindMemoryIndex(path, credentials, index).binding !== index.binding)
		throw new Error("Stale memory index.");
	const dir = join(indexRoot(path), index.generation);
	privatePreferencesPath(dir, true);
	return dir;
}

/** A logout may have retired an unpublished stage while its writer waited for the lock. */
export function memoryIndexBound(path, credentials) {
	try {
		const dir = boundIndexDirectory(path, credentials);
		return privateIndexFile(join(dir, credentials.project_memory_index.root), 32_768).size > 0;
	} catch {
		return false;
	}
}

/** With no generation, return the filename prefix for the profile directory watcher. */
export function memoryRepairPath(path, generation) {
	if (generation !== undefined && !validGeneration(generation))
		throw new Error("Invalid repair generation.");
	return `${path}.memory-repair.${generation ?? ""}`;
}

export function memoryIndexDamaged(path, credentials) {
	const generation = validGeneration(credentials?.project_memory_index?.generation);
	try {
		if (!generation || !isAbsolute(path)) return false;
		privatePreferencesPath(dirname(path), true);
		return indexText(memoryRepairPath(path, generation), 36) === generation;
	} catch {
		return false;
	}
}

function requestIndexRepair(path, credentials) {
	const generation = validGeneration(credentials.project_memory_index.generation);
	if (!generation || !isAbsolute(path) || memoryIndexDamaged(path, credentials)) return;
	const marker = memoryRepairPath(path, generation);
	const tmp = `${marker}.${randomUUID()}.tmp`;
	try {
		privatePreferencesPath(dirname(path), true);
		try {
			writeFileSync(tmp, generation, { mode: 0o600, flag: "wx" });
			// A hook finishing on an older snapshot must not displace the current request.
			if (memoryIndexDamaged(path, credentials)) return;
			if (JSON.parse(indexText(path, 65_536)).project_memory_index?.generation === generation)
				renameSync(tmp, marker);
		} finally {
			rmSync(tmp, { force: true });
		}
	} catch {
		// A private marker is best effort. An unsafe profile still cannot authorize a hint.
	}
}

function readIndexPage(dir, digest, length, upper) {
	if (typeof digest !== "string" || !DIGEST.test(digest)) throw new Error("Invalid page.");
	const text = indexText(join(dir, digest), 32_768);
	if (hash(text) !== digest) throw new Error("Damaged memory index page.");
	const page = JSON.parse(text);
	if (!Array.isArray(page) || page.length !== length || (upper && page.at(-1)[0] !== upper))
		throw new Error("Invalid memory index boundary.");
	return page;
}

function readIndex(path, credentials, mode, key) {
	const index = credentials?.project_memory_index;
	if (!index) return;
	try {
		const dir = boundIndexDirectory(path, credentials);
		const rows = [];
		// Width is the number of rows beneath a full child. The last child may be
		// short, but it has the same depth as its siblings.
		function visit(digest, count, width, upper, lower = "") {
			const page = readIndexPage(dir, digest, Math.ceil(count / width), upper);
			for (const [i, [repo, value, tag]] of page.entries()) {
				const slug = repo.toLowerCase();
				if (slug <= lower) throw new Error("Unsorted memory index.");
				const previous = lower;
				lower = slug;
				if (mode === "lookup" && slug < key) continue;
				if (mode === "first" && tag !== (width === 1 ? 0 : true)) continue;
				if (width > 1) {
					const found = visit(
						value,
						Math.min(width, count - i * width),
						width / PAGE,
						repo,
						previous,
					);
					if (mode !== "all") return found;
				} else if (mode === "all") rows[tag] = { repo, revision: value };
				else if (mode === "first" || slug === key) return { repo, revision: value };
				if (mode !== "all") return;
			}
		}
		let width = 1;
		while (index.count > width * PAGE) width *= PAGE;
		const match = visit(index.root, index.count, width);
		if (mode === "first" && !match) throw new Error("Missing first memory hint.");
		if (mode !== "all") return match;
		if (rows.length !== index.count || rows.includes(undefined))
			throw new Error("Incomplete memory index.");
		return rows;
	} catch {
		requestIndexRepair(path, credentials);
	}
}

export function lookupMemoryIndex(path, credentials, repo) {
	if (typeof repo === "string" && SLUG.test(repo))
		return readIndex(path, credentials, "lookup", repo.toLowerCase());
}

export function firstMemoryIndexHint(path, credentials) {
	return readIndex(path, credentials, "first");
}

/** Refresh only. Return the entire verified snapshot in the server's original order. */
export function readMemoryIndex(path, credentials) {
	return readIndex(path, credentials, "all");
}

/** Cleanup runs off the prompt path. Bound both directory enumeration and file removals. */
function* directoryEntries(path, limit) {
	const dir = opendirSync(path);
	try {
		for (let i = 0; i < limit; i++) {
			const entry = dir.readSync();
			if (!entry) break;
			yield entry.name;
		}
	} finally {
		dir.closeSync();
	}
}

function publishedGenerations(path) {
	if (!isAbsolute(path)) throw new Error("Expected an absolute credential path.");
	privatePreferencesPath(dirname(path), true);
	const current = lstatSync(path, { throwIfNoEntry: false }) && JSON.parse(indexText(path, 65_536));
	return new Set([
		current?.project_memory_index?.generation,
		current?.project_memory_pending?.generation,
	]);
}

/** Delete only generated filenames. Leave unrelated files and linked directories alone. */
function retireIndex(path, root, generation, budget) {
	let dir = join(root, generation);
	privatePreferencesPath(dir, true);
	// Unpublish a stage as a unit before deleting pages. A writer still staging
	// under its original name must fail instead of publishing a partial tree.
	if (budget === Infinity) {
		const retired = join(root, randomUUID());
		renameSync(dir, retired);
		dir = retired;
	}
	for (const page of directoryEntries(dir, budget)) {
		if (DIGEST.test(page)) unlinkSync(join(dir, page));
		if (--budget === 0) return 0;
	}
	rmdirSync(dir);
	rmSync(memoryRepairPath(path, generation), { force: true });
	return budget;
}

/** A failed writer can finish after another process has published a new sign-in. */
export function cleanupStagedMemoryIndex(path, generation) {
	if (!validGeneration(generation)) return;
	try {
		const root = indexRoot(path);
		if (!publishedGenerations(path).has(generation)) retireIndex(path, root, generation, Infinity);
	} catch {
		// Another cleanup may have already retired the generation.
	}
}

/** Under the credential lock after sign-out or replacement. Include recent stages and
 * orphan repair requests, even if their index directory is already missing. */
export function purgeMemoryIndexes(path) {
	try {
		const keep = publishedGenerations(path);
		const profile = dirname(path);
		const prefix = basename(memoryRepairPath(path));
		for (const file of readdirSync(profile)) {
			if (!file.startsWith(prefix)) continue;
			const [generation, tmp, extension, ...extra] = file.slice(prefix.length).split(".");
			if (!validGeneration(generation) || keep.has(generation)) continue;
			if (tmp !== undefined && !(validGeneration(tmp) && extension === "tmp" && !extra.length))
				continue;
			try {
				unlinkSync(join(profile, file));
			} catch {
				// A racing marker rename must not prevent deletion of the private pages.
			}
		}
		for (const generation of readdirSync(indexRoot(path))) {
			if (!keep.has(generation)) cleanupStagedMemoryIndex(path, generation);
		}
	} catch {
		// Missing or unsafe private storage must not block credential removal.
	}
}

export function cleanMemoryIndexes(path, keepGeneration) {
	try {
		const root = indexRoot(path);
		const keep = publishedGenerations(path);
		keep.add(keepGeneration);
		let budget = 256;
		for (const name of directoryEntries(root, 32)) {
			if (!validGeneration(name) || keep.has(name)) continue;
			const dir = join(root, name);
			// Writers stage outside the credential lock. Leave new generations alone.
			if (Date.now() - privatePreferencesPath(dir, true).mtimeMs < 86_400_000) continue;
			budget = retireIndex(path, root, name, budget);
			if (!budget) return;
		}
	} catch {
		// Orphaned generations never authorize lookups. Another publication can retry cleanup.
	}
}
