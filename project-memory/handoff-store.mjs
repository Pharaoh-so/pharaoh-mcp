import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { privateMemoryPath } from "./bundle.mjs";
import { memoryClientRoot } from "./client-settings.mjs";
import { encodePortableBrief } from "./handoff-portable.mjs";
import { atomicWrite, REPO, withLocalStateLock } from "./local.mjs";

const DIGEST = /^[a-f0-9]{64}$/;
const OPAQUE_ID = /^[A-Za-z0-9_-]{32}$/;
const MAX_CHECKPOINT = 64 * 1024;
const MAX_ACTIVE_TASKS = 16;
const MAX_PENDING_EDITS = 2048;
const MAX_RETIRED_TASKS = 64;
const MAX_IMPORT_RESERVATIONS = 128;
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

function installationPaths(installation, home, create = false) {
	if (!token(installation, DIGEST)) throw new Error("Invalid Handoff installation.");
	if (!isAbsolute(home)) throw new Error("Handoff needs a private Project Memory home.");
	const memoryRoot = memoryClientRoot(home);
	const directory = join(memoryRoot, "handoff-v1");
	for (const parent of [dirname(memoryRoot), memoryRoot, directory]) {
		if (create) mkdirSync(parent, { mode: 0o700, recursive: true });
		privateMemoryPath(parent, true);
	}
	const name = `${installation}.json`;
	return {
		directory,
		name,
		catalog: join(directory, name),
		key: join(directory, `${installation}.key`),
	};
}

function storePaths(scope, home, create = false) {
	const keys = scopeKeys(scope);
	return { ...installationPaths(scope.localInstallation, home, create), ...keys };
}

function checkoutGroup(installation, checkout) {
	return createHash("sha256")
		.update(JSON.stringify([installation, checkout]))
		.digest("hex");
}

// Existing undated no-ops get one maximum native approval window. New admissions
// use the sealed draft's earlier deadline. An unresolved edit is never a no-op.
const LEGACY_APPROVAL_MS = 30 * 60_000;
// A pair of SHA-256 digests takes 129 bytes in hex but just 86 in base64url.
// That pays for the deadline even if the original catalog filled the last byte.
function compactLegacyKey(key) {
	if (!/^[a-f0-9]{64}:[a-f0-9]{64}$/.test(key)) return key;
	return Buffer.from(key.replace(":", ""), "hex").toString("base64url");
}

function pruneNoChanges(catalog, revokedCheckout) {
	const now = Date.now();
	let changed = false;
	for (const [key, proof] of Object.entries(catalog.noChange ?? {})) {
		if (proof === true) {
			const compact = compactLegacyKey(key);
			if (compact !== key) delete catalog.noChange[key];
			catalog.noChange[compact] = { expiresAt: now + LEGACY_APPROVAL_MS };
			changed = true;
		} else if (
			proof.expiresAt <= now ||
			(revokedCheckout !== undefined && proof.checkout === revokedCheckout)
		) {
			delete catalog.noChange[key];
			changed = true;
		}
	}
	return changed;
}

/** Consent revocation discards pending admissions for this installation's exact checkout. */
export function discardHandoffReservations(installation, checkout, home) {
	try {
		const paths = installationPaths(installation, home);
		const group = checkoutGroup(installation, checkout);
		return withLocalStateLock(paths.directory, paths.name, () => {
			const catalog = readCatalog(paths);
			const pruned = pruneNoChanges(catalog, group);
			if (!catalog.reservations?.some((row) => row.checkout === group))
				return !pruned || writeCatalog(paths, catalog);
			catalog.reservations = catalog.reservations.filter((row) => row.checkout !== group);
			return writeCatalog(paths, catalog);
		});
	} catch (error) {
		return error.code === "ENOENT";
	}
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
		if (error.code === "ENOENT") return { version: 2, sequence: 0, tasks: [] };
		throw error;
	}
	const catalog = JSON.parse(bytes.toString("utf8"));
	if (
		![1, 2].includes(catalog?.version) ||
		!Number.isSafeInteger(catalog.sequence) ||
		catalog.sequence < 0 ||
		(catalog.installationRef !== undefined && !token(catalog.installationRef, OPAQUE_ID)) ||
		!Array.isArray(catalog.tasks)
	)
		throw new Error("Invalid Handoff catalog.");
	if (catalog.version === 1) {
		for (const task of catalog.tasks)
			if (!task.retiredAt && !isImport(task)) task.legacyWriter = true;
	}
	return catalog;
}

