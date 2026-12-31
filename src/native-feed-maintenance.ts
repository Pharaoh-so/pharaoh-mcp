/** Bounded background preparation for native context; no source bytes leave this process. */
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	deriveFeedCohortKey,
	feedCheckoutIdentity,
	feedServerOrigin,
	readFeedSignInGeneration,
	resolveFeedCheckout,
	resolveFeedProfile,
} from "../runtime/feed-identity.mjs";
import {
	ensureFeedRoot,
	feedHash,
	feedLock,
	readFeedJSON,
	writeFeedJSON,
} from "../runtime/feed-io.mjs";
import {
	createFeedStore,
	FEED_EVENT_BYTES,
	type FeedAccessProof,
	type FeedFinding,
	type FeedObservation,
	feedPayloadBytes,
	formatFeedEvent,
} from "../runtime/feed-store.mjs";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import { readCredentials } from "./credentials.js";
import type { VerifiedCheckout } from "./local/dispatch.js";
import { fingerprintLocalSources, resolveLocalCheckout } from "./local/scope.js";
import { installedLocalAnalyzer } from "./local/worker-host.js";

const hasControl = (value: string) => [...value].some((character) => character.charCodeAt(0) < 32);
const MAX_JOB_BYTES = 16_384;
const LEASE_MS = 5_000;
const RUN_MS = 4_600;
// Native hooks hold a cohort's state lock for milliseconds; a busy lock is not a scope change.
const LOCK_RETRIES = 10;
const LOCK_RETRY_MS = 5;
const REFRESH_MS = 30_000;
const PROOF_MS = 60_000;
const RESPONSE_BYTES = 1_024;
const MAX_WATCHED = 32;
const PRODUCER_PART_BYTES = 24 * 1024;
const BATCH_SIZE = 4;
const SLUG = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;

/** Trusted installed hook inputs. Local paths are never serialized in an HTTP request. */
export interface FeedMaintenanceJob {
	/** Registered native adapter. */
	client: "codex" | "claude-code";
	/** Opaque managed registration UUID. */
	registration: string;
	/** Sign-in that queued this job; replacement invalidates queued work. */
	signIn: string;
	/** Exact cohort that queued this job, never recomputed into another scope. */
	cohort: string;
	/** Configured service, validated independently of repository contents. */
	server: string;
	/** Exact configured server option tokens, including explicit default. */
	serverArgv: string[];
	/** Canonical checkout selected by the native hook. */
	checkout: string;
	/** Native root tree whose hook requested maintenance. */
	rootId: string;
	/** Optional isolated installation home. */
	home?: string;
	/** Optional isolated credential file. */
	credentialsPath?: string;
}

/** Injectable IO boundaries for deterministic source-clean tests. */
export interface FeedMaintenanceOptions {
	/** HTTP transport; production uses pharaohFetch (hybrid-only TLS) with redirects disabled. */
	fetch?: typeof fetch;
	/** Wall clock for leases and proof expiry. */
	now?: () => number;
	/** Cancellation inherited from the bounded native launcher. */
	signal?: AbortSignal;
	/** Same-process monotonic deadline, taken before launcher input/import. */
	deadline?: number;
	/** Verified checkout resolver; production uses the pinned local reader. */
	resolveCheckout?: (cwd: string) => VerifiedCheckout | null;
	/** Hash a confined capture. */
	fingerprint?: (
		checkout: VerifiedCheckout,
		paths: string[],
		deadline: number,
	) => Map<string, string | null> | undefined;
	/** Fixed Git metadata only; absence or changes suppress this snapshot. */
	provenance?: (checkout: VerifiedCheckout, deadline: number) => FeedProvenance | undefined;
	/** Real private store with optional failure injection in source-clean tests. */
	store?: ReturnType<typeof createFeedStore>;
}

interface FeedProvenance {
	/** Exact commit read from the verified checkout's HEAD. */
	head: string;
	/** Current branch, or null for a detached HEAD. */
	branch: string | null;
}

interface Admission {
	cohort: string;
	signIn: string;
	id: string;
	startedAt: number;
	inFlightUntil: number;
	refreshAttemptAt: number | null;
}

interface WatchedPath {
	path: string;
	rootId: string;
	hash?: string | null;
	sampledAt: number;
}

interface PendingTransition {
	id: string;
	rootId: string;
	agentId: string;
	path: string;
	hash: string | null;
	head: string;
	branch: string | null;
}

