/** Maintenance uses real private state while controlled transport and hashes prove its boundaries. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setNativeFeedEnabled } from "../runtime/feed-hooks.mjs";
import { feedCheckoutIdentity } from "../runtime/feed-identity.mjs";
import { feedRoot, writeFeedJSON } from "../runtime/feed-io.mjs";
import type { createFeedStore } from "../runtime/feed-store.mjs";
import { readCredentials, saveAuthorizedCredentials } from "../src/credentials.js";
import type { VerifiedCheckout } from "../src/local/dispatch.js";
import * as local from "../src/local/scope.js";
import { captureLocalSnapshot } from "../src/local/snapshot.js";
import {
	type FeedMaintenanceJob,
	type FeedMaintenanceOptions,
	runFeedMaintenance,
} from "../src/native-feed-maintenance.js";

import { handoffFixtureAnalyzer } from "./fixtures/memory-runtime.js";
import {
	fixtureConnection,
	fixtureProof,
	nativeInstallation,
	registration,
	server,
} from "./native-feed-test-support.js";

const connectionId = "00000000-0000-4000-8000-000000000002";
const rootId = "native-root";
let home: string;
let credentialsPath: string;
let job: FeedMaintenanceJob;
let checkout: VerifiedCheckout;
let time: number;
let signIn: string;
let cohort: string;
let store: ReturnType<typeof createFeedStore>;
const response = (overrides: Record<string, unknown> = {}) =>
	Response.json({
		version: 1,
		githubUserId: 123,
		tenantId: "owner",
		repoSlug: "owner/repo",
		accessEpoch: 1,
		...overrides,
	});
const options = () => {
	store.renewFeedConnection(connectionId);
	return {
		now: () => time,
		resolveCheckout: () => checkout,
		fingerprint: () => new Map<string, string | null>(),
		provenance: () => ({ head: "d".repeat(40), branch: "main" }),
	};
};
const maintain = (changes: FeedMaintenanceOptions, target = job) =>
	runFeedMaintenance(target, { ...options(), ...changes });
const scope = (agentId: string) => ({ cohort, rootId, agentId });

function observe(path: string, agentId: string, kind: "read" | "edit") {
	return store.recordObservation({ ...scope(agentId), kind, paths: [path] });
}

function authorize() {
	const expectedRevision = store.readScopeRevision({ cohort });
	if (!expectedRevision) throw new Error("Fixture scope was not created.");
	expect(
		store.putAccessProof({
			cohort,
			expectedRevision,
			proof: fixtureProof(signIn, job.checkout, time, {
				owner: "owner",
				repo: "owner/repo",
				epoch: 1,
			}),
		}),
	).toBe(true);
	store.registerFeedRoot({ cohort, rootId, checkout: job.checkout });
	for (const agentId of ["worker-a", "worker-b"])
		store.registerRecipient({
			...scope(agentId),
			checkout: job.checkout,
			interests: ["src/shared.ts"],
		});
}

async function replaceSignIn() {
	const credentials = readCredentials(credentialsPath);
	if (!credentials) throw new Error("Fixture credentials are missing.");
	await saveAuthorizedCredentials(
		{ ...credentials, access_token: "replacement-access" },
		credentialsPath,
	);
}

beforeEach(async () => {
	time = Date.now();
	const fixture = await nativeInstallation(() => time);
	({ home, credentialsPath, cohort, generation: signIn, store } = fixture);
	const root = fixture.checkout;
	checkout = { root, repoSlug: "owner/repo", worktreeId: "device:inode", device: "1", inode: "1" };
	job = {
		client: "codex",
		registration,
		server,
		serverArgv: [],
		checkout: root,
		rootId,
		home,
		credentialsPath,
		signIn,
		cohort,
	};
	expect(
		store.recordFeedConnection(fixtureConnection(cohort, signIn, root, { id: connectionId })),
	).toBe(true);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("publishes only strict remote scope and bounds expiry from the request start", async () => {
	const started = time;
	const transport = vi.fn<typeof fetch>(async (_url, init) => {
		expect(JSON.parse(String(init?.body))).toEqual({ version: 1, repoSlug: "owner/repo" });
		expect(init).toMatchObject({
			redirect: "error",
			cache: "no-store",
			headers: { Authorization: "Bearer private-access" },
		});
		time += 500;
		return response();
	});
	expect(await maintain({ fetch: transport })).toBe(true);
	expect(String(transport.mock.calls[0][0])).toBe(`${server}/api/local/v1/feed-access`);
	expect(store.readAccessProof({ cohort })).toMatchObject({
		version: 1,
		actor: 123,
		owner: "owner",
		repo: "owner/repo",
		epoch: 1,
		issuer: server,
		signIn,
		checkout: job.checkout,
		checkoutIdentity: feedCheckoutIdentity(job.checkout),
		requestedAt: started,
		expiresAt: started + 60_000,
	});
	const saved = readFileSync(join(feedRoot({ home }), "proofs", `${cohort}.json`), "utf8");
	expect(saved).not.toContain("private-access");
	expect(saved).not.toContain("private-refresh");
});

// Breaks when a busy lock reads as a scope change: hooks bursting right after connect then
// cost the first proof a whole refresh interval. Each retried step is refused once.
it.each([
	{ step: "readScopeRevision", refusal: null, optOut: false, saved: true },
	{ step: "putAccessProof", refusal: false, optOut: false, saved: true },
	{ step: "readScopeRevision", refusal: null, optOut: true, saved: false },
] as const)("retries a hook-busy $step once (opt-out during the wait: $optOut)", async (c) => {
	let refused = 0;
	const busy = new Proxy(store, {
		get: (target, key, receiver) =>
			key === c.step && refused++ === 0
				? () => {
						if (c.optOut) setNativeFeedEnabled("codex", false, { home });
						return c.refusal;
					}
				: Reflect.get(target, key, receiver),
	});
	const transport = vi.fn<typeof fetch>(async () => response());
	await maintain({ fetch: transport, store: busy });
	expect(refused).toBeGreaterThan(1);
	expect(transport).toHaveBeenCalledTimes(c.optOut ? 0 : 1);
	expect(Boolean(store.readAccessProof({ cohort }))).toBe(c.saved);
});
it("saves the first proof while a native hook holds the cohort lock as the response arrives", async () => {
	const lock = join(feedRoot({ home }), "state", `${cohort}.lock`);
	const transport = vi.fn<typeof fetch>(async () => {
		mkdirSync(lock, { mode: 0o700 });
		setTimeout(() => rmSync(lock, { recursive: true }), 20);
		return response();
	});
	await maintain({ fetch: transport });
	expect(store.readAccessProof({ cohort })).toMatchObject({ repo: "owner/repo", epoch: 1 });
});

it("admits one in-flight request and keeps refresh attempts thirty seconds apart", async () => {
	let finish: (value: Response) => void = () => {};
	const transport = vi.fn<typeof fetch>(
		() =>
			new Promise<Response>((resolve) => {
				finish = resolve;
			}),
	);
	const first = maintain({ fetch: transport });
	expect(await maintain({ fetch: transport })).toBe(false);
	expect(transport).toHaveBeenCalledOnce();
	finish(response());
	await first;
	time += 5_001;
	await maintain({ fetch: transport });
	expect(transport).toHaveBeenCalledOnce();
	time += 25_000;
	const next = maintain({ fetch: transport });
	expect(transport).toHaveBeenCalledTimes(2);
	finish(response());
	await next;
});

it("rejects malformed scope and never restores a replaced sign-in from a late response", async () => {
	const malformed = vi.fn<typeof fetch>(async () => response({ repoSlug: "other/repo" }));
	await maintain({ fetch: malformed });
	expect(store.readAccessProof({ cohort })).toBeNull();
	time += 30_001;
	await maintain({
		fetch: async () => {
			await replaceSignIn();
			return response();
		},
	});
	expect(store.readAccessProof({ cohort })).toBeNull();
});

it("rejects a queued job after sign-in replacement or a mismatched cohort", async () => {
	const transport = vi.fn<typeof fetch>(async () => response());
	expect(await maintain({ fetch: transport }, { ...job, cohort: "f".repeat(64) })).toBe(false);
	await replaceSignIn();
	expect(await maintain({ fetch: transport })).toBe(false);
	expect(transport).not.toHaveBeenCalled();
});

it("does not reuse another repository's proof or accept a config retarget during access refresh", async () => {
	authorize();
	const transport = vi.fn<typeof fetch>(async () => response());
	await maintain({
		resolveCheckout: () => ({ ...checkout, repoSlug: "other/repo" }),
		fetch: transport,
	});
	expect(store.readAccessProof({ cohort })).toBeNull();
	expect(transport).not.toHaveBeenCalled();
	time += 30_001;
	await maintain({
		fetch: async () => {
			writeFileSync(
				join(job.checkout, ".git", "config"),
				'[remote "origin"]\nurl = https://github.com/other/repo.git\n',
			);
			return response();
		},
	});
	expect(store.readAccessProof({ cohort })).toBeNull();
});

it.each([402, 403])("withdraws queued context on definitive HTTP %i denial", async (status) => {
	authorize();
	store.publishFinding({
		...scope("worker-a"),
		kind: "reported",
		references: ["src/shared.ts"],
		summary: "Known finding.",
	});
	time += 31_000;
	await maintain({ fetch: async () => new Response(null, { status }) });
	expect(store.readAccessProof({ cohort })).toBeNull();
	expect(store.drainRecipient(scope("worker-b"))).toBeNull();
});

/** Sample the same file across revisions using the real persistence and publication path. */
function sampledFile() {
	authorize();
	const path = "src/shared.ts";
	observe(path, "worker-b", "read");
	let hash = "a".repeat(64);
	return async (version?: string, changes: FeedMaintenanceOptions = {}) => {
		if (version) hash = version.repeat(64);
		return maintain({ store, fingerprint: () => new Map([[path, hash]]), ...changes });
	};
}
it("establishes a baseline, relays repeat edits, and labels sampled authors as unknown", async () => {
	const sample = sampledFile(),
		reader = scope("worker-b");
	await sample();
	expect(store.drainRecipient(reader)?.events).toEqual([]);
	// The first sample follows a typed edit and the second has no attributed edit.
	for (const version of ["b", "c"]) {
		time += 5_001;
		if (version === "b") observe("src/shared.ts", "worker-a", "edit");
		await sample(version);
		const batch = store.drainRecipient(reader)!;
		expect(batch.events).toMatchObject([
			{
				kind: "invalidation",
				agentId: "unknown",
				references: ["src/shared.ts"],
				provenance: { fingerprint: version.repeat(64) },
			},
		]);
		expect(store.markEmitted({ ...reader, claimId: batch.claimId! })).toBe(true);
	}
	time += 5_001;
	await sample();
	expect(store.drainRecipient(reader)?.events).toEqual([]);
});

