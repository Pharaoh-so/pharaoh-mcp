/**
 * Native hook boundary tests use sanitized release profiles, each recorded by an interactive
 * check or the mock-model release harness, and real isolated feed state.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	nativeFeedRegistration,
	setNativeFeedEnabled,
	setNativeFeedPreviewEnabled,
} from "../runtime/feed-hooks.mjs";
import {
	deriveFeedCohortKey,
	readFeedSignInGeneration,
	resolveFeedProfile,
} from "../runtime/feed-identity.mjs";
import { feedRoot } from "../runtime/feed-io.mjs";
import {
	classifyFeedProfile,
	DENIED_FEED_VERSIONS,
	isLaterPatch,
	LATER_PATCHES_FROM,
	TESTED_FEED_PROFILES,
} from "../runtime/feed-profiles.mjs";
import { liveRecapRevision, summarizeFeedRuns } from "../runtime/feed-recap.mjs";
import {
	createFeedStore,
	type FeedAccessProof,
	hostedModuleWatchText,
} from "../runtime/feed-store.mjs";
import { nativeFeedArguments } from "../runtime/launcher-v1.mjs";
import {
	confirmNativeFeedEmission,
	prepareNativeFeedOutput,
	runNativeFeedHook,
} from "../runtime/native-feed-hook.mjs";
import { readCredentials, saveAuthorizedCredentials } from "../src/credentials.js";
import { NATIVE_SHARE_TOOL, NativeFeedRuntime } from "../src/native-feed.js";
import { nativeFeedStatus } from "../src/native-feed-status.js";
import {
	claudeReleases,
	fixtureCredentials,
	fixtureProof,
	server as SERVER,
} from "./native-feed-test-support.js";

type Client = "codex" | "claude-code";
interface Fixture {
	clientInfo: { name: string; version: string };
	start: Record<string, unknown>;
	checkpoint: Record<string, unknown>;
}
const profiles = [
	{ client: "codex" as Client, file: "codex-0.166.0.json" },
	{ client: "codex" as Client, file: "codex-0.174.0.json" },
	{ client: "codex" as Client, file: "codex-0.175.0.json" },
	{ client: "codex" as Client, file: "codex-0.176.0.json" },
	{ client: "codex" as Client, file: "codex-0.176.1.json" },
	{ client: "codex" as Client, file: "codex-0.177.0.json" },
	{ client: "codex" as Client, file: "codex-0.177.1.json" },
	{ client: "codex" as Client, file: "codex-0.177.3.json" },
	{ client: "codex" as Client, file: "codex-0.177.4.json" },
	{ client: "codex" as Client, file: "codex-0.178.0.json" },
	{ client: "codex" as Client, file: "codex-0.179.0.json" },
	{ client: "codex" as Client, file: "codex-0.180.0.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.328.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.327.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.330.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.332.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.334.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.335.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.336.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.337.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.339.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.340.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.341.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.345.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.346.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.347.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.348.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.349.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.350.json" },
	{ client: "claude-code" as Client, file: "claude-code-2.1.351.json" },
];
const homes: string[] = [];

const REPO = "fixture/native-feed";
const PATH = "src/example.ts";
const SIBLING = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PRIVATE_DELTA = "The shared validator changed its return contract.";
const text = (output: ReturnType<typeof runNativeFeedHook>) =>
	output?.hookSpecificOutput.additionalContext ?? "";

/**
 * Run `fn` with performance.now() standing still, unless the test set that clock itself.
 * The hook goes quiet once 150 ms pass on it, so a stalled CI worker would empty the output
 * a test checks. The tests about lateness set the clock themselves and keep their own.
 * A hook's output carries its start: prepare and confirm it inside the same call, or the
 * real clock makes it late and a check for `false` passes for the wrong reason.
 */
function steady<T>(fn: () => T): T {
	if (vi.isMockFunction(performance.now)) return fn();
	const clock = vi.spyOn(performance, "now").mockReturnValue(0);
	try {
		return fn();
	} finally {
		clock.mockRestore();
	}
}

/** Simulate the native transport accepting the returned JSON before marking emission. */
function deliver(payload: unknown, options: Parameters<typeof runNativeFeedHook>[1]) {
	return steady(() => {
		const output = runNativeFeedHook(payload, options);
		if (output && prepareNativeFeedOutput(output)) confirmNativeFeedEmission(output);
		return output;
	});
}

afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function context(client: Client, file: string, withProof = true) {
	const fixture: Fixture = JSON.parse(
		readFileSync(join(__dirname, "fixtures", "native-feed", file), "utf8"),
	);
	const home = mkdtempSync(join(tmpdir(), "pharaoh-native-feed-hook-"));
	homes.push(home);
	mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
	mkdirSync(join(home, "repo", ".git"), { recursive: true });
	writeFileSync(join(home, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
	const checkout = realpathSync(join(home, "repo"));
	const credentialsPath = join(home, ".pharaoh", "credentials.json");
	await saveAuthorizedCredentials(fixtureCredentials(REPO, "fixture-access"), credentialsPath);
	let clock = Date.now();
	const registration = nativeFeedRegistration(client, { home });
	const signIn = readFeedSignInGeneration({ home, credentialsPath })!;
	const cohort = deriveFeedCohortKey({
		client,
		registration,
		server: SERVER,
		serverArgv: [],
		signIn,
		checkout,
	})!;
	const store = createFeedStore({ home, credentialsPath, now: () => clock });
	const connection = {
		id: randomUUID(),
		cohort,
		client,
		signIn,
		checkout,
		state: "initialized" as const,
		name: fixture.clientInfo.name,
		clientVersion: fixture.clientInfo.version,
	};
	expect(store.recordFeedConnection(connection)).toBe(true);
	const proof = (): FeedAccessProof =>
		fixtureProof(signIn, checkout, clock, { owner: 456, repo: REPO, epoch: 1 });
	if (withProof) expect(store.putAccessProof({ cohort, proof: proof() })).toBe(true);
	const launch = vi.fn();
	const options = {
		client,
		registration,
		server: SERVER,
		serverArgv: [],
		home,
		credentialsPath,
		now: () => clock,
		launch,
	};
	const start = { ...fixture.start, cwd: checkout };
	const checkpoint = {
		...fixture.checkpoint,
		cwd: checkout,
		...(client === "claude-code" ? { tool_input: { file_path: join(checkout, PATH) } } : {}),
	};
	return {
		home,
		checkout,
		fixture,
		connection,
		cohort,
		store,
		proof,
		options,
		start,
		checkpoint,
		launch,
		rootId: String(start.session_id),
		agentId: String(start.agent_id),
		advance(ms: number) {
			clock += ms;
		},
	};
}

type Context = Awaited<ReturnType<typeof context>>;
/**
 * Setup: seed a native child and require the handoff to be prepared and confirmed, on a
 * steady clock: a worker stall would leave the seed claim pending and the next boundary
 * would replay seed + gap.
 */
function seedChild(ctx: Context, agentId = ctx.agentId) {
	return steady(() => {
		const output = runNativeFeedHook(
			{ ...ctx.start, agent_id: agentId },
			{ ...ctx.options, startedAt: 0 },
		);
		if (!output) throw new Error("Setup start boundary assembled no seed");
		expect(prepareNativeFeedOutput(output), "setup seed prepared").toBe(true);
		expect(confirmNativeFeedEmission(output), "setup seed confirmed").toBe(true);
		return output;
	});
}
function interest(ctx: Context, rootId = ctx.rootId, agentId = ctx.agentId) {
	expect(ctx.store.registerFeedRoot({ cohort: ctx.cohort, rootId, checkout: ctx.checkout })).toBe(
		true,
	);
	expect(
		ctx.store.registerRecipient({
			cohort: ctx.cohort,
			rootId,
			agentId,
			checkout: ctx.checkout,
			interests: [PATH],
		}),
	).toBe(true);
}
function publish(ctx: Context, summary = PRIVATE_DELTA, rootId = ctx.rootId) {
	interest(ctx, rootId, SIBLING);
	expect(
		ctx.store.publishFinding({
			cohort: ctx.cohort,
			rootId,
			agentId: SIBLING,
			kind: "reported",
			summary,
			references: [PATH],
			provenance: { head: "1234567890abcdef", fingerprint: "fixture-fingerprint" },
		}),
	).not.toBeNull();
}

function singleRecap(ctx: Context) {
	const state = join(feedRoot({ home: ctx.home }), "state", `${ctx.cohort}.json`);
	const revision = liveRecapRevision(ctx.store.readAccessProof({ cohort: ctx.cohort }));
	const runs = summarizeFeedRuns(
		JSON.parse(readFileSync(state, "utf8")),
		ctx.options.now(),
		revision,
	).runs;
	expect(runs).toHaveLength(1);
	return runs[0];
}

describe("native session recap boundaries", () => {
	it("separates attributed calls, unkeyed shell boundaries and unknown actors without retaining raw tool data", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		seedChild(ctx);
		const shell = {
			...ctx.checkpoint,
			tool_input: { command: "cat private-customer-filename.ts" },
			tool_response: "PRIVATE_NATIVE_TOOL_OUTPUT",
		};
		deliver({ ...shell, tool_use_id: "native-worker-call" }, ctx.options);
		deliver({ ...shell, tool_use_id: "native-worker-call" }, ctx.options);
		deliver({ ...shell, tool_use_id: undefined }, ctx.options);
		const lookup = {
			...shell,
			tool_name: "mcp__pharaoh__pharaoh_recon",
			tool_use_id: "native-parent-call",
			agent_id: undefined,
			agent_type: undefined,
		};
		deliver(lookup, ctx.options);
		deliver(lookup, ctx.options);
		deliver(
			{ ...lookup, agent_id: "malformed actor", tool_use_id: "native-unknown-call" },
			ctx.options,
		);
		deliver({ ...lookup, tool_name: "mcp__pharaoh__UNRECOGNIZED_PRIVATE_NAME" }, ctx.options);
		const recap = singleRecap(ctx);
		expect(recap.workers).toBe(1);
		expect(recap.toolCalls.worker.shell).toBe(1);
		expect(recap.unkeyedToolBoundaries.worker.shell).toBe(1);
		expect(recap.toolCalls.parent.pharaoh_recon).toBe(1);
		expect(recap.toolCalls.unknown.pharaoh_recon).toBe(1);
		expect(ctx.store.readObservations({ cohort: ctx.cohort })).toEqual([]);
		const saved = readFileSync(
			join(feedRoot({ home: ctx.home }), "state", `${ctx.cohort}.json`),
			"utf8",
		);
		for (const secret of [
			"private-customer-filename",
			"PRIVATE_NATIVE_TOOL_OUTPUT",
			"UNRECOGNIZED_PRIVATE_NAME",
			"native-worker-call",
			"native-parent-call",
		])
			expect(saved).not.toContain(secret);
	});

	it("links an independently corroborated native file callback recorded after a confirmed handoff", async () => {
		const ctx = await context("claude-code", "claude-code-2.1.328.json");
		const file = join(ctx.checkout, PATH);
		mkdirSync(join(ctx.checkout, "src"));
		writeFileSync(file, "fixture");
		const read = {
			...ctx.checkpoint,
			tool_input: { file_path: file },
			tool_response: { type: "text", file: { filePath: file } },
			tool_use_id: "first-read",
		};
		seedChild(ctx);
		interest(ctx, ctx.rootId, SIBLING);
		expect(
			ctx.store.publishFinding({
				cohort: ctx.cohort,
				rootId: ctx.rootId,
				agentId: SIBLING,
				kind: "invalidation",
				references: [PATH],
			}),
		).not.toBeNull();
		steady(() => {
			const notice = runNativeFeedHook(read, ctx.options);
			expect(text(notice)).toContain(PATH);
			expect(singleRecap(ctx).handedOff.invalidation ?? 0).toBe(0);
			if (!notice) throw new Error("Expected selected notice");
			expect(confirmNativeFeedEmission(notice)).toBe(true);
			expect(confirmNativeFeedEmission(notice)).toBe(false);
		});
		expect(singleRecap(ctx).handedOff.invalidation).toBe(1);
		ctx.advance(1);
		deliver(read, ctx.options);
		deliver(
			{
				...read,
				tool_name: "mcp__pharaoh__get_blast_radius",
				tool_input: { repo: REPO, entity_type: "file", entity: PATH },
				tool_use_id: "file-selector",
			},
			ctx.options,
		);
		deliver(
			{ ...read, tool_response: { success: false }, tool_use_id: "failed-read" },
			ctx.options,
		);
		deliver(
			{
				...read,
				tool_response: { file: { filePath: join(ctx.checkout, "other.ts") } },
				tool_use_id: "mismatched-read",
			},
			ctx.options,
		);
		// Matching relative strings from a subdirectory cannot corroborate the root-relative notice.
		deliver(
			{
				...read,
				cwd: join(ctx.checkout, "src"),
				tool_input: { file_path: PATH },
				tool_response: { file: { filePath: PATH } },
				tool_use_id: "relative-read",
			},
			ctx.options,
		);
		expect(singleRecap(ctx).followups.read).toBe(0);
		ctx.advance(1);
		deliver({ ...read, tool_use_id: "second-read" }, ctx.options);
		expect(singleRecap(ctx).followups.read).toBe(1);
	});

	/** Breaks when: a worker stall past the hook's 150 ms quiet window empties the notice a test checks. */
	it("keeps the notice under test when the worker stalls past the hook's quiet window", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		mkdirSync(join(ctx.checkout, "src"));
		writeFileSync(join(ctx.checkout, PATH), "fixture");
		seedChild(ctx);
		interest(ctx);
		publish(ctx);
		let stalled = false;
		const now = () => {
			// One 200 ms stall early in the call, as a loaded CI worker gives.
			if (!stalled) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
			stalled = true;
			return ctx.options.now();
		};
		expect(text(deliver(ctx.checkpoint, { ...ctx.options, now }))).toContain(PATH);
	});

	it("counts Codex patch calls but never equates their host cwd or success rows with a local executor", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		const nested = join(ctx.checkout, "src");
		mkdirSync(nested);
		writeFileSync(join(ctx.checkout, PATH), "fixture");
		seedChild(ctx);
		interest(ctx);
		publish(ctx);
		expect(text(deliver(ctx.checkpoint, ctx.options))).toContain(PATH);
		const changed = "elsewhere.ts";
		const envelope = "Success. Updated the following files:";
		const command = (file: string) =>
			`*** Begin Patch\n*** Update File: ${file}\n*** Update File: ${changed}\n*** End Patch\n`;
		const rows = [
			// Header alone, a partial multi-file result, a misleading nested cwd,
			// and fully matching absolute input/output on an unidentified executor.
			[ctx.checkout, PATH, envelope],
			[ctx.checkout, PATH, `${envelope}\nM ${changed}`],
			[nested, PATH, `${envelope}\nM ${PATH}`],
			[ctx.checkout, join(ctx.checkout, PATH), `${envelope}\nM ${join(ctx.checkout, PATH)}`],
		];
		for (const [idx, [cwd, file, tool_response]] of rows.entries())
			deliver(
				{
					...ctx.checkpoint,
					cwd,
					tool_name: "apply_patch",
					tool_input: { command: command(file) },
					tool_response,
					tool_use_id: `patch-${idx}`,
				},
				ctx.options,
			);
		const recap = singleRecap(ctx);
		expect(recap.toolCalls.worker.apply_patch).toBe(rows.length);
		expect(recap.followups.edit).toBe(0);
		// Existing interest and producer behavior still sees accepted patches.
		expect(
			ctx.store.readObservations({ cohort: ctx.cohort }).filter((e) => e.kind === "edit"),
		).toHaveLength(rows.length);
	});
});

