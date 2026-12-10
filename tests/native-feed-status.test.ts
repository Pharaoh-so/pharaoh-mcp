import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setNativeFeedEnabled } from "../runtime/feed-hooks.mjs";
import { feedRoot } from "../runtime/feed-io.mjs";
import * as recap from "../runtime/feed-recap.mjs";
import type { createFeedStore, FeedAccessProof } from "../runtime/feed-store.mjs";
import { saveAuthorizedCredentials } from "../src/credentials.js";
import { nativeFeedStatus } from "../src/native-feed-status.js";

import {
	claudeReleases,
	fixtureConnection,
	fixtureCredentials,
	fixtureProof,
	nativeInstallation,
} from "./native-feed-test-support.js";

let home: string, credentialsPath: string, checkout: string, cohort: string, generation: string;
let store: ReturnType<typeof createFeedStore>;
const ROOT = "root";
const options = () => ({ home, credentialsPath });
function authorizedCohorts(total: number) {
	const keys = [cohort];
	for (let index = 1; index < total; index++) {
		const key = index.toString(16).padStart(64, "0");
		expect(store.putAccessProof({ cohort: key, proof: proof() })).toBe(true);
		keys.push(key);
	}
	return keys;
}
function proof(epoch = 1): FeedAccessProof {
	return fixtureProof(generation, checkout, Date.now(), {
		owner: 456,
		repo: "fixture/repo",
		epoch,
	});
}
const session = (rootId = ROOT) => ({ cohort, rootId, checkout });
const worker = (agentId: string) => ({ ...session(), agentId });
function startSession(rootId = ROOT) {
	const input = session(rootId);
	expect(store.registerFeedRoot(input)).toBe(true);
	expect(store.recordRecapBoundary({ ...input, actor: "parent", event: "SessionStart" })).toBe(
		true,
	);
}
function recipient(
	agentId: string,
	recapBoundary?: Parameters<typeof store.registerRecipient>[0]["recapBoundary"],
) {
	expect(
		store.registerRecipient({ ...worker(agentId), interests: ["src/example.ts"], recapBoundary }),
	).toBe(true);
}
function confirmReader(claimId: string) {
	expect(store.markEmitted({ ...worker("reader"), claimId })).toBe(true);
}
const inspect = () => nativeFeedStatus(options());
function publish() {
	expect(store.registerFeedRoot(session())).toBe(true);
	recipient("writer");
	recipient("reader");
	expect(
		store.publishFinding({
			...worker("writer"),
			kind: "reported",
			references: ["src/example.ts"],
			summary: "DO_NOT_INCLUDE_REPORT_CONTENT",
		}),
	).not.toBeNull();
}
beforeEach(async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-11-19T00:00:00Z"));
	({ home, checkout, credentialsPath, cohort, generation, store } = await nativeInstallation(
		Date.now,
		"fixture/repo",
		"fixture-access",
	));
	writeFileSync(join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
	expect(store.recordFeedConnection(fixtureConnection(cohort, generation, checkout))).toBe(true);
	expect(store.putAccessProof({ cohort, proof: proof() })).toBe(true);
});
afterEach(() => {
	vi.useRealTimers();
	rmSync(home, { recursive: true, force: true });
});

