import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay, setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, type TestContext, vi } from "vitest";
import {
	DETACHED_SCOPE,
	type HandoffManifest,
	handoffManifest,
	handoffRetirementPending,
	retireHandoff,
	saveHandoff,
} from "../project-memory/handoff-store.mjs";
import {
	handoffWindowDelay,
	releaseHandoffLaunch,
	requestHandoffAuthority,
	requestHandoffMirror,
	reserveHandoffLaunch,
} from "../project-memory/memory-api.mjs";
import { writeHookPreferences } from "../project-memory/preferences.mjs";
import { handoffListDigest, handoffListTarget } from "../runtime/handoff.mjs";
import * as move from "../runtime/handoff-move.mjs";
import {
	createHandoffCatalogAccess,
	createHandoffMoveAccess,
	runHandoffListCommand,
	runHandoffManagerCommand,
	runHandoffMoveCommand,
} from "../runtime/handoff-move-command.mjs";
import { NO_BRANCH, REBASING, runHandoffTasks } from "../runtime/handoff-tasks.mjs";
import { supervisorInstallation } from "../runtime/handoff-workers.mjs";
import * as scope from "../runtime/runtime-scope.mjs";
import * as host from "../src/local-host.js";
import * as install from "./fixtures/handoff-install.js";

// Overlapped tests share the module spies, so starting a supervisor and restoring them take turns.
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => T | Promise<T>) {
	const result = turn.then(work);
	turn = result.catch(() => {});
	return result;
}
afterEach(() => inTurn(() => void vi.restoreAllMocks()));

const reader = await import(new URL("./fixtures/handoff-hook-runner.mjs", import.meta.url).href);
const localHost = () => new URL("../src/local-host.ts", import.meta.url);

const authority = {
	actor: 42,
	tenantId: "fixture",
	installationId: 3,
	githubRepoId: 7,
	repoAccessEpoch: 1,
	canOpen: true,
};
function credentialsFor(ms: number) {
	const expires_at = new Date(Date.now() + ms).toISOString();
	return { access_token: "made-up", expires_at, sse_url: "https://mcp.pharaoh.so/sse" };
}
function checkoutAnalysis(root: string, repoSlug = "fixture/project") {
	const checkout = { root, repoSlug, worktreeId: "fixture", device: "1", inode: "2" };
	return {
		...host.worktreeHookAnalysis,
		installedLocalAnalyzer: () => ({ reader: "fixture" }),
		resolveLocalCheckout: () => ({ kind: "checkout" as const, checkout }),
	};
}

function mirrorFixture() {
	const home = install.temporaryHome();
	const entry = install.installHandoffFixture(home);
	const sent: HandoffManifest[] = [];
	const replies: Array<() => Response> = [];
	const head = "a".repeat(40);
	const readHandoffCheckout = () => ({ worktreeId: "fixture", head, branch: "main", gaps: [] });
	const transport = {
		home,
		entry,
		cwd: home,
		env: {},
		viaLauncher: true,
		client: "codex",
		analysis: { ...checkoutAnalysis(home), readHandoffCheckout },
		fetcher: async (url, init) => {
			if (String(url).endsWith("/authority")) return Response.json(authority);
			expect(String(url)).toMatch(/\/mirror$/);
			const { installationRef, sequence, taskIds } = JSON.parse(String(init?.body));
			sent.push({ installationRef, sequence, taskIds });
			return replies.shift()?.() ?? Response.json({ status: "mirrored" });
		},
	} satisfies Parameters<typeof createHandoffCatalogAccess>[0];
	const access = createHandoffCatalogAccess(transport);
	return { home, access, sent, replies, transport };
}

async function savedMirror() {
	const { home, access, sent, replies, transport } = mirrorFixture();
	const session = await access();
	const scope = session.taskScope;
	const checkpoint = { task: "fixture" };
	const saved = saveHandoff(scope, { sessionRef: "b".repeat(64), cursor: 0, checkpoint }, { home });
	if (saved.status !== "saved") throw new Error("missing fixture");
	return { home, access, sent, replies, session, scope, saved, transport };
}

it("preserves the pending close through a full mirror and retries only the exact conflicting membership", async () => {
	const { home, access, sent, replies, session, scope, saved } = await savedMirror();
	expect(retireHandoff(scope, saved.pin, { home })).toEqual({ status: "retired" });
	const expected = handoffManifest(scope, { home });
	if (!expected) throw new Error("missing fixture manifest");
	for (const error of ["full", "untrusted response text"]) {
		replies.push(() => Response.json({ error }, { status: 409 }));
		expect(await session.reconcile()).toBe(false);
		expect(session.mirrorFailure()).toBe(error === "full" ? "full" : "unavailable");
		expect(handoffManifest(scope, { home })).toEqual(expected);
	}
	replies.push(() => Response.json({ status: "stale" }));
	expect(await session.reconcile()).toBe(false);
	expect(session.mirrorFailure()).toBe("stale");
	expect(handoffRetirementPending(scope, { home })).toBe(true);
	const again = await access();
	replies.push(
		() => Response.json({ error: "conflict" }, { status: 409 }),
		() => Response.json({ status: "unchanged" }),
	);
	expect(await again.reconcile()).toBe(true);
	expect(again.mirrorFailure()).toBeUndefined();
	const retried = { ...expected, sequence: expected.sequence + 1 };
	expect(sent).toEqual([...Array(4).fill(expected), retried]);
	expect(handoffRetirementPending(scope, { home })).toBe(false);
	expect(again).toMatchObject({ projectLocal: false, nativeReady: true });
});

it("never bumps or publishes changed membership after an older manifest conflicts", async () => {
	const { home, sent, replies, session, scope, saved } = await savedMirror();
	const original = handoffManifest(scope, { home });
	replies.push(() => {
		expect(retireHandoff(scope, saved.pin, { home })).toEqual({ status: "retired" });
		return Response.json({ error: "conflict" }, { status: 409 });
	});
	expect(await session.reconcile()).toBe(false);
	expect(sent).toEqual([original]);
	expect(handoffManifest(scope, { home })).toMatchObject({ sequence: 2, taskIds: [] });
	expect(handoffRetirementPending(scope, { home })).toBe(true);
});

