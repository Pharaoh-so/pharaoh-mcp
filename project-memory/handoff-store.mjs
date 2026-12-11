import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { privateMemoryPath } from "./bundle.mjs";
import { memoryClientRoot } from "./client-settings.mjs";
import { atomicWrite, REPO, withLocalStateLock } from "./local.mjs";

const DIGEST = /^[a-f0-9]{64}$/;
const OPAQUE_ID = /^[A-Za-z0-9_-]{32}$/;
const MAX_CHECKPOINT = 64 * 1024;
const MAX_ACTIVE_TASKS = 16;
const MAX_RETIRED_TASKS = 64;
const MAX_REVISIONS = 8;
const MAX_RECENT_EVENTS = 64;
const MAX_CATALOG = 12 * 1024 * 1024;
const CIPHER = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

function safeText(value, max) {
	return (
		typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0")
	);
}

function positiveId(value) {
	return Number.isSafeInteger(value) && value > 0;
}

function scopedId(value) {
	return positiveId(value) || safeText(value, 128);
}

function token(value, format) {
	return typeof value === "string" && format.test(value);
}

function opaqueId() {
	return randomBytes(24).toString("base64url");
}

// The caller supplies authority and checkout identity after the managed checks. Neither the native
// event nor mutable Git metadata is an authority source. Store only a hash of the scoped identity.
function scopeKeys(scope) {
	if (
		!token(scope?.localInstallation, DIGEST) ||
		!scopedId(scope.tenantId) ||
		!scopedId(scope.installationId) ||
		!scopedId(scope.githubRepoId) ||
		!positiveId(scope.repoAccessEpoch) ||
		!scopedId(scope.actorId) ||
		!token(scope.repo, REPO) ||
		!safeText(scope.branch, 1024) ||
		!safeText(scope.checkout, 4096)
	)
		throw new Error("Handoff scope could not be verified.");
	const authority = [
		scope.localInstallation,
		scope.tenantId,
		scope.installationId,
		scope.githubRepoId,
		scope.repoAccessEpoch,
		scope.actorId,
		scope.repo.toLowerCase(),
	];
	const key = (parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
	return {
		scopeDigest: key([...authority, scope.branch, scope.checkout]),
		groupDigest: key(["handoff-manifest-v1", ...authority]),
	};
}

function storePaths(scope, home, create = false) {
	const keys = scopeKeys(scope);
	if (!isAbsolute(home)) throw new Error("Handoff needs a private Project Memory home.");
	const memoryRoot = memoryClientRoot(home);
	const directory = join(memoryRoot, "handoff-v1");
	for (const parent of [dirname(memoryRoot), memoryRoot, directory]) {
		if (create) mkdirSync(parent, { mode: 0o700, recursive: true });
		privateMemoryPath(parent, true);
	}
	const name = `${scope.localInstallation}.json`;
	return {
		directory,
		name,
		...keys,
		catalog: join(directory, name),
		key: join(directory, `${scope.localInstallation}.key`),
	};
}

function privateBytes(path, limit) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			stat.mode & 0o077 ||
			stat.uid !== process.getuid?.() ||
			stat.size > limit
		)
			throw new Error("Handoff needs an owner-private state file.");
		const bytes = Buffer.alloc(stat.size + 1);
		if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size)
			throw new Error("Handoff state changed during read.");
		return bytes.subarray(0, stat.size);
	} finally {
		closeSync(fd);
	}
}

function readCatalog(paths) {
	let bytes;
	try {
		bytes = privateBytes(paths.catalog, MAX_CATALOG);
	} catch (error) {
		if (error.code === "ENOENT") return { version: 1, sequence: 0, tasks: [] };
		throw error;
	}
	const catalog = JSON.parse(bytes.toString("utf8"));
	if (
		catalog?.version !== 1 ||
		!Number.isSafeInteger(catalog.sequence) ||
		catalog.sequence < 0 ||
		(catalog.installationRef !== undefined && !token(catalog.installationRef, OPAQUE_ID)) ||
		!Array.isArray(catalog.tasks)
	)
		throw new Error("Invalid Handoff catalog.");
	return catalog;
}