function writeCatalog(paths, catalog, protect = true) {
	pruneNoChanges(catalog);
	if (catalog.version === 1) {
		if (protect) catalog.version = 2;
		else for (const task of catalog.tasks) delete task.legacyWriter;
	}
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
			? withLocalStateLock(paths.directory, paths.name, () => {
					const catalog = readCatalog(paths);
					const key = readKey(paths, !catalog.sequence);
					if (!catalog.sequence || catalog.version === 1) {
						if (!writeCatalog(paths, catalog)) throw new Error("Handoff catalog is full.");
					}
					return key;
				})
			: readKey(paths);
		// readKey returns a key or throws. Only the lock can decline the operation.
		if (key === undefined) return null;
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
		// Invalid storage or key material cannot be retried as lock contention.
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
	const key = readKey(paths);
	const checkpoint = JSON.parse(openCheckpoint(key, task, revision));
	if (isImport(task))
		checkpoint.imported = JSON.parse(openPayload(key, importContext(task), task.imported));
	return {
		...receipt("available", task),
		pin: revision.pin,
		cursor: revision.cursor,
		currentPin: task.revisions[0].pin,
		legacyWriter: task.legacyWriter,
		writerSession: writerFor(task).sessionRef,
		writerRef: writerFor(task).ref,
		sessionRef: revision.sessionRef,
		checkpoint,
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
		(input.receiptId !== undefined && !token(input.receiptId, DIGEST)) ||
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
	// Imported facts belong to the task. A native refresh can neither replace nor create them.
	const { imported: _source, ...checkpoint } = input.checkpoint;
	return JSON.stringify(checkpoint);
}

function isImport(task) {
	return task.origin?.startsWith("import:") === true;
}

function importContext(task) {
	return Buffer.from(
		JSON.stringify(["pharaoh/handoff/import-v1", task.scope, task.id, task.origin]),
	);
}

/** Persist a verified portable brief and the independently captured destination evidence together. */
export function importHandoff(
	scope,
	{ brief, baseline, digest, expiresAt },
	{ home = homedir() } = {},
) {
	return updateStore(scope, home, (paths, catalog) => {
		const now = Date.now();
		// The hosted verifier bounds the receipt lifetime. This clock only checks local expiry.
		if (!Number.isSafeInteger(expiresAt)) return { status: "invalidated" };
		if (expiresAt <= now) return { status: "expired" };
		const bytes = encodePortableBrief(brief);
		const { salt: _salt, ...approved } = JSON.parse(bytes.toString("utf8"));
		if (
			!token(digest, DIGEST) ||
			createHash("sha256").update(bytes).digest("hex") !== digest ||
			approved.repo.toLowerCase() !== scope.repo.toLowerCase() ||
			approved.githubRepoId !== scope.githubRepoId ||
			approved.branch !== scope.branch ||
			baseline?.version !== 1 ||
			baseline.worktreeId !== scope.checkout ||
			baseline.branch !== scope.branch ||
			baseline.head !== approved.head ||
			!Array.isArray(baseline.dirty) ||
			!Array.isArray(baseline.gaps) ||
			baseline.gaps.includes("worktree-changed")
		)
			return { status: "invalidated" };
		const checkpoint = JSON.stringify({ baseline });
		if (Buffer.byteLength(checkpoint) > MAX_CHECKPOINT) return { status: "limit" };

		const sessionRef = createHash("sha256")
			.update(JSON.stringify(["handoff-import-v1", paths.scopeDigest, digest]))
			.digest("hex");
		const origin = `import:${sessionRef}`;
		catalog.importReservations ??= {};
		const reservations = catalog.importReservations;
		for (const [ref, expiry] of Object.entries(reservations))
			if (expiry <= now) delete reservations[ref];
		const tasks = scopedTasks(catalog, paths);
		const replay = tasks.find((task) => task.origin === origin);
		const reserved = reservations[sessionRef];
		if (!reserved && Object.keys(reservations).length >= MAX_IMPORT_RESERVATIONS)
			return { status: "limit" };
		reservations[sessionRef] = Math.max(reserved ?? 0, expiresAt);
		if (replay || reserved) {
			if (reserved !== reservations[sessionRef] && !writeCatalog(paths, catalog))
				return { status: "limit" };
			return replay && !replay.retiredAt ? receipt("unchanged", replay) : { status: "retired" };
		}
		if (tasks.filter((item) => !item.retiredAt).length >= MAX_ACTIVE_TASKS)
			return { status: "limit" };
		const key = readKey(paths, !catalog.sequence);
		const task = { id: opaqueId(), scope: paths.scopeDigest, origin, revisions: [], events: [] };
		task.imported = sealPayload(key, importContext(task), JSON.stringify(approved));
		catalog.tasks.push(task);
		if (Date.now() >= expiresAt) return { status: "expired" };
		return appendCheckpoint(
			paths,
			catalog,
			task,
			{ sessionRef, cursor: 0, eventId: sessionRef },
			checkpoint,
			key,
		);
	});
}

function recordCursor(task, { cursor, eventId }) {
	task.observedCursor = cursor;
	if (eventId) task.events = [eventId, ...task.events].slice(0, MAX_RECENT_EVENTS);
}

function turnOwner(tasks, turnRef) {
	return (
		turnRef &&
		tasks.find(
			(task) => task.turns?.includes(turnRef) || Object.hasOwn(task.turnBindings ?? {}, turnRef),
		)
	);
}

function recordTurn(task, turnRef, cardCursor) {
	if (!turnRef) return;
	task.turnBindings ??= {};
	task.turnBindings[turnRef] = writerFor(task).ref ?? null;
	if (task.turns?.includes(turnRef)) return;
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
			(isImport(task) && !task.writer) ||
			task.revisions[0].pin !== pin ||
			writer.sessionRef !== sessionRef ||
			writer.ref !== writerRef ||
			(previous && previous !== task)
		)
			return { status: "stale" };
		if (previous)
			return {
				status:
					task.turns?.includes(turnRef) &&
					(task.turnBindings?.[turnRef] ?? undefined) === writer.ref
						? "admitted"
						: "stale",
			};
		recordTurn(task, turnRef, cardCursor);
		return writeCatalog(paths, catalog) ? { status: "admitted" } : { status: "limit" };
	});
}