it("lists and recovers work with no branch, but moves none and pauses for a rebase", async () => {
	const { transport } = mirrorFixture();
	let state: { branch: string | null; rebasing?: true } = { branch: null };
	const readHandoffCheckout = () => ({ ...transport.analysis.readHandoffCheckout(), ...state });
	const deps = { ...transport, analysis: { ...transport.analysis, readHandoffCheckout } };
	const list = (options = {}) =>
		runHandoffTasks(
			{ action: "list" },
			{ access: createHandoffCatalogAccess({ ...deps, ...options }) },
		);
	expect(await list()).toMatchObject({ status: "ok" });
	const recovery = await createHandoffMoveAccess({ ...deps, needsBranch: false })();
	expect(recovery.taskScope.branch).toBe(DETACHED_SCOPE);
	const worker = await createHandoffCatalogAccess({ ...deps, managedDestination: true })();
	expect(worker.taskScope.branch).toBe(`detached@${"a".repeat(40)}`);
	state = { branch: null, rebasing: true };
	expect(await list()).toEqual({ status: "unavailable", message: REBASING });
	for (const status of [401, 404]) {
		const fetcher = async () => Response.json({ error: "no" }, { status });
		expect((await list({ fetcher })).message).toMatch(/sign-in/);
	}
	await expect(createHandoffMoveAccess(deps)()).rejects.toMatchObject({ code: "rebasing" });
	state = { branch: null };
	await expect(createHandoffMoveAccess(deps)()).rejects.toMatchObject({ code: "no-branch" });
	const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	const prepare = ["prepare", "codex", "v".repeat(32), "p".repeat(32)];
	for (const args of [prepare, ["start", "00000000-0000-4000-8000-000000000001"], ["status"]])
		expect(await runHandoffManagerCommand(args, deps)).toBe(1);
	const refused = JSON.stringify({ status: "unavailable", message: NO_BRANCH });
	expect(write.mock.calls.flat()).toEqual(Array(3).fill(`${refused}\n`));
	write.mockRestore();
	state = { branch: "main" };
	expect(await list()).toMatchObject({ status: "ok" });
});

it("sends a saved list later, only for the checkout it was started for", async () => {
	const { home, session, scope, sent, replies, transport } = await savedMirror();
	const pass = session.pass();
	pass.save(authority, Date.now());
	const target = handoffListTarget(scope, session.generation);
	const send = (to = target) =>
		runHandoffListCommand(["codex", to, "c".repeat(64)], transport).catch(() => {});
	const list = handoffListDigest(scope, home);
	// A list another process is sending is free again once that fails.
	pass.mark(pass.read()?.id ?? "", `${list} ${Date.now()}`);
	await send(handoffListTarget({ ...scope, branch: "other" }, session.generation));
	expect(sent).toHaveLength(0);
	replies.push(() => new Response(null, { status: 503, headers: { "Retry-After": "5" } }));
	await send();
	expect(sent).toHaveLength(1);
	expect(pass.read()).not.toHaveProperty("mirrored");
	await send();
	expect(sent).toHaveLength(1);
	fs.rmSync(join(home, ".pharaoh", "project-memory-client", "request-window.json"));
	await send();
	expect(sent).toHaveLength(2);
	expect(pass.read()?.mirrored).toBe(list);
	writeHookPreferences({ codex: { memory: false } }, home);
	await send();
	expect(sent).toHaveLength(2);
});

it("sends the list from a process of its own", async () => {
	const home = install.temporaryHome();
	// An installed package: this build beside the pinned analyzer.
	const { proxyRoot } = install.sharedHost();
	const root = join(home, "installed");
	const source = fileURLToPath(new URL("../", import.meta.url));
	fs.cpSync(proxyRoot, root, { recursive: true });
	for (const name of ["dist", "runtime", "project-memory"])
		fs.cpSync(join(source, name), join(root, name), { recursive: true });
	for (const name of fs.readdirSync(join(source, "node_modules")))
		if (!name.startsWith(".") && name !== "@pharaoh-so")
			fs.symlinkSync(join(source, "node_modules", name), join(root, "node_modules", name));
	const entry = join(root, "dist", "index.js");
	const { cwd } = install.checkoutFixture(home, "caller", 0, undefined, entry);
	const load = (path: string) => import(join(root, path));
	const { worktreeHookAnalysis: analysis } = await load("dist/local-host.js");
	const installed = await load("runtime/handoff-move-command.mjs");
	const fetcher = async () => Response.json(authority);
	const deps = { analysis, home, cwd, entry, env: {}, client: "codex", fetcher };
	const session = await installed.createHandoffCatalogAccess(deps)();
	const { taskScope, generation } = session;
	const work = { sessionRef: "b".repeat(64), cursor: 0, checkpoint: { task: "fixture" } };
	expect(saveHandoff(taskScope, work, { home }).status).toBe("saved");
	const pass = session.pass();
	pass.save(authority, Date.now());
	const seen: string[] = [];
	const server = createServer((request, response) => {
		seen.push(`${request.url?.split("/").pop()}`);
		response.end(JSON.stringify(seen.length === 1 ? authority : { status: "mirrored" }));
	});
	await once(server.listen(0, "127.0.0.1"), "listening");
	const reroute = `import https from "node:https"; import http from "node:http"; import { syncBuiltinESMExports } from "node:module";
		https.request = (url, { agent, ...options }, reply) => http.request("http://127.0.0.1:${(server.address() as AddressInfo).port}" + new URL(url).pathname, options, reply);
		syncBuiltinESMExports();`;
	vi.stubEnv("HOME", home);
	vi.stubEnv("NODE_OPTIONS", `--import=data:text/javascript,${encodeURIComponent(reroute)}`);
	try {
		const target = handoffListTarget(taskScope, generation);
		analysis.sendHandoffList(cwd, ["codex", target, "c".repeat(64)]);
		const list = handoffListDigest(taskScope, home);
		await vi.waitFor(() => expect(pass.read()?.mirrored).toBe(list), { timeout: 15_000 });
		expect(seen).toEqual(["authority", "mirror"]);
	} finally {
		vi.unstubAllEnvs();
		server.close();
	}
}, 20_000);

function preflightFixture() {
	const { transport } = mirrorFixture();
	const fetcher = vi.fn(async () => Response.json(authority));
	const deps = { ...transport, preflight: {}, fetcher };
	return { deps, fetcher, access: () => createHandoffCatalogAccess(deps)() };
}

