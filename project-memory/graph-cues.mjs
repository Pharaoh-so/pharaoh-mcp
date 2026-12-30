import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { memoryClientRoot, projectMemorySession } from "./client-settings.mjs";
import {
	atomicWrite,
	gitBefore,
	sessionKey,
	updateWorktreeCueState,
	withLocalStateLock,
} from "./local.mjs";

const MAP_TOOL = "mcp__pharaoh__get_codebase_map";
const SHA = /^(?!0{40}$)[a-f0-9]{40}$/i;
const DIGEST = /^[a-f0-9]{64}$/;
const MAPPED_FILE = /\.(?:[cm]?[jt]s|[jt]sx|py)$/i;
const STATE_TTL = 12 * 60 * 60 * 1000;
const MAX_SCOPES = 8;
const MAX_SEARCHES = 2;
const MAX_WARNED = 8;
const MAX_EDIT_PATHS = 20;
const MAX_SOURCE_BYTES = 512 * 1024;

function digest(value) {
	return createHash("sha256").update(value).digest("hex");
}

function responseText(value) {
	if (typeof value === "string") {
		if (/^\s*[[{]/.test(value)) {
			try {
				return responseText(JSON.parse(value));
			} catch {
				return [];
			}
		}
		return [value];
	}
	if (value?.isError || value?.is_error) return [];
	const content = Array.isArray(value) ? value : value?.content;
	return Array.isArray(content)
		? content.flatMap((block) =>
				block?.type === "text" && typeof block.text === "string" ? [block.text] : [],
			)
		: [];
}

function mappedRevision(input, target) {
	const requested = input.tool_input?.repo;
	if (typeof requested !== "string") return;
	const full = target.repo.toLowerCase();
	const short = full.split("/")[1];
	const fullRequest = requested.toLowerCase() === full;
	if (!fullRequest && requested.toLowerCase() !== short) return;
	const maps = responseText(input.tool_response).flatMap((text) => {
		const headers = [...text.matchAll(/^# (.+) Codebase Map\r?$/gim)];
		return headers.length ? [{ text, headers }] : [];
	});
	if (maps.length !== 1 || maps[0].headers.length !== 1) return;
	const header = maps[0].headers[0][1].toLowerCase();
	// Credential repo hints can omit organizations. Only canonical output proves
	// which repo a short request resolved to; full requests keep legacy support.
	if (header !== full && !(fullRequest && header === short)) return;
	const revisions = [...maps[0].text.matchAll(/^Indexed commit: ([^\r\n]+)\r?$/gm)];
	const revision = revisions.length === 1 && revisions[0][1];
	if (revision && SHA.test(revision)) return revision.toLowerCase();
}

/** Extract candidate native edit paths without executing commands or reading files. */
export function nativeEditPaths(input, client, successful = true) {
	if (client === "codex") {
		if (input.tool_name !== "apply_patch") return [];
		const patch = input.tool_input?.command;
		if (typeof patch !== "string" || !patch.startsWith("*** Begin Patch\n")) return [];
		if (
			successful &&
			!responseText(input.tool_response).some((text) =>
				/^Success\. Updated the following files:/m.test(text),
			)
		)
			return [];
		const paths = [
			...patch.matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/gm),
		];
		return paths.length <= MAX_EDIT_PATHS
			? paths.map(([, operation, path]) => ({ path, mayAdd: operation === "Add File" }))
			: [];
	}
	if (!["Edit", "Write", "MultiEdit"].includes(input.tool_name)) return [];
	const response = input.tool_response;
	if (successful && (response?.isError || response?.is_error || response?.success === false))
		return [];
	return [{ path: input.tool_input?.file_path, mayAdd: input.tool_name === "Write" }];
}

export function editedPaths(input, client, root, anyFile = false) {
	const inCheckout = nativeEditPaths(input, client).flatMap(({ path }) => {
		if (typeof path !== "string" || path.length > 512 || !(anyFile || MAPPED_FILE.test(path)))
			return [];
		const absolute = resolve(input.cwd ?? root, path);
		let parent;
		try {
			parent = realpathSync(dirname(absolute));
		} catch {
			return [];
		}
		const local = relative(root, join(parent, basename(absolute)));
		if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) return [];
		return [local];
	});
	return [...new Set(inCheckout)];
}

function worktreeBlob(path, remaining) {
	let fd;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		return error.code === "ENOENT" ? null : undefined;
	}
	try {
		const before = fstatSync(fd);
		if (!before.isFile() || before.size > remaining) return;
		const bytes = Buffer.alloc(before.size);
		if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return;
		const after = fstatSync(fd);
		if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return;
		return {
			size: bytes.length,
			oid: createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
		};
	} finally {
		closeSync(fd);
	}
}

function changedPaths(root, revision, paths, deadline, git) {
	const comparisonDeadline = Math.min(deadline, performance.now() + 700);
	const run = (...args) =>
		git(
			root,
			Math.min(comparisonDeadline, performance.now() + 300),
			"--literal-pathspecs",
			...args,
		);
	try {
		// Git reads tree and index metadata only. Hash raw regular-file bytes
		// locally so checkout attributes cannot invoke an executable filter.
		const tree = run("ls-tree", "-rz", revision, "--", ...paths);
		const indexed = new Map(
			tree
				.split("\0")
				.filter(Boolean)
				.map((entry) => {
					const tab = entry.indexOf("\t");
					const [mode, type, oid] = entry.slice(0, tab).split(" ");
					return [
						entry.slice(tab + 1),
						/^100(?:644|755)$/.test(mode) && type === "blob" && SHA.test(oid) ? oid : null,
					];
				}),
		);
		const added = paths.filter((path) => !indexed.has(path));
		const visible = added.length
			? new Set(
					run("ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...added).split(
						"\0",
					),
				)
			: new Set();
		let remaining = MAX_SOURCE_BYTES;
		const changed = [];
		for (const path of paths) {
			if (performance.now() >= comparisonDeadline) return [];
			const previous = indexed.get(path);
			if (!previous && !visible.has(path)) continue;
			const local = worktreeBlob(join(root, path), remaining);
			if (local === undefined) continue;
			remaining -= local?.size ?? 0;
			if ((local?.oid ?? undefined) !== previous) changed.push(digest(path));
		}
		if (performance.now() >= comparisonDeadline) return [];
		return changed;
	} catch {
		// A missing revision or failed comparison leaves the cue available for a later edit.
		return [];
	}
}

function validEntry(entry, now) {
	return (
		DIGEST.test(entry?.key ?? "") &&
		Number.isFinite(entry.expires) &&
		entry.expires > now &&
		entry.expires <= now + STATE_TTL &&
		(entry.revision === undefined || SHA.test(entry.revision)) &&
		Array.isArray(entry.searches) &&
		entry.searches.length <= MAX_SEARCHES &&
		entry.searches.every((item) => typeof item === "string" && DIGEST.test(item)) &&
		Array.isArray(entry.warned) &&
		entry.warned.length <= MAX_WARNED &&
		entry.warned.every((item) => typeof item === "string" && DIGEST.test(item))
	);
}

/** Process local hook evidence without dispatching tools or retaining their payloads. */
export function worktreeCue(
	input,
	{
		client,
		target,
		binding,
		stateDirectory,
		structuralSearch,
		deadline = Infinity,
		git = gitBefore,
		now = Date.now(),
	},
) {
	const session = sessionKey(client, input.session_id);
	if (!session || !binding || performance.now() >= deadline) return;
	const event = input.hook_event_name;
	const search = event === "PreToolUse" && structuralSearch;
	const revision =
		event === "PostToolUse" && input.tool_name === MAP_TOOL && mappedRevision(input, target);
	const paths = event === "PostToolUse" ? editedPaths(input, client, target.root) : [];
	if (!search && !revision && !paths.length) return;
	const key = digest(`${binding}\0${session}\0${target.root}\0${target.repo.toLowerCase()}`);

	const context = updateWorktreeCueState(
		stateDirectory,
		(state) => {
			if (state !== undefined && (state?.version !== 1 || !Array.isArray(state.entries))) return;
			const entries = (state?.entries ?? [])
				.filter((entry) => validEntry(entry, now))
				.slice(0, MAX_SCOPES);
			const existing = entries.find((entry) => entry.key === key);
			const current = existing ? { ...existing } : { key, searches: [], warned: [] };
			let notice;
			if (revision) {
				if (current.revision === revision) return;
				current.revision = revision;
				current.warned = [];
			} else if (search) {
				if (current.revision || current.searches.length >= MAX_SEARCHES) return;
				const head = git(
					target.root,
					Math.min(deadline, performance.now() + 300),
					"rev-parse",
					"HEAD",
				);
				if (!SHA.test(head)) return;
				const requested = digest(`${head}\0${search.tool}\0${search.symbol}`);
				if (current.searches.includes(requested)) return;
				current.searches = [...current.searches, requested];
				notice = `For structural evidence on ${search.symbol}, try Pharaoh's ${search.tool}. The graph covers the indexed default branch. Use the current worktree for local changes.`;
			} else {
				if (!current.revision || current.warned.length >= MAX_WARNED) return;
				const changed = changedPaths(target.root, current.revision, paths, deadline, git);
				const unseen = changed.filter((path) => !current.warned.includes(path));
				if (!unseen.length) return;
				current.warned = [...current.warned, ...unseen].slice(0, MAX_WARNED);
				notice = `The Pharaoh evidence consulted earlier reflects the indexed default branch at ${current.revision.slice(0, 12)}. This edited scope differs from that revision. Check the local diff or source before relying on that evidence.`;
			}
			if (performance.now() >= deadline) return;
			current.expires = now + STATE_TTL;
			return {
				state: {
					version: 1,
					entries: [current, ...entries.filter((entry) => entry.key !== key)].slice(0, MAX_SCOPES),
				},
				context: notice,
			};
		},
		now,
	);
	if (context) return { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
}

/** How long a fetched list of anchored records may be shown. Access is rechecked at each fetch. */
const MEMORY_TTL = 5 * 60 * 1000;
/** One kept list per repo, so work in a second repo never evicts the first's list or shown history. */
const memoryCache = (directory, repo) =>
	join(directory, `anchored-memory-${digest(repo.toLowerCase())}.json`);
const MAX_MEMORY_BYTES = 40_000;
const MAX_MEMORY_CUES = 2;
/** About 300 tokens. */
const MEMORY_CUE_CHARS = 1_100;
const MAX_SHOWN_SESSIONS = 8;
const MAX_SHOWN_RECORDS = 32;
const ROUTES = {
	__proto__: null,
	"claude-code": "via claude-code hook",
	codex: "via codex hook",
	mcp: "via MCP",
	manual: "revised by a person",
};

// A refusal can overtake an edit or a fetch. Only refusals replace this marker.
// Keep it separate from the shared list so even an old writer cannot undo a lock.
const handledLocks = new WeakSet();
const markerFor = (directory, repo, session) => {
	const key = digest(`lock\0${repo.toLowerCase()}\0${session}`);
	return join(directory, `anchored-memory-${key}.json`);
};

function privateMarker(directory, path) {
	const root = lstatSync(directory, { throwIfNoEntry: false });
	if (!root) return false;
	if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o777) !== 0o700)
		return false;
	const file = lstatSync(path, { throwIfNoEntry: false });
	if (!file) return null;
	return file.isFile() && file.nlink === 1 && file.uid === root.uid && (file.mode & 0o777) === 0o600
		? file
		: false;
}