it("retries a persisted invalidation after publication fails without losing its transition", async () => {
	const sample = sampledFile();
	await sample();
	const publish = vi.spyOn(store, "publishFinding").mockReturnValueOnce(null);
	time += 5_001;
	await sample("b");
	const pending = store.readProducerState({ cohort })?.pendingTransitions as Array<{ id: string }>;
	expect(pending).toHaveLength(1);
	expect(store.drainRecipient(scope("worker-b"))?.events).toEqual([]);
	time += 5_001;
	const update = store.updateProducerState.bind(store);
	vi.spyOn(store, "updateProducerState").mockImplementationOnce(update).mockReturnValueOnce(false);
	await sample();
	expect(publish).toHaveBeenCalledTimes(2);
	expect(store.readProducerState({ cohort })?.pendingTransitions).toHaveLength(1);
	time += 5_001;
	await sample();
	expect(publish).toHaveBeenCalledTimes(3);
	expect(store.readProducerState({ cohort })?.pendingTransitions).toEqual([]);
	expect(store.drainRecipient(scope("worker-b"))?.events).toHaveLength(1);
});

it("keeps recurring A to B transitions distinct from retry deduplication", async () => {
	const sample = sampledFile();
	await sample();
	const ids: string[] = [];
	for (const next of ["b", "a", "b"]) {
		time += 5_001;
		await sample(next);
		const claimed = store.drainRecipient(scope("worker-b"))!;
		expect(claimed.events).toHaveLength(1);
		ids.push(claimed.events[0].id);
		store.markEmitted({ ...scope("worker-b"), claimId: claimed.claimId! });
	}
	expect(new Set(ids).size).toBe(3);
});