it("shares only overlapping preflight reads and denies all ten workers when confirmation changes", async () => {
	const { access, fetcher } = preflightFixture();
	const sessions = await Promise.all(Array.from({ length: 10 }, access));
	expect(fetcher).toHaveBeenCalledTimes(1);
	fetcher.mockResolvedValueOnce(Response.json({ ...authority, canOpen: false }));
	const confirmed = await Promise.all(sessions.map((s) => s.confirm()));
	expect(confirmed).toEqual(Array(10).fill(false));
	expect(fetcher).toHaveBeenCalledTimes(2);
	expect(await access()).toMatchObject({ canOpen: true });
	expect(fetcher).toHaveBeenCalledTimes(3);
});

it("refuses another repository or changed credentials during a shared preflight", async () => {
	const { access, fetcher, deps } = preflightFixture();
	const first = access();
	const { resolveLocalCheckout } = checkoutAnalysis(deps.home, "fixture/other");
	const analysis = { ...deps.analysis, resolveLocalCheckout };
	const other = createHandoffCatalogAccess({ ...deps, analysis });
	await expect(other()).rejects.toThrow(/Premium.*checkout/);
	expect((await first).canOpen).toBe(true);
	expect(fetcher).toHaveBeenCalledTimes(1);
	const original = access();
	const path = join(deps.home, ".pharaoh", "credentials.json");
	fs.writeFileSync(path, JSON.stringify(credentialsFor(180_000)));
	const results = await Promise.allSettled([original, access()]);
	expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
	expect(fetcher).toHaveBeenCalledTimes(2);
});

it("shares a bounded send window across four workers, background posts and foreground authority", async () => {
	const { home, transport } = mirrorFixture();
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const credentials = credentialsFor(180_000);
	const manifest = { installationRef: "m".repeat(32), sequence: 1, taskIds: [] };
	const calls: boolean[] = [];
	const fetcher: typeof fetch = async (url, init) => {
		calls.push(new Headers(init?.headers).get("X-Pharaoh-Handoff-Priority") === "background");
		return Response.json(String(url).endsWith("/mirror") ? { status: "mirrored" } : authority);
	};
	const request = (background: boolean, mirror = false) => {
		const options = { home, fetcher, background, timeoutMs: 100, canSend: () => true };
		return mirror
			? requestHandoffMirror("fixture/project", authority, manifest, credentials, options)
			: requestHandoffAuthority("fixture/project", credentials, options);
	};
	vi.spyOn(scope, "localHostUrl").mockReturnValue(localHost());
	const release = { ...host.handoffReleaseHost(), ...transport, fetcher };
	vi.spyOn(host, "handoffReleaseHost").mockReturnValue(release);
	await Promise.all(
		Array.from({ length: 4 }, async (_, n) => {
			const supervisor = await supervisorInstallation(`worker-${n}`, "codex");
			const session = await supervisor.access();
			expect(await session.confirm()).toBe(true);
			for (let i = 0; i < 4; i++) await request(true, i % 2 === 0);
		}),
	);
	await expect(request(true)).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });
	expect(calls.filter(Boolean)).toHaveLength(24);
	const manager = await createHandoffCatalogAccess(release)();
	expect(await manager.confirm()).toBe(true);
	for (let n = 0; n < 2; n++) await request(false);
	await expect(request(false, true)).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });
	expect(calls).toHaveLength(28);
	now += 60_001;
	await request(true);
	expect(calls).toHaveLength(29);
});