function transitionFinding(
	transition: PendingTransition,
	cohort: string,
	authorizationIdentity: string,
): FeedFinding {
	return {
		cohort,
		authorizationIdentity,
		rootId: transition.rootId,
		// Sampling establishes the bytes on disk, including when restoring an older queue.
		agentId: "unknown",
		kind: "invalidation",
		summary: "Saved file changed. Author unknown.",
		references: [transition.path],
		provenance: {
			head: transition.head,
			...(transition.branch ? { branch: transition.branch } : {}),
			...(transition.hash ? { fingerprint: transition.hash } : {}),
		},
		dedupeKey: feedHash(`transition:${transition.id}`),
	};
}

function validJob(value: FeedMaintenanceJob): boolean {
	return Boolean(
		value &&
			JSON.stringify(value).length <= MAX_JOB_BYTES &&
			["codex", "claude-code"].includes(value.client) &&
			typeof value.registration === "string" &&
			validScopeIds(value) &&
			typeof value.checkout === "string" &&
			validRootId(value.rootId) &&
			feedServerOrigin(value.server) &&
			Array.isArray(value.serverArgv),
	);
}

function validScopeIds(value: FeedMaintenanceJob): boolean {
	return /^[a-f0-9-]{36}$/.test(value.signIn ?? "") && /^[a-f0-9]{64}$/.test(value.cohort ?? "");
}

function validRootId(rootId: unknown): boolean {
	return (
		typeof rootId === "string" && rootId.length > 0 && rootId.length <= 256 && !hasControl(rootId)
	);
}

function readAdmissions(root: string, now: number): Admission[] {
	const raw = readFeedJSON(join(root, "maintenance.json"), MAX_JOB_BYTES) as {
		version?: unknown;
		entries?: unknown;
	} | null;
	if (!raw) return [];
	if (raw.version !== 1 || !Array.isArray(raw.entries) || raw.entries.length > 64)
		throw new Error("Invalid maintenance state.");
	return (raw.entries as Admission[]).filter(
		(entry) =>
			entry &&
			typeof entry.cohort === "string" &&
			typeof entry.signIn === "string" &&
			typeof entry.id === "string" &&
			Number.isFinite(entry.startedAt) &&
			Number.isFinite(entry.inFlightUntil) &&
			(entry.refreshAttemptAt === null || Number.isFinite(entry.refreshAttemptAt)) &&
			Math.max(entry.startedAt, entry.refreshAttemptAt ?? 0) > now - PROOF_MS,
	);
}

function claimRun(root: string, cohort: string, signIn: string, refresh: boolean, now: number) {
	return feedLock(
		root,
		() => {
			const entries = readAdmissions(root, now);
			const prior = entries.find((entry) => entry.cohort === cohort && entry.signIn === signIn);
			if (prior && (prior.inFlightUntil > now || prior.startedAt > now - LEASE_MS)) return null;
			if (!prior && entries.length >= 64) return null;
			const canRefresh =
				refresh && (!prior?.refreshAttemptAt || prior.refreshAttemptAt <= now - REFRESH_MS);
			const entry: Admission = {
				cohort,
				signIn,
				id: randomUUID(),
				startedAt: now,
				inFlightUntil: now + LEASE_MS,
				refreshAttemptAt: canRefresh ? now : (prior?.refreshAttemptAt ?? null),
			};
			writeFeedJSON(
				root,
				"maintenance.json",
				{ version: 1, entries: [...entries.filter((item) => item !== prior), entry] },
				MAX_JOB_BYTES,
			);
			return { entry, refresh: canRefresh };
		},
		"maintenance.lock",
		now,
	);
}

function releaseRun(root: string, owned: Admission, now: number) {
	feedLock(
		root,
		() => {
			const entries = readAdmissions(root, now);
			const entry = entries.find((item) => item.id === owned.id && item.cohort === owned.cohort);
			if (!entry) return;
			entry.inFlightUntil = 0;
			writeFeedJSON(root, "maintenance.json", { version: 1, entries }, MAX_JOB_BYTES);
		},
		"maintenance.lock",
		now,
	);
}

function ownsRun(root: string, owned: Admission, now: number): boolean {
	return readAdmissions(root, now).some(
		(entry) => entry.id === owned.id && entry.cohort === owned.cohort && entry.inFlightUntil > now,
	);
}

async function boundedResponse(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) return null;
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			bytes += next.value.byteLength;
			if (bytes > RESPONSE_BYTES) return null;
			chunks.push(next.value);
		}
		return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requestSignal(parent: AbortSignal | undefined, timeoutMs: number) {
	const timed = AbortSignal.timeout(timeoutMs);
	const controller = new AbortController();
	const abort = () => controller.abort();
	timed.addEventListener("abort", abort, { once: true });
	parent?.addEventListener("abort", abort, { once: true });
	if (timed.aborted || parent?.aborted) abort();
	return {
		abort,
		signal: controller.signal,
		dispose() {
			timed.removeEventListener("abort", abort);
			parent?.removeEventListener("abort", abort);
		},
	};
}

