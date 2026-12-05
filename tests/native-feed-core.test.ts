/** Native feed regressions exercise private disk state and real scope/claim boundaries, without mocked IO. */
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setNativeFeedPreviewEnabled } from "../runtime/feed-hooks.mjs";
import {
	deriveFeedCohortKey,
	feedCheckoutIdentity,
	nativeFeedPreviewEnabled,
	readFeedBranch,
	readFeedSignInGeneration,
	resolveFeedCheckout,
	resolveFeedProfile,
} from "../runtime/feed-identity.mjs";
import { feedHash, feedRoot, writeFeedJSON } from "../runtime/feed-io.mjs";
import { liveRecapRevision, summarizeFeedRuns } from "../runtime/feed-recap.mjs";
import { readOpenedFile } from "../runtime/feed-signin.mjs";
import {
	type createFeedStore,
	type FeedAccessProof,
	feedAuthorizationIdentity,
	feedProofIdentity,
	formatNativeSave,
	type HostedFeedPublication,
	summarizeNativeSaves,
} from "../runtime/feed-store.mjs";

import {
	fixtureConnection,
	fixtureProof,
	nativeInstallation,
	registration,
	server,
} from "./native-feed-test-support.js";

let home: string;
let credentialsPath: string;
let checkout: string;
let generation: string;
let time: number;
let cohort: string;
let store: ReturnType<typeof createFeedStore>;

const rootId = "native-root";
const options = () => ({ home, credentialsPath, now: () => time });
const scope = (agentId: string) => ({ cohort, rootId, agentId });
type Worker = string | ReturnType<typeof scope>;
const workerScope = (worker: Worker) => (typeof worker === "string" ? scope(worker) : worker);
type Finding = Parameters<typeof store.publishFinding>[0];
function finding(
	worker: Worker,
	kind: Finding["kind"],
	summary?: string,
	references = ["src/shared.ts"],
	extra: Partial<Finding> = {},
) {
	return store.publishFinding({ ...workerScope(worker), kind, references, summary, ...extra });
}
const observe = (actor: Worker, paths: string[], kind?: string) =>
	store.recordObservation({ ...workerScope(actor), paths, kind });
const watchModule = (actor: Worker, module: string, authorizationIdentity: string) =>
	store.recordHostedModuleWatch({ ...workerScope(actor), module, authorizationIdentity });
const workerBoundary = (
	actor: Worker,
	recapBoundary: NonNullable<Parameters<typeof store.registerRecipient>[0]["recapBoundary"]>,
) => store.registerRecipient({ ...workerScope(actor), checkout, recapBoundary });
const stateFile = () => join(feedRoot(options()), "state", `${cohort}.json`);
const readState = () => JSON.parse(readFileSync(stateFile(), "utf8"));
const writeState = (s: Record<string, unknown>) =>
	writeFeedJSON(join(feedRoot(options()), "state"), `${cohort}.json`, s, 262144);
/** Reproduce the state fields an older launcher rebinds, preserving unknown lanes verbatim. */
function rotateLegacyProof(prior: FeedAccessProof, awareOfPreview: boolean) {
	const snapshot = readState(),
		next = { ...prior, actor: prior.actor + 1, scopeRevision: randomUUID() };
	const proofIdentity = feedProofIdentity(next);
	const previewScope = feedHash(JSON.stringify([proofIdentity, next.scopeRevision]));
	const reset = awareOfPreview ? {} : { seeded: false, claimed: [], pendingClaims: [] };
	writeState({
		...snapshot,
		proofIdentity,
		revision: next.scopeRevision,
		...(awareOfPreview
			? { previewScope }
			: { events: [], observations: [], receipts: [], producer: {} }),
		recipients: snapshot.recipients.map((row: Record<string, unknown>) => ({
			...row,
			proofIdentity,
			capability: null,
			...reset,
		})),
	});
	writeFeedJSON(join(feedRoot(options()), "proofs"), `${cohort}.json`, next, 4096);
	return { next, previewScope };
}
function overlapInput(agent: string, observationId: string, path: string) {
	return {
		...scope(agent),
		observationId,
		path,
		provenance: { head: "a".repeat(40), fingerprint: "b".repeat(64) },
		authorizationIdentity: store.currentAuthorizationIdentity({ cohort })!,
	};
}
function authorizedWorkers(...agents: string[]) {
	const proof = authorize();
	for (const id of agents) recipient(id);
	return proof;
}
function authorize(epoch = 1): FeedAccessProof {
	const proof = fixtureProof(generation, checkout, time, {
		owner: "tenant-1",
		repo: "owner/repo",
		epoch,
	});
	expect(
		store.putAccessProof({ cohort, proof, expectedRevision: store.readScopeRevision({ cohort })! }),
	).toBe(true);
	return proof;
}
function recipient(agentId: string, interests = ["src/shared.ts"]) {
	expect(store.registerFeedRoot({ cohort, rootId, checkout })).toBe(true);
	expect(store.registerRecipient({ ...scope(agentId), checkout, interests })).toBe(true);
}
const publication = (
	index: number,
	modules: HostedFeedPublication["modules"],
): HostedFeedPublication => ({
	commit: String(index).repeat(40),
	signature: "a".repeat(16),
	generation: 7,
	time: `2026-11-19T00:0${index}:00Z`,
	modules,
});
const profile = () =>
	resolveFeedProfile({
		...options(),
		cohort,
		registration,
		client: "codex",
		event: "PostToolUse",
		now: time,
	});
