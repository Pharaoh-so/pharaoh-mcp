import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assert, expect, it, vi } from "vitest";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import {
	encodePortableBrief,
	newPortableSalt,
	type PortableBrief,
	savedWorkState,
} from "../project-memory/handoff-portable.mjs";
import * as handoffStore from "../project-memory/handoff-store.mjs";
import {
	activeHandoffTask,
	describeHandoff,
	handoffManifest,
	importHandoff,
	openHandoff,
	saveHandoff,
} from "../project-memory/handoff-store.mjs";
import { conversationMemoryBinding } from "../project-memory/local.mjs";
import {
	HandoffAuthorityRevoked,
	handoffWindowDelay,
	PilotError,
	releaseHandoffLaunch,
	requestHandoffAuthority,
	reserveHandoffLaunch,
} from "../project-memory/memory-api.mjs";
import { writeHookPreferences } from "../project-memory/preferences.mjs";
import {
	handoffMoveConsent,
	runAuthorizedHandoffManager,
	runHandoff,
} from "../runtime/handoff.mjs";
import { runHandoffMove } from "../runtime/handoff-move.mjs";
import { createHandoffMoveAccess } from "../runtime/handoff-move-command.mjs";
import { pendingHandoffTurn } from "../runtime/handoff-pending.mjs";
import * as handoffTasks from "../runtime/handoff-tasks.mjs";
import { syncLocalWorktreeHooks } from "../runtime/runtime-hooks.mjs";
import { readProjectEditProof } from "../src/handoff-project-edits.js";
import { captureHandoffEvidence, type HandoffEvidence } from "../src/local/handoff-evidence.js";
import { resolveLocalCheckout } from "../src/local/scope.js";
import { worktreeHookAnalysis } from "../src/local-host.js";
import {
	afterFile,
	askEveryTime,
	checkoutFixture,
	temporaryHome,
} from "./fixtures/handoff-install.js";

const authority = {
	actor: 42,
	tenantId: "fixture-tenant",
	installationId: 3,
	githubRepoId: 7,
	repoAccessEpoch: 1,
	canOpen: true,
} satisfies Parameters<typeof handoffMoveConsent>[0]["authority"];
const origin = "https://mcp.pharaoh.so";
const registration = {
	current: () => true,
	client: "codex",
	origin,
	scope: { kind: "global" },
	authority,
	branch: "main",
} as const;

const briefDigest = (brief: PortableBrief) =>
	createHash("sha256").update(encodePortableBrief(brief)).digest("hex");

function reviewedImport(
	repo: string,
	baseline: HandoffEvidence,
	localEdits: PortableBrief["localEdits"],
) {
	if (!baseline.head) throw new Error("Expected a full fixture commit");
	const brief: PortableBrief = {
		version: 1,
		salt: newPortableSalt(),
		repo,
		githubRepoId: authority.githubRepoId,
		branch: "main",
		head: baseline.head,
		localEdits,
		objective: "Finish the made-up color fixture",
		reason: "The edited sample uses amber",
		blocker: "Await the made-up swatch",
		nextAction: "Inspect the amber sample",
		refs: ["target.ts"],
	};
	return {
		brief,
		baseline,
		digest: briefDigest(brief),
		expiresAt: Date.now() + 3_600_000,
	};
}

const fixtureObjective = "Fix the made-up counter.";
const session = "b".repeat(64);
const blocked = "Implement password reset by email.";
const entryPoints = ["prompt", "move", "blocked"];
it.each(entryPoints)("requires safe checkout state on first %s", async (entry) => {
	for (const state of [
		'{"status":"off"',
		'{"status":"off"}',
		"null",
		"directory",
		JSON.stringify({ status: "automatic", owner: "a".repeat(64) }),
		JSON.stringify({ status: "noticed", sessionRef: session }),
		...(process.platform === "win32" ? [] : ["link"]),
		undefined,
	]) {
		const { move, turn, root, path, requests } = guardFixture(origin, false);
		const target = join(root, "target");
		if (state === "link") {
			writeFileSync(target, "protected", { mode: 0o600 });
			symlinkSync(target, path);
		} else if (state === "directory") mkdirSync(path, { mode: 0o700 });
		else if (state !== undefined) writeFileSync(path, state, { mode: 0o600 });
		const fresh = state === undefined;
		if (entry === "move") expect(Boolean(await handoffMoveConsent(move))).toBe(fresh);
		else if (entry === "blocked") {
			const reply = await turn(session, blocked);
			if (fresh) expect(reply).toMatch(/restate.*verified edit/i);
			else expect(reply).toBeUndefined();
		} else await turn(session, fixtureObjective);
		const drafting = fresh && entry === "prompt";
		expect(requests).toHaveBeenCalledTimes(fresh && entry === "blocked" ? 2 : Number(drafting));
		expect(readdirSync(root).filter((n) => n.startsWith("handoff-turn-"))).toHaveLength(
			Number(drafting),
		);
		const store = join(root, "handoff-v1");
		if (drafting)
			expect(readdirSync(store).sort()).toEqual([
				expect.stringMatching(/^[a-f0-9]{64}\.json$/),
				expect.stringMatching(/^[a-f0-9]{64}\.key$/),
			]);
		else expect(existsSync(store)).toBe(false);
		if (fresh && entry === "blocked") expect(existsSync(path)).toBe(false);
		else if (fresh) expect(JSON.parse(readFileSync(path, "utf8")).status).toBe("automatic");
		else if (state === "directory") expect(readdirSync(path)).toEqual([]);
		else if (state === "link") {
			expect(readlinkSync(path)).toBe(target);
			expect(readFileSync(target, "utf8")).toBe("protected");
		} else expect(readFileSync(path, "utf8")).toBe(state);
	}
});

const lockKinds = ["choice", "drafts", "store"] as const;
it.each(lockKinds)("keeps two objectives through a busy %s lock", async (kind) => {
	const { move, turn, path, root, installation, requests, options, prompt } = guardFixture();
	const lock = {
		choice: `${path}.lock`,
		drafts: join(root, "handoff-drafts.lock"),
		store: join(root, "handoff-v1", `${installation}.json.lock`),
	}[kind];
	const tasks = [fixtureObjective, "Update the made-up display."];
	const ids = [session, options.binding.sessionRef];
	mkdirSync(lock, { recursive: true, mode: 0o700 });
	if (kind === "store") {
		const owner = { pid: process.pid, createdAt: Date.now() };
		writeFileSync(join(lock, `owner-${randomUUID()}.json`), JSON.stringify(owner), { mode: 0o600 });
	}
	const starts = tasks.map((task, i) => turn(ids[i], task));
	await delay(30);
	expect(requests).toHaveBeenCalledTimes(2);
	rmSync(lock, { recursive: true });
	await Promise.all(starts);
	const grant = await handoffMoveConsent(move);
	assert.isDefined(grant);
	expect(requests).toHaveBeenCalledTimes(2);
	expect(await prompt("setup")).toBe('{"status":"enabled"}');
	expect(await prompt("consent")).toBe('{"status":"enabled"}');
	expect(JSON.parse(readFileSync(path, "utf8")).status).toBe("automatic");
	expect(grant.current()).toBe(true);
	for (const [i, sessionRef] of ids.entries()) {
		const pending = pendingHandoffTurn({
			...options,
			scope: grant.taskScope,
			sessionRef,
			consentGeneration: grant.generation,
			current: grant.current,
		});
		expect(pending.read()?.authored.task).toBe(tasks[i]);
	}
	mkdirSync(`${path}.lock`, { mode: 0o700 });
	const off = prompt("off");
	await delay(30);
	rmSync(`${path}.lock`, { recursive: true });
	expect(await off).toBe('{"status":"disabled"}');
	expect(grant.current()).toBe(false);
});

it("stops a busy draft at expiry or revocation", async () => {
	const { turn, root, prompt } = guardFixture();
	const lock = join(root, "handoff-drafts.lock");
	const drafts = () => readdirSync(root).filter((n) => n.startsWith("handoff-turn-"));
	mkdirSync(lock, { mode: 0o700 });
	await turn(session, fixtureObjective, 45);
	expect(drafts()).toEqual([]);
	const pending = turn(session, fixtureObjective);
	await delay(20);
	expect(await prompt("off")).toBe('{"status":"disabled"}');
	rmSync(lock, { recursive: true });
	await pending;
	expect(drafts()).toEqual([]);
});

function guardFixture(server = origin, ask = true) {
	const home = temporaryHome();
	if (ask) askEveryTime(home);
	const requests = vi.fn(
		async (): Promise<Parameters<typeof handoffMoveConsent>[0]["authority"]> => authority,
	);
	const checkout = {
		root: home,
		repoSlug: "fixture/project",
		worktreeId: "made-up-checkout",
		device: "1",
		inode: "2",
	};
	const entry = "fixture-launcher";
	const move = { ...registration, origin: server, home, entry, checkout };
	const baseline = {
		head: "a".repeat(40),
		branch: "main",
		worktreeId: checkout.worktreeId,
		version: 1 as const,
		dirty: [],
		gaps: [],
		capturedAt: Date.now(),
	};
	const identity = { ...baseline };
	const binding = { client: registration.client, sessionRef: "c".repeat(64) };
	const protect = vi.fn(() => true);
	const verifySource = vi.fn(() => false);
	const gaps = ["caller-analysis-unavailable"] as const;
	const options = {
		...move,
		binding,
		protect,
		configuredServer: server,
		credentials: {
			access_token: "fixture-access",
			expires_at: new Date(Date.now() + 60_000).toISOString(),
			sse_url: server,
		},
		deadline: performance.now() + 15_000,
		turnRef: "fixture-turn",
		nativeTurn: "fixture-turn",
		epoch: "fixture-epoch",
		expiresAt: Date.now() + 60_000,
		analysis: {
			captureHandoffEvidence: async () => ({ ...identity, worktreeId: "switched-checkout" }),
			handoffAuthority: requests,
			readHandoffCheckout: () => ({ ...identity }),
			verifyHandoffSourceTree: verifySource,
			resumeHandoffEvidence: async (...args) => {
				const confirm = args[5];
				assert.isDefined(confirm);
				await confirm();
				return {
					head: identity.head,
					baselineHead: baseline.head,
					capturedAt: baseline.capturedAt,
					changedFunctions: [],
					removedFunctions: [],
					fileChanges: [],
					callers: [],
					gaps,
				};
			},
		},
	} satisfies Parameters<typeof runHandoff>[1];
	const prompt = async (command: string, turnRef = options.turnRef) => {
		const response = await runHandoff(
			{ hook_event_name: "UserPromptSubmit", prompt: `Pharaoh handoff ${command}` },
			{ ...options, directPrompt: true, turnRef },
		);
		assert.isDefined(response, "Expected native output for the Handoff command");
		return response;
	};
	const root = memoryClientRoot(home);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
	const installation = digest(["handoff-v1", entry, server, move.scope]);
	const path = join(root, `handoff-choice-${digest([installation, checkout.worktreeId])}.json`);
	const turn = (sessionRef: string, automaticPrompt: string, budget = 2500) =>
		runHandoff(
			{ hook_event_name: "UserPromptSubmit", prompt: automaticPrompt },
			{
				...options,
				binding: { ...binding, sessionRef },
				automaticPrompt,
				deadline: performance.now() + budget,
			},
		);
	const catalog = () =>
		JSON.parse(readFileSync(join(root, "handoff-v1", `${installation}.json`), "utf8"));
	const changed = (post: boolean) => (post ? "b" : "a");
	const edit = (
		file: string,
		tool_use_id = file,
		content: (post: boolean) => string = changed,
		capture = async () => baseline,
	) => {
		const args = {
			...options,
			analysis: { ...options.analysis, captureHandoffEvidence: capture },
			automaticEdit: true,
			eligibleCheckpoint: true,
			editFingerprints: (post: boolean) => [[file, content(post).repeat(64)]] as const,
		};
		const tool = { tool_use_id, tool_name: "apply_patch" };
		const success = { ...tool, tool_response: { success: true } };
		const pre = (input: object = tool) =>
			runHandoff({ ...input, hook_event_name: "PreToolUse" }, args);
		const post = () => runHandoff({ ...success, hook_event_name: "PostToolUse" }, args);
		return { pre, post, success };
	};
	const store = { root, installation, path, requests, turn, prompt, catalog, edit };
	return { ...store, move, options, baseline, identity, verifySource, protect, gaps };
}

const noopFixtures = await import(
	new URL("./fixtures/handoff-hook-runner.mjs", import.meta.url).href
);

// Real sealed draft, private catalog and quota ledger. Only the native callbacks,
// Git reads and service responses are simulated.
async function globalTurn(count = 2, ask = true) {
	const fixture = guardFixture(origin, ask);
	const { options, baseline, requests, installation } = fixture;
	const client = "claude-code";
	const session_id = "made-up-edit-session";
	const binding = conversationMemoryBinding(client, session_id);
	assert.isDefined(binding);
	const grant = { id: "first", disk: "a" };
	const fileState = {
		path: "target.ts",
		functions: null,
		staged: false,
		unstaged: true,
		untracked: false,
	};
	const managedEdit = vi.fn();
	const mirror = vi.fn(async () => ({ status: "mirrored" as const }));
	const fingerprints = () => [["target.ts", grant.disk.repeat(64)]] as const;
	const base = {
		...options,
		client,
		binding,
		rawGlobal: () => true,
		globalGrant: () => grant.id,
		completeEdit: () => "original",
		analysis: {
			...options.analysis,
			captureHandoffEvidence: async () => ({
				...baseline,
				dirty: [{ ...fileState, digest: grant.disk.repeat(64) }],
			}),
			handoffMirror: mirror,
		},
		deferResume: true,
		managedEdit,
		editFingerprints: fingerprints,
		pendingFingerprints: fingerprints,
	} as const;
	await runHandoff(
		{ hook_event_name: "UserPromptSubmit", prompt: fixtureObjective },
		{ ...base, automaticPrompt: fixtureObjective },
	);
	const tool = async (hook_event_name: string, n: number) => {
		const input = {
			session_id,
			hook_event_name,
			tool_use_id: "call-" + n,
			tool_name: "Edit",
			tool_response: { success: true },
		};
		const reply = await runHandoff(input, {
			...base,
			automaticEdit: true,
			eligibleCheckpoint: true,
		});
		return typeof reply === "function" ? reply() : reply;
	};
	const pre = (n: number) => tool("PreToolUse", n);
	const post = (n: number) => tool("PostToolUse", n);
	for (let n = 0; n < count; n++) {
		await pre(n);
		await post(n);
	}
	const storage = noopFixtures.savedTurn(options.home, installation, options.checkout);
	const resets_at = Math.ceil(Date.now() / 1000) + 600;
	const quota = (window = "five_hour") =>
		runHandoff(
			{
				session_id,
				hook_event_name: "Quota",
				cwd: options.home,
				rate_limits: { [window]: { used_percentage: 96, resets_at } },
			},
			{ ...base, quota: true },
		);
	const latch = async (n = 3) => {
		await pre(n);
		grant.disk = "b";
		requests
			.mockResolvedValueOnce(authority)
			.mockRejectedValueOnce(new Error("confirmation refused"));
		await post(n);
		expect(storage.state().edits).toContainEqual(
			expect.objectContaining({ local: true, after: fingerprints() }),
		);
	};
	const hooks = { pre, post, grant, mirror, quota, latch, managedEdit };
	return { ...fixture, ...storage, ...hooks, binding };
}

it("keeps the original grant across pair boundaries, funded retries and quota selection", async () => {
	const { pre, post, grant, catalog, draft, latch, quota, state } = await globalTurn(1);
	for (const n of [2, 3]) {
		grant.id = "other";
		const bytes = readFileSync(draft);
		await pre(n);
		expect(readFileSync(draft)).toEqual(bytes);
		grant.id = "first";
		await pre(n);
		grant.id = "other";
		const admitted = catalog();
		await pre(n);
		await post(n);
		expect(catalog()).toEqual(admitted);
		grant.id = "first";
		await post(n);
	}
	expect(state()?.credit).toBe(2);
	await latch(4);
	grant.id = "other";
	await quota();
	await post(4);
	expect(catalog().tasks).toHaveLength(0);
	grant.id = "first";
	grant.disk = "a";
	await post(4);
	expect(state()).toMatchObject({ edits: [{ conflicted: true, local: true }] });
	expect(catalog().reservations).toHaveLength(1);
});

it.each([
	"five_hour",
	"seven_day",
])("requires the sealed acknowledgment after a %s quota mirror", async (window) => {
	for (const fault of ["grant", "unreadable", "interrupted"]) {
		const { grant, mirror, draft, latch, ledger, quota, catalog, file, state, pre, post } =
			await globalTurn();
		await latch();
		let backup = Buffer.alloc(0);
		mirror.mockImplementationOnce(async () => {
			if (fault === "grant") grant.id = "replacement";
			else {
				const path = fault === "unreadable" ? draft : file("quota-");
				backup = readFileSync(path);
				writeFileSync(path, "invalid");
				if (fault === "interrupted") {
					rmSync(path);
					mkdirSync(path);
				}
			}
			return { status: "mirrored" };
		});
		await quota(window);
		if (fault === "interrupted") {
			const path = file("quota-");
			rmSync(path, { recursive: true });
			writeFileSync(path, backup, { mode: 0o600 });
		}
		if (fault === "unreadable") writeFileSync(draft, backup);
		expect(ledger()).toMatchObject([
			{ window, completed: false, receiptId: expect.stringMatching(/^q[a-f0-9]{63}$/) },
		]);
		grant.id = "replacement";
		await quota(window);
		expect(ledger()[0].completed).toBe(false);
		grant.id = "first";
		if (fault === "interrupted") {
			for (let n = 4; n < 30; n++) {
				await pre(n);
				await post(n);
			}
			expect(state()?.archived).toBeDefined();
		}
		await quota(window);
		await quota(window);
		expect(ledger()[0].completed).toBe(true);
		expect(catalog().tasks[0].revisions).toHaveLength(1);
		expect(mirror).toHaveBeenCalledTimes(1);
	}
});

it("preserves 24 local reservations through reverse-order promotion", async () => {
	const { requests, pre, post, grant, catalog, mirror, state } = await globalTurn();
	requests.mockClear();
	for (let n = 3; n <= 26; n++) await pre(n);
	expect(requests).not.toHaveBeenCalled();
	expect(catalog().reservations).toHaveLength(24);
	for (let n = 26; n >= 3; n--) {
		grant.disk = (n % 10).toString();
		expect(await post(n), String(n)).toContain('"saved"');
	}
	expect(state()?.proofs).toHaveLength(24);
	expect(catalog().reservations).toHaveLength(0);
	expect(mirror).toHaveBeenCalledTimes(24);
});

it("returns the committed pin on repair and advances the other receipt to the current writer head", async () => {
	const { latch, pre, post, grant, catalog, draft, mirror, state } = await globalTurn();
	await pre(5);
	await pre(4);
	await latch();
	const unacknowledged = readFileSync(draft);
	const first = JSON.parse(String(await post(3)));
	grant.disk = "c";
	const second = JSON.parse(String(await post(4)));
	expect(second.pin).not.toBe(first.pin);
	writeFileSync(draft, unacknowledged);
	grant.disk = "a";
	expect(JSON.parse(String(await post(3)))).toEqual(first);
	expect(state()?.expected).toMatchObject({ pin: second.pin });
	expect(mirror).toHaveBeenCalledTimes(2);
	grant.disk = "d";
	expect(await post(5)).toContain('"saved"');
	expect(catalog().tasks[0].revisions).toHaveLength(3);
});