function recordEditReceipt(task, input, pin) {
	if (!input.receiptId) return;
	task.receipts ??= {};
	task.receipts[input.receiptId] = {
		pin,
		grantRef: input.grantRef,
		sessionRef: input.sessionRef,
		turnRef: input.turnRef,
		writerRef: input.writerRef,
	};
}

/** An interrupted quota acknowledgment can confirm only the original committed edit. */
export function committedHandoffEdit(
	scope,
	id,
	sessionRef,
	turnRef,
	{ home = homedir(), grantRef } = {},
) {
	if (!token(id, DIGEST)) return;
	try {
		const paths = storePaths(scope, home);
		for (const task of scopedTasks(readCatalog(paths), paths)) {
			const committed = task.receipts?.[id];
			if (
				task.retiredAt ||
				!committed ||
				committed.turnRef !== turnRef ||
				committed.grantRef !== grantRef ||
				committed.sessionRef !== sessionRef
			)
				continue;
			const writer = writerFor(task);
			if (writer.ref === committed.writerRef && writer.sessionRef === sessionRef)
				return { ...receipt("unchanged", task), committedPin: committed.pin };
		}
	} catch {
		// An unavailable receipt cannot acknowledge a save.
	}
}

function refreshCheckpoint(paths, catalog, task, input, checkpoint) {
	if (task.retiredAt) return { status: "retired" };
	if (task.legacyWriter || (isImport(task) && !task.writer)) return { status: "stale" };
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
		recordEditReceipt(task, input, current.pin);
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
	recordEditReceipt(task, input, revision.pin);
	recordCursor(task, input);
	recordTurn(task, input.turnRef, input.cardCursor);
	return writeCatalog(paths, catalog) ? receipt("saved", task) : { status: "limit" };
}