function parseAccess(
	value: unknown,
	repo: string,
): Pick<FeedAccessProof, "actor" | "owner" | "repo" | "epoch"> | null {
	if (!isRecord(value)) return null;
	const row = value;
	if (
		Object.keys(row).sort().join() !== "accessEpoch,githubUserId,repoSlug,tenantId,version" ||
		row.version !== 1 ||
		!isPositiveInteger(row.githubUserId) ||
		!isTenantId(row.tenantId) ||
		!isRepoSlugFor(row.repoSlug, repo) ||
		!isPositiveInteger(row.accessEpoch)
	)
		return null;
	return {
		actor: Number(row.githubUserId),
		owner: row.tenantId,
		repo: row.repoSlug,
		epoch: Number(row.accessEpoch),
	};
}

function isPositiveInteger(value: unknown): boolean {
	return Number.isSafeInteger(value) && Number(value) >= 1;
}

function isTenantId(value: unknown): value is string {
	return typeof value === "string" && Boolean(value) && value.length <= 128;
}

function isRepoSlugFor(value: unknown, repo: string): value is string {
	return (
		typeof value === "string" && SLUG.test(value) && value.toLowerCase() === repo.toLowerCase()
	);
}

function watchers(value: unknown): WatchedPath[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is WatchedPath =>
			Boolean(
				entry &&
					typeof entry.path === "string" &&
					entry.path.length <= 512 &&
					!entry.path.includes("\\") &&
					!hasControl(entry.path) &&
					!entry.path.startsWith("/") &&
					entry.path.split("/").every((part: string) => part && part !== "." && part !== "..") &&
					typeof entry.rootId === "string" &&
					entry.rootId.length <= 256 &&
					Number.isFinite(entry.sampledAt) &&
					(entry.hash === undefined || entry.hash === null || /^[a-f0-9]{64}$/.test(entry.hash)),
			),
		)
		.slice(-MAX_WATCHED)
		.map(({ path, rootId, hash, sampledAt }) => ({ path, rootId, hash, sampledAt }));
}

function watchBytes(watches: WatchedPath[]): number {
	return feedPayloadBytes(JSON.stringify(watches));
}

function trimWatches(watches: WatchedPath[]): boolean {
	if (watchBytes(watches) <= PRODUCER_PART_BYTES) return false;
	while (watchBytes(watches) > PRODUCER_PART_BYTES) watches.shift();
	return true;
}

function readProvenance(checkout: VerifiedCheckout, deadline: number): FeedProvenance | undefined {
	const git = (args: string[]) => {
		const remaining = Math.floor(deadline - performance.now());
		if (remaining < 10) return;
		return spawnSync(
			"/usr/bin/git",
			["--no-optional-locks", "--no-pager", "-c", "core.fsmonitor=false", ...args],
			{
				cwd: checkout.root,
				env: {
					GIT_CONFIG_NOSYSTEM: "1",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_NO_LAZY_FETCH: "1",
					GIT_TERMINAL_PROMPT: "0",
					GIT_ALLOW_PROTOCOL: "",
				},
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				shell: false,
				timeout: Math.min(500, remaining),
				killSignal: "SIGKILL",
				maxBuffer: 4_096,
			},
		);
	};
	const head = git(["rev-parse", "--verify", "HEAD"]);
	if (
		!head ||
		head.error ||
		head.status !== 0 ||
		!/^(?:[a-f0-9]{40}|[a-f0-9]{64})\n$/.test(head.stdout)
	)
		return;
	const branch = branchName(git(["symbolic-ref", "--quiet", "--short", "HEAD"]));
	if (branch === undefined) return;
	return { head: head.stdout.trim(), branch };
}

/** The checked-out branch, null for a detached HEAD, or undefined when Git's answer is unusable. */
function branchName(branch: SpawnSyncReturns<string> | undefined): string | null | undefined {
	if (!branch || branch.error || ![0, 1].includes(branch.status ?? -1)) return;
	const name = branch.status === 1 ? null : branch.stdout.trim();
	if (name !== null && (!name || name.length > 256 || hasControl(name))) return;
	return name;
}

/** One producer pass over a checkout's watches, shared by its steps. */
interface ProducerPass {
	cohort: string;
	signIn: string;
	authorizationIdentity: string;
	store: ReturnType<typeof createFeedStore>;
	revision: FeedProvenance;
	current: () => boolean;
	deadline: number;
	selected: WatchedPath[];
	pending: PendingTransition[];
	observations: FeedObservation[];
	pendingEdit: (entry: WatchedPath) => FeedObservation | undefined;
	cursor: number;
	sampledAt: number;
	gap: boolean;
}