it.each([
	"false",
	"null",
	"throw",
])("leaves a repairable quota latch on %s draft acknowledgment", async (fault) => {
	const { latch, quota, ledger, mirror, catalog, state, grant } = await globalTurn();
	await latch();
	const original = handoffStore.handoffDraftCipher;
	const spy = vi.spyOn(handoffStore, "handoffDraftCipher").mockImplementation((...args) => {
		if (args[1] && "create" in args[1] && catalog().tasks.length) {
			if (fault === "throw") throw Error("Interrupted draft");
			return fault === "null" ? null : undefined;
		}
		return original(...args);
	});
	try {
		await quota();
		expect(ledger()[0].completed).toBe(false);
		expect(state()?.proofs).toBeUndefined();
		expect(catalog().tasks[0].revisions).toHaveLength(1);
		expect(mirror).toHaveBeenCalledTimes(1);
	} finally {
		spy.mockRestore();
	}
	grant.id = "replacement";
	await quota();
	expect(ledger()[0].completed).toBe(false);
	grant.id = "first";
	await quota();
	expect(ledger()[0].completed).toBe(true);
	expect(mirror).toHaveBeenCalledTimes(1);
});

it("keeps missing, expired, busy, corrupt and full drafts out of local admission", async () => {
	for (const fault of ["missing", "expired", "busy", "corrupt", "mismatch", "full"]) {
		const { requests, pre, draft, replace, catalog, state } = await globalTurn();
		const valid = readFileSync(draft);
		if (fault === "busy") mkdirSync(draft + ".lock", { mode: 0o700 });
		if (fault === "corrupt") writeFileSync(draft, "invalid");
		if (fault === "expired")
			writeFileSync(draft, JSON.stringify({ ...JSON.parse(valid.toString()), expiresAt: 0 }));
		if (fault === "missing") replace({ locator: undefined });
		if (fault === "mismatch") replace({ locator: { ...authority, actor: 43 } });
		if (fault === "full") replace({ padding: "x".repeat(47400) });
		requests.mockClear();
		await pre(3);
		expect(requests).toHaveBeenCalledTimes(1);
		if (fault === "busy") rmSync(draft + ".lock", { recursive: true });
		if (["expired", "busy", "corrupt"].includes(fault))
			expect(catalog().reservations).toHaveLength(0);
		else expect(state()?.edits).toMatchObject([{ call: "call-3" }]);
	}
});

it.each([
	["Pre", "asking every time"],
	["Post", "asking every time"],
	["Pre", "with a kept check"],
	["Post", "with a kept check"],
	["Post", "right after a kept answer"],
])("re-enters managed routing on publication during %s, %s", async (phase, access) => {
	const { pre, post, options, scope, binding, requests, catalog, managedEdit, grant } =
		await globalTurn(2, access === "asking every time");
	const late = access === "right after a kept answer";
	if (phase === "Post") await pre(3);
	const assignment = {
		id: "made-up",
		pin: "made-up",
		generation: 1,
		launchId: "made-up",
		expectedSession: binding.sessionRef,
		destination: options.home,
		released: false,
		provider: "claude",
	};
	const before = catalog().reservations;
	const publish = () =>
		handoffStore.withHandoffManagerState(
			scope,
			{ ...options, generation: "fixture", canOpen: true },
			true,
			(ledger, store) => {
				ledger.runs.push({ id: "fixture", authority: store.authority, assignments: [assignment] });
			},
		);
	const { handoffDraftLocator: locate, handoffPass: keep } = handoffStore;
	const spy = late
		? vi.spyOn(handoffStore, "handoffPass").mockImplementationOnce((...args) => {
				const pass = keep(...args);
				const read = () => {
					const kept = pass.read();
					expect(kept).toBeDefined();
					publish();
					return kept;
				};
				return { ...pass, read };
			})
		: vi.spyOn(handoffStore, "handoffDraftLocator").mockImplementationOnce((...args) => {
				publish();
				return locate(...args);
			});
	// A real change leaves the local shortcut for the path that needs access.
	if (late) grant.disk = "b";
	requests.mockClear().mockRejectedValue(new HandoffAuthorityRevoked());
	try {
		await (phase === "Pre" ? pre : post)(3);
		expect(spy).toHaveBeenCalled();
		if (late) expect(requests).toHaveBeenCalledTimes(1);
		if (phase === "Pre") expect(managedEdit).toHaveBeenCalledWith(false);
		expect(catalog().reservations).toEqual(before);
		expect(catalog().tasks).toHaveLength(0);
	} finally {
		spy.mockRestore();
	}
});

function takeover(options: ReturnType<typeof guardFixture>["options"]) {
	const input = {
		hook_event_name: "UserPromptSubmit",
		session_id: randomUUID(),
		prompt: "Pick up all 10 Claude sessions and manage them through to completion.",
	};
	const binding = conversationMemoryBinding("codex", input.session_id);
	assert.isDefined(binding);
	return { input, caller: { ...options, binding, directPrompt: true } };
}

it("cannot enroll a checkout or preserve an unsigned request while access is busy", async () => {
	const { options, move, requests, path, identity } = guardFixture();
	const { input, caller } = takeover(options);
	const busy = async (credentials: typeof options.credentials) => {
		requests.mockRejectedValueOnce(new PilotError("busy", false, 503));
		const reply = JSON.parse((await runHandoff(input, { ...caller, credentials })) ?? "null");
		expect(reply.status).toBe("unavailable");
		expect(reply.grant).toBeUndefined();
	};
	const signed = { ...options.credentials, runtime_session: randomUUID() };
	await busy(signed);
	expect(existsSync(path)).toBe(false);
	assert.isDefined(await handoffMoveConsent(move));
	const original = readFileSync(path, "utf8");
	const other = await runHandoff(
		{ ...input, session_id: randomUUID() },
		{ ...caller, credentials: signed },
	);
	expect(JSON.parse(other ?? "null")).toMatchObject({ status: "unavailable" });
	expect(requests).toHaveBeenCalledTimes(1);
	await busy(options.credentials);
	requests.mockImplementationOnce(async () => {
		identity.head = "b".repeat(40);
		throw new PilotError("busy", false, 503);
	});
	const changed = await runHandoff(input, { ...caller, credentials: signed });
	expect(JSON.parse(changed ?? "null")).toMatchObject({ status: "unavailable" });
	expect(readFileSync(path, "utf8")).toBe(original);
});

it.each([
	"initial",
	"confirmation",
])("retains only an authenticated pending batch after a busy %s check", async (stage) => {
	const { execFileSync } = await import("node:child_process");
	const { issueHandoffBatch } = await import("../runtime/handoff-manager.mjs");
	const { options, requests, move, path, baseline, identity, protect } = guardFixture();
	const root = join(move.home, "source");
	const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
	const config = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...author];
	const git = (...args: string[]) =>
		execFileSync("git", [...config, ...args], { encoding: "utf8" }).trim();
	git("init", "--quiet", "-b", "main", root);
	git("-C", root, "commit", "--allow-empty", "-qm", "Made-up baseline");
	const head = git("-C", root, "rev-parse", "HEAD");
	identity.head = head;
	const checkout = { ...move.checkout, root };
	const consent = await handoffMoveConsent({ ...move, checkout });
	assert.isDefined(consent);
	const objective = "Made-up task for the original requester";
	const checkpoint = { objective, baseline: { ...baseline, head } };
	const save = (ref: string) => {
		const task = {
			sessionRef: ref,
			eventId: ref,
			cursor: 0,
			sourceClient: "claude-code" as const,
			checkpoint,
		};
		expect(saveHandoff(consent.taskScope, task, { home: move.home }).status).toBe("saved");
	};
	for (let i = 0; i < 10; i++) save(createHash("sha256").update(`parcel-${i}`).digest("hex"));
	const signIn = randomUUID();
	const key = stage === "initial" ? "runtime_session" : "project_memory_session";
	const credentials = { ...options.credentials, [key]: signIn };
	const { input, caller } = takeover(options);
	const native = (thread = { input, caller }, signedIn = credentials) =>
		runHandoff(thread.input, { ...thread.caller, checkout, credentials: signedIn });
	const busy = Object.assign(
		new PilotError("busy", stage === "initial", stage === "initial" ? 429 : 503),
		{ retryAfterMs: 60_000 },
	);
	if (stage === "confirmation") requests.mockResolvedValueOnce(authority);
	requests.mockRejectedValueOnce(busy);
	const response = JSON.parse((await native()) ?? "null");
	expect(response).toMatchObject({
		status: "waiting",
		grant: expect.stringMatching(/^[\w-]{32}$/),
		message: expect.stringContaining("pharaoh_handoff_batch"),
	});
	expect(response.message).toContain(response.grant);
	expect(response.tasks).toBeUndefined();
	expect(protect).toHaveBeenCalled();
	// A second native thread asks during the same cooldown, before either starts.
	const other = takeover(options);
	const otherRef = other.caller.binding.sessionRef;
	requests.mockRejectedValueOnce(busy);
	// With Memory off a sign-in has no memory session. It still tells this person's requests apart.
	const memoryOff = { ...options.credentials, native_feed_generation: signIn };
	const second = JSON.parse((await native(other, memoryOff)) ?? "null");
	expect(second.status).toBe("waiting");
	expect(second.grant).not.toBe(response.grant);
	const original = readFileSync(path, "utf8");
	for (const value of [signIn, response.grant, second.grant, input.prompt, "Made-up task"])
		expect(original).not.toContain(value);
	requests.mockRejectedValueOnce(busy);
	const third = JSON.parse((await native(takeover(options))) ?? "null");
	expect(third.status).toBe("unavailable");
	expect(third.grant).toBeUndefined();
	expect(readFileSync(path, "utf8")).toBe(original);
	const session = {
		...consent,
		client: options.client,
		home: move.home,
		root,
		head,
		canOpen: true,
		nativeReady: true,
		confirm: async () => true,
		reconcile: async () => true,
		pendingSignIn: () => signIn,
	};
	const ref = caller.binding.sessionRef;
	let connected = true;
	const start = (amend: Partial<typeof session> = {}, thread = ref, id = response.grant) =>
		runAuthorizedHandoffManager(
			{ action: "batch", op: "start", grant: id },
			{
				nativeSessionRef: thread,
				current: () => connected,
				home: move.home,
				access: async () => ({ ...session, ...amend }),
			},
		);
	const denied = async (...args: Parameters<typeof start>) =>
		expect(await start(...args)).toEqual({ status: "denied" });
	for (const change of [
		{ pendingSignIn: randomUUID },
		{ nativeReady: false },
		{ head: "b".repeat(40) },
		{ taskScope: { ...session.taskScope, actorId: 99 } },
		{ generation: randomUUID() },
		{ canOpen: false },
	])
		await denied(change);
	await denied({}, ref, second.grant);
	await denied({}, otherRef);
	await denied({}, "d".repeat(64));
	await denied({}, ref, "x".repeat(32));
	// Losing the sign-in, connection or approval during confirmation must also fail.
	const during = (change: () => void) => async () => {
		change();
		return true;
	};
	const pendingSignIn = vi.fn(() => signIn);
	await denied({
		pendingSignIn,
		confirm: during(() => pendingSignIn.mockReturnValue(randomUUID())),
	});
	await denied({
		confirm: during(() => {
			connected = false;
		}),
	});
	connected = true;
	const clock = vi.spyOn(Date, "now");
	try {
		await denied({ confirm: during(() => clock.mockReturnValue(Date.now() + 10 * 60_000)) });
		await denied();
	} finally {
		clock.mockRestore();
	}
	// The same lease survives a lost reply and catalog change. No destination is trusted.
	const blocked = { status: "blocked", message: expect.stringMatching(/trusted/i) };
	expect(await start()).toMatchObject(blocked);
	expect(await start({}, otherRef, second.grant)).toMatchObject(blocked);
	expect((await issueHandoffBatch(session, otherRef, 10)).grant).toBe(second.grant);
	expect((await issueHandoffBatch(session, ref, 10)).grant).toBe(response.grant);
	save("a".repeat(64));
	expect(await start()).toMatchObject(blocked);
	if (stage === "confirmation") requests.mockResolvedValueOnce(authority);
	requests.mockRejectedValueOnce(new HandoffAuthorityRevoked());
	expect(JSON.parse((await native()) ?? "null")).toEqual(
		expect.objectContaining({ status: "revoked" }),
	);
});

it("accepts a verified edit begun before receipts included the tool name", async () => {
	const { options, turn, edit } = guardFixture();
	await turn(options.binding.sessionRef, fixtureObjective);
	const old = edit("target.ts", "old-edit");
	await old.pre({ tool_use_id: "old-edit" });
	const reply = await old.post();
	expect(reply).toContain('"status":"saved"');
});

it.each(["stale", "off"])("drops advice on a concurrent %s turn", async (race) => {
	const { turn, requests, prompt, options } = guardFixture();
	await prompt("setup");
	await prompt("consent");
	options.current = () => race !== "stale" || requests.mock.calls.length < 2;
	requests.mockImplementationOnce(async () => {
		if (race === "off") await prompt("off");
		return authority;
	});
	expect(await turn(session, blocked)).toBeUndefined();
	expect(requests).toHaveBeenCalledTimes(2);
});

it.each([true, false])("rejects consent racing opt-out (renew %s)", async (renew) => {
	const { prompt, move, requests, path } = guardFixture();
	await prompt("setup");
	await prompt("consent");
	const before = await handoffMoveConsent(move);
	assert.isDefined(before);
	const inode = () => statSync(path).ino;
	const original = inode();
	expect(await prompt("consent")).toBe('{"status":"enabled"}');
	expect(inode()).toBe(original);
	expect(before.current()).toBe(true);
	mkdirSync(`${path}.lock`, { mode: 0o700 });
	expect(await prompt("consent")).toBe(JSON.stringify(retry));
	rmSync(`${path}.lock`, { recursive: true });
	let latest = original;
	requests.mockImplementationOnce(async () => {
		await prompt("off");
		if (renew) {
			await prompt("setup");
			await prompt("consent");
		}
		latest = inode();
		return authority;
	});
	expect(await prompt("consent")).toBe(JSON.stringify(retry));
	expect(inode()).toBe(latest);
	expect(before.current()).toBe(false);
	expect(Boolean(await handoffMoveConsent(move))).toBe(renew);
});

it("checks consent generation, preferences and the live checkout through native protection", async () => {
	const { move, options, baseline, identity, verifySource, protect, gaps, prompt } = guardFixture();
	const { home, checkout, binding } = options;
	expect(await handoffMoveConsent({ ...move, current: () => false })).toBeUndefined();
	await prompt("setup");
	await prompt("consent");
	const grant = await handoffMoveConsent(move);
	assert.isDefined(grant);
	expect(grant.current()).toBe(true);
	expect(
		await handoffMoveConsent({ ...move, authority: { ...authority, actor: 43 } }),
	).toBeUndefined();
	const action = vi.fn(() => 42);
	writeHookPreferences({ codex: { capture: false } }, home);
	expect(grant.current()).toBe(false);
	grant.withConsent(action);
	expect(action).not.toHaveBeenCalled();
	expect((await handoffMoveConsent({ ...move, client: "claude-code" }))?.current()).toBe(true);
	writeHookPreferences({}, home);
	expect(grant.withConsent(action)).toBe(42);
	grant.withConsent(() => grant.withConsent(action));
	expect(action).toHaveBeenCalledTimes(1);
	const input = reviewedImport(checkout.repoSlug, baseline, "unknown");
	const saved = grant.withConsent(() => importHandoff(grant.taskScope, input, { home }));
	assert(saved?.status === "saved", "Expected a saved import under the active consent");
	const resume = `resume ${saved.pin}`;
	expect(await prompt(resume)).toBe(JSON.stringify(retry));
	expect(verifySource).toHaveBeenCalledWith(
		checkout,
		undefined,
		baseline.head,
		expect.any(AbortSignal),
	);
	verifySource.mockReturnValue(true);
	identity.head = "d".repeat(40);
	expect(await prompt(resume)).toBe(JSON.stringify(retry));
	Object.assign(identity, baseline);
	protect.mockReturnValueOnce(false);
	expect(await prompt(resume)).toBe(JSON.stringify(retry));
	for (const change of [{ head: "e".repeat(40) }, { worktreeId: "other-worktree" }]) {
		Object.assign(identity, baseline);
		protect.mockImplementationOnce(() => {
			Object.assign(identity, change);
			return true;
		});
		expect(await prompt(resume)).toBe(JSON.stringify(retry));
		expect(activeHandoffTask(grant.taskScope, binding.sessionRef, { home })).toBeUndefined();
	}
	Object.assign(identity, baseline);
	expect(JSON.parse(await prompt(resume))).toMatchObject({
		status: "opened",
		commitComparison: "match",
		evidence: { gaps },
	});
	verifySource.mockReturnValue(false);
	identity.head = "f".repeat(40);
	expect(JSON.parse(await prompt(resume))).toMatchObject({
		status: "opened",
		commitComparison: "source-unverifiable",
		destinationHead: identity.head,
		evidence: { gaps },
	});
	const update = {
		task: "Review the fixture",
		nextAction: "Check its sample",
		selector: "target.ts:target",
	};
	expect(await prompt(`checkpoint ${saved.taskId}\n${JSON.stringify(update)}`)).toBe(
		JSON.stringify(retry),
	);
	expect(activeHandoffTask(grant.taskScope, binding.sessionRef, { home })?.pin).toBe(saved.pin);
	await prompt("off");
	await prompt("setup");
	await prompt("consent");
	expect(grant.current()).toBe(false);
	grant.withConsent(action);
	expect(action).toHaveBeenCalledTimes(1);
});

const task = {
	task: "Made-up task about a handler",
	nextAction: "Inspect the saved caller before editing",
	selector: "target.ts:target",
};
const checkpoint = `checkpoint\n${JSON.stringify(task)}`;

it.each([
	"lost-draft",
	"changed-file",
])("keeps the last authored head and reports an unsaved edit after %s", async (failure) => {
	const { options, baseline, prompt, root, catalog, edit, requests } = guardFixture();
	let content = "a";
	let changed = false;
	const capture = async () => {
		if (changed && failure === "changed-file") content = "c";
		return { ...baseline, head: (changed ? "b" : "a").repeat(40) };
	};
	options.analysis.captureHandoffEvidence = capture;
	const first = JSON.parse(await prompt(checkpoint));
	expect(first).toMatchObject({ status: "saved", pin: expect.any(String) });
	const manual = edit("target.ts", "manual-edit", () => content, capture);
	await manual.pre();
	const pending = catalog();
	expect(pending.reservations).toHaveLength(1);
	if (failure === "lost-draft") {
		const files = readdirSync(root).filter((name) => name.startsWith("handoff-turn-v2-"));
		expect(files).toHaveLength(1);
		writeFileSync(join(root, files[0]), "{}");
	}
	content = "b";
	changed = true;
	requests.mockClear();
	const result = await manual.post();
	expect(result).toContain('"status":"unsaved"');
	expect(result).toContain(failure === "lost-draft" ? "verify the edit receipt" : "file changed");
	expect(requests).toHaveBeenCalledTimes(2);
	const after = catalog();
	expect(after.reservations).toEqual(pending.reservations);
	expect(after.tasks).toEqual(pending.tasks);
	expect(after.tasks[0].revisions[0].pin).toBe(first.pin);
});