function draftAuthority(tasks, reservations, { expected, sessionRef, turnRef, origin, grantRef }) {
	if (
		reservations?.some(
			(row) => row.origin === origin && row.sessionRef === sessionRef && row.grantRef !== grantRef,
		)
	)
		return false;
	const admitted = turnOwner(tasks, turnRef);
	if (!expected)
		return !admitted && !tasks.some((task) => task.origin === `${sessionRef}:${origin}`);
	const task = tasks.find((task) => task.id === expected.taskId);
	if (!task || task.retiredAt || task.legacyWriter || (isImport(task) && !task.writer))
		return false;
	const writer = writerFor(task);
	return (
		task.revisions[0].pin === expected.pin &&
		writer.ref === expected.writerRef &&
		writer.sessionRef === sessionRef &&
		(!admitted ||
			(admitted === task &&
				task.turns?.includes(turnRef) &&
				(task.turnBindings?.[turnRef] ?? undefined) === writer.ref))
	);
}

// A former writer repeating its own objective must not create a second task.
function transferredObjective(paths, tasks, sessionRef, goalRef) {
	if (!token(goalRef, DIGEST)) return false;
	return tasks.some((task) => {
		if (
			task.retiredAt ||
			!task.writer ||
			task.writer.sessionRef === sessionRef ||
			!(
				task.previousSessions?.includes(sessionRef) ||
				task.writer.previousSession === sessionRef ||
				task.revisions.some((revision) => revision.sessionRef === sessionRef)
			)
		)
			return false;
		const checkpoint = openRevision(paths, task, task.revisions[0]).checkpoint;
		return checkpoint.automatic && checkpoint.goalRef === goalRef;
	});
}

/** Hold the writer check through installation of the receiver's sealed draft. */
export function initializeHandoffDraft(scope, authority, install, { home = homedir() } = {}) {
	return updateStore(scope, home, (paths, catalog) => {
		const tasks = scopedTasks(catalog, paths);
		if (
			!authority.expected &&
			transferredObjective(paths, tasks, authority.sessionRef, authority.goalRef)
		)
			return { status: "assigned" };
		if (
			!draftAuthority(
				tasks,
				catalog.reservations?.filter((row) => row.scope === paths.scopeDigest),
				authority,
			)
		)
			return false;
		const task = authority.expected && tasks.find((item) => item.id === authority.expected.taskId);
		if (task) recordTurn(task, authority.turnRef);
		readKey(paths, !catalog.sequence);
		if ((task || !catalog.sequence || catalog.version === 1) && !writeCatalog(paths, catalog))
			return false;
		return install();
	});
}

/** Serialize native edit admission with both checkpoint updates and writer transfer. */
export function reserveHandoffEdit(
	scope,
	{ id, origin, sessionRef, turnRef, expected, client, grantRef, expiresAt },
	{ home = homedir() } = {},
) {
	if (![id, origin, sessionRef, turnRef].every((value) => token(value, DIGEST)))
		return { status: "invalidated" };
	return updateStore(scope, home, (paths, catalog) => {
		if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()))
			return { status: "stale" };
		// Save the migration before any early return, including a replay or a
		// reservation that still cannot fit. A retry must see the same deadline.
		if (pruneNoChanges(catalog) && !writeCatalog(paths, catalog)) return { status: "limit" };
		const tasks = scopedTasks(catalog, paths);
		if (
			!draftAuthority(
				tasks,
				catalog.reservations?.filter((row) => row.scope === paths.scopeDigest),
				{
					expected,
					sessionRef,
					turnRef,
					origin,
					grantRef,
				},
			)
		)
			return { status: "stale" };
		catalog.reservations ??= [];
		const rows = catalog.reservations;
		const key = `${paths.scopeDigest}:${id}`;
		if (
			Object.hasOwn(catalog.noChange ?? {}, key) ||
			Object.hasOwn(catalog.noChange ?? {}, compactLegacyKey(key)) ||
			tasks.some((task) => Object.hasOwn(task.receipts ?? {}, id))
		)
			return { status: "completed" };
		const existing = rows.find((row) => row.scope === paths.scopeDigest && row.id === id);
		if (existing) {
			const same =
				existing.origin === origin &&
				existing.sessionRef === sessionRef &&
				existing.turnRef === turnRef &&
				existing.grantRef === grantRef &&
				existing.taskId === expected?.taskId &&
				existing.writerRef === expected?.writerRef;
			return { status: same ? "admitted" : "stale" };
		}
		if (rows.length >= MAX_PENDING_EDITS) return { status: "limit" };
		rows.push({
			id,
			client,
			expiresAt,
			grantRef,
			scope: paths.scopeDigest,
			checkout: checkoutGroup(scope.localInstallation, scope.checkout),
			origin,
			sessionRef,
			turnRef,
			taskId: expected?.taskId,
			writerRef: expected?.writerRef,
		});
		return writeCatalog(paths, catalog) ? { status: "admitted" } : { status: "limit" };
	});
}

