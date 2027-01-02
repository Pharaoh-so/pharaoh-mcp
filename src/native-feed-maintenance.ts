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
import { ensureFeedRoot, feedLock, readFeedJSON, writeFeedJSON } from "../runtime/feed-io.mjs";
import { createFeedStore, type FeedAccessProof } from "../runtime/feed-store.mjs";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import { readCredentials } from "./credentials.js";
import type { VerifiedCheckout } from "./local/dispatch.js";
import { resolveLocalCheckout } from "./local/scope.js";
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
	/** Fixed Git metadata only; without it the saved branch stays as it was. */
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

/**
 * Refresh one checkout's short-lived authorization and record the branch it is on.
 * Failure is quiet and cannot restore a replaced sign-in.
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

/** Verify the checkout, refresh access when admitted to, then record its branch under current proof. */
async function maintainCheckout(
	run: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
	prior: ReturnType<typeof priorAccess>,
	refresh: boolean,
	leaseCurrent: () => boolean,
	request: { dispose?: () => void },
) {
	const checkout = verifiedCheckout(run);
	if (!checkout || !run.current()) return;
	if (priorRepoMoved(run, store, prior, checkout)) return;
	if (refresh && !(await refreshAccess(run, store, checkout, leaseCurrent, request))) return;
	const authorizationIdentity = currentAuthorization(run, store, checkout);
	if (authorizationIdentity) trackBranch(run, store, checkout, authorizationIdentity, leaseCurrent);
}

function verifiedCheckout(run: MaintenanceRun) {
	const resolveCheckout: NonNullable<FeedMaintenanceOptions["resolveCheckout"]> =
		run.options.resolveCheckout ??
		((cwd: string) => {
			const analyzer = installedLocalAnalyzer();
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

/** Record the checkout's branch; reports made on the one it left are withdrawn. */
function trackBranch(
	run: MaintenanceRun,
	store: ReturnType<typeof createFeedStore>,
	checkout: VerifiedCheckout,
	authorizationIdentity: string,
	leaseCurrent: () => boolean,
) {
	const { cohort, signIn, options, deadline } = run;
	const revision = (options.provenance ?? readProvenance)(checkout, deadline);
	if (
		!revision ||
		!run.current() ||
		!leaseCurrent() ||
		store.currentAuthorizationIdentity({ cohort }) !== authorizationIdentity
	)
		return;
	const before = store.readProducerState({ cohort });
	if (Object.hasOwn(before ?? {}, "branch") && before?.branch !== revision.branch) {
		store.clearFeedScope({ cohort, authorizationIdentity });
		return;
	}
	store.updateProducerState({
		cohort,
		signIn,
		authorizationIdentity,
		state: { version: 1, branch: revision.branch, head: revision.head },
	});
}