function claudeEdit(
	file_path: string,
	tool_use_id: string,
	old_string: string,
	new_string: string,
) {
	const tool_input = { file_path, old_string, new_string };
	return { tool_name: "Edit", tool_use_id, tool_input };
}
const completedEdit = <T extends ReturnType<typeof claudeEdit>>(edit: T) => ({
	...edit,
	hook_event_name: "PostToolUse",
	tool_response: { filePath: edit.tool_input.file_path },
});

function nativeFixture(home: string) {
	const incumbent = join(home, "incumbent.sh");
	writeFileSync(incumbent, "#!/bin/sh\ncat\nexit 7\n", { mode: 0o700 });
	const claudeSettings = join(home, ".claude", "settings.json");
	mkdirSync(dirname(claudeSettings), { recursive: true, mode: 0o700 });
	const statusLine = { type: "command", command: incumbent };
	writeFileSync(claudeSettings, JSON.stringify({ statusLine }));
	const checkout = checkoutFixture(home, "caller", 20_000);
	const { git, write } = checkout;
	const installedClaude = readFileSync(claudeSettings, "utf8");
	const settings = JSON.parse(installedClaude);
	expect(settings.statusLine.command).toContain("--handoff-quota");
	const hook = (client: string) => expect.stringContaining(`hook' 'local-worktree' '${client}`);
	expect(settings.hooks.SessionStart[0].hooks[0].command).toEqual(hook("claude-code"));
	const hooks = JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8")).hooks;
	for (const name of ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "PostCompact"])
		expect(hooks[name]?.[0]?.hooks[0]?.command).toEqual(hook("codex"));
	const patch = expect.objectContaining({ command: hook("codex") });
	expect(hooks.PostToolUse).toEqual([{ matcher: "^apply_patch$", hooks: [patch] }]);
	let turn = 0;
	let repoAccessEpoch = 1;
	type Input = Record<string, unknown>;
	const event = (input: Input, plan = "free", actor = 42, client = "codex", quota = false) =>
		checkout.send(input, { plan, actor, client, quota, repoAccessEpoch });
	type Access = [plan?: string, actor?: number, client?: string, readOnly?: boolean];
	function prompt(session_id: string, prompt: string, ...access: Access) {
		const [plan, actor, client, readOnly] = access;
		const id = `turn-${++turn}`;
		const input: Input = {
			hook_event_name: "UserPromptSubmit",
			session_id,
			turn_id: id,
			prompt_id: id,
			prompt,
		};
		if (readOnly) input.permission_mode = "read-only";
		return event(input, plan, actor, client);
	}
	function command(session: string, body: string, ...access: Access) {
		return JSON.parse(prompt(session, `Pharaoh handoff ${body}`, ...access).context);
	}
	const resumePin = (session: string, pin: string, plan = "premium", client = "codex") =>
		prompt(session, `Pharaoh handoff resume ${pin}`, plan, 42, client).context;
	function seedCheckpoint() {
		write("target.ts", "export function target() { return 2; }\n");
		const first = command("sender", checkpoint);
		expect(first).toMatchObject({ status: "saved", pin: expect.any(String) });
		return first;
	}
	function commitCaller() {
		write(
			"caller.ts",
			'import { target } from "./target";\nexport function seededCaller() { return target(); }\n',
		);
		git("add", "caller.ts");
		git("commit", "--only", "caller.ts", "-m", "Add the saved caller");
		return git("rev-parse", "HEAD");
	}
	const claude = (input: Record<string, unknown>, plan = "free") =>
		event(input, plan, 42, "claude-code");
	function transcript(session_id: string, prompt_id: string) {
		const path = join(home, ".claude", "projects", "fixture", `${session_id}.jsonl`);
		mkdirSync(dirname(path), { recursive: true });
		const row = (data: object) =>
			`${JSON.stringify({ sessionId: session_id, cwd: checkout.cwd, ...data })}\n`;
		const append = (data: object) => appendFileSync(path, row(data));
		const turn = { session_id, prompt_id, transcript_path: path };
		const send = (hook_event_name: string, fields: object, plan = "free") =>
			claude({ ...turn, hook_event_name, ...fields }, plan);
		writeFileSync(path, row({ type: "user" }));
		const taskTool = (
			id: string,
			name: "TaskCreate" | "TaskUpdate",
			input: object,
			output: object,
			isError = false,
		) => {
			const call = { type: "tool_use", id, name, input };
			const use = row({ type: "assistant", message: { content: [call] } });
			const content = "Private native task result";
			const reply = { type: "tool_result", tool_use_id: id, is_error: isError, content };
			const result = row({ type: "user", toolUseResult: output, message: { content: [reply] } });
			const toolPosition = readFileSync(path).length + Buffer.byteLength(use);
			appendFileSync(path, use + result);
			return { id, name, toolPosition, resultPosition: toolPosition + Buffer.byteLength(result) };
		};
		const createNative = (toolId: string, id: string, subject: string) =>
			taskTool(
				toolId,
				"TaskCreate",
				{ subject, description: "Private native task description" },
				{ task: { id, subject } },
			);

		return { path, append, turn, send, taskTool, createNative };
	}
	const latestClaudePin = () => command("claude-locked", "resume", "free").pin;
	const turns = { prompt, command, event, resumePin, lastTurn: () => `turn-${turn}` };
	const native = { claude, transcript, latestClaudePin, claudeSettings, installedClaude };
	const advanceAccessEpoch = () => {
		repoAccessEpoch++;
	};
	return { ...checkout, ...turns, ...native, seedCheckpoint, commitCaller, advanceAccessEpoch };
}

const nativeTest = it.skipIf(process.platform === "win32");

const guidance = (pattern: RegExp, status = "unavailable") => ({
	status,
	message: expect.stringMatching(pattern),
});
const retry = { status: "unavailable", message: "Send the Handoff command again in a new turn." };
const noticeRequired = guidance(/Pharaoh handoff setup/, "notice_required");
const denied = guidance(/check.*account.*access/i);
const revoked = guidance(/revoked.*access/i, "revoked");

const clients = ["claude-code", "codex"];
const installedTurn = (client: string, plan = "trial", sync = true) =>
	noopFixtures.editDriver({ ...editSetup(client), plan, sync });

it.each(clients)("checks %s access before saving or repairing", (client) => {
	for (const deny of [1, 2]) {
		const config = editSetup(client);
		const { qualify, pre, post, events, catalog, write } = noopFixtures.editDriver({
			...config,
			plan: "trial",
			sync: true,
		});
		qualify();
		pre(25);
		write(25);
		const withheld = (options: object, count: number) => {
			askEveryTime(config.home);
			expect(post(25, options)).toEqual({});
			const calls = events.at(-1).traffic;
			expect(calls).toHaveLength(count);
			return calls.at(-1).op;
		};
		expect(withheld({ deny }, deny)).toBe("authority");
		expect(catalog().tasks).toHaveLength(0);
		expect(catalog().reservations).toHaveLength(1);
		expect(withheld({ loseAck: true }, 4)).toBe("mirror");
		const [first] = catalog().tasks[0].revisions;
		write(1);
		expect(withheld({ deny }, deny)).toBe("authority");
		expect(withheld({ loseAck: true }, 2)).toBe("authority");
		expect(post(25)).toEqual({ status: "saved", pin: first.pin });
		expect(events.at(-1).traffic).toHaveLength(2);
		expect(catalog().tasks[0].revisions).toEqual([first]);
	}
}, 60000);

it.each(clients)("answers a %s save before its list is sent", (client) => {
	for (const revoke of ["off", "cycle"]) {
		const { qualify, pre, post, events, catalog, write } = installedTurn(client, "premium");
		qualify();
		pre(3);
		write(3);
		// Consent withdrawn while the list is on its way can't undo a save already answered.
		expect(post(3, { revoke }).status).toBe("saved");
		const ops = events.at(-1).traffic.map(({ op }: { op: string }) => op);
		expect(ops).toEqual([...Array(3).fill("authority"), "mirror"]);
		expect(catalog().tasks[0].revisions).toHaveLength(1);
	}
}, 45000);

it.each(clients)("lets quick %s edits to one task share one list upload", (client) => {
	const config = editSetup(client);
	rmSync(join(memoryClientRoot(config.home), "handoff-v1", "denied-at"));
	const driver = noopFixtures.editDriver({ ...config, plan: "trial", sync: true });
	const { qualify, pre, post, events, write } = driver;
	qualify();
	for (const n of [3, 4]) {
		pre(n);
		write(n);
		expect(post(n, { holdList: true }).status).toBe("saved");
		expect(events.at(-1).lists).toBe(n === 3 ? 1 : 0);
	}
}, 45000);

it.each(clients)("matches complete %s input before settling or saving", (client) => {
	for (const count of [1, 2]) {
		const { qualify, events, send, edit, success, pre, post, catalog, write } = installedTurn(
			client,
			"trial",
			false,
		);
		qualify(count);
		pre(3);
		expect(events.at(-1).traffic).toHaveLength(2 - count);
		const admission = catalog();
		const other = edit(3, 8);
		send("PreToolUse", other);
		expect(send("PostToolUse", { ...other, tool_response: success })).toEqual({});
		expect(catalog()).toEqual(admission);
		write(3);
		expect(send("PostToolUse", { ...other, tool_response: success })).toEqual({});
		expect(catalog()).toEqual(admission);
		expect(post(3).status).toBe("saved");
	}
}, 45000);
it.each(clients)("never credits failed or ambiguous %s callbacks", (client) => {
	for (const count of [1, 2]) {
		const { qualify, pre, post, events, edit, send, write, catalog } = installedTurn(client);
		qualify(count);
		pre(4);
		send("PostToolUse", { ...edit(4), tool_response: { success: false } });
		expect(catalog().reservations).toHaveLength(0);
		pre(5);
		expect(events.at(-1).traffic).toHaveLength(2 - count);
		send("PostToolUse", edit(5));
		write(5);
		expect(post(5).pin).toBeUndefined();
		expect(catalog().reservations).toHaveLength(1);
	}
}, 45000);

function editSetup(client: string, upgraded = false) {
	const home = temporaryHome();
	askEveryTime(home);
	const { launcher, cwd, host, proxyRoot, headA } = checkoutFixture(
		home,
		upgraded ? "linked" : "caller",
	);
	if (upgraded)
		for (const target of ["codex", "claude-code"] as const)
			syncLocalWorktreeHooks(target, launcher, { home, env: {}, viaLauncher: true });
	return { home, launcher, cwd, host, proxyRoot, headA, client };
}

it.each(clients)("keeps the %s draft after a commit on the same branch", async (client) => {
	for (const pairs of [0, 2]) {
		const config = editSetup(client, pairs === 2);
		expect(await noopFixtures.commitDuringTurn(config, pairs)).toBe(true);
	}
}, 45000);

it.each(clients)("opens the first real %s edit after 24 no-ops and a crash", async (client) => {
	const config = editSetup(client, client === "codex");
	const { reply, events, reader, opened, catalog, saved, draft, digest } =
		await noopFixtures.crashAfterPost({
			...config,
			count: 24,
			sync: true,
			plan: "premium",
		});
	expect(events).toHaveLength(51);
	for (const [i, event] of events.entries()) {
		const ops = event.traffic.map(({ op }: { op: string }) => op);
		expect(ops).toEqual(
			i < 5 ? ["authority"] : i === 50 ? [...Array(3).fill("authority"), "mirror"] : [],
		);
	}
	expect(reply.status).toBe("saved");
	expect(draft.proofs).toHaveLength(1);
	expect(Object.keys(catalog.noChange)).toHaveLength(24);
	expect(catalog.tasks).toHaveLength(1);
	expect(catalog.tasks[0].revisions).toHaveLength(1);
	expect(saved).toMatchObject({
		pin: reply.pin,
		checkpoint: { baseline: { head: config.headA, dirty: [{ path: "target.ts", digest }] } },
	});
	expect(reader).toHaveLength(1);
	expect(opened).toMatchObject({
		status: "opened",
		pin: reply.pin,
		observedChanges: [{ path: "target.ts", change: "modified" }],
		evidence: { baselineHead: config.headA, changedFunctions: ["target.ts:target"] },
	});
}, 60000);

const proSetup = "For Pro, open https://mcp.pharaoh.so/setup with the account that saved the work.";
const migration = {
	migrationRequired: true,
	message:
		"Update every client before saving or organizing tasks. Older versions cannot read the new format.",
} as const;
const emptyCounts = { ready: 0, later: 0, archived: 0, finished: 0 };
const upgradeNotice =
	"Older clients won’t be able to read saved tasks on this device after this change. Update those clients first. To continue, send this command.";

function copyUpgrade(reply: { status: string; message: string }) {
	expect(reply.status).toBe("confirm");
	const [notice, command] = reply.message.split("\n").slice(-2);
	expect(notice).toBe(upgradeNotice);
	expect(command).toMatch(/^Pharaoh handoff /);
	return command.slice("Pharaoh handoff ".length);
}

const actions = [
	"archive",
	"restore",
	"pin",
	"unpin",
	"snooze",
	"delete",
	"purge",
	"done",
	"withdraw",
];
function saveTask(client: string) {
	const home = temporaryHome(afterFile);
	const fixture = nativeFixture(home);
	const { pin } = fixture.command("owner", checkpoint, "premium", 42, client);
	return { ...fixture, home, pin };
}
/** One saved task per client, put back as it was before each test. */
const savedTask: typeof saveTask = noopFixtures.reuseHome(saveTask);
nativeTest.each(clients.flatMap((client) => actions.map((action) => ({ client, action }))))(
	"requires a separate $client submission to migrate on $action",
	({ client, action }) => {
		const { home, pin, prompt, command } = savedTask(client);
		const dir = join(memoryClientRoot(home), "handoff-v1");
		const [file] = readdirSync(dir).filter((file) => file.endsWith(".json"));
		const path = join(dir, file);
		const catalog = () => readFileSync(path, "utf8");
		if (action === "restore") {
			const old = JSON.parse(catalog());
			old.tasks[0].progressAt = Date.now() - 15 * 86400000;
			writeFileSync(path, JSON.stringify(old));
		}
		const deleting = action === "delete" || action === "purge";
		const plan = deleting ? "free" : "premium";
		const { version } = command("owner", "tasks list", plan, 42, client);
		const submit = (body: string, count: number) => {
			const reply = prompt("owner", "Pharaoh handoff " + body, plan, 42, client);
			expect(reply.authorityRequests).toBe(count);
			return JSON.parse(reply.context);
		};
		const close = action === "done" || action === "withdraw";
		const verb = action === "snooze" ? "snooze --until " + (Date.now() + 86400000) : action;
		const args = action === "purge" ? "delete --purge" : verb;
		const pins = action === "purge" ? "" : " -- " + pin;
		const body = close ? action + " " + pin : `tasks ${args} --version ${version}${pins}`;
		const before = catalog();
		const preview = submit(body, 2);
		const next = copyUpgrade(preview);
		const start = close
			? body + " --upgrade "
			: `tasks ${args} --version ` + (deleting ? version + " --confirm " : "");
		expect(next).toMatch(new RegExp(`^${start}[\\w-]{32}${close ? "" : pins}$`));
		if (deleting)
			expect(preview.message.split("\n")[0]).toBe(
				"Delete 1 saved task from this checkout and branch? Files and commits stay in place.",
			);
		expect(catalog()).toBe(before);
		expect(submit(next, close ? 2 : 3).status).toBe(
			action === "done" ? "finished" : close ? "retired" : "ok",
		);
		expect(JSON.parse(catalog()).version).toBe(3);
		expect(submit(next, 2).status).toBe("stale");
	},
	20_000,
);

const listCases = clients.flatMap((client) =>
	["free", "expired-trial", "ready"].map((scenario) => [client, scenario]),
);
nativeTest.each(listCases)(
	"shows only the next available step on restricted %s task lists (%s)",
	(client, scenario) => {
		const { command, prompt } = nativeFixture(temporaryHome());
		const read = (body: string, plan = "premium", session = "made-up") =>
			command(session, body, plan, 42, client);
		const readyCounts = { ...emptyCounts, ready: 1 };
		const save = () => {
			const { pin } = read(checkpoint);
			expect(pin).toMatch(/^[\w-]{32}$/);
			return pin;
		};
		if (scenario === "ready") {
			const pin = save();
			const ready = { status: "ok", counts: readyCounts, version: expect.any(String) };
			const tasks = [expect.objectContaining({ pin })];
			const filtered = read("tasks list --state ready", "free");
			expect(filtered).toEqual({ ...ready, canOpen: false, ...migration });
			const spaced = prompt("made-up", "  pHaRaOh HANDOFF TASKS   list  ", "free", 42, client);
			expect(JSON.parse(spaced.context)).toEqual(read("tasks", "free"));
			if (client === "codex") {
				const discovery = prompt("made-up", "Show my saved tasks from Codex", "free", 42, client);
				expect(JSON.parse(discovery.context)).toEqual(filtered);
			}
			for (const plan of ["trial", "premium"]) {
				const page = read("tasks", plan);
				expect(page).toEqual({ ...ready, canOpen: true, tasks });
				expect(read("tasks list", plan)).toEqual(page);
				const warned = { ...page, ...migration };
				expect(read("tasks list --state ready", plan)).toEqual(warned);
				expect(read(`tasks list --version ${page.version}`, plan)).toEqual(warned);
			}
			return;
		}
		const ready = `${proSetup} With Pro or an active trial, send Pharaoh handoff resume here.`;
		const setup = "Open https://mcp.pharaoh.so/setup for Pro.";
		const lists = (counts: typeof emptyCounts, message?: string) => {
			const page = read("tasks", scenario);
			expect(page).toEqual({
				status: "ok",
				canOpen: false,
				version: expect.stringMatching(/^[\w-]{32}$/),
				counts,
				...(message && { message }),
			});
			expect(read("tasks list", scenario)).toEqual(page);
		};
		lists(emptyCounts);
		const pin = save();
		lists(readyCounts, ready);
		const change = (action: string) => {
			const version = read("tasks").version;
			const result = read(`tasks ${action} --version ${version} -- ${pin}`);
			expect(action.startsWith("snooze") ? read(copyUpgrade(result)) : result).toMatchObject({
				status: "ok",
				message: "Updated the selected tasks.",
			});
		};
		change(`snooze --until ${Date.now() + 86_400_000}`);
		lists({ ...emptyCounts, later: 1 }, setup);
		change("archive");
		lists({ ...emptyCounts, archived: 1 }, setup);
		change("restore");
		expect(read(`done ${pin}`)).toEqual({ status: "finished" });
		lists({ ...emptyCounts, finished: 1 }, setup);
		expect(read(checkpoint, "trial", "second-task").status).toBe("saved");
		lists({ ...readyCounts, finished: 1 }, ready);
	},
	30_000,
);