function prepareUpdates(
	cohort: string,
	signIn: string,
	authorizationIdentity: string,
	checkout: VerifiedCheckout,
	store: ReturnType<typeof createFeedStore>,
	fingerprint: NonNullable<FeedMaintenanceOptions["fingerprint"]>,
	provenance: NonNullable<FeedMaintenanceOptions["provenance"]>,
	now: () => number,
	current: () => boolean,
	deadline: number,
) {
	if (!current()) return;
	const before = store.readProducerState({ cohort });
	const revision = provenance(checkout, deadline);
	if (!revision) return;
	if (branchMoved(before, revision)) {
		store.clearFeedScope({ cohort, authorizationIdentity });
		return;
	}
	const watched = watchers(before?.watched);
	let gap = before?.publicationGap === true;
	const pending = restoredTransitions(before?.pendingTransitions);
	const observations = store.readObservations({ cohort });
	addObservedWatches(watched, observations);
	const selected = watched.slice(-MAX_WATCHED);
	gap = trimWatches(selected) || gap;
	const pendingEdit = (entry: WatchedPath) => latestEdit(observations, entry);
	const cursor = savedCursor(before);
	const paths = samplePaths(selected, pendingEdit, cursor);
	if (performance.now() >= deadline) return;
	const sampledAt = now();
	const hashes = paths.length
		? fingerprint(checkout, paths, deadline)
		: new Map<string, string | null>();
	if (!hashes || !current() || performance.now() >= deadline) return;
	const pass: ProducerPass = {
		cohort,
		signIn,
		authorizationIdentity,
		store,
		revision,
		current,
		deadline,
		selected,
		pending,
		observations,
		pendingEdit,
		cursor,
		sampledAt,
		gap,
	};
	applySample(pass, hashes, recheckRevision(provenance, checkout, pass));
}

function branchMoved(
	before: ReturnType<ReturnType<typeof createFeedStore>["readProducerState"]>,
	revision: FeedProvenance,
): boolean {
	return Object.hasOwn(before ?? {}, "branch") && before?.branch !== revision.branch;
}

/** Saved transitions that still parse. */
function restoredTransitions(value: unknown): PendingTransition[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter(isPendingTransition)
		.slice(0, MAX_WATCHED)
		.map(({ id, rootId, agentId, path, hash, head, branch }) => ({
			id,
			rootId,
			agentId,
			path,
			hash,
			head,
			branch,
		}));
}

function isPendingTransition(entry: PendingTransition): entry is PendingTransition {
	return Boolean(
		entry &&
			/^[a-f0-9-]{36}$/.test(entry.id) &&
			(entry.hash === null ||
				(typeof entry.hash === "string" && /^[a-f0-9]{64}$/.test(entry.hash))) &&
			watchers([{ path: entry.path, rootId: entry.rootId, hash: entry.hash, sampledAt: 0 }])
				.length === 1 &&
			validAgentId(entry.agentId) &&
			/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.head) &&
			validBranch(entry.branch),
	);
}

function validAgentId(agentId: unknown): boolean {
	return (
		typeof agentId === "string" &&
		agentId.length > 0 &&
		agentId.length <= 256 &&
		!hasControl(agentId)
	);
}

function validBranch(branch: unknown): boolean {
	return (
		branch === null || (typeof branch === "string" && branch.length <= 256 && !hasControl(branch))
	);
}

function addObservedWatches(watched: WatchedPath[], observations: FeedObservation[]) {
	for (const observation of observations) {
		for (const path of observation.paths) {
			if (!watched.some((entry) => entry.rootId === observation.rootId && entry.path === path))
				watched.push({ rootId: observation.rootId, path, sampledAt: 0 });
		}
	}
}

/** The newest edit of a watch that came after its last sample. */
function latestEdit(observations: FeedObservation[], entry: WatchedPath) {
	return [...observations]
		.reverse()
		.find(
			(observation) =>
				observation.kind === "edit" &&
				observation.rootId === entry.rootId &&
				observation.paths.includes(entry.path) &&
				observation.createdAt > entry.sampledAt,
		);
}

function savedCursor(before: ReturnType<ReturnType<typeof createFeedStore>["readProducerState"]>) {
	return Number.isSafeInteger(before?.cursor) ? Number(before?.cursor) : 0;
}