// Delivery behavior does not change between patch fixtures. The two payload families
// get the full checks; every qualified fixture still has to seed from its own recording.
const claudeProfiles = profiles.filter((profile) => profile.client === "claude-code");
const codexProfiles = profiles.filter((profile) => profile.client === "codex");
const newestCodex = codexProfiles[codexProfiles.length - 1];
const newestClaude = claudeProfiles[claudeProfiles.length - 1];
if (!newestCodex || !newestClaude) throw new Error("native feed behavior profiles missing");
const behaviorProfiles = [newestCodex, newestClaude];

it.each(profiles)("$file seeds a native child from its recorded payload", async ({
	client,
	file,
}) => {
	const ctx = await context(client, file);
	const seed = seedChild(ctx);
	expect(seed?.hookSpecificOutput.hookEventName).toBe("SubagentStart");
	expect(text(seed)).toContain(REPO);
});

describe.each(behaviorProfiles)("native $file context delivery", ({ client, file }) => {
	it("seeds a native child, delivers a later sibling update, and does not repeat it", async () => {
		const ctx = await context(client, file);
		const seed = seedChild(ctx);
		expect(seed?.hookSpecificOutput.hookEventName).toBe("SubagentStart");
		expect(text(seed)).toContain(REPO);
		expect(text(seed).length).toBeLessThanOrEqual(1100);
		interest(ctx);
		publish(ctx);
		const update = deliver(ctx.checkpoint, ctx.options);
		expect(update?.hookSpecificOutput.hookEventName).toBe("PostToolUse");
		expect(text(update)).toContain(PRIVATE_DELTA);
		expect(text(update)).toContain(PATH);
		expect(text(update).length).toBeLessThanOrEqual(1100);
		expect(text(deliver(ctx.checkpoint, ctx.options))).not.toContain(PRIVATE_DELTA);
	});

	it("keeps another native root and root-only events out of child delivery", async () => {
		const ctx = await context(client, file);
		seedChild(ctx);
		interest(ctx);
		publish(ctx);
		const otherRoot = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		interest(ctx, otherRoot);
		expect(text(deliver({ ...ctx.checkpoint, session_id: otherRoot }, ctx.options))).not.toContain(
			PRIVATE_DELTA,
		);
		expect(deliver({ ...ctx.checkpoint, agent_id: undefined }, ctx.options)).toBeNull();
		expect(text(deliver(ctx.checkpoint, ctx.options))).toContain(PRIVATE_DELTA);
	});

	it("suppresses an unknown negotiated profile and a saved opt-out", async () => {
		const ctx = await context(client, file);
		seedChild(ctx);
		interest(ctx);
		publish(ctx);
		expect(ctx.store.recordFeedConnection({ ...ctx.connection, clientVersion: "999.0.0" })).toBe(
			true,
		);
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
		expect(ctx.store.recordFeedConnection(ctx.connection)).toBe(true);
		setNativeFeedEnabled(client, false, { home: ctx.home });
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
	});

	it("does not emit scoped data without current proof or after proof expiration", async () => {
		const ctx = await context(client, file, false);
		expect(text(deliver(ctx.start, ctx.options))).not.toContain(REPO);
		expect(ctx.store.putAccessProof({ cohort: ctx.cohort, proof: ctx.proof() })).toBe(true);
		seedChild(ctx);
		interest(ctx);
		publish(ctx);
		ctx.advance(60_001);
		expect(ctx.store.recordFeedConnection(ctx.connection)).toBe(true);
		expect(text(deliver(ctx.checkpoint, ctx.options))).not.toContain(PRIVATE_DELTA);
	});

	it("supplies a cold-start seed at the first later authorized boundary", async () => {
		const ctx = await context(client, file, false);
		expect(deliver(ctx.start, ctx.options)).toBeNull();
		expect(ctx.store.putAccessProof({ cohort: ctx.cohort, proof: ctx.proof() })).toBe(true);
		expect(text(deliver(ctx.checkpoint, ctx.options))).toContain(REPO);
	});

	it("issues a fresh capability if maintenance replaces the scope during a boundary", async () => {
		const ctx = await context(client, file);
		const capability = (seed: string) => seed.match(/recipientToken=([a-f0-9-]{36})/)?.[1];
		const original = capability(text(seedChild(ctx)));
		expect(original).toBeTruthy();
		const priorScope = ctx.store.currentAuthorizationIdentity({ cohort: ctx.cohort });
		ctx.launch.mockImplementationOnce(() => {
			expect(ctx.store.clearFeedScope({ cohort: ctx.cohort })).toBe(true);
			expect(ctx.store.putAccessProof({ cohort: ctx.cohort, proof: ctx.proof() })).toBe(true);
		});
		const seed = text(deliver(ctx.checkpoint, ctx.options));
		expect(ctx.store.currentAuthorizationIdentity({ cohort: ctx.cohort })).not.toBe(priorScope);
		expect(seed).toContain(REPO);
		expect(capability(seed)).toBeTruthy();
		expect(capability(seed)).not.toBe(original);
	});

	it("does not wake or schedule a completed worker from SubagentStop", async () => {
		const ctx = await context(client, file);
		expect(deliver({ ...ctx.start, hook_event_name: "SubagentStop" }, ctx.options)).toBeNull();
		expect(ctx.launch).not.toHaveBeenCalled();
	});
});