it("withdraws old context on a branch switch or a commit during a fingerprint batch", async () => {
	authorize();
	observe("src/shared.ts", "worker-b", "read");
	const fingerprint = () => new Map([["src/shared.ts", "a".repeat(64)]]);
	await maintain({ fingerprint });
	time += 5_001;
	await maintain({ fingerprint, provenance: () => ({ head: "e".repeat(40), branch: "feature" }) });
	expect(store.readAccessProof({ cohort })).toBeNull();
	authorize();
	observe("src/shared.ts", "worker-a", "edit");
	time += 5_001;
	let reads = 0;
	await maintain({
		fingerprint,
		provenance: () => ({ head: (++reads === 1 ? "a" : "b").repeat(40), branch: "main" }),
	});
	expect(store.readAccessProof({ cohort })).toBeNull();
	expect(store.drainRecipient(scope("worker-b"))).toBeNull();
});

it("keeps the 32 newest watches and takes every read it saw off the list", async () => {
	authorize();
	const unreadable = "src/unreadable.ts";
	for (let index = 0; index < 36; index++)
		expect(observe(`src/requested${index}.ts`, "worker-b", "read")).toBe(true);
	expect(observe(unreadable, "worker-b", "read")).toBe(true);
	const run = () =>
		maintain({
			fingerprint: (_checkout, paths) =>
				new Map(paths.filter((path) => path !== unreadable).map((path) => [path, "a".repeat(64)])),
		});
	const watched = () =>
		(store.readProducerState({ cohort })?.watched as { path: string }[]).map(({ path }) => path);
	await run();
	const first = watched();
	expect(first).toHaveLength(32);
	expect(first).toContain(unreadable);
	expect(first).not.toContain("src/requested0.ts");
	expect(store.readObservations({ cohort })).toEqual([]);
	time += 5_001;
	await run();
	expect(watched()).toEqual(first);
});