/** Up to a batch of paths: pending edits first, then the watches in rotation from the cursor. */
function samplePaths(
	selected: WatchedPath[],
	pendingEdit: (entry: WatchedPath) => FeedObservation | undefined,
	cursor: number,
): string[] {
	const rotated = selected.length
		? [...selected.slice(cursor % selected.length), ...selected.slice(0, cursor % selected.length)]
		: [];
	const ordered = [...selected.filter(pendingEdit), ...rotated];
	return [...new Set(ordered.map((entry) => entry.path))].slice(0, BATCH_SIZE);
}

/** After the capture: whether the checkout still has the sampled revision. Undefined when unknown. */
function recheckRevision(
	provenance: NonNullable<FeedMaintenanceOptions["provenance"]>,
	checkout: VerifiedCheckout,
	{ revision, current, deadline }: ProducerPass,
): "same" | "moved" | undefined {
	if (performance.now() >= deadline) return;
	const afterRevision = provenance(checkout, deadline);
	if (!current() || performance.now() >= deadline) return;
	if (
		!afterRevision ||
		afterRevision.branch !== revision.branch ||
		afterRevision.head !== revision.head
	)
		return "moved";
	return "same";
}

/** Record the sample's transitions and baselines, persist them, publish, then acknowledge reads. */
function applySample(
	pass: ProducerPass,
	hashes: Map<string, string | null>,
	recheck: "same" | "moved" | undefined,
) {
	if (!recheck) return;
	if (recheck === "moved") {
		pass.store.clearFeedScope({
			cohort: pass.cohort,
			authorizationIdentity: pass.authorizationIdentity,
		});
		return;
	}
	recordTransitions(pass, hashes);
	pass.gap = trimWatches(pass.selected) || pass.gap;
	const persist = () => persistProducerState(pass);
	if (!persist() || !publishTransitions(pass, persist)) return;
	acknowledgeSettled(pass);
}

/** Queue a transition for each changed watch and move its baseline to this sample. */
function recordTransitions(pass: ProducerPass, hashes: Map<string, string | null>) {
	for (const entry of pass.selected) {
		if (!hashes.has(entry.path)) continue;
		const hash = hashes.get(entry.path);
		if (hash === undefined) continue;
		const edit = pass.pendingEdit(entry);
		if (entry.hash !== undefined ? entry.hash !== hash : Boolean(edit)) {
			const queued = queueTransition(pass, entry, hash);
			if (queued !== "queued") pass.gap = true;
			if (queued === "deferred") continue;
		}
		entry.hash = hash;
		entry.sampledAt = pass.sampledAt;
	}
}

/** "deferred" keeps the old baseline so the change is seen again; "gap" moves it on. */
function queueTransition(
	pass: ProducerPass,
	entry: WatchedPath,
	hash: string | null,
): "queued" | "gap" | "deferred" {
	if (pass.pending.length >= MAX_WATCHED) return "deferred";
	const transition: PendingTransition = {
		id: randomUUID(),
		rootId: entry.rootId,
		agentId: "unknown",
		path: entry.path,
		hash,
		head: pass.revision.head,
		branch: pass.revision.branch,
	};
	// An impossible packet is a coverage gap, not a perpetually retrying item.
	if (!fitsTransition(transition, pass.cohort, pass.authorizationIdentity)) return "gap";
	if (
		Buffer.byteLength(JSON.stringify([...pass.pending, transition]), "utf8") > PRODUCER_PART_BYTES
	)
		return "deferred";
	pass.pending.push(transition);
	return "queued";
}

// A transition and its new baseline persist together before publication. Its
// stable attempt ID survives failure, but a later recurrence gets a new ID.
function persistProducerState(pass: ProducerPass) {
	if (!pass.current() || performance.now() >= pass.deadline) return false;
	return pass.store.updateProducerState({
		cohort: pass.cohort,
		signIn: pass.signIn,
		authorizationIdentity: pass.authorizationIdentity,
		state: {
			version: 1,
			branch: pass.revision.branch,
			head: pass.revision.head,
			watched: pass.selected,
			cursor: (pass.cursor + BATCH_SIZE) % Math.max(pass.selected.length, 1),
			pendingTransitions: pass.pending,
			publicationGap: pass.gap,
		},
	});
}

/** Publish pending transitions in order. False when the pass must stop. */
function publishTransitions(pass: ProducerPass, persist: () => boolean): boolean {
	for (const transition of [...pass.pending]) {
		if (!pass.current() || performance.now() >= pass.deadline) return false;
		const finding = transitionFinding(transition, pass.cohort, pass.authorizationIdentity);
		if (!pass.store.publishFinding(finding)) continue;
		pass.pending = pass.pending.filter((entry) => entry.id !== transition.id);
		if (!persist()) return false;
	}
	return true;
}