describe("observed native payload contracts", () => {
	it("admits exactly the qualified releases, each with its own fixture", () => {
		// Exact versions are a VISION rule: adding one must be a visible change here.
		expect(TESTED_FEED_PROFILES.map(({ name, version }) => `${name}@${version}`)).toEqual([
			"codex-mcp-client@0.166.0",
			"codex-mcp-client@0.174.0",
			"codex-mcp-client@0.175.0",
			"codex-mcp-client@0.176.0",
			"codex-mcp-client@0.176.1",
			"codex-mcp-client@0.177.0",
			"codex-mcp-client@0.177.1",
			"codex-mcp-client@0.177.3",
			"codex-mcp-client@0.177.4",
			"codex-mcp-client@0.178.0",
			"codex-mcp-client@0.179.0",
			"codex-mcp-client@0.180.0",
			"claude-code@2.1.327",
			"claude-code@2.1.328",
			"claude-code@2.1.330",
			"claude-code@2.1.332",
			"claude-code@2.1.334",
			"claude-code@2.1.335",
			"claude-code@2.1.336",
			"claude-code@2.1.337",
			"claude-code@2.1.339",
			"claude-code@2.1.340",
			"claude-code@2.1.341",
			"claude-code@2.1.345",
			"claude-code@2.1.346",
			"claude-code@2.1.347",
			"claude-code@2.1.348",
			"claude-code@2.1.349",
			"claude-code@2.1.350",
			"claude-code@2.1.351",
		]);
		expect(profiles.map(({ file }) => file).sort()).toEqual(
			TESTED_FEED_PROFILES.map(({ client, version }) =>
				client === "codex" ? `codex-${version}.json` : `claude-code-${version}.json`,
			).sort(),
		);
		// A release that failed the harness is denied by exact version; this list only grows.
		expect(DENIED_FEED_VERSIONS).toEqual([]);
	});

	it("admits a later patch of the newest qualified Claude Code line as untested-version, and nothing else unqualified", () => {
		const event = "PostToolUse";
		const release = claudeReleases();
		expect(classifyFeedProfile("claude-code", release.untested, event)).toMatchObject({
			client: "claude-code",
			version: release.untested,
			qualification: "untested-version",
		});
		const qualified = classifyFeedProfile("claude-code", release.qualified, event);
		expect(qualified).toMatchObject({ client: "claude-code", version: release.qualified });
		expect(qualified).not.toHaveProperty("qualification");
		// Older gaps, a new minor or major, and anything not a plain release need qualifying.
		for (const version of [
			"2.1.333",
			"2.1.326",
			release.nextMinor,
			release.nextMajor,
			`${release.untested}-beta`,
			"2.1.0338",
			"2.1",
		])
			expect(classifyFeedProfile("claude-code", version, event)).toBeNull();
		// Only the same major counts, and only a client named claude-code can be one.
		expect(classifyFeedProfile("claude-code", release.previousMajor, event)).toBeNull();
		for (const name of ["codex-mcp-client", "another-client"])
			expect(classifyFeedProfile(name, release.untested, event)).toBeNull();
		expect(classifyFeedProfile("codex-mcp-client", "0.166.1", event)).toBeNull();
		// Codex admits no untested build: the patch after its newest listed version is refused.
		const [cx, cy, cz] = TESTED_FEED_PROFILES.filter((p) => p.client === "codex")
			.map((p) => p.version.split(".").map(Number))
			.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
			.at(-1)!;
		expect(classifyFeedProfile("codex-mcp-client", `${cx}.${cy}.${cz + 1}`, event)).toBeNull();
		expect(classifyFeedProfile("claude-code", release.untested, "Stop")).toBeNull();
		expect(
			classifyFeedProfile("claude-code", release.untested, event, "other-contract"),
		).toBeNull();
		// A release that failed qualification is denied by exact version.
		expect(isLaterPatch("2.1.338", ["2.1.337"], ["2.1.338"])).toBe(false);
		expect(isLaterPatch("2.1.339", ["2.1.337"], ["2.1.338"])).toBe(true);
		// Later patches count from a qualified build of the newest line, so once a newer one
		// qualifies, a patch between the two that nobody tested yet still works.
		const claude = TESTED_FEED_PROFILES.filter((p) => p.client === "claude-code");
		expect(claude.map((p) => p.version)).toContain(LATER_PATCHES_FROM);
		expect(isLaterPatch(release.untested, [LATER_PATCHES_FROM])).toBe(true);
		// A denied build is never also a qualified one.
		const qualifiedVersions = TESTED_FEED_PROFILES.map(({ version }) => version);
		expect(DENIED_FEED_VERSIONS.filter((v) => qualifiedVersions.includes(v))).toEqual([]);
	});

	it("delivers an update from a cold Node process", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		seedChild(ctx);
		interest(ctx);
		publish(ctx, "Contract update.");
		expect(
			resolveFeedProfile({
				...ctx.options,
				cohort: ctx.cohort,
				event: "PostToolUse",
				now: Date.now(),
			}).admit,
		).toBe(true);
		const module = pathToFileURL(join(import.meta.dirname, "../runtime/native-feed-hook.mjs")).href;
		const driver = `import {readFileSync} from 'node:fs';import {runNativeFeedHook,confirmNativeFeedEmission} from ${JSON.stringify(module)};const {payload,options}=JSON.parse(readFileSync(0,'utf8'));const output=runNativeFeedHook(payload,{...options,launch:()=>{}});if(output){process.stdout.write(JSON.stringify(output));confirmNativeFeedEmission(output);}`;
		const child = spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
			input: JSON.stringify({ payload: ctx.checkpoint, options: ctx.options }),
			encoding: "utf8",
			timeout: 2_000,
		});
		expect(child.status, child.stderr).toBe(0);
		expect(child.stdout).toContain("Contract update.");
	});
	// A portable command (synced Claude Code settings) names no registration: the launcher adds
	// this machine's, so every runtime's hook gets one, and a machine that never registered
	// (or another machine's registration) delivers nothing.
	it("runs this machine's registration when its command names none", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		seedChild(ctx);
		interest(ctx);
		publish(ctx, "Contract update.");
		const portable = ["--client", "codex", "--server", SERVER, "--pharaoh-native-feed-v1"];
		const registration = (args: string[]) => {
			const at = args.indexOf("--feed-registration");
			return at < 0 ? "" : args[at + 1];
		};
		const run = (args: string[]) =>
			text(deliver(ctx.checkpoint, { ...ctx.options, registration: registration(args) }));
		const home = join(ctx.home, ".pharaoh");
		const foreign = [...portable, "--feed-registration", randomUUID()];
		expect(nativeFeedArguments(home, foreign)).toEqual(foreign);
		expect(run(foreign)).toBe("");
		const saved = join(feedRoot({ home: ctx.home }), "registration-codex.json");
		const record = readFileSync(saved, "utf8");
		rmSync(saved);
		expect(nativeFeedArguments(home, portable)).toEqual(portable);
		expect(run(nativeFeedArguments(home, portable))).toBe("");
		writeFileSync(saved, record, { mode: 0o600 });
		expect(registration(nativeFeedArguments(home, portable))).toBe(ctx.options.registration);
		expect(run(nativeFeedArguments(home, portable))).toContain("Contract update.");
	});
	it.each(behaviorProfiles)("shares only through the matching $client child hook", async ({
		client,
		file,
	}) => {
		const ctx = await context(client, file);
		const seed = seedChild(ctx);
		const recipientToken = /recipientToken=([a-f0-9-]{36})/.exec(text(seed))?.[1];
		if (!recipientToken) throw new Error("Missing native child capability");
		const credentials = readCredentials(ctx.options.credentialsPath);
		if (!credentials) throw new Error("Missing fixture credentials");
		const runtime = new NativeFeedRuntime({ ...ctx.options, cwd: ctx.checkout, credentials });
		try {
			runtime.start();
			runtime.connect(ctx.fixture.clientInfo);
			const report = {
				kind: "reported",
				summary: "Validator contract changed.",
				references: [PATH],
			};
			expect(runtime.share(report).isError).toBe(true);
			const pending = runtime.share({ ...report, recipientToken });
			expect(pending.isError).not.toBe(true);
			const reply = pending.content.find((block) => block.type === "text");
			if (!reply || reply.type !== "text") throw new Error("Missing share receipt");
			expect(JSON.parse(reply.text).state).toBe("awaiting_child_hook");
			deliver(
				{
					...ctx.checkpoint,
					tool_name: "mcp__pharaoh__pharaoh_share",
					tool_response: client === "claude-code" ? pending.content : pending,
				},
				ctx.options,
			);
			interest(ctx, ctx.rootId, SIBLING);
			const sibling = deliver({ ...ctx.checkpoint, agent_id: SIBLING }, ctx.options);
			expect(text(sibling)).toContain("Validator contract changed.");
		} finally {
			runtime.close();
		}
	});
	it("names why a report was refused, and publishes the longest report the schema allows", async () => {
		// Stage 1 (2026-12-04): 83 of 91 worker reports drew one message. 43 had braces; 40 more
		// passed the tool's 240-character schema yet formatted past the store's 160-byte event.
		const ctx = await context("claude-code", "claude-code-2.1.334.json");
		const recipientToken = /recipientToken=([a-f0-9-]{36})/.exec(text(seedChild(ctx)))?.[1];
		const credentials = readCredentials(ctx.options.credentialsPath);
		if (!recipientToken || !credentials) throw new Error("Missing native child fixture");
		const runtime = new NativeFeedRuntime({ ...ctx.options, cwd: ctx.checkout, credentials });
		const report = (summary: string, references = ["src/provider.mjs"], token = recipientToken) =>
			runtime.share({ recipientToken: token, kind: "reported", summary, references });
		const share = (...args: Parameters<typeof report>) => report(...args)._meta?.errorCode;
		const { properties } = NATIVE_SHARE_TOOL.inputSchema;
		try {
			runtime.start();
			runtime.connect(ctx.fixture.clientInfo);
			expect(
				share("Refresh landed: incident() returns {id, team, time, phase:{caption:status}}."),
			).toBe("share_unsafe_text");
			expect(
				share(
					"Provider refresh landed. Incident status moved from statusText to nested phase.caption; id, team, time unchanged. Absent status leaves caption undefined.",
				),
			).toBe("share_too_long");
			// Bytes, not characters: 120 characters beside this path format to 161 bytes.
			expect(share("a".repeat(120))).toBe("share_too_long");
			// The size check runs before the backtracking content patterns (seconds at this length).
			const started = performance.now();
			expect(share(`see http://${":".repeat(80_000)}`)).toBe("share_too_long");
			expect(performance.now() - started).toBeLessThan(1_000);
			for (const [summary, references] of [
				["Status moved to `phase.caption`.", ["src/provider.mjs"]],
				["Status moved.\u2028Next line.", ["src/provider.mjs"]],
				["Old status => phase.caption.", ["src/provider.mjs"]],
				["Status moved.", ["locales/sk-SK.json"]],
			])
				expect(share(summary as string, references as string[])).toBe("share_unsafe_text");
			expect(share("Status moved.", ["x"], randomUUID())).toBe("share_not_accepted");
			expect(
				runtime.share({ kind: "reported", summary: "Status moved.", references: ["x"] })._meta,
			).toEqual({ errorCode: "share_invalid" });
			expect([properties?.summary, (properties?.references as { items: unknown }).items]).toEqual([
				expect.objectContaining({ maxLength: 134 }),
				expect.objectContaining({ maxLength: 134 }),
			]);
			expect(share("a".repeat(134), ["x"])).toBeUndefined();
			expect(share("a".repeat(135), ["x"])).toBe("share_too_long");
			// Exactly 160 bytes beside the sibling's interest, so it is published, not just receipted.
			const longest = report("a".repeat(121), [PATH]);
			expect(longest.isError).not.toBe(true);
			deliver(
				{
					...ctx.checkpoint,
					tool_name: "mcp__pharaoh__pharaoh_share",
					tool_response: longest.content,
				},
				ctx.options,
			);
			interest(ctx, ctx.rootId, SIBLING);
			expect(text(deliver({ ...ctx.checkpoint, agent_id: SIBLING }, ctx.options))).toContain(
				"a".repeat(121),
			);
		} finally {
			runtime.close();
		}
		expect(share("Status moved.")).toBe("share_unavailable");
	});
	it("routes a report to a sibling that read the file only with cat", async () => {
		// debug-share 9eeb7dec (0.3.100, Claude Code 2.1.334): an accepted report on
		// src/provider.mjs never reached the worker that had only cat'ed that file.
		const ctx = await context("claude-code", "claude-code-2.1.334.json");
		mkdirSync(join(ctx.checkout, "src"));
		for (const name of ["example.ts", "other.ts"])
			writeFileSync(join(ctx.checkout, "src", name), "Fixture.\n");
		const recipientToken = /recipientToken=([a-f0-9-]{36})/.exec(text(seedChild(ctx)))?.[1];
		const credentials = readCredentials(ctx.options.credentialsPath);
		if (!recipientToken || !credentials) throw new Error("Missing native child fixture");
		const decoy = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const shell = (agentId: string, command: string) =>
			deliver(
				{
					...ctx.checkpoint,
					agent_id: agentId,
					tool_name: "Bash",
					tool_input: { command },
					tool_response: { stdout: "Fixture.\n", stderr: "", interrupted: false },
				},
				ctx.options,
			);
		for (const agent of [SIBLING, decoy]) seedChild(ctx, agent);
		shell(SIBLING, `cat ${PATH}; git status --short`);
		shell(decoy, "head -n 5 src/other.ts | sed -n 1,2p");
		const runtime = new NativeFeedRuntime({ ...ctx.options, cwd: ctx.checkout, credentials });
		try {
			runtime.start();
			runtime.connect(ctx.fixture.clientInfo);
			const pending = runtime.share({
				recipientToken,
				kind: "reported",
				summary: "Validator contract changed.",
				references: [PATH],
			});
			deliver(
				{
					...ctx.checkpoint,
					tool_name: "mcp__pharaoh__pharaoh_share",
					tool_response: pending.content,
				},
				ctx.options,
			);
			expect(text(shell(SIBLING, "pwd"))).toContain("Validator contract changed.");
			expect(text(shell(decoy, "pwd"))).not.toContain("Validator contract changed.");
		} finally {
			runtime.close();
		}
	});
	it("withholds a prior repository after its Git configuration is retargeted", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		seedChild(ctx);
		interest(ctx);
		publish(ctx);
		writeFileSync(
			join(ctx.checkout, ".git", "config"),
			'[remote "origin"]\nurl=https://github.com/other/repo.git\n',
		);
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
	});
	it("withholds prior-branch events before background maintenance catches up", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		seedChild(ctx);
		interest(ctx);
		publish(ctx);
		const signIn = readFeedSignInGeneration(ctx.options);
		if (!signIn) throw new Error("Missing fixture sign-in");
		expect(
			ctx.store.updateProducerState({ cohort: ctx.cohort, signIn, state: { branch: "main" } }),
		).toBe(true);
		writeFileSync(join(ctx.checkout, ".git", "HEAD"), "ref: refs/heads/feature\n");
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
		expect(ctx.store.readAccessProof({ cohort: ctx.cohort })).toBeNull();
	});
	it("budgets the actual seed and gap bytes for a long repository name", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		const repo = `${"o".repeat(39)}/${"r".repeat(100)}`;
		expect(ctx.store.putAccessProof({ cohort: ctx.cohort, proof: { ...ctx.proof(), repo } })).toBe(
			true,
		);
		const seed = seedChild(ctx);
		expect(text(seed)).toContain(repo);
		expect(Buffer.byteLength(text(seed))).toBeLessThanOrEqual(300);
		interest(ctx);
		publish(ctx);
		const update = deliver(ctx.checkpoint, ctx.options);
		expect(text(update)).toContain(PRIVATE_DELTA);
		expect(Buffer.byteLength(text(update))).toBeLessThanOrEqual(300);
	});
	it("records emission only after the native transport handoff is confirmed", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		steady(() => {
			const output = runNativeFeedHook(ctx.start, ctx.options);
			expect(output).not.toBeNull();
			const file = join(feedRoot({ home: ctx.home }), "state", `${ctx.cohort}.json`);
			const before = JSON.parse(readFileSync(file, "utf8"));
			expect(
				before.recipients.find((entry: { agentId: string }) => entry.agentId === ctx.agentId)
					.emitted ?? 0,
			).toBe(0);
			if (output) confirmNativeFeedEmission(output);
			const after = JSON.parse(readFileSync(file, "utf8"));
			expect(
				after.recipients.find((entry: { agentId: string }) => entry.agentId === ctx.agentId)
					.emitted,
			).toBe(1);
		});
	});

	it("uses Codex's observed Bash payload without interpreting shell contents", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		expect(ctx.fixture.checkpoint.tool_name).toBe("Bash");
		seedChild(ctx);
		publish(ctx);
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
		expect(ctx.store.readObservations({ cohort: ctx.cohort })).toEqual([]);
		const structured = {
			...ctx.checkpoint,
			tool_name: "mcp__pharaoh__get_blast_radius",
			tool_input: { repo: REPO, entity_type: "file", entity: PATH },
		};
		expect(
			deliver(
				{ ...structured, tool_input: { ...structured.tool_input, repo: "another/repo" } },
				ctx.options,
			),
		).toBeNull();
		expect(
			deliver(
				{ ...structured, tool_input: { ...structured.tool_input, entity_type: "function" } },
				ctx.options,
			),
		).toBeNull();
		expect(
			text(
				deliver(
					{ ...structured, tool_input: { ...structured.tool_input, repo: "native-feed" } },
					ctx.options,
				),
			),
		).toContain(PRIVATE_DELTA);
		// A patch counts once Codex confirms it, as an edit of the files it names.
		const observed = () =>
			ctx.store
				.readObservations({ cohort: ctx.cohort })
				.map((entry: { kind: string; paths: string[] }) => [entry.kind, entry.paths]);
		// The readiness tool selects a file only when it carries the lookup itself.
		const lookup = { ...structured, tool_name: "mcp__pharaoh__pharaoh_local_worktree_status" };
		const reads = observed();
		deliver(lookup, ctx.options);
		expect(observed()).toEqual(reads);
		const tool_input = { ...structured.tool_input, local_context: "a".repeat(43) };
		deliver({ ...lookup, tool_input }, ctx.options);
		expect(observed()).toEqual([...reads, ["read", [PATH]]]);
		const earlier = observed();
		const patch = {
			...ctx.checkpoint,
			tool_name: "apply_patch",
			tool_input: { command: `*** Begin Patch\n*** Update File: ${PATH}\n*** End Patch\n` },
		};
		deliver({ ...patch, tool_response: "Failed to apply patch" }, ctx.options);
		expect(observed()).toEqual(earlier);
		deliver(
			{ ...patch, tool_response: `Success. Updated the following files:\nM ${PATH}` },
			ctx.options,
		);
		expect(observed()).toEqual([...earlier, ["edit", [PATH]]]);
	});

	it("keeps a late seed handoff pending, and seeds setup through a worker stall", async () => {
		// Past the quiet window at the pre-stdout recheck, the drained seed is never confirmed.
		const late = await context("codex", "codex-0.166.0.json");
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		try {
			const output = runNativeFeedHook(late.start, { ...late.options, startedAt: 0 });
			if (!output) throw new Error("Expected a start seed");
			clock.mockReturnValue(1_000);
			expect(prepareNativeFeedOutput(output)).toBe(false);
		} finally {
			clock.mockRestore();
		}
		const replay = text(deliver(late.checkpoint, late.options));
		expect(replay).toContain(REPO);
		expect(replay).toContain("Context gap");
		// A 300 ms stall inside the start boundary would drop a plain delivery's seed.
		const ctx = await context("codex", "codex-0.166.0.json");
		ctx.launch.mockImplementationOnce(() =>
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300),
		);
		seedChild(ctx);
		expect(ctx.launch).toHaveBeenCalledOnce();
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
	});

	it("uses a verified repo's exact file search to deliver the base feed without preview", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		seedChild(ctx);
		publish(ctx);
		const search = {
			...ctx.checkpoint,
			tool_name: "mcp__pharaoh__search_functions",
			tool_input: { repo: REPO, file: PATH, query: "fixture" },
		};
		expect(
			deliver(
				{ ...search, tool_input: { ...search.tool_input, repo: "another/repo" } },
				ctx.options,
			),
		).toBeNull();
		expect(text(deliver(search, ctx.options))).toContain(PRIVATE_DELTA);
	});

	it("uses structured Claude Read interest for late replay without storing returned file contents", async () => {
		const ctx = await context("claude-code", "claude-code-2.1.328.json");
		seedChild(ctx);
		publish(ctx);
		const update = deliver(
			{ ...ctx.checkpoint, tool_response: { content: "DO_NOT_PERSIST_FILE_BODY" } },
			ctx.options,
		);
		expect(text(update)).toContain(PRIVATE_DELTA);
		const state = join(feedRoot({ home: ctx.home }), "state");
		const persisted = readdirSync(state)
			.filter((name) => name.endsWith(".json"))
			.map((name) => readFileSync(join(state, name), "utf8"))
			.join("");
		expect(persisted).not.toContain("DO_NOT_PERSIST_FILE_BODY");
	});

	it("requires the current client preview choice to emit a preview notice", async () => {
		const ctx = await context("claude-code", "claude-code-2.1.328.json");
		seedChild(ctx);
		interest(ctx, ctx.rootId, SIBLING);
		const queue = (summary: string) =>
			ctx.store.publishFinding({
				cohort: ctx.cohort,
				rootId: ctx.rootId,
				agentId: SIBLING,
				previewOnly: true,
				kind: "fact",
				summary,
				references: [PATH],
			});
		expect(queue("First preview")).not.toBeNull();
		setNativeFeedPreviewEnabled("codex", true, { home: ctx.home });
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
		setNativeFeedPreviewEnabled("claude-code", true, { home: ctx.home });
		expect(text(deliver(ctx.checkpoint, ctx.options))).toContain("First preview");
		expect(queue("Second preview")).not.toBeNull();
		setNativeFeedPreviewEnabled("claude-code", false, { home: ctx.home });
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
	});

	it("renders one saved-change notice per packet and keeps the base fallback after opt-out", async () => {
		const ctx = await context("claude-code", "claude-code-2.1.328.json");
		seedChild(ctx);
		interest(ctx, ctx.rootId, SIBLING);
		const queue = (dedupeKey: string, summary: string) => {
			const transition = {
				cohort: ctx.cohort,
				rootId: ctx.rootId,
				agentId: SIBLING,
				dedupeKey,
				references: [PATH],
			};
			expect(
				ctx.store.publishFinding({
					...transition,
					kind: "invalidation",
					summary: "Saved file changed.",
				}),
			).not.toBeNull();
			expect(
				ctx.store.publishFinding({ ...transition, kind: "fact", previewOnly: true, summary }),
			).not.toBeNull();
		};
		setNativeFeedPreviewEnabled("claude-code", true, { home: ctx.home });
		queue("a".repeat(64), "Saved exports added First (interface).");
		const preview = text(deliver(ctx.checkpoint, ctx.options));
		expect(preview).toContain("Saved exports added First (interface).");
		expect(preview).not.toContain("Saved file changed.");
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();

		queue("b".repeat(64), "Saved exports added Second (interface).");
		setNativeFeedPreviewEnabled("claude-code", false, { home: ctx.home });
		const base = text(deliver(ctx.checkpoint, ctx.options));
		expect(base).toContain("Saved file changed.");
		expect(base).not.toContain("Saved exports added Second (interface).");
	});

	it("watches only a bound hosted module success and routes map facts to that preview child", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		const scope = { cohort: ctx.cohort, rootId: ctx.rootId, agentId: ctx.agentId };
		const authorizationIdentity = ctx.store.currentAuthorizationIdentity(scope);
		if (!authorizationIdentity) throw new Error("Fixture feed access was unavailable");
		const current = { cohort: ctx.cohort, authorizationIdentity };
		const module = "auth";
		const marker = { version: 1, repo: REPO, module };
		const valid = {
			...ctx.checkpoint,
			tool_name: "mcp__pharaoh__get_module_context",
			tool_input: { repo: REPO, module },
			tool_response: { _meta: { "pharaoh/hosted-module-watch-v1": marker } },
		};
		seedChild(ctx);
		deliver(valid, ctx.options);
		expect(ctx.store.readHostedModuleWatches(current)).toEqual([]);
		setNativeFeedPreviewEnabled("codex", true, { home: ctx.home });
		for (const event of [
			{ ...valid, tool_response: { content: [{ type: "text", text: JSON.stringify(marker) }] } },
			{ ...valid, tool_response: [{ type: "text", text: hostedModuleWatchText(REPO, module) }] },
			{ ...valid, tool_response: { ...valid.tool_response, isError: true } },
			{ ...valid, tool_input: { repo: "another/repo", module } },
			{ ...valid, tool_input: { repo: REPO, module: "another" } },
			{ ...valid, agent_id: undefined },
		])
			deliver(event, ctx.options);
		expect(ctx.store.readHostedModuleWatches(current)).toEqual([]);
		deliver(valid, ctx.options);
		expect(ctx.store.readHostedModuleWatches(current)).toEqual([module]);

		const publication = {
			commit: "a".repeat(40),
			signature: "a".repeat(16),
			generation: 7,
			time: "2026-11-19T00:00:00Z",
			modules: [{ module, edges: [] }],
		};
		expect(ctx.store.applyHostedModulePublication({ ...current, publication })).toBe(true);
		expect(text(deliver(ctx.checkpoint, ctx.options))).toBe("");
		expect(
			ctx.store.applyHostedModulePublication({
				...current,
				publication: {
					...publication,
					commit: "b".repeat(40),
					time: "2026-11-19T00:01:00Z",
					modules: [{ module, edges: [["auth", "db"]] }],
				},
			}),
		).toBe(true);
		expect(text(deliver({ ...ctx.checkpoint, agent_id: SIBLING }, ctx.options))).not.toContain(
			"Published default branch",
		);
		setNativeFeedPreviewEnabled("codex", false, { home: ctx.home });
		expect(text(deliver(ctx.checkpoint, ctx.options))).toBe("");
		setNativeFeedPreviewEnabled("codex", true, { home: ctx.home });
		expect(text(deliver(ctx.checkpoint, ctx.options))).toContain(
			"Published default branch g7: auth dependencies changed.",
		);
		expect(ctx.store.retireHostedModuleNotices(current)).toBe(true);
		expect(text(deliver(ctx.checkpoint, ctx.options))).toBe("");
	});

	it("admits only an exact standalone hosted success in Claude's content-array response", async () => {
		const ctx = await context("claude-code", "claude-code-2.1.328.json");
		const authorizationIdentity = ctx.store.currentAuthorizationIdentity({ cohort: ctx.cohort });
		if (!authorizationIdentity) throw new Error("Fixture feed access was unavailable");
		const watches = () =>
			ctx.store.readHostedModuleWatches({ cohort: ctx.cohort, authorizationIdentity });
		const body = { type: "text", text: "# Module: auth\n\nHosted result." };
		const receipt = {
			type: "text",
			text: '[pharaoh/hosted-module-watch-v1] {"version":1,"repo":"fixture/native-feed","module":"auth"}',
		};
		const hook = {
			...ctx.checkpoint,
			tool_name: "mcp__pharaoh__get_module_context",
			tool_input: { repo: REPO, module: "auth" },
			tool_response: [body, receipt],
		};
		seedChild(ctx);
		deliver(hook, ctx.options);
		expect(watches()).toEqual([]);
		setNativeFeedPreviewEnabled("claude-code", true, { home: ctx.home });

		for (const tool_response of [
			[receipt],
			[{ ...body, text: `${body.text}\n${receipt.text}` }],
			[body, { ...receipt, text: `${receipt.text}\n` }],
			[body, { ...receipt, annotations: { audience: ["assistant"] } }],
			[body, { type: "text", text: hostedModuleWatchText("other/repo", "auth") }],
			[body, { type: "text", text: hostedModuleWatchText(REPO, "other") }],
			[body, receipt, receipt],
			[body, receipt, { ...receipt, text: "[pharaoh/hosted-module-watch-v0] {}" }],
			[{ ...body, isError: true }, receipt],
			{ content: [body, receipt] },
		])
			deliver({ ...hook, tool_response }, ctx.options);
		deliver({ ...hook, tool_input: { repo: "native-feed", module: "auth" } }, ctx.options);
		deliver({ ...hook, agent_id: undefined }, ctx.options);
		expect(watches()).toEqual([]);

		deliver(hook, ctx.options);
		expect(watches()).toEqual(["auth"]);
	});
});