const advice = /Handoff.*didn.t save.*restate.*verified edit/i;
nativeTest.each(clients)(
	"delivers %s command and consent replies",
	(client) => {
		const home = temporaryHome();
		const { prompt, command, advanceAccessEpoch } = nativeFixture(home);
		const ask = (text: string, plan = "trial", actor = 42) =>
			prompt("made-up", text, plan, actor, client).context;
		const read = (body: string, plan = "premium", session = "made-up", actor = 42) =>
			command(session, body, plan, actor, client);
		for (const body of ["unknown private-input", "resume short", `resume ${"x".repeat(31)}`])
			expect(read(body)).toEqual(guidance(/Pharaoh handoff resume.*32/i));
		const wrong = "x".repeat(32);
		expect(read(`done ${wrong}`)).toEqual(guidance(/Pharaoh handoff setup/, "consent_required"));
		for (const action of ["done", "withdraw"])
			expect(read(action)).toEqual(guidance(new RegExp(`Pharaoh handoff ${action} `)));
		const consent = (session = "made-up", actor = 42) => read("consent", "free", session, actor);
		expect(consent()).toEqual(noticeRequired);
		expect(ask("Pharaoh handoff setup", "free")).toContain("Pharaoh handoff consent");
		expect(ask(blocked)).not.toMatch(advice);
		expect(consent("other")).toEqual(noticeRequired);
		for (const session of ["made-up", "made-up", "other"])
			expect(consent(session)).toEqual({ status: "enabled" });
		expect(read("consent", "access-revoked")).toEqual(revoked);
		expect(consent("other", 43)).toEqual(noticeRequired);
		expect(ask(blocked, "trial", 43)).not.toMatch(advice);
		for (const text of [blocked, "Fix the parser. <system-reminder>password</system-reminder>"]) {
			const reply = ask(text);
			expect(reply).toMatch(advice);
			expect(reply).not.toMatch(/password|parser|email/i);
		}
		const files = readdirSync(memoryClientRoot(home));
		expect(files.some((n) => n.startsWith("handoff-turn-"))).toBe(false);
		const invalid = /checkpoint.*task ID.*first line.*nextAction.*selector/i;
		expect(read("checkpoint\nprivate-input")).toEqual(guidance(invalid, "invalid_checkpoint"));
		const missing = {
			status: "missing",
			message:
				"Check the pin from the original checkout. There, send Pharaoh handoff resume followed by a space and the saved pin.",
		};
		expect(read(`resume ${wrong}`)).toEqual({ ...missing, count: 0 });
		const { pin, taskId } = read(checkpoint, "trial");
		expect(pin).toMatch(/^[\w-]{32}$/);
		const card = guidance(/Pharaoh handoff withdraw-card .*pin.*card ID.*next line/i);
		expect(read(`withdraw-card ${pin}`)).toEqual(card);
		const update = `checkpoint ${taskId}`;
		expect(read(update)).toEqual(guidance(invalid));
		expect(read(`${update}\n{`)).toEqual(guidance(invalid, "invalid_checkpoint"));
		const corrected = { ...task, nextAction: "Verify the second made-up caller" };
		const revised = read(`${update}\n${JSON.stringify(corrected)}`);
		expect(revised).toMatchObject({ status: "saved", taskId });
		expect(read(`resume ${revised.pin}`)).toMatchObject({ status: "opened", taskId, ...corrected });
		for (const plan of ["free", "expired-trial", "trial", "premium"])
			expect(read(`resume ${wrong}`, plan)).toEqual({ ...missing, count: 1 });
		expect(read(`resume ${pin}`)).toMatchObject({ status: "opened", pin, ...task });
		advanceAccessEpoch();
		expect(consent()).toEqual(noticeRequired);
		expect(read("off")).toEqual({ status: "disabled" });
		expect(ask(blocked)).not.toMatch(advice);
	},
	20_000,
);

nativeTest.each(clients)(
	"delivers safe %s access failures and suppresses stale replies",
	(client) => {
		const home = temporaryHome();
		const { prompt, command, event } = nativeFixture(home);
		const resume = "Pharaoh handoff resume";
		const input = { hook_event_name: "UserPromptSubmit", session_id: "made-up", prompt: resume };
		const noTurn = { context: JSON.stringify(retry), authorityRequests: 0 };
		const quiet = [
			"Hello",
			"Investigate the 500.",
			"Fix in a read-only pass.",
			`${blocked} Skip memory.`,
		];
		for (const text of quiet) {
			const reply = prompt("made-up", text, "trial", 42, client);
			expect(reply.authorityRequests).toBe(0);
			expect(reply.context).not.toMatch(advice);
		}
		for (const plan of ["revoked", "access-revoked", "confirmation-revoked"])
			expect(prompt("made-up", blocked, plan, 42, client).context).not.toMatch(advice);
		expect(event(input, "free", 42, client)).toEqual(noTurn);
		const { pin } = command("made-up", checkpoint, "trial", 42, client);
		expect(pin).toMatch(/^[\w-]{32}$/);
		const limit = guidance(/limit.*wait/i);
		for (const [mode, expected, requests] of [
			["expired-analysis", retry, 2],
			["superseded-analysis", retry, 2],
			["private-error", retry, 1],
			["revoked", denied, 1],
			["access-revoked", revoked, 1],
			["limited", limit, 1],
			["limited-analysis", limit, 2],
			["timeout", guidance(/connection/i), 1],
			["authority-unavailable", retry, 1],
			["incomplete", retry, 1],
			["rejected", guidance(/rejected.*sign in again/i), 1],
		] as const) {
			const reply = prompt("made-up", `${resume} ${pin}`, mode, 42, client);
			expect(reply.authorityRequests, mode).toBe(requests);
			expect(JSON.parse(reply.context), mode).toEqual(expected);
		}
		const file = join(home, ".pharaoh", "credentials.json");
		const fixture = JSON.parse(readFileSync(file, "utf8"));
		writeFileSync(file, JSON.stringify({ ...fixture, expires_at: new Date(0).toISOString() }));
		for (const expired of [true, false]) {
			if (!expired) rmSync(file);
			const local = prompt("made-up", resume, "free", 42, client);
			expect(local.authorityRequests).toBe(0);
			expect(JSON.parse(local.context)).toEqual(guidance(/^Sign in to Pharaoh/i));
		}
		expect(event(input, "free", 42, client)).toEqual(noTurn);
	},
	20_000,
);

async function nativeImport(session: string) {
	const home = temporaryHome();
	const fixture = nativeFixture(home);
	const { prompt, cwd, analyzer, launcher: entry } = fixture;
	prompt(session, "Pharaoh handoff setup");
	prompt(session, "Pharaoh handoff consent");
	const local = resolveLocalCheckout(cwd, analyzer.reader);
	assert(local.kind === "checkout", "Missing fixture checkout");
	const { checkout } = local;
	const grant = await handoffMoveConsent({ ...registration, home, entry, checkout });
	assert.isDefined(grant);
	const { taskScope } = grant;
	const capture = (target = checkout) =>
		captureHandoffEvidence(target, analyzer, AbortSignal.timeout(3000));
	const save = (input: ReturnType<typeof reviewedImport>) => {
		const moved = grant.withConsent(() => importHandoff(taskScope, input, { home }));
		assert(moved?.status === "saved", "Expected a saved import under the active consent");
		return moved;
	};
	const open = (pin: string) => openHandoff(taskScope, { home, pin });
	return { fixture, home, taskScope, capture, save, open, repo: checkout.repoSlug };
}

async function recoveryFixture(kind: "clean" | "local" | "import") {
	const setup = await nativeImport("startup");
	const { fixture, home, taskScope, capture, save, repo } = setup;
	const { cwd, analyzer, launcher: entry, command } = fixture;
	const sibling = kind === "clean" ? undefined : fixture.seedCheckpoint();
	const baseline = await capture();
	if (!sibling) expect(baseline.dirty).toEqual([]);

	const authored = { task: "Review the made-up caller." };
	const checkpoint = { automatic: true, baseline, authored };
	const input = { sessionRef: "a".repeat(64), cursor: 0, checkpoint };
	const seed =
		kind === "import"
			? save(reviewedImport(repo, baseline, "unknown"))
			: saveHandoff(taskScope, input, { home });
	if (seed.status !== "saved" || !baseline.head) throw new Error("Missing fixture");
	const { pin, taskId } = seed;
	const body = `resume ${pin}`;
	const plan = kind === "import" ? "trial" : "premium";
	expect(command("stopped", body, plan)).toMatchObject({ status: "opened", pin, taskId });
	const actor = { ...authority, canOpen: !sibling };
	const requests: object[] = [];

	const runtime = { home, cwd, entry, viaLauncher: true, env: {}, client: "codex" };
	const analysis = { ...worktreeHookAnalysis, installedLocalAnalyzer: () => analyzer };
	const access = createHandoffMoveAccess({
		...runtime,
		analysis,
		readProjectEditProof,
		fetcher: async (_url, init) => {
			requests.push(JSON.parse(String(init?.body)));
			return Response.json(actor);
		},
	});
	const approveRecovery = vi.fn(async () => true);
	const operator = { approveRecovery, edit: vi.fn(), approve: vi.fn() };
	const recover = () => runHandoffMove({ operation: "recover", pin, access, operator });
	const task = { ...seed, body, plan, head: baseline.head };
	return { ...setup, task, sibling, actor, requests, approveRecovery, recover };
}

nativeTest.each(["tracked edit", "branch switch", "HEAD race"])(
	"protects a clean local recovery against %s",
	async (scenario) => {
		const { fixture, open, home, task, approveRecovery, recover } = await recoveryFixture("clean");
		const { head, pin } = task;
		const { command, git, write, prompt } = fixture;
		const before = open(pin);
		if (scenario === "tracked edit") {
			write("caller.ts", "export function seededCaller() { return 4; }\n");
			expect((await recover()).status).toBe("edits-mismatch");
			expect(approveRecovery).not.toHaveBeenCalled();
			expect(open(pin)).toEqual(before);
			return;
		}
		if (scenario === "branch switch") {
			const drafts = () =>
				readdirSync(memoryClientRoot(home)).filter((name) => name.startsWith("handoff-turn-v2-"));
			const count = drafts().length;
			git("switch", "-qc", "other-branch");
			prompt("other-chat", "Fix the parser.", "premium");
			expect(drafts().length).toBeGreaterThan(count);
			git("switch", "-q", "main");
		}
		const result = await recover();
		if (result.status !== "recovered") throw new Error(`Recovery failed: ${result.status}`);
		const next = open(result.pin);
		const resume = `resume ${result.pin}`;
		if (scenario === "HEAD race") {
			const receipt = command("new-chat", resume, "commit-after-analysis");
			expect(git("rev-parse", "HEAD")).not.toBe(head);
			expect(receipt.status).not.toBe("opened");
			expect(open(result.pin)).toEqual(next);
		} else {
			for (const client of clients) {
				for (const plan of ["trial", "premium"]) {
					expect(command("bare", "resume", plan, 42, client)).toEqual({
						status: "pin_required",
						pin: result.pin,
						command: `Pharaoh handoff ${resume}`,
					});
					expect(command("bare", resume, plan, 42, client, true)).toMatchObject({
						status: "opened",
						pin: result.pin,
						readOnly: true,
						evidence: { scope: "local", head },
					});
				}
			}
			expect(command("new-chat", resume, "premium").status).toBe("opened");
		}
	},
	30000,
);

nativeTest.each([true, false])(
	"guides only an eligible stopped writer recovery and saves the next native edit (import %s)",
	async (imported) => {
		const context = await recoveryFixture(imported ? "import" : "local");
		const { fixture, open, repo, sibling, requests, approveRecovery, recover } = context;
		const { taskId, pin, plan, body } = context.task;
		const { command, claude, write, cwd, lastTurn, git } = fixture;

		const denied = [
			["free", 42],
			[plan, 43],
		] as const;
		for (const [tier, actor] of denied) {
			const reply = JSON.stringify(command("denied", body, tier, actor));
			expect(reply).not.toContain("handoff recover");
			expect(reply).not.toContain("amber");
		}
		const loser = "contender";
		const blocked = command(loser, body, plan, 42, "claude-code");
		const deniedTurn = lastTurn();
		expect(blocked.message).toContain(`pharaoh-mcp handoff recover ${pin}`);
		if (imported) expect(Object.keys(blocked).sort()).toEqual(["message", "pin", "status"]);
		else expect(blocked.readOnly).toBe(true);

		expect((await recover()).status).toBe("unavailable");
		expect(approveRecovery).not.toHaveBeenCalled();
		context.actor.canOpen = true;
		approveRecovery.mockImplementationOnce(async () => {
			if (imported) git("add", "target.ts");
			else write("extra.ts", "// Made-up change");
			return true;
		});
		expect((await recover()).status).toBe(imported ? "edits-mismatch" : "recovery-stale");
		if (imported) git("restore", "--staged", "target.ts");
		else rmSync(join(cwd, "extra.ts"));
		const result = await recover();
		expect(requests).toEqual(Array(5).fill({ repo }));
		if (result.status !== "recovered") throw new Error(`Recovery failed: ${result.status}`);

		const event = { hook_event_name: "UserPromptSubmit", session_id: loser, prompt_id: deniedTurn };
		const redelivery = { ...event, prompt: `Pharaoh handoff ${body}` };
		const replay = () => JSON.parse(claude(redelivery, plan).context);
		expect(replay().status).not.toBe("opened");
		const resume = `resume ${result.pin}`;
		expect(command("stopped", resume, plan).status).not.toBe("opened");

		const opened = command(loser, resume, plan, 42, "claude-code");
		expect(opened).toMatchObject({ status: "opened", taskId, pin: result.pin });
		const call = claudeEdit(join(cwd, "target.ts"), "next-edit", "return 2", "return 7");
		const edit = { session_id: loser, prompt_id: lastTurn(), ...call };
		claude({ ...edit, hook_event_name: "PreToolUse" }, plan);
		write("target.ts", "export function target() { return 7; }\n");
		const next = JSON.parse(claude(completedEdit(edit), plan).context);
		expect(next.status).toBe("saved");
		expect(open(next.pin)).toMatchObject({ taskId, currentPin: next.pin });
		expect(next.pin).not.toBe(result.pin);
		expect(open(sibling.pin)).toMatchObject({ taskId: sibling.taskId, currentPin: sibling.pin });
		expect(replay().status).not.toBe("opened");
	},
	30000,
);

nativeTest(
	"delivers the reviewed import in both native clients and advances only its claimed task",
	async () => {
		const { fixture, home, taskScope, capture, save, open, repo } = await nativeImport("sender");
		const { analyzer, cwd, headA, git, write, resumePin } = fixture;
		const { command, claude, lastTurn, seedCheckpoint, commitCaller } = fixture;
		const source = join(home, "made-up-source");
		git("clone", "-q", cwd, source);
		const remote = "https://github.com/example/handoff-fixture.git";
		git("-C", source, "remote", "set-url", "origin", remote);
		writeFileSync(join(source, "sample.json"), '{"color":"amber"}');
		const otherCheckout = resolveLocalCheckout(source, analyzer.reader);
		if (otherCheckout.kind !== "checkout") throw new Error("Missing fixture source");
		const sourceBaseline = await capture(otherCheckout.checkout);
		const baseline = await capture();
		expect(sourceBaseline.worktreeId).not.toBe(baseline.worktreeId);
		expect(sourceBaseline.head).toBe(headA);
		const state = savedWorkState(sourceBaseline);
		expect(state).toBe("none-observed-in-inspected-files");
		const input = reviewedImport(repo, baseline, state);
		const moved = save(input);
		const requested = command("new-chat", "resume", "premium");
		expect(requested).toMatchObject({ status: "pin_required", pin: moved.pin });
		expect(JSON.stringify(requested)).not.toContain(input.brief.reason);
		const first = seedCheckpoint();
		expect(first).toMatchObject({ status: "saved", pin: expect.any(String) });
		const brief = { ...input.brief, salt: newPortableSalt() };
		const independent = { ...input, brief, digest: briefDigest(brief) };
		for (const client of ["codex", "claude-code"]) {
			const selected = client === "claude-code" ? moved : save(independent);
			assert(selected?.status === "saved");
			const result = resumePin(`new-${client}`, selected.pin, "premium", client);
			const { salt, ...approved } = input.brief;
			expect(JSON.parse(result)).toMatchObject({
				status: "opened",
				pin: selected.pin,
				taskId: selected.taskId,
				imported: approved,
				commitComparison: "match",
				destinationHead: headA,
				sourceWorkWarning: expect.stringMatching(/inspected files/i),
			});
			expect(result).not.toContain(salt);
			expect(result).not.toContain(task.task);
			if (client === "codex") {
				const done = command("new-codex", `done ${selected.pin}`);
				expect(command("new-codex", copyUpgrade(done))).toEqual({ status: "finished" });
			}
		}
		const headB = commitCaller();
		const resumed = command("new-claude-code", `resume ${moved.pin}`, "premium", 42, "claude-code");
		expect(resumed).toMatchObject({
			status: "opened",
			commitComparison: "different-head",
			destinationHead: headB,
		});
		const path = join(cwd, "target.ts");
		const editImport = {
			session_id: "new-claude-code",
			prompt_id: lastTurn(),
			...claudeEdit(path, "imported-edit", "return 2", "return 12"),
		};
		claude({ ...editImport, hook_event_name: "PreToolUse" }, "premium");
		write("target.ts", "export function target() { return 12; }\n");
		const post = completedEdit(editImport);
		const advanced = JSON.parse(claude(post, "premium").context);
		expect(advanced.status).toBe("saved");
		expect(advanced.pin).not.toBe(moved.pin);
		expect(open(advanced.pin)).toMatchObject({
			taskId: moved.taskId,
			checkpoint: {
				imported: { reason: input.brief.reason, localEdits: state },
				baseline: { head: headB },
			},
		});
		expect(open(first.pin)).toMatchObject({
			taskId: first.taskId,
			checkpoint: { baseline: { head: headA } },
		});
		expect(command("old-pin", `resume ${moved.pin}`, "premium")).toEqual(retry);
		expect(command("retire-import", `done ${advanced.pin}`)).toEqual({ status: "stale" });
		for (const _attempt of [1, 2]) {
			expect(command("new-claude-code", `done ${advanced.pin}`, "free", 42, "claude-code")).toEqual(
				{ status: "finished" },
			);
		}
		expect(command("retire-import", `withdraw ${advanced.pin}`)).toEqual({ status: "stale" });
		expect(
			command("new-claude-code", `withdraw ${advanced.pin}`, "free", 42, "claude-code"),
		).toEqual({ status: "retired" });
		expect(describeHandoff(taskScope, { home })).toMatchObject({
			count: 1,
			pin: first.pin,
		});
	},
	55_000,
);