/** Base reads only register interests; an edit needs a sample taken since. */
function acknowledgeSettled(pass: ProducerPass) {
	const { selected, observations } = pass;
	if (!pass.current()) return;
	const completed = observations.filter(
		(observation) =>
			observation.kind === "read" ||
			observation.paths.every((path) =>
				selected.some(
					(entry) =>
						entry.rootId === observation.rootId &&
						entry.path === path &&
						entry.sampledAt >= observation.createdAt,
				),
			),
	);
	pass.store.acknowledgeObservations({
		cohort: pass.cohort,
		authorizationIdentity: pass.authorizationIdentity,
		ids: completed.map((entry) => entry.id),
	});
}

function fitsTransition(
	transition: PendingTransition,
	cohort: string,
	authorizationIdentity: string,
): boolean {
	return (
		feedPayloadBytes(
			formatFeedEvent({
				...transitionFinding(transition, cohort, authorizationIdentity),
				id: transition.id,
				sequence: 0,
				createdAt: 0,
			}),
		) <= FEED_EVENT_BYTES
	);
}

/** A maintenance run's admitted scope, shared by its steps. */
interface MaintenanceRun {
	job: FeedMaintenanceJob;
	options: FeedMaintenanceOptions;
	deadline: number;
	now: () => number;
	credentialsPath: string;
	scopeOptions: { home?: string; credentialsPath: string; now: () => number };
	signIn: string;
	issuer: string;
	cohort: string;
	checkoutIdentity: string;
	current: () => boolean;
}

type Analyzer = ReturnType<typeof installedLocalAnalyzer>;

/**
 * Refresh one checkout's short-lived authorization and prepare at most four
 * confined hashes. Failure is quiet and cannot restore a replaced sign-in.
 * @param job Inputs from a registered native hook, validated again here.
 * @param options Deterministic test boundaries; production uses pinned local IO.
 * @returns Whether this run held the maintenance lease; not a delivery receipt.
 */
export async function runFeedMaintenance(
	job: FeedMaintenanceJob,
	options: FeedMaintenanceOptions = {},
): Promise<boolean> {
	const deadline = Math.min(options.deadline ?? Infinity, performance.now() + RUN_MS);
	let root: string | undefined;
	let admission: ReturnType<typeof claimRun> = null;
	const request: { dispose?: () => void } = {};
	const now = options.now ?? Date.now;
	try {
		const admitted = admittedJob(job, options, deadline, now);
		if (!admitted) return false;
		root = ensureFeedRoot(admitted.scopeOptions);
		const run: MaintenanceRun = { ...admitted, current: currentCheck(admitted) };
		if (!run.current()) return false;
		const store = feedStore(run);
		const prior = priorAccess(run, store);
		admission = claimMaintenance(root, run, prior.proof);
		if (!admission) return false;
		const owned = admission.entry;
		const leaseCurrent = () => root !== undefined && ownsRun(root, owned, now());
		await maintainCheckout(run, store, prior, admission.refresh, leaseCurrent, request);
		return true;
	} catch {
		return false;
	} finally {
		request.dispose?.();
		if (root && admission) {
			try {
				releaseRun(root, admission.entry, now());
			} catch {
				/* Optional work must not affect the client. */
			}
		}
	}
}

/** The job's scope once its sign-in, server, checkout and cohort still match; otherwise null. */
function admittedJob(
	job: FeedMaintenanceJob,
	options: FeedMaintenanceOptions,
	deadline: number,
	now: () => number,
): Omit<MaintenanceRun, "current"> | null {
	if (blocked(job, options, deadline)) return null;
	const credentialsPath = credentialsFile(job);
	const scopeOptions = { home: job.home, credentialsPath, now };
	const signIn = readFeedSignInGeneration(scopeOptions);
	const issuer = feedServerOrigin(job.server);
	if (
		!signIn ||
		signIn !== job.signIn ||
		!issuer ||
		resolveFeedCheckout(job.checkout) !== job.checkout
	)
		return null;
	const cohort = deriveFeedCohortKey({ ...job, signIn });
	if (!cohort || cohort !== job.cohort) return null;
	const checkoutIdentity = feedCheckoutIdentity(job.checkout);
	if (!checkoutIdentity) return null;
	return {
		job,
		options,
		deadline,
		now,
		credentialsPath,
		scopeOptions,
		signIn,
		issuer,
		cohort,
		checkoutIdentity,
	};
}

function blocked(
	job: FeedMaintenanceJob,
	options: FeedMaintenanceOptions,
	deadline: number,
): boolean {
	return !validJob(job) || performance.now() >= deadline || Boolean(options.signal?.aborted);
}

