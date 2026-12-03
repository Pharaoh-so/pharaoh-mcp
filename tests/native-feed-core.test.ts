/** Native feed regressions exercise private disk state and real scope/claim boundaries, without mocked IO. */
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
import { beginFeedSignIn, commitFeedSignIn } from "../runtime/feed-signin.mjs";
import {
	createFeedStore,
	type FeedAccessProof,
	feedProofIdentity,
	type HostedFeedPublication,
} from "../runtime/feed-store.mjs";

let home: string;
let credentialsPath: string;
let checkout: string;
let generation: string;
let time: number;
let cohort: string;
let store: ReturnType<typeof createFeedStore>;
const registration = "00000000-0000-4000-8000-000000000001";
const server = "https://mcp.pharaoh.so";
const rootId = "native-root";
const options = () => ({ home, credentialsPath, now: () => time });
const scope = (agentId: string) => ({ cohort, rootId, agentId });
function authorize(epoch = 1): FeedAccessProof {
	const proof: FeedAccessProof = {
		version: 1,
		issuer: server,
		actor: 123,
		owner: "tenant-1",
		repo: "owner/repo",
		epoch,
		signIn: generation,
		checkout,
		checkoutIdentity: feedCheckoutIdentity(checkout)!,
		requestedAt: time,
		expiresAt: time + 60_000,
	};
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
function connection(clientVersion = "0.166.0", state: "pending" | "initialized" = "initialized") {
	const value = {
		id: randomUUID(),
		cohort,
		client: "codex" as const,
		signIn: generation,
		checkout,
		state,
		name: "codex-mcp-client",
		clientVersion,
	};
	expect(store.recordFeedConnection(value)).toBe(true);
	return value;
}
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-native-core-")));
	chmodSync(home, 0o700);
	mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
	credentialsPath = join(home, ".pharaoh", "credentials.json");
	writeFileSync(credentialsPath, "{}", { mode: 0o600 });
	const pending = beginFeedSignIn(server, credentialsPath);
	writeFileSync(credentialsPath, JSON.stringify({ native_feed_generation: pending.generation }), {
		mode: 0o600,
	});
	generation = commitFeedSignIn(pending, credentialsPath);
	writeFeedJSON(feedRoot({ home }), "registration-codex.json", {
		version: 1,
		client: "codex",
		registration,
	});
	checkout = join(home, "repo");
	mkdirSync(checkout, { mode: 0o700 });
	mkdirSync(join(checkout, ".git"), { mode: 0o700 });
	time = Date.now();
	cohort = deriveFeedCohortKey({
		client: "codex",
		registration,
		server,
		serverArgv: [],
		signIn: generation,
		checkout,
	})!;
	store = createFeedStore(options());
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
		const gate = () =>
			resolveFeedProfile({
				...options(),
				cohort,
				registration,
				client: "codex",
				event: "PostToolUse",
				now: time,
			});
		expect(gate()).toMatchObject({ admit: true, basis: "cohort", exactVersion: "unknown" });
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
		expect(
			resolveFeedProfile({
				...options(),
				cohort,
				registration,
				client: "codex",
				event: "PostToolUse",
				now: time,
			}).admit,
		).toBe(false);
	});
	it("honors a saved native opt-out and fails closed on a malformed choice", () => {
		connection();
		for (const choice of [{ version: 1, enabled: false }, { broken: true }]) {
			writeFeedJSON(feedRoot(options()), "choice-codex.json", choice);
			expect(
				resolveFeedProfile({
					...options(),
					cohort,
					registration,
					client: "codex",
					event: "PostToolUse",
					now: time,
				}).admit,
			).toBe(false);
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
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		recipient("worker-c", ["src/other.ts"]);
		expect(
			store.publishFinding({
				...scope("worker-a"),
				kind: "invalidation",
				references: ["src/shared.ts"],
				summary: "Saved file changed.",
			}),
		).not.toBeNull();
		expect(store.drainRecipient(scope("worker-a"))?.events).toHaveLength(0);
		expect(store.drainRecipient(scope("worker-c"))?.events).toHaveLength(0);
		const first = store.drainRecipient({ ...scope("worker-b"), maxChars: 160 })!;
		expect(first.events).toHaveLength(1);
		expect(store.drainRecipient(scope("worker-b"))).toMatchObject({ events: [], gap: true });
	});
	it("keeps preview notices outside the old v1 fallback's events and routes each proven author once", () => {
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		setNativeFeedPreviewEnabled("codex", true, options());
		const path = "src/shared.ts";
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		for (const agentId of ["worker-a", "worker-b", "worker-a"]) {
			expect(store.recordObservation({ ...scope(agentId), paths: [path], kind: "read" })).toBe(
				true,
			);
		}
		for (const observation of store.readObservations({ cohort })) {
			expect(
				store.publishOverlap({
					...scope(observation.agentId),
					observationId: observation.id,
					path,
					provenance: { head: "a".repeat(40), fingerprint: "b".repeat(64) },
					authorizationIdentity,
				}),
			).toBe("published");
		}
		const base = store.publishFinding({
			...scope("worker-a"),
			kind: "invalidation",
			references: [path],
			summary: "Saved file changed.",
		});
		expect(base).not.toBeNull();
		setNativeFeedPreviewEnabled("codex", false, options());
		const wire = () =>
			JSON.parse(readFileSync(join(feedRoot(options()), "state", `${cohort}.json`), "utf8"));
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
		const prior = authorize();
		recipient("worker-a");
		recipient("worker-b");
		const path = "src/shared.ts";
		expect(store.recordObservation({ ...scope("worker-a"), paths: [path], kind: "read" })).toBe(
			true,
		);
		const [observation] = store.readObservations({ cohort });
		expect(
			store.publishOverlap({
				...scope("worker-a"),
				observationId: observation.id,
				path,
				provenance: { head: "a".repeat(40), fingerprint: "b".repeat(64) },
				authorizationIdentity: store.currentAuthorizationIdentity({ cohort })!,
			}),
		).toBe("published");
		const root = feedRoot(options());
		const name = `${cohort}.json`;
		const readState = () => JSON.parse(readFileSync(join(root, "state", name), "utf8"));
		const state = readState();
		expect(state.previewEvents).toHaveLength(1);
		const next = { ...prior, actor: prior.actor + 1, scopeRevision: randomUUID() };
		const identity = feedProofIdentity(next);
		// The fallback rotates its known state fields and preserves the preview lane verbatim.
		writeFeedJSON(
			join(root, "state"),
			name,
			{
				...state,
				proofIdentity: identity,
				revision: next.scopeRevision,
				events: [],
				observations: [],
				receipts: [],
				producer: {},
				recipients: state.recipients.map((entry: Record<string, unknown>) => ({
					...entry,
					proofIdentity: identity,
					seeded: false,
					claimed: [],
					pendingClaims: [],
					capability: null,
				})),
			},
			262_144,
		);
		writeFeedJSON(join(root, "proofs"), name, next, 4096);
		expect(store.readAccessProof({ cohort })).toMatchObject({
			actor: next.actor,
			epoch: prior.epoch,
		});
		expect(readState().previewEvents).toHaveLength(1);
		expect(store.drainRecipient({ ...scope("worker-b"), preview: true })?.events).toEqual([]);
		expect(readState().previewEvents).toEqual([]);
	});

	it("drops hosted watch baselines when an overlap-only runtime rebinds the preview lane", () => {
		const prior = authorize();
		recipient("worker-a");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		expect(
			store.recordHostedModuleWatch({
				...scope("worker-a"),
				module: "auth",
				authorizationIdentity,
			}),
		).toBe(true);
		expect(store.readHostedModuleWatches({ cohort, authorizationIdentity })).toEqual(["auth"]);

		const root = feedRoot(options());
		const name = `${cohort}.json`;
		const state = JSON.parse(readFileSync(join(root, "state", name), "utf8"));
		const next = { ...prior, actor: prior.actor + 1, scopeRevision: randomUUID() };
		const proofIdentity = feedProofIdentity(next);
		const previewScope = feedHash(JSON.stringify([proofIdentity, next.scopeRevision]));
		// Overlap-only code knows the preview binding but preserves the older hosted binding.
		writeFeedJSON(
			join(root, "state"),
			name,
			{
				...state,
				proofIdentity,
				revision: next.scopeRevision,
				previewScope,
				recipients: state.recipients.map((entry: Record<string, unknown>) => ({
					...entry,
					proofIdentity,
					capability: null,
				})),
			},
			262_144,
		);
		writeFeedJSON(join(root, "proofs"), name, next, 4096);
		expect(store.currentAuthorizationIdentity({ cohort })).toBe(previewScope);
		expect(store.readHostedModuleWatches({ cohort, authorizationIdentity: previewScope })).toEqual(
			[],
		);
	});

	it.each([
		"revocation",
		"rotation",
	])("retains dormant hosted watches through expiry until %s", (change) => {
		authorize();
		recipient("worker-a");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort });
		if (!authorizationIdentity) throw new Error("Fixture feed access was unavailable");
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
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort });
		if (!authorizationIdentity) throw new Error("Fixture feed access was unavailable");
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
			expect(
				store.recordHostedModuleWatch({ ...scope(agentId), module, authorizationIdentity }),
			).toBe(true);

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
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort });
		if (!authorizationIdentity) throw new Error("Fixture feed access was unavailable");
		const access = { cohort, authorizationIdentity };
		const watcher = scope("worker-a");
		const sibling = scope("worker-b");
		for (const initial of [watcher, sibling]) {
			const claimId = store.drainRecipient(initial)?.claimId;
			if (!claimId) throw new Error("Fixture seed was not claimed");
			expect(store.markEmitted({ ...initial, claimId })).toBe(true);
		}
		expect(
			store.recordHostedModuleWatch({ ...watcher, module: "auth", authorizationIdentity }),
		).toBe(true);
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
		const wire = JSON.parse(
			readFileSync(join(feedRoot(options()), "state", `${cohort}.json`), "utf8"),
		);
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
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort });
		if (!authorizationIdentity) throw new Error("Fixture feed access was unavailable");
		const access = { cohort, authorizationIdentity };
		const watcher = scope("worker-a");
		const preview = () => store.drainRecipient({ ...watcher, preview: true });
		expect(
			store.recordHostedModuleWatch({ ...watcher, module: "auth", authorizationIdentity }),
		).toBe(true);
		expect(
			store.publishFinding({
				...scope("worker-b"),
				kind: "invalidation",
				summary: "Saved file changed.",
				references: ["src/shared.ts"],
			}),
		).not.toBeNull();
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
		authorize();
		recipient("worker-a");
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort });
		if (!authorizationIdentity) throw new Error("Fixture feed access was unavailable");
		const watcher = scope("worker-a");
		const access = { cohort, authorizationIdentity };
		for (const module of ["auth", "db"])
			expect(store.recordHostedModuleWatch({ ...watcher, module, authorizationIdentity })).toBe(
				true,
			);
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
		authorize();
		recipient("worker-a");
		const path = "src/shared.ts";
		expect(store.recordObservation({ ...scope("worker-a"), paths: [path], kind: "read" })).toBe(
			true,
		);
		const [observation] = store.readObservations({ cohort });
		const input = {
			...scope("worker-a"),
			observationId: observation.id,
			path,
			provenance: { head: "a".repeat(40), fingerprint: "b".repeat(64) },
			authorizationIdentity: store.currentAuthorizationIdentity({ cohort })!,
		};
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
		authorize();
		recipient("worker-a");
		recipient("worker-b");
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
		expect(
			store
				.drainRecipient({ ...scope("worker-b"), maxChars: 160 })
				?.events.map((event) => event.summary),
		).toEqual(["Saved file changed."]);
	});
	it("replays retained events when a worker learns a path later, but never across roots", () => {
		authorize();
		recipient("worker-a");
		recipient("worker-b", []);
		store.publishFinding({
			...scope("worker-a"),
			kind: "reported",
			references: ["src/shared.ts"],
			summary: "Shared contract discovered.",
		});
		expect(store.drainRecipient(scope("worker-b"))?.events).toHaveLength(0);
		store.recordObservation({ ...scope("worker-b"), paths: ["src/shared.ts"] });
		expect(store.drainRecipient(scope("worker-b"))?.events).toHaveLength(1);
		const other = { ...scope("worker-d"), rootId: "another-root" };
		store.registerFeedRoot({ ...other, checkout });
		store.registerRecipient({ ...other, checkout, interests: ["src/shared.ts"] });
		expect(store.drainRecipient(other)?.events).toHaveLength(0);
	});
	it("does not claim a report that cannot fit the current packet", () => {
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		const seed = store.drainRecipient(scope("worker-b"))!;
		store.markEmitted({
			...scope("worker-b"),
			claimId: seed.claimId!,
			authorizationIdentity: seed.authorizationIdentity,
		});
		store.publishFinding({
			...scope("worker-a"),
			kind: "reported",
			references: ["src/shared.ts"],
			summary: "A valid compact report.",
		});
		expect(store.drainRecipient({ ...scope("worker-b"), maxChars: 1 })).toMatchObject({
			events: [],
			gap: false,
			claimId: null,
		});
		expect(store.drainRecipient(scope("worker-b"))?.events).toHaveLength(1);
	});
	it("withdraws expired access and clears retained data when the epoch changes", () => {
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		store.publishFinding({
			...scope("worker-a"),
			kind: "reported",
			references: ["src/shared.ts"],
			summary: "An old authorized report.",
		});
		time += 60_001;
		expect(store.drainRecipient(scope("worker-b"))).toBeNull();
		authorize(2);
		expect(store.drainRecipient(scope("worker-b"))?.events).toHaveLength(0);
	});
	it("consumes a local share receipt once and rejects accepted labels and path escapes", () => {
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		const recipientToken = store.recipientCapability(scope("worker-a"))!;
		const receiptId = store.createShareReceipt({
			cohort,
			recipientToken,
			finding: { kind: "reported", summary: "A bounded report.", references: ["src/shared.ts"] },
		})!;
		expect(store.consumeShareReceipt({ ...scope("worker-a"), receiptId })).not.toBeNull();
		expect(store.consumeShareReceipt({ ...scope("worker-a"), receiptId })).toBeNull();
		expect(
			store.createShareReceipt({
				cohort,
				recipientToken,
				finding: { kind: "accepted" as "reported", summary: "spoof", references: [] },
			}),
		).toBeNull();
		expect(
			store.publishFinding({
				...scope("worker-a"),
				kind: "reported",
				summary: "escape",
				references: ["../secret"],
			}),
		).toBeNull();
	});
	it("atomically fences targeted invalidation and stale proof or worker publication", () => {
		const old = authorize();
		recipient("worker-a");
		const revision = store.readScopeRevision({ cohort })!,
			authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		expect(store.clearFeedScope({ cohort, expectedRevision: revision })).toBe(true);
		expect(store.readAccessProof({ cohort })).toBeNull();
		expect(store.putAccessProof({ cohort, proof: old, expectedRevision: revision })).toBe(false);
		authorize(2);
		recipient("worker-a");
		expect(
			store.publishFinding({
				...scope("worker-a"),
				kind: "reported",
				summary: "Old report.",
				references: ["src/shared.ts"],
				authorizationIdentity,
			}),
		).toBeNull();
		expect(store.clearFeedScope({ cohort, expectedRevision: revision })).toBe(false);
		expect(store.readAccessProof({ cohort })).not.toBeNull();
	});
	it("rejects a claimed old proof at handoff and a retargeted checkout", () => {
		authorize();
		recipient("worker-a");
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
		authorize();
		recipient("worker-a");
		recipient("worker-b");
		const recipientToken = store.recipientCapability(scope("worker-a"))!;
		const finding = {
			kind: "reported" as const,
			summary: "A compact report.",
			references: ["src/shared.ts"],
		};
		const receiptId = store.createShareReceipt({ cohort, recipientToken, finding })!;
		expect(store.consumeShareReceipt({ ...scope("worker-b"), receiptId })).toBeNull();
		expect(store.consumeShareReceipt({ ...scope("worker-a"), receiptId })).not.toBeNull();
		authorize(2);
		recipient("worker-a");
		expect(store.createShareReceipt({ cohort, recipientToken, finding })).toBeNull();
		expect(store.recipientCapability(scope("worker-a"))).not.toBe(recipientToken);
	});
	it("refuses credential or source-shaped report content and references before persistence", () => {
		authorize();
		recipient("worker-a");
		const recipientToken = store.recipientCapability(scope("worker-a"))!;
		for (const summary of [
			"ghp_fixture_not_a_real_credential",
			"api_key=fixture-only",
			"Bearer fixture-credential",
			"const value = 1;",
			"```code```",
		]) {
			expect(
				store.publishFinding({
					...scope("worker-a"),
					kind: "reported",
					summary,
					references: ["src/shared.ts"],
				}),
			).toBeNull();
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
			expect(
				store.publishFinding({
					...scope("worker-a"),
					kind: "reported",
					summary: "A report.",
					references: [reference],
				}),
			).toBeNull();
			expect(store.recordObservation({ ...scope("worker-a"), paths: [reference] })).toBe(false);
		}
		expect(
			readFileSync(join(feedRoot(options()), "state", `${cohort}.json`), "utf8"),
		).not.toContain("fixture-only");
	});
	it("expires abandoned data on disk and never jams on byte-heavy observations", () => {
		authorize();
		recipient("worker-a");
		for (let i = 0; i < 40; i++)
			expect(
				store.recordObservation({
					...scope("worker-a"),
					paths: Array.from({ length: 16 }, (_, j) => `src/${i}-${j}-${"x".repeat(450)}.ts`),
				}),
			).toBe(true);
		expect(
			store.publishFinding({
				...scope("worker-a"),
				kind: "reported",
				summary: "Still usable.",
				references: ["src/shared.ts"],
			}),
		).not.toBeNull();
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
			expect(text).not.toMatch(/from\s+["']node:(?:child_process|https?|net|tls)["']/);
			for (const match of text.matchAll(/from\s+["'](\.\.?\/[^"']+)["']/g))
				visit(resolve(dirname(file), match[1]));
		}
		visit(resolve(import.meta.dirname, "../runtime/feed-identity.mjs"));
		expect(visited.size).toBeGreaterThan(2);
	});
});