/** null means no lock yet (including old installs). Undefined means unsafe state. */
export function memoryLockGeneration(directory, repo, session, repair = false) {
	try {
		const path = markerFor(directory, repo, session);
		const file = privateMarker(directory, path);
		if (file === false) return;
		if (!file) return null;
		if (file.size <= 128) {
			const value = JSON.parse(readFileSync(path, "utf8"));
			if (typeof value === "string" && DIGEST.test(value)) return value;
		}
	} catch {
		// Malformed private markers may be replaced only before a new authorized fetch.
	}
	if (repair) return rotateLock(directory, repo, session);
}

function rotateLock(directory, repo, session) {
	try {
		const path = markerFor(directory, repo, session);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		if (privateMarker(directory, path) === false) return;
		const generation = randomBytes(32).toString("hex");
		atomicWrite(path, JSON.stringify(generation));
		return generation;
	} catch {
		// Keep the original refusal even if local state cannot be written.
	}
}

/** The injected anchored transport can throw the same classified error as requestMemory. */
export function recordMemoryLock(error, { repo, session, directory }) {
	if (error?.status !== 403 || error.memoryOff || handledLocks.has(error)) return;
	handledLocks.add(error);
	if (session && typeof repo === "string" && repo) rotateLock(directory, repo, session);
}