describe("interrupted native resume", () => {
	const launchId = "fixture-supervisor";
	function saveEdit(mirror: string | null, test?: TestContext) {
		const home = install.temporaryHome(test?.onTestFinished ?? install.afterFile);
		return reader.saveFixtureEdit(home, install.checkoutFixture(home, "caller", 0, test), mirror);
	}
	/** One home per mirror mode, put back as it was before each serial test. */
	const savedEdit: (mirror?: string | null) => Fixture = reader.reuseHome(saveEdit);
	/** A home for one overlapped test. Saving blocks, so none may start waiting until all have saved. */
	async function ownEdit(test: TestContext, mirror: string | null = "ready"): Promise<Fixture> {
		const fixture = saveEdit(mirror, test);
		await setImmediate();
		return fixture;
	}
	type Checkout = ReturnType<typeof install.checkoutFixture>;
	const supervisor = (fixture: Checkout & { home: string }) =>
		inTurn(async () => {
			const real = host.handoffReleaseHost();
			const release = reader.releaseFixture(fixture, real, host.worktreeHookAnalysis);
			vi.spyOn(scope, "localHostUrl").mockReturnValue(localHost());
			vi.spyOn(host, "handoffReleaseHost").mockReturnValue(release);
			return (await supervisorInstallation(launchId, "codex")).access();
		});

	// A dead sender's lock is left alone for 15 s. An expired one goes through the same checks with
	// no wait. Tests that need the wait give the lock's age, and age 0 keeps the full 15 s.
	const EXPIRED = 16_000;
	const serialResumes = [
		{ mode: "unlocked", age: null },
		{ mode: "aged" },
		{ mode: "empty", age: 0 },
		{ mode: "draft only", age: null, plan: "busy-draft-analysis" },
		{ mode: "both locks", plan: "busy-draft-analysis" },
		{ mode: "slow draft claim", plan: "slow-draft-analysis" },
		{ mode: "grant lock", age: null, plan: "busy-grant-analysis" },
		{ mode: "grant lock after crash", plan: "busy-grant-analysis" },
		{ mode: "slow upload", plan: "slow-upload-analysis" },
		...["superseded", "withdraw", "held", "switch", "generation", "expiry"].map((cause) => ({
			mode: `${cause} grant`,
			age: null,
			plan: `${cause}-grant-analysis`,
			checks: 0,
			refusal: "unavailable",
		})),
		{ mode: "revoked", plan: "confirmation-revoked", checks: 2, refusal: "revoked" },
		{ mode: "offline", plan: "confirmation-unavailable", checks: 2, refusal: "unavailable" },
		{ mode: "switch", plan: "mirror-switch-analysis", checks: 2, refusal: "unavailable" },
		{ mode: "withdrawn", plan: "withdraw-draft-analysis", refusal: "unavailable" },
		{ mode: "held", plan: "held-draft-analysis", refusal: "unavailable" },
	];
	const resumeTitle = "opens only the authorized edit on first resume ($mode)";
	const exitTitle = "recovers when a live sender exits during retry at %i ms";
	const holdsTitle =
		"keeps eight holds with $charges charges and $competingSends competing sends (case $n)";
	const holds = [
		{ n: 1, charges: 12, competingSends: 0, checks: 3, mirrors: 1, age: 0 },
		{ n: 2, charges: 13, competingSends: 0, checks: 3, mirrors: 0, age: 12_000 },
		{ n: 3, charges: 14, competingSends: 0, checks: 2, mirrors: 0, age: 12_000 },
		{ n: 4, charges: 13, competingSends: 0, checks: 3, mirrors: 0, mode: "aged" },
		{ n: 5, charges: 14, competingSends: 0, checks: 2, mirrors: 0, mode: "aged" },
		{ n: 6, charges: 12, competingSends: 1, checks: 3, mirrors: 0, age: 0 },
		{ n: 7, charges: 12, competingSends: 2, checks: 2, mirrors: 0, age: 12_000 },
		{ n: 8, charges: 12, competingSends: 0, checks: 3, mirrors: 1, mode: "mirror-conflict" },
		{ n: 9, charges: 12, competingSends: 0, checks: 3, mirrors: 1, mode: "legacy" },
	];
	const waiting = (wait: number) => holds.filter(({ age }) => age === wait);
	// Overlap the waits of one length, at most five at a time. A serial test ends each group.
	it.concurrent.for([{ mode: "fresh", age: 0 }])(resumeTitle, { timeout: 32_000 }, firstResume);
	it.concurrent.for([0])(exitTitle, { timeout: 30_000 }, liveSenderExit);
	it.concurrent.for(waiting(0))(holdsTitle, { timeout: 35_000 }, keepsHolds);
	it.for(serialResumes)(resumeTitle, { timeout: 32_000 }, firstResume);
	it.concurrent.for([12_000])(exitTitle, { timeout: 30_000 }, liveSenderExit);
	it.concurrent.for(waiting(12_000))(holdsTitle, { timeout: 35_000 }, keepsHolds);
	it.for(holds.filter(({ mode }) => mode))(holdsTitle, { timeout: 35_000 }, keepsHolds);

	async function firstResume(row: (typeof serialResumes)[number], test: TestContext) {
		const { mode, age = EXPIRED, plan = "premium", checks = 3, refusal } = row;
		const { expect } = test;
		const fixture = mode === "fresh" ? await ownEdit(test) : savedEdit();
		const initial = fixture.state().all;
		const before = fixture.bytes();
		// The saved edit asked for access once and sent its task list. The prompt before it asked too.
		expect(initial).toHaveLength(3);
		if (age !== null) {
			await reader.abandonLock(fixture.home, age);
			expect(fs.readdirSync(fixture.lock)).toHaveLength(1);
			if (mode === "empty") fs.unlinkSync(reader.fieldFile(fixture.lock, "owner-"));
		}
		const result = await reader.readOnce(fixture, { plan });
		const hostedRequests = checks === 3 && mode !== "slow upload" ? ["mirror"] : [];
		expect(result.elapsed).toBeLessThan(19_000);
		expect(result).toMatchObject({ authorityRequests: checks, hostedRequests });
		if (!checks) expect(fixture.bytes()).toBe(before);
		if (refusal) {
			expect(result.reply.status).toBe(refusal);
			expect(result.reply.pin).toBeUndefined();
		} else expect(result.reply).toMatchObject(fixture.expected);
		expect(fixture.state().all.slice(0, initial.length)).toEqual(initial);
		expect(fixture.state().all).toHaveLength(initial.length + checks + hostedRequests.length);
		expect(fs.existsSync(fixture.lock)).toBe(false);
		expect(fs.existsSync(fixture.drafts)).toBe(mode === "held");
	}

	async function keepsHolds(row: (typeof holds)[number], test: TestContext) {
		const { charges, competingSends, checks, mirrors, mode = "ready", age = EXPIRED } = row;
		const { expect } = test;
		const fixture = age === EXPIRED ? savedEdit(null) : await ownEdit(test, null);
		const { home, state } = fixture;
		const session = await supervisor(fixture);
		const pending = () => handoffManifest(session.taskScope, { home });
		const manifest = pending();
		expect(manifest?.taskIds).toHaveLength(1);
		await reader.fillWindow(fixture, launchId, charges);
		const initial = state();
		expect(initial.all).toHaveLength(charges);
		if (mode === "legacy") reader.useLegacyCatalog(fixture, session.taskScope);
		await reader.abandonLock(home, age);
		const result = await reader.readOnce(fixture, { competingSends, hostedMode: mode });
		expect(result.elapsed).toBeLessThan(19_000);
		expect(result.authorityRequests).toBe(checks);
		expect(result.hostedRequests).toEqual(mirrors ? ["mirror"] : []);
		if (competingSends === 2) {
			expect(result.reply.status).toBe("unavailable");
			expect(result.reply.pin).toBeUndefined();
		} else expect(result.reply).toMatchObject(fixture.expected);
		expect(state().all.slice(0, charges)).toEqual(initial.all);
		expect(state().all).toHaveLength(charges + checks + mirrors + competingSends);
		expect(state().hold).toEqual(initial.hold);
		if (!mirrors) {
			expect(pending()).toEqual(manifest);
			expect(fs.existsSync(join(home, ".pharaoh", "fixture-handoff-hosted.json"))).toBe(false);
		}
		if (mode === "mirror-conflict")
			expect(pending()?.sequence).toBe(Number(manifest?.sequence) + 1);
		if (mode === "legacy") expect(pending()).toEqual(manifest);
		for (let i = 0; i < 8; i++) expect(await session.confirm()).toBe(true);
		expect(state().hold).toBeUndefined();
		expect(state().all).toHaveLength(24);
	}

	type Fixture = ReturnType<typeof saveEdit>;
	type Barrier = { when: string; run: () => unknown };
	async function refused(fixture: Fixture, options = {}, barrier?: Barrier, age = EXPIRED) {
		const before = fixture.bytes();
		const since = Date.now() - age;
		if (barrier) await reader.abandonLock(fixture.home, age);
		const result = await reader.readOnce(fixture, options, barrier);
		// Whatever changed meanwhile, the reader left the dead sender's lock alone for its 15 s.
		expect(Date.now() - since).toBeGreaterThanOrEqual(15_000);
		const sent = barrier?.when === "response" ? 1 : 0;
		expect(result).toMatchObject({
			authorityRequests: sent,
			hostedRequests: [],
			reply: { status: "unavailable" },
		});
		expect(result.reply.pin).toBeUndefined();
		if (sent) expect(fixture.state().all).toHaveLength(JSON.parse(before).all.length + 1);
		else expect(fixture.bytes()).toBe(before);
		return result;
	}
	// A change made during the wait, or a sign-in that expires in it, needs one.
	const interrupted = (fixture: Fixture, when: string, run: () => unknown, waits = false) =>
		refused(fixture, {}, { when, run }, waits || when === "waiting" ? 12_000 : EXPIRED);

	function twoBranches(fixture = savedEdit()) {
		const other = reader.saveOtherBranch(fixture);
		expect(other.status).toBe("saved");
		expect(other.pin).not.toBe(fixture.expected.pin);
		return fixture;
	}

	it.each(["switch", "commit"])("refuses an early %s after a busy grant", async (change) => {
		const fixture = twoBranches();
		const dir = join(fixture.root, "handoff-v1");
		const name = fs.readdirSync(dir).find((name) => /^[0-9a-f]{64}\.json$/.test(name));
		if (!name) throw new Error("Missing fixture catalog");
		const file = join(dir, name);
		const catalog = fs.readFileSync(file);
		await refused(fixture, {
			plan: `early-${change}-grant-analysis`,
			...(change === "commit" && { client: "claude-code", input: { prompt_id: "changed" } }),
		});
		expect(fixture.git("branch", "--show-current")).toBe(change === "switch" ? "other" : "main");
		expect(fixture.git("rev-parse", "HEAD") === fixture.headA).toBe(change === "switch");
		expect(fs.readFileSync(file)).toEqual(catalog);
	});

	it.each<string>(
		reader.withdrawals,
	)("preserves charges and probes after losing %s", async (guard) => {
		const fixture = savedEdit();
		expect(reader.prepareWithdrawal(fixture, guard)).toBe(true);
		const withdraw = () => reader.withdraw(fixture, guard);
		await interrupted(fixture, "before-debit", withdraw, guard === "captured expiry");
	});

	it.each(["ledger", "locator"])("rejects worker %s after route refresh", async (kind) => {
		const fixture = savedEdit();
		const worker = await reader.workerFixture(fixture, await supervisor(fixture));
		expect(worker.free()).toBe(true);
		await interrupted(fixture, "before-debit", async () => {
			if (kind === "locator") {
				worker.publish();
				expect(await worker.lookup()).toMatchObject({ launchId: worker.launchId });
			} else {
				worker.assign();
				expect(await worker.lookup()).toBeUndefined();
			}
			expect(worker.free()).toBe(kind === "locator");
		});
	});

	it("rejects a released session, an assignment elsewhere and a damaged manager envelope", async () => {
		const fixture = savedEdit();
		const worker = await reader.workerFixture(fixture, await supervisor(fixture));
		worker.assign({ released: true, expectedSession: worker.sessionRef });
		expect(worker.free()).toBe(false);
		worker.assign({
			destination: join(fixture.home, "elsewhere"),
			expectedSession: worker.sessionRef,
		});
		expect(worker.free()).toBe(false);
		worker.damage();
		expect(worker.free()).toBe(false);
	});

	const switches = ["waiting", "response"];
	it.concurrent.for(switches)("rejects a same-commit branch switch (%s)", async (when, test) => {
		// As in ownEdit, but with both branches saved before any test starts waiting.
		const fixture = twoBranches(saveEdit("ready", test));
		await setImmediate();
		await interrupted(fixture, when, () => fixture.git("switch", "-q", "other"));
	});

	it.concurrent.for<string>(
		reader.replacements,
	)("retains a changed lock (%s)", async (kind, test) => {
		const fixture = await ownEdit(test);
		let expected = "";
		await interrupted(fixture, "waiting", async () => {
			expected = await reader.replaceOwner(fixture, kind);
		});
		expect(fs.existsSync(expected)).toBe(true);
	});

	it.each<string>(reader.invalidOwners)("leaves a %s owner alone", async (kind) => {
		const fixture = savedEdit();
		const { marker, release } = await reader.prepareOwner(fixture, kind);
		try {
			const result = await refused(fixture);
			expect(result.elapsed).toBeLessThan(5_000);
			expect(fs.existsSync(marker)).toBe(true);
		} finally {
			await release?.();
		}
	});

	// In "slow", each reader holds the lock for 600 ms, as on a computer busy with other work.
	const pairModes = ["same", "different", "together", "slow", "codex", "claude-code"];
	// Never overlap these. Each pair needs the lock to itself.
	it.each(pairModes)("serializes two readers with %s tasks", async (mode) => {
		const fixture = savedEdit();
		const slow = mode === "slow";
		const overlap = mode === "same" || mode === "different" ? undefined : mode;
		const other = mode === "different" ? fixture.siblingEdit() : undefined;
		if (other) expect(other.expected.pin).not.toBe(fixture.expected.pin);
		await reader.abandonLock(fixture.home, 12_000);
		const initial = fixture.state().all.length;
		const readers = await reader.readPair(fixture, other, overlap, slow ? 600 : 0);
		let readOnly = 0;
		for (const [index, result] of readers.entries()) {
			const reply = index === 1 && other ? other.expected : fixture.expected;
			expect(result).toMatchObject({ authorityRequests: 3, reply });
			// The task count is optional and waits at most half a second for the lock.
			if (!slow) expect(result.hostedRequests).toEqual(["mirror"]);
			expect(result.elapsed).toBeLessThan(19_000);
			if (mode !== "together" && !slow)
				expect(result.reply.readOnly === true).toBe(
					index === (mode === "claude-code" ? 0 : 1) && !other,
				);
			if (result.reply.readOnly === true) {
				readOnly++;
				expect(result.reply.handbackCommand).toBeUndefined();
			} else expect(result.reply.handbackCommand).toContain(reply.pin);
		}
		expect(readOnly).toBe(other ? 0 : 1);
		if (!slow) expect(fixture.state().all).toHaveLength(initial + 8);
		expect(fs.existsSync(fixture.lock)).toBe(false);
	});

	async function liveSenderExit(age: number, test: TestContext) {
		const { expect } = test;
		const fixture = await ownEdit(test);
		const stop = await reader.lockOwner(fixture.home, age);
		const arm = vi.fn(() => true);
		const fetcher = vi.fn(async () => Response.json(authority));
		const pending = reader.timedRequest(fixture.home, credentialsFor(60_000), fetcher, arm, "exit");
		expect(arm).not.toHaveBeenCalled();
		await stop();
		await expect(pending).resolves.toMatchObject({ canOpen: true });
		expect(arm).toHaveBeenCalledOnce();
		expect(fetcher).toHaveBeenCalledOnce();
		expect(fixture.state().all).toHaveLength(4);
		expect(fs.existsSync(fixture.lock)).toBe(false);
	}

	it.each(["abort", "deadline"])("leaves the request window untouched on %s", async (reason) => {
		const fixture = savedEdit();
		const before = fixture.bytes();
		await reader.abandonLock(fixture.home);
		const fetcher = vi.fn();
		const arm = vi.fn(() => true);
		const pending = reader.timedRequest(fixture.home, credentialsFor(60_000), fetcher, arm, reason);
		await expect(pending).rejects.toMatchObject(
			reason === "abort" ? { name: "AbortError" } : { status: 429 },
		);
		expect(arm).toHaveBeenCalledOnce();
		expect(fetcher).not.toHaveBeenCalled();
		expect(fixture.bytes()).toBe(before);
		expect(fs.readdirSync(fixture.lock)).toHaveLength(1);
	});
});