/** A verified no-change callback settles just the reservation from its original grant. */
export function settleHandoffEdit(
	scope,
	{ id, sessionRef, turnRef, grantRef, writerRef },
	{ home = homedir() } = {},
) {
	return updateStore(scope, home, (paths, catalog) => {
		const row = catalog.reservations?.find(
			(row) => row.scope === paths.scopeDigest && row.id === id,
		);
		if (
			!row ||
			row.expiresAt <= Date.now() ||
			row.sessionRef !== sessionRef ||
			row.turnRef !== turnRef ||
			row.grantRef !== grantRef ||
			row.writerRef !== writerRef
		)
			return { status: "stale" };
		catalog.reservations = catalog.reservations.filter((item) => item !== row);
		catalog.noChange ??= {};
		catalog.noChange[`${paths.scopeDigest}:${id}`] = {
			checkout: row.checkout,
			expiresAt: row.expiresAt ?? Date.now() + LEGACY_APPROVAL_MS,
		};
		return writeCatalog(paths, catalog) ? { status: "settled" } : { status: "limit" };
	});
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
		const reservation =
			input.receiptId &&
			catalog.reservations?.find(
				(row) => row.id === input.receiptId && row.scope === paths.scopeDigest,
			);
		if (input.receiptId) {
			if (!reservation) {
				const committed = tasks.find((task) => Object.hasOwn(task.receipts ?? {}, input.receiptId));
				if (
					committed &&
					!committed.retiredAt &&
					committed.receipts[input.receiptId].turnRef === input.turnRef &&
					committed.receipts[input.receiptId].grantRef === input.grantRef &&
					committed.receipts[input.receiptId].writerRef === input.writerRef &&
					writerFor(committed).sessionRef === input.sessionRef &&
					writerFor(committed).ref === input.writerRef &&
					committed.receipts[input.receiptId].pin === committed.revisions[0].pin
				)
					return receipt("unchanged", committed);
				return { status: "stale" };
			}
			if (
				reservation.sessionRef !== input.sessionRef ||
				reservation.turnRef !== input.turnRef ||
				reservation.grantRef !== input.grantRef ||
				reservation.taskId !== input.taskId ||
				reservation.writerRef !== input.writerRef
			)
				return { status: "stale" };
			catalog.reservations = catalog.reservations.filter((row) => row !== reservation);
		}
		const admitted = turnOwner(tasks, input.turnRef);
		if (admitted?.retiredAt) return { status: "retired" };
		if (
			input.taskId &&
			admitted &&
			(admitted.turnBindings?.[input.turnRef] ?? undefined) !== input.writerRef
		)
			return { status: "stale" };
		if (input.taskId) {
			const task = tasks.find(({ id }) => id === input.taskId);
			return task && (!admitted || admitted === task)
				? refreshCheckpoint(paths, catalog, task, input, checkpoint)
				: { status: "missing" };
		}
		const origin = input.eventId && `${input.sessionRef}:${input.eventId}`;
		const replay = origin && tasks.find((task) => task.origin === origin);
		if (replay) {
			if (replay.retiredAt) return { status: "retired" };
			const writer = writerFor(replay);
			return writer.sessionRef === input.sessionRef && writer.ref === input.writerRef
				? receipt("unchanged", replay)
				: { status: "stale" };
		}
		if (
			admitted ||
			(input.receiptId &&
				transferredObjective(paths, tasks, input.sessionRef, input.checkpoint.goalRef))
		)
			return { status: "stale" };
		// Only heads this scope can retire use its slots. writeCatalog bounds all scopes by bytes.
		if (tasks.filter((item) => !item.retiredAt).length >= MAX_ACTIVE_TASKS)
			return { status: "limit" };
		const task = { id: opaqueId(), scope: paths.scopeDigest, origin, revisions: [], events: [] };
		catalog.tasks.push(task);
		if (reservation)
			for (const row of catalog.reservations) {
				if (
					row.scope === paths.scopeDigest &&
					row.origin === reservation.origin &&
					row.turnRef === reservation.turnRef
				)
					row.taskId = task.id;
			}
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
		return writeCatalog(paths, catalog, false);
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
			return writeCatalog(paths, catalog, false);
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
				(!isImport(item) || item.writer) &&
				(!taskId || item.id === taskId) &&
				(!turnRef || item.turns?.includes(turnRef)) &&
				writerFor(item).sessionRef === sessionRef,
		);
		const newest = latest(tasks);
		const selected = tasks.find((task) => task.writer?.selectedAt >= newest.revisions[0].sequence);
		const candidates = goalRef ? tasks : [selected ?? newest].filter(Boolean);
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

