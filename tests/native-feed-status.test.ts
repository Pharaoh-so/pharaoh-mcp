/** Local status reports authorized retained metadata and distinguishes claims from delivery. */
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeFeedRegistration, setNativeFeedEnabled } from "../runtime/feed-hooks.mjs";
import {
	deriveFeedCohortKey,
	feedCheckoutIdentity,
	readFeedSignInGeneration,
} from "../runtime/feed-identity.mjs";
import { feedRoot } from "../runtime/feed-io.mjs";
import { createFeedStore, type FeedAccessProof } from "../runtime/feed-store.mjs";
import { saveAuthorizedCredentials } from "../src/credentials.js";
import { nativeFeedStatus } from "../src/native-feed-status.js";

let home: string, credentialsPath: string, checkout: string, cohort: string, generation: string;
let store: ReturnType<typeof createFeedStore>;
const ROOT = "root";
const options = () => ({ home, credentialsPath });
function proof(epoch = 1): FeedAccessProof {
	return {
		version: 1,
		issuer: "https://mcp.pharaoh.so",
		actor: 123,
		owner: 456,
		repo: "fixture/repo",
		epoch,
		signIn: generation,
		checkout,
		checkoutIdentity: feedCheckoutIdentity(checkout)!,
		requestedAt: Date.now(),
		expiresAt: Date.now() + 60_000,
	};
}
function recipient(agentId: string) {
	expect(store.registerFeedRoot({ cohort, rootId: ROOT, checkout })).toBe(true);
	expect(
		store.registerRecipient({
			cohort,
			rootId: ROOT,
			agentId,
			checkout,
			interests: ["src/example.ts"],
		}),
	).toBe(true);
}
function publish() {
	recipient("writer");
	recipient("reader");
	expect(
		store.publishFinding({
			cohort,
			rootId: ROOT,
			agentId: "writer",
			kind: "reported",
			references: ["src/example.ts"],
			summary: "DO_NOT_INCLUDE_REPORT_CONTENT",
		}),
	).not.toBeNull();
}
beforeEach(async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-19T00:00:00Z"));
	home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-feed-status-")));
	mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
	checkout = join(home, "repo");
	mkdirSync(checkout);
	mkdirSync(join(checkout, ".git"));
	writeFileSync(join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
	credentialsPath = join(home, ".pharaoh", "credentials.json");
	await saveAuthorizedCredentials(
		{
			version: 2,
			access_token: "fixture-access",
			refresh_token: "fixture-refresh",
			expires_in: 604800,
			expires_at: "2999-01-01T00:00:00Z",
			refresh_expires_at: "2999-02-01T00:00:00Z",
			sse_url: "https://mcp.pharaoh.so/sse/fixture",
			github_login: "fixture",
			tenant_name: "fixture",
			repos: ["fixture/repo"],
		},
		credentialsPath,
	);
	generation = readFeedSignInGeneration(options())!;
	const registration = nativeFeedRegistration("codex", { home });
	cohort = deriveFeedCohortKey({
		client: "codex",
		registration,
		server: "https://mcp.pharaoh.so",
		signIn: generation,
		checkout,
	})!;
	store = createFeedStore(options());
	expect(
		store.recordFeedConnection({
			id: randomUUID(),
			cohort,
			client: "codex",
			signIn: generation,
			checkout,
			state: "initialized",
			name: "codex-mcp-client",
			clientVersion: "0.166.0",
		}),
	).toBe(true);
	expect(store.putAccessProof({ cohort, proof: proof() })).toBe(true);
});
afterEach(() => {
	vi.useRealTimers();
	rmSync(home, { recursive: true, force: true });
});