function windowFixture() {
	const { home } = mirrorFixture();
	const started = Date.now();
	const clock = { now: started };
	const pacing = { home, rateClock: () => clock.now };
	const fetcher = vi.fn(async () => Response.json(authority));
	const request = (launchId?: string) => {
		// The 50 ms run on the same clock, so a slow disk can't use them up.
		vi.spyOn(performance, "now").mockImplementation(() => clock.now - started);
		const options = { ...pacing, timeoutMs: 50, fetcher, launchId, background: !!launchId };
		return requestHandoffAuthority("fixture/project", credentialsFor(180_000), options);
	};
	const probe = () => {
		const { promise: reply, resolve: respond } = Promise.withResolvers<Response>();
		fetcher.mockReturnValueOnce(reply);
		return { active: request(), respond };
	};
	return { pacing, clock, fetcher, request, probe };
}

it.each([
	["waits for", 300, 5_000],
	["stops at its deadline during", 1_000, 200],
	["stops at a deadline between two tries of", 1_000, 203],
])("%s another hook's hold on the request window", async (outcome, held, timeoutMs) => {
	const { pacing, fetcher } = windowFixture();
	const root = join(pacing.home, ".pharaoh", "project-memory-client");
	const lock = join(root, "request-window.json.lock");
	fs.mkdirSync(lock, { recursive: true, mode: 0o700 });
	const owner = JSON.stringify({ pid: process.pid, createdAt: Date.now() });
	fs.writeFileSync(join(lock, `owner-${randomUUID()}.json`), owner, { mode: 0o600 });
	const released = delay(held).then(() => fs.rmSync(lock, { recursive: true }));
	const options = { home: pacing.home, timeoutMs, fetcher, background: true };
	const request = requestHandoffAuthority("fixture/project", credentialsFor(60_000), options);
	try {
		if (outcome === "waits for") await expect(request).resolves.toMatchObject({ canOpen: true });
		// A late timer decides which refusal this is. Either way nothing may be sent.
		else await expect(request).rejects.toThrow();
		expect(fetcher).toHaveBeenCalledTimes(outcome === "waits for" ? 1 : 0);
	} finally {
		await released;
	}
});