it("reports a change across a commit on the same branch once", async () => {
	const sample = sampledFile();
	await sample();
	for (const [head, kinds] of [
		["d", ["invalidation"]],
		["e", []],
	] as const) {
		time += 5_001;
		await sample("b", { provenance: () => ({ head: head.repeat(40), branch: "main" }) });
		const batch = store.drainRecipient(scope("worker-b"))!;
		expect(batch.events.map(({ kind }) => kind)).toEqual(kinds);
		if (batch.claimId) store.markEmitted({ ...scope("worker-b"), claimId: batch.claimId });
	}
});

it.each([
	"feed",
	"registration",
	"connection",
	"deadline",
] as const)("saves nothing when the %s ends while files are being read", async (withdrawn) => {
	const sample = sampledFile();
	await sample();
	const before = store.readProducerState({ cohort });
	time += 5_001;
	observe("src/shared.ts", "worker-a", "edit");
	const pending = store.readObservations({ cohort });
	const withdraw = {
		feed: () => setNativeFeedEnabled("codex", false, { home }),
		registration: () =>
			writeFeedJSON(feedRoot({ home }), "registration-codex.json", {
				version: 1,
				client: "codex",
				registration: "00000000-0000-4000-8000-000000000003",
			}),
		connection: () => store.removeFeedConnection(connectionId),
		deadline: () => vi.spyOn(performance, "now").mockReturnValue(Number.MAX_SAFE_INTEGER),
	}[withdrawn];
	try {
		await sample("b", {
			fingerprint: () => {
				withdraw();
				return new Map([["src/shared.ts", "b".repeat(64)]]);
			},
		});
	} finally {
		vi.restoreAllMocks();
	}
	expect(store.readProducerState({ cohort })).toEqual(before);
	expect(store.readObservations({ cohort })).toEqual(pending);
	expect(store.drainRecipient(scope("worker-b"))?.events).toEqual([]);
});

/** Breaks when: accepting the desktop app's core.hooksPath lets a repository hook run on a read. */
it("reads a checkout with an accepted hooksPath without running one of its hooks", async () => {
	const root = checkout.root;
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, env: { HOME: home, PATH: process.env.PATH } })
			.toString()
			.trim();
	git("init", "-q", "-b", "main");
	git("remote", "add", "origin", "https://github.com/owner/repo.git");
	const [hooks, marker] = [join(home, "hooks"), join(home, "hook-ran")];
	mkdirSync(hooks);
	for (const name of ["post-index-change", "reference-transaction", "pre-commit", "post-checkout"])
		writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> "${marker}"\n`, { mode: 0o755 });
	git("config", "extensions.worktreeConfig", "true");
	for (const [key, value] of [
		["hooksPath", hooks],
		["untrackedCache", "true"],
		["longpaths", "true"],
	])
		git("config", "--worktree", `core.${key}`, value);
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src", "shared.ts"), "export const shared = 1;\n");
	git("add", ".");
	git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "a");
	// The hooks are live: Git's own writes ran them.
	expect(readFileSync(marker, "utf8")).toContain("post-index-change");
	const [head, blob] = [git("rev-parse", "HEAD"), git("rev-parse", "HEAD:src/shared.ts")];
	rmSync(marker);

	const { reader } = handoffFixtureAnalyzer().analyzer;
	const evidence = local.resolveLocalCheckout(root, reader);
	if (evidence.kind !== "checkout") throw new Error("Unverified desktop checkout");
	const verified = evidence.checkout;
	const deadline = performance.now() + 20_000;
	const path = "src/shared.ts";
	expect(local.listLocalCheckoutPaths(verified, reader, deadline)).toEqual([path]);
	expect(local.listOneHopCheckoutPaths(verified, reader, deadline)?.paths).toEqual([path]);
	expect(local.readHandoffGitHead(verified, reader, deadline)).toMatchObject({ head });
	expect(local.readHandoffCommitTree(verified, reader, head, deadline)?.size).toBe(1);
	expect(local.readHandoffBlobs(verified, reader, new Set([blob]), 100, deadline)?.size).toBe(1);
	expect(local.readLocalHistory(verified, reader, path, deadline)).toMatchObject({ head });
	const snapshot = await captureLocalSnapshot(verified, reader, new AbortController().signal);
	expect([...snapshot.sources.keys()]).toEqual([path]);
	// The feed reads HEAD in the checkout itself, under its real configuration.
	authorize();
	expect(observe(path, "worker-a", "read")).toBe(true);
	await maintain({
		provenance: undefined,
		resolveCheckout: () => verified,
		fetch: async () => response(),
	});
	expect(store.readProducerState({ cohort })).toMatchObject({ head, branch: "main" });
	expect(existsSync(marker)).toBe(false);
});