describe("native feed status", () => {
	it("counts queued events, claims and confirmed output separately without exposing report contents", () => {
		publish();
		const pending = store.drainRecipient({ cohort, rootId: ROOT, agentId: "reader" })!;
		const before = nativeFeedStatus(options());
		expect(before.status).toBe("available");
		expect(before.cohorts[0]).toMatchObject({
			repo: "fixture/repo",
			compatibility: "eligible",
			compatibilityReason: "compatible",
			observedProfiles: [{ client: "codex", version: "0.166.0" }],
			queuedEvents: 1,
			recipients: 2,
			claimedEvents: 1,
			emittedPackets: 0,
			pendingClaims: 1,
			events: [{ kind: "reported", references: ["src/example.ts"] }],
		});
		expect(JSON.stringify(before)).not.toContain("DO_NOT_INCLUDE_REPORT_CONTENT");
		expect(JSON.stringify(before)).not.toContain("fixture-access");
		expect(JSON.stringify(before)).not.toContain(checkout);
		expect(before.semantics.emitted).toContain("not model consumption");
		expect(before.semantics.observed).toContain("requires independent native evidence");
		expect(
			store.markEmitted({ cohort, rootId: ROOT, agentId: "reader", claimId: pending.claimId! }),
		).toBe(true);
		expect(nativeFeedStatus(options()).cohorts[0]).toMatchObject({
			claimedEvents: 1,
			emittedPackets: 1,
			pendingClaims: 0,
		});
	});

	it("keeps tool activity scoped to each native session and summarizes workers without identifiers", () => {
		const quietRoot = "other-private-session";
		for (const rootId of [ROOT, quietRoot]) {
			expect(store.registerFeedRoot({ cohort, rootId, checkout })).toBe(true);
			expect(
				store.recordRecapBoundary({ cohort, rootId, actor: "parent", event: "SessionStart" }),
			).toBe(true);
		}
		expect(
			store.recordRecapBoundary({
				cohort,
				rootId: ROOT,
				actor: "parent",
				event: "PostToolUse",
				tool: "pharaoh_recon",
				toolUseId: "private-parent-invocation",
			}),
		).toBe(true);
		for (const agentId of ["private-worker-one", "private-worker-two"]) {
			expect(
				store.registerRecipient({
					cohort,
					rootId: ROOT,
					agentId,
					checkout,
					recapBoundary: { actor: "worker", event: "SubagentStart" },
				}),
			).toBe(true);
		}
		for (let retry = 0; retry < 2; retry++) {
			expect(
				store.registerRecipient({
					cohort,
					rootId: ROOT,
					agentId: "private-worker-one",
					checkout,
					recapBoundary: {
						actor: "worker",
						event: "PostToolUse",
						tool: "shell",
						toolUseId: "private-worker-invocation",
					},
				}),
			).toBe(true);
		}
		const [cohortView] = nativeFeedStatus(options()).cohorts;
		expect(cohortView?.sessionRecap.coverage).toBe("partial");
		expect(cohortView?.sessionRecap.runs).toHaveLength(2);
		const worked = cohortView?.sessionRecap.runs.find((run) => run.workers === 2);
		expect(worked).toMatchObject({
			toolCalls: { parent: { pharaoh_recon: 1 }, worker: { shell: 1 } },
			distinctFiles: 0,
			acceptedShares: 0,
			followups: { read: 0, edit: 0 },
		});
		expect(cohortView?.sessionRecap.runs.find((run) => run.workers === 0)).toMatchObject({
			toolCalls: { parent: {}, worker: {} },
		});
		expect(new Set(cohortView?.sessionRecap.runs.map((run) => run.runRef)).size).toBe(2);
		const json = JSON.stringify(cohortView?.sessionRecap);
		for (const privateValue of [ROOT, quietRoot, "private-worker", "private-parent", checkout]) {
			expect(json).not.toContain(privateValue);
		}
	});

	it.each([
		["ref: refs/heads/main", "ref: refs/heads/next"],
		["ref: refs/heads/main", "a".repeat(40)],
		["a".repeat(40), "b".repeat(40)],
	])("hides recaps immediately when the current HEAD changes (%s → %s)", (previous, next) => {
		const head = join(checkout, ".git", "HEAD");
		writeFileSync(head, `${previous}\n`);
		vi.advanceTimersByTime(1);
		expect(store.putAccessProof({ cohort, proof: proof() })).toBe(true);
		publish();
		expect(
			store.recordRecapBoundary({ cohort, rootId: ROOT, actor: "parent", event: "SessionStart" }),
		).toBe(true);
		const before = nativeFeedStatus(options()).cohorts[0];
		expect(before.sessionRecap.runs).toHaveLength(1);
		writeFileSync(head, `${next}\n`);
		// No new hook, maintenance pass, access proof, or authorization change.
		const after = nativeFeedStatus(options()).cohorts[0];
		expect(after).toMatchObject({
			queuedEvents: 1,
			recipients: 2,
			sessionRecap: { coverage: "unknown", runs: [] },
		});
		expect(JSON.stringify(after)).not.toContain(before.sessionRecap.runs[0].runRef);
	});

	it("keeps authorized legacy cohort counters without inventing a zero for missing or corrupt recaps", () => {
		publish();
		const path = join(feedRoot(options()), "state", `${cohort}.json`);
		const state = JSON.parse(readFileSync(path, "utf8"));
		delete state.recap;
		writeFileSync(path, JSON.stringify(state));
		expect(nativeFeedStatus(options()).cohorts[0]).toMatchObject({
			queuedEvents: 1,
			sessionRecap: { coverage: "unknown", runs: [] },
		});
		state.recap = { version: 1, scope: "private-recap-text", runs: [{}] };
		writeFileSync(path, JSON.stringify(state));
		const inspected = nativeFeedStatus(options());
		expect(inspected.cohorts[0]?.sessionRecap).toEqual({ coverage: "unknown", runs: [] });
		expect(JSON.stringify(inspected)).not.toContain("private-recap-text");
	});

	it("marks disabled delivery unavailable while preserving the current authorized inspection", () => {
		publish();
		setNativeFeedEnabled("codex", false, { home });
		expect(nativeFeedStatus(options()).cohorts[0]).toMatchObject({
			compatibility: "unavailable",
			compatibilityReason: "disabled",
			observedProfiles: [],
			queuedEvents: 1,
		});
	});

	it("reports incompatible build metadata without repeating the reported string", () => {
		expect(
			store.recordFeedConnection({
				id: randomUUID(),
				cohort,
				client: "codex",
				signIn: generation,
				checkout,
				state: "initialized",
				name: "codex-mcp-client",
				clientVersion: "PRIVATE-BUILD-METADATA",
			}),
		).toBe(true);
		const inspected = nativeFeedStatus(options());
		expect(inspected.cohorts[0]).toMatchObject({
			compatibility: "unavailable",
			compatibilityReason: "incompatible",
			observedProfiles: [],
		});
		expect(JSON.stringify(inspected)).not.toContain("PRIVATE-BUILD-METADATA");
	});

	it("does not expose records after proof expiry or a changed sign-in", async () => {
		publish();
		vi.advanceTimersByTime(60_001);
		const expired = nativeFeedStatus(options());
		expect(expired.status).toBe("unavailable");
		expect(expired.cohorts).toEqual([]);
		expect(expired.unavailableCohorts).toBe(1);
		await saveAuthorizedCredentials(
			{
				version: 2,
				access_token: "replacement",
				refresh_token: "replacement-refresh",
				expires_in: 604800,
				expires_at: "2999-01-01T00:00:00Z",
				refresh_expires_at: "2999-02-01T00:00:00Z",
				sse_url: "https://mcp.pharaoh.so/sse/replaced",
				github_login: "new-person",
				tenant_name: "other",
				repos: [],
			},
			credentialsPath,
		);
		expect(nativeFeedStatus(options()).cohorts).toEqual([]);
	});

	it("reports malformed state as unavailable, not an empty successful queue", () => {
		writeFileSync(join(feedRoot(options()), "state", `${cohort}.json`), '{"version":1}', {
			mode: 0o600,
		});
		const result = nativeFeedStatus(options());
		expect(result.status).toBe("unavailable");
		expect(result.unavailableCohorts).toBe(1);
		expect(result.cohorts).toEqual([]);
	});

	it("caps inspection at thirty-two cohort files and states that coverage is incomplete", () => {
		for (let index = 1; index <= 33; index++) {
			const key = index.toString(16).padStart(64, "0");
			expect(store.putAccessProof({ cohort: key, proof: proof() })).toBe(true);
		}
		const result = nativeFeedStatus(options());
		expect(result.cohorts).toHaveLength(32);
		expect(result.truncated).toBe(true);
		expect(result.status).toBe("partial");
		expect(Buffer.byteLength(`${JSON.stringify(result, null, 2)}\n`)).toBeLessThanOrEqual(65_536);
	});

	it("reserves the output budget for all authorized delivery counters before truncating session recaps", () => {
		const keys = [cohort];
		for (let index = 1; index < 16; index++) {
			const key = index.toString(16).padStart(64, "0");
			expect(store.putAccessProof({ cohort: key, proof: proof() })).toBe(true);
			keys.push(key);
		}
		for (const key of keys) {
			cohort = key;
			publish();
			const packet = store.drainRecipient({ cohort, rootId: ROOT, agentId: "reader" })!;
			expect(
				store.markEmitted({ cohort, rootId: ROOT, agentId: "reader", claimId: packet.claimId! }),
			).toBe(true);
			for (let index = 0; index < 8; index++) {
				const rootId = index === 0 ? ROOT : `cap-root-${index}`;
				expect(store.registerFeedRoot({ cohort, rootId, checkout })).toBe(true);
				expect(
					store.recordRecapBoundary({ cohort, rootId, actor: "parent", event: "SessionStart" }),
				).toBe(true);
			}
		}
		const result = nativeFeedStatus(options());
		expect(result.status).toBe("partial");
		expect(result.truncated).toBe(true);
		expect(result.cohorts.map((view) => view.cohort).sort()).toEqual(keys.sort());
		for (const view of result.cohorts) {
			expect(view).toMatchObject({
				recipients: 2,
				queuedEvents: 1,
				claimedEvents: 1,
				emittedPackets: 1,
				pendingClaims: 0,
				events: [{ kind: "reported", references: ["src/example.ts"] }],
			});
			expect(view.sessionRecap.runs.length).toBeGreaterThan(0);
		}
		expect(result.cohorts.some((view) => view.sessionRecap.runs.length < 8)).toBe(true);
		expect(Buffer.byteLength(`${JSON.stringify(result, null, 2)}\n`)).toBeLessThanOrEqual(65_536);
	}, 20_000);

	it("does not create any files when native feed state is absent", () => {
		const absent = join(home, "absent");
		expect(nativeFeedStatus({ home: absent }).status).toBe("unavailable");
		expect(existsSync(absent)).toBe(false);
	});
});