function feedStore({ options, scopeOptions }: MaintenanceRun) {
	return options.store ?? createFeedStore(scopeOptions);
}

/** Take the run's lease; it may refresh access when no proof is saved or it is due to expire. */
function claimMaintenance(
	root: string,
	{ cohort, signIn, now }: MaintenanceRun,
	proof: FeedAccessProof | null,
) {
	return claimRun(root, cohort, signIn, !proof || proof.expiresAt - now() <= REFRESH_MS, now());
}

function credentialsFile(job: FeedMaintenanceJob): string {
	return job.credentialsPath ?? join(job.home ?? homedir(), ".pharaoh", "credentials.json");
}

/** Whether the run may still act: time, sign-in, checkout, server, cancellation and profile. */
function currentCheck(run: Omit<MaintenanceRun, "current">): () => boolean {
	const { job, options, deadline, now, credentialsPath, scopeOptions, signIn, issuer } = run;
	return () =>
		performance.now() < deadline &&
		readFeedSignInGeneration(scopeOptions) === signIn &&
		feedCheckoutIdentity(job.checkout) === run.checkoutIdentity &&
		feedServerOrigin(readCredentials(credentialsPath)?.sse_url) === issuer &&
		!options.signal?.aborted &&
		resolveFeedProfile({
			...scopeOptions,
			client: job.client,
			registration: job.registration,
			cohort: run.cohort,
			event: "PostToolUse",
			now: now(),
		}).admit;
}

/** The saved proof and authorization; a proof for another checkout identity clears its scope. */
function priorAccess(
	{ cohort, checkoutIdentity }: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
) {
	let proof = store.readAccessProof({ cohort });
	const authorization = store.currentAuthorizationIdentity({ cohort });
	if (proof && proof.checkoutIdentity !== checkoutIdentity) {
		if (authorization) store.clearFeedScope({ cohort, authorizationIdentity: authorization });
		proof = null;
	}
	return { proof, authorization };
}

/** Verify the checkout, refresh access when admitted to, then produce from current proof. */
async function maintainCheckout(
	run: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
	prior: ReturnType<typeof priorAccess>,
	refresh: boolean,
	leaseCurrent: () => boolean,
	request: { dispose?: () => void },
) {
	const analyzer =
		run.options.resolveCheckout && run.options.fingerprint ? undefined : installedLocalAnalyzer();
	const checkout = verifiedCheckout(run, analyzer);
	if (!checkout || !run.current()) return;
	if (priorRepoMoved(run, store, prior, checkout)) return;
	if (refresh && !(await refreshAccess(run, store, checkout, leaseCurrent, request))) return;
	const authorizationIdentity = currentAuthorization(run, store, checkout);
	if (authorizationIdentity)
		produce(run, store, checkout, analyzer, authorizationIdentity, leaseCurrent);
}

function verifiedCheckout(run: MaintenanceRun, analyzer: Analyzer) {
	const resolveCheckout: NonNullable<FeedMaintenanceOptions["resolveCheckout"]> =
		run.options.resolveCheckout ??
		((cwd: string) => {
			if (!analyzer) return null;
			const evidence = resolveLocalCheckout(cwd, analyzer.reader, run.deadline);
			return evidence.kind === "checkout" ? evidence.checkout : null;
		});
	const checkout = resolveCheckout(run.job.checkout);
	if (!checkout || checkout.root !== run.job.checkout || !SLUG.test(checkout.repoSlug)) return null;
	return checkout;
}

/** A saved proof for another repository clears its scope and ends the run. */
function priorRepoMoved(
	{ cohort }: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
	prior: ReturnType<typeof priorAccess>,
	checkout: VerifiedCheckout,
): boolean {
	if (!prior.proof || prior.proof.repo.toLowerCase() === checkout.repoSlug.toLowerCase())
		return false;
	if (prior.authorization)
		store.clearFeedScope({ cohort, authorizationIdentity: prior.authorization });
	return true;
}

/**
 * Retry a store step that a hook's brief lock can refuse. Without this, a burst of worker
 * boundaries right after connect drops the first proof for a full refresh interval.
 */
async function whenUnlocked<T>(step: () => T, deadline: number): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		const result = step();
		if (result || attempt >= LOCK_RETRIES || performance.now() + LOCK_RETRY_MS >= deadline)
			return result;
		await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
	}
}