function openLegacyDraft(scope, home, envelope) {
	if (
		!envelope ||
		envelope.group !== checkoutGroup(scope.localInstallation, scope.checkout) ||
		!token(envelope.binding, DIGEST) ||
		!token(envelope.ref, DIGEST) ||
		!Number.isSafeInteger(envelope.expiresAt) ||
		typeof envelope.sealed !== "string"
	)
		return;
	try {
		return handoffDraftCipher(scope, { home })?.open(envelope, envelope.sealed);
	} catch {
		// An invalid legacy envelope cannot certify a writer transfer.
	}
}

function settledLegacyDraft(paths, task, draft) {
	const revision = task.revisions[0];
	const { sessionRef: sender, ref } = writerFor(task);
	if (
		!draft ||
		draft.expected?.taskId !== task.id ||
		draft.expected.pin !== revision.pin ||
		(draft.expected.writerRef !== undefined && draft.expected.writerRef !== ref) ||
		revision.sessionRef !== sender ||
		!token(draft.origin, DIGEST) ||
		draft.edits?.length !== 0 ||
		draft.archived?.length ||
		!draft.completed?.length ||
		new Set(draft.completed).size !== draft.completed.length
	)
		return false;
	const checkpoint = openRevision(paths, task, revision).checkpoint;
	if (!checkpoint.automatic || !checkpoint.observedChanges?.length) return false;
	const firstSave =
		!task.writer &&
		task.origin === `${sender}:${draft.origin}` &&
		task.events.includes(draft.origin);
	const verified = draft.completed.filter((call) =>
		["codex", "claude-code"].some((client) =>
			task.events.includes(
				createHash("sha256")
					.update(JSON.stringify([client, sender, call, "PostToolUse"]))
					.digest("hex"),
			),
		),
	);
	if (verified.length === draft.completed.length) return true;
	// The first save records the origin instead of the callback ID. Every later call
	// needs its own post event. Legacy pin advancement could mark unposted calls completed.
	const creation = task.revisions.at(-1);
	if (
		!firstSave ||
		creation?.cursor !== 0 ||
		verified.includes(draft.completed[0]) ||
		verified.length + 1 !== draft.completed.length
	)
		return false;
	const initial = openRevision(paths, task, creation).checkpoint;
	return initial.automatic && initial.observedChanges?.length > 0;
}

function recordLegacySettlement(task, draft) {
	task.legacySettlement = {
		pin: task.revisions[0].pin,
		sessionRef: writerFor(task).sessionRef,
		origin: draft.origin,
		calls: draft.completed.length,
	};
	delete task.legacyWriter;
}