// Only the network-independent hostname/OS contract is simulated. The signed-in
// cohort, git directory, scoped store, claims and native output paths are real.
describe("opt-in sibling save hook", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const enable = (os = "darwin") => {
		Object.defineProperty(process, "platform", { ...platform, value: os });
		vi.stubEnv("PHARAOH_NATIVE_SIBLING_SAVES", "1");
	};
	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
		vi.unstubAllEnvs();
	});
	async function workers(client: Client = "claude-code", version = "2.1.328") {
		enable();
		const ctx = await context(client, `${client}-${version}.json`);
		const hostInstance = "1".repeat(64);
		Object.assign(ctx.options, { hostInstance });
		ctx.store.recordFeedConnection({ ...ctx.connection, hostInstance });
		mkdirSync(join(ctx.checkout, "src"));
		const path = join(ctx.checkout, PATH);
		writeFileSync(path, "new");
		seedChild(ctx);
		seedChild(ctx, SIBLING);
		const checkpoint = {
			...ctx.checkpoint,
			agent_id: SIBLING,
			tool_name: "Bash",
			tool_input: { command: "pwd" },
			tool_response: "ok",
			tool_use_id: "call_2",
		};
		const saved = {
			...ctx.checkpoint,
			tool_name: "Write",
			tool_use_id: "call_1",
			tool_input: { file_path: path, content: "new" },
			tool_response: {
				filePath: path,
				type: "create",
				content: "new",
				originalFile: null,
				structuredPatch: [],
				userModified: false,
			},
		};
		return { ctx, path, saved, checkpoint };
	}
	it("delivers and confirms a native Write to a sibling that never selected the file", async () => {
		const { ctx, saved, checkpoint } = await workers();
		expect(text(deliver(saved, ctx.options))).not.toContain("Sibling saved");
		expect(text(deliver(checkpoint, ctx.options))).toContain('Sibling saved "src/example.ts"');
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
		expect(text(deliver(saved, ctx.options))).not.toContain("Sibling saved");
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
	});
	it("qualifies a typed Edit and preserves a known pre-stdout claim for retry", async () => {
		const { ctx, saved, checkpoint, path } = await workers();
		deliver(
			{
				...saved,
				tool_name: "Edit",
				tool_input: { file_path: path, old_string: "old", new_string: "new" },
				tool_response: {
					filePath: path,
					oldString: "old",
					newString: "new",
					structuredPatch: [],
					originalFile: "old",
					replaceAll: false,
					userModified: false,
				},
			},
			ctx.options,
		);
		steady(() => {
			const claimed = runNativeFeedHook(checkpoint, ctx.options)!;
			expect(text(claimed)).toContain("Sibling saved");
			vi.stubEnv("PHARAOH_NATIVE_SIBLING_SAVES", "0");
			expect(prepareNativeFeedOutput(claimed)).toBe(false);
			expect(text(claimed)).toBe("");
		});
		vi.stubEnv("PHARAOH_NATIVE_SIBLING_SAVES", "1");
		expect(text(deliver(checkpoint, ctx.options))).toContain("Sibling saved");
	});
	it("keeps mixed version, disabled, unscoped and unproven writes out", async () => {
		const { ctx, path, saved, checkpoint } = await workers();
		deliver(saved, { ...ctx.options, hostInstance: "2".repeat(64) });
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
		// The unrepresented process neither sends nor withdraws the genuine worker.
		deliver({ ...saved, tool_use_id: "genuine" }, ctx.options);
		expect(text(deliver(checkpoint, ctx.options))).toContain("Sibling saved");
		const alias = join(ctx.checkout, "symlink.ts");
		symlinkSync(path, alias);
		const nested = join(ctx.checkout, "nested", "inside.ts");
		mkdirSync(join(ctx.checkout, "nested", ".git"), { recursive: true });
		writeFileSync(nested, "new");
		for (const [i, delta] of [
			{ agent_id: undefined },
			{ tool_use_id: undefined },
			{ tool_name: "Bash" },
			{ tool_name: "MultiEdit" },
			{ tool_response: { filePath: path } },
			{ tool_response: { ...saved.tool_response, isError: true } },
			{ tool_response: { ...saved.tool_response, userModified: true } },
			{ tool_response: { ...saved.tool_response, filePath: join(ctx.checkout, "other") } },
			{
				tool_input: { ...saved.tool_input, file_path: alias },
				tool_response: { ...saved.tool_response, filePath: alias },
			},
			{
				tool_input: { ...saved.tool_input, file_path: nested },
				tool_response: { ...saved.tool_response, filePath: nested },
			},
		].entries()) {
			deliver({ ...saved, tool_use_id: `invalid${i}`, ...delta }, ctx.options);
		}
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
		vi.stubEnv("PHARAOH_NATIVE_SIBLING_SAVES", "0");
		deliver({ ...saved, tool_use_id: "disabled" }, ctx.options);
		enable("linux");
		deliver({ ...saved, tool_use_id: "unsupported-os" }, ctx.options);
		enable();
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
		ctx.store.recordFeedConnection({
			...ctx.connection,
			id: randomUUID(),
			clientVersion: "2.1.334",
		});
		deliver({ ...saved, tool_use_id: "mixed" }, ctx.options);
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
	});
	it("counts a verified save near the deadline and never replays it", async () => {
		const { ctx, saved, checkpoint } = await workers();
		const clock = vi.spyOn(performance, "now").mockReturnValue(143);
		try {
			deliver(saved, { ...ctx.options, startedAt: 0 });
		} finally {
			clock.mockRestore();
		}
		const [cohort] = nativeFeedStatus(ctx.options).cohorts;
		expect(cohort.siblingSaves?.runs[0]?.deadlineMisses).toBe(1);
		deliver(saved, ctx.options);
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
	});
	it("rechecks pilot eligibility if maintenance disables it during the saving hook", async () => {
		const { ctx, saved, checkpoint } = await workers();
		deliver(saved, {
			...ctx.options,
			launch: () => setNativeFeedEnabled("claude-code", false, { home: ctx.home }),
		});
		setNativeFeedEnabled("claude-code", true, { home: ctx.home });
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
	});
	it("rechecks real checkout revision between assembly and stdout", async () => {
		const { ctx, saved, checkpoint } = await workers();
		deliver(saved, ctx.options);
		steady(() => {
			const output = runNativeFeedHook(checkpoint, ctx.options)!;
			expect(text(output)).toContain("Sibling saved");
			const ordinary = runNativeFeedHook({ ...ctx.start, agent_id: "other-worker" }, ctx.options)!;
			expect(text(ordinary)).toContain("recipientToken=");
			writeFileSync(join(ctx.checkout, ".git", "HEAD"), "ref: refs/heads/another\n");
			expect(prepareNativeFeedOutput(ordinary)).toBe(false);
			expect(prepareNativeFeedOutput(output)).toBe(false);
			expect(text(output)).toBe("");
		});
	});
	it("does not attribute a Codex patch even when the namesake local file exists", async () => {
		const { ctx, path, saved, checkpoint } = await workers("codex", "0.166.0");
		deliver(
			{
				...saved,
				tool_name: "apply_patch",
				tool_input: {
					command: `*** Begin Patch\n*** Update File: ${path}\n@@\n-old\n+new\n*** End Patch`,
				},
				tool_response: `Success. Updated the following files:\nM ${path}`,
			},
			ctx.options,
		);
		expect(text(deliver(checkpoint, ctx.options))).not.toContain("Sibling saved");
	});
});