nativeTest(
	"resumes an exact authored checkpoint after the sender exits",
	() => {
		const home = temporaryHome();
		const fixture = nativeFixture(home);
		const { analyzer, headA, git, write, transcript } = fixture;
		const { prompt, command, event, lastTurn, seedCheckpoint, commitCaller } = fixture;
		expect(JSON.parse(prompt("sender", "Pharaoh handoff consent").context)).toEqual(noticeRequired);
		expect(prompt("sender", "Pharaoh handoff setup")).toMatchObject({
			context: expect.stringContaining("Pharaoh handoff consent"),
			authorityRequests: 0,
		});
		expect(prompt("sender", "Pharaoh handoff consent").context).toBe('{"status":"enabled"}');
		expect(prompt("sender", "Pharaoh handoff setup", "authority-unavailable")).toEqual({
			context: JSON.stringify(retry),
			authorityRequests: 1,
		});
		expect(prompt("sender", "Pharaoh handoff setup")).toEqual({
			context: '{"status":"enabled"}',
			authorityRequests: 1,
		});
		const first = seedCheckpoint();
		const headB = commitCaller();
		const edit = {
			hook_event_name: "PostToolUse",
			session_id: "sender",
			turn_id: lastTurn(),
			tool_use_id: "edit-one",
			tool_name: "apply_patch",
			tool_input: { command: "*** Begin Patch\n*** Update File: target.ts\n*** End Patch" },
			tool_response: "Success. Updated the following files:\nM target.ts",
		};
		event({ ...edit, hook_event_name: "PreToolUse", tool_response: undefined });
		write("target.ts", "export function target() { return 3; }\n");
		const editStarted = Date.now();
		const refreshed = JSON.parse(event(edit).context);
		const editFinished = Date.now();
		expect(refreshed).toMatchObject({ status: "saved", pin: expect.any(String) });
		expect(refreshed.pin).not.toBe(first.pin);
		expect(event(edit).context).toBe("");
		expect(event({ ...edit, tool_use_id: "no-op" }).context).toContain(
			"can't confirm what changed",
		);
		event({ hook_event_name: "Stop", session_id: "sender", turn_id: lastTurn() });
		write("target.ts", "export function target() { return 4; }\n");
		expect(event({ ...edit, tool_use_id: "late" }).context).toBe("");
		for (const plan of ["free", "expired-trial"])
			expect(command("locked", "resume", plan)).toEqual({
				status: "locked",
				count: 1,
				pin: refreshed.pin,
				message: `${proSetup} With Pro or an active trial, send Pharaoh handoff resume ${refreshed.pin} here.`,
			});
		expect(command("refused", "resume", "revoked")).toEqual(denied);
		expect(command("refused", "resume", "premium", 43)).toEqual(retry);

		for (const mode of [
			"changed-during-analysis",
			"changed-after-analysis",
			"new-head-after-analysis",
		]) {
			const refusal = prompt("racing-receiver", "Pharaoh handoff resume", mode);
			if (mode === "changed-after-analysis") git("switch", "-q", "main");
			if (mode === "new-head-after-analysis") {
				const rival = command("locked", "resume");
				expect(rival.pin).not.toBe(refreshed.pin);
				const withdraw = command("locked", `withdraw ${rival.pin}`);
				expect(command("locked", copyUpgrade(withdraw))).toEqual({ status: "retired" });
			}
			expect(JSON.parse(refusal.context), mode).toEqual(retry);
		}
		const trial = command("trial-reader", "resume", "trial", 42, "codex", true);
		expect(trial).toMatchObject({
			status: "opened",
			...task,
			pin: refreshed.pin,
		});
		const resumeStarted = Date.now();
		const received = prompt("receiver", "Pharaoh handoff resume", "premium");
		expect(received.authorityRequests).toBe(2);
		const opened = JSON.parse(received.context);
		expect(opened).toMatchObject({
			status: "opened",
			...task,
			pin: refreshed.pin,
			baseline: { head: headB, branch: "main", gaps: [], capturedAt: expect.any(String) },
			evidence: {
				baselineHead: headB,
				changedFunctions: ["target.ts:target"],
				callers: [
					{
						name: "seededCaller",
						file: "caller.ts",
						...(analyzer.oneHopCallersV1 && { callLines: [2] }),
					},
				],
				scope: "local",
			},
		});
		expect(Date.parse(opened.baseline.capturedAt)).toBeGreaterThanOrEqual(editStarted);
		expect(Date.parse(opened.baseline.capturedAt)).toBeLessThanOrEqual(editFinished);
		if (received.callerSnapshotTime == null) {
			expect(opened.evidence).toMatchObject({
				capturedAt: null,
				coverage: "incomplete",
				gaps: ["caller-snapshot-time-unavailable"],
			});
		} else {
			expect(opened.evidence).toMatchObject({
				capturedAt: new Date(received.callerSnapshotTime).toISOString(),
				coverage: "complete",
				gaps: [],
			});
			expect(received.callerSnapshotTime).toBeGreaterThanOrEqual(resumeStarted);
			expect(received.callerSnapshotTime).toBeLessThanOrEqual(Date.now());
		}
		if (!analyzer.oneHopCallersV1)
			expect(opened.evidence.callers[0]).not.toHaveProperty("callLines");
		const pinned = command(
			"claude-receiver",
			`resume ${first.pin}`,
			"fixture-timestamp-analysis",
			42,
			"claude-code",
		);
		expect(pinned).toMatchObject({
			status: "opened",
			pin: first.pin,
			baseline: { head: headA },
			evidence: { scope: "local", capturedAt: "2030-01-01T00:00:00.000Z" },
		});
		expect(Date.parse(pinned.baseline.capturedAt)).toBeLessThan(editStarted);
		prompt("receiver", "Continue the made-up task.");
		const compact = { session_id: "receiver", turn_id: lastTurn(), trigger: "auto" };
		event({ ...compact, hook_event_name: "PreCompact" });
		event({ ...compact, hook_event_name: "PostCompact" });
		const afterCompact = command("locked", "resume");
		expect(afterCompact).toMatchObject({ status: "locked", count: 1 });
		expect(afterCompact.pin).not.toBe(refreshed.pin);
		expect(event({ ...compact, hook_event_name: "StopFailure" }, "revoked").authorityRequests).toBe(
			0,
		);
		expect(command("locked", "resume").pin).toBe(afterCompact.pin);
		const sender = transcript("claude-sender", "compact-turn");
		const checkpointPrompt = { prompt: `Pharaoh handoff ${checkpoint}` };
		const other = JSON.parse(sender.send("UserPromptSubmit", checkpointPrompt).context);
		const summary = "Made-up compaction text stays in the local revision.";
		sender.append({ type: "summary" });
		sender.send("PostCompact", { trigger: "auto", compact_summary: summary });
		const compacted = prompt("compacted", "Pharaoh handoff resume", "premium").context;
		expect(JSON.parse(compacted)).toMatchObject({
			status: "opened",
			taskId: other.taskId,
			transcript: { captured: true, compacted: true, gaps: ["card-evidence-unavailable"] },
		});
		expect(compacted).not.toContain(summary);
		expect(sender.send("StopFailure", {}, "revoked").authorityRequests).toBe(0);
		const retired = command("compacted", `withdraw ${other.taskId}`);
		expect(retired.status).toBe("retired");
		expect(command("locked", `resume ${JSON.parse(compacted).pin}`)).toEqual({
			status: "retired",
			count: 1,
		});
	},
	55_000,
);

nativeTest(
	"retains automatic edits through compaction, quota recovery and card changes",
	() => {
		const home = temporaryHome();
		const fixture = nativeFixture(home);
		const { cwd, write, event, command, resumePin } = fixture;
		const { claude, transcript, latestClaudePin, claudeSettings, installedClaude } = fixture;
		write("target.ts", "export function target() { return 4; }\n");
		const ordinary = transcript("claude-ordinary", "claude-edit-turn");
		const { path: automaticLog, append: appendRow } = ordinary;
		const claudePrompt = "Can you fix the made-up target behavior?";
		ordinary.send("UserPromptSubmit", { prompt: claudePrompt });
		const editByClaude = {
			...ordinary.turn,
			...claudeEdit(join(cwd, "target.ts"), "claude-edit", "return 4", "return 5"),
		};
		claude({ ...editByClaude, hook_event_name: "PreToolUse" });
		write("target.ts", "export function target() { return 5; }\n");
		const claudePost = completedEdit(editByClaude);
		const content = "Synthetic edit output stays local.";
		const output = { type: "tool_result", tool_use_id: "claude-edit", content };
		appendRow({ type: "user", message: { content: [output] } });
		for (const ignored of [
			{ agent_id: "fixture-subagent" },
			{ permission_mode: "plan" },
			{ prompt_id: "another-prompt" },
		])
			expect(claude({ ...claudePost, ...ignored }).context).toBe("");
		const automatic = claude(claudePost).context;
		expect(automatic).toMatch(/"status":"saved","pin":"[\w-]+"/);
		const compactAutomatically = (trigger: string, compact_summary?: string) =>
			ordinary.send("PostCompact", { trigger, compact_summary });
		appendRow({ type: "summary", summary: "Synthetic A transcript row." });
		compactAutomatically("auto", "Synthetic summary A stays local.");
		const revisionA = latestClaudePin();
		expect(revisionA).not.toBe(JSON.parse(automatic).pin);
		const priorLog = readFileSync(automaticLog);
		appendRow({ type: "summary", summary: "Synthetic B transcript row." });
		compactAutomatically("manual", "Synthetic summary B stays local.");
		const revisionB = latestClaudePin();
		expect(revisionB).not.toBe(revisionA);
		const newerLog = readFileSync(automaticLog);
		writeFileSync(automaticLog, priorLog);
		compactAutomatically("auto", "Synthetic stale transcript summary.");
		expect(latestClaudePin()).toBe(revisionB);
		writeFileSync(automaticLog, newerLog);
		appendRow({ type: "summary" });
		compactAutomatically("auto");
		const missingSummary = latestClaudePin();
		expect(missingSummary).not.toBe(revisionB);
		ordinary.send("StopFailure", { error: "rate_limit" });
		const fromClaude = command("fresh-codex-after-claude", "resume", "premium");
		expect(fromClaude).toMatchObject({
			status: "opened",
			pin: missingSummary,
			task: claudePrompt,
			observedChanges: [{ path: "target.ts", change: "modified" }],
			nextActionSource: "inferred",
			transcript: {
				captured: true,
				compacted: true,
				gaps: expect.arrayContaining([
					"compaction-summary-unavailable",
					"card-evidence-unavailable",
				]),
			},
		});
		for (const [pin, trigger] of [
			[revisionA, "auto"],
			[revisionB, "manual"],
		]) {
			const context = resumePin("fresh-codex-pinned", pin);
			expect(JSON.parse(context)).toMatchObject({
				status: "opened",
				pin,
				task: claudePrompt,
				baseline: fromClaude.baseline,
				transcript: { captured: true, compacted: true, compactionTrigger: trigger },
			});
			expect(context).not.toContain("Synthetic");
		}
		const quotaPrompt = "We need to update the made-up fallback.";
		const quotaTurn = { session_id: "claude-quota", prompt_id: "quota-turn" };
		const quotaEdit = { ...editByClaude, ...quotaTurn, tool_use_id: "quota-edit" };
		claude({ ...quotaTurn, hook_event_name: "UserPromptSubmit", prompt: quotaPrompt });
		claude({ ...quotaEdit, hook_event_name: "PreToolUse" });
		write("target.ts", "export function target() { return 6; }\n");
		const now = Math.floor(Date.now() / 1000);
		const usage = {
			session_id: quotaTurn.session_id,
			rate_limits: { five_hour: { used_percentage: 97, resets_at: now + 1800 } },
		};
		const statusLine = (status: Record<string, unknown>) =>
			event(status, "free", 42, "claude-code", true);
		statusLine(usage);
		expect(latestClaudePin()).toBe(missingSummary);
		const quotaPost = { ...claudePost, ...quotaTurn, tool_use_id: "quota-edit" };
		const askOnce = askEveryTime(home);
		expect(claude(quotaPost, "confirmation-unavailable")).toMatchObject({
			context: expect.stringContaining("didn't save this edit"),
			authorityRequests: 3,
		});
		askOnce();
		statusLine({ ...usage, session_id: "claude-quota-other" });
		statusLine({ ...usage, prompt_id: "different-quota-turn" });
		statusLine({ ...usage, prompt_id: { invalid: true } });
		statusLine({
			...usage,
			rate_limits: { five_hour: { used_percentage: 99, resets_at: now - 1 } },
		});
		statusLine({ ...usage, rate_limits: undefined });
		expect(latestClaudePin()).toBe(missingSummary);
		const overridden = JSON.parse(installedClaude);
		overridden.statusLine.command = "printf 'other status line'";
		writeFileSync(claudeSettings, JSON.stringify(overridden));
		expect(statusLine(usage)).toMatchObject({ context: "", authorityRequests: 0 });
		expect(latestClaudePin()).toBe(missingSummary);
		writeFileSync(claudeSettings, installedClaude);
		expect(statusLine(usage).context).toBe("");
		const quotaPin = latestClaudePin();
		expect(quotaPin).not.toBe(missingSummary);
		statusLine(usage);
		expect(claude(quotaPost).context).toBe("");
		expect(latestClaudePin()).toBe(quotaPin);
		expect(command("fresh-quota-codex", "resume", "premium")).toMatchObject({
			status: "opened",
			pin: quotaPin,
			task: quotaPrompt,
			observedChanges: [{ path: "target.ts", change: "modified" }],
		});
		for (const client of ["codex", "claude-code"] as const) {
			const startup = event(
				{ hook_event_name: "SessionStart", session_id: `notice-${client}` },
				"free",
				42,
				client,
			);
			expect(startup).toMatchObject({
				authorityRequests: 0,
				systemMessage: expect.stringContaining("Pharaoh handoff resume"),
			});
			expect(startup.systemMessage).not.toContain("Pharaoh handoff setup");
		}
		const label = "Made-up card for the target function";
		const cardA = command("fresh-quota-codex", `suggest-card ${quotaPin}\n${label}`, "premium");
		expect(cardA).toMatchObject({
			status: "saved",
			cardId: expect.any(String),
			pin: expect.any(String),
		});
		const unrelated = command("unrelated-author", checkpoint, "premium");
		const outside = command(
			"unrelated-author",
			`suggest-card ${unrelated.pin}\nUnrelated fixture card`,
			"premium",
		);
		expect(outside.status).toBe("saved");
		const cardB = command(
			"fresh-quota-codex",
			`withdraw-card ${cardA.pin}\n${cardA.cardId}`,
			"premium",
		);
		expect(cardB).toMatchObject({ status: "saved", taskId: cardA.taskId, cardId: cardA.cardId });
		for (const plan of ["premium", "trial"]) {
			for (const [pin, state] of [
				[cardA.pin, "suggested"],
				[cardB.pin, "withdrawn"],
			]) {
				const revision = command("card-reader", `resume ${pin}`, plan);
				expect(revision).toMatchObject({
					status: "opened",
					taskId: cardA.taskId,
					cards: [{ id: cardA.cardId, state, label }],
				});
				expect(revision.cards).toHaveLength(1);
				expect(revision.transcript.gaps).not.toContain("card-evidence-unavailable");
			}
		}
		const cardLock = resumePin("card-lock", cardB.pin, "free");
		expect(JSON.parse(cardLock)).toMatchObject({ status: "locked", pin: cardB.pin });
		expect(cardLock).not.toContain(label);
		expect(cardLock).not.toContain(cardA.cardId);
	},
	55_000,
);

nativeTest(
	"preserves native card receipts during inspection and checks access again after an epoch change",
	() => {
		const home = temporaryHome();
		const { transcript, command, latestClaudePin, resumePin, git, advanceAccessEpoch, prompt } =
			nativeFixture(home);
		prompt("sender", "Pharaoh handoff setup");
		expect(command("sender", "consent")).toEqual({ status: "enabled" });
		const checkpointPrompt = { prompt: `Pharaoh handoff ${checkpoint}` };
		const native = transcript("claude-native-cards", "native-card-turn");
		const { taskTool, createNative } = native;
		const taskPost = ({ id, name }: { id: string; name: string }, overrides = {}) =>
			native.send("PostToolUse", { tool_name: name, tool_use_id: id, ...overrides }, "premium");
		const preAdmission = createNative("task-outside", "77", "Outside the admitted parent");
		const nativeParent = JSON.parse(
			native.send("UserPromptSubmit", checkpointPrompt, "premium").context,
		);
		expect(nativeParent.status).toBe("saved");
		taskPost(preAdmission);
		expect(latestClaudePin()).toBe(nativeParent.pin);
		const subject = "Run the made-up native check";
		const blocker = "Wait for the made-up fixture";
		const created = createNative("task-child", "1", subject);
		taskPost(created, { prompt_id: "outside-the-native-turn" });
		taskPost(created, { agent_id: "native-child" });
		expect(latestClaudePin()).toBe(nativeParent.pin);
		taskPost(created);
		taskPost(createNative("task-blocking-child", "2", blocker));
		const changeStatus = (id: string, from: string, to: string, isError = false) =>
			taskTool(
				id,
				"TaskUpdate",
				{ taskId: "1", status: to },
				{ taskId: "1", success: true, updatedFields: ["status"], statusChange: { from, to } },
				isError,
			);
		taskPost(changeStatus("task-failed", "pending", "in_progress", true));
		const beforeStart = command("native-card-reader", `resume ${latestClaudePin()}`, "premium");
		expect(beforeStart.cards).toEqual(
			expect.arrayContaining([expect.objectContaining({ label: subject, state: "suggested" })]),
		);
		expect(beforeStart.transcript.gaps).toContain("card-evidence-pair-unavailable");
		const started = changeStatus("task-start", "pending", "in_progress");
		taskPost(started);
		const nativeA = latestClaudePin();
		const blocked = taskTool(
			"task-block",
			"TaskUpdate",
			{ taskId: "1", addBlockedBy: ["2", "77"] },
			{
				taskId: "1",
				success: true,
				updatedFields: ["blockedBy"],
			},
		);
		taskPost(blocked);
		const nativeB = latestClaudePin();
		expect(nativeB).not.toBe(nativeA);
		for (const [pin, state, positions] of [
			[nativeA, "started", started],
			[nativeB, "blocked", blocked],
		] as const) {
			const response = resumePin("native-card-reader", pin);
			expect(JSON.parse(response)).toMatchObject({
				status: "opened",
				taskId: nativeParent.taskId,
				pin,
				cards: [
					{
						label: subject,
						state,
						evidence: {
							source: "claude-task",
							toolPosition: positions.toolPosition,
							resultPosition: positions.resultPosition,
						},
					},
					{ label: blocker, state: "suggested" },
				],
			});
			expect(response).not.toMatch(
				/Outside the admitted parent|Private native task|task-start|task-block/,
			);
		}
		const nativeLock = resumePin("native-card-lock", nativeB, "free");
		expect(JSON.parse(nativeLock)).toMatchObject({ status: "locked", pin: nativeB });
		expect(nativeLock).not.toMatch(/cards|resultPosition|native check/);
		taskPost(changeStatus("task-withdraw", "in_progress", "deleted"));
		expect(command("native-card-reader", `resume ${latestClaudePin()}`, "premium")).toMatchObject({
			status: "opened",
			taskId: nativeParent.taskId,
			cards: [
				{ label: subject, state: "withdrawn" },
				{ label: blocker, state: "suggested" },
			],
		});

		for (const name of ["feature/fix+docs", "bugfix/user@host"]) {
			git("switch", "-qc", name);
			const branchCheckpoint = command("branch-author", checkpoint);
			expect(branchCheckpoint.status).toBe("saved");
			expect(command("branch-reader", "resume", "premium")).toMatchObject({
				status: "opened",
				pin: branchCheckpoint.pin,
				baseline: { branch: name },
			});
		}
		git("switch", "-q", "main");
		advanceAccessEpoch();
		const reset = (body: string, plan = "premium", actor = 42) =>
			prompt("epoch-recovery", `Pharaoh handoff ${body}`, plan, actor).context;
		expect(reset(`resume ${nativeParent.pin}`)).toBe(JSON.stringify(retry));
		const notice = reset("setup");
		expect(notice).toContain("Pharaoh handoff consent");
		expect(notice).not.toContain(nativeParent.pin);
		expect(JSON.parse(reset("consent", "premium", 43))).toEqual(noticeRequired);
		expect(reset("consent", "authority-unavailable")).toBe(JSON.stringify(retry));
		expect(reset("consent")).toBe('{"status":"enabled"}');
		const missing = { ...guidance(/original checkout/, "missing"), count: 0 };
		expect(JSON.parse(reset(`resume ${nativeParent.pin}`))).toEqual(missing);
		expect(JSON.parse(reset("resume", "trial"))).toEqual(missing);
		const recovered = JSON.parse(reset(`checkpoint\n${JSON.stringify(task)}`));
		expect(recovered.status).toBe("saved");
		expect(JSON.parse(reset(`resume ${recovered.pin}`))).toMatchObject({
			status: "opened",
			pin: recovered.pin,
			...task,
		});
		const settingsPath = join(home, ".codex", "hooks.json");
		const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
		delete settings.hooks.PostToolUse;
		writeFileSync(settingsPath, JSON.stringify(settings));
		expect(prompt("unverified", "Pharaoh handoff resume", "premium")).toEqual({
			context: JSON.stringify(retry),
			authorityRequests: 0,
		});
	},
	55_000,
);