/** Retain positive proof before the upgraded sender starts a different objective. */
export function reconcileLegacyHandoff(scope, sessionRef, envelope, { home = homedir() } = {}) {
	if (!envelope) return;
	return updateStore(scope, home, (paths, catalog) => {
		const draft = openLegacyDraft(scope, home, envelope);
		if (!draft?.expected) return { status: "unresolved" };
		const task = scopedTasks(catalog, paths).find((task) => task.id === draft.expected.taskId);
		if (
			!task?.legacyWriter ||
			task.retiredAt ||
			writerFor(task).sessionRef !== sessionRef ||
			!settledLegacyDraft(paths, task, draft)
		)
			return { status: "unresolved" };
		recordLegacySettlement(task, draft);
		return writeCatalog(paths, catalog)
			? { status: "settled", legacySettled: true }
			: { status: "limit" };
	});
}

/** Bind an ordinary latest task, or an explicitly pinned import after its native privacy check. */
export function continueHandoff(
	scope,
	{
		pin,
		sessionRef,
		turnRef,
		cardCursor,
		claimImport,
		observed,
		explicit,
		handbackRef,
		legacyEnvelope,
		installDraft,
	},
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
		if ((admitted && admitted !== task) || revision !== task.revisions[0])
			return { status: "stale" };
		if (isImport(task)) {
			if (!turnRef || claimImport?.(Boolean(task.writer)) !== true) return { status: "stale" };
		} else if (claimImport || (!explicit && task !== latest(tasks))) return { status: "stale" };
		const writer = writerFor(task);
		const prepared = (writerRef) =>
			!installDraft || installDraft({ taskId: task.id, pin, writerRef }) === true;
		const handbackPin = writer.handbackPin ?? writer.claimedPin;
		const priorClaim = turnRef && tasks.find((item) => Object.hasOwn(item.claims ?? {}, turnRef));
		if (priorClaim) {
			const previous = priorClaim.claims[turnRef];
			if (
				priorClaim !== task ||
				previous.pin !== pin ||
				previous.writerRef !== writer.ref ||
				writer.sessionRef !== sessionRef
			)
				return { status: "stale" };
			if (!prepared(writer.ref)) return { status: "busy" };
			return {
				...receipt("continued", task),
				writerRef: writer.ref,
				handbackRef: handbackPin === pin ? writer.handbackRef : undefined,
			};
		}
		if (admitted && !task.turns?.includes(turnRef)) return { status: "stale" };
		if ((observed && observed.taskId !== task.id) || observed?.writerRef !== writer.ref)
			return { status: "stale" };
		let legacySettled = false;
		if (task.legacyWriter) {
			const legacyDraft = openLegacyDraft(scope, home, legacyEnvelope);
			if (!settledLegacyDraft(paths, task, legacyDraft)) return { status: "unresolved" };
			recordLegacySettlement(task, legacyDraft);
			legacySettled = true;
		}
		const pending = catalog.reservations?.find((row) => row.taskId === task.id);
		if (pending && (writer.sessionRef !== sessionRef || !writer.ref))
			return { status: "unresolved", receipt: pending.id, client: pending.client };
		if (
			writer.sessionRef !== sessionRef &&
			task.writer?.claimedPin === pin &&
			!(handbackRef && writer.handbackRef === handbackRef && writer.previousSession === sessionRef)
		)
			return { status: "assigned" };
		if (
			handbackRef &&
			(handbackPin !== pin ||
				writer.handbackRef !== handbackRef ||
				writer.previousSession !== sessionRef)
		)
			return { status: "stale" };
		const writerRef = (writer.sessionRef === sessionRef && writer.ref) || opaqueId();
		if (!prepared(writerRef)) return { status: "busy" };
		const renewHandback = writer.ref === writerRef && writer.handbackRef && handbackPin !== pin;
		if (!renewHandback && !legacySettled && writer.ref === writerRef && (!turnRef || admitted))
			return {
				...receipt("continued", task),
				writerRef,
				handbackRef: task.writer.handbackRef,
				legacySettled,
			};
		// Selecting an older import changes this writer's next ordinary turn without reordering tasks.
		for (const other of tasks) {
			if (other.writer?.sessionRef === sessionRef) delete other.writer.selectedAt;
		}
		if (writer.ref !== writerRef) {
			task.previousSessions ??= [];
			if (!task.previousSessions.includes(writer.sessionRef))
				task.previousSessions.push(writer.sessionRef);
			task.turns = [];
			delete task.cardTurn;
			task.writer = {
				sessionRef,
				ref: writerRef,
				claimedPin: pin,
				previousSession: writer.sessionRef,
				handbackRef: opaqueId(),
			};
		}
		if (renewHandback) {
			task.writer.handbackPin = pin;
			task.writer.handbackRef = opaqueId();
		}
		recordTurn(task, turnRef, cardCursor);
		if (turnRef) {
			task.claims ??= {};
			task.claims[turnRef] = { pin, writerRef };
		}
		if (claimImport || explicit) task.writer.selectedAt = catalog.sequence;
		return writeCatalog(paths, catalog)
			? {
					...receipt("continued", task),
					writerRef,
					handbackRef: task.writer.handbackRef,
					legacySettled,
				}
			: { status: "limit" };
	});
}