describe("authorized native session accounting", () => {
	const state = () =>
		JSON.parse(readFileSync(join(feedRoot(options()), "state", `${cohort}.json`), "utf8"));
	const revision = () => liveRecapRevision(store.readAccessProof({ cohort }));
	const recap = () => summarizeFeedRuns(state(), time, revision());
	function start(head = "ref: refs/heads/main\n") {
		writeFileSync(join(checkout, ".git", "HEAD"), head, { mode: 0o600 });
		authorize();
		recipient("writer");
		recipient("reader");
		expect(
			store.recordRecapBoundary({ cohort, rootId, actor: "parent", event: "SessionStart" }),
		).toBe(true);
		for (const agent of ["writer", "reader"])
			expect(
				store.registerRecipient({
					...scope(agent),
					checkout,
					recapBoundary: { actor: "worker", event: "SubagentStart" },
				}),
			).toBe(true);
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
		const change = store.publishFinding({
			...writer,
			kind: "invalidation",
			references: ["src/shared.ts"],
		})!;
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
		expect(
			store.recordHostedModuleWatch({ ...reader, module: "auth", authorizationIdentity }),
		).toBe(true);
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
		writeFeedJSON(join(feedRoot(options()), "state"), `${cohort}.json`, snapshot, 262144);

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
		const row = store.publishFinding({
			...scope("writer"),
			kind: "invalidation",
			references: ["src/shared.ts"],
		})!;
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
			expect(
				store.registerRecipient({
					...scope(id),
					checkout,
					recapBoundary: { ...anchor, actor: "worker" },
				}),
			).toBe(true);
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
				store.registerRecipient({
					...scope("reader"),
					checkout,
					recapBoundary: {
						event: "PostToolUse",
						actor: "worker",
						tool: "Read",
						toolUseId: "call-worker",
					},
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
		start(before + "\n");
		const previous = recap().runs[0].runRef;
		const boundary = {
			cohort,
			rootId,
			actor: "parent" as const,
			event: "PostToolUse",
			tool: "shell",
			toolUseId: "after-change",
		};
		writeFileSync(join(checkout, ".git", "HEAD"), after + "\n");
		expect(store.readAccessProof({ cohort })).not.toBeNull();
		expect(recap()).toEqual({ coverage: "unknown", runs: [] });
		expect(store.recordRecapBoundary(boundary)).toBe(false);
		expect(state().recap).toBeUndefined();
		expect(
			store.registerRecipient({
				...scope("reader"),
				checkout,
				recapBoundary: {
					actor: "worker",
					event: "PostToolUse",
					tool: "Read",
					toolUseId: "after-change",
				},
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
		const row = store.publishFinding({
			...writer,
			kind: "reported",
			references: ["src/shared.ts"],
		})!;
		const claim = store.drainRecipient(reader)!;
		const authorizationIdentity = store.currentAuthorizationIdentity({ cohort })!;
		expect(
			store.recordHostedModuleWatch({ ...reader, module: "auth", authorizationIdentity }),
		).toBe(true);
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
		writeFeedJSON(join(feedRoot(options()), "state"), `${cohort}.json`, snapshot, 262144);
		const preview = store.publishFinding({
			...writer,
			kind: "fact",
			previewOnly: true,
			references: ["src/shared.ts"],
		});
		expect(preview).not.toBeNull();
		const saved = state();
		expect(saved.events.map((e: { id: string }) => e.id)).toEqual([row.id]);
		expect(saved.previewEvents.map((e: { id: string }) => e.id)).toEqual([preview!.id]);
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
		const event = store.publishFinding({
			...scope("writer"),
			kind: "reported",
			references: ["src/shared.ts"],
		})!;
		for (let i = 0; i < 10; i++) {
			time++;
			const id = "session-" + i;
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