/**
 * Whether the saved list is empty because the person has Memory off. Older versions keep this
 * field when they save a newer list, so it never counts once the list names a repo.
 */
export const listedOff = (credentials) =>
	credentials?.project_memory_off === true && !projectMemorySession(credentials);

// The person's own Memory switch, as Pharaoh last answered it. Its name matches the lock
// markers', so signing out clears it too. `off` names the sign-in and list it was heard
// under: a newer list read outdates it. `at` stays, for the notes waiting since then.
const SWITCH = `anchored-memory-${digest("memory switch")}.json`;
const switchKey = (credentials) =>
	digest(`${projectMemorySession(credentials)}\0${credentials?.project_memory_checked_at}`);

function readSwitch(directory) {
	try {
		const path = join(directory, SWITCH);
		const file = privateMarker(directory, path);
		if (file && file.size <= 256) return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		// A damaged file says nothing. The next refusal replaces it.
	}
}

/** Whether the person has Memory off: their saved list says so, or a refusal since it was read. */
export function memoryOff(credentials, home) {
	return (
		listedOff(credentials) || readSwitch(memoryClientRoot(home))?.off === switchKey(credentials)
	);
}

/** A note waiting since before Memory went off is never sent, even once it's back on. */
export function madeBeforeOff(createdAt, home) {
	return createdAt <= readSwitch(memoryClientRoot(home))?.at;
}