describe("native feed status", () => {
	it("counts queued events, claims and confirmed output separately without exposing report contents", () => {
		publish();
		const pending = store.drainRecipient(worker("reader"))!;
		const before = inspect();
		expect(before.status).toBe("available");
		expect(before.cohorts[0]).toMatchObject({
			repo: "fixture/repo",
			compatibility: "eligible",
			compatibilityReason: "compatible",
			observedProfiles: [{ client: "codex", version: "0.166.0", qualification: "qualified" }],
			queuedEvents: 1,
			recipients: 2,
			claimedEvents: 1,
			emittedPackets: 0,
			pendingClaims: 1,
			events: [{ kind: "reported", references: ["src/example.ts"] }],
		});
		for (const value of ["DO_NOT_INCLUDE_REPORT_CONTENT", "fixture-access", checkout])
			expect(JSON.stringify(before)).not.toContain(value);
		expect(before.semantics.emitted).toContain("not model consumption");
		expect(before.semantics.observed).toContain("requires independent native evidence");
		confirmReader(pending.claimId!);
		expect(inspect().cohorts[0]).toMatchObject({
			claimedEvents: 1,
			emittedPackets: 1,
			pendingClaims: 0,
		});
	});

	it("keeps tool activity scoped to each native session and summarizes workers without identifiers", () => {
		const quietRoot = "other-private-session";
		for (const rootId of [ROOT, quietRoot]) startSession(rootId);
		expect(
			store.recordRecapBoundary({
				...session(),
				actor: "parent",
				event: "PostToolUse",
				tool: "pharaoh_recon",
				toolUseId: "private-parent-invocation",
			}),
		).toBe(true);
		for (const id of ["private-worker-one", "private-worker-two"])
			recipient(id, { actor: "worker", event: "SubagentStart" });
		for (let retry = 0; retry < 2; retry++)
			recipient("private-worker-one", {
				actor: "worker",
				event: "PostToolUse",
				tool: "shell",
				toolUseId: "private-worker-invocation",
			});

		const recap = inspect().cohorts[0].sessionRecap;
		expect(recap.coverage).toBe("partial");
		expect(recap.runs).toHaveLength(2);
		const worked = recap.runs.find((run) => run.workers === 2);
		expect(worked).toMatchObject({
			toolCalls: { parent: { pharaoh_recon: 1 }, worker: { shell: 1 } },
			distinctFiles: 0,
			acceptedShares: 0,
			followups: { read: 0, edit: 0 },
		});
		expect(recap.runs.find((run) => run.workers === 0)).toMatchObject({
			toolCalls: { parent: {}, worker: {} },
		});
		expect(new Set(recap.runs.map((run) => run.runRef)).size).toBe(2);
		const json = JSON.stringify(recap);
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
		startSession();
		store.registerRecipient({ ...worker("reader"), savePilot: true, saveStart: true });
		const before = inspect().cohorts[0];
		expect(before.sessionRecap.runs).toHaveLength(1);
		expect(before.siblingSaves?.runs).toHaveLength(1);
		const read = recap.liveRecapRevision;
		let n = 0;
		const at = next.startsWith("ref:") ? 1 : previous.startsWith("ref:") ? 2 : 3;
		const change = vi.spyOn(recap, "liveRecapRevision").mockImplementation((proof) => {
			if (++n === at) writeFileSync(head, `${next}\n`);
			return read(proof);
		});
		const after = inspect().cohorts[0];
		change.mockRestore();
		expect(after.siblingSaves).toBeUndefined();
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
		expect(inspect().cohorts[0]).toMatchObject({
			queuedEvents: 1,
			sessionRecap: { coverage: "unknown", runs: [] },
		});
		state.recap = { version: 1, scope: "private-recap-text", runs: [{}] };
		writeFileSync(path, JSON.stringify(state));
		const inspected = inspect();
		expect(inspected.cohorts[0]?.sessionRecap).toEqual({ coverage: "unknown", runs: [] });
		expect(JSON.stringify(inspected)).not.toContain("private-recap-text");
	});

	it.each([
		"disabled",
		"incompatible",
	])("keeps authorized counts while delivery is %s", (reason) => {
		publish();
		if (reason === "disabled") setNativeFeedEnabled("codex", false, { home });
		else
			expect(
				store.recordFeedConnection(
					fixtureConnection(cohort, generation, checkout, {
						clientVersion: "PRIVATE-BUILD-METADATA",
					}),
				),
			).toBe(true);
		const result = inspect();
		expect(result.cohorts[0]).toMatchObject({
			compatibility: "unavailable",
			compatibilityReason: reason,
			observedProfiles: [],
			queuedEvents: 1,
		});
		expect(JSON.stringify(result)).not.toContain("PRIVATE-BUILD-METADATA");
	});
	it("does not expose records after proof expiry or a changed sign-in", async () => {
		publish();
		vi.advanceTimersByTime(60_001);
		const expired = inspect();
		expect(expired.status).toBe("unavailable");
		expect(expired.cohorts).toEqual([]);
		expect(expired.unavailableCohorts).toBe(1);
		await saveAuthorizedCredentials(
			{
				...fixtureCredentials("other/repo", "replacement"),
				refresh_token: "replacement-refresh",
				github_login: "new-person",
				repos: [],
			},
			credentialsPath,
		);
		expect(inspect().cohorts).toEqual([]);
	});

	it("reports malformed state as unavailable, not an empty successful queue", () => {
		writeFileSync(join(feedRoot(options()), "state", `${cohort}.json`), '{"version":1}', {
			mode: 0o600,
		});
		const result = inspect();
		expect(result.status).toBe("unavailable");
		expect(result.unavailableCohorts).toBe(1);
		expect(result.cohorts).toEqual([]);
	});

	it("caps inspection at thirty-two cohort files and states that coverage is incomplete", () => {
		authorizedCohorts(34);
		const result = inspect();
		expect(result.cohorts).toHaveLength(32);
		expect(result.truncated).toBe(true);
		expect(result.status).toBe("partial");
		expect(Buffer.byteLength(`${JSON.stringify(result, null, 2)}\n`)).toBeLessThanOrEqual(65_536);
	});

	it("reserves the output budget for all authorized delivery counters before truncating session recaps", () => {
		const keys = authorizedCohorts(16);
		for (const key of keys) {
			cohort = key;
			publish();
			const packet = store.drainRecipient(worker("reader"))!;
			confirmReader(packet.claimId!);
			for (let index = 0; index < 8; index++) {
				const rootId = index === 0 ? ROOT : `cap-root-${index}`;
				startSession(rootId);
			}
		}
		const result = inspect();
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

	it("labels each live Claude Code build qualified or untested-version", async () => {
		const claude = await nativeInstallation(
			Date.now,
			"fixture/repo",
			"fixture-access",
			"claude-code",
		);
		try {
			writeFileSync(join(claude.checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
			// Two windows on different patches of one line share the cohort.
			const release = claudeReleases();
			for (const clientVersion of [release.untested, release.qualified])
				expect(
					claude.store.recordFeedConnection(
						fixtureConnection(claude.cohort, claude.generation, claude.checkout, {
							client: "claude-code",
							name: "claude-code",
							clientVersion,
						}),
					),
				).toBe(true);
			const access = fixtureProof(claude.generation, claude.checkout, Date.now(), {
				owner: 456,
				repo: "fixture/repo",
				epoch: 1,
			});
			expect(claude.store.putAccessProof({ cohort: claude.cohort, proof: access })).toBe(true);
			const status = nativeFeedStatus({
				home: claude.home,
				credentialsPath: claude.credentialsPath,
			});
			expect(status.cohorts[0]).toMatchObject({
				compatibility: "eligible",
				observedProfiles: [
					{ client: "claude-code", version: release.qualified, qualification: "qualified" },
					{ client: "claude-code", version: release.untested, qualification: "untested-version" },
				].sort((a, b) => a.version.localeCompare(b.version)),
			});
		} finally {
			rmSync(claude.home, { recursive: true, force: true });
		}
	});

	it("does not create any files when native feed state is absent", () => {
		const absent = join(home, "absent");
		expect(nativeFeedStatus({ home: absent }).status).toBe("unavailable");
		expect(existsSync(absent)).toBe(false);
	});
});