function connection(clientVersion = "0.166.0", state: "pending" | "initialized" = "initialized") {
	const value = fixtureConnection(cohort, generation, checkout, { clientVersion, state });
	expect(store.recordFeedConnection(value)).toBe(true);
	return value;
}
beforeEach(async () => {
	time = Date.now();
	({ home, checkout, cohort, generation, credentialsPath, store } = await nativeInstallation(
		() => time,
	));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("native feed identity and compatibility", () => {
	it("preserves exact server tokens while normalizing only their origin", () => {
		const base = { client: "codex", registration, server, signIn: generation, checkout };
		expect(deriveFeedCohortKey({ ...base, serverArgv: ["--server", `${server}/`] })).toBe(
			deriveFeedCohortKey({
				...base,
				server: `${server}/`,
				serverArgv: ["--server", `${server}/`],
			}),
		);
		expect(deriveFeedCohortKey({ ...base, serverArgv: ["--server", server] })).not.toBe(cohort);
		expect(
			deriveFeedCohortKey({ ...base, serverArgv: ["--server", "https://other.test"] }),
		).toBeNull();
		expect(
			deriveFeedCohortKey({ ...base, server: "https://user:secret@mcp.pharaoh.so/private" }),
		).toBeNull();
	});
	it("resolves subdirectories and keeps linked worktrees separate", () => {
		mkdirSync(join(checkout, "src"));
		expect(resolveFeedCheckout(join(checkout, "src"))).toBe(checkout);
		const linked = join(home, "linked");
		mkdirSync(linked);
		mkdirSync(join(checkout, ".git", "worktrees"));
		mkdirSync(join(checkout, ".git", "worktrees", "linked"));
		writeFileSync(
			join(linked, ".git"),
			`gitdir: ${join(checkout, ".git", "worktrees", "linked")}\n`,
		);
		expect(resolveFeedCheckout(linked)).toBe(linked);
		expect(resolveFeedCheckout(linked)).not.toBe(checkout);
	});
	it("hashes optional Git metadata whether absent or present and refuses oversized metadata", () => {
		const git = join(checkout, ".git");
		const bare = feedCheckoutIdentity(checkout);
		expect(bare).toMatch(/^[a-f0-9]{64}$/);
		writeFileSync(join(git, "config"), "[core]\n\tbare = false\n");
		expect(feedCheckoutIdentity(checkout)).not.toBe(bare);
		writeFileSync(join(git, "config"), "x".repeat(65_537));
		expect(feedCheckoutIdentity(checkout)).toBeNull();
		rmSync(join(git, "config"));
		expect(feedCheckoutIdentity(checkout)).toBe(bare);
		writeFileSync(join(git, "commondir"), "x".repeat(4097));
		expect(feedCheckoutIdentity(checkout)).toBeNull();
	});
	it("sizes a bounded read to the file yet still refuses one that grew past the limit", () => {
		const path = join(home, "growing.json");
		writeFileSync(path, "0123456789");
		const fd = openSync(path, "r");
		try {
			const size = fstatSync(fd).size;
			appendFileSync(path, "abcdefghij");
			expect(readOpenedFile(fd, size, 16)).toBeNull();
			expect(readOpenedFile(fd, size, 32)?.toString()).toBe("0123456789abcdefghij");
			expect(readOpenedFile(fd, 25, 32)?.toString()).toBe("0123456789abcdefghij");
		} finally {
			closeSync(fd);
		}
	});
	it("reads only stable bounded branch metadata, including linked and detached worktrees", () => {
		const head = join(checkout, ".git", "HEAD");
		writeFileSync(head, "ref: refs/heads/main\n");
		expect(readFeedBranch(checkout)).toBe("main");
		writeFileSync(head, "ref: refs/heads/feature/context\n");
		expect(readFeedBranch(checkout)).toBe("feature/context");
		writeFileSync(head, `${"a".repeat(40)}\n`);
		expect(readFeedBranch(checkout)).toBeNull();
		const linked = join(home, "linked-head");
		mkdirSync(linked);
		writeFileSync(join(linked, ".git"), `gitdir: ${join(checkout, ".git")}\n`);
		writeFileSync(head, "ref: refs/heads/linked\n");
		expect(readFeedBranch(linked)).toBe("linked");
		for (const invalid of [
			"ref: refs/heads/../../private\n",
			"ref: refs/remotes/origin/main\n",
			"x".repeat(4097),
		]) {
			writeFileSync(head, invalid);
			expect(readFeedBranch(checkout)).toBeUndefined();
		}
		rmSync(head);
		symlinkSync(join(home, "outside-head"), head);
		writeFileSync(join(home, "outside-head"), "ref: refs/heads/unsafe\n");
		expect(readFeedBranch(checkout)).toBeUndefined();
	});
	it("requires consistent committed markers and refuses a symlinked credential file", () => {
		expect(readFeedSignInGeneration(options())).toBe(generation);
		const root = feedRoot(options());
		writeFeedJSON(root, "lifecycle.json", { version: 1, state: "pending", generation });
		expect(readFeedSignInGeneration(options())).toBeNull();
		rmSync(credentialsPath);
		symlinkSync(join(home, "other"), credentialsPath);
		expect(readFeedSignInGeneration(options())).toBeNull();
	});
	it("suppresses pending and unknown clients and expires dead connections at read time", () => {
		connection();
		const gate = profile;
		expect(gate()).toMatchObject({ admit: true, basis: "cohort", exactVersion: "unknown" });
		const checked = (checkedSignIn: string) =>
			resolveFeedProfile({
				...options(),
				cohort,
				registration,
				client: "codex",
				event: "PostToolUse",
				now: time,
				checkedSignIn,
			});
		expect(checked(generation).admit).toBe(true);
		expect(checked(randomUUID()).reason).toBe("incompatible");
		const pending = connection("0.166.0", "pending");
		expect(gate().admit).toBe(false);
		expect(store.removeFeedConnection(pending.id)).toBe(true);
		const newer = connection("0.167.0");
		expect(gate().admit).toBe(false);
		store.removeFeedConnection(newer.id);
		time += 30_001;
		expect(gate().admit).toBe(false);
	});
	it("does not renew a pending connection or discard malformed live candidates", () => {
		const pending = connection("0.166.0", "pending");
		expect(store.renewFeedConnection(pending.id)).toBe(false);
		const dir = join(feedRoot(options()), "cohorts");
		const summary = store.readCohort(cohort) as { connections: unknown[] };
		summary.connections.push({
			id: randomUUID(),
			state: "initialized",
			name: "codex-mcp-client",
			clientVersion: "0.166.0",
		});
		writeFeedJSON(dir, `${cohort}.json`, summary);
		expect(profile().admit).toBe(false);
	});
	it("honors a saved native opt-out and fails closed on a malformed choice", () => {
		connection();
		for (const choice of [{ version: 1, enabled: false }, { broken: true }]) {
			writeFeedJSON(feedRoot(options()), "choice-codex.json", choice);
			expect(profile().admit).toBe(false);
		}
	});
});

describe("native feed authorization and sibling claims", () => {
	it("keeps a cold seed pending until a packet is emitted", () => {
		authorize();
		recipient("cold-worker", []);
		const cold = store.drainRecipient(scope("cold-worker"))!;
		expect(cold.seedNeeded).toBe(true);
		expect(cold.claimId).not.toBeNull();
		expect(store.markEmitted({ ...scope("cold-worker"), claimId: cold.claimId! })).toBe(true);
		expect(store.drainRecipient(scope("cold-worker"))?.seedNeeded).toBe(false);
	});
	it("routes only relevant sibling events once and reports an interrupted claim as a gap", () => {
		authorizedWorkers("worker-a", "worker-b");
		recipient("worker-c", ["src/other.ts"]);
		expect(finding("worker-a", "invalidation", "Saved file changed.")).not.toBeNull();
		expect(store.drainRecipient(scope("worker-a"))?.events).toHaveLength(0);
		expect(store.drainRecipient(scope("worker-c"))?.events).toHaveLength(0);
		const first = store.drainRecipient({ ...scope("worker-b"), maxChars: 160 })!;
		expect(first.events).toHaveLength(1);
		expect(store.drainRecipient(scope("worker-b"))).toMatchObject({ events: [], gap: true });
	});
	it("keeps preview notices outside the old v1 fallback's events and routes each proven author once", () => {
		authorizedWorkers("worker-a", "worker-b");
		setNativeFeedPreviewEnabled("codex", true, options());
		const path = "src/shared.ts";
		for (const agentId of ["worker-a", "worker-b", "worker-a"]) {
			expect(observe(agentId, [path], "read")).toBe(true);
		}
		for (const observation of store.readObservations({ cohort })) {
			expect(store.publishOverlap(overlapInput(observation.agentId, observation.id, path))).toBe(
				"published",
			);
		}
		const base = finding("worker-a", "invalidation", "Saved file changed.", [path]);
		expect(base).not.toBeNull();
		setNativeFeedPreviewEnabled("codex", false, options());
		const wire = readState;
		// The previous runtime's v1 reader enumerates state.events only.
		expect(wire().events).toEqual([base]);
		expect(wire().previewEvents).toMatchObject([{ agentId: "worker-a" }, { agentId: "worker-b" }]);
		const preview = () => nativeFeedPreviewEnabled("codex", options());
		expect(store.drainRecipient({ ...scope("worker-b"), preview: preview() })?.events).toEqual([
			base,
		]);
		setNativeFeedPreviewEnabled("codex", true, options());
		for (const [reader, peer] of [
			["worker-a", "worker-b"],
			["worker-b", "worker-a"],
		]) {
			const drain = () => store.drainRecipient({ ...scope(reader), preview: preview() });
			expect(drain()?.events).toMatchObject([{ agentId: peer, previewOnly: true }]);
			expect(drain()?.events).toEqual([]);
		}
		authorize(2);
		expect(wire().previewEvents).toEqual([]);
	});

	it("drops preview notices across a legacy proof rotation in the same epoch", () => {
		const prior = authorizedWorkers("worker-a", "worker-b");
		const path = "src/shared.ts";
		expect(observe("worker-a", [path], "read")).toBe(true);
		const [observation] = store.readObservations({ cohort });
		expect(store.publishOverlap(overlapInput("worker-a", observation.id, path))).toBe("published");
		expect(readState().previewEvents).toHaveLength(1);
		const { next } = rotateLegacyProof(prior, false);

		expect(store.readAccessProof({ cohort })).toMatchObject({
			actor: next.actor,
			epoch: prior.epoch,
		});
		expect(readState().previewEvents).toHaveLength(1);
		expect(store.drainRecipient({ ...scope("worker-b"), preview: true })?.events).toEqual([]);
		expect(readState().previewEvents).toEqual([]);
	});

	it("drops hosted watch baselines when an overlap-only runtime rebinds the preview lane", () => {
		const prior = authorizedWorkers("worker-a");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		expect(watchModule("worker-a", "auth", authorizationIdentity)).toBe(true);
		expect(store.readHostedModuleWatches({ cohort, authorizationIdentity })).toEqual(["auth"]);

		const { previewScope } = rotateLegacyProof(prior, true);

		expect(store.currentAuthorizationIdentity({ cohort })).toBe(previewScope);
		expect(store.readHostedModuleWatches({ cohort, authorizationIdentity: previewScope })).toEqual(
			[],
		);
	});

	it.each([
		"revocation",
		"rotation",
	])("retains dormant hosted watches through expiry until %s", (change) => {
		authorizedWorkers("worker-a");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		const access = { cohort, authorizationIdentity };
		const input = { ...scope("worker-a"), module: "auth", authorizationIdentity };
		const read = () => store.drainRecipient({ ...scope("worker-a"), preview: true });
		const first = publication(1, [{ module: "auth", edges: [] }]);
		const next = publication(2, [{ module: "auth", edges: [["auth", "db"]] }]);
		expect(store.recordHostedModuleWatch(input)).toBe(true);
		expect(store.applyHostedModulePublication({ ...access, publication: first })).toBe(true);
		time += 60_001;
		store.pruneExpired();
		time += 10_000;
		store.pruneExpired();
		expect(existsSync(join(feedRoot(options()), "proofs", `${cohort}.json`))).toBe(false);
		// A wall-clock rollback cannot authorize a previously expired proof.
		time -= 20_000;
		expect(store.readAccessProof({ cohort })).toBeNull();
		expect(store.readHostedModuleWatches(access)).toEqual([]);
		expect(store.recordHostedModuleWatch(input)).toBe(false);
		expect(store.applyHostedModulePublication({ ...access, publication: next })).toBe(false);
		expect(read()).toBeNull();

		authorize();
		expect(store.currentAuthorizationIdentity({ cohort })).toBe(authorizationIdentity);
		expect(store.readHostedModuleWatches(access)).toEqual(["auth"]);
		expect(store.applyHostedModulePublication({ ...access, publication: next })).toBe(true);
		expect(read()?.events).toMatchObject([
			{ kind: "fact", summary: expect.stringContaining("auth dependencies changed") },
		]);

		if (change === "revocation") {
			expect(store.clearFeedScope(access)).toBe(true);
			authorize();
		} else authorize(2);
		const refreshed = store.currentAuthorizationIdentity({ cohort });
		if (!refreshed) throw new Error("Fixture feed access was unavailable");
		expect(refreshed).not.toBe(authorizationIdentity);
		expect(store.readHostedModuleWatches({ cohort, authorizationIdentity: refreshed })).toEqual([]);
	});

	it("keeps complete hosted evidence across same-stamp timeouts and invalidates incomplete advances", () => {
		authorizedWorkers("worker-a", "worker-b");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		const apply = (value: HostedFeedPublication) =>
			expect(
				store.applyHostedModulePublication({ cohort, authorizationIdentity, publication: value }),
			).toBe(true);
		const read = (agentId: string) => {
			const input = scope(agentId);
			const result = store.drainRecipient({ ...input, preview: true });
			if (result?.claimId)
				store.markEmitted({
					...input,
					claimId: result.claimId,
					hostedGap: result.hostedGap,
					hostedNoticeIds: result.events.filter((event) => event.hosted).map((event) => event.id),
				});
			return result?.events;
		};
		for (const [agentId, module] of [
			["worker-a", "auth"],
			["worker-b", "db"],
		])
			expect(watchModule(agentId, module, authorizationIdentity)).toBe(true);

		const missing = { module: "db", edges: null };
		apply(publication(1, [{ module: "auth", edges: [] }, missing]));
		apply(publication(1, [{ module: "auth", edges: null }, missing]));
		expect(read("worker-a")).toEqual([]);
		expect(read("worker-b")).toEqual([]);

		apply(publication(2, [{ module: "auth", edges: [["auth", "db"]] }, missing]));
		expect(read("worker-a")).toMatchObject([
			{ kind: "fact", summary: expect.stringContaining("auth dependencies changed") },
		]);
		expect(read("worker-b")).toMatchObject([
			{ kind: "invalidation", summary: expect.stringContaining("db needs a dependency recheck") },
		]);

		apply(
			publication(3, [
				{ module: "auth", edges: null },
				{ module: "db", edges: [] },
			]),
		);
		expect(read("worker-a")).toMatchObject([
			{ kind: "invalidation", summary: expect.stringContaining("auth needs a dependency recheck") },
		]);
		expect(read("worker-b")).toMatchObject([
			{ kind: "invalidation", summary: expect.stringContaining("db needs a dependency recheck") },
		]);
		apply(
			publication(3, [
				{ module: "auth", edges: null },
				{ module: "db", edges: [] },
			]),
		);
		expect(read("worker-a")).toEqual([]);
		expect(read("worker-b")).toEqual([]);
	});

	it.each([
		"notice expiry",
		"proof expiry",
		"supersession",
		"retirement",
	])("reports a missed hosted notice only to its preview recipient after %s", (loss) => {
		authorizedWorkers("worker-a", "worker-b");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		const access = { cohort, authorizationIdentity };
		const watcher = scope("worker-a");
		const sibling = scope("worker-b");
		for (const initial of [watcher, sibling]) {
			const claimId = store.drainRecipient(initial)?.claimId;
			if (!claimId) throw new Error("Fixture seed was not claimed");
			expect(store.markEmitted({ ...initial, claimId })).toBe(true);
		}
		expect(watchModule(watcher, "auth", authorizationIdentity)).toBe(true);
		const apply = (value: HostedFeedPublication) =>
			expect(store.applyHostedModulePublication({ ...access, publication: value })).toBe(true);
		const changed: HostedFeedPublication["modules"] = [{ module: "auth", edges: [["auth", "db"]] }];
		apply(publication(1, [{ module: "auth", edges: [] }]));
		if (loss === "proof expiry") time += 10_000;
		apply(publication(2, changed));
		if (loss === "notice expiry") {
			time += 30_000;
			authorize();
			time += 30_001;
		} else if (loss === "proof expiry") {
			time += 50_001;
			store.pruneExpired();
			expect(store.drainRecipient({ ...watcher, preview: true })).toBeNull();
			authorize();
		} else if (loss === "supersession") apply(publication(3, changed));
		else expect(store.retireHostedModuleNotices(access)).toBe(true);

		const quiet = { events: [], gap: false, hostedGap: false };
		expect(store.drainRecipient(watcher)).toMatchObject(quiet);
		expect(store.drainRecipient({ ...sibling, preview: true })).toMatchObject(quiet);
		const preview = () => store.drainRecipient({ ...watcher, preview: true });
		expect(preview()).toMatchObject({ ...quiet, hostedGap: true });
		const wire = readState();
		expect(wire.recipients).toContainEqual(
			expect.objectContaining({ agentId: watcher.agentId, pendingClaims: [] }),
		);
		// An abandoned preview claim stays invisible to the base feed and can be claimed again.
		expect(store.drainRecipient(watcher)).toMatchObject(quiet);
		const claim = preview();
		expect(claim).toMatchObject({ ...quiet, hostedGap: true });
		if (!claim?.claimId) throw new Error("Fixture hosted gap was not claimed");
		expect(store.markEmitted({ ...watcher, claimId: claim.claimId, hostedGap: true })).toBe(true);
		expect(preview()).toMatchObject(quiet);
	});

	it.each([
		false,
		true,
	])("counts only the hosted notice confirmed in a mixed batch (visible=%s)", (visible) => {
		authorizedWorkers("worker-a", "worker-b");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		const access = { cohort, authorizationIdentity };
		const watcher = scope("worker-a");
		const preview = () => store.drainRecipient({ ...watcher, preview: true });
		expect(watchModule(watcher, "auth", authorizationIdentity)).toBe(true);
		expect(finding("worker-b", "invalidation", "Saved file changed.")).not.toBeNull();
		const first = publication(1, [{ module: "auth", edges: [] }]);
		const changed = publication(2, [{ module: "auth", edges: [["auth", "db"]] }]);
		expect(store.applyHostedModulePublication({ ...access, publication: first })).toBe(true);
		expect(store.applyHostedModulePublication({ ...access, publication: changed })).toBe(true);
		const claim = preview();
		const hosted = claim?.events.find((event) => event.hosted);
		const base = claim?.events.find((event) => !event.previewOnly);
		if (!claim?.claimId || !hosted || !base)
			throw new Error("Fixture did not claim a mixed packet");

		if (!visible) {
			expect(store.retireHostedModuleNotices(access)).toBe(true);
			expect(store.currentHostedModuleNoticeIds({ ...access, ids: [hosted.id] })).toEqual([]);
		}
		// Supplying the base ID as a hosted acknowledgment must not affect delivery tracking.
		expect(
			store.markEmitted({
				...watcher,
				claimId: claim.claimId,
				authorizationIdentity,
				hostedNoticeIds: visible ? [hosted.id] : [base.id],
			}),
		).toBe(true);
		if (visible) expect(store.retireHostedModuleNotices(access)).toBe(true);
		expect(preview()).toMatchObject({ events: [], gap: false, hostedGap: !visible });
	});

	it("keeps individually current hosted IDs when a selected batch is partly stale", () => {
		authorizedWorkers("worker-a");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		const watcher = scope("worker-a");
		const access = { cohort, authorizationIdentity };
		for (const module of ["auth", "db"])
			expect(watchModule(watcher, module, authorizationIdentity)).toBe(true);
		const first = publication(1, [
			{ module: "auth", edges: [] },
			{ module: "db", edges: [] },
		]);
		const next = publication(2, [
			{ module: "auth", edges: [["auth", "api"]] },
			{ module: "db", edges: [["auth", "db"]] },
		]);
		expect(store.applyHostedModulePublication({ ...access, publication: first })).toBe(true);
		expect(store.applyHostedModulePublication({ ...access, publication: next })).toBe(true);
		const ids = store
			.drainRecipient({ ...watcher, preview: true })
			?.events.map((event) => event.id);
		if (!ids || ids.length !== 2) throw new Error("Fixture did not claim two hosted notices");
		const [stale, current] = ids;
		const directory = join(feedRoot(options()), "state");
		const filename = `${cohort}.json`;
		const state = JSON.parse(readFileSync(join(directory, filename), "utf8"));
		const event = state.previewEvents.find((value: { id: string }) => value.id === stale);
		event.createdAt = time - 60_001;
		writeFeedJSON(directory, filename, state, 262_144);
		expect(store.currentHostedModuleNoticeIds({ ...access, ids })).toEqual([current]);
	});

	it("distinguishes terminal overlap exclusions from temporary store contention", () => {
		authorizedWorkers("worker-a");
		const path = "src/shared.ts";
		expect(observe("worker-a", [path], "read")).toBe(true);
		const [observation] = store.readObservations({ cohort });
		const input = overlapInput("worker-a", observation.id, path);
		expect(store.publishOverlap(input)).toBe("irrelevant");
		recipient("worker-b");
		expect(
			store.publishOverlap({ ...input, provenance: { ...input.provenance, head: "bad" } }),
		).toBe("irrelevant");
		const lock = join(feedRoot(options()), "state", `${cohort}.lock`);
		mkdirSync(lock, { mode: 0o700 });
		expect(store.publishOverlap(input)).toBe("retry");
		rmSync(lock, { recursive: true });
		expect(store.publishOverlap(input)).toBe("published");
	});
	it("rejects undeliverable reports and defers a valid report until the seed fits", () => {
		authorizedWorkers("worker-a", "worker-b");
		const finding = {
			...scope("worker-a"),
			kind: "reported" as const,
			references: ["src/shared.ts"],
			summary: "x".repeat(400),
			dedupeKey: "a".repeat(64),
		};
		expect(store.publishFinding(finding)).toBeNull();
		const short = { ...finding, summary: "Saved file changed." };
		const first = store.publishFinding(short)!;
		expect(store.publishFinding(short)?.id).toBe(first.id);
		const seed = store.drainRecipient({ ...scope("worker-b"), maxChars: 160, seedChars: 150 })!;
		expect(seed.events).toHaveLength(0);
		expect(
			store.markEmitted({
				...scope("worker-b"),
				claimId: seed.claimId!,
				authorizationIdentity: seed.authorizationIdentity,
			}),
		).toBe(true);
		expect(store.drainRecipient({ ...scope("worker-b"), maxChars: 1 })).toMatchObject({
			events: [],
			gap: false,
			claimId: null,
		});
		expect(
			store
				.drainRecipient({ ...scope("worker-b"), maxChars: 160 })
				?.events.map((event) => event.summary),
		).toEqual(["Saved file changed."]);
	});
	it("replays retained events when a worker learns a path later, but never across roots", () => {
		authorizedWorkers("worker-a");
		recipient("worker-b", []);
		finding("worker-a", "reported", "Shared contract discovered.");
		expect(store.drainRecipient(scope("worker-b"))?.events).toHaveLength(0);
		observe("worker-b", ["src/shared.ts"]);
		expect(store.drainRecipient(scope("worker-b"))?.events).toHaveLength(1);
		const other = { ...scope("worker-d"), rootId: "another-root" };
		store.registerFeedRoot({ ...other, checkout });
		store.registerRecipient({ ...other, checkout, interests: ["src/shared.ts"] });
		expect(store.drainRecipient(other)?.events).toHaveLength(0);
	});
	it("checks a worker's root record under the lock that verifies its proof", () => {
		authorizedWorkers("worker-a");
		const packet = store.drainRecipient(scope("worker-a"))!;
		const roots = join(feedRoot(options()), "roots", cohort);
		const name = `${feedHash(rootId)}.json`;
		const record = JSON.parse(readFileSync(join(roots, name), "utf8"));
		writeFeedJSON(roots, name, { ...record, signIn: randomUUID() }, 4096);
		const emitted = {
			...scope("worker-a"),
			claimId: packet.claimId!,
			authorizationIdentity: packet.authorizationIdentity,
		};
		expect(store.registerRecipient({ ...scope("worker-a"), checkout })).toBe(false);
		expect(observe("worker-a", ["src/shared.ts"])).toBe(false);
		expect(store.recipientCapability(scope("worker-a"))).toBeNull();
		expect(store.drainRecipient(scope("worker-a"))).toBeNull();
		expect(store.markEmitted(emitted)).toBe(false);
		expect(store.registerFeedRoot({ cohort, rootId, checkout })).toBe(true);
		expect(store.markEmitted(emitted)).toBe(true);
	});
	it("applies the full load's dormant-proof rule when a check reads only the scope", () => {
		authorizedWorkers("worker-a");
		const access = store.readAccessProof({ cohort });
		const bound = store.currentAuthorizationIdentity({ cohort });
		const state = readState();
		writeState({ ...state, dormantHostedProof: access, hostedScope: "f".repeat(64) });
		expect(store.readAccessProof({ cohort })).toEqual(access);
		expect(store.readProducerState({ cohort })).toEqual({});
		expect(store.currentScope({ cohort })).toEqual({ authorizationIdentity: bound, producer: {} });
		expect(store.drainRecipient(scope("worker-a"))).not.toBeNull();
		writeState({
			...readState(),
			dormantHostedProof: access,
			hostedScope: bound,
			hostedWatches: [],
		});
		expect(store.readAccessProof({ cohort })).toBeNull();
		expect(store.readProducerState({ cohort })).toBeNull();
		expect(store.currentScope({ cohort })).toBeNull();
		expect(store.drainRecipient(scope("worker-a"))).toBeNull();
	});
	it("withdraws expired access and clears retained data when the epoch changes", () => {
		authorizedWorkers("worker-a", "worker-b");
		finding("worker-a", "reported", "An old authorized report.");
		time += 60_001;
		expect(store.drainRecipient(scope("worker-b"))).toBeNull();
		authorize(2);
		expect(store.drainRecipient(scope("worker-b"))?.events).toHaveLength(0);
	});
	it("atomically fences targeted invalidation and stale proof or worker publication", () => {
		const old = authorizedWorkers("worker-a");
		const revision = store.readScopeRevision({ cohort })!,
			authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		expect(store.clearFeedScope({ cohort, expectedRevision: revision })).toBe(true);
		expect(store.readAccessProof({ cohort })).toBeNull();
		expect(store.putAccessProof({ cohort, proof: old, expectedRevision: revision })).toBe(false);
		authorize(2);
		recipient("worker-a");
		expect(
			finding("worker-a", "reported", "Old report.", undefined, { authorizationIdentity }),
		).toBeNull();
		expect(store.clearFeedScope({ cohort, expectedRevision: revision })).toBe(false);
		expect(store.readAccessProof({ cohort })).not.toBeNull();
	});
	it("rejects a claimed old proof at handoff and a retargeted checkout", () => {
		authorizedWorkers("worker-a");
		const packet = store.drainRecipient(scope("worker-a"))!;
		authorize(2);
		expect(
			store.markEmitted({
				...scope("worker-a"),
				claimId: packet.claimId!,
				authorizationIdentity: packet.authorizationIdentity,
			}),
		).toBe(false);
		writeFileSync(
			join(checkout, ".git", "config"),
			'[remote "origin"]\nurl = https://github.com/other/repo\n',
		);
		expect(store.readAccessProof({ cohort })).toBeNull();
	});
	it("binds a share capability and receipt to one live child and one proof", () => {
		authorizedWorkers("worker-a", "worker-b");
		const recipientToken = store.recipientCapability(scope("worker-a"))!;
		const body = {
			kind: "reported" as const,
			summary: "A compact report.",
			references: ["src/shared.ts"],
		};
		const receiptId = store.createShareReceipt({ cohort, recipientToken, finding: body })!;
		expect(store.consumeShareReceipt({ ...scope("worker-b"), receiptId })).toBeNull();
		expect(store.consumeShareReceipt({ ...scope("worker-a"), receiptId })).not.toBeNull();
		expect(store.consumeShareReceipt({ ...scope("worker-a"), receiptId })).toBeNull();
		expect(
			store.createShareReceipt({
				cohort,
				recipientToken,
				finding: { kind: "accepted" as "reported", summary: "spoof", references: [] },
			}),
		).toBeNull();
		expect(finding("worker-a", "reported", "escape", ["../secret"])).toBeNull();
		authorize(2);
		recipient("worker-a");
		expect(store.createShareReceipt({ cohort, recipientToken, finding: body })).toBeNull();
		expect(store.recipientCapability(scope("worker-a"))).not.toBe(recipientToken);
	});
	it("delivers a sibling's report on a path the recipient only reported on itself", () => {
		// Seen on 0.3.100: both workers read the provider through shell commands only, so neither
		// observed it; each reported on it, and the later report never reached the earlier author.
		authorize();
		for (const agent of ["worker-a", "worker-b"]) recipient(agent, ["src/other.ts"]);
		const share = (agent: string, summary: string) => {
			const recipientToken = store.recipientCapability(scope(agent))!;
			const finding = { kind: "reported" as const, summary, references: ["src/provider.mjs"] };
			const receiptId = store.createShareReceipt({ cohort, recipientToken, finding })!;
			return store.consumeShareReceipt({ ...scope(agent), receiptId })!;
		};
		const first = share("worker-a", "Adapter output names the status field statusText.");
		const second = share("worker-b", "The status argument is passed as statusText.");
		expect(store.drainRecipient(scope("worker-a"))!.events.map((e) => e.id)).toEqual([second.id]);
		expect(store.drainRecipient(scope("worker-b"))!.events.map((e) => e.id)).toEqual([first.id]);
	});
	it("refuses credential or source-shaped report content and references before persistence", () => {
		authorizedWorkers("worker-a");
		const recipientToken = store.recipientCapability(scope("worker-a"))!;
		for (const summary of [
			"ghp_fixture_not_a_real_credential",
			"api_key=fixture-only",
			"Bearer fixture-credential",
			"const value = 1;",
			"```code```",
		]) {
			expect(finding("worker-a", "reported", summary)).toBeNull();
			expect(
				store.createShareReceipt({
					cohort,
					recipientToken,
					finding: { kind: "reported", summary, references: ["src/shared.ts"] },
				}),
			).toBeNull();
		}
		for (const reference of [
			"src/ghp_fixture_token.ts",
			"src/key?api_key=fixture",
			"src/secret=fixture.ts",
		]) {
			expect(finding("worker-a", "reported", "A report.", [reference])).toBeNull();
			expect(observe("worker-a", [reference])).toBe(false);
		}
		expect(
			readFileSync(join(feedRoot(options()), "state", `${cohort}.json`), "utf8"),
		).not.toContain("fixture-only");
	});
	it("expires abandoned data on disk and never jams on byte-heavy observations", () => {
		authorizedWorkers("worker-a");
		for (let i = 0; i < 40; i++)
			expect(
				observe(
					"worker-a",
					Array.from({ length: 16 }, (_, j) => `src/${i}-${j}-${"x".repeat(450)}.ts`),
				),
			).toBe(true);
		expect(finding("worker-a", "reported", "Still usable.")).not.toBeNull();
		time += 30 * 60_000 + 1;
		expect(store.pruneExpired({ limit: 64 })).toBeGreaterThan(0);
		const base = feedRoot(options());
		expect(existsSync(join(base, "state", `${cohort}.json`))).toBe(false);
		expect(existsSync(join(base, "proofs", `${cohort}.json`))).toBe(false);
		expect(existsSync(join(base, "roots", cohort, `${feedHash(rootId)}.json`))).toBe(false);
	});
	it("contains no subprocess or networking imports in the transitive identity dependency graph", () => {
		const visited = new Set<string>();
		function visit(file: string) {
			if (visited.has(file)) return;
			visited.add(file);
			const text = readFileSync(file, "utf8");
			expect(text).not.toMatch(/from\s+["']node:(?:child_process|https?|module|net|tls)["']/);
			for (const match of text.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g))
				visit(resolve(dirname(file), match[1]));
		}
		visit(resolve(import.meta.dirname, "../runtime/feed-identity.mjs"));
		expect(visited.size).toBeGreaterThan(2);
	});
});

describe("authorized native session accounting", () => {
	const state = readState;
	const revision = () => liveRecapRevision(store.readAccessProof({ cohort }));
	const recap = () => summarizeFeedRuns(state(), time, revision());
	function start(head = "ref: refs/heads/main\n") {
		writeFileSync(join(checkout, ".git", "HEAD"), head, { mode: 0o600 });
		authorizedWorkers("writer", "reader");
		expect(
			store.recordRecapBoundary({ cohort, rootId, actor: "parent", event: "SessionStart" }),
		).toBe(true);
		for (const agent of ["writer", "reader"])
			expect(workerBoundary(agent, { actor: "worker", event: "SubagentStart" })).toBe(true);
	}
	it("accounts each approved share stage and only confirmed rendered rows, without storing their text or references in recap", () => {
		start();
		const writer = scope("writer"),
			reader = scope("reader");
		const token = store.recipientCapability(writer)!;
		const receipt = store.createShareReceipt({
			cohort,
			recipientToken: token,
			finding: {
				kind: "reported",
				summary: "Retry requires review.",
				references: ["src/shared.ts"],
			},
		})!;
		expect(recap().runs[0]).toMatchObject({ workers: 2, acceptedShares: 1, publishedShares: 0 });
		const shared = store.consumeShareReceipt({ ...writer, receiptId: receipt })!;
		expect(store.consumeShareReceipt({ ...writer, receiptId: receipt })).toBeNull();
		const change = finding(writer, "invalidation")!;
		const read = {
			...reader,
			kind: "read",
			paths: ["src/shared.ts"],
			qualified: true,
			toolUseId: "call-original",
		};
		expect(store.recordObservation(read)).toBe(true);
		const batch = store.drainRecipient(reader)!;
		expect(batch.events.map((e) => e.id)).toEqual([shared.id, change.id]);
		const mark = {
			...reader,
			claimId: batch.claimId!,
			authorizationIdentity: batch.authorizationIdentity,
		};
		expect(store.markEmitted({ ...mark, renderedEventIds: [randomUUID()] })).toBe(false);
		expect(store.markEmitted({ ...mark, renderedEventIds: [change.id, change.id] })).toBe(false);
		expect(store.markEmitted({ ...mark, renderedEventIds: [change.id] })).toBe(true);
		expect(store.markEmitted({ ...mark, renderedEventIds: [change.id] })).toBe(false);
		expect(store.recordObservation(read)).toBe(true);
		expect(store.recordObservation({ ...read, ...writer, toolUseId: "other-worker" })).toBe(true);
		expect(
			store.recordObservation({ ...read, paths: ["src/other.ts"], toolUseId: "other-file" }),
		).toBe(true);
		expect(store.recordObservation({ ...read, qualified: false, toolUseId: "selector" })).toBe(
			true,
		);
		expect(recap().runs[0]).toMatchObject({
			publishedShares: 1,
			published: { reported: 1, invalidation: 1 },
			claimed: { reported: 1, invalidation: 1 },
			handedOff: { invalidation: 1 },
			distinctFiles: 1,
			followups: { read: 0, edit: 0 },
		});
		expect(store.recordObservation({ ...read, toolUseId: "later" })).toBe(true);
		expect(store.recordObservation({ ...read, kind: "edit", toolUseId: "later-edit" })).toBe(true);
		expect(recap().runs[0].followups).toEqual({ read: 1, edit: 1 });
		const stored = JSON.stringify(state().recap);
		for (const privateText of [
			"src/shared.ts",
			"Retry requires review.",
			"writer",
			"reader",
			"later-edit",
			token,
			receipt,
			rootId,
		])
			expect(stored).not.toContain(privateText);
	});
	it.each([
		"missing",
		"previous claim",
		"malformed",
		"older hook",
	])("acknowledges the current packet and hosted notice with %s recap metadata without crediting unverified rows", (mode) => {
		start();
		const reader = scope("reader");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		const access = { cohort, authorizationIdentity };
		expect(watchModule(reader, "auth", authorizationIdentity)).toBe(true);
		const baseline = publication(1, [{ module: "auth", edges: [] }]);
		const changed = publication(2, [{ module: "auth", edges: [["auth", "db"]] }]);
		for (const published of [baseline, changed])
			expect(store.applyHostedModulePublication({ ...access, publication: published })).toBe(true);
		const packet = store.drainRecipient({ ...reader, preview: true })!;
		const notice = packet.events.find((e) => e.hosted)!;
		const snapshot = state();
		const run = snapshot.recap.runs[0];
		if (mode === "missing") delete run.pending;
		else if (mode === "previous claim") run.pending[0].id = randomUUID();
		else if (mode === "malformed") run.pending[0].events = "bad";
		writeState(snapshot);

		const mark = {
			...reader,
			claimId: packet.claimId!,
			authorizationIdentity,
			hostedNoticeIds: [notice.id],
		};
		expect(store.markEmitted({ ...mark, renderedEventIds: ["invalid"] })).toBe(false);
		expect(
			store.markEmitted({
				...mark,
				authorizationIdentity: "1".repeat(64),
				renderedEventIds: [notice.id],
			}),
		).toBe(false);
		expect(
			store.markEmitted(mode === "older hook" ? mark : { ...mark, renderedEventIds: [notice.id] }),
		).toBe(true);
		expect(store.markEmitted(mark)).toBe(false);
		expect(recap().runs[0]).toMatchObject({ partial: true, handedOff: {}, distinctFiles: 0 });
		expect(store.retireHostedModuleNotices(access)).toBe(true);
		expect(store.drainRecipient({ ...reader, preview: true })).toMatchObject({
			hostedGap: false,
			gap: false,
			events: [],
		});
	});
	it("supersedes a single outstanding claim with a gap and rejects acknowledgements for the old claim or its events", () => {
		start();
		const reader = scope("reader");
		const row = finding("writer", "invalidation")!;
		const first = store.drainRecipient(reader)!;
		expect(first.events.map((e) => e.id)).toEqual([row.id]);
		const second = store.drainRecipient(reader)!;
		expect(second).toMatchObject({ events: [], gap: true });
		expect(second.claimId).not.toBe(first.claimId);
		expect(
			store.markEmitted({ ...reader, claimId: first.claimId!, renderedEventIds: [row.id] }),
		).toBe(false);
		expect(
			store.markEmitted({ ...reader, claimId: second.claimId!, renderedEventIds: [row.id] }),
		).toBe(false);
		expect(store.markEmitted({ ...reader, claimId: second.claimId!, renderedEventIds: [] })).toBe(
			true,
		);
		expect(recap().runs[0]).toMatchObject({
			partial: true,
			claimed: { invalidation: 1 },
			handedOff: {},
			gaps: 1,
		});
	});
	it("keeps root and role counters separate, deduplicates stable calls and distinguishes unkeyed observations", () => {
		start();
		const anchor = {
			cohort,
			rootId,
			actor: "parent" as const,
			event: "PostToolUse",
			tool: "pharaoh_recon",
			toolUseId: "call-1",
		};
		expect(store.recordRecapBoundary(anchor)).toBe(true);
		expect(store.recordRecapBoundary(anchor)).toBe(true);
		for (const id of ["writer", "reader"])
			expect(workerBoundary(id, { ...anchor, actor: "worker" })).toBe(true);
		expect(store.recordRecapBoundary({ ...anchor, tool: "shell", toolUseId: undefined })).toBe(
			true,
		);
		expect(store.recordRecapBoundary({ ...anchor, actor: "unknown", tool: "pharaoh_share" })).toBe(
			true,
		);
		expect(
			store.recordRecapBoundary({
				...anchor,
				tool: "secret command output",
				toolUseId: "never-stored",
			}),
		).toBe(true);
		expect(store.registerFeedRoot({ cohort, rootId: "another-root", checkout })).toBe(true);
		expect(
			store.recordRecapBoundary({ ...anchor, rootId: "another-root", event: "SessionStart" }),
		).toBe(true);
		const view = recap();
		expect(view.runs).toHaveLength(2);
		expect(view.coverage).toBe("partial");
		const r = view.runs.find((run) => run.workers === 2)!;
		expect(r.toolCalls).toEqual({
			parent: { pharaoh_recon: 1 },
			worker: { pharaoh_recon: 2 },
			unknown: { pharaoh_share: 1 },
		});
		expect(r.unkeyedToolBoundaries.parent).toEqual({ shell: 1 });
		expect(JSON.stringify(state().recap)).not.toContain("never-stored");
		expect(recap().runs.find((run) => run.workers === 0)?.toolCalls.parent).toEqual({});
		authorize(2);
		expect(recap()).toEqual({ coverage: "unknown", runs: [] });
	});
	it("retains later per-role boundary activity after the invocation budget without inflating unique calls", () => {
		start();
		const call = { cohort, rootId, event: "PostToolUse", actor: "parent" as const, tool: "shell" };
		for (let n = 0; n < 128; n++)
			expect(store.recordRecapBoundary({ ...call, toolUseId: `call-${n}` })).toBe(true);
		expect(store.recordRecapBoundary({ ...call, toolUseId: "call-0" })).toBe(true);
		for (let n = 0; n < 2; n++) {
			expect(store.recordRecapBoundary({ ...call, toolUseId: "call-extra" })).toBe(true);
			expect(
				workerBoundary("reader", {
					event: "PostToolUse",
					actor: "worker",
					tool: "Read",
					toolUseId: "call-worker",
				}),
			).toBe(true);
		}
		expect(recap().runs[0]).toMatchObject({
			partial: true,
			toolCalls: { parent: { shell: 128 }, worker: {}, unknown: {} },
			unkeyedToolBoundaries: { parent: { shell: 2 }, worker: { Read: 2 }, unknown: {} },
		});
		expect(state().recap.runs[0].calls).toHaveLength(128);
	});
	it.each([
		["ref: refs/heads/main", "ref: refs/heads/feature"],
		["ref: refs/heads/main", "a".repeat(40)],
		["a".repeat(40), "b".repeat(40)],
	])("rejects old reads and writes immediately on a Git HEAD change from %s to %s", (before, after) => {
		start(`${before}\n`);
		const previous = recap().runs[0].runRef;
		const boundary = {
			cohort,
			rootId,
			actor: "parent" as const,
			event: "PostToolUse",
			tool: "shell",
			toolUseId: "after-change",
		};
		writeFileSync(join(checkout, ".git", "HEAD"), `${after}\n`);
		expect(store.readAccessProof({ cohort })).not.toBeNull();
		expect(recap()).toEqual({ coverage: "unknown", runs: [] });
		expect(store.recordRecapBoundary(boundary)).toBe(false);
		expect(state().recap).toBeUndefined();
		expect(
			workerBoundary("reader", {
				actor: "worker",
				event: "PostToolUse",
				tool: "Read",
				toolUseId: "after-change",
			}),
		).toBe(true);
		expect(recap()).toEqual({ coverage: "unknown", runs: [] });
		authorize();
		expect(store.recordRecapBoundary(boundary)).toBe(true);
		expect(recap().runs[0]).toMatchObject({
			partial: true,
			workers: 0,
			toolCalls: { parent: { shell: 1 }, worker: {} },
		});
		expect(recap().runs[0].runRef).not.toBe(previous);
	});
	it("rechecks checkout HEAD just before committing a capture and loses no operational rows", () => {
		start();
		const head = join(checkout, ".git", "HEAD");
		const before = state();
		expect(
			store.recordRecapBoundary({
				cohort,
				rootId,
				actor: "parent",
				event: "PostToolUse",
				toolUseId: "call",
				get tool() {
					writeFileSync(head, "ref: refs/heads/new\n");
					return "shell";
				},
			}),
		).toBe(false);
		expect(state().recap).toBeUndefined();
		expect(state().recipients).toEqual(before.recipients);
	});
	it.each([
		"current",
		"older recipient metadata",
	])("drops %s correlation before preview capacity checks and preserves transport acknowledgements", (mode) => {
		start();
		const reader = scope("reader");
		const writer = scope("writer");
		const row = finding(writer, "reported")!;
		const claim = store.drainRecipient(reader)!;
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		expect(watchModule(reader, "auth", authorizationIdentity)).toBe(true);
		const snapshot = state();
		const entry = snapshot.recipients.find(
			(r: { agentId: string }) => r.agentId === reader.agentId,
		);
		expect(entry.recapClaim).toBeUndefined();
		expect(snapshot.recap.runs[0].pending[0].events).toEqual([row.id]);
		if (mode !== "current") {
			delete snapshot.recap;
			entry.recapClaim = {
				id: claim.claimId,
				events: Array.from({ length: 32 }, () => randomUUID()),
			};
		}
		// Simulate a prior loader's retained fields at the hard byte cap.
		snapshot.padding = "";
		snapshot.padding = "x".repeat(262144 - Buffer.byteLength(JSON.stringify(snapshot)) - 16);
		writeState(snapshot);
		const preview = finding(writer, "fact", undefined, undefined, { previewOnly: true });
		expect(preview).not.toBeNull();
		const saved = state();
		expect(saved.events.map((e: { id: string }) => e.id)).toEqual([row.id]);
		expect(saved.previewEvents.map((e: { id: string }) => e.id)).toEqual([preview?.id]);
		expect(saved.hostedWatches).toHaveLength(1);
		expect(saved.recipients).toHaveLength(snapshot.recipients.length);
		expect(saved.previewEviction).toBe(snapshot.previewEviction);
		expect(
			saved.recipients.every((r: { recapClaim?: unknown }) => r.recapClaim === undefined),
		).toBe(true);
		expect(
			store.markEmitted({ ...reader, claimId: claim.claimId!, renderedEventIds: [row.id] }),
		).toBe(true);
	});
	it("never resurrects old accounting on epoch fallback, and limits run cardinality without evicting feed data", () => {
		start();
		const st = state();
		expect(recap().coverage).toBe("partial");
		expect(summarizeFeedRuns({ ...st, revision: randomUUID() }, time, revision()).coverage).toBe(
			"unknown",
		);
		expect(summarizeFeedRuns(st, time + 30 * 60_000, revision()).coverage).toBe("unknown");
		const event = finding("writer", "reported")!;
		for (let i = 0; i < 10; i++) {
			time++;
			const id = `session-${i}`;
			expect(store.registerFeedRoot({ cohort, rootId: id, checkout })).toBe(true);
			expect(
				store.recordRecapBoundary({ cohort, rootId: id, actor: "parent", event: "SessionStart" }),
			).toBe(true);
		}
		expect(recap().runs).toHaveLength(8);
		expect(recap().coverage).toBe("partial");
		expect(store.drainRecipient(scope("reader"))?.events.map((e) => e.id)).toContain(event.id);
		expect(store.clearFeedScope({ cohort })).toBe(true);
		expect(recap().coverage).toBe("unknown");
	});
});

describe("verified same-job sibling save pilot", () => {
	function joinWorker(agentId: string, job = rootId, enabled = true) {
		expect(store.registerFeedRoot({ cohort, rootId: job, checkout })).toBe(true);
		expect(
			store.registerRecipient({
				cohort,
				rootId: job,
				agentId,
				checkout,
				savePilot: enabled,
				saveStart: enabled,
				recapBoundary: { actor: "worker", event: "SubagentStart" },
			}),
		).toBe(true);
	}
	function active(agentId: string, job = rootId) {
		const proof = store.readAccessProof({ cohort });
		return {
			cohort,
			rootId: job,
			agentId,
			authorizationIdentity: feedAuthorizationIdentity(proof)!,
			revision: proof?.recapRevision ?? "",
		};
	}
	function begin(toolUseId: string, writer = "writer") {
		const saveAttempt = randomUUID(),
			input = active(writer);
		expect(
			store.registerRecipient({
				...input,
				checkout,
				savePilot: true,
				saveAttempt,
				recapBoundary: { actor: "worker", event: "PostToolUse", tool: "Edit", toolUseId },
			}),
		).toBe(true);
		return { ...input, toolUseId, saveAttempt };
	}
	function save(id: string, paths = ["src/provider.ts"], writer = "writer") {
		return store.recordNativeSave({ ...begin(id, writer), paths });
	}

	function pilotRuns() {
		const state = readState();
		return summarizeNativeSaves(state, time, liveRecapRevision(store.readAccessProof({ cohort })))
			?.runs;
	}
	const receipt = (claimId: string, worker = active("reader")) => ({ ...worker, claimId });
	const verifiedRead = (toolUseId: string, savePilot = true) =>
		store.recordObservation({
			...scope("reader"),
			paths: ["src/provider.ts"],
			savePilot,
			kind: "read",
			qualified: true,
			toolUseId,
		});
	function claim(actor = "reader", budget = 300, job = rootId) {
		return store.drainNativeSaves({ ...active(actor, job), maxBytes: budget });
	}
	beforeEach(() => {
		writeFileSync(join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
		authorize();
		joinWorker("writer");
		joinWorker("reader");
	});

	it("snapshots existing enrolled siblings, including a child that has never seen the file", () => {
		joinWorker("unrelated", "other-root");
		joinWorker("off", rootId, false);
		const firstBoundary = begin("edit-1");
		joinWorker("late");
		expect(store.recordNativeSave({ ...firstBoundary, paths: ["src/provider.ts"] })).toBe(true);
		expect(observe("late", ["src/provider.ts"])).toBe(true);
		expect(claim("late")).toBeNull();
		expect(claim("writer")).toBeNull();
		expect(claim("off")).toBeNull();
		expect(claim("unrelated", 300, "other-root")).toBeNull();
		expect(store.drainRecipient(scope("reader"))?.events).toEqual([]);
		const first = claim()!;
		expect(first.paths).toEqual(["src/provider.ts"]);
		expect(claim()).toBeNull();
		expect(save("edit-1")).toBe(false);
		const delivered = receipt(first.claimId);
		expect(store.isNativeSaveClaimCurrent(delivered)).toBe(true);
		expect(store.markNativeSaveEmitted(delivered)).toBe(true);
		expect(store.markNativeSaveEmitted(delivered)).toBe(false);
		expect(verifiedRead("read-1")).toBe(true);
		expect(verifiedRead("read-1")).toBe(true);
		const runs = pilotRuns();
		expect(runs?.find((r) => r.captured)).toMatchObject({
			captured: 1,
			paths: 1,
			opportunities: 1,
			claimed: 1,
			emitted: 1,
			followupReads: 1,
			followupEdits: 0,
		});
		expect(JSON.stringify(runs)).not.toContain("provider.ts");
	});

	it.each([
		9, 20,
	])("delivers all %s verified paths over bounded packets and coalesces equal/repeated saves", (size) => {
		const paths = Array.from({ length: size }, (_, i) => `src/p${i}.ts`);
		expect(save("batch-a", paths)).toBe(true);
		expect(save("batch-b", paths)).toBe(true);
		expect(claim("reader", 4)).toBeNull();
		const seen = [];
		for (let i = 0; i < size; i++) {
			const p = claim();
			if (!p) break;
			expect(p.paths.length).toBeLessThanOrEqual(8);
			expect(
				p.paths.reduce((n, path) => n + 1 + Buffer.byteLength(formatNativeSave(path)), 0),
			).toBeLessThanOrEqual(300);
			expect(store.markNativeSaveEmitted(receipt(p.claimId))).toBe(true);
			seen.push(...p.paths);
		}
		expect(seen.sort()).toEqual([...paths].sort());
		expect(pilotRuns()?.[0]).toMatchObject({
			captured: 2,
			paths: size * 2,
			opportunities: size * 2,
			claimed: size,
			emitted: size,
			coalesced: size,
		});
	});

	it("preserves enrollment across unknown hosts without credit or new capture on those boundaries", () => {
		const unknown = { ...active("reader"), checkout, saveAttempt: randomUUID() };
		expect(store.registerRecipient({ ...unknown, agentId: "unproven", saveStart: true })).toBe(
			true,
		);
		const recapBoundary = {
			actor: "worker",
			event: "PostToolUse",
			tool: "Edit",
			toolUseId: "unverified",
		} as const;
		expect(store.registerRecipient({ ...unknown, recapBoundary })).toBe(true);
		expect(
			store.recordNativeSave({ ...unknown, toolUseId: recapBoundary.toolUseId, paths: ["a.ts"] }),
		).toBe(false);
		expect(save("real")).toBe(true);
		expect(claim("unproven")).toBeNull();
		expect(store.markNativeSaveEmitted(receipt(claim()!.claimId))).toBe(true);
		expect(verifiedRead("unknown-host", false)).toBe(true);
		expect(pilotRuns()?.[0].followupReads).toBe(0);
		expect(verifiedRead("proven-host")).toBe(true);
		expect(pilotRuns()?.[0].followupReads).toBe(1);
		expect(store.registerRecipient({ ...unknown, savePilot: false })).toBe(true);
		expect(save("after-opt-out")).toBe(false);
		expect(claim()).toBeNull();
	});

	it("releases a known pre-output failure, but an ambiguous write is never replayed", () => {
		expect(save("a")).toBe(true);
		const first = claim()!;
		expect(store.releaseNativeSaveClaim(receipt(first.claimId))).toBe(true);
		const retry = claim()!;
		expect(retry.paths).toEqual(first.paths);
		expect(claim()).toBeNull();
		expect(save("b", ["src/second.ts"])).toBe(true);
		const later = claim()!;
		expect(later.paths).toEqual(["src/second.ts"]);
		expect(store.isNativeSaveClaimCurrent(receipt(retry.claimId))).toBe(false);
		expect(store.releaseNativeSaveClaim(receipt(retry.claimId))).toBe(false);
		expect(store.markNativeSaveEmitted(receipt(later.claimId))).toBe(true);
		expect(pilotRuns()?.[0]).toMatchObject({ claimed: 3, emitted: 1 });
	});

	it("renews the same scope without losing its audience, invalidates old claims on branch or epoch change, and requires a fresh join", () => {
		expect(save("a")).toBe(true);
		const oldReader = active("reader");
		time += 1500;
		authorize();
		joinWorker("reader");
		const p = claim()!;
		expect(store.isNativeSaveClaimCurrent(receipt(p.claimId, oldReader))).toBe(true);
		writeFileSync(join(checkout, ".git", "HEAD"), "ref: refs/heads/new\n");
		expect(store.isNativeSaveClaimCurrent(receipt(p.claimId, oldReader))).toBe(false);
		expect(pilotRuns()).toBeUndefined();
		authorize(2);
		expect(store.markNativeSaveEmitted(receipt(p.claimId, oldReader))).toBe(false);
		expect(save("a")).toBe(false); // A delayed ordinary callback cannot bind to a new proof.
		joinWorker("writer");
		expect(save("b")).toBe(false);
		joinWorker("reader");
		expect(claim()).toBeNull();
		expect(save("c")).toBe(true);
		const q = claim()!;
		expect(store.clearFeedScope({ cohort })).toBe(true);
		expect(store.markNativeSaveEmitted(receipt(q.claimId, oldReader))).toBe(false);
	});

	it("keeps a burst of saves outside existing findings, preview events, and their packet budget", () => {
		for (let i = 0; i < 13; i++) joinWorker(`worker-${i}`);
		joinWorker("last");
		joinWorker("seventeenth");
		// The maximum active audience is 15 siblings. An overflow worker gets no path data.
		expect(
			store.registerRecipient({ ...scope("reader"), checkout, interests: ["src/existing.ts"] }),
		).toBe(true);
		for (const [kind, previewOnly] of [
			["reported", false],
			["invalidation", false],
			["fact", true],
		] as const)
			expect(
				store.publishFinding({
					...scope("writer"),
					kind,
					...(previewOnly ? { previewOnly: true as const } : {}),
					summary: "Existing event.",
					references: ["src/existing.ts"],
				}),
			).toBeTruthy();
		const paths = Array.from({ length: 20 }, (_, i) => `src/f${i}.ts`);
		for (let i = 0; i < 3; i++) expect(save(`burst-${i}`, paths, `worker-${i}`)).toBe(true);
		expect(save("overflow", paths)).toBe(false);
		expect(claim("seventeenth")).toBeNull();
		expect(claim("reader", 0)).toBeNull();
		expect(
			store.drainRecipient({ ...scope("reader"), preview: true })?.events.map((e) => e.kind),
		).toEqual(["reported", "invalidation", "fact"]);
		expect(pilotRuns()?.[0]).toMatchObject({ captured: 3, paths: 60, opportunities: 900 });
		expect(pilotRuns()?.[0].capacityMisses).toBeGreaterThan(0);
		const state = readState();
		const all = Buffer.byteLength(JSON.stringify(state));
		state.padding = "p".repeat(262144 - all - 30);
		writeState(state);
		expect(finding("writer", "reported", "Another saved fact.", ["src/existing.ts"])).toBeTruthy();
		const after = readState();
		expect(after.events).toHaveLength(3);
		expect(after.previewEvents).toHaveLength(1);
		expect(after.nativeSaves?.ops.length ?? 0).toBeLessThan(3);
		expect(Buffer.byteLength(JSON.stringify(after))).toBeLessThanOrEqual(262144);
	});

	it("does not turn the replay of an earlier native callback into a post-handoff follow-up", () => {
		expect(verifiedRead("early")).toBe(true);
		expect(save("save")).toBe(true);
		const p = claim()!;
		expect(store.markNativeSaveEmitted(receipt(p.claimId))).toBe(true);
		expect(verifiedRead("early")).toBe(true);
		expect(pilotRuns()?.[0].followupReads).toBe(0);
		expect(verifiedRead("fresh")).toBe(true);
		expect(pilotRuns()?.[0].followupReads).toBe(1);
	});

	it("drops pre-disable saves when a worker withdraws and rejoins", () => {
		expect(save("a")).toBe(true);
		const before = claim()!;
		joinWorker("reader", rootId, false);
		expect(store.isNativeSaveClaimCurrent(receipt(before.claimId))).toBe(false);
		expect(save("while-off")).toBe(false);
		joinWorker("reader");
		expect(save("while-off")).toBe(false); // Empty original audience stays empty.
		expect(claim()).toBeNull();
		expect(save("after")).toBe(true);
		expect(claim()?.paths).toEqual(["src/provider.ts"]);
	});

	it("closes a saturated producer and rejects retained identifiers with a non-string type", () => {
		const snapshot = readState(),
			r = snapshot.nativeSaves.runs[0],
			revision = active("writer").revision;
		r.key = [r.key];
		expect(summarizeNativeSaves(snapshot, time, revision)).toBeNull();
		r.key = r.key[0];
		r.seen = Array.from({ length: 128 }, (_, i) => [i.toString(16).padStart(32, "0"), time - 1]);
		writeState(snapshot);
		expect(save("overflow")).toBe(false);
		// Even if the quota becomes available, the untracked original ID cannot route to a new audience.
		const released = readState();
		released.nativeSaves.runs[0].seen = [];
		writeState(released);
		joinWorker("later");
		expect(save("overflow")).toBe(false);
		expect(claim("later")).toBeNull();
	});

	it("fails closed on stale captured scope, leaked capability, unsafe paths or missing invocation ID", () => {
		const send = begin("late");
		for (const paths of [
			["../bad.ts"],
			["src/./x.ts"],
			["src//x.ts"],
			[store.recipientCapability(scope("reader"))!],
			Array.from({ length: 21 }, (_, i) => `p${i}`),
		])
			expect(save(randomUUID(), paths)).toBe(false);
		expect(store.recordNativeSave({ ...send, paths: ["ok"], toolUseId: "" })).toBe(false);
		expect(store.recordNativeSaveMiss({ ...begin("deadline"), reason: "deadline" })).toBe(true);
		joinWorker("late");
		expect(save("deadline")).toBe(false);
		expect(save("late")).toBe(false); // Prior attempt ended without output.
		expect(save("large", ["x".repeat(300)])).toBe(false);
		expect(save("large", ["fits.ts"])).toBe(false);
		expect(claim("late")).toBeNull();
		expect(pilotRuns()?.[0]).toMatchObject({ deadlineMisses: 1, captured: 0 });
		time += 60_001;
		expect(store.recordNativeSave({ ...send, paths: ["ok"], toolUseId: "late" })).toBe(false);
		authorize(9);
		expect(store.recordNativeSave({ ...send, paths: ["ok"], toolUseId: "old" })).toBe(false);
		expect(claim()).toBeNull();
	});
});
