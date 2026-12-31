import {
	createCipheriv,
	createDecipheriv,
	createHash,
	createHmac,
	createPrivateKey,
	createPublicKey,
	randomBytes,
} from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { privateMemoryPath } from "./bundle.mjs";
import { memoryClientRoot } from "./client-settings.mjs";
import { safeRecap } from "./execute-turn.mjs";
import {
	encodePortableBrief,
	encodeProjectMove,
	portableRequest,
	safePath,
	signProjectMove,
} from "./handoff-portable.mjs";
import { atomicWrite, REPO, withLocalStateLock } from "./local.mjs";
import { handoffDeniedAt } from "./memory-api.mjs";

const DIGEST = /^[a-f0-9]{64}$/;
const OPAQUE_ID = /^[A-Za-z0-9_-]{32}$/;
const MAX_CHECKPOINT = 64 * 1024;
const MAX_ACTIVE_TASKS = 16;
const resultStages = ["local_commit", "merged", "published", "live_verified"];
const MAX_PENDING_EDITS = 2048;
const MAX_RETIRED_TASKS = 64;
const MAX_IMPORT_RESERVATIONS = 128;
const MAX_REVISIONS = 8;
const MAX_RECENT_EVENTS = 64;
const MAX_CATALOG = 12 * 1024 * 1024;
// The v5 project client does not enforce stopped-session exclusions.
const RECOVERY_VERSION = 6;
// Older readers cannot enforce unresolved edit guards after compaction.
const COMPACTED_VERSION = 7;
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

/**
 * Files work saved in a checkout with no branch under one name, so a commit there doesn't lose it.
 * Git forbids "~" in branch names, and a worker's own checkout uses "detached@<commit>" instead.
 */
export const DETACHED_SCOPE = "~detached";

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
		installation,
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

// An expired callback can no longer commit. Keep its replay fence and one
// unresolved record per affected task and grant, under the same catalog limit.
function validUnresolved(row) {
	return (
		[row?.scope, row?.checkout, row?.origin, row?.sessionRef, row?.turnRef].every((value) =>
			token(value, DIGEST),
		) &&
		(row.grantRef === undefined || token(row.grantRef, DIGEST)) &&
		(row.taskId === undefined || token(row.taskId, OPAQUE_ID))
	);
}

function compactExpired(catalog, now) {
	let groups;
	const live = [];
	for (const row of catalog.reservations ?? []) {
		if (
			!Number.isSafeInteger(row.expiresAt) ||
			row.expiresAt > now ||
			!token(row.id, DIGEST) ||
			!validUnresolved(row)
		) {
			live.push(row);
			continue;
		}
		groups ??= new Map((catalog.unresolved ?? []).map((entry) => [JSON.stringify(entry), entry]));
		const { scope, checkout, taskId, origin, sessionRef, turnRef, grantRef } = row;
		const entry = { scope, checkout, taskId, origin, sessionRef, turnRef, grantRef };
		groups.set(JSON.stringify(entry), entry);
		catalog.erased ??= {};
		catalog.erased[replayKey(scope, "receipt:" + row.id)] = true;
	}
	if (!groups) return false;
	catalog.version = COMPACTED_VERSION;
	catalog.unresolved = [...groups.values()];
	catalog.reservations = live;
	return true;
}

// Persist both migrations before admission, even on replay or at capacity.
// If the atomic write cannot fit, no caller may use the reclaimed slots.
function prepareAdmission(paths, catalog) {
	const compacted = compactExpired(catalog, Date.now());
	return !(pruneNoChanges(catalog) || compacted) || writeCatalog(paths, catalog);
}

function pendingEdits(catalog) {
	const rows = catalog.reservations ?? [];
	return catalog.unresolved?.length ? rows.concat(catalog.unresolved) : rows;
}

function pendingForTask(catalog, task, includeUnassigned = false) {
	const matches = (row) =>
		row.scope === task.scope && (row.taskId === task.id || (includeUnassigned && !row.taskId));
	return catalog.unresolved?.find(matches) ?? catalog.reservations?.find(matches);
}