nativeTest(
	"keeps automatic edits current across card updates and compaction with independently settled native receipts",
	() => {
		const home = temporaryHome();
		const { cwd, write, prompt, command, transcript, latestClaudePin } = nativeFixture(home);
		prompt("sender", "Pharaoh handoff setup");
		expect(command("sender", "consent")).toEqual({ status: "enabled" });
		const native = transcript("claude-native-cards", "native-card-turn");
		const subject = "Run the made-up native check";
		for (const boundary of ["TaskCreate", "PostCompact"]) {
			const send = (name: string, fields: object) =>
				native.send(name, { prompt_id: `automatic-${boundary}`, ...fields }).context;
			const beginEdit = (id: string, name: string) => {
				const file_path = join(cwd, name);
				const new_string = `export function fixture() { return "${id}"; }\n`;
				const edit = claudeEdit(file_path, id, readFileSync(file_path, "utf8"), new_string);
				send("PreToolUse", edit);
				return () => {
					write(name, new_string);
					native.append({
						type: "user",
						message: { content: [{ type: "tool_result", tool_use_id: id }] },
					});
					return send("PostToolUse", { ...edit, tool_response: { filePath: file_path } });
				};
			};
			const objective = `Fix the made-up update after ${boundary}.`;
			send("UserPromptSubmit", { prompt: objective });
			const firstSave = JSON.parse(beginEdit(`${boundary}-first`, "target.ts")());
			expect(firstSave.status).toBe("saved");
			const late = beginEdit(`${boundary}-late`, "target.ts");
			if (boundary === "TaskCreate") {
				const card = native.createNative("automatic-card", "8", subject);
				send("PostToolUse", { tool_name: card.name, tool_use_id: card.id });
			} else {
				native.append({ type: "summary" });
				send("PostCompact", { trigger: "auto", compact_summary: "Made-up compact summary." });
			}
			const afterBoundary = latestClaudePin();
			expect(afterBoundary).not.toBe(firstSave.pin);
			const completed = JSON.parse(late());
			expect(completed.status).toBe("saved");
			expect(completed.pin).not.toBe(afterBoundary);
			expect(latestClaudePin()).toBe(completed.pin);
			const next = beginEdit(`${boundary}-next`, "caller.ts")();
			const saved = JSON.parse(next);
			expect(saved.status).toBe("saved");
			expect(saved.pin).not.toBe(afterBoundary);
			const resume = command(`fresh-${boundary}`, "resume", "premium");
			expect(resume, boundary).toMatchObject({
				status: "opened",
				task: objective,
				pin: saved.pin,
				observedChanges: [
					{ path: "caller.ts", change: "modified" },
					{ path: "target.ts", change: "modified" },
				],
				...(boundary === "TaskCreate"
					? { cards: [{ label: subject, state: "suggested" }] }
					: { transcript: { compacted: true } }),
			});
		}
	},
	55_000,
);

nativeTest(
	"keeps a first import unclaimed when receiver draft installation or confirmation fails",
	async () => {
		const { fixture, home, capture, save, repo, open } = await nativeImport("setup-session");
		const input = reviewedImport(repo, await capture(), "unknown");
		const moved = save(input);
		const read = () => open(moved.pin);
		const resume = (session: string, plan?: string) =>
			JSON.parse(fixture.resumePin(session, moved.pin, plan));
		const original = read();
		const lock = join(memoryClientRoot(home), "handoff-drafts.lock");
		mkdirSync(lock, { mode: 0o700 });
		try {
			expect(resume("failed-install").status).toBe("unavailable");
		} finally {
			rmSync(lock, { recursive: true });
		}
		expect(read()).toEqual(original);
		for (const plan of ["superseded-analysis", "expired-analysis", "changed-during-analysis"]) {
			expect(resume("unconfirmed", plan).status).toBe("unavailable");
			expect(read()).toEqual(original);
		}
		expect(resume("different-receiver")).toMatchObject({
			status: "opened",
			taskId: moved.taskId,
			pin: moved.pin,
			imported: { objective: input.brief.objective },
		});
		expect(read()).toMatchObject({
			writerRef: expect.any(String),
		});
	},
	20_000,
);

it("saves both native posts when the second file lands during the first file's evidence capture", async () => {
	const { options, turn, baseline, catalog, edit } = guardFixture();
	await turn(options.binding.sessionRef, fixtureObjective);
	const paused = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const capture = vi
		.fn(async () => baseline)
		.mockImplementationOnce(async () => {
			paused.resolve();
			await proceed.promise;
			return baseline;
		});
	const parent = edit("seed.ts");
	const left = edit("first.ts", undefined, undefined, capture);
	const right = edit("second.ts");
	await parent.pre(parent.success);
	expect(await parent.post()).toContain('"status":"saved"');
	await left.pre(left.success);
	await right.pre(right.success);
	const first = left.post();
	await paused.promise;
	try {
		expect(await right.post()).toContain('"status":"saved"');
	} finally {
		proceed.resolve();
	}
	expect(await first).toContain('"status":"saved"');
	const { reservations, tasks } = catalog();
	expect(reservations).toHaveLength(0);
	expect(tasks).toHaveLength(1);
	expect(tasks[0].revisions).toHaveLength(3);
});

it("guards task disclosure and destructive confirmation across entitlement and consent changes", async () => {
	const { move, prompt, protect, requests, baseline, identity } = guardFixture();
	const access = await handoffMoveConsent(move);
	assert.isDefined(access);
	const free = { ...authority, canOpen: false };
	expect(await handoffMoveConsent({ ...move, authority: free })).toBeUndefined();
	const task = importHandoff(
		access.taskScope,
		reviewedImport(move.checkout.repoSlug, baseline, "unknown"),
		{ home: move.home },
	);
	if (task.status !== "saved") throw new Error("Expected private import");
	const catalog = join(
		memoryClientRoot(move.home),
		"handoff-v1",
		access.taskScope.localInstallation + ".json",
	);
	const initial = readFileSync(catalog, "utf8");
	const list = async () => JSON.parse(await prompt("tasks"));
	const page = await list();
	expect(page.tasks[0].sourceClient).toBeUndefined();
	expect(
		JSON.parse(await prompt("tasks select --version " + page.version + " -- " + task.pin)).tasks[0]
			.command,
	).toBe("Pharaoh handoff resume " + task.pin);
	expect(readFileSync(catalog, "utf8")).toBe(initial);
	expect(JSON.parse(initial).tasks[0].writer).toBeUndefined();
	protect.mockReturnValueOnce(false);
	expect((await list()).status).toBe("unavailable");
	requests.mockResolvedValueOnce(authority).mockResolvedValueOnce(free);
	expect((await list()).tasks).toBeUndefined();
	requests
		.mockImplementationOnce(async () => authority)
		.mockImplementationOnce(async () => {
			identity.head = "d".repeat(40);
			return authority;
		});
	expect((await list()).status).toBe("unavailable");
	identity.head = baseline.head;
	const remove = "tasks delete --version " + page.version;
	const preview = JSON.parse(await prompt(remove + " -- " + task.pin));
	expect(preview.status).toBe("confirm");
	await prompt("off");
	await prompt("setup");
	await prompt("consent");
	const reply = await prompt(copyUpgrade(preview), randomUUID());
	expect(JSON.parse(reply).status).toBe("stale");
	expect(readFileSync(catalog, "utf8")).toBe(initial);
});

it("uses an explicit checkpoint after the previous automatic grant expires", async () => {
	const { options, turn, baseline } = guardFixture();
	const sessionRef = options.binding.sessionRef;
	await turn(sessionRef, fixtureObjective);
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(options.expiresAt + 1);
		const analysis = { ...options.analysis, captureHandoffEvidence: async () => baseline };
		const expired = await runHandoff(
			{
				hook_event_name: "PostToolUse",
				tool_name: "apply_patch",
				tool_use_id: "expired-call",
				tool_response: { success: true },
			},
			{ ...options, analysis, automaticEdit: true, eligibleCheckpoint: true },
		);
		expect(expired).toBeUndefined();
		const fresh = {
			...options,
			analysis,
			turnRef: "new-turn",
			nativeTurn: "new-turn",
			epoch: "new-epoch",
			expiresAt: Date.now() + 60_000,
		};
		const reply = await runHandoff(
			{ hook_event_name: "UserPromptSubmit", prompt: "Pharaoh handoff " + checkpoint },
			fresh,
		);
		expect(JSON.parse(reply ?? "null")).toMatchObject({ status: "saved" });
	} finally {
		vi.useRealTimers();
	}
});

async function savedCatalogFixture(server = origin) {
	const fixture = guardFixture(server);
	const { prompt, turn, options, edit } = fixture;
	await turn(options.binding.sessionRef, fixtureObjective);
	const save = async (file: string) => {
		const work = edit(file);
		await work.pre();
		const task = JSON.parse((await work.post()) ?? "null");
		expect(task.status).toBe("saved");
		return task.pin as string;
	};
	const ask = async (command: string) => JSON.parse(await prompt(command, randomUUID()));
	return { ...fixture, save, ask, pin: await save("parcel.ts") };
}

it("omits only the exact migration pair from successful plain native lists", async () => {
	const { ask } = await savedCatalogFixture();
	const page = { status: "ok", canOpen: false, counts: { ...emptyCounts, ready: 1 } } as const;
	const run = vi.spyOn(handoffTasks, "runHandoffTasks");
	try {
		for (const result of [
			{ ...page, ...migration, status: "unavailable" },
			{ ...page, ...migration, message: "Another compatibility warning." },
			{ ...page, message: migration.message },
		] as const) {
			run.mockResolvedValueOnce(result);
			expect(await ask("tasks")).toEqual(result);
		}
		const readable = { ...page, canOpen: true, nextCursor: "c".repeat(32), tasks: [] };
		run.mockResolvedValueOnce({ ...readable, ...migration });
		expect(await ask("tasks list")).toEqual(readable);
		expect(run).toHaveBeenCalledTimes(4);
	} finally {
		run.mockRestore();
	}
});

it("makes archived withdrawal irreversible through the native prompt", async () => {
	const { ask, save, pin: prior, catalog } = await savedCatalogFixture();
	const pin = await save("shipment.ts");
	const change = async (action: string) =>
		ask(`tasks ${action} --version ${(await ask("tasks")).version} -- ${pin}`);
	expect((await ask(copyUpgrade(await change("archive")))).counts.archived).toBe(1);
	expect((await ask("withdraw " + prior)).status).toBe("stale");
	expect((await ask("withdraw " + catalog().tasks[0].id)).status).toBe("retired");
	expect((await change("restore")).status).toBe("stale");
	expect((await ask("resume " + pin)).status).toBe("retired");
	expect(catalog().tasks[0].revisions).toEqual([{ pin }, { pin: prior }]);
});

it("follows a provider-bound cursor through the native task prompt", async () => {
	const { ask, baseline, options, pin, turn } = await savedCatalogFixture();
	options.analysis.captureHandoffEvidence = async () => baseline;
	for (let i = 1; i <= 48; i++) {
		const ref = i.toString(16).padStart(64, "0");
		const saved = await turn(ref, "Pharaoh handoff " + checkpoint);
		expect(JSON.parse(saved ?? "null").status).toBe("saved");
		if (i % 12 !== 0) continue;
		const { version, tasks } = await ask("tasks list --state ready");
		const pins = tasks.map((task: { pin: string }) => task.pin).join(" ");
		const result = await ask(`tasks archive --version ${version} -- ${pins}`);
		expect((i === 12 ? await ask(copyUpgrade(result)) : result).status).toBe("ok");
	}
	const list = "tasks list --sourceClient codex --state archived";
	const { version, nextCursor, tasks } = await ask(list);
	expect(tasks).toHaveLength(48);
	for (const plain of ["tasks", "tasks list"]) expect((await ask(plain)).nextCursor).toBeDefined();
	const page = `--version ${version} --cursor ${nextCursor}`;
	expect((await ask(`tasks list --state archived ${page}`)).status).toBe("stale");
	const next = await ask(`${list} ${page}`);
	expect(next.tasks).toMatchObject([{ pin, sourceClient: "codex" }]);
	expect(next.nextCursor).toBeUndefined();
});

it.each([
	origin,
	"http://127.0.0.1:4317",
	"https://localhost:4317",
	"http://[::1]:4317",
])("counts other checkouts when the only local task is snoozed on %s", async (server) => {
	const { ask, options, move, pin, requests } = await savedCatalogFixture(server);
	const prefix =
		proSetup.replace(origin, server) + " With Pro or an active trial, send Pharaoh handoff resume";
	const restricted = { ...authority, canOpen: false };
	requests.mockResolvedValue(restricted);
	expect((await ask("tasks")).message).toBe(prefix + " here.");
	expect((await ask("resume " + pin)).message).toBe(prefix + " " + pin + " here.");
	requests.mockResolvedValue(authority);
	const access = await handoffMoveConsent(move);
	assert.isDefined(access);
	const { taskScope } = access;
	const other = { ...taskScope, checkout: "second-checkout" };
	const { home } = move;
	expect(
		saveHandoff(
			other,
			{ sessionRef: "7".repeat(64), cursor: 0, checkpoint: { madeUp: true } },
			{ home },
		).status,
	).toBe("saved");
	const {
		version,
		tasks: [{ taskId }],
	} = await ask("tasks");
	const snooze = `tasks snooze --version ${version} --until ${Date.now() + 86400000} -- ${pin}`;
	expect((await ask(copyUpgrade(await ask(snooze)))).counts.later).toBe(1);
	const ids = new Set(
		[taskScope, other].flatMap((scope) => handoffManifest(scope, { home })?.taskIds ?? []),
	);
	const count = vi.fn(async (_repo: string, _scope: unknown, local: string[]) => ({
		count: ids.size,
		overlap: local.filter((id) => ids.has(id)).length,
	}));
	Object.assign(options.analysis, {
		handoffCount: count,
		handoffMirror: async () => ({ status: "mirrored" }),
	});
	const reply = await ask("resume");
	expect(reply).toMatchObject({
		status: "missing",
		count: 1,
		sources: { local: 0, hosted: 2, overlap: 1 },
	});
	expect(reply.message).toContain("original checkout");
	expect(count.mock.calls[0][2]).toEqual([taskId]);
	requests.mockResolvedValue(restricted);
	expect((await ask("tasks list")).message).toBe(`Open ${server}/setup for Pro.`);
	expect((await ask("resume")).message).toBe(
		prefix + " in the original checkout where you saved the task.",
	);
	requests.mockClear();
	for (const url of [
		"",
		"https://localhost.invalid",
		server.replace("://", "://fake@"),
		server + ":999",
	]) {
		options.credentials.sse_url = url;
		expect(await ask("tasks")).toEqual(retry);
	}
	expect(requests).not.toHaveBeenCalled();
});

it("keeps native manager status passive and rejects an unbound dispatch request", async () => {
	const { prompt, options, turn } = guardFixture();
	await prompt("setup");
	await prompt("consent");
	// Existing automatic capture establishes a real installation catalog.
	await turn(options.binding.sessionRef, fixtureObjective);
	expect(JSON.parse(await prompt("manager status"))).toEqual({ status: "ok", runs: [] });
	expect(JSON.parse(await prompt("manager dispatch missing-selection")).status).toBe("unavailable");
});