/**
 * Take this before a request, then give it what the answer said: `true` for off, `false`
 * for on. A slow answer never replaces a change that was heard while it was on its way.
 */
export function memorySwitch(credentials, home) {
	const directory = memoryClientRoot(home);
	const key = switchKey(credentials);
	const before = readSwitch(directory);
	return (off) => {
		// Nearly every answer repeats what is already known.
		if (off === undefined || off === (before?.off === key)) return;
		try {
			const path = join(directory, SWITCH);
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			if (
				privateMarker(directory, path) === false ||
				JSON.stringify(readSwitch(directory)) !== JSON.stringify(before)
			)
				return;
			atomicWrite(path, JSON.stringify(off ? { off: key, at: Date.now() } : { at: before.at }));
		} catch {
			// The answer still reaches the caller when local state can't be written.
		}
	};
}

function locked(cache, generation) {
	return (
		generation === undefined ||
		(cache?.generation ?? null) !== generation ||
		cache?.retrieval === "locked"
	);
}

function anchoredMemory(directory, repo, binding, now) {
	try {
		const path = memoryCache(directory, repo);
		const file = lstatSync(path);
		if (
			!file.isFile() ||
			file.mode & 0o077 ||
			file.uid !== process.getuid?.() ||
			file.size > MAX_MEMORY_BYTES
		)
			return;
		const contents = readFileSync(path, "utf8");
		const cache = JSON.parse(contents);
		if (
			cache?.version === 1 &&
			cache.repo === repo.toLowerCase() &&
			(binding === undefined || cache.binding === binding) &&
			Array.isArray(cache.records) &&
			cache.shown &&
			typeof cache.shown === "object"
		)
			return {
				...cache,
				revision: digest(contents),
				fresh: cache.fetchedAt <= now && now - cache.fetchedAt < MEMORY_TTL,
			};
	} catch {
		// No private cache for this repo and sign-in.
	}
}

/** A refresh ends, verdict written, before the sender's 10-second exit (diagnostics-sender.mjs). */
const ANCHORED_TIMEOUT_MS = 8_000;