it("keeps prior sends on upgrade and protects the assigned launch through its edit receipt", async () => {
	const { pacing, clock, fetcher, request } = windowFixture();
	const { home } = pacing;
	const root = join(home, ".pharaoh", "project-memory-client");
	const path = join(root, "request-window.json");
	const launchId = "made-up-private-consumer";
	const initial = JSON.stringify({ all: Array(18).fill(clock.now), automatic: [clock.now] });
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path, initial, { mode: 0o600 });
	expect(handoffWindowDelay(pacing, 7)).toBe(60_000);
	expect(fs.readFileSync(path, "utf8")).toBe(initial);
	expect(reserveHandoffLaunch(pacing, launchId, 7)).toBe(false);
	expect(reserveHandoffLaunch(pacing, launchId, 6)).toBe(true);
	expect(reserveHandoffLaunch(pacing, launchId, 6)).toBe(true);
	expect(reserveHandoffLaunch(pacing, "unrelated", 1)).toBe(false);
	expect(handoffWindowDelay({ ...pacing, launchId }, 6)).toBe(0);
	expect(handoffWindowDelay(pacing, 1)).toBeGreaterThan(0);
	for (let i = 0; i < 5; i++) await request(launchId);
	expect(reserveHandoffLaunch(pacing, launchId, 2)).toBe(false);
	expect(reserveHandoffLaunch(pacing, launchId, 1)).toBe(true);
	await expect(request("unrelated")).rejects.toMatchObject({ status: 429 });
	// A separate hook process can see the same budget, but cannot use a worker's last slot.
	const child = `
		import { requestHandoffAuthority } from ${JSON.stringify(new URL("../project-memory/memory-api.mjs", import.meta.url).href)};
		const request = {home:process.argv[1],rateClock:()=>Number(process.argv[2]),timeoutMs:50,
			fetcher:async()=>{throw new Error("unrelated send");}};
		try { await requestHandoffAuthority("fixture/project",${JSON.stringify(credentialsFor(180_000))},request); }
		catch(error){ if(error.status===429) process.stdout.write("deferred"); else throw error; }
	`;
	const args = ["--input-type=module", "-e", child, home, String(clock.now)];
	expect(execFileSync(process.execPath, args, { encoding: "utf8" })).toBe("deferred");
	await request(launchId);
	expect(fetcher).toHaveBeenCalledTimes(6);
	expect(fs.readFileSync(path, "utf8")).not.toContain(launchId);
	await expect(request(launchId)).rejects.toMatchObject({ status: 429 });
	expect(handoffWindowDelay(pacing, 4, false)).toBe(0);
	expect(handoffWindowDelay(pacing, 5, false)).toBe(60_000);
	clock.now += 60_000;
	expect(reserveHandoffLaunch(pacing, launchId, 20)).toBe(true);
	releaseHandoffLaunch(pacing, "different");
	expect(handoffWindowDelay(pacing, 5)).toBeGreaterThan(0);
	releaseHandoffLaunch(pacing, launchId);
	expect(handoffWindowDelay(pacing, 24)).toBe(0);
	expect(reserveHandoffLaunch(pacing, launchId, 10)).toBe(true);
	clock.now += 30_000;
	expect(reserveHandoffLaunch(pacing, launchId, 14)).toBe(true);
	clock.now += 40_000;
	expect(handoffWindowDelay(pacing, 11)).toBe(25_000);
	expect(handoffWindowDelay({ ...pacing, launchId }, 24)).toBe(0);
	clock.now += 25_001;
	expect(handoffWindowDelay(pacing, 24)).toBe(0);
});