function retirementTask(tasks, reference) {
	return tasks.find((task) => task.id === reference) ?? selectTask(tasks, reference)?.task;
}

/** A task-ID command observes the head before final account confirmation. */
export function handoffRetirementTarget(scope, reference, { home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		const task = retirementTask(scopedTasks(readCatalog(paths), paths), reference);
		return task && !task.retiredAt
			? { pin: task.revisions[0].pin, writerRef: writerFor(task).ref }
			: undefined;
	} catch {
		return;
	}
}

/** Tombstone the exact task atomically. Retained pins record retirement without keeping payloads. */
export function retireHandoff(scope, taskId, { home = homedir(), observed, sessionRef } = {}) {
	if (!token(taskId, OPAQUE_ID)) return { status: "missing" };
	return updateStore(scope, home, (paths, catalog) => {
		const tasks = scopedTasks(catalog, paths);
		const task = retirementTask(tasks, taskId);
		if (!task) return { status: "missing" };
		if (task.retiredAt) return { status: "retired" };
		if (
			observed &&
			(task.revisions[0].pin !== observed.pin || writerFor(task).ref !== observed.writerRef)
		)
			return { status: "stale" };
		if (taskId !== task.id && taskId !== task.revisions[0].pin) return { status: "stale" };
		// Transfer preserves the current pin. A former writer still knows both
		// the pin and the task ID, so neither proves it can close this assignment.
		if (
			catalog.reservations?.some((row) => row.taskId === task.id) ||
			(sessionRef !== undefined &&
				(!token(sessionRef, DIGEST) || (task.writer && writerFor(task).sessionRef !== sessionRef)))
		)
			return { status: "stale" };
		const sequence = catalog.sequence + 1;
		if (!Number.isSafeInteger(sequence)) return { status: "limit" };
		catalog.sequence = sequence;
		catalog.pendingRetirements ??= {};
		catalog.pendingRetirements[paths.scopeDigest] = { group: paths.groupDigest, sequence };
		catalog.reservations = catalog.reservations?.filter((row) => row.taskId !== task.id);
		task.retiredAt = sequence;
		task.revisions = task.revisions.map(({ pin, sessionRef }) => ({ pin, sessionRef }));
		task.events = [];
		delete task.imported;
		delete task.writer;
		delete task.legacySettlement;
		delete task.claims;
		delete task.receipts;
		delete task.previousSessions;
		delete task.cardTurn;
		const retired = catalog.tasks
			.filter((item) => item.retiredAt)
			.sort((a, b) => b.retiredAt - a.retiredAt);
		const expired = new Set(retired.slice(MAX_RETIRED_TASKS));
		catalog.tasks = catalog.tasks.filter((item) => !expired.has(item));
		return writeCatalog(paths, catalog) ? { status: "retired" } : { status: "limit" };
	});
}