/** Consent revocation discards pending admissions for this installation's exact checkout. */
export function discardHandoffReservations(installation, checkout, home) {
	try {
		const paths = installationPaths(installation, home);
		const group = checkoutGroup(installation, checkout);
		return withLocalStateLock(paths.directory, paths.name, () => {
			const catalog = readCatalog(paths);
			const pruned = pruneNoChanges(catalog, group);
			if (!pendingEdits(catalog).some((row) => row.checkout === group))
				return !pruned || writeCatalog(paths, catalog);
			catalog.reservations = catalog.reservations?.filter((row) => row.checkout !== group);
			catalog.unresolved = catalog.unresolved?.filter((row) => row.checkout !== group);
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
		![1, 2, 3, 4, 5, RECOVERY_VERSION, COMPACTED_VERSION].includes(catalog?.version) ||
		(catalog.version === COMPACTED_VERSION &&
			(!Array.isArray(catalog.unresolved) || !catalog.unresolved.every(validUnresolved))) ||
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
	return replaceCatalog(paths, catalog, undefined, protect) === "ok";
}

// Prepare even a preview through the final compaction and byte limit. The
// candidate lives only inside this lock and is discarded on confirmation.
function replaceCatalog(paths, catalog, preview, protect = true) {
	pruneNoChanges(catalog);
	if (protect && paths.scopeDigest) compactSettled(paths, catalog, Date.now());
	if (catalog.version === 1) {
		if (protect) catalog.version = 2;
		else for (const task of catalog.tasks) delete task.legacyWriter;
	}
	const bytes = JSON.stringify(catalog);
	if (Buffer.byteLength(bytes) > MAX_CATALOG) return "limit";
	if (preview) return "confirm";
	atomicWrite(paths.catalog, bytes);
	return "ok";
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

function draftContext(scopeDigest, { binding, group, ref, expiresAt }) {
	return Buffer.from(
		JSON.stringify([
			"pharaoh/project-memory/handoff-draft-v1",
			scopeDigest,
			binding,
			group,
			ref,
			expiresAt,
		]),
	);
}

/** Open only the addressed session envelope. Its locator still needs a live scope match. */
export function handoffDraftLocator(installation, envelope, home) {
	if (
		!token(envelope?.scope, DIGEST) ||
		!Number.isSafeInteger(envelope.expiresAt) ||
		envelope.expiresAt <= Date.now()
	)
		return;
	const paths = installationPaths(installation, home);
	const plaintext = openPayload(
		readKey(paths),
		draftContext(envelope.scope, envelope),
		envelope.sealed,
	);
	const { locator } = JSON.parse(plaintext);
	if (locator) return locator;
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
		const context = (header) => draftContext(paths.scopeDigest, header);
		return {
			scopeDigest: paths.scopeDigest,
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
	const ids = tasks.filter(active).map((task) => task.id);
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
		.filter((task) => active(task) && !task.snoozedUntil)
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
		...(task.writer?.recovered && { recovered: true }),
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
		if (erased(catalog, paths, origin)) return { status: "retired" };
		const reserved = reservations[sessionRef];
		if (!reserved && Object.keys(reservations).length >= MAX_IMPORT_RESERVATIONS)
			return { status: "limit" };
		reservations[sessionRef] = Math.max(reserved ?? 0, expiresAt);
		if (replay || reserved) {
			if (reserved !== reservations[sessionRef] && !writeCatalog(paths, catalog))
				return { status: "limit" };
			return replay && available(catalog, paths, replay, now)
				? receipt("unchanged", replay)
				: { status: "retired" };
		}
		applyAging(paths, catalog, now);
		if (tasks.filter(active).length >= MAX_ACTIVE_TASKS) return { status: "limit" };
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
		if (!task || !available(catalog, paths, task)) return { status: "missing" };
		if (task.runningAt) return { status: "stale" };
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

// Up to 64 ordinary edits keep the v2 layout. Beyond that, store the exact grant and
// writer once per group. Only an expired, sealed draft may lose its acknowledgement.
// Its opaque ID must still prevent a second admission.
function compactSettled(paths, catalog, now) {
	const remember = (id) => {
		catalog.version = Math.max(3, catalog.version);
		catalog.erased ??= {};
		catalog.erased[replayKey(paths.scopeDigest, "receipt:" + id)] = true;
	};
	for (const task of scopedTasks(catalog, paths)) {
		const ids = Object.keys(task.receipts ?? {});
		if (ids.length <= MAX_RECENT_EVENTS && !task.receiptGroups) continue;
		catalog.version = Math.max(3, catalog.version);
		task.receiptGroups ??= [];
		const groups = task.receiptGroups;
		for (const id of ids.slice(0, Math.max(0, ids.length - MAX_RECENT_EVENTS))) {
			const { pin, grantRef, sessionRef, turnRef, writerRef, expiresAt } = task.receipts[id];
			let group = groups.find(
				(g) =>
					g.sessionRef === sessionRef &&
					g.turnRef === turnRef &&
					g.grantRef === grantRef &&
					g.writerRef === writerRef &&
					g.expiresAt === expiresAt,
			);
			if (!group) {
				group = { sessionRef, turnRef, grantRef, writerRef, expiresAt, pins: {} };
				groups.push(group);
			}
			group.pins[id] = pin;
			delete task.receipts[id];
		}
		for (const group of groups)
			if (group.expiresAt <= now) for (const id of Object.keys(group.pins)) remember(id);
		task.receiptGroups = groups.filter((group) => !(group.expiresAt <= now));
	}
}

function editReceipt(task, id) {
	const recent = task.receipts?.[id];
	if (recent) return recent;
	const group = task.receiptGroups?.find((group) => Object.hasOwn(group.pins, id));
	if (group) return { ...group, pin: group.pins[id] };
}

function recordEditReceipt(task, input, pin) {
	if (!input.receiptId) return;
	task.receipts ??= {};
	task.receipts[input.receiptId] = {
		pin,
		expiresAt: input.draftExpiresAt,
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
	{ home = homedir(), grantRef, outstanding } = {},
) {
	if (!token(id, DIGEST)) return;
	const lookup = (paths, catalog) => {
		const tasks = scopedTasks(catalog, paths);
		for (const task of tasks) {
			const committed = editReceipt(task, id);
			if (
				!active(task) ||
				task.snoozedUntil > Date.now() ||
				!committed ||
				committed.expiresAt <= Date.now() ||
				committed.turnRef !== turnRef ||
				committed.grantRef !== grantRef ||
				committed.sessionRef !== sessionRef
			)
				continue;
			const writer = writerFor(task);
			if (writer.ref === committed.writerRef && writer.sessionRef === sessionRef)
				return { ...receipt("unchanged", task), committedPin: committed.pin };
		}
		if (
			outstanding &&
			!tasks.some((task) => editReceipt(task, id)) &&
			catalog.reservations?.some(
				(row) =>
					row.scope === paths.scopeDigest &&
					row.id === id &&
					row.expiresAt > Date.now() &&
					row.sessionRef === sessionRef &&
					row.turnRef === turnRef &&
					row.grantRef === grantRef &&
					row.writerRef === outstanding.writerRef &&
					row.patchDigest === outstanding.patchDigest,
			)
		)
			return { status: outstanding.reverted() ? "reverted" : "outstanding" };
	};
	try {
		if (outstanding) return updateStore(scope, home, lookup);
		const paths = storePaths(scope, home);
		return lookup(paths, readCatalog(paths));
	} catch {
		// An unavailable receipt cannot acknowledge a save.
	}
}

function refreshCheckpoint(paths, catalog, task, input, checkpoint, persist = writeCatalog) {
	if (!active(task) || task.snoozedUntil > Date.now()) return { status: "retired" };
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
		return persist(paths, catalog) ? receipt("unchanged", task) : { status: "limit" };
	}
	if (input.cursor === task.observedCursor) return { status: "stale" };
	return appendCheckpoint(paths, catalog, task, input, checkpoint, key, persist);
}

function appendCheckpoint(paths, catalog, task, input, checkpoint, key, persist = writeCatalog) {
	const now = Date.now();
	saveTaskMeta(key, task, input, JSON.parse(checkpoint));
	if (input.links) validateAncestry(key, scopedTasks(catalog, paths), task);
	if (!task.revisions.length || input.progress === true || input.receiptId) task.progressAt = now;
	applyAging(paths, catalog, now);
	if (!active(task)) return { status: "retired" };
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
	return persist(paths, catalog) ? receipt("saved", task) : { status: "limit" };
}

function draftAuthority(
	tasks,
	catalog,
	paths,
	{ expected, sessionRef, turnRef, origin, grantRef },
) {
	if (
		pendingEdits(catalog).some(
			(row) =>
				row.scope === paths.scopeDigest &&
				row.origin === origin &&
				row.sessionRef === sessionRef &&
				row.grantRef !== grantRef,
		)
	)
		return false;
	const admitted = turnOwner(tasks, turnRef);
	if (!expected)
		return !admitted && !tasks.some((task) => task.origin === `${sessionRef}:${origin}`);
	const task = tasks.find((task) => task.id === expected.taskId);
	if (
		!task ||
		task.runningAt ||
		!active(task) ||
		task.snoozedUntil > Date.now() ||
		task.legacyWriter ||
		(isImport(task) && !task.writer)
	)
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
				task.stoppedSessions?.includes(sessionRef) ||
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
		if (!prepareAdmission(paths, catalog)) return false;
		const tasks = scopedTasks(catalog, paths);
		if (
			!authority.expected &&
			transferredObjective(paths, tasks, authority.sessionRef, authority.goalRef)
		)
			return { status: "assigned" };
		if (
			!authority.expected &&
			erased(catalog, paths, authority.sessionRef + ":" + authority.origin)
		)
			return { status: "stale" };
		if (!draftAuthority(tasks, catalog, paths, authority)) return false;
		const task = authority.expected && tasks.find((item) => item.id === authority.expected.taskId);
		if (task && !available(catalog, paths, task)) return false;
		const parent =
			authority.parentPin && tasks.find((t) => t.revisions?.[0]?.pin === authority.parentPin);
		if (authority.parentPin && (!parent || !available(catalog, paths, parent) || task))
			return false;
		if (task) recordTurn(task, authority.turnRef);
		const key = readKey(paths, !catalog.sequence);
		if (parent) JSON.parse(openCheckpoint(key, parent, parent.revisions[0]));
		if ((task || !catalog.sequence || catalog.version === 1) && !writeCatalog(paths, catalog))
			return false;
		return install(parent?.id);
	});
}

// Run the same destination and displaced-session fences as reader recovery, inside
// the reservation transaction. A managed assignment must re-enter native routing.
function editGuard(paths, catalog, guard) {
	if (!guard) return;
	if (!unmanagedLedger(paths, guard, catalog) || !guard.unrouted()) return { status: "managed" };
	if (!guard.current()) return { status: "stale" };
}

/** Serialize native edit admission with both checkpoint updates and writer transfer. */
export function reserveHandoffEdit(
	scope,
	{
		id,
		origin,
		sessionRef,
		turnRef,
		expected,
		client,
		grantRef,
		expiresAt,
		turnExpiresAt,
		patchDigest,
	},
	{ home = homedir(), guard } = {},
) {
	if (
		![id, origin, sessionRef, turnRef].every((value) => token(value, DIGEST)) ||
		(patchDigest !== undefined && !token(patchDigest, DIGEST))
	)
		return { status: "invalidated" };
	return updateStore(scope, home, (paths, catalog) => {
		const blocked = editGuard(paths, catalog, guard);
		if (blocked) return blocked;
		if (
			guard &&
			(origin !== guard.origin ||
				sessionRef !== guard.sessionRef ||
				client !== guard.client ||
				expected)
		)
			return { status: "stale" };
		if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()))
			return { status: "stale" };
		if (!prepareAdmission(paths, catalog)) return { status: "limit" };
		const tasks = projected(catalog, paths);
		if (!expected && erased(catalog, paths, sessionRef + ":" + origin)) return { status: "stale" };
		if (
			!draftAuthority(tasks, catalog, paths, {
				expected,
				sessionRef,
				turnRef,
				origin,
				grantRef,
			})
		)
			return { status: "stale" };
		catalog.reservations ??= [];
		const rows = catalog.reservations;
		const key = `${paths.scopeDigest}:${id}`;
		if (
			Object.hasOwn(catalog.noChange ?? {}, key) ||
			Object.hasOwn(catalog.noChange ?? {}, compactLegacyKey(key)) ||
			erased(catalog, paths, "receipt:" + id) ||
			tasks.some((task) => editReceipt(task, id))
		)
			return { status: "completed" };
		const existing = rows.find((row) => row.scope === paths.scopeDigest && row.id === id);
		if (existing) {
			if (existing.expiresAt <= Date.now()) return { status: "stale" };
			const same =
				existing.origin === origin &&
				existing.sessionRef === sessionRef &&
				existing.turnRef === turnRef &&
				existing.grantRef === grantRef &&
				existing.patchDigest === patchDigest &&
				existing.taskId === expected?.taskId &&
				existing.writerRef === expected?.writerRef;
			return { status: same ? "admitted" : "stale" };
		}
		if (rows.length >= MAX_PENDING_EDITS) return { status: "limit" };
		if (guard?.install && !guard.install()) return { status: "limit" };
		// A no-op settlement can erase all evidence of admission during review.
		// projected() returns copies. Record activity on the actual task or,
		// for an ambiguous first edit, the one affected scope.
		if (catalog.version >= RECOVERY_VERSION) {
			if (expected) {
				const task = scopedTasks(catalog, paths).find((item) => item.id === expected.taskId);
				task.writerActivity = opaqueId();
			} else {
				catalog.scopeActivity ??= {};
				catalog.scopeActivity[paths.scopeDigest] = opaqueId();
			}
		}
		rows.push({
			id,
			client,
			patchDigest,
			expiresAt,
			...(turnExpiresAt > expiresAt && { turnExpiresAt }),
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

/** A verified callback with no committed revision settles only its original admission. */
export function settleHandoffEdit(
	scope,
	{ id, sessionRef, turnRef, grantRef, writerRef, patchDigest },
	{ home = homedir(), guard } = {},
) {
	return updateStore(scope, home, (paths, catalog) => {
		const blocked = editGuard(paths, catalog, guard);
		if (blocked) return blocked;
		const row = catalog.reservations?.find(
			(row) => row.scope === paths.scopeDigest && row.id === id,
		);
		if (
			!row ||
			row.expiresAt <= Date.now() ||
			row.sessionRef !== sessionRef ||
			row.turnRef !== turnRef ||
			row.grantRef !== grantRef ||
			row.patchDigest !== patchDigest ||
			row.writerRef !== writerRef
		)
			return { status: "stale" };
		if (
			guard &&
			(!draftAuthority(projected(catalog, paths), catalog, paths, row) ||
				row.origin !== guard.origin ||
				row.client !== guard.client ||
				row.taskId ||
				row.writerRef)
		)
			return { status: "stale" };
		catalog.reservations = catalog.reservations.filter((item) => item !== row);
		catalog.noChange ??= {};
		catalog.noChange[`${paths.scopeDigest}:${id}`] = {
			checkout: row.checkout,
			// Outlive the turn's draft, which could otherwise admit the same call again.
			expiresAt: row.turnExpiresAt ?? row.expiresAt ?? Date.now() + LEGACY_APPROVAL_MS,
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
		const taskToRefresh = input.taskId && tasks.find(({ id }) => id === input.taskId);
		if (
			taskToRefresh?.legacyWriter &&
			(input.receiptId ||
				input.checkpoint.automatic ||
				!restoreManualWriter(scope, home, paths, catalog, taskToRefresh, {
					pin: input.expectedPin,
					sessionRef: input.sessionRef,
					writerRef: input.writerRef,
				}))
		)
			return { status: "stale" };
		const reservation =
			input.receiptId &&
			catalog.reservations?.find(
				(row) => row.id === input.receiptId && row.scope === paths.scopeDigest,
			);
		if (input.receiptId) {
			if (!reservation) {
				const committed = tasks.find((task) => editReceipt(task, input.receiptId));
				const prior = committed && editReceipt(committed, input.receiptId);
				if (
					committed &&
					available(catalog, paths, committed) &&
					!(prior.expiresAt <= Date.now()) &&
					prior.turnRef === input.turnRef &&
					prior.grantRef === input.grantRef &&
					prior.writerRef === input.writerRef &&
					writerFor(committed).sessionRef === input.sessionRef &&
					writerFor(committed).ref === input.writerRef &&
					prior.pin === committed.revisions[0].pin
				)
					return receipt("unchanged", committed);
				return { status: "stale" };
			}
			if (
				reservation.expiresAt <= Date.now() ||
				reservation.sessionRef !== input.sessionRef ||
				reservation.turnRef !== input.turnRef ||
				reservation.grantRef !== input.grantRef ||
				reservation.patchDigest !== input.patchDigest ||
				reservation.taskId !== input.taskId ||
				reservation.writerRef !== input.writerRef
			)
				return { status: "stale" };
			input = { ...input, draftExpiresAt: reservation.turnExpiresAt ?? reservation.expiresAt };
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
			const task = taskToRefresh;
			if (task?.runningAt) return { status: "stale" };
			return task && (!admitted || admitted === task)
				? refreshCheckpoint(paths, catalog, task, input, checkpoint)
				: { status: "missing" };
		}
		const origin = input.eventId && `${input.sessionRef}:${input.eventId}`;
		const replay = origin && tasks.find((task) => task.origin === origin);
		if (erased(catalog, paths, origin)) return { status: "retired" };
		if (replay) {
			if (!available(catalog, paths, replay)) return { status: "retired" };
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
		applyAging(paths, catalog, Date.now());
		if (tasks.filter(active).length >= MAX_ACTIVE_TASKS) return { status: "limit" };
		const key = readKey(paths, !catalog.sequence);
		if (input.parentTaskId) {
			// The sealed draft holds the stable ID checked at prompt time. Its parent may have progressed.
			const parent = tasks.find((t) => t.id === input.parentTaskId);
			if (!parent || !available(catalog, paths, parent)) return { status: "stale" };
			JSON.parse(openCheckpoint(key, parent, parent.revisions[0]));
			const { logicalId, groupId } = readTaskMeta(key, parent).links ?? {};
			input = { ...input, links: { parentId: logicalId ?? parent.id, groupId } };
		}
		const task = { id: opaqueId(), scope: paths.scopeDigest, origin, revisions: [], events: [] };
		catalog.tasks.push(task);
		if (reservation)
			for (const row of pendingEdits(catalog)) {
				if (
					row.scope === paths.scopeDigest &&
					!row.taskId &&
					row.sessionRef === reservation.sessionRef &&
					row.origin === reservation.origin &&
					row.turnRef === reservation.turnRef
				)
					row.taskId = task.id;
			}
		return appendCheckpoint(paths, catalog, task, input, checkpoint, key);
	});
}

/** Return only count and the selected revision pin. Checkpoint contents stay sealed. */
export function describeHandoff(scope, { pin, home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		const tasks = projected(readCatalog(paths), paths);
		const count = tasks.filter((task) => active(task) && !task.snoozedUntil).length;
		const match = selectTask(tasks, pin);
		if (!match) return { status: "missing", count };
		if (!active(match.task) || match.task.snoozedUntil) return { status: "retired", count };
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
		if (
			manifest.installationRef !== catalog.installationRef ||
			manifest.taskIds.length ||
			manifest.sequence !== catalog.sequence + 1
		)
			return false;
		catalog.legacyMirrors ??= {};
		catalog.legacyMirrors[paths.groupDigest] = true;
		return writeCatalog(paths, catalog, false);
	});
}

function matchesManifest(current, manifest) {
	return Boolean(
		current &&
			current.installationRef === manifest?.installationRef &&
			current.sequence === manifest.sequence &&
			JSON.stringify(current.taskIds) === JSON.stringify(manifest.taskIds),
	);
}

// Only a server-confirmed collision on this exact snapshot can consume a new
// sequence. Never relabel a concurrent save, retirement, or another checkout.
export function advanceConflictingHandoffManifest(scope, manifest, { home = homedir() } = {}) {
	return (
		updateStore(scope, home, (paths, catalog) => {
			if (
				!matchesManifest(scopedManifest(paths, catalog), manifest) ||
				!Number.isSafeInteger(catalog.sequence + 1)
			)
				return false;
			catalog.sequence++;
			return writeCatalog(paths, catalog, false);
		}) === true
	);
}

/** Remember only the ack for the exact scope that published the retirement. */
export function acknowledgeHandoffManifest(scope, manifest, { home = homedir() } = {}) {
	return updateStore(scope, home, (paths, catalog) => {
		const pending = catalog.pendingRetirements?.[paths.scopeDigest];
		const current = scopedManifest(paths, catalog);
		if (!matchesManifest(current, manifest)) return false;
		if (pending) {
			if (pending.group !== paths.groupDigest || pending.sequence > manifest.sequence) return false;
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

// Ends early enough that the longest hook still finishes its save within six hours.
const PASS_MS = 6 * 60 * 60_000 - 30_000;
const PASS_FILE = /^pass-[a-f0-9]{64}$/;

/**
 * One passed access check, sealed and reused only for automatic saves on this device. The
 * binding names the exact sign-in, repo, checkout, client and consent it was made for.
 */
export function handoffPass(installation, binding, { home = homedir() } = {}) {
	const name = `pass-${createHash("sha256").update(JSON.stringify(binding)).digest("hex")}`;
	const context = Buffer.from(JSON.stringify(["handoff-pass-v1", installation, name]));
	const open = () => {
		const paths = installationPaths(installation, home);
		return { path: join(paths.directory, name), directory: paths.directory, key: readKey(paths) };
	};
	const seal = ({ path, key }, pass) =>
		atomicWrite(path, sealPayload(key, context, JSON.stringify(pass)));
	const read = () => {
		try {
			const { path, key } = open();
			const pass = JSON.parse(openPayload(key, context, privateBytes(path, 4096).toString("utf8")));
			const age = Date.now() - pass.checkedAt;
			if (age >= 0 && age < PASS_MS && pass.checkedAt > handoffDeniedAt(home)) return pass;
		} catch {
			// Without a readable pass, the hook asks Pharaoh.
		}
	};
	return {
		read,
		/** `checkedAt` is when the check began, so a refusal during it still wins. */
		save({ actor, tenantId, installationId, githubRepoId, repoAccessEpoch }, checkedAt) {
			const scope = { actor, tenantId, installationId, githubRepoId, repoAccessEpoch };
			const pass = { id: opaqueId(), scope, checkedAt };
			try {
				const store = open();
				prunePasses(store.directory);
				// The lock keeps a list marked by another process from putting an older check back.
				return withLocalStateLock(store.directory, name, () => {
					seal(store, pass);
					return pass;
				});
			} catch {
				// The save goes on. The next hook asks Pharaoh again.
			}
		},
		/** Remember which task list Pharaoh last received under this check. */
		mark(id, mirrored) {
			try {
				const store = open();
				return withLocalStateLock(store.directory, name, () => {
					const pass = read();
					if (pass?.id === id) seal(store, { ...pass, mirrored });
					return pass?.id === id;
				});
			} catch {
				return false;
			}
		},
	};
}

function prunePasses(directory) {
	const expired = (path) => Date.now() - statSync(path).mtimeMs > PASS_MS;
	for (const name of readdirSync(directory).filter((name) => PASS_FILE.test(name))) {
		const path = join(directory, name);
		try {
			if (expired(path)) rmSync(path, { force: true });
		} catch {
			// Another hook removed it first.
		}
	}
}

/** Open the selected revision after the managed caller verifies recipient authority and plan. */
export function openHandoff(scope, { pin, home = homedir() } = {}) {
	try {
		const paths = storePaths(scope, home);
		const match = selectTask(projected(readCatalog(paths), paths), pin);
		if (!match) return { status: "missing" };
		if (!active(match.task) || match.task.snoozedUntil) return { status: "retired" };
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
		const tasks = projected(readCatalog(paths), paths).filter(
			(item) =>
				active(item) &&
				!item.runningAt &&
				!item.snoozedUntil &&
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
					child: Boolean(readTaskMeta(readKey(paths), task).links?.parentId),
				};
		}
	} catch {
		// An automatic refresh cannot recover an unavailable or invalidated checkpoint.
	}
}

function validDraft(envelope) {
	return (
		token(envelope?.group, DIGEST) &&
		token(envelope.binding, DIGEST) &&
		token(envelope.ref, DIGEST) &&
		Number.isSafeInteger(envelope.expiresAt) &&
		typeof envelope.sealed === "string"
	);
}

function openLegacyDraft(scope, home, envelope) {
	if (
		!validDraft(envelope) ||
		envelope.group !== checkoutGroup(scope.localInstallation, scope.checkout)
	)
		return;
	try {
		return handoffDraftCipher(scope, { home })?.open(envelope, envelope.sealed);
	} catch {
		// An invalid legacy envelope cannot certify a writer transfer.
	}
}

// Older drafts can hold the only record of an unfinished edit. Use one
// read-only snapshot per prune. An unknown scope or key leaves the file intact.
export function legacyDraftPruner(home, installation) {
	const paths = installationPaths(installation, home);
	const key = readKey(paths);
	const scopes = new Set(readCatalog(paths).tasks.map((task) => task.scope));
	return (envelope) => {
		if (!validDraft(envelope) || envelope.expiresAt > Date.now()) return;
		for (const scope of scopes) {
			if (!token(scope, DIGEST)) continue;
			const context = draftContext(scope, envelope);
			let draft;
			try {
				draft = JSON.parse(openPayload(key, context, envelope.sealed));
			} catch {
				continue;
			}
			if (!Array.isArray(draft?.edits)) return;
			if (!draft.edits.length) return null;
			const taskId = draft.expected?.taskId;
			const guard = { unresolved: true, expected: taskId ? { taskId } : undefined };
			return { ...envelope, sealed: sealPayload(key, context, JSON.stringify(guard)) };
		}
	};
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
			!active(task) ||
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

function recoverableWriter(paths, catalog, task) {
	if (
		!task ||
		!available(catalog, paths, task) ||
		catalog.version === 1 ||
		task.legacyWriter ||
		task.managerLaunch ||
		task.runningAt ||
		task.protection?.waiting ||
		task.closureId ||
		task.result ||
		!task.writer ||
		task.writer.claimedPin !== task.revisions[0].pin ||
		!token(task.writer.handbackRef, OPAQUE_ID) ||
		!token(task.writer.previousSession, DIGEST) ||
		pendingForTask(catalog, task, true)
	)
		return;
	const key = readKey(paths);
	if (readTaskMeta(key, task).pendingOperationId) return;
	if (catalog.manager) {
		const ledger = JSON.parse(openPayload(key, managerContext(paths), catalog.manager));
		if (ledger.runs.some((run) => run.assignments.some((a) => a.id === task.id && !a.released)))
			return;
	}
	const { checkpoint } = openRevision(paths, task, task.revisions[0]);
	if (isImport(task) ? checkpoint.imported : checkpoint.automatic === true)
		return checkpoint.baseline;
}

// A checkout can contain live drafts from several branches. An envelope
// hint alone never excuses a failed authentication. Older drafts can be
// matched against the scopes already recorded in this installation.
function authenticatedSibling(key, envelope, scope, catalog) {
	const candidates = envelope.scope
		? [envelope.scope]
		: new Set([
				...catalog.tasks.map((task) => task.scope),
				...pendingEdits(catalog).map((row) => row.scope),
			]);
	for (const candidate of candidates) {
		if (candidate === scope || !token(candidate, DIGEST)) continue;
		try {
			openPayload(key, draftContext(candidate, envelope), envelope.sealed);
			return true;
		} catch {
			// Only a verified scope can exclude the draft from this review.
		}
	}
	return false;
}

// Native observation writes the sealed envelope before reserving the edit.
// Never take a draft lock inside the store lock. A later reservation must
// independently match the current writer after this transaction.
function reviewedDrafts(scope, home, task, key, catalog, legacyEnvelope) {
	const root = memoryClientRoot(home);
	const group = checkoutGroup(scope.localInstallation, scope.checkout);
	const evidence = [];
	const files = readdirSync(root)
		.filter((file) => /^handoff-turn-(?:[a-f0-9]{2}|(?:v2-)?[a-f0-9]{64})\.json$/.test(file))
		.sort();
	if (legacyEnvelope) files.push(null);
	for (const file of files) {
		const envelope =
			file === null
				? legacyEnvelope
				: JSON.parse(privateBytes(join(root, file), 65_536).toString("utf8"));
		if (envelope.group !== group) continue;
		const expired = envelope.expiresAt <= Date.now();
		if (expired && !task.legacyWriter) continue;
		if (!validDraft(envelope)) return;
		// An expired draft can veto a manual upgrade, never authorize a
		// callback or prove settlement. Authenticate it before scoping the veto.
		let draft;
		try {
			draft = JSON.parse(openPayload(key, draftContext(task.scope, envelope), envelope.sealed));
		} catch {
			if (authenticatedSibling(key, envelope, task.scope, catalog)) continue;
			return;
		}
		if (draft?.expected && draft.expected.taskId !== task.id) continue;
		if (!draft || draft.unresolved) return;
		if (!Array.isArray(draft.edits) || draft.edits.length) return;
		if (expired || draft.expected?.writerRef !== task.writer?.ref) continue;
		evidence.push([file, envelope]);
	}
	return evidence;
}

// The original manual writer may have no reference until its first claim.
// Call only under the catalog lock, before consuming any admission. Changes
// to this in-memory task persist only with the owner's successful operation.
function restoreManualWriter(
	scope,
	home,
	paths,
	catalog,
	task,
	{ pin, sessionRef, writerRef },
	envelope,
) {
	const revision = task.revisions[0];
	const writer = writerFor(task);
	if (
		isImport(task) ||
		task.runningAt ||
		task.managerLaunch ||
		task.stoppedSessions?.includes(sessionRef) ||
		task.scope !== paths.scopeDigest ||
		revision.pin !== pin ||
		revision.sessionRef !== sessionRef ||
		writer.sessionRef !== sessionRef ||
		writer.ref !== writerRef ||
		pendingForTask(catalog, task, true)
	)
		return false;
	const key = readKey(paths);
	const head = JSON.parse(openCheckpoint(key, task, revision));
	if (
		head.automatic ||
		head.imported ||
		(head.baseline &&
			(head.baseline.branch !== scope.branch || head.baseline.worktreeId !== scope.checkout)) ||
		!reviewedDrafts(scope, home, task, key, catalog, envelope)
	)
		return false;
	delete task.legacyWriter;
	return true;
}

// Older clients cannot record activity nonces. Keep the reviewed inode alive
// until the terminal closes its review, detecting replacement even if another
// client already settled its last reservation and pruned the receipt.
const writerReviews = new WeakMap();
function writerReview(paths, version, legacy) {
	const fd = legacy
		? openSync(paths.catalog, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		: null;
	const review = Object.freeze({
		version,
		close() {
			if (writerReviews.delete(review) && fd !== null) closeSync(fd);
		},
	});
	writerReviews.set(review, fd);
	return review;
}

function matchesReview(paths, review, version) {
	if (!writerReviews.has(review) || review.version !== version) return false;
	const fd = writerReviews.get(review);
	if (fd === null) return true;
	const before = fstatSync(fd, { bigint: true });
	const now = lstatSync(paths.catalog, { bigint: true });
	return before.dev === now.dev && before.ino === now.ino;
}

/** The authorized terminal owns the review handle. Each call runs under fresh consent. */
export function recoverHandoffWriter(
	scope,
	{ pin, review },
	{ home, head, generation, current, editProof },
) {
	if (!token(pin, OPAQUE_ID) || !generation || !token(head, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/))
		return { status: "invalidated" };
	// The complete Git scan can take seconds. Leave the installation lock
	// available for native edits in other checkouts throughout the scan.
	let proof;
	try {
		if (!current()) return { status: "invalidated" };
		proof = editProof();
	} catch {
		return { status: "invalidated" };
	}
	if (!token(proof?.digest, DIGEST) || !Array.isArray(proof.changes))
		return { status: "proof-unavailable" };
	return updateStore(scope, home, (paths, catalog) => {
		if (!current()) return { status: "invalidated" };
		const task = scopedTasks(catalog, paths).find((item) => item.revisions[0]?.pin === pin);
		const baseline = recoverableWriter(paths, catalog, task);
		if (
			!baseline ||
			baseline.version !== 1 ||
			baseline.head !== head ||
			(baseline.branch ?? DETACHED_SCOPE) !== scope.branch ||
			baseline.worktreeId !== scope.checkout ||
			!Array.isArray(baseline.dirty) ||
			!Array.isArray(baseline.gaps) ||
			baseline.gaps.some(
				(gap) =>
					!["shallow-history", "dirty-functions-omitted", "source-parser-unsupported"].includes(
						gap,
					),
			)
		)
			return { status: "blocked" };
		const changes = new Map(proof.changes.map((change) => [change.path, change]));
		for (const file of baseline.dirty) {
			const change = changes.get(file.path);
			if (
				!change ||
				change.index !== file.indexEntry ||
				(change.saved?.slice(7) ?? null) !== file.digest
			)
				return { status: "edits-mismatch" };
			changes.delete(file.path);
		}
		if (changes.size || baseline.dirty.length !== proof.changes.length)
			return { status: review ? "stale" : "edits-mismatch" };
		const key = readKey(paths);
		const drafts = reviewedDrafts(scope, home, task, key, catalog);
		if (!drafts) return { status: "blocked" };
		const version = authTag(
			key,
			"recover-v1",
			paths.scopeDigest,
			generation,
			head,
			proof,
			task,
			drafts,
			catalog.scopeActivity?.[paths.scopeDigest],
		);
		if (!current()) return { status: "invalidated" };
		if (review === undefined)
			return {
				status: "review",
				review: writerReview(paths, version, catalog.version < RECOVERY_VERSION),
			};
		if (!matchesReview(paths, review, version)) return { status: "stale" };
		const revision = task.revisions[0];
		const plaintext = openCheckpoint(key, task, revision);
		task.stoppedSessions = [
			...new Set([
				...(task.stoppedSessions ?? []),
				...(task.previousSessions ?? []),
				task.writer.previousSession,
				task.writer.sessionRef,
				...task.revisions.map((r) => r.sessionRef),
			]),
		];
		// A pre-upgrade denial might never have been recorded. No replay of
		// that pinned command can claim the newly sealed copy of the same work.
		revision.pin = opaqueId();
		revision.sealed = sealCheckpoint(key, task, revision, plaintext);
		task.writer = { sessionRef: randomBytes(32).toString("hex"), ref: opaqueId(), recovered: true };
		task.turns = [];
		delete task.cardTurn;
		task.graceAt = Date.now();
		catalog.version = Math.max(RECOVERY_VERSION, catalog.version);
		if (!current()) return { status: "invalidated" };
		return writeCatalog(paths, catalog)
			? { status: "recovered", pin: revision.pin }
			: { status: "limit" };
	});
}

/** Bind an ordinary latest task, or an explicitly pinned import after its native privacy check. */
export function continueHandoff(
	scope,
	{
		pin,
		head,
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
		const now = Date.now();
		const tasks = scopedTasks(catalog, paths);
		const match = selectTask(tasks, pin);
		if (!match) return { status: "missing" };
		const { task, revision } = match;
		if (task.stoppedSessions?.includes(sessionRef)) return { status: "stale" };
		if (
			task.writer?.recovered &&
			(!explicit || openRevision(paths, task, revision).checkpoint.baseline.head !== head)
		)
			return { status: "stale" };
		if (task.runningAt) return { status: "assigned" };
		if (!available(catalog, paths, task, now)) return { status: "retired" };
		const admitted = turnOwner(tasks, turnRef);
		if ((admitted && admitted !== task) || revision !== task.revisions[0])
			return { status: "stale" };
		if (isImport(task)) {
			if (!turnRef || claimImport?.(Boolean(task.writer)) !== true) return { status: "stale" };
		} else if (claimImport || (!explicit && task.id !== latest(projected(catalog, paths, now))?.id))
			return { status: "stale" };
		const writer = writerFor(task);
		const markContinuation = () => {
			task.writerActivity = opaqueId();
			return writeCatalog(paths, catalog);
		};
		const prepared = (writerRef) =>
			!installDraft || installDraft({ taskId: task.id, pin, writerRef }) === true;
		const handbackPin = writer.handbackPin ?? writer.claimedPin;
		const priorClaim = turnRef && tasks.find((item) => Object.hasOwn(item.claims ?? {}, turnRef));
		if (priorClaim) {
			const previous = priorClaim.claims[turnRef];
			if (
				priorClaim !== task ||
				task.legacyWriter ||
				previous.pin !== pin ||
				previous.writerRef !== writer.ref ||
				writer.sessionRef !== sessionRef
			)
				return { status: "stale" };
			if (!markContinuation()) return { status: "limit" };
			if (!prepared(writer.ref)) return { status: "busy" };
			return {
				...receipt("continued", task),
				writerRef: writer.ref,
				handbackRef: handbackPin === pin ? writer.handbackRef : undefined,
			};
		}
		if (admitted && !task.turns?.includes(turnRef)) return { status: "stale" };
		if (observed && observed.taskId !== task.id) return { status: "stale" };
		if (observed?.writerRef !== writer.ref) {
			// Two native readers opened this same latest revision. Only the first
			// may install a draft. The other can inspect it without recording a turn.
			if (
				turnRef &&
				!admitted &&
				!explicit &&
				!handbackRef &&
				!isImport(task) &&
				!task.legacyWriter &&
				!pendingForTask(catalog, task) &&
				token(observed?.writerSession, DIGEST) &&
				writer.previousSession === observed.writerSession &&
				writer.sessionRef !== sessionRef &&
				writer.claimedPin === pin
			)
				return { status: "assigned", writerChanged: true };
			return { status: "stale" };
		}
		const upgrading = task.legacyWriter;
		const pending = pendingForTask(catalog, task);
		if (
			pending &&
			(catalog.unresolved?.includes(pending) || pending.expiresAt <= Date.now()) &&
			(upgrading || writer.sessionRef !== sessionRef || !writer.ref)
		)
			return { status: "unresolved", reason: "compacted" };
		let legacySettled = false;
		if (
			upgrading &&
			!restoreManualWriter(
				scope,
				home,
				paths,
				catalog,
				task,
				{
					pin,
					sessionRef,
					writerRef: observed?.writerRef,
				},
				legacyEnvelope,
			)
		) {
			const legacyDraft = openLegacyDraft(scope, home, legacyEnvelope);
			if (!settledLegacyDraft(paths, task, legacyDraft)) return { status: "unresolved" };
			recordLegacySettlement(task, legacyDraft);
			legacySettled = true;
		}
		if (pending && (writer.sessionRef !== sessionRef || !writer.ref))
			return { status: "unresolved", receipt: pending.id, client: pending.client };
		if (
			writer.sessionRef !== sessionRef &&
			task.writer?.claimedPin === pin &&
			!(handbackRef && writer.handbackRef === handbackRef && writer.previousSession === sessionRef)
		) {
			if (turnRef && !handbackRef && recoverableWriter(paths, catalog, task)) {
				// A redelivery can have a new native epoch for the same turn.
				task.turnBindings ??= {};
				task.turnBindings[turnRef] = null;
				return writeCatalog(paths, catalog)
					? { status: "assigned", recoverable: true }
					: { status: "limit" };
			}
			return { status: "assigned" };
		}
		if (
			handbackRef &&
			(handbackPin !== pin ||
				writer.handbackRef !== handbackRef ||
				writer.previousSession !== sessionRef)
		)
			return { status: "stale" };
		const writerRef = (writer.sessionRef === sessionRef && writer.ref) || opaqueId();
		const renewHandback = writer.ref === writerRef && writer.handbackRef && handbackPin !== pin;
		const continuing =
			!renewHandback && !upgrading && writer.ref === writerRef && (!turnRef || admitted);
		if (continuing && !markContinuation()) return { status: "limit" };
		if (!prepared(writerRef)) return { status: "busy" };
		if (continuing)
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
		return task && !task.retiredAt && !task.parkedAt && !task.runningAt
			? { pin: task.revisions[0].pin, writerRef: writerFor(task).ref }
			: undefined;
	} catch {
		return;
	}
}

/** Tombstone the exact task atomically. Retained pins record retirement without keeping payloads. */
export function retireHandoff(scope, taskId, options = {}) {
	return endHandoff(scope, taskId, options, false);
}

export function finishHandoff(scope, taskId, options) {
	return endHandoff(scope, taskId, options, true);
}

function endHandoff(
	scope,
	taskId,
	{ home = homedir(), observed, sessionRef, native, upgrade },
	finish,
) {
	if (!token(taskId, OPAQUE_ID)) return { status: "missing" };
	return updateStore(scope, home, (paths, catalog) => {
		const tasks = scopedTasks(catalog, paths);
		if (upgrade && (!native || catalog.version >= 3)) return { status: "stale" };
		const task = retirementTask(tasks, taskId);
		if (!task) return { status: "missing" };
		if (task.retiredAt) return { status: "retired" };
		if (task.parkedAt || task.runningAt) return { status: "stale" };
		if (
			observed &&
			(task.revisions[0].pin !== observed.pin || writerFor(task).ref !== observed.writerRef)
		)
			return { status: "stale" };
		if (taskId !== task.id && taskId !== task.revisions[0].pin) return { status: "stale" };
		// Transfer preserves the current pin. A former writer still knows both
		// the pin and the task ID, so neither proves it can close this assignment.
		if (
			pendingForTask(catalog, task) ||
			(sessionRef !== undefined &&
				(task.stoppedSessions?.includes(sessionRef) ||
					(task.projectReturned && !task.writer) ||
					!token(sessionRef, DIGEST) ||
					(task.writer && writerFor(task).sessionRef !== sessionRef)))
		)
			return { status: "stale" };
		let preview;
		if (native && catalog.version < 3) {
			const action = finish ? "done" : "withdraw";
			const continuation = migrationToken(
				readKey(paths),
				paths,
				catalog,
				native,
				upgrade,
				Date.now(),
				action,
				taskId,
				task,
			);
			if (!continuation || (upgrade && upgrade !== continuation)) return { status: "stale" };
			if (!upgrade) preview = { status: "confirm", continuation };
		}
		if (finish) {
			if (task.archivedAt) return { status: "stale" };
			if (!observed || !token(sessionRef, DIGEST) || writerFor(task).sessionRef !== sessionRef)
				return { status: "stale" };
			if (task.finishedAt) return { status: "finished" };
			markFinished(task);
			const status = commitChanges(paths, catalog, task.finishedAt, () => true, preview);
			if (status === "confirm") return preview;
			return { status: status === "ok" ? "finished" : status };
		}
		const sequence = catalog.sequence + 1;
		if (!Number.isSafeInteger(sequence)) return { status: "limit" };
		catalog.sequence = sequence;
		catalog.pendingRetirements ??= {};
		catalog.pendingRetirements[paths.scopeDigest] = { group: paths.groupDigest, sequence };
		catalog.reservations = catalog.reservations?.filter((row) => row.taskId !== task.id);
		erase(paths, catalog, task, sequence);
		trimRetired(catalog);
		const status = replaceCatalog(paths, catalog, preview);
		if (status === "confirm") return preview;
		return { status: status === "ok" ? "retired" : status };
	});
}

const ARCHIVE_AFTER = 14 * 86400000;
const migrationNotice =
	"Update every client before saving or organizing tasks. Older versions cannot read the new format.";

function active(task) {
	return !task.retiredAt && !task.archivedAt && !task.finishedAt && !task.parkedAt;
}

function busy(catalog, task) {
	return Boolean(
		task.runningAt ||
			task.managerLaunch ||
			task.legacyWriter ||
			(task.writer?.claimedPin && task.writer.claimedPin === task.revisions[0]?.pin) ||
			pendingForTask(catalog, task),
	);
}

function authTag(key, ...parts) {
	return createHmac("sha256", key)
		.update(JSON.stringify(parts))
		.digest()
		.subarray(0, 24)
		.toString("base64url");
}

function plain(value, max) {
	return (
		safeText(value, max) &&
		value.trim() === value &&
		!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}<>\x60]/u.test(value) &&
		safeRecap(value)
	);
}

function metaContext(task) {
	return Buffer.from(JSON.stringify(["pharaoh/handoff/task-v1", task.scope, task.id]));
}

function readTaskMeta(key, task) {
	return task.meta ? JSON.parse(openPayload(key, metaContext(task), task.meta)) : {};
}

function validateLinks(links = {}) {
	const { logicalId, parentId, groupId, interruptionId, blockedBy = [] } = links;
	if (
		!Array.isArray(blockedBy) ||
		blockedBy.length > 16 ||
		new Set(blockedBy).size !== blockedBy.length ||
		blockedBy.some((id) => !token(id, OPAQUE_ID)) ||
		[logicalId, parentId, groupId, interruptionId].some(
			(id) => id !== undefined && !token(id, OPAQUE_ID),
		) ||
		(logicalId && (parentId === logicalId || blockedBy.includes(logicalId)))
	)
		throw new Error("Invalid task links.");
	return { logicalId, parentId, groupId, interruptionId, blockedBy };
}

function validateAncestry(key, tasks, changed) {
	const parents = new Map();
	let focus;
	for (const task of tasks) {
		if (task.retiredAt || task.parkedAt) continue;
		const links = readTaskMeta(key, task).links;
		const id = links?.logicalId ?? task.id;
		if (parents.has(id) || links?.blockedBy?.includes(id))
			throw new Error("Invalid Handoff identity.");
		parents.set(id, links?.parentId);
		if (task === changed) focus = id;
	}
	const seen = new Set();
	for (let id = focus; id; id = parents.get(id)) {
		if (seen.has(id)) throw new Error("Circular Handoff branch.");
		seen.add(id);
	}
}

function saveTaskMeta(key, task, input, checkpoint) {
	const meta = readTaskMeta(key, task);
	if (!task.revisions.length && ["claude-code", "codex"].includes(input.sourceClient))
		meta.sourceClient = input.sourceClient;
	const links = validateLinks(input.links ?? meta.links);
	const alias = (id) => authTag(key, "task-link", task.scope, id);
	const native = checkpoint.nativeCards ?? [];
	const incomplete = (card) => !["completed", "deleted"].includes(card.status);
	const resolved = new Set(native.filter((card) => !incomplete(card)).map((card) => card.id));
	// Retention needs only opaque dependency matches, even on Free. Labels stay sealed.
	task.protection = {
		identity: alias(links.logicalId ?? task.id),
		needs: links.blockedBy.map(alias),
		waiting: native.some(
			(card) => incomplete(card) && card.blockedBy?.some((id) => !resolved.has(id)),
		),
	};
	meta.links = links;
	const edit = checkpoint.observedChanges?.[0];
	const basename = typeof edit?.path === "string" ? edit.path.split(/[/\\]/).at(-1) : undefined;
	const subject = native.find(
		(card) => incomplete(card) && card.evidence?.source === "claude-task",
	)?.label;
	const title =
		plain(basename, 96) && ["added", "modified", "removed"].includes(edit.change)
			? basename + " · " + edit.change
			: plain(subject, 96)
				? subject
				: undefined;
	if (title) meta.title = title;
	task.meta = sealPayload(key, metaContext(task), JSON.stringify(meta));
}

function confirmedResult(task) {
	return task.finishedAt && task.result && task.liveVerifiedAt && !task.parkedAt && !task.retiredAt;
}

function blockers(tasks) {
	const closed = new Set(
		tasks
			.filter(confirmedResult)
			.map((t) => t.protection?.identity)
			.filter(Boolean),
	);
	const protectedIds = new Set();
	for (const task of tasks.filter(active)) {
		const data = task.protection;
		if (!data) continue;
		if (data.waiting) protectedIds.add(data.identity);
		for (const need of data.needs)
			if (!closed.has(need)) {
				protectedIds.add(data.identity);
				protectedIds.add(need);
			}
	}
	return protectedIds;
}

function due(task, catalog, protectedIds, now) {
	// Legacy cards may have unresolved dependencies. Wait for the next verified
	// checkpoint to supply protection without opening sealed content for counts.
	if (!task.protection) return false;
	if (
		!active(task) ||
		task.pinned ||
		task.snoozedUntil > now ||
		busy(catalog, task) ||
		protectedIds.has(task.protection?.identity)
	)
		return false;
	const last = Math.max(task.progressAt ?? 0, task.graceAt ?? 0, task.snoozedUntil ?? 0);
	return last > 0 && now - last >= ARCHIVE_AFTER;
}

function projected(catalog, paths, now = Date.now()) {
	const tasks = scopedTasks(catalog, paths);
	const protectedIds = blockers(tasks);
	return tasks.map((task) => ({
		...task,
		archivedAt: due(task, catalog, protectedIds, now) ? now : task.archivedAt,
		snoozedUntil: task.snoozedUntil > now ? task.snoozedUntil : undefined,
	}));
}
function available(catalog, paths, task, now = Date.now()) {
	return (
		active(task) &&
		!(task.snoozedUntil > now) &&
		!due(task, catalog, blockers(scopedTasks(catalog, paths)), now)
	);
}

// The next successful membership write publishes the aged set at the higher sequence.
// Reads never change the committed IDs or sequence used by a mirror retry.
function applyAging(paths, catalog, now) {
	const tasks = scopedTasks(catalog, paths);
	const protectedIds = blockers(tasks);
	for (const task of tasks.filter(active)) {
		if (!task.progressAt && !task.graceAt && task.revisions.length) task.graceAt = now;
		if (task.snoozedUntil <= now) {
			task.graceAt = task.snoozedUntil;
			delete task.snoozedUntil;
		}
		if (!due(task, catalog, protectedIds, now)) continue;
		task.archivedAt = now;
		catalog.version = Math.max(3, catalog.version);
		pendingMembership(paths, catalog);
	}
}

function pendingMembership(paths, catalog) {
	catalog.pendingRetirements ??= {};
	catalog.pendingRetirements[paths.scopeDigest] = {
		group: paths.groupDigest,
		sequence: catalog.sequence + 1,
	};
}

function replayKey(scope, origin) {
	return createHash("sha256")
		.update(JSON.stringify([scope, origin]))
		.digest("hex");
}
function erased(catalog, paths, origin) {
	return origin && Object.hasOwn(catalog.erased ?? {}, replayKey(paths.scopeDigest, origin));
}
function managerContext(paths) {
	return Buffer.from(JSON.stringify(["handoff-manager-v1", paths.installation]));
}

function erase(paths, catalog, task, sequence) {
	// Old clients must not replay a deleted task or rewrite a manager ledger.
	catalog.version = Math.max(3, catalog.version);
	if (catalog.manager) {
		const key = readKey(paths);
		const context = managerContext(paths);
		const manager = JSON.parse(openPayload(key, context, catalog.manager));
		const pins = new Set(task.revisions.map((r) => r.pin));
		const affected = new Set();
		if (manager.prepared)
			manager.prepared = manager.prepared.filter((plan) => {
				if (
					!plan.taskIds?.includes(task.id) &&
					!plan.dispatch.selection.some((row) => pins.has(row.pin))
				)
					return true;
				affected.add(plan.runId);
				return false;
			});
		for (const run of manager.runs) {
			if (!run.assignments.some((a) => a.id === task.id)) continue;
			// Preserve the original membership even when the grant's pin has
			// already fallen off the bounded revision history.
			run.memberCount ??= run.assignments.length;
			affected.add(run.id);
			run.assignments = run.assignments.filter((assignment) => assignment.id !== task.id);
		}
		if (manager.batches)
			manager.batches = manager.batches.filter(
				(batch) =>
					!affected.has(batch.runId) &&
					!batch.taskIds?.includes(task.id) &&
					!batch.pins.some((pin) => pins.has(pin)),
			);
		catalog.manager = sealPayload(key, context, JSON.stringify(manager));
	}
	if (task.origin) {
		catalog.erased ??= {};
		catalog.erased[replayKey(task.scope, task.origin)] = true;
	}
	const tombstone = {
		scope: task.scope,
		id: task.id,
		group: task.group,
		retiredAt: sequence,
		revisions: task.revisions.map(({ pin }) => ({ pin })),
	};
	catalog.tasks[catalog.tasks.indexOf(task)] = tombstone;
}
function trimRetired(catalog) {
	const retired = catalog.tasks
		.filter((task) => task.retiredAt)
		.sort((a, b) => b.retiredAt - a.retiredAt);
	const expired = new Set(retired.slice(MAX_RETIRED_TASKS));
	catalog.tasks = catalog.tasks.filter((task) => !expired.has(task));
}

function commitChanges(paths, catalog, now, current, preview) {
	applyAging(paths, catalog, now);
	if (
		!Number.isSafeInteger(catalog.sequence + 1) ||
		scopedTasks(catalog, paths).filter(active).length > MAX_ACTIVE_TASKS
	)
		return "limit";
	pendingMembership(paths, catalog);
	catalog.version = Math.max(3, catalog.version);
	catalog.sequence++;
	trimRetired(catalog);
	if (!current()) return "unavailable";
	return replaceCatalog(paths, catalog, preview);
}

function resultContext(task) {
	return Buffer.from(
		JSON.stringify(["pharaoh/handoff/result-v1", task.scope, task.id, task.closureId]),
	);
}

function markFinished(task) {
	task.finishedAt = Date.now();
	task.closureId = opaqueId();
}

/** Manager-only closure. Finishing records no claim about publication. */
export function closeHandoffTask(scope, { taskId, pin, writerRef }, { home = homedir() } = {}) {
	return updateStore(scope, home, (paths, catalog) => {
		const task = scopedTasks(catalog, paths).find((task) => task.id === taskId);
		if (
			!task ||
			task.retiredAt ||
			task.runningAt ||
			task.managerLaunch ||
			task.parkedAt ||
			task.archivedAt ||
			!token(writerRef, OPAQUE_ID) ||
			task.writer?.ref !== writerRef ||
			task.revisions[0].pin !== pin
		)
			return { status: "stale" };
		if (task.finishedAt) return { status: "finished", closureId: task.closureId };
		if (pendingForTask(catalog, task)) return { status: "busy" };
		markFinished(task);
		const status = commitChanges(paths, catalog, task.finishedAt, () => true);
		return status === "ok" ? { status: "finished", closureId: task.closureId } : { status };
	});
}

function advancesResult(prior, result, pendingOperationId) {
	const previousId = prior.operationId ?? pendingOperationId;
	return Boolean(
		previousId &&
			previousId === result?.operationId &&
			resultStages.indexOf(prior.stage) < resultStages.indexOf(result.stage),
	);
}

/** Called only with verified evidence. Never authorize a result from a checkpoint pin alone. */
export function recordHandoffResultReceipt(
	scope,
	{ taskId, closureId, result },
	{ home = homedir() } = {},
) {
	return updateStore(scope, home, (paths, catalog) => {
		const task = scopedTasks(catalog, paths).find((task) => task.id === taskId);
		if (task?.parkedAt || task?.retiredAt || task?.runningAt || task?.managerLaunch)
			return { status: "stale" };
		const prior = task?.result;
		const status = recordResult(paths, catalog, task, closureId, result);
		if (status.status !== "recorded" || prior === task.result) return status;
		return { status: writeCatalog(paths, catalog) ? "recorded" : "limit" };
	});
}

function recordResult(paths, catalog, task, closureId, result) {
	if (
		!plain(result?.summary, 280) ||
		(result.reference !== undefined && !plain(result.reference, 240))
	)
		return { status: "invalidated" };
	if (!task?.finishedAt || !token(closureId, OPAQUE_ID) || closureId !== task.closureId)
		return { status: "stale" };
	const key = readKey(paths);
	const staged = result.stage !== undefined || result.operationId !== undefined;
	if (
		staged &&
		(!resultStages.includes(result.stage) ||
			!token(result.operationId, OPAQUE_ID) ||
			!result.reference)
	)
		return { status: "invalidated" };
	const pendingId = readTaskMeta(key, task).pendingOperationId;
	if (staged && pendingId && pendingId !== result.operationId) return { status: "stale" };
	const payload = JSON.stringify({
		summary: result.summary,
		reference: result.reference,
		stage: result.stage,
		operationId: result.operationId,
	});
	if (task.result) {
		const previous = openPayload(key, resultContext(task), task.result);
		if (previous === payload) return { status: "recorded" };
		const prior = JSON.parse(previous);
		if (!advancesResult(prior, result, pendingId)) return { status: "stale" };
	}
	if (staged) catalog.version = Math.max(4, catalog.version);
	if (result.stage === "live_verified") task.liveVerifiedAt = Date.now();
	task.result = sealPayload(key, resultContext(task), payload);
	return { status: "recorded" };
}

function taskState(task) {
	if (task.finishedAt) return "finished";
	if (task.archivedAt) return "archived";
	return task.snoozedUntil ? "later" : "ready";
}

function taskSummary(key, task, catalog) {
	const meta = readTaskMeta(key, task);
	const state = taskState(task);
	const links = validateLinks(meta.links);
	const result = task.result
		? JSON.parse(openPayload(key, resultContext(task), task.result))
		: undefined;
	const hold =
		busy(catalog, task) && active(task)
			? "An assignment or edit is still open."
			: task.protection?.waiting
				? "Waiting on a session card."
				: undefined;
	const dependencyOnly = !hold && links.blockedBy.length > 0;
	return {
		...links,
		taskId: task.id,
		pin: task.revisions[0].pin,
		sourceClient: meta.sourceClient,
		title:
			(meta.title ?? (isImport(task) ? "Imported task" : "Saved task")) +
			" · " +
			task.id.slice(0, 6),
		updatedAt: task.progressAt ?? task.graceAt ?? 0,
		state,
		pinned: Boolean(task.pinned),
		until: task.snoozedUntil,
		reason: dependencyOnly ? "Check dependencies before continuing." : hold,
		...(state === "ready" && dependencyOnly && { dependencyOnly }),
		result,
		nextAction:
			state === "ready"
				? "Check the current files against the saved work."
				: state === "finished"
					? undefined
					: "Restore this task to continue.",
	};
}

function branchTasks(root, tasks, key) {
	const links = tasks.map((task) => ({ task, ...validateLinks(readTaskMeta(key, task).links) }));
	const result = [root];
	for (let index = 0; index < result.length; index++) {
		const parent = links.find((item) => item.task === result[index]);
		const id = parent.logicalId ?? parent.task.id;
		for (const child of links)
			if (child.parentId === id && !result.includes(child.task)) result.push(child.task);
		if (result.length > MAX_ACTIVE_TASKS) break;
	}
	return result;
}

const stale = () => ({
	status: "stale",
	message: "Saved work changed. Open the list and review your selection again.",
});
const blocked = () => ({
	status: "blocked",
	message: "Check task state and finish any active edits before trying again.",
});
const limit = () => ({
	status: "limit",
	message:
		"Check available space and the limit of 16 active tasks. Archive or remove older work, then try again.",
});

// Reuse the deletion token's deadline and opaque pin size. For a native
// upgrade, authenticate the issuing turn too, so it cannot confirm itself.
// No pending state or user data is written to the installation.
function expiringToken(key, supplied, now, turnRef, purpose, ...parts) {
	const prior = supplied && Buffer.from(supplied, "base64url");
	const deadline = prior ? prior.readUInt32BE() : Math.floor(now / 1000) + 120;
	if (deadline <= now / 1000) return;
	const header = Buffer.alloc(turnRef ? 8 : 4);
	header.writeUInt32BE(deadline);
	if (turnRef) {
		const turn = Buffer.from(authTag(key, "turn", turnRef), "base64url").readUInt32BE();
		const issued = prior ? prior.readUInt32BE(4) : turn;
		if (prior && issued === turn) return;
		header.writeUInt32BE(issued, 4);
		parts.push(issued);
	}
	const tag = authTag(key, purpose, deadline, ...parts);
	return Buffer.concat([header, Buffer.from(tag, "base64url")], 24).toString("base64url");
}

function migrationToken(key, paths, catalog, native, supplied, now, ...selection) {
	const { client, sessionRef, generation, head, canOpen, turnRef } = native;
	if (!turnRef) return;
	return expiringToken(
		key,
		supplied,
		now,
		turnRef,
		"native-upgrade",
		client,
		sessionRef,
		paths.scopeDigest,
		generation,
		head,
		canOpen,
		catalog.version,
		catalog.sequence,
		...selection,
	);
}

/** One locked snapshot for both catalog adapters. Pins are never upgraded implicitly. */
function catalogVersion(key, paths, catalog, tasks, head, generation, canOpen) {
	return authTag(
		key,
		"tasks",
		paths.scopeDigest,
		head,
		generation,
		canOpen,
		tasks.map((task) => {
			const state = taskState(task);

			return [
				task.id,
				task.revisions[0].pin,
				task.writer,
				task.legacyWriter,
				task.runningAt,
				task.meta,
				task.protection,
				task.result,
				task.progressAt,
				task.graceAt,
				task.pinned,
				task.snoozedUntil,
				task.finishedAt,
				task.changedAt,
				state,
			];
		}),
		pendingEdits(catalog).filter((row) => row.scope === paths.scopeDigest),
	);
}

export function catalogHandoff(
	scope,
	request,
	{ home, generation, head, canOpen, current, managerSelection, native, expectLegacy },
) {
	const response = updateStore(scope, home, (paths, catalog) => {
		if (!current() || !generation || !head || typeof canOpen !== "boolean")
			return { status: "unavailable" };
		const now = Date.now();
		const key = readKey(paths, !catalog.sequence);
		const sourceClient = request.action === "list" ? request.sourceClient : undefined;
		const view = () => {
			const visible = projected(catalog, paths, now).filter(
				(task) => !task.retiredAt && !task.parkedAt,
			);
			// Detail and selection share the catalog version. Filter before counting or paging.
			const version = catalogVersion(key, paths, catalog, visible, head, generation, canOpen);
			const tasks = sourceClient
				? visible.filter((task) => readTaskMeta(key, task).sourceClient === sourceClient)
				: visible;
			const counts = { ready: 0, later: 0, archived: 0, finished: 0 };
			const states = Object.keys(counts);
			for (const task of tasks) counts[taskState(task)]++;
			tasks.sort(
				(a, b) =>
					states.indexOf(taskState(a)) - states.indexOf(taskState(b)) ||
					Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
					b.revisions[0].sequence - a.revisions[0].sequence,
			);
			return { tasks, summary: { status: "ok", counts, version, canOpen } };
		};
		const { tasks, summary } = view();
		const { version } = summary;
		const { action, pins, state, cursor, branch } = request;
		const migrating = native && catalog.version < 3;
		// A sibling may have upgraded the installation without changing this
		// branch's selection version while the deletion preview waited.
		if (expectLegacy && !migrating) return stale();
		const organize = ["archive", "restore", "pin", "unpin", "snooze"].includes(action);
		let preview;
		if (migrating && organize) {
			const supplied = request.version === version ? undefined : request.version;
			const continuation = migrationToken(
				key,
				paths,
				catalog,
				native,
				supplied,
				now,
				action,
				version,
				pins,
				request.until,
			);
			if (!continuation || (supplied && continuation !== supplied)) return stale();
			// A continuation is not a result version. No result confirmation
			// or mirror reconciliation is due until the mutation succeeds.
			if (!supplied) preview = { status: "confirm", continuation };
		} else if (
			request.version !== version &&
			(request.version !== undefined || !["list", "detail"].includes(action))
		)
			return stale();
		if (!canOpen && !["list", "delete"].includes(action))
			return {
				status: "denied",
				canOpen: false,
				counts: summary.counts,
				message: "Trial and Pro can open saved work.",
			};
		const summarize = (task) => taskSummary(key, task, catalog);
		if (action === "list") {
			if (catalog.version < 3) {
				summary.migrationRequired = true;
				summary.message = migrationNotice;
			}
			if (!canOpen) return summary;
			const filtered = state ? tasks.filter((task) => taskState(task) === state) : tasks;
			const next = (task) =>
				sourceClient
					? authTag(key, "page", version, state, sourceClient, task.id)
					: authTag(key, "page", version, state, task.id);
			const start = cursor ? filtered.findIndex((task) => next(task) === cursor) + 1 : 0;
			if (cursor && !start) return stale();
			const page = filtered.slice(start, start + 48);
			if (filtered.length > start + 48) summary.nextCursor = next(page.at(-1));
			return { ...summary, tasks: page.map(summarize) };
		}
		const selected = request.purge
			? tasks
			: (branch ? [branch] : pins).map((pin) =>
					tasks.find((task) => task.revisions[0].pin === pin),
				);
		if (!selected.length || selected.some((task) => !task)) return stale();
		// The manager needs exact details, including finished dependencies, and
		// validation of the open pins under the same lock and catalog version.
		const managing = managerSelection && action === "detail";
		if (managing && (branch || request.version !== version)) return stale();
		if (action === "select" || managing) {
			const open = managing ? selected.filter((task) => !task.finishedAt) : selected;
			if (managing && open.some((task) => task.protection?.waiting))
				return {
					status: "blocked",
					message: "An unresolved native task card is blocking this selection.",
				};
			if (open.some((task) => taskState(task) !== "ready" || busy(catalog, task))) return blocked();
			// Validate each sealed head and any imported brief before offering commands.
			// No checkpoint text is returned or used as a display label.
			for (const task of open) {
				JSON.parse(openCheckpoint(key, task, task.revisions[0]));
				if (isImport(task)) JSON.parse(openPayload(key, importContext(task), task.imported));
			}
		}
		if (action === "detail") {
			const matches = branch ? branchTasks(selected[0], tasks, key) : selected;
			if (matches.length > MAX_ACTIVE_TASKS) return limit();
			return { ...summary, tasks: matches.map(summarize) };
		}
		if (action === "select") {
			return {
				...summary,
				tasks: selected.map((task) => ({
					...summarize(task),
					command: "Pharaoh handoff resume " + task.revisions[0].pin,
				})),
			};
		}
		if (selected.some((task) => task.runningAt || (busy(catalog, task) && !task.finishedAt)))
			return blocked();
		if (action === "delete") {
			const selection = request.purge ? "purge" : pins;
			const confirmation = migrating
				? migrationToken(
						key,
						paths,
						catalog,
						native,
						request.confirmation,
						now,
						action,
						version,
						selection,
					)
				: expiringToken(key, request.confirmation, now, undefined, "delete", version, selection);
			if (!confirmation) return stale();
			if (!request.confirmation) {
				preview = {
					...summary,
					status: "confirm",
					confirmation,
					message: `Delete ${selected.length} saved task${selected.length === 1 ? "" : "s"} from this checkout and branch? Files and commits stay in place.`,
					...(canOpen && !request.purge ? { tasks: selected.map(summarize) } : {}),
				};
				if (!migrating) return preview;
				preview.continuation = confirmation;
			} else if (confirmation !== request.confirmation) return stale();
		} else {
			if (
				selected.some(
					(task) =>
						task.finishedAt || (action === "restore" ? taskState(task) === "ready" : !active(task)),
				)
			)
				return blocked();
			if (action === "snooze" && (!(request.until > now) || request.until > 8640000000000000))
				return { status: "invalid" };
		}
		for (const selectedTask of selected) {
			const task = catalog.tasks.find(
				(task) => task.scope === paths.scopeDigest && task.id === selectedTask.id,
			);
			task.changedAt = catalog.sequence + 1;
			switch (action) {
				case "delete":
					erase(paths, catalog, task, catalog.sequence + 1);
					break;
				case "restore":
					delete task.archivedAt;
					delete task.snoozedUntil;
					task.graceAt = now;
					break;
				case "archive":
					task.archivedAt = now;
					delete task.snoozedUntil;
					break;
				case "snooze":
					task.snoozedUntil = request.until;
					break;
				case "pin":
					task.pinned = true;
					break;
				case "unpin":
					delete task.pinned;
					break;
				default:
					return { status: "invalid" };
			}
		}
		const status = commitChanges(paths, catalog, now, current, preview);
		if (status === "confirm") return preview;
		if (status === "limit") return limit();
		if (status !== "ok") return { status };
		return {
			...view().summary,
			message:
				action === "delete" ? "Removed the selected saved context." : "Updated the selected tasks.",
		};
	});
	return ["busy", "invalidated"].includes(response.status) ? { status: "unavailable" } : response;
}

/** A local routing check keeps unmanaged interruptions free of authority requests.
 * The following hook must still authenticate both scopes before recording anything. */
export function hasNativeManagerSession(installation, { home, destination, client, sessionRef }) {
	try {
		const paths = installationPaths(installation, home);
		const ledger = readManagerLedger(paths);
		return (
			ledger?.runs.some((run) =>
				run.assignments.some(
					(a) =>
						!a.released &&
						a.expectedSession === sessionRef &&
						a.destination === destination &&
						a.provider === (client === "claude-code" ? "claude" : client),
				),
			) === true
		);
	} catch {
		return false;
	}
}

// This is a pacing hint only. The authenticated route and both consents
// still have to be checked before returning data or changing the writer.
export function nativeManagerLaunch(installation, { home, destination, client, sessionRef }, pin) {
	try {
		const ledger = readManagerLedger(installationPaths(installation, home));
		const matches = ledger?.runs.flatMap((run) =>
			run.paced && !run.paused
				? run.assignments.filter(
						(a) =>
							!a.released &&
							a.spawnAdmitted &&
							a.destination === destination &&
							a.provider === (client === "claude-code" ? "claude" : client),
					)
				: [],
		);
		if (matches?.length !== 1) return;
		const [a] = matches;
		if (pin && (a.pin !== pin || a.exit)) return;
		if (!a.expectedSession) return pin ? null : undefined;
		if (a.expectedSession === sessionRef) return a.launchId;
	} catch {
		return;
	}
}

function readManagerLedger(paths, { manager } = readCatalog(paths)) {
	if (manager === undefined) return;
	return JSON.parse(openPayload(readKey(paths), managerContext(paths), manager));
}

/** Recovery is only for a free destination and a session outside every assignment. */
export function unmanagedHandoffReader(installation, { home, destination, sessionRef }) {
	let paths;
	try {
		paths = installationPaths(installation, home);
	} catch (error) {
		return error.code === "ENOENT";
	}
	return unmanagedLedger(paths, { destination, sessionRef });
}

function unmanagedLedger(paths, { destination, sessionRef }, catalog) {
	try {
		const ledger = readManagerLedger(paths, catalog);
		if (ledger === undefined) return true;
		return ledger.runs.every((run) =>
			run.assignments.every(
				(assignment) =>
					typeof assignment.released === "boolean" &&
					["claude", "codex"].includes(assignment.provider) &&
					typeof assignment.destination === "string" &&
					isAbsolute(assignment.destination) &&
					(assignment.expectedSession === undefined || token(assignment.expectedSession, DIGEST)) &&
					assignment.expectedSession !== sessionRef &&
					(assignment.released || assignment.destination !== destination),
			),
		);
	} catch {
		// A missing key, an invalid envelope or an unreadable ledger cannot clear a fence.
		return false;
	}
}

/** Locate the single reservation in a verified destination. A match only locates
 * the origin; its current consent, native binding and writer are checked again at use. */
export function nativeManagerRoute(scope, { home, destination, client, sessionRef }) {
	try {
		const paths = storePaths(scope, home);
		const ledger = readManagerLedger(paths);
		if (!ledger) return;
		const assignments = ledger.runs.flatMap((run) => run.assignments);
		if (
			assignments.some(
				(a) => a.expectedSession === sessionRef && (a.released || a.destination !== destination),
			)
		)
			return { status: "denied" };
		const matches = assignments.filter((a) => !a.released && a.destination === destination);
		if (!matches.length) return;
		if (matches.length !== 1) return { status: "denied" };
		const a = matches[0];
		if (
			!a.originScope ||
			scopeKeys(a.originScope).groupDigest !== paths.groupDigest ||
			a.provider !== (client === "claude-code" ? "claude" : client) ||
			!a.spawnAdmitted
		)
			return { status: "denied" };
		if (!a.expectedSession) return { status: "starting" };
		if (a.expectedSession !== sessionRef) return { status: "denied" };
		return {
			status: "bound",
			origin: a.origin,
			originScope: a.originScope,
			originBaseline: a.originBaseline,
			baseline: a.baseline,
			destinationBranch: a.branch,
			launchId: a.launchId,
			generation: a.generation,
			consentGeneration: a.consentGeneration,
			head: a.head,
			destinationHead: a.destinationHead ?? a.head,
			destinationIdentity: a.destinationIdentity,
		};
	} catch (error) {
		if (error.code !== "ENOENT") return { status: "denied" };
	}
}

/** The enclosing checkout consent lock is acquired first. Callback writes are
 * discarded on throw, revocation, size overflow, or a failed atomic rename. */
export function withHandoffManagerState(scope, options, write, operation) {
	const { home, generation, current, canOpen } = options;
	if (!generation || canOpen !== true || !current())
		throw new Error("manager authority unavailable");
	const paths = storePaths(scope, home, write);
	const result = withLocalStateLock(paths.directory, paths.name, () => {
		const catalog = readCatalog(paths);
		const key = readKey(paths, write);
		const context = managerContext(paths);
		const state = catalog.manager
			? JSON.parse(openPayload(key, context, catalog.manager))
			: { runs: [] };
		const authority = authTag(key, "manager", paths.scopeDigest, generation);
		const task = (id) =>
			scopedTasks(catalog, paths).find(
				(item) => item.id === id && !item.retiredAt && !item.parkedAt,
			);
		const owns = (run, a) => {
			const item = task(a.id);
			return (
				state.runs.includes(run) &&
				run.assignments.includes(a) &&
				run.authority === authority &&
				item?.managerLaunch === a.launchId &&
				item.managerGeneration === a.generation
			);
		};
		const advanceGeneration = (item) => {
			const next = (item.managerGeneration ?? 0) + 1;
			if (!Number.isSafeInteger(next)) throw new Error("invalid writer generation");
			item.managerGeneration = next;
			return next;
		};
		const access = {
			authority,
			task,
			unfinishedPin: (pin) =>
				scopedTasks(catalog, paths).some(
					(item) =>
						!item.retiredAt && !item.parkedAt && !item.finishedAt && item.revisions[0]?.pin === pin,
				),
			title: (item) => item && taskSummary(key, item, catalog).title,
			objective(item) {
				if (!item || task(item.id) !== item) return;
				const { authored, imported } = openRevision(paths, item, item.revisions[0]).checkpoint;
				const bounded = (text) => (typeof text === "string" ? text.slice(0, 1_000) : undefined);
				return {
					task: bounded(authored?.task ?? imported?.objective ?? readTaskMeta(key, item).title),
					nextAction: bounded(authored?.nextAction ?? imported?.nextAction),
				};
			},
			currentGrant: (grant) => grant.authority === authority && current(),
			validate: (entry, grant) => {
				const tasks = projected(catalog, paths).filter((item) => !item.retiredAt && !item.parkedAt);
				const item = task(entry.id);
				if (!item || item.revisions[0].pin !== entry.pin) return false;
				if (!item.finishedAt) {
					const { baseline } = openRevision(paths, item, item.revisions[0]).checkpoint;
					if (
						baseline?.worktreeId !== scope.checkout ||
						baseline.branch !== scope.branch ||
						baseline.head !== options.head ||
						entry.head !== options.head
					)
						return false;
				}
				return (
					grant.version ===
						catalogVersion(key, paths, catalog, tasks, options.head, generation, canOpen) &&
					task(entry.id)?.revisions[0].pin === entry.pin &&
					current()
				);
			},
			snoozed: (item) => item.snoozedUntil > Date.now(),
			verifiedResult: (item) => {
				if (!item?.finishedAt || !item.result || !item.liveVerifiedAt) return null;
				const receipt = taskSummary(key, item, catalog).result;
				return receipt?.stage === "live_verified" && token(receipt.operationId, OPAQUE_ID)
					? receipt
					: null;
			},
			dependencyResult: (id) => {
				const candidates = scopedTasks(catalog, paths).filter(
					(item) =>
						!item.retiredAt &&
						!item.parkedAt &&
						(readTaskMeta(key, item).links?.logicalId ?? item.id) === id,
				);
				return candidates.length === 1 && Boolean(access.verifiedResult(candidates[0]));
			},
			pendingExternal: (item) => {
				if (!item?.finishedAt || access.verifiedResult(item)) return null;
				const receipt = item.result && taskSummary(key, item, catalog).result;
				return {
					stage: receipt?.stage ?? "finished",
					operationId:
						receipt?.operationId ?? readTaskMeta(key, item).pendingOperationId ?? item.closureId,
					...(receipt?.stage === "local_commit" && {
						reference: receipt.reference,
						summary: receipt.summary,
					}),
				};
			},
			reserveWriter(run, a) {
				const item = task(a.id);
				if (
					!write ||
					run.authority !== authority ||
					!item ||
					!available(catalog, paths, item) ||
					item.protection?.waiting ||
					busy(catalog, item) ||
					item.revisions[0].pin !== a.pin ||
					item.writer?.ref !== a.writer
				)
					return false;
				const meta = readTaskMeta(key, item);
				const links = validateLinks(meta.links);
				a.groupId = links.groupId ?? authTag(key, "manager-group", run.authority, run.id);
				a.logicalId = links.logicalId ?? item.id;
				if (links.parentId && a.parent !== links.parentId) return false;
				meta.links = validateLinks({
					...links,
					parentId: a.parent,
					logicalId: a.logicalId,
					groupId: a.groupId,
				});
				item.meta = sealPayload(key, metaContext(item), JSON.stringify(meta));
				validateAncestry(key, scopedTasks(catalog, paths), item);
				a.originScope = structuredClone(scope);
				// A continued destination can contain verified edits. The source
				// must still match the original checkout captured at first claim.
				a.originBaseline ??= a.baseline;
				a.priorWriter = structuredClone(writerFor(item));
				a.consentGeneration = generation;
				a.generation = advanceGeneration(item);
				item.managerLaunch = a.launchId;
				item.runningAt = Date.now();
				return true;
			},
			recordInterruption(run, source) {
				if (!write || !owns(run, source)) throw new Error("Interruption owner changed");
				const interruptionId = authTag(key, "manager-interruption", run.id, source.launchId);
				for (const a of run.assignments) {
					if (!owns(run, a) || a.released) continue;
					const item = task(a.id);
					const meta = readTaskMeta(key, item);
					a.interruptionId = interruptionId;
					meta.links = { ...validateLinks(meta.links), interruptionId };
					item.meta = sealPayload(key, metaContext(item), JSON.stringify(meta));
				}
			},
			releaseUnstarted(run, a) {
				if (!write || !owns(run, a) || a.spawnAdmitted) return false;
				const item = task(a.id);
				advanceGeneration(item);
				delete item.managerLaunch;
				delete item.runningAt;
				return true;
			},
			expectSession(run, a, sessionRef) {
				if (
					!write ||
					!current() ||
					!owns(run, a) ||
					run.paused ||
					a.exit ||
					a.released ||
					!token(sessionRef, DIGEST) ||
					(a.expectedSession && a.expectedSession !== sessionRef) ||
					task(a.id)?.stoppedSessions?.includes(sessionRef) ||
					state.runs.some((candidate) =>
						candidate.assignments.some(
							(other) => other !== a && other.expectedSession === sessionRef,
						),
					) ||
					(!a.expectedSession &&
						catalog.tasks.some(
							(item) =>
								item.writer?.sessionRef === sessionRef ||
								item.revisions.some((r) => r.sessionRef === sessionRef),
						))
				)
					return false;
				a.expectedSession = sessionRef;
				return true;
			},
			bindWriter(run, a, event) {
				if (
					!write ||
					!owns(run, a) ||
					event.session !== a.expectedSession ||
					task(a.id)?.stoppedSessions?.includes(event.session) ||
					!token(event.session, DIGEST) ||
					options.verifyEvent?.(a, event) !== true
				)
					return false;
				const item = task(a.id);
				if (a.session)
					return (
						a.session === event.session &&
						item.writer?.sessionRef === a.session &&
						item.writer.ref === a.managedWriter
					);
				a.managedWriter = opaqueId();
				item.writer = { sessionRef: event.session, ref: a.managedWriter, claimedPin: a.pin };
				return true;
			},
			supervisorAuthorized: (launchId) =>
				current() &&
				options.supervisorAuthorized?.(launchId) === true &&
				state.runs.some(
					(run) =>
						run.authority === authority &&
						run.assignments.some((a) => a.launchId === launchId && owns(run, a)),
				),
			verifyEvent: (run, a, event) =>
				write &&
				owns(run, a) &&
				(event.kind !== "opened" ||
					(a.deliveredPin === event.pin && a.session === event.session)) &&
				options.verifyEvent?.(a, event) === true &&
				current(),
			reviewedSettlement: (run, a, event) =>
				owns(run, a) && options.reviewedSettlement?.(a, event) === true,
			transferWriter(run, a, event) {
				if (
					!write ||
					!owns(run, a) ||
					options.reviewedSettlement?.(a, event) !== true ||
					!a.exit ||
					(!run.paused && !(run.batch && a.reviewedBatch)) ||
					a.operations.some((op) => !op.receipt) ||
					pendingForTask(catalog, task(a.id))
				)
					return false;
				const item = task(a.id);
				if (!token(a.priorWriter?.sessionRef, DIGEST) || item.revisions[0].pin !== a.currentPin)
					return false;
				const writer = writerFor(item);
				if (
					writer.sessionRef !== (a.session ?? a.priorWriter.sessionRef) ||
					writer.ref !== (a.session ? a.managedWriter : a.priorWriter.ref)
				)
					return false;
				if (event.finish) {
					if (!a.opened || !a.session || item.finishedAt) return false;
					markFinished(item);
					a.resultClosure = item.closureId;

					const local = options.localCommit?.(a);
					if (
						local &&
						recordResult(paths, catalog, item, item.closureId, {
							operationId: item.closureId,
							stage: "local_commit",
							reference: local,
							summary: "Local commit contains the observed edit.",
						}).status !== "recorded"
					)
						throw new Error("Local result could not be recorded");
					pendingMembership(paths, catalog);
					if (!Number.isSafeInteger(++catalog.sequence)) throw new Error("Catalog limit");
				}
				item.writer = { sessionRef: a.priorWriter.sessionRef, ref: opaqueId() };
				advanceGeneration(item);
				delete item.managerLaunch;
				delete item.runningAt;
				return true;
			},
			settleOrigin(a, op, event) {
				if (
					!state.runs.some((run) => owns(run, a)) ||
					!a.operations.includes(op) ||
					op.id !== event.operationId ||
					op.session !== event.session
				)
					return;
				const item = task(a.id);
				if (
					!write ||
					options.verifyEvent?.(a, event) !== true ||
					!item ||
					item.managerLaunch !== a.launchId ||
					op.pin !== item.revisions[0].pin ||
					op.baseline !== a.baseline ||
					!token(event.afterBaseline, DIGEST) ||
					!token(event.operationId, DIGEST)
				)
					return;
				const prior = writerFor(item);
				if (prior.sessionRef !== a.session || prior.ref !== a.managedWriter) return;
				const input = {
					sessionRef: prior.sessionRef,
					writerRef: prior.ref,
					expectedPin: op.pin,
					taskId: item.id,
					receiptId: event.operationId,
					turnRef: event.turnRef,
					cursor: item.observedCursor + 1,
					checkpoint: event.checkpoint,
					progress: true,
				};
				const checkpoint = checkpointInput(input);
				if (Buffer.byteLength(checkpoint) > MAX_CHECKPOINT) return;
				// The outer manager transaction commits the exact revision and its receipt together.
				const result = refreshCheckpoint(paths, catalog, item, input, checkpoint, () => true);
				if (!["saved", "unchanged"].includes(result.status)) return;
				return {
					taskId: item.id,
					previousPin: op.pin,
					pin: result.pin,
					baseline: event.afterBaseline,
				};
			},
			openOrigin(run, a, event) {
				if (
					!write ||
					!owns(run, a) ||
					run.paused ||
					a.exit ||
					!a.spawnAdmitted ||
					a.session !== event.session ||
					a.destination !== event.destination ||
					a.generation !== event.generation ||
					a.id !== event.taskId ||
					options.verifyEvent?.(a, event) !== true ||
					!current()
				)
					throw new Error("private delivery denied");
				const item = task(a.id);
				if (item.revisions[0].pin !== event.pin || a.pin !== event.pin)
					throw new Error("stale manager pin");
				const opened = openRevision(paths, item, item.revisions[0]);
				a.deliveredPin = opened.pin;
				return { taskId: opened.taskId, pin: opened.pin, checkpoint: opened.checkpoint };
			},
			canLaunch: (run, a) =>
				owns(run, a) &&
				!task(a.id).protection?.waiting &&
				task(a.id).revisions[0].pin === a.pin &&
				current(),
		};
		if (!current()) throw new Error("manager authority expired");
		const value = operation(state, access);
		if (value && typeof value.then === "function")
			throw new Error("manager transaction must be synchronous");
		if (!current()) throw new Error("manager authority expired");
		if (write) {
			catalog.manager = sealPayload(key, context, JSON.stringify(state));
			catalog.version = Math.max(4, catalog.version);
			if (!writeCatalog(paths, catalog)) throw new Error("manager ledger full");
		}
		return { value };
	});
	if (!result)
		throw Object.assign(new Error("manager ledger busy"), { code: "HANDOFF_STORE_BUSY" });
	return result.value;
}

/** Hold the writer fence until the synchronous move effect has completed. */
export function withHandoffMoveOwnership(
	scope,
	pin,
	operation,
	{ home = homedir(), observed } = {},
) {
	const paths = storePaths(scope, home);
	return withLocalStateLock(paths.directory, paths.name, () => {
		const match = selectTask(scopedTasks(readCatalog(paths), paths), pin);
		if (
			!match ||
			!active(match.task) ||
			match.task.runningAt ||
			match.task.managerLaunch ||
			match.task.snoozedUntil > Date.now()
		)
			return;
		if (
			observed &&
			(match.task.id !== observed.taskId ||
				match.task.revisions[0].pin !== observed.currentPin ||
				writerFor(match.task).ref !== observed.writerRef)
		)
			return;
		return { value: operation() };
	});
}

// Project moves share the checkpoint catalog's installation lock. A challenge's
// public key can travel. Its private key and the assignment snapshot stay sealed
// to this checkout. Only opaque IDs and digests are needed to recognize a replay.
const moveHash = (value) => createHash("sha256").update(value).digest("hex");
const moveDigest = (message) => moveHash(encodeProjectMove(message));
const moveContext = (paths, role, digest) =>
	Buffer.from(JSON.stringify(["pharaoh/handoff/project-v2", paths.scopeDigest, role, digest]));
const exportKey = (key) => key.export({ type: "pkcs8", format: "der" }).toString("base64url");
const privateKey = (key) =>
	createPrivateKey({ key: Buffer.from(key, "base64url"), format: "der", type: "pkcs8" });
const publicKey = (key) => key.export({ type: "spki", format: "der" }).toString("base64url");

function sealMove(ctx, role, message, state) {
	return sealPayload(
		ctx.key,
		moveContext(ctx.paths, role, moveDigest(message)),
		JSON.stringify(state),
	);
}
function readMove(ctx, role, digest, seal) {
	return JSON.parse(openPayload(ctx.key, moveContext(ctx.paths, role, digest), seal));
}
function moveScope(scope) {
	return { repo: scope.repo, githubRepoId: scope.githubRepoId, branch: scope.branch };
}
function sameMoveScope(ctx, message) {
	return (
		message.repo.toLowerCase() === ctx.scope.repo.toLowerCase() &&
		message.githubRepoId === ctx.scope.githubRepoId &&
		message.branch === ctx.scope.branch
	);
}

function syncMoves(paths) {
	// The key and any newly created directories must also survive a power loss.
	for (const path of [
		paths.key,
		paths.catalog,
		paths.directory,
		dirname(paths.directory),
		dirname(dirname(paths.directory)),
	]) {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}
}
function commitMove({ paths, catalog, current }, membership = false) {
	if (membership) {
		if (
			!Number.isSafeInteger(catalog.sequence + 1) ||
			scopedTasks(catalog, paths).filter(active).length > MAX_ACTIVE_TASKS
		)
			return "limit";
		pendingMembership(paths, catalog);
		catalog.sequence++;
	}
	// v4 can still withdraw a returned task by its former stable ID.
	catalog.version = Math.max(5, catalog.version);
	if (!current()) return "invalidated";
	try {
		if (!writeCatalog(paths, catalog)) return "limit";
		syncMoves(paths);
	} catch {
		// A rename may have completed before its acknowledgement failed. Never
		// issue another assignment on an uncertain write.
		if (JSON.stringify(readCatalog(paths)) !== JSON.stringify(catalog)) return "invalidated";
		syncMoves(paths);
	}
	return "ok";
}

// Every operation on an outstanding move needs the same, still parked, idle tree.
function parkedProjectStatus(ctx, send) {
	if (!send?.seal || send.scope !== ctx.id) return "stale";
	const tasks = scopedTasks(ctx.catalog, ctx.paths);
	for (const id of send.ids) {
		const task = tasks.find((t) => t.id === id);
		if (!task?.parkedAt || task.parkedFor !== send.digest || task.retiredAt) return "stale";
		if (task.managerLaunch || task.runningAt || pendingForTask(ctx.catalog, task))
			return "in-flight";
	}
}

// A fresh revision pin has 192 random bits. The request publishes a commitment
// to its digest, not the pin or even the preimage that must accompany the export.
function moveToken(domain, value) {
	return createHash("sha256")
		.update(JSON.stringify(["project-v2", domain, value]))
		.digest("base64url")
		.slice(0, 32);
}

// Ed25519 seeds use the RFC 8410 PKCS#8 prefix. Separate checkout and role
// keys make a signed request recoverable without reserving a catalog slot.
function projectKey(ctx, role) {
	const seed = createHmac("sha256", ctx.key)
		.update(JSON.stringify(["handoff-project-keys-v2", ctx.id, role]))
		.digest();
	return createPrivateKey({
		type: "pkcs8",
		format: "der",
		key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
	});
}
function projectFamily(ctx, signer, root) {
	return authTag(ctx.key, "project-family-v2", ctx.id, signer, root);
}

function projectRequest(ctx, assignment, send) {
	const receiver = projectKey(ctx, "receive");
	const message = signProjectMove(
		{
			version: 2,
			kind: "challenge",
			...moveScope(ctx.scope),
			nonce: moveToken("request", assignment),
			direction: send ? "return" : "export",
			assignment: send ? assignment : null,
			predecessor: send?.digest ?? null,
			generation: send ? 2 : 1,
			...(send && { recipient: publicKey(createPublicKey(receiver)) }),
		},
		send ? projectKey(ctx, "send") : receiver,
	);
	return { message, key: exportKey(receiver) };
}

function issueProject(ctx, pin, from) {
	const returning = pin !== undefined;
	if (returning ? from !== undefined : !token(from, OPAQUE_ID)) return { status: "invalidated" };
	const send = returning
		? ctx.sends.find((row) => row.scope === ctx.id && row.pin === pin && row.seal && !row.returning)
		: undefined;
	if (returning && !send) return { status: "missing" };
	const blocked = returning && parkedProjectStatus(ctx, send);
	if (blocked) return { status: blocked };
	const assignment = returning
		? readMove(ctx, "send", send.digest, send.seal).message.assignment
		: moveToken("revision", from);
	const { message } = projectRequest(ctx, assignment, send);
	return {
		status: "challenge",
		message,
		seal: sealMove(ctx, "challenge", message, { assignment }),
	};
}

function saveChallenge(ctx, { message, seal }) {
	if (message.kind !== "challenge" || !sameMoveScope(ctx, message))
		return { status: "invalidated" };
	const digest = moveDigest(message);
	readMove(ctx, "challenge", digest, seal);
	if (message.direction === "return") {
		const blocked = parkedProjectStatus(
			ctx,
			ctx.sends.find((row) => row.digest === message.predecessor),
		);
		if (blocked) return { status: blocked };
	}
	if (ctx.received.some((row) => row.destination === digest)) return { status: "stale" };
	// Persist the version fence and sync the installation key before publication.
	// Losing this file is harmless. Repeating the request reproduces its digest.
	const status = commitMove(ctx);
	return status === "ok" ? { status: "challenge", message } : { status };
}

function reviewedNode(ctx, task, root) {
	const meta = readTaskMeta(ctx.key, task);
	const links = validateLinks(meta.links);
	const checkpoint = openRevision(ctx.paths, task, task.revisions[0]).checkpoint;
	const source = checkpoint.imported;
	const authored = checkpoint.authored;
	const result = task.result && JSON.parse(openPayload(ctx.key, resultContext(task), task.result));
	if ((result?.stage === "live_verified") !== Boolean(task.liveVerifiedAt))
		throw new Error("Inconsistent completion evidence");
	const request = checkpoint.automatic ? portableRequest(authored?.task) : authored?.task;
	const objective = request ?? source?.objective ?? meta.title ?? null;
	const changes = checkpoint.observedChanges?.map(({ path }) => path) ?? [];
	// A task can touch more files than a project file may name. The latest come first.
	const refs = Array.from(new Set([...changes.filter(safePath), ...(source?.refs ?? [])])).slice(
		0,
		8,
	);
	return {
		id: links.logicalId ?? task.id,
		parentId: task === root ? null : links.parentId,
		blockedBy: links.blockedBy,
		...(meta.sourceClient && { sourceClient: meta.sourceClient }),
		...(links.groupId && { groupId: links.groupId }),
		...(links.interruptionId && { interruptionId: links.interruptionId }),
		title: meta.title ?? objective ?? "Saved task",
		objective,
		reason: source?.reason ?? null,
		blocker: source?.blocker ?? null,
		nextAction:
			authored?.nextAction ??
			source?.nextAction ??
			(refs.length ? "Check the saved edits and affected callers." : null),
		refs,
		...(task.finishedAt &&
			!result?.stage && { pendingOperationId: meta.pendingOperationId ?? task.closureId }),
		result: result ? { ...result, reference: result.reference ?? null } : null,
	};
}

function selectedProject(ctx, pin, challenge) {
	const { catalog, paths, key } = ctx;
	const returning = challenge.direction === "return";
	const prior =
		returning && ctx.received.find((row) => row.scope === ctx.id && row.ref === pin && row.seal);
	const tasks = scopedTasks(catalog, paths);
	const root = returning
		? tasks.find((t) => t.id === prior?.ids[0])
		: tasks.find((t) => t.revisions[0]?.pin === pin);
	if (!root || root.retiredAt || root.parkedAt) return { status: "missing" };
	if (returning) {
		if (
			!prior ||
			prior.ref !== challenge.assignment ||
			prior.digest !== challenge.predecessor ||
			prior.generation + 1 !== challenge.generation ||
			prior.signer !== challenge.signer
		)
			return { status: "stale" };
	}
	const tree = branchTasks(
		root,
		tasks.filter((item) => !item.retiredAt && !item.parkedAt),
		key,
	);
	if (tree.length > MAX_ACTIVE_TASKS) return { status: "limit" };
	const now = Date.now();
	for (const task of tree) {
		if (
			task.retiredAt ||
			task.parkedAt ||
			task.archivedAt ||
			task.snoozedUntil > now ||
			(!task.finishedAt && !available(catalog, paths, task, now)) ||
			(task.finishedAt && !token(task.closureId, OPAQUE_ID)) ||
			task.protection?.waiting ||
			task.runningAt ||
			task.managerLaunch ||
			(!task.finishedAt && busy(catalog, task)) ||
			pendingForTask(catalog, task)
		)
			return { status: "in-flight" };
		if (
			returning
				? !prior.ids.includes(task.id)
				: task.projectHolder || (isImport(task) && !task.projectReturned)
		)
			return { status: "stale" };
	}
	if (returning && tree.length !== prior.ids.length) return { status: "stale" };
	return { status: "selected", tree, root, prior, snapshot: moveHash(JSON.stringify(tree)) };
}

function sendProject(ctx, input) {
	const { challenge, pin } = input;
	if (!token(pin, OPAQUE_ID) || challenge.kind !== "challenge" || !sameMoveScope(ctx, challenge))
		return { status: "invalidated" };
	const assignment = challenge.assignment ?? moveToken("revision", pin);
	if (challenge.nonce !== moveToken("request", assignment)) return { status: "wrong-sender" };
	const destination = moveDigest(challenge);
	const existing = ctx.sends.find((row) => row.destination === destination);
	if (existing) {
		if (existing.pin !== pin || input.action !== "prepare") return { status: "stale" };
		const blocked = parkedProjectStatus(ctx, existing);
		return blocked ? { status: blocked } : { status: "parked", pin };
	}
	const selected = selectedProject(ctx, pin, challenge);
	if (selected.status !== "selected") return selected;
	const { tree, root, prior, snapshot } = selected;
	if (input.action === "prepare") {
		const writer = prior
			? privateKey(readMove(ctx, "holder", prior.digest, prior.seal).key)
			: projectKey(ctx, "send");
		try {
			const nodes = tree.map((task) => reviewedNode(ctx, task, root));
			const family = projectFamily(ctx, challenge.signer, nodes[0].id);
			const acknowledged = !prior && ctx.received.find((row) => row.family === family)?.digest;
			const message = signProjectMove(
				{
					version: 2,
					kind: "project",
					...(acknowledged && { acknowledged }),
					...moveScope(ctx.scope),
					direction: challenge.direction,
					assignment,
					generation: challenge.generation,
					predecessor: challenge.predecessor,
					recipient: challenge.recipient ?? challenge.signer,
					destination,
					head: input.head,
					edits: input.edits,
					nodes,
				},
				writer,
			);
			return {
				status: "prepared",
				message,
				seal: sealMove(ctx, "send", message, { message, key: exportKey(writer), snapshot }),
			};
		} catch {
			return { status: "invalid-brief" };
		}
	}
	const digest = moveDigest(input.message);
	const sealed = readMove(ctx, "send", digest, input.seal);
	if (sealed.snapshot !== snapshot || sealed.message.destination !== destination)
		return { status: "stale" };
	if (!Number.isSafeInteger(input.expiresAt) || Date.now() >= input.expiresAt)
		return { status: "expired" };
	for (const task of tree) {
		task.parkedAt = Date.now();
		task.parkedFor = digest;
	}
	ctx.sends.push({
		scope: ctx.id,
		pin,
		digest,
		destination,
		ids: tree.map((task) => task.id),
		returning: Boolean(prior),
		predecessor: prior?.digest,
		seal: input.seal,
	});
	// An older return remains spent even after the same local IDs come home again.
	for (const row of ctx.received) {
		if (row.scope === ctx.id && row.ids.some((id) => tree.some((task) => task.id === id))) {
			delete row.seal;
			row.parked = true;
		}
	}
	const status = commitMove(ctx, true);
	return status === "ok" ? { status: "parked", pin } : { status };
}

function retryProject(ctx, pin) {
	const row = ctx.sends.find((item) => item.scope === ctx.id && item.pin === pin && item.seal);
	if (!row) return { status: "missing" };
	const blocked = parkedProjectStatus(ctx, row);
	if (blocked) return { status: blocked };
	const { message } = readMove(ctx, "send", row.digest, row.seal);
	syncMoves(ctx.paths);
	return { status: "parked", message, pin };
}

function currentProject(ctx, row) {
	const base = { status: "accepted", ref: row.ref };
	if (row.parked) return { ...base, state: "parked" };
	const scope = projected(ctx.catalog, ctx.paths);
	const tasks = row.ids.map((id) => scope.find((t) => t.id === id));
	if (tasks.some((t) => !t || t.retiredAt)) return { ...base, state: "retired" };
	if (tasks.some((t) => t.parkedAt)) return { ...base, state: "parked" };
	if (tasks.every(confirmedResult)) return { ...base, state: "complete" };
	const done = new Set(tasks.filter(confirmedResult).map((t) => t.protection.identity));
	// Children are staged in breadth-first order. Start with an unblocked leaf.
	const ready = tasks
		.reverse()
		.find(
			(t) =>
				active(t) &&
				!t.snoozedUntil &&
				!busy(ctx.catalog, t) &&
				!t.protection.waiting &&
				t.protection.needs.every((id) => done.has(id)),
		);
	return ready
		? { ...base, state: "ready", pin: ready.revisions[0].pin }
		: { ...base, state: "blocked" };
}

function installProjectNode(ctx, message, node, task, baseline, priorTasks) {
	const { catalog, key, paths } = ctx;
	const sessionRef = moveHash(
		JSON.stringify(["handoff-project-v2", ctx.id, message.destination, node.id]),
	);
	if (!task) {
		task = { id: opaqueId(), scope: ctx.id, revisions: [], events: [] };
		// Repeated exports replace acknowledged parked rows. Read exclusions
		// from the scoped snapshot taken before cleanup, by logical task.
		const identity = authTag(key, "task-link", ctx.id, node.id);
		const excluded = priorTasks
			.filter((row) => row.protection?.identity === identity)
			.flatMap((row) => row.stoppedSessions ?? []);
		if (excluded.length) task.stoppedSessions = [...new Set(excluded)];
		catalog.tasks.push(task);
	} else {
		if (task.origin && !task.projectReturned) {
			catalog.erased ??= {};
			catalog.erased[replayKey(ctx.id, task.origin)] = true;
		}
		for (const key of [
			"writer",
			"parkedAt",
			"parkedFor",
			"finishedAt",
			"liveVerifiedAt",
			"closureId",
			"result",
			"legacyWriter",
			"runningAt",
			"cardTurn",
		])
			delete task[key];
	}
	task.origin = `import:${sessionRef}`;
	task.projectHolder = message.direction === "export";
	task.projectReturned = !task.projectHolder;
	task.imported = sealPayload(
		key,
		importContext(task),
		JSON.stringify({
			version: 1,
			...moveScope(ctx.scope),
			head: message.head,
			localEdits: message.edits.changes.length ? "observed" : "none-observed-in-inspected-files",
			objective: node.objective,
			reason: node.reason,
			blocker: node.blocker,
			nextAction: node.nextAction,
			refs: node.refs,
		}),
	);
	const original = readTaskMeta(key, task).links;
	const links = {
		logicalId: node.id,
		parentId: node.parentId ?? original?.parentId,
		blockedBy: node.blockedBy,
		groupId: node.groupId ?? original?.groupId,
		interruptionId: node.interruptionId ?? original?.interruptionId,
	};
	const result = appendCheckpoint(
		paths,
		catalog,
		task,
		{
			sessionRef,
			cursor: 0,
			eventId: sessionRef,
			progress: true,
			links,
			sourceClient: node.sourceClient,
		},
		baseline,
		key,
		() => true,
	);
	if (result.status !== "saved") return;
	const meta = readTaskMeta(key, task);
	task.meta = sealPayload(
		key,
		metaContext(task),
		JSON.stringify({ ...meta, title: node.title, pendingOperationId: node.pendingOperationId }),
	);
	// The local closure rotates. Only the reviewed external operation follows the task.
	if (node.result || node.pendingOperationId) markFinished(task);
	if (node.result?.stage || node.pendingOperationId) catalog.version = Math.max(4, catalog.version);
	if (node.result) {
		if (node.result.stage === "live_verified") task.liveVerifiedAt = task.finishedAt;
		task.result = sealPayload(
			key,
			resultContext(task),
			JSON.stringify({
				...node.result,
				reference: node.result.reference ?? undefined,
			}),
		);
	}
	return task.id;
}

function receiveProject(ctx, { action, message, baseline, expiresAt }) {
	const { catalog, paths } = ctx;
	if (message.kind !== "project" || !sameMoveScope(ctx, message))
		return { status: "wrong-destination" };
	const digest = moveDigest(message);
	if (action === "accept" && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()))
		return { status: "expired" };
	const previous = ctx.received.find((row) => row.destination === message.destination);
	if (previous) {
		if (previous.scope !== ctx.id || previous.digest !== digest)
			return { status: "wrong-destination" };
		syncMoves(paths);
		return currentProject(ctx, previous);
	}
	const returning = message.direction === "return";
	const family = projectFamily(ctx, message.signer, message.nodes[0].id);
	const prior = ctx.received.find((row) => row.family === family);
	if (prior?.previous?.digest === digest)
		return { status: "accepted", ref: message.assignment, state: "parked" };
	// Reconstruct the exact signed request from this checkout's key. It remains
	// verifiable after any number of failed or abandoned publications.
	const holder = projectRequest(
		ctx,
		message.assignment,
		returning ? { digest: message.predecessor } : undefined,
	);
	if (
		moveDigest(holder.message) !== message.destination ||
		publicKey(createPublicKey(privateKey(holder.key))) !== message.recipient
	)
		return { status: "wrong-destination" };
	const tasks = scopedTasks(catalog, paths);
	let send, old;
	if (returning) {
		send = ctx.sends.find(
			(row) =>
				row.scope === ctx.id && row.digest === message.predecessor && row.seal && !row.returning,
		);
		const blocked = parkedProjectStatus(ctx, send);
		if (blocked) return { status: blocked };
		const { message: source } = readMove(ctx, "send", send.digest, send.seal);
		if (
			source.recipient !== message.signer ||
			source.assignment !== message.assignment ||
			source.generation + 1 !== message.generation ||
			source.nodes.length !== message.nodes.length
		)
			return { status: "stale" };
		old = send.ids.map((id) => tasks.find((task) => task.id === id));
		for (const [index, node] of message.nodes.entries()) {
			const prior = source.nodes[index];
			if (
				prior.id !== node.id ||
				prior.parentId !== node.parentId ||
				(prior.pendingOperationId &&
					prior.pendingOperationId !== (node.pendingOperationId ?? node.result?.operationId)) ||
				(prior.result &&
					JSON.stringify(prior.result) !== JSON.stringify(node.result) &&
					!advancesResult(prior.result, node.result, prior.pendingOperationId))
			)
				return { status: "stale" };
		}
	} else {
		// Only the original sender can acknowledge our last return. The next
		// export carries that signed digest, closing the old retry window.
		if (prior) {
			send = ctx.sends.find(
				(row) => row.scope === ctx.id && row.returning && row.predecessor === prior.digest,
			);
			if (!prior.parked || !send || message.acknowledged !== send.digest)
				return { status: "stale" };
			const blocked = parkedProjectStatus(ctx, send);
			if (blocked) return { status: blocked };
		} else if (message.acknowledged !== undefined) return { status: "stale" };
		if (ctx.received.some((row) => row.scope === ctx.id && row.ref === message.assignment))
			return { status: "stale" };
	}
	const identities = new Set(
		message.nodes.map((node) => authTag(ctx.key, "task-link", ctx.id, node.id)),
	);
	if (
		tasks.some(
			(task) => !task.parkedAt && !task.retiredAt && identities.has(task.protection?.identity),
		)
	)
		return { status: "stale" };
	if (action === "lookup") return { status: "waiting" };
	if (
		baseline?.version !== 1 ||
		baseline.worktreeId !== ctx.scope.checkout ||
		baseline.branch !== message.branch ||
		baseline.head !== message.head ||
		!Array.isArray(baseline.dirty) ||
		!Array.isArray(baseline.gaps) ||
		baseline.gaps.includes("worktree-changed")
	)
		return { status: "invalidated" };
	const encoded = JSON.stringify({ baseline });
	if (Buffer.byteLength(encoded) > MAX_CHECKPOINT) return { status: "limit" };
	const activeCount = projected(catalog, paths).filter(active).length;
	if (
		activeCount + message.nodes.filter((node) => !node.result && !node.pendingOperationId).length >
		MAX_ACTIVE_TASKS
	)
		return { status: "limit" };
	if (!returning && send) {
		// These exact parked revisions were acknowledged. Keep a bounded receipt
		// for replay, never a second live tree or its encrypted retry payload.
		catalog.tasks = catalog.tasks.filter(
			(task) => task.scope !== ctx.id || !send.ids.includes(task.id),
		);
	}
	const ids = [];
	for (const [i, node] of message.nodes.entries()) {
		const id = installProjectNode(ctx, message, node, old?.[i], encoded, tasks);
		if (!id) return { status: "limit" };
		ids.push(id);
	}
	const row = {
		scope: ctx.id,
		destination: message.destination,
		digest,
		ref: message.assignment,
		generation: message.generation,
		signer: message.signer,
		ids,
	};
	row.family = family;
	if (send) ctx.sends.splice(ctx.sends.indexOf(send), 1);
	if (!returning) row.seal = sealMove(ctx, "holder", message, holder);
	if (prior) {
		row.previous = { digest: prior.digest };
		ctx.received.splice(ctx.received.indexOf(prior), 1);
	}
	ctx.received.push(row);
	if (Date.now() >= expiresAt) return { status: "expired" };
	const status = commitMove(ctx, true);
	return status === "ok" ? currentProject(ctx, row) : { status };
}

/** Execute exactly one reviewed move transition under the installation lock. */
export function projectHandoff(scope, input, { home = homedir(), current } = {}) {
	return updateStore(scope, home, (paths, catalog) => {
		if (!current?.()) return { status: "invalidated" };
		catalog.moves ??= { sends: [], received: [] };
		const { sends, received } = catalog.moves;
		const ctx = {
			paths,
			catalog,
			scope,
			id: paths.scopeDigest,
			current,
			key: readKey(paths, !catalog.sequence),
			sends,
			received,
		};
		switch (input.action) {
			case "challenge":
				return issueProject(ctx, input.pin, input.from);
			case "pending":
				return saveChallenge(ctx, input);
			case "prepare":
			case "park":
				return sendProject(ctx, input);
			case "retry":
				return retryProject(ctx, input.pin);
			case "lookup":
			case "accept":
				return receiveProject(ctx, input);
			default:
				return { status: "invalidated" };
		}
	});
}