it.each([429, 503])("shares HTTP %s cooldown and backs off one probe at a time", async (status) => {
	const { pacing, clock, fetcher, request, probe } = windowFixture();
	fetcher.mockResolvedValueOnce(new Response(null, { status, headers: { "Retry-After": "60" } }));
	await expect(request()).rejects.toMatchObject({ status, retryAfterMs: 60_000 });
	clock.now += 59_000;
	await expect(request()).rejects.toMatchObject({ status: 429, retryAfterMs: 1000 });
	expect(fetcher).toHaveBeenCalledTimes(1);
	clock.now += 1000;
	const { active, respond } = probe();
	await expect(request()).rejects.toMatchObject({ status: 429 });
	expect(fetcher).toHaveBeenCalledTimes(2);
	respond(new Response(null, { status }));
	await expect(active).rejects.toMatchObject({ status });
	const wait = handoffWindowDelay(pacing, 1, false);
	expect(wait).toBeGreaterThan(0);
	clock.now += wait;
	fetcher.mockResolvedValueOnce(new Response(null, { status, headers: { "Retry-After": "1" } }));
	await expect(request()).rejects.toMatchObject({ status });
	const next = handoffWindowDelay(pacing, 1, false);
	expect(next).toBeGreaterThan(wait);
	clock.now += next;
	await request();
	await request();
	expect(fetcher).toHaveBeenCalledTimes(5);
});

it("holds an edit for one short pause, never a longer one", async () => {
	const { home } = mirrorFixture();
	const refusal = (after?: string) =>
		new Response(null, { status: 503, headers: after ? { "Retry-After": after } : {} });
	const fetcher = vi.fn(async () => Response.json(authority));
	const ask = async (patience: { end?: number }, canSend = () => true) => {
		const options = { home, timeoutMs: 8_000, fetcher, background: true, patience, canSend };
		const started = performance.now();
		const request = requestHandoffAuthority("fixture/project", credentialsFor(60_000), options);
		const [{ status, reason }] = (await Promise.allSettled([request])) as PromiseRejectedResult[];
		return { status: reason?.status ?? status, waited: performance.now() - started > 700 };
	};
	fetcher.mockResolvedValueOnce(refusal());
	expect((await ask({})).status).toBe(503);
	const hook = {};
	expect(await ask(hook)).toEqual({ status: "fulfilled", waited: true });
	fetcher.mockResolvedValueOnce(refusal());
	expect((await ask({})).status).toBe(503);
	// This hook already spent its second.
	expect(await ask(hook)).toEqual({ status: 429, waited: false });
	// Handoff was turned off during this wait. The request it never sent leaves the next one free.
	expect(await ask({}, () => false)).toEqual({ status: "rejected", waited: true });
	expect(handoffWindowDelay({ home })).toBe(0);
	fetcher.mockResolvedValueOnce(refusal("5"));
	expect((await ask({})).status).toBe(503);
	expect(await ask({})).toEqual({ status: 429, waited: false });
	expect(fetcher).toHaveBeenCalledTimes(4);
});

it.each([200, 503])("follows another hook's check that ends in HTTP %s", async (status) => {
	const { pacing, clock, fetcher, request, probe } = windowFixture();
	fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await expect(request()).rejects.toMatchObject({ status: 503 });
	clock.now += 1000;
	const { active, respond } = probe();
	const options = { ...pacing, timeoutMs: 50, fetcher, background: true, patience: {} };
	const edit = requestHandoffAuthority("fixture/project", credentialsFor(180_000), options);
	const settled = Promise.allSettled([active, edit]);
	await delay(60);
	expect(fetcher).toHaveBeenCalledTimes(2);
	respond(status === 200 ? Response.json(authority) : new Response(null, { status }));
	const [, { status: outcome }] = await settled;
	expect(outcome).toBe(status === 200 ? "fulfilled" : "rejected");
	expect(fetcher).toHaveBeenCalledTimes(status === 200 ? 3 : 2);
});

it.each([429, 503])("keeps one active probe across a late HTTP %s", async (status) => {
	const { pacing, clock, fetcher, request, probe } = windowFixture();
	const early = probe();
	const late = probe();
	fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
	await expect(request()).rejects.toMatchObject({ status: 503 });
	clock.now += handoffWindowDelay(pacing);
	const recovery = probe();
	const lease = handoffWindowDelay(pacing);
	early.respond(new Response(null, { status }));
	await expect(early.active).rejects.toMatchObject({ status });
	clock.now += 1001;
	await expect(request()).rejects.toMatchObject({ status: 429, retryAfterMs: lease - 1001 });
	late.respond(new Response(null, { status, headers: { "Retry-After": "30" } }));
	await expect(late.active).rejects.toMatchObject({ status });
	recovery.respond(Response.json(authority));
	await recovery.active;
	expect(handoffWindowDelay(pacing)).toBe(30_000);
	expect(fetcher).toHaveBeenCalledTimes(4);
});

it("ignores a prior probe's late success after a new refusal", async () => {
	const { pacing, clock, fetcher, request, probe } = windowFixture();
	fetcher.mockImplementation(async () => new Response(null, { status: 503 }));
	const rejected = await Promise.allSettled([request(), request(), request()]);
	expect(rejected.map((result) => result.status)).toEqual(Array(3).fill("rejected"));
	expect(handoffWindowDelay(pacing)).toBe(1000);
	clock.now += 1000;
	const { active, respond } = probe();
	const lease = handoffWindowDelay(pacing);
	expect(lease).toBeGreaterThan(0);
	clock.now += lease;
	await expect(request()).rejects.toMatchObject({ status: 503 });
	respond(Response.json(authority));
	await active;
	expect(handoffWindowDelay(pacing)).toBe(2000);
	expect(fetcher).toHaveBeenCalledTimes(5);
});