/** The verdict a kept list carries forward: what Pharaoh last said about giving memories back. */
const verdictOf = (cache) =>
	cache?.retrieval ? { retrieval: cache.retrieval, generation: cache.generation } : {};

function withListLock(directory, repo, work) {
	return withLocalStateLock(directory, basename(memoryCache(directory, repo)), work);
}

function writeAnchoredMemory(directory, repo, binding, records, shown, now, verdict) {
	atomicWrite(
		memoryCache(directory, repo),
		JSON.stringify({
			version: 1,
			repo: repo.toLowerCase(),
			binding,
			fetchedAt: now,
			records,
			shown,
			...verdict,
		}),
	);
}

/**
 * Keep the records that cite a file, owner-private, for five minutes; the request names
 * the repo only. A refusal invalidates the records without advancing their expiry.
 * Only a new authorized answer can match the new generation. A failed refresh
 * leaves the placeholder and its previous verdict alone.
 */
export async function refreshAnchoredMemory(
	repo,
	{ directory, binding, request, now = Date.now() },
) {
	if (!binding) return;
	const deadline = performance.now() + 9_500;
	const generation = memoryLockGeneration(directory, repo, binding, true);
	if (generation === undefined) return;
	let records;
	const initial = anchoredMemory(directory, repo, undefined, now);
	try {
		({ records } = await request(
			"anchored",
			{ repo },
			{
				timeoutMs: ANCHORED_TIMEOUT_MS,
				guard(current) {
					if (projectMemorySession(current) !== binding || performance.now() >= deadline)
						throw new Error("Stale Memory refresh.");
				},
			},
		));
	} catch (error) {
		recordMemoryLock(error, { repo, session: binding, directory });
		if (error?.status !== 403 || initial) return;
	}
	const publish = () => {
		const kept = anchoredMemory(directory, repo, undefined, now);
		// Do not restore a cleared list or evict a newer sign-in's claim.
		if (initial && !kept) return true;
		if (kept && (!records || (kept.binding !== binding && kept.revision !== initial?.revision)))
			return true;
		if (records && memoryLockGeneration(directory, repo, binding) !== generation) return true;
		writeAnchoredMemory(
			directory,
			repo,
			binding,
			records ?? [],
			kept?.binding === binding ? kept.shown : {},
			now,
			records ? { retrieval: "allowed", generation } : {},
		);
		return true;
	};
	while (performance.now() < deadline) {
		if (withListLock(directory, repo, publish)) return;
		await delay(25);
	}
}

/**
 * Whether Pharaoh last said, for this sign-in, that this repo's plan keeps memories
 * without giving them back; the prompt reminder and the pilot's recall lines stay out
 * then, and while the person has Memory off. Otherwise the server decides (VISION.md § Memory
 * saves what a turn proved).
 *
 * @param {string} repo - The checkout's GitHub repo
 * @param {{binding?: string, stateDirectory: string, now?: number, off?: boolean}} options - The sign-in, the hook state directory and memoryOff's answer
 * @returns {boolean} True when the last answer was "locked" or Memory is off
 */
export function retrievalLocked(repo, { binding, stateDirectory, now = Date.now(), off = false }) {
	return (
		off ||
		(Boolean(binding) &&
			locked(
				anchoredMemory(stateDirectory, repo, binding, now),
				memoryLockGeneration(stateDirectory, repo, binding),
			))
	);
}

/**
 * Start a background fetch when the kept list is missing or older than five
 * minutes. The hook never waits for it: a stale list is deleted and shows nothing.
 */
