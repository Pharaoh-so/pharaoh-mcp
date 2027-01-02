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

it("never tells a helper about a saved file, while another helper's report still arrives", async () => {
	authorize();
	const reader = scope("worker-b");
	mkdirSync(join(job.checkout, "src"), { recursive: true });
	for (const text of ["one", "two"]) {
		writeFileSync(join(job.checkout, "src", "shared.ts"), text);
		for (const agentId of ["worker-a", "worker-b"]) observe("src/shared.ts", agentId, "edit");
		await maintain({});
		expect(store.drainRecipient(reader)?.events).toEqual([]);
		time += 5_001;
	}
	store.publishFinding({
		...scope("worker-a"),
		kind: "reported",
		references: ["src/shared.ts"],
		summary: "Renamed the export.",
	});
	expect(store.drainRecipient(reader)?.events).toMatchObject([
		{ kind: "reported", summary: "Renamed the export." },
	]);
});

it("withdraws old context on a branch switch, not on a commit", async () => {
	authorize();
	const at = (head: string, branch: string) =>
		maintain({ provenance: () => ({ head: head.repeat(40), branch }) });
	await at("d", "main");
	time += 5_001;
	await at("e", "main");
	expect(store.readProducerState({ cohort })).toMatchObject({ head: "e".repeat(40) });
	expect(store.readAccessProof({ cohort })).not.toBeNull();
	time += 5_001;
	await at("e", "feature");
	expect(store.readAccessProof({ cohort })).toBeNull();
	expect(store.drainRecipient(scope("worker-b"))).toBeNull();
});

it.each([
	"feed",
	"registration",
	"connection",
	"deadline",
] as const)("saves nothing when the %s ends while the branch is being read", async (withdrawn) => {
	authorize();
	await maintain({});
	const before = store.readProducerState({ cohort });
	time += 5_001;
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
		await maintain({
			provenance: () => {
				withdraw();
				return { head: "e".repeat(40), branch: "main" };
			},
		});
	} finally {
		vi.restoreAllMocks();
	}
	expect(store.readProducerState({ cohort })).toEqual(before);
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