it.each([429, 503])("retains the Handoff retry delay for HTTP %s", async (status) => {
	const request = requestHandoffAuthority("fixture/project", credentialsFor(60_000), {
		fetcher: async () => new Response(null, { status, headers: { "Retry-After": "12" } }),
	});
	await expect(request).rejects.toMatchObject({ status, retryAfterMs: 12_000 });
});

const entry = "/made-up/pharaoh";
const cli = (args: string[]) =>
	runHandoffMoveCommand(args, { analysis: host.worktreeHookAnalysis, entry });
function mockOperator() {
	const operator = { available: false, notice: vi.fn() } as const;
	return vi.spyOn(move, "createMoveOperator").mockReturnValue(operator);
}

async function expectMove(args: string[], expected: object) {
	const run = vi.spyOn(move, "runHandoffMove").mockResolvedValue({ status: "exported" });
	mockOperator();
	expect(await cli(args)).toBe(0);
	expect(run).toHaveBeenCalledWith(expect.objectContaining(expected));
}

it("accepts only a recovery pin and reports the committed CLI result", async () => {
	const pin = `--${"a".repeat(30)}`;
	vi.spyOn(move, "runHandoffMove")
		.mockResolvedValueOnce({ status: "recovered", pin })
		.mockResolvedValue({ status: "stale" });
	const operator = mockOperator();
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	for (const args of [[], ["not-a-pin"], [pin, "extra"], [pin, "--yes"]])
		expect(await cli(["recover", ...args])).toBe(1);
	expect(operator).not.toHaveBeenCalled();
	const recover = () => cli(["recover", pin, "--client", "codex"]);
	expect(await recover()).toBe(0);
	expect(move.runHandoffMove).toHaveBeenCalledWith(
		expect.objectContaining({ operation: "recover", pin }),
	);
	expect(await recover()).toBe(1);
});

it("describes reviewed transfers without a separate enrollment step", async () => {
	const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	expect(await cli(["--help"])).toBe(0);
	expect(output.mock.calls[0]?.[0]).toContain("private folder");
	expect(output.mock.calls[0]?.[0]).not.toContain("enabled Handoff");
});

it.each([
	`-${"A".repeat(31)}`,
	`--${"A".repeat(30)}`,
])("passes a dash-leading pin through the documented export command", async (pin) => {
	const path = "/made-up/private/handoff.json";
	await expectMove(["export", pin, path, "--client", "codex"], { operation: "export", pin, path });
});

it("requires a verified checkout before requesting Handoff authority", async () => {
	const fetcher = vi.fn();
	const analysis = { ...host.worktreeHookAnalysis, installedLocalAnalyzer: () => undefined };
	const access = createHandoffMoveAccess({ analysis, cwd: "/made-up/checkout", entry, fetcher });
	await expect(access()).rejects.toThrow(/Premium.*checkout/);
	expect(fetcher).not.toHaveBeenCalled();
});

it("resolves the active installed launcher and requires a choice for mixed preferences", async () => {
	const home = install.temporaryHome();
	const root = join(home, ".pharaoh", "runtimes", "mcp");
	const version = "1.0.0";
	const pkg = join(root, version, "node_modules", "@pharaoh-so", "mcp");
	const launcher = join(root, "launcher-v1.mjs");
	fs.mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
	fs.mkdirSync(join(pkg, "dist"), { recursive: true });
	fs.mkdirSync(join(pkg, "runtime"));
	const name = "@pharaoh-so/mcp";
	fs.writeFileSync(
		join(root, version, ".pharaoh-runtime.json"),
		JSON.stringify({ package: name, version }),
	);
	fs.writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, version }));
	fs.writeFileSync(join(pkg, "dist", "index.js"), "");
	fs.writeFileSync(join(pkg, "runtime", "handoff-move-command.mjs"), "");
	writeHookPreferences({ codex: { capture: false }, "claude-code": { capture: true } }, home);
	const fetcher = vi.fn();
	const access = createHandoffMoveAccess({
		home,
		version,
		cwd: home,
		entry: join(home, "made-up-npx-entry"),
		fetcher,
		analysis: {
			...checkoutAnalysis(home),
			verifiedCodingClients: ({ runningLaunch }) =>
				runningLaunch.args[0] === launcher ? ["codex", "claude-code"] : [],
		},
	});
	await expect(access()).rejects.toThrow("Premium");
	fs.writeFileSync(join(root, "current.json"), JSON.stringify({ version }));
	await expect(access()).rejects.toMatchObject({ code: "choose-client" });
	expect(fetcher).not.toHaveBeenCalled();
});

it.each([
	["challenge", ["request", "--from", "-".repeat(32)], { from: "-".repeat(32) }],
	["challenge", ["request", "--return", "a".repeat(32)], { pin: "a".repeat(32) }],
	["export", ["-".repeat(32), "request", "project"], { pin: "-".repeat(32), request: "request" }],
	["return", ["b".repeat(32), "request", "project"], { pin: "b".repeat(32), request: "request" }],
	["retry", ["c".repeat(32), "project"], { pin: "c".repeat(32) }],
	["import", ["project"], {}],
] as const)("routes project %s without changing single-checkpoint parsing", async (project, args, extra) => {
	await expectMove(["project", project, ...args, "--client", "codex"], {
		operation: "project",
		project,
		path: project === "challenge" ? "request" : "project",
		...extra,
	});
});

it("requires a distinct reviewed request and file for every outgoing project", async () => {
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const operator = vi.spyOn(move, "createMoveOperator");
	for (const args of [
		["export", "root", "a", "b"],
		["export", "a".repeat(32), "file"],
		["return", "a".repeat(32), "same", "same"],
		["retry", "missing", "file"],
		["import", "file", "other"],
		["challenge", "file"],
		["challenge", "file", "--from", "unknown"],
		["challenge", "file", "--from", "a".repeat(32), "--return", "b".repeat(32)],
		["challenge", "file", "--from", "a".repeat(32), "--from", "b".repeat(32)],
		["challenge", "file", "--return", "unknown"],
		["challenge", "file", "--return", "a".repeat(32), "--return", "b".repeat(32)],
	])
		expect(await cli(["project", ...args])).toBe(1);
	expect(operator).not.toHaveBeenCalled();
});

it("keeps legacy client options before a single-checkpoint command", async () => {
	const pin = "p".repeat(32);
	const args = ["--client", "codex", "export", pin, "path"];
	await expectMove(args, { operation: "export", pin, path: "path" });
});