export function primeAnchoredMemory(
	repo,
	{
		binding,
		stateDirectory,
		now = Date.now(),
		launch = (target) =>
			spawn(
				process.execPath,
				[
					join(dirname(fileURLToPath(import.meta.url)), "diagnostics-sender.mjs"),
					"--anchored",
					target,
				],
				{ detached: true, stdio: "ignore" },
			).unref(),
	},
) {
	if (!binding) return;
	try {
		const usable = (cache) =>
			locked(cache, memoryLockGeneration(stateDirectory, repo, binding)) ? undefined : cache;
		const before = anchoredMemory(stateDirectory, repo, binding, now);
		if (before?.fresh) return usable(before);
		return withListLock(stateDirectory, repo, () => {
			const cache = anchoredMemory(stateDirectory, repo, binding, now);
			if (cache?.fresh) return usable(cache);
			// An empty placeholder stops later hook events from starting a second fetch.
			writeAnchoredMemory(
				stateDirectory,
				repo,
				binding,
				[],
				cache?.shown ?? {},
				now,
				verdictOf(cache),
			);
			launch(repo);
		});
	} catch {
		// Memory cues are advisory.
	}
}

/**
 * After an edit, show at most two kept records that cite the edited file, once
 * per conversation, with their route and rationale inline. Matching is local: the
 * edited path is never sent.
 */
export function memoryCue(
	input,
	{ client, target, binding, stateDirectory, now = Date.now(), launch, off = false },
) {
	const session = sessionKey(client, input.session_id);
	if (input.hook_event_name !== "PostToolUse" || !session || !binding) return;
	const paths = editedPaths(input, client, target.root, true).map((path) =>
		path.split(sep).join("/"),
	);
	if (!paths.length) return;
	// The fetch still runs with Memory off: that's how this machine hears it's back on.
	const cache = primeAnchoredMemory(target.repo, { binding, stateDirectory, now, launch });
	if (!cache || off) return;
	const seen = Array.isArray(cache.shown[session]) ? cache.shown[session] : [];
	const matches = cache.records
		.filter(
			(record) =>
				typeof record?.id === "string" &&
				typeof record.summary === "string" &&
				!seen.includes(record.id) &&
				Array.isArray(record.paths) &&
				record.paths.some((path) => paths.includes(path)),
		)
		.slice(0, MAX_MEMORY_CUES);
	if (!matches.length) return;
	const header = `Project memory about ${paths.filter((path) => matches.some((record) => record.paths.includes(path))).join(", ")}. These are dated notes from earlier work in ${target.repo}; check them against the current code before relying on them.`;
	const room = Math.floor((MEMORY_CUE_CHARS - header.length) / matches.length) - 1;
	const lines = matches.map((record) => {
		// The route, never an author (packet.ts memoryRoute).
		const route = ROUTES[record.client];
		const from = route
			? `, ${record.provenance === "agent_reported" ? "agent-reported " : ""}${route}`
			: "";
		const state =
			record.status === "candidate" || record.status === "approved" ? "saved" : record.status;
		const line = `- ${record.kind} (${state}, ${String(record.createdAt).slice(0, 10)}${from}): ${record.summary}${typeof record.detail === "string" ? ` Why: ${record.detail}` : ""}`;
		return line.length <= room
			? line
			: `${line.slice(0, Math.max(0, room - 60))}… (pharaoh_memory_expand ${record.id} v${record.version})`;
	});
	const shown = Object.fromEntries(
		[
			[session, [...seen, ...matches.map((record) => record.id)].slice(-MAX_SHOWN_RECORDS)],
			...Object.entries(cache.shown).filter(([key]) => key !== session),
		].slice(0, MAX_SHOWN_SESSIONS),
	);
	try {
		const saved = withListLock(stateDirectory, target.repo, () => {
			const current = anchoredMemory(stateDirectory, target.repo, binding, now);
			if (
				current?.revision !== cache.revision ||
				locked(current, memoryLockGeneration(stateDirectory, target.repo, binding))
			)
				return false;
			writeAnchoredMemory(
				stateDirectory,
				target.repo,
				binding,
				cache.records,
				shown,
				cache.fetchedAt,
				verdictOf(cache),
			);
			return true;
		});
		if (!saved || locked(cache, memoryLockGeneration(stateDirectory, target.repo, binding))) return;
	} catch {
		return;
	}
	return {
		hookSpecificOutput: {
			hookEventName: "PostToolUse",
			additionalContext: [header, ...lines].join("\n").slice(0, MEMORY_CUE_CHARS + 100),
		},
	};
}