function writeCatalog(paths, catalog) {
	const bytes = JSON.stringify(catalog);
	if (Buffer.byteLength(bytes) > MAX_CATALOG) return false;
	atomicWrite(paths.catalog, bytes);
	return true;
}

function readKey(paths, create) {
	try {
		const key = privateBytes(paths.key, 32);
		if (key.length !== 32) throw new Error("Invalid Handoff encryption key.");
		return key;
	} catch (error) {
		if (error.code !== "ENOENT" || !create) throw error;
		const key = randomBytes(32);
		atomicWrite(paths.key, key);
		return key;
	}
}

function revisionContext(task, revision) {
	return Buffer.from(
		JSON.stringify([
			"pharaoh/project-memory/handoff-v1",
			task.scope,
			task.id,
			revision.pin,
			revision.sequence,
			revision.sessionRef,
			revision.cursor,
		]),
	);
}

function sealPayload(key, context, plaintext) {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv(CIPHER, key, iv, { authTagLength: TAG_BYTES });
	cipher.setAAD(context);
	const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

function openPayload(key, context, sealed) {
	const bytes = Buffer.from(sealed, "base64url");
	const end = IV_BYTES + TAG_BYTES;
	const cipher = createDecipheriv(CIPHER, key, bytes.subarray(0, IV_BYTES), {
		authTagLength: TAG_BYTES,
	});
	cipher.setAAD(context);
	cipher.setAuthTag(bytes.subarray(IV_BYTES, end));
	return Buffer.concat([cipher.update(bytes.subarray(end)), cipher.final()]).toString("utf8");
}

function sealCheckpoint(key, task, revision, plaintext) {
	return sealPayload(key, revisionContext(task, revision), plaintext);
}

function openCheckpoint(key, task, revision) {
	return openPayload(key, revisionContext(task, revision), revision.sealed);
}

/** Drafts use the same installation key with a distinct, expiring scope. */
export function handoffDraftCipher(scope, { home = homedir(), create = false } = {}) {
	try {
		const paths = storePaths(scope, home, create);
		const key = create
			? withLocalStateLock(paths.directory, paths.name, () =>
					readKey(paths, !readCatalog(paths).sequence),
				)
			: readKey(paths);
		if (!key) return;
		const context = ({ binding, group, ref, expiresAt }) =>
			Buffer.from(
				JSON.stringify([
					"pharaoh/project-memory/handoff-draft-v1",
					paths.scopeDigest,
					binding,
					group,
					ref,
					expiresAt,
				]),
			);
		return {
			seal: (header, draft) => sealPayload(key, context(header), JSON.stringify(draft)),
			open(header, sealed) {
				if (header.expiresAt <= Date.now()) return;
				return JSON.parse(openPayload(key, context(header), sealed));
			},
		};
	} catch {
		// A busy catalog or unavailable installation key cannot release draft material.
	}
}

function scopedTasks(catalog, paths) {
	return catalog.tasks.filter((task) => task.scope === paths.scopeDigest);
}

function activeIds(tasks) {
	const ids = tasks.filter((task) => !task.retiredAt).map((task) => task.id);
	if (
		ids.length > MAX_ACTIVE_TASKS ||
		ids.some((id) => !token(id, OPAQUE_ID)) ||
		new Set(ids).size !== ids.length
	)
		throw new Error("Invalid Handoff task IDs.");
	return ids.sort();
}

function latest(tasks) {
	return tasks
		.filter((task) => !task.retiredAt)
		.sort((a, b) => {
			const order = b.revisions[0].sequence - a.revisions[0].sequence;
			if (order || a.id === b.id) return order;
			return a.id < b.id ? -1 : 1;
		})[0];
}

function selectTask(tasks, pin) {
	if (pin === undefined) {
		const task = latest(tasks);
		return task && { task, revision: task.revisions[0] };
	}
	for (const task of tasks) {
		const revision = task.revisions.find((candidate) => candidate.pin === pin);
		if (revision) return { task, revision };
	}
}

function receipt(status, task) {
	return { status, taskId: task.id, pin: task.revisions[0].pin };
}

function writerFor(task) {
	const writer = task.writer;
	if (writer === undefined) return { sessionRef: task.revisions[0].sessionRef };
	if (!token(writer?.sessionRef, DIGEST) || !token(writer.ref, OPAQUE_ID))
		throw new Error("Invalid Handoff writer binding.");
	return writer;
}

function openRevision(paths, task, revision) {
	return {
		...receipt("available", task),
		pin: revision.pin,
		cursor: revision.cursor,
		sessionRef: revision.sessionRef,
		checkpoint: JSON.parse(openCheckpoint(readKey(paths), task, revision)),
	};
}

function updateStore(scope, home, operation) {
	try {
		const paths = storePaths(scope, home, true);
		return (
			withLocalStateLock(paths.directory, paths.name, () =>
				operation(paths, readCatalog(paths)),
			) ?? {
				status: "busy",
			}
		);
	} catch {
		return { status: "invalidated" };
	}
}

function checkpointInput(input) {
	if (
		!token(input?.sessionRef, DIGEST) ||
		!Number.isSafeInteger(input.cursor) ||
		input.cursor < 0 ||
		(input.eventId !== undefined && !token(input.eventId, DIGEST)) ||
		(input.turnRef !== undefined && !token(input.turnRef, DIGEST)) ||
		(input.writerRef !== undefined && !token(input.writerRef, OPAQUE_ID)) ||
		(input.taskId === undefined
			? input.expectedPin !== undefined || input.writerRef !== undefined
			: !token(input.taskId, OPAQUE_ID) || !token(input.expectedPin, OPAQUE_ID)) ||
		!input.checkpoint ||
		typeof input.checkpoint !== "object" ||
		Array.isArray(input.checkpoint)
	)
		throw new Error("Invalid Handoff checkpoint.");
	return JSON.stringify(input.checkpoint);
}

function recordCursor(task, { cursor, eventId }) {
	task.observedCursor = cursor;
	if (eventId) task.events = [eventId, ...task.events].slice(0, MAX_RECENT_EVENTS);
}

function turnOwner(tasks, turnRef) {
	return turnRef && tasks.find((task) => task.turns?.includes(turnRef));
}

function recordTurn(task, turnRef, cardCursor) {
	if (!turnRef || task.turns?.includes(turnRef)) return;
	task.turns = [turnRef, ...(task.turns ?? [])].slice(0, MAX_RECENT_EVENTS);
	delete task.cardTurn;
	if (
		token(cardCursor?.fileRef, DIGEST) &&
		token(cardCursor.digest, DIGEST) &&
		Number.isSafeInteger(cardCursor.end) &&
		cardCursor.end > 0
	)
		task.cardTurn = {
			turnRef,
			cursor: { fileRef: cardCursor.fileRef, digest: cardCursor.digest, end: cardCursor.end },
		};
}

/** Admit a verified ordinary prompt to the exact task already owned by this writer. */
export function admitHandoff(
	scope,
	{ taskId, pin, sessionRef, writerRef, turnRef, cardCursor },
	{ home = homedir() } = {},
) {
	if (!token(turnRef, DIGEST)) return { status: "invalidated" };
	return updateStore(scope, home, (paths, catalog) => {
		const tasks = scopedTasks(catalog, paths);
		const task = tasks.find((candidate) => candidate.id === taskId);
		if (!task || task.retiredAt) return { status: "missing" };
		const writer = writerFor(task);
		const previous = turnOwner(tasks, turnRef);
		if (
			task.revisions[0].pin !== pin ||
			writer.sessionRef !== sessionRef ||
			writer.ref !== writerRef ||
			(previous && previous !== task)
		)
			return { status: "stale" };
		if (previous) return { status: "admitted" };
		recordTurn(task, turnRef, cardCursor);
		return writeCatalog(paths, catalog) ? { status: "admitted" } : { status: "limit" };
	});
}

function refreshCheckpoint(paths, catalog, task, input, checkpoint) {
	if (task.retiredAt) return { status: "retired" };
	const writer = writerFor(task);
	if (input.sessionRef !== writer.sessionRef || input.writerRef !== writer.ref)
		return { status: "stale" };
	if (input.eventId && task.events.includes(input.eventId)) return receipt("unchanged", task);
	const current = task.revisions[0];
	if (input.expectedPin !== current.pin || input.cursor < task.observedCursor)
		return { status: "stale" };
	const key = readKey(paths);
	if (openCheckpoint(key, task, current) === checkpoint) {
		if (input.cursor === task.observedCursor && input.eventId === undefined)
			return receipt("unchanged", task);
		recordCursor(task, input);
		recordTurn(task, input.turnRef, input.cardCursor);
		return writeCatalog(paths, catalog) ? receipt("unchanged", task) : { status: "limit" };
	}
	if (input.cursor === task.observedCursor) return { status: "stale" };
	return appendCheckpoint(paths, catalog, task, input, checkpoint, key);
}

function appendCheckpoint(paths, catalog, task, input, checkpoint, key) {
	const sequence = catalog.sequence + 1;
	if (!Number.isSafeInteger(sequence)) return { status: "limit" };
	const revision = {
		pin: opaqueId(),
		sequence,
		sessionRef: input.sessionRef,
		cursor: input.cursor,
	};
	revision.sealed = sealCheckpoint(key, task, revision, checkpoint);
	if (!catalog.installationRef) {
		catalog.installationRef = opaqueId();
		catalog.checkoutMirrors = true;
	}
	catalog.sequence = sequence;
	task.group = paths.groupDigest;
	task.revisions = [revision, ...task.revisions].slice(0, MAX_REVISIONS);
	recordCursor(task, input);
	recordTurn(task, input.turnRef, input.cardCursor);
	return writeCatalog(paths, catalog) ? receipt("saved", task) : { status: "limit" };
}

/** Persist an authored checkpoint or refresh its exact head. Replays retain the original ordering. */
export function saveHandoff(scope, input, { home = homedir() } = {}) {
	let checkpoint;
	try {
		checkpoint = checkpointInput(input);
		if (Buffer.byteLength(checkpoint) > MAX_CHECKPOINT) return { status: "limit" };
	} catch {
		return { status: "invalidated" };
	}
	return updateStore(scope, home, (paths, catalog) => {
		const tasks = scopedTasks(catalog, paths);
		const admitted = turnOwner(tasks, input.turnRef);
		if (admitted?.retiredAt) return { status: "retired" };
		if (input.taskId) {
			const task = tasks.find(({ id }) => id === input.taskId);
			return task && (!admitted || admitted === task)
				? refreshCheckpoint(paths, catalog, task, input, checkpoint)
				: { status: "missing" };
		}
		const origin = input.eventId && `${input.sessionRef}:${input.eventId}`;
		const replay = origin && tasks.find((task) => task.origin === origin);
		if (replay) return replay.retiredAt ? { status: "retired" } : receipt("unchanged", replay);
		if (admitted) return { status: "stale" };
		// Only heads this scope can retire use its slots. writeCatalog bounds all scopes by bytes.
		if (tasks.filter((item) => !item.retiredAt).length >= MAX_ACTIVE_TASKS)
			return { status: "limit" };
		const task = { id: opaqueId(), scope: paths.scopeDigest, origin, revisions: [], events: [] };
		catalog.tasks.push(task);
		return appendCheckpoint(
			paths,
			catalog,
			task,
			input,
			checkpoint,
			readKey(paths, !catalog.sequence),
		);
	});
}

/** Return only count and the selected revision pin. Checkpoint contents stay sealed. */
export function describeHandoff(scope, { pin, home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		const tasks = scopedTasks(readCatalog(paths), paths);
		const count = tasks.filter((task) => !task.retiredAt).length;
		const match = selectTask(tasks, pin);
		if (!match) return { status: "missing", count };
		if (match.task.retiredAt) return { status: "retired", count };
		return { status: "available", count, pin: match.revision.pin };
	} catch (error) {
		return { status: error.code === "ENOENT" ? "missing" : "invalidated", count: 0 };
	}
}

/** List only opaque IDs for deduplicating this exact local checkout with an authorized mirror. */
export function localHandoffTaskIds(scope, { home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		return activeIds(scopedTasks(readCatalog(paths), paths));
	} catch {
		return [];
	}
}

function scopedManifest(paths, catalog) {
	const tasks = scopedTasks(catalog, paths).filter((task) => task.group === paths.groupDigest);
	if (
		!catalog.installationRef ||
		!positiveId(catalog.sequence) ||
		(!tasks.length && !catalog.pendingRetirements?.[paths.scopeDigest])
	)
		return;
	// Only the verified checkout and branch contribute. The server unions IDs across opaque refs.
	const installationRef = createHash("sha256")
		.update(JSON.stringify([catalog.installationRef, paths.scopeDigest]))
		.digest()
		.subarray(0, 24)
		.toString("base64url");
	return { installationRef, sequence: catalog.sequence, taskIds: activeIds(tasks) };
}

export function handoffManifest(scope, { home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		return scopedManifest(paths, readCatalog(paths));
	} catch {
		// An unsafe catalog must not replace a mirrored manifest.
	}
}

/** Clear a pre-checkout aggregate with an empty manifest before using its hosted totals. */
export function legacyHandoffManifest(scope, { home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		const catalog = readCatalog(paths);
		if (
			catalog.checkoutMirrors === true ||
			!catalog.installationRef ||
			catalog.legacyMirrors?.[paths.groupDigest] ||
			!catalog.tasks.some((task) => task.group === paths.groupDigest)
		)
			return;
		return {
			installationRef: catalog.installationRef,
			sequence: catalog.sequence + 1,
			taskIds: [],
		};
	} catch {
		// An unsafe catalog cannot authorize cleanup or contribute to hosted counts.
	}
}

export function acknowledgeLegacyHandoffManifest(scope, manifest, { home = homedir() } = {}) {
	return updateStore(scope, home, (paths, catalog) => {
		if (manifest.installationRef !== catalog.installationRef || manifest.taskIds.length)
			return false;
		catalog.legacyMirrors ??= {};
		catalog.legacyMirrors[paths.groupDigest] = true;
		return writeCatalog(paths, catalog);
	});
}

/** Remember only the ack for the exact scope that published the retirement. */
export function acknowledgeHandoffManifest(scope, manifest, { home = homedir() } = {}) {
	return updateStore(scope, home, (paths, catalog) => {
		const pending = catalog.pendingRetirements?.[paths.scopeDigest];
		const current = scopedManifest(paths, catalog);
		if (
			pending &&
			current?.installationRef === manifest.installationRef &&
			pending.sequence <= manifest.sequence
		) {
			delete catalog.pendingRetirements[paths.scopeDigest];
			return writeCatalog(paths, catalog);
		}
		return true;
	});
}

export function handoffRetirementPending(scope, { home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		return Object.values(readCatalog(paths).pendingRetirements ?? {}).some(
			(entry) => entry.group === paths.groupDigest,
		);
	} catch (error) {
		return error.code !== "ENOENT";
	}
}

/** Open the selected revision after the managed caller verifies recipient authority and plan. */
export function openHandoff(scope, { pin, home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		const match = selectTask(scopedTasks(readCatalog(paths), paths), pin);
		if (!match) return { status: "missing" };
		if (match.task.retiredAt) return { status: "retired" };
		try {
			return openRevision(paths, match.task, match.revision);
		} catch {
			return { status: "invalidated" };
		}
	} catch (error) {
		return { status: error.code === "ENOENT" ? "missing" : "invalidated" };
	}
}

/** Load the bound sender's current task for an eligible native refresh, never another session's. */
export function activeHandoffTask(
	scope,
	sessionRef,
	{ home = homedir(), taskId, turnRef, goalRef } = {},
) {
	if (!token(sessionRef, DIGEST)) return;
	try {
		const paths = storePaths(scope, home);
		const tasks = scopedTasks(readCatalog(paths), paths).filter(
			(item) =>
				!item.retiredAt &&
				(!taskId || item.id === taskId) &&
				(!turnRef || item.turns?.includes(turnRef)) &&
				writerFor(item).sessionRef === sessionRef,
		);
		const candidates = goalRef ? tasks : [latest(tasks)].filter(Boolean);
		for (const task of candidates) {
			const opened = openRevision(paths, task, task.revisions[0]);
			if (!goalRef || (opened.checkpoint.automatic && opened.checkpoint.goalRef === goalRef))
				return {
					...opened,
					sessionRef,
					cursor: task.observedCursor,
					writerRef: writerFor(task).ref,
					cardCursor: task.cardTurn?.turnRef === turnRef ? task.cardTurn?.cursor : undefined,
				};
		}
	} catch {
		// An automatic refresh cannot recover an unavailable or invalidated checkpoint.
	}
}

/** Bind a verified Premium receiver to the exact head selected by ordinary, unpinned resume. */
export function continueHandoff(
	scope,
	{ pin, sessionRef, turnRef, cardCursor },
	{ home = homedir() } = {},
) {
	if (
		!token(pin, OPAQUE_ID) ||
		!token(sessionRef, DIGEST) ||
		(turnRef !== undefined && !token(turnRef, DIGEST))
	)
		return { status: "invalidated" };
	return updateStore(scope, home, (paths, catalog) => {
		const tasks = scopedTasks(catalog, paths);
		const match = selectTask(tasks, pin);
		if (!match) return { status: "missing" };
		const { task, revision } = match;
		if (task.retiredAt) return { status: "retired" };
		const admitted = turnOwner(tasks, turnRef);
		if ((admitted && admitted !== task) || task !== latest(tasks) || revision !== task.revisions[0])
			return { status: "stale" };
		const writer = writerFor(task);
		const writerRef = (writer.sessionRef === sessionRef && writer.ref) || opaqueId();
		if (writer.ref === writerRef && (!turnRef || admitted))
			return { ...receipt("continued", task), writerRef };
		recordTurn(task, turnRef, cardCursor);
		task.writer = { sessionRef, ref: writerRef };
		return writeCatalog(paths, catalog)
			? { ...receipt("continued", task), writerRef }
			: { status: "limit" };
	});
}

/** Tombstone the exact task atomically. Retained pins record retirement without keeping payloads. */
export function retireHandoff(scope, taskId, { home = homedir() } = {}) {
	if (!token(taskId, OPAQUE_ID)) return { status: "missing" };
	return updateStore(scope, home, (paths, catalog) => {
		const tasks = scopedTasks(catalog, paths);
		const task = tasks.find(({ id }) => id === taskId) ?? selectTask(tasks, taskId)?.task;
		if (!task) return { status: "missing" };
		if (task.retiredAt) return { status: "retired" };
		const sequence = catalog.sequence + 1;
		if (!Number.isSafeInteger(sequence)) return { status: "limit" };
		catalog.sequence = sequence;
		catalog.pendingRetirements ??= {};
		catalog.pendingRetirements[paths.scopeDigest] = { group: paths.groupDigest, sequence };
		task.retiredAt = sequence;
		task.revisions = task.revisions.map(({ pin, sessionRef }) => ({ pin, sessionRef }));
		task.events = [];
		delete task.writer;
		delete task.cardTurn;
		const retired = catalog.tasks
			.filter((item) => item.retiredAt)
			.sort((a, b) => b.retiredAt - a.retiredAt);
		const expired = new Set(retired.slice(MAX_RETIRED_TASKS));
		catalog.tasks = catalog.tasks.filter((item) => !expired.has(item));
		return writeCatalog(paths, catalog) ? { status: "retired" } : { status: "limit" };
	});
}