it.each([
	"handback",
	"finish",
	"unverified edit",
	"ambiguous",
	"batch pass",
	"batch ten destinations",
	"batch dropped receipt",
	"batch retry dropped receipt",
	"batch retry",
	"batch retry commit",
	"batch retry commit local",
] as const)("routes a supervised first native prompt and next edit to one of ten origin tasks through %s", async (scenario) => {
	const action = scenario === "handback" || scenario === "ambiguous" ? "handback" : "finish";
	const { execFileSync } = await import("node:child_process");
	const { realpathSync, renameSync } = await import("node:fs");
	const { saveHandoff } = await import("../project-memory/handoff-store.mjs");
	const { runHandoffTasks } = await import("../runtime/handoff-tasks.mjs");
	const { installedHandoffSupervisor, runInstalledHandoffManager, issueHandoffBatch } =
		await import("../runtime/handoff-manager.mjs");
	const { superviseHandoffWorker, prepareRegistration } = await import(
		"../runtime/handoff-workers.mjs"
	);
	const { options, move } = guardFixture();
	const home = realpathSync(move.home);
	const root = join(home, "fictional-origin");
	const destination = join(home, "fictional-isolate");
	const git = (...argv: string[]) =>
		execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...argv], { encoding: "utf8" });
	git("init", "--quiet", "-b", "main", root);
	writeFileSync(join(root, "widget.ts"), "export const widget = 1;\n");
	const commitWidget = (cwd: string, message: string) => {
		git("-C", cwd, "add", "widget.ts");
		git(
			"-C",
			cwd,
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-qm",
			message,
		);
	};
	commitWidget(root, "fictional baseline");
	git("-C", root, "worktree", "add", "--quiet", "--detach", destination);
	const head = git("-C", root, "rev-parse", "HEAD").trim();
	const source = { ...move.checkout, root };
	const target = { ...source, root: destination, worktreeId: "fictional-receiver" };
	const routed = scenario === "batch retry commit local";
	const scope = (root: string) => (routed ? { kind: "local" as const, root } : move.scope);
	const consent = await handoffMoveConsent({ ...move, scope: scope(root), checkout: source });
	assert.isDefined(consent);
	const session = {
		...consent,
		client: options.client,
		home,
		root,
		head,
		canOpen: true,
		confirm: async () => true,
		reconcile: async () => true,
	};
	const access = async () => session;
	const saveWidget = (
		scope: typeof session.taskScope,
		objective: string,
		sessionRef: string,
		sourceClient?: "codex" | "claude-code",
		eventId?: string,
	) => {
		const baseline = { worktreeId: source.worktreeId, branch: "main", head };
		const task = saveHandoff(
			scope,
			{
				sessionRef,
				cursor: 0,
				checkpoint: { objective, baseline },
				...(sourceClient && { sourceClient }),
				...(eventId && { eventId }),
			},
			{ home },
		);
		if (task.status !== "saved") throw new Error("fixture save failed");
		return task;
	};
	const tasks = Array.from({ length: 10 }, (_, i) => {
		const ref = createHash("sha256")
			.update("fictional " + i)
			.digest("hex");
		const client = scenario === "batch ten destinations" || i === 3 ? "claude-code" : "codex";
		return saveWidget(consent.taskScope, "Fictional widget " + i, ref, client, ref);
	});
	const { version } = await runHandoffTasks({ action: "list" }, { access });
	assert.isDefined(version);
	const selected = tasks[3];
	if (scenario === "batch ten destinations") {
		const extra = join(home, "fictional-unused");
		for (const dir of [
			...Array.from({ length: 9 }, (_, i) => join(home, "fictional-worker-" + i)),
			extra,
		])
			git("-C", root, "worktree", "add", "--quiet", "--detach", dir);
		const nativeSessionRef = "8".repeat(64);
		const ready = { ...session, nativeReady: true };
		const lease = await issueHandoffBatch(ready, nativeSessionRef, 10);
		assert.isDefined(lease.grant);
		const request = { action: "batch", op: "start", grant: lease.grant } as const;
		let reads = 0;
		let trusted = false;
		let spare = 16;
		const obtain = vi.fn(async () => ready);
		const wake = vi.fn();
		const manager = {
			access: obtain,
			nativeSessionRef,
			wake,
			window: {
				reserve: () => true,
				delay: (count: number) => (count > spare ? 60_000 : 0),
				wait: async () => {},
			},
			preflight: async (
				_provider: string,
				a: { destination: string },
				_session: unknown,
				group?: { guards?: (() => boolean)[] },
			) => {
				if (++reads === 11) throw Object.assign(new Error("fixture busy"), { status: 503 });
				group?.guards?.push(() => trusted);
				return a.destination !== extra;
			},
		};
		expect(await runInstalledHandoffManager(request, manager)).toMatchObject({ status: "waiting" });
		expect(wake).not.toHaveBeenCalled();
		expect((await runInstalledHandoffManager({ action: "status" }, manager)).runs).toEqual([]);
		expect(await runInstalledHandoffManager(request, manager)).toMatchObject({ status: "denied" });
		expect(wake).not.toHaveBeenCalled();
		trusted = true;
		const result = await runInstalledHandoffManager(request, manager);
		expect(result.status).toBe("ok");
		expect(result.tasks).toHaveLength(10);
		expect(result.tasks?.some((a) => a.destination === extra)).toBe(false);
		expect(wake).not.toHaveBeenCalled();
		const wait = () => runInstalledHandoffManager({ ...request, op: "wait" }, manager);
		obtain.mockClear();
		expect((await wait()).status).toBe("waiting");
		expect((await wait()).status).toBe("waiting");
		expect(obtain).not.toHaveBeenCalled();
		spare = 21;
		expect((await wait()).status).toBe("ok");
		expect(wake).toHaveBeenCalledTimes(1);
		return;
	}
	const noLaunch = { access, wake: vi.fn(), preflight: vi.fn(async () => false) };
	const prepare = {
		action: "prepare" as const,
		version,
		provider: "codex" as const,
		pins: [tasks[1].pin, tasks[2].pin],
	};
	const checkoutHook = join(root, ".git/hooks/post-checkout");
	writeFileSync(checkoutHook, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	expect(await runInstalledHandoffManager(prepare, noLaunch)).toMatchObject({
		status: "blocked",
		message: expect.stringMatching(/checkout hooks/),
	});
	rmSync(checkoutHook);
	const planned = await runInstalledHandoffManager(prepare, noLaunch);
	expect(planned).toMatchObject({ status: "ok", planned: [{ role: "codex" }, { role: "codex" }] });
	expect((await runInstalledHandoffManager(prepare, noLaunch)).runId).toBe(planned.runId);
	assert.isDefined(planned.planned);
	assert.isDefined(planned.runId);
	if (scenario === "handback") {
		const scope = { kind: "local" as const, root };
		const entry = join(home, ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs");
		const local = { ...move, checkout: source, home, scope, entry };
		const grant = await handoffMoveConsent(local);
		assert.isDefined(grant);
		const localDeps = { ...noLaunch, access: async () => ({ ...session, ...grant }) };
		const saved = saveWidget(grant.taskScope, "Fictional project-local change", "d".repeat(64));
		const list = await runHandoffTasks({ action: "list" }, localDeps);
		assert.isDefined(list.version);
		const plan = await runInstalledHandoffManager(
			{ ...prepare, pins: [saved.pin], version: list.version },
			localDeps,
		);
		assert.isDefined(plan.runId);
		const prompt = plan.message?.match(/Pharaoh handoff manager start [\w-]{36}/)?.[0];
		assert.isDefined(prompt);
		expect(prompt).toBe("Pharaoh handoff manager start " + plan.runId);
		for (const input of [prompt, prompt.replace(" start ", " retry ")]) {
			const reply = await runHandoff(
				{ hook_event_name: "UserPromptSubmit", prompt: input },
				{
					...options,
					...local,
					deadline: performance.now() + 15000,
					analysis: {
						...options.analysis,
						readHandoffCheckout: () => ({
							worktreeId: source.worktreeId,
							head,
							branch: "main",
							gaps: [],
						}),
					},
				},
			);
			assert.isDefined(reply);
			const result = JSON.parse(reply);
			expect(result.status).toBe("terminal_required");
			expect(result.message.split("\n").at(-1)).toBe(
				'node "$HOME/.pharaoh/runtimes/mcp/launcher-v1.mjs" handoff manager --client codex ' +
					input.slice("Pharaoh handoff manager ".length),
			);
		}
		expect(noLaunch.preflight).not.toHaveBeenCalled();
		expect(noLaunch.wake).not.toHaveBeenCalled();
		expect(
			(await runInstalledHandoffManager({ action: "start", runId: plan.runId }, localDeps)).status,
		).toBe("unavailable");
		expect(noLaunch.preflight).toHaveBeenCalled();
	}
	expect(planned.planned[0].destination).not.toBe(planned.planned[1].destination);
	for (const leaf of planned.planned) {
		assert.isDefined(leaf.destination);
		expect(git("-C", leaf.destination, "rev-parse", "HEAD").trim()).toBe(head);
	}
	expect(
		(await runInstalledHandoffManager({ action: "start", runId: planned.runId }, noLaunch)).status,
	).toBe("unavailable");
	expect(noLaunch.wake).not.toHaveBeenCalled();
	writeFileSync(join(root, "unknown.txt"), "fictional untracked change");
	expect(
		(await runInstalledHandoffManager({ ...prepare, pins: [tasks[9].pin] }, noLaunch)).status,
	).toBe("blocked");
	rmSync(join(root, "unknown.txt"));
	const request = {
		action: "dispatch" as const,
		runId: String(randomUUID()),
		provider: "codex" as const,
		version,
		selection: [{ pin: selected.pin, destination }],
	};
	const waiting = scenario === "finish";
	if (waiting) {
		const second = planned.planned[0].destination;
		assert.isDefined(second);
		request.selection.push({ pin: tasks[1].pin, destination: second });
		Object.assign(request, { afterCommit: [{ child: 2, prerequisite: 1 }] });
	}
	const launches: string[] = [];
	let launch = "";
	const deps = {
		access,
		preflight: async () => true,
		wake: async (_: string, id: string) => {
			launch = id;
			launches.push(id);
		},
	};
	const isBatch = scenario.startsWith("batch");
	const nativeSessionRef = "9".repeat(64);
	const unregistered = planned.planned[0].destination;
	assert.isDefined(unregistered);
	let allowExtra = false;
	const manager = {
		...deps,
		...(scenario === "batch pass" && {
			window: { delay: () => 0, wait: async () => {}, reserve: () => true },
		}),
		nativeSessionRef,
		preflight: async (_provider: string, a: { destination: string }) =>
			a.destination !== unregistered || allowExtra,
	};
	let token = "";
	const batchCall = (
		op: "start" | "wait" | "review" | "finish" | "continue",
		fields: { pin?: string; snapshot?: string; check?: string; verdict?: "pass" | "retry" } = {},
	) => runInstalledHandoffManager({ action: "batch", op, grant: token, ...fields }, manager);
	if (isBatch) {
		for (const dir of [root, destination])
			writeFileSync(join(dir, "marker.txt"), "prepared source");
		Object.assign(session, { nativeReady: true });
		expect(
			(await issueHandoffBatch({ ...session, canOpen: false }, nativeSessionRef, 1)).status,
		).toBe("denied");
		expect((await issueHandoffBatch(session, nativeSessionRef, 10)).grant).toBeUndefined();
		const lease = await issueHandoffBatch(session, nativeSessionRef, 1);
		assert.isDefined(lease.grant);
		token = lease.grant;
		expect(lease.message).toContain("pharaoh_handoff_batch");
		expect((await issueHandoffBatch(session, nativeSessionRef, 1)).grant).toBe(token);
		manager.nativeSessionRef = "8".repeat(64);
		expect((await batchCall("start")).status).toBe("denied");
		manager.nativeSessionRef = nativeSessionRef;
		Object.assign(session, { nativeReady: false });
		expect((await batchCall("start")).status).toBe("terminal_required");
		expect(launches).toHaveLength(0);
		Object.assign(session, { nativeReady: true });
		if (scenario === "batch pass" || scenario === "batch dropped receipt")
			writeFileSync(join(unregistered, "marker.txt"), "prepared source");
		const started = await batchCall("start");
		expect(started).toMatchObject({ status: "ok", tasks: [{ pin: selected.pin, destination }] });
		assert.isDefined(started.runId);
		request.runId = started.runId;
	} else expect((await runInstalledHandoffManager(request, deps)).status).toBe("ok");
	expect(launches).toHaveLength(1);
	const executable = join(home, "codex");
	const registrationFor = async (worker: import("../runtime/handoff-workers.mjs").Worker) => {
		if (!routed) return;
		const branch = "detached@" + git("-C", destination, "rev-parse", "HEAD").trim();
		const grant = await handoffMoveConsent({
			...move,
			scope: scope(destination),
			checkout: target,
			branch,
		});
		assert.isDefined(grant);
		expect(grant.taskScope.localInstallation).not.toBe(session.taskScope.localInstallation);
		return prepareRegistration(
			session,
			{ ...grant, root: destination, client: options.client },
			worker,
		);
	};
	const supervisorFor = (id: string, close: () => void | Promise<void> = () => {}) =>
		installedHandoffSupervisor(id, access, {
			authorized: () => true,
			verifyEvent: (_: unknown, e: { kind: string }) => e.kind === "exit",
			verifyInstallation: async (worker) => ({
				bind: await registrationFor(worker),
				trustedCheckout: true,
				hooksVerified: true,
				binDirectory: home,
				verifiedExecutable: executable,
			}),
			verifyBaseline: () => true,
			openLaunchChannel: () => ({ environment: {}, close }),
		});
	const nativeWorker = () => {
		const thread = randomUUID();
		writeFileSync(
			executable,
			`#!${process.execPath}\nprocess.stdout.write(JSON.stringify({type:"thread.started",thread_id:${JSON.stringify(thread)}})+"\\n");setTimeout(()=>{},15000);`,
			{ mode: 0o700 },
		);
		return { thread, supervisor: supervisorFor(launch) };
	};
	const { thread, supervisor } = nativeWorker();
	const controller = new AbortController();
	const fetcher = vi.fn(async () => Response.json(authority));
	const credentials = {
		...options.credentials,
		expires_at: new Date(Date.now() + 180_000).toISOString(),
	};
	const traffic = { home, background: true, fetcher };
	const pressure = async (count: number) => {
		for (let i = 0; i < count; i++)
			await requestHandoffAuthority(target.repoSlug, credentials, traffic);
	};
	const nowUnix = Date.now;
	const unix = scenario === "batch pass" ? vi.spyOn(Date, "now") : undefined;
	let allowBinding: (() => void) | undefined;
	// Hold the global supervisor after thread.started. The real worker gets
	// a single prompt and waits longer than the previous eight-second cutoff.
	if (scenario === "batch pass") {
		const expectSession = supervisor.expectSession;
		supervisor.expectSession = async (...args) => {
			await new Promise<void>((resolve) => {
				allowBinding = resolve;
			});
			return expectSession(...args);
		};
	}
	const child = superviseHandoffWorker(launch, supervisor, controller.signal);
	const binding = conversationMemoryBinding("codex", thread);
	assert.isDefined(binding);
	const hook = {
		...options,
		home,
		binding,
		checkout: target,
		scope: scope(destination),
		analyzer: { root: home, entry: join(home, "fixture-analyzer"), reader: "fixture" },
		deadline: performance.now() + 15000,
		analysis: {
			...options.analysis,
			resolveLocalCheckout: (cwd: string) => ({ checkout: cwd === root ? source : target }),
			readHandoffCheckout: (checkout: typeof target) => ({
				worktreeId: checkout.worktreeId,
				branch: checkout.root === root ? "main" : null,
				gaps: [],
				head,
			}),
		},
		editFingerprints: () =>
			[
				[
					"widget.ts",
					createHash("sha256")
						.update(readFileSync(join(destination, "widget.ts")))
						.digest("hex"),
				],
			] as const,
	};
	const prompt = {
		hook_event_name: "UserPromptSubmit",
		prompt: `Pharaoh handoff resume ${selected.pin}`,
	};
	const authorize = vi.fn(requestHandoffAuthority);
	const analysis = { ...hook.analysis, handoffAuthority: authorize };
	const network = { analysis, credentials, handoffFetch: fetcher };
	try {
		if (scenario === "batch pass") {
			await vi.waitFor(() => expect(allowBinding).toBeDefined(), { timeout: 5000, interval: 30 });
			await pressure(14);
			expect(reserveHandoffLaunch({ home }, launch, 10)).toBe(true);
			expect(handoffWindowDelay({ home }, 1)).toBeGreaterThan(0);
			authorize.mockRejectedValueOnce(new PilotError("busy", false, 503));
			const now = performance.now.bind(performance);
			let elapsed = 0;
			const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + elapsed);
			try {
				// Two threads race in one destination. The unbound thread cannot
				// use reserved capacity or open the task.
				const caller = { ...hook, ...network, deadline: now() + 19_000 };
				const late = runHandoff(prompt, {
					...caller,
					binding: { ...binding, sessionRef: "d".repeat(64) },
				});
				const reply = runHandoff(prompt, caller);
				await delay(30);
				elapsed = 9_000;
				await delay(120);
				expect(authorize.mock.calls.length).toBe(0);
				allowBinding?.();
				expect(JSON.parse((await late) ?? "null")).toMatchObject({ status: "unavailable" });
				expect(JSON.parse((await reply) ?? "null")?.pin).toBe(selected.pin);
				expect(authorize).toHaveBeenCalledTimes(3);
				expect(fetcher).toHaveBeenCalledTimes(16);
				for (const [, , send] of authorize.mock.calls) expect(send?.launchId).toBe(launch);
			} finally {
				clock.mockRestore();
			}
		} else {
			await vi.waitFor(
				async () =>
					expect(JSON.parse((await runHandoff(prompt, hook)) ?? "null")?.pin).toBe(selected.pin),
				{ timeout: 5000, interval: 30 },
			);
		}
		expect(await runHandoff({ ...prompt, agent_type: "explorer" }, hook)).toBeUndefined();
		expect(
			JSON.parse(
				(await runHandoff(prompt, {
					...hook,
					binding: { ...binding, sessionRef: "a".repeat(64) },
				})) ?? "null",
			)?.status,
		).toBe("unavailable");
		const edit = { ...hook, automaticEdit: true, eligibleCheckpoint: true };
		const tool = { tool_name: "apply_patch", tool_use_id: "fictional-edit" };
		const status = () =>
			runInstalledHandoffManager({ action: "status", runId: request.runId }, deps);
		const inspect = async () => (await status()).tasks?.[0];
		if (scenario === "handback") {
			for (const [i, outcome] of [
				{ hook_event_name: "PostToolUse", tool_response: { success: true } },
				{ hook_event_name: "PostToolUse", tool_response: { success: false } },
				{ hook_event_name: "PostToolUseFailure" },
			].entries()) {
				const noop = { ...tool, tool_use_id: "unchanged-" + i };
				await runHandoff({ ...noop, hook_event_name: "PreToolUse" }, edit);
				expect(await inspect()).toMatchObject({ unresolvedOperations: 1 });
				await runHandoff({ ...noop, ...outcome }, edit);
				expect(await inspect()).toMatchObject({ unresolvedOperations: 0, pin: selected.pin });
			}
		}

		const managedEdit = vi.fn();
		const metered = scenario === "batch pass" ? { ...edit, ...network, managedEdit } : edit;
		await runHandoff({ ...tool, hook_event_name: "PreToolUse" }, metered);
		if (scenario === "batch pass") {
			// Exactly eight slots remained. No mutation is allowed before durable admission.
			expect(await inspect()).toMatchObject({ unresolvedOperations: 1 });
			expect(managedEdit).toHaveBeenLastCalledWith(true);
			expect(fetcher).toHaveBeenCalledTimes(18);
			// Cross the reservation expiry between the edit and its receipt.
			unix?.mockImplementation(() => nowUnix() + 66_000);
			await pressure(11);
		}
		writeFileSync(join(destination, "widget.ts"), "export const widget = 2;\n");
		const post = { ...tool, hook_event_name: "PostToolUse", tool_response: { success: true } };
		await runHandoff(post, metered);
		if (scenario === "batch pass") {
			expect(fetcher).toHaveBeenCalledTimes(31);
			expect(handoffWindowDelay({ home }, 8)).toBeGreaterThan(0);
			expect(handoffWindowDelay({ home, launchId: launch }, 8)).toBe(0);
			await pressure(4);
			await runHandoff(
				{ ...tool, tool_use_id: "unfunded", hook_event_name: "PreToolUse" },
				metered,
			);
			expect(managedEdit).toHaveBeenLastCalledWith(false);
			expect(await inspect()).toMatchObject({ unresolvedOperations: 0 });
			unix?.mockImplementation(() => nowUnix() + 132000);
		}
		const result = await status();
		assert.isDefined(result.tasks);
		let pin = result.tasks[0].pin;
		expect(pin).not.toBe(selected.pin);
		expect(openHandoff(consent.taskScope, { home, pin })).toMatchObject({
			taskId: selected.taskId,
			sessionRef: binding.sessionRef,
			checkpoint: { observedChanges: [{ path: "widget.ts", change: "modified" }] },
		});
		await runHandoff(post, edit);
		expect((await inspect())?.pin).toBe(pin);
		// A distinct verified edit advances the same original writer again.
		const nextCall = { ...tool, tool_use_id: "another-fictional-edit" };
		await runHandoff({ ...nextCall, hook_event_name: "PreToolUse" }, edit);
		writeFileSync(join(destination, "widget.ts"), "export const widget = 3;\n");
		await runHandoff({ ...post, ...nextCall }, edit);
		const advanced = (await inspect())?.pin;
		assert.isDefined(advanced);
		expect(advanced).not.toBe(pin);
		expect(openHandoff(consent.taskScope, { home, pin: advanced })).toMatchObject({
			taskId: selected.taskId,
			sessionRef: binding.sessionRef,
		});
		pin = advanced;
		expect(
			JSON.parse(
				(await runHandoff(prompt, { ...hook, scope: scope(root), checkout: source })) ?? "null",
			)?.status,
		).toBe("unavailable");
		for (const task of tasks.filter((t) => t !== selected))
			expect(openHandoff(consent.taskScope, { home, pin: task.pin })).toMatchObject({
				taskId: task.taskId,
				currentPin: task.pin,
			});
		expect(git("-C", root, "status", "--porcelain").trim()).toBe(isBatch ? "?? marker.txt" : "");
		expect(git("-C", destination, "status", "--porcelain")).toContain("widget.ts");
		if (scenario.endsWith("dropped receipt")) {
			await runHandoff(
				{
					...tool,
					hook_event_name: "PreToolUse",
					tool_use_id: "fictional-interruption",
					cwd: destination,
					tool_input: {
						command:
							"*** Begin Patch\n*** Update File: widget.ts\n@@\n-export const widget = 3;\n+export const widget = 4;\n*** End Patch\n",
					},
				},
				edit,
			);
			expect(await inspect()).toMatchObject({
				pin,
				unresolvedOperations: 1,
				writerReleased: false,
			});
			writeFileSync(join(destination, "widget.ts"), "export const widget = 4;\n");
		}
		if (scenario === "ambiguous") {
			const last = { ...tool, tool_use_id: "partial-write" };
			await runHandoff({ ...last, hook_event_name: "PreToolUse" }, edit);
			writeFileSync(join(destination, "widget.ts"), "export const widget = 4;\n");
			await runHandoff({ ...last, hook_event_name: "PostToolUseFailure" }, edit);
			expect(await inspect()).toMatchObject({
				pin,
				unresolvedOperations: 1,
				writerReleased: false,
			});
		}
		await runHandoff({ hook_event_name: "Interrupt" }, hook);
		if (isBatch) {
			controller.abort();
			await child;
			if (scenario.startsWith("batch retry commit"))
				commitWidget(destination, "Fictional first attempt");
			const reviewedHead = git("-C", destination, "rev-parse", "HEAD").trim();
			if (scenario === "batch pass") {
				// The test double has no installed exit journal to release the hold.
				releaseHandoffLaunch({ home }, launch);
				// Three recent unrelated calls leave only 21 of 24 background slots.
				await pressure(3);
				const budget = (count: number, bg: boolean) => handoffWindowDelay({ home }, count, bg);
				expect(budget(21, true)).toBe(0);
				expect(budget(22, true)).toBeGreaterThan(0);
				Object.assign(manager.window ?? {}, { delay: budget });
				expect((await batchCall("wait")).tasks?.[0].snapshot).toBeDefined();
			}
			const reconnect = await batchCall("start");
			expect(reconnect).toMatchObject({
				paused: false,
				tasks: [{ pin, opened: true, exited: true, writerReleased: false }],
			});
			expect(launches).toHaveLength(1);
			const snapshot = reconnect.tasks?.[0].snapshot;
			assert.isDefined(snapshot);
			if (scenario.endsWith("dropped receipt")) {
				expect(reconnect.tasks?.[0]).toMatchObject({
					pin,
					reviewableEdit: true,
					unresolvedOperations: 1,
				});
				expect(reconnect.message).toContain("reviewableEdit=true");
				const extra = join(destination, "extra.txt");
				writeFileSync(extra, "unrelated");
				const ambiguous = await batchCall("wait");
				expect(ambiguous.status).toBe("blocked");
				expect(ambiguous.message).not.toContain("Send review");
				expect(ambiguous.tasks?.[0].snapshot).toBeUndefined();
				rmSync(extra);
				const exclude = git("-C", root, "rev-parse", "--git-path", "info/exclude").trim();
				writeFileSync(join(root, exclude), "extra.txt\n");
				writeFileSync(extra, "ignored");
				expect((await batchCall("wait")).tasks?.[0].snapshot).toBeUndefined();
				rmSync(extra);
				git("-C", destination, "add", "widget.ts");
				expect((await batchCall("wait")).tasks?.[0].snapshot).toBeUndefined();
				git("-C", destination, "reset", "--", "widget.ts");
				expect((await batchCall("wait")).tasks?.[0].snapshot).toBe(snapshot);
			}
			const fields = { pin, snapshot };
			const review = {
				...fields,
				check: "Inspected widget and ran the fictional widget tests",
				verdict: scenario.startsWith("batch retry") ? ("retry" as const) : ("pass" as const),
			};
			expect((await batchCall("finish", fields)).status).not.toBe("ok");
			const widget = join(destination, "widget.ts");
			const bytes = readFileSync(widget);
			writeFileSync(widget, "stale");
			expect((await batchCall("review", review)).status).not.toBe("ok");
			writeFileSync(widget, bytes);
			expect((await batchCall("review", review)).status).toBe("ok");
			if (scenario.startsWith("batch retry")) {
				expect((await batchCall("finish", fields)).status).not.toBe("ok");
				expect(await batchCall("continue", fields)).toMatchObject({
					status: "ok",
					tasks: [{ pin, phase: "reserved", destination, opened: false }],
				});
				expect(launches).toHaveLength(2);
				expect(new Set(launches).size).toBe(2);
				expect(readFileSync(widget)).toEqual(bytes);
				if (scenario.startsWith("batch retry commit")) expect(reviewedHead).not.toBe(head);
				const second = nativeWorker();
				const nextBinding = conversationMemoryBinding("codex", second.thread);
				assert.isDefined(nextBinding);
				const retryController = new AbortController();
				const retryChild = superviseHandoffWorker(
					launch,
					second.supervisor,
					retryController.signal,
				);
				const resumed = {
					...hook,
					binding: nextBinding,
					deadline: performance.now() + 15000,
					analysis: {
						...hook.analysis,
						readHandoffCheckout: (checkout: typeof target) => ({
							...hook.analysis.readHandoffCheckout(checkout),
							head: git("-C", checkout.root, "rev-parse", "HEAD").trim(),
						}),
					},
				};
				try {
					await vi.waitFor(
						async () => {
							const packet = await runHandoff(
								{ ...prompt, prompt: "Pharaoh handoff resume " + pin },
								resumed,
							);
							expect(JSON.parse(packet ?? "null")).toMatchObject({
								status: "available",
								taskId: selected.taskId,
								pin,
								checkpoint: { observedChanges: [{ path: "widget.ts", change: "modified" }] },
							});
						},
						{ timeout: 5000, interval: 30 },
					);
					expect(await inspect()).toMatchObject({ pin, opened: true, exited: false });
					expect(git("-C", root, "rev-parse", "HEAD").trim()).toBe(head);
					expect(git("-C", destination, "rev-parse", "HEAD").trim()).toBe(reviewedHead);
					expect(readFileSync(widget)).toEqual(bytes);
				} finally {
					retryController.abort();
					await retryChild;
				}
				return;
			}
			writeFileSync(widget, "second mutation");
			expect((await batchCall("finish", fields)).status).not.toBe("ok");
			writeFileSync(widget, bytes);
			expect((await batchCall("review", review)).status).toBe("ok");
			session.reconcile = async () => {
				throw new Error("acknowledgment lost");
			};
			expect(await batchCall("finish", fields)).toMatchObject({
				status: "ok",
				complete: false,
				syncPending: true,
				tasks: [{ writerReleased: true }],
			});
			session.reconcile = async () => false;
			expect(await batchCall("wait")).toMatchObject({ complete: false, syncPending: true });
			if (scenario === "batch dropped receipt") {
				Object.assign(session, { mirrorFailure: () => "full" });
				expect(await batchCall("wait")).toMatchObject({
					status: "blocked",
					complete: false,
					syncPending: true,
				});
				Object.assign(session, { mirrorFailure: () => undefined });
			}
			session.reconcile = async () => true;
			expect(await batchCall("wait")).toMatchObject({ complete: true, syncPending: false });
			expect(await batchCall("finish", fields)).toMatchObject({ complete: true });
			expect(launches).toHaveLength(1);
			const another = saveWidget(
				consent.taskScope,
				"Second fictional change",
				"e".repeat(64),
				"claude-code",
				"7".repeat(64),
			);
			const fresh = await issueHandoffBatch(session, nativeSessionRef, 1);
			assert.isDefined(fresh.grant);
			expect(fresh.grant).not.toBe(token);
			expect(await batchCall("start")).toMatchObject({ complete: true, runId: request.runId });
			token = fresh.grant;
			allowExtra = true;
			const next = await batchCall("start");
			expect(next).toMatchObject({
				status: "ok",
				complete: false,
				tasks: [{ pin: another.pin, destination: unregistered }],
			});
			expect(next.runId).not.toBe(request.runId);
			const { withHandoffManagerState } = await import("../project-memory/handoff-store.mjs");
			const { claimHandoffWorker, recordHandoffSupervisorFailure } = await import(
				"../runtime/handoff-manager.mjs"
			);
			for (let attempt = 0; attempt < 3; attempt++) {
				withHandoffManagerState(consent.taskScope, session, true, (state, catalog) => {
					expect(claimHandoffWorker(state, catalog, launch)).toBeDefined();
					recordHandoffSupervisorFailure(state, catalog, launch);
				});
				const observed = await batchCall("wait");
				if (attempt === 2)
					expect(observed).toMatchObject({
						status: "blocked",
						complete: false,
						message: expect.stringMatching(/registration/i),
						tasks: [
							{
								terminal: true,
								writerReleased: true,
								phase: "cancelled",
								failure: "startup_retries_exhausted",
							},
						],
					});
				else expect(observed.tasks?.[0].phase).toBe("reserved");
			}
			expect(await batchCall("wait")).toMatchObject({ status: "blocked", complete: false });
			expect(launches).toHaveLength(4);
			return;
		}
		expect(await status()).toMatchObject({
			paused: true,
			tasks: [
				{ failure: "native_interruption" },
				...(waiting ? [{ phase: "reserved", writerReleased: false }] : []),
			],
		});
		controller.abort();
		await child;
		expect(
			(await runInstalledHandoffManager({ action: "handback", runId: request.runId, pin }, deps))
				.status,
		).not.toBe("ok");
		if (action === "finish") {
			if (scenario === "unverified edit")
				writeFileSync(join(destination, "widget.ts"), "export const widget = 99;\n");
			commitWidget(destination, "fictional observed edit");
		}
		expect(
			(await runInstalledHandoffManager({ action: "review", runId: request.runId, pin }, deps))
				.status,
		).toBe("ok");

		if (scenario === "ambiguous") {
			const confirm = { action: "handback", runId: request.runId, pin } as const;
			expect(
				(await runInstalledHandoffManager({ ...confirm, action: "finish" }, deps)).status,
			).not.toBe("ok");
			writeFileSync(join(destination, "widget.ts"), "export const widget = 5;\n");
			expect((await runInstalledHandoffManager(confirm, deps)).status).not.toBe("ok");
			expect(await inspect()).toMatchObject({
				pin,
				unresolvedOperations: 1,
				writerReleased: false,
			});
			const reviewed = await runInstalledHandoffManager({ ...confirm, action: "review" }, deps);
			expect(reviewed.message).toContain("widget.ts");
		}
		renameSync(destination, destination + "-original");
		mkdirSync(destination);
		try {
			expect(
				await runInstalledHandoffManager({ action, runId: request.runId, pin }, deps),
			).toMatchObject({ status: "blocked" });
		} finally {
			rmSync(destination, { recursive: true });
			renameSync(destination + "-original", destination);
		}
		const outcome =
			action === "handback"
				? { phase: "returned", pin, unresolvedOperations: 0 }
				: {
						phase: "awaiting_result",
						pin,
						external:
							scenario === "unverified edit"
								? { stage: "finished" }
								: {
										stage: "local_commit",
										reference: git("-C", destination, "rev-parse", "HEAD").trim(),
									},
					};
		for (const command of [action, action, "status"] as const) {
			expect(
				await runInstalledHandoffManager(
					command === "status"
						? { action: command, runId: request.runId }
						: { action: command, runId: request.runId, pin },
					deps,
				),
			).toMatchObject({
				tasks: [outcome, ...(waiting ? [{ phase: "reserved", writerReleased: false }] : [])],
			});
		}
		if (action === "finish") {
			const detail = await runHandoffTasks({ action: "detail", pins: [pin] }, { access });
			assert.isDefined(detail.tasks);
			expect(detail.tasks).toMatchObject([
				{ state: "finished", groupId: expect.stringMatching(/^[\w-]{32}$/) },
			]);
			if (scenario === "unverified edit") expect(detail.tasks[0].result).toBeUndefined();
			else expect(detail.tasks[0].result).toMatchObject({ stage: "local_commit" });
			for (const selection of [
				{ selectionMode: "all" as const },
				{ selectionMode: "selected" as const, pins: [pin] },
			]) {
				const scoped = await runInstalledHandoffManager(
					{ action: "status", runId: request.runId, ...selection },
					deps,
				);
				expect(scoped.tasks?.map((row) => row.taskId)).toEqual([
					selected.taskId,
					...(waiting && selection.selectionMode === "all" ? [tasks[1].taskId] : []),
				]);
			}
			expect(
				(
					await runInstalledHandoffManager(
						{
							action: "status",
							runId: request.runId,
							selectionMode: "selected",
							pins: [tasks[9].pin],
						},
						deps,
					)
				).status,
			).toBe("unavailable");
		}
		if (waiting) {
			expect(launches).toHaveLength(1);
			const recovery = await runInstalledHandoffManager(
				{ action: "recover", runId: request.runId },
				deps,
			);
			expect(recovery).toMatchObject({
				paused: false,
				tasks: [outcome, { taskId: tasks[1].taskId, unresolvedDependencies: [] }],
			});
			expect(launches).toHaveLength(2);
			expect(launches[1]).not.toBe(launches[0]);
			const marker = join(home, "dependent-request.json");
			writeFileSync(
				executable,
				`#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));console.log(JSON.stringify({type:"thread.started",thread_id:${JSON.stringify(randomUUID())}}));setTimeout(()=>{},750);`,
				{ mode: 0o700 },
			);
			const successor = supervisorFor(launches[1], async () => {});
			await superviseHandoffWorker(launches[1], successor, new AbortController().signal);
			expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual([
				"exec",
				"--json",
				"Pharaoh handoff resume " + tasks[1].pin,
			]);
		}
		if (scenario === "handback") {
			const currentList = await runHandoffTasks({ action: "list" }, { access });
			assert.isDefined(currentList.version);
			const tree = { ...prepare, version: currentList.version, parents: [{ child: 2, parent: 1 }] };
			const preparedTree = await runInstalledHandoffManager(tree, deps);
			assert.isDefined(preparedTree.runId);
			expect(preparedTree.message).toContain("child of selection 1");
			const assigned = await runInstalledHandoffManager(
				{ action: "start", runId: preparedTree.runId },
				deps,
			);
			assert.isDefined(assigned.tasks);
			expect(assigned.tasks).toMatchObject([
				{ taskId: tasks[1].taskId, groupId: expect.stringMatching(/^[\w-]{32}$/) },
				{ taskId: tasks[2].taskId, parentId: tasks[1].taskId, groupId: assigned.tasks[0].groupId },
			]);
			const subtree = await runHandoffTasks({ action: "detail", branch: tasks[1].pin }, { access });
			assert.isDefined(subtree.tasks);
			expect(subtree.tasks.map((row) => row.taskId)).toEqual([tasks[1].taskId, tasks[2].taskId]);
			const interrupted = await runHandoffTasks({ action: "detail", pins: [pin] }, { access });
			assert.isDefined(interrupted.tasks);
			expect(interrupted.tasks[0].interruptionId).toMatch(/^[\w-]{32}$/);
			expect(subtree.tasks.every((row: { interruptionId?: string }) => !row.interruptionId)).toBe(
				true,
			);
		}
	} finally {
		unix?.mockRestore();
		allowBinding?.();
		controller.abort();
		await child;
	}
});