/** Ask Pharaoh for fresh access proof. False when the run must stop. */
async function refreshAccess(
	run: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
	checkout: VerifiedCheckout,
	leaseCurrent: () => boolean,
	request: { dispose?: () => void },
): Promise<boolean> {
	const { cohort, current, deadline } = run;
	const readRevision = () => store.readScopeRevision({ cohort });
	let credentials = readCredentials(run.credentialsPath);
	if (!credentials || !current() || performance.now() >= deadline) return false;
	// The first read stays synchronous, so an unlocked store starts the request at once.
	let expectedRevision = readRevision();
	if (!expectedRevision) {
		expectedRevision = await whenUnlocked(readRevision, deadline);
		// An opt-out, sign-out or token rotation can land during the wait: check again first.
		credentials = readCredentials(run.credentialsPath);
		if (!credentials || !current() || performance.now() >= deadline) return false;
	}
	if (!expectedRevision) return false;
	const requestStartedAt = run.now();
	const signalled = requestSignal(
		run.options.signal,
		Math.max(1, Math.min(2_000, Math.floor(deadline - performance.now()))),
	);
	request.dispose = signalled.dispose;
	const response = await postFeedAccess(run, credentials.access_token, checkout, signalled.signal);
	const revision = await whenUnlocked(readRevision, deadline);
	if (!current() || !leaseCurrent() || revision !== expectedRevision) return false;
	if ([401, 402, 403, 409, 410].includes(response.status)) {
		void response.body?.cancel().catch(() => {});
		// A denial must clear the scope even if a hook holds the lock at that moment.
		await whenUnlocked(() => store.clearFeedScope({ cohort, expectedRevision }), deadline);
		return false;
	}
	if (response.status !== 200) {
		void response.body?.cancel().catch(() => {});
		return true;
	}
	return publishAccess(
		run,
		store,
		checkout,
		response,
		requestStartedAt,
		expectedRevision,
		leaseCurrent,
	);
}

function postFeedAccess(
	{ issuer, options }: MaintenanceRun,
	accessToken: string,
	checkout: VerifiedCheckout,
	signal: AbortSignal,
) {
	return (options.fetch ?? pharaohFetch)(new URL("/api/local/v1/feed-access", issuer), {
		method: "POST",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ version: 1, repoSlug: checkout.repoSlug }),
		redirect: "error",
		cache: "no-store",
		signal,
	});
}

/** Save the access Pharaoh answered as proof. False when the run must stop. */
async function publishAccess(
	run: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
	checkout: VerifiedCheckout,
	response: Response,
	requestStartedAt: number,
	expectedRevision: string,
	leaseCurrent: () => boolean,
): Promise<boolean> {
	const access = parseAccess(await boundedResponse(response), checkout.repoSlug);
	if (!run.current() || !leaseCurrent() || !access || run.now() >= requestStartedAt + PROOF_MS)
		return false;
	const proof = {
		version: 1 as const,
		...access,
		issuer: run.issuer,
		signIn: run.signIn,
		checkout: checkout.root,
		checkoutIdentity: run.checkoutIdentity,
		requestedAt: requestStartedAt,
		expiresAt: requestStartedAt + PROOF_MS,
	};
	const saved = () =>
		run.current() &&
		leaseCurrent() &&
		run.now() < proof.expiresAt &&
		store.putAccessProof({ cohort: run.cohort, expectedRevision, proof });
	return Boolean(await whenUnlocked(saved, run.deadline));
}

/** The authorization this run produces under, or null when its proof no longer holds. */
function currentAuthorization(
	{ cohort, current, checkoutIdentity }: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
	checkout: VerifiedCheckout,
) {
	const authorizationIdentity = store.currentAuthorizationIdentity({ cohort });
	const proof = store.readAccessProof({ cohort });
	if (
		!current() ||
		!proof ||
		proof.checkoutIdentity !== checkoutIdentity ||
		proof.repo.toLowerCase() !== checkout.repoSlug.toLowerCase() ||
		!authorizationIdentity
	)
		return null;
	return authorizationIdentity;
}

/** Prepare saved-file updates. */
function produce(
	run: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
	checkout: VerifiedCheckout,
	analyzer: Analyzer,
	authorizationIdentity: string,
	leaseCurrent: () => boolean,
) {
	const { options, cohort, now, deadline } = run;
	const currentScope = () =>
		run.current() &&
		leaseCurrent() &&
		store.currentAuthorizationIdentity({ cohort }) === authorizationIdentity;
	const fingerprint: NonNullable<FeedMaintenanceOptions["fingerprint"]> =
		options.fingerprint ??
		((verified, paths, until) =>
			analyzer ? fingerprintLocalSources(verified, analyzer.reader, paths, until) : undefined);
	prepareUpdates(
		cohort,
		run.signIn,
		authorizationIdentity,
		checkout,
		store,
		fingerprint,
		options.provenance ?? readProvenance,
		now,
		currentScope,
		deadline,
	);
}