it("routes sixteen native prepare selections to the terminal before any checkout effects", async () => {
	const { ask, requests, move, options, catalog } = await savedCatalogFixture();
	const consent = await handoffMoveConsent(move);
	assert.isDefined(consent);
	for (let n = 1; n < 16; n++) {
		const sessionRef = createHash("sha256")
			.update("made-up task " + n)
			.digest("hex");
		expect(
			saveHandoff(
				consent.taskScope,
				{ sessionRef, cursor: 0, checkpoint: { madeUp: n } },
				{ home: move.home },
			).status,
		).toBe("saved");
	}
	const { version, tasks } = await ask("tasks");
	const pins = tasks.map((row: { pin: string }) => row.pin);
	expect(pins).toHaveLength(16);
	const prepare = `prepare claude-code ${version} ${pins.join(" ")} --parent 16 2 --after-commit 3 2`;
	const before = catalog();
	requests.mockClear().mockImplementation(async () => {
		await delay(250);
		return authority;
	});
	options.deadline = performance.now() + 8400;
	const result = await ask("manager " + prepare);
	expect(result.status).toBe("terminal_required");
	expect(result.message.split("\n").at(-1)).toBe(
		"pharaoh-mcp handoff manager --client codex " + prepare,
	);
	expect(requests).toHaveBeenCalledTimes(2);
	expect(performance.now()).toBeLessThan(options.deadline);
	expect(catalog()).toEqual(before);
	expect(existsSync(join(move.home, ".pharaoh", "worktrees"))).toBe(false);
	requests.mockResolvedValueOnce(authority).mockResolvedValueOnce({ ...authority, canOpen: false });
	expect(await ask("manager " + prepare)).toEqual({ status: "denied" });
	requests.mockResolvedValue(authority);
	const launcher = join(move.home, ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs");
	const input = {
		hook_event_name: "UserPromptSubmit",
		prompt: "Pharaoh handoff manager " + prepare,
	};
	const installed = await runHandoff(input, { ...options, entry: launcher });
	assert.isDefined(installed);
	expect(JSON.parse(installed).message.split("\n").at(-1)).toBe(
		'node "$HOME/.pharaoh/runtimes/mcp/launcher-v1.mjs" handoff manager --client codex ' + prepare,
	);
	expect(
		await runHandoff(
			{
				hook_event_name: "UserPromptSubmit",
				agent_id: "child",
				prompt: "Pharaoh handoff manager " + prepare,
			},
			options,
		),
	).toBeUndefined();
}, 15000);
