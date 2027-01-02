/**
 * Native hook boundary tests use sanitized release profiles, each recorded by an interactive
 * check or the mock-model release harness, and real isolated feed state.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setNativeFeedEnabled } from "../runtime/feed-hooks.mjs";
import { readFeedSignInGeneration, resolveFeedProfile } from "../runtime/feed-identity.mjs";
import { feedRoot } from "../runtime/feed-io.mjs";
import {
	classifyFeedProfile,
	DENIED_FEED_VERSIONS,
	isLaterPatch,
	LATER_PATCHES_FROM,
	TESTED_FEED_PROFILES,
} from "../runtime/feed-profiles.mjs";
import { liveRecapRevision, summarizeFeedRuns } from "../runtime/feed-recap.mjs";
import type { FeedAccessProof } from "../runtime/feed-store.mjs";
import { nativeFeedArguments } from "../runtime/launcher-v1.mjs";
import {
	confirmNativeFeedEmission,
	prepareNativeFeedOutput,
	runNativeFeedHook,
} from "../runtime/native-feed-hook.mjs";
import { readCredentials } from "../src/credentials.js";
import { NATIVE_SHARE_TOOL, NativeFeedRuntime } from "../src/native-feed.js";

import {
	claudeReleases,
	coldHook,
	fixtureConnection,
	fixtureProof,
	nativeInstallation,
	registration,
	server as SERVER,
} from "./native-feed-test-support.js";

type Client = "codex" | "claude-code";
interface Fixture {
	clientInfo: { name: string; version: string };
	start: Record<string, unknown>;
	checkpoint: Record<string, unknown>;
}
// Exact versions are a VISION rule: qualifying one must be a visible change here. The daily
// release check appends to these lines.
const RELEASES: Record<Client, string> = {
	codex:
		"0.166.0 0.174.0 0.175.0 0.176.0 0.176.1 0.177.0 0.177.1 0.177.3 0.177.4 0.178.0 0.179.0 0.180.0",
	"claude-code":
		"2.1.327 2.1.328 2.1.330 2.1.332 2.1.334 2.1.335 2.1.336 2.1.337 2.1.339 2.1.340 2.1.341 2.1.345 2.1.346 2.1.347 2.1.348 2.1.349 2.1.350 2.1.351 2.1.354 2.1.355 2.1.356 2.1.357 2.1.358",
};
const profiles = (["codex", "claude-code"] as const).flatMap((client) =>
	RELEASES[client]
		.split(" ")
		.map((version) => ({ client, version, file: `${client}-${version}.json` })),
);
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
	let clock = Date.now();
	const install = await nativeInstallation(() => clock, REPO, "fixture-access", client);
	const { home, checkout, credentialsPath, generation: signIn, cohort, store } = install;
	homes.push(home);
	writeFileSync(join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
	const { name, version: clientVersion } = fixture.clientInfo;
	const connection = fixtureConnection(cohort, signIn, checkout, { client, name, clientVersion });
	expect(store.recordFeedConnection(connection)).toBe(true);
	const proof = (): FeedAccessProof =>
		fixtureProof(signIn, checkout, clock, { owner: 456, repo: REPO, epoch: 1 });
	if (withProof) expect(store.putAccessProof({ cohort, proof: proof() })).toBe(true);
	const launch = vi.fn();
	const scope = { client, registration, server: SERVER, serverArgv: [], home, credentialsPath };
	const options = { ...scope, now: () => clock, launch };
	const start = { ...fixture.start, cwd: checkout };
	const checkpoint = {
		...fixture.checkpoint,
		cwd: checkout,
		...(client === "claude-code" ? { tool_input: { file_path: join(checkout, PATH) } } : {}),
	};
	const setup = { home, checkout, fixture, connection, cohort, store, proof, options, launch };
	const ids = { rootId: String(start.session_id), agentId: String(start.agent_id) };
	const advance = (ms: number) => (clock += ms);
	return { ...setup, ...ids, start, checkpoint, advance };
}

type Context = Awaited<ReturnType<typeof context>>;
/** A seeded child's share token, and the connected proxy it shares through. */
function shareRuntime(ctx: Context) {
	const recipientToken = /recipientToken=([a-f0-9-]{36})/.exec(text(seedChild(ctx)))?.[1];
	const credentials = readCredentials(ctx.options.credentialsPath);
	if (!recipientToken || !credentials) throw new Error("Missing native child fixture");
	const runtime = new NativeFeedRuntime({ ...ctx.options, cwd: ctx.checkout, credentials });
	onTestFinished(() => runtime.close());
	runtime.start();
	runtime.connect(ctx.fixture.clientInfo);
	/** The child's own hook sees the share tool answer, as the client reports it. */
	const answered = (tool_response: unknown) =>
		deliver(
			{ ...ctx.checkpoint, tool_name: "mcp__pharaoh__pharaoh_share", tool_response },
			ctx.options,
		);
	return { recipientToken, runtime, answered };
}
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
	const root = { cohort: ctx.cohort, rootId, checkout: ctx.checkout };
	expect(ctx.store.registerFeedRoot(root)).toBe(true);
	expect(ctx.store.registerRecipient({ ...root, agentId, interests: [PATH] })).toBe(true);
}
function publish(ctx: Context, summary = PRIVATE_DELTA, rootId = ctx.rootId) {
	interest(ctx, rootId, SIBLING);
	const provenance = { head: "1234567890abcdef", fingerprint: "fixture-fingerprint" };
	const report = { kind: "reported", summary, references: [PATH], provenance } as const;
	const scope = { cohort: ctx.cohort, rootId, agentId: SIBLING };
	expect(ctx.store.publishFinding({ ...scope, ...report })).not.toBeNull();
}
/** Save the server's proof that this sign-in may read `repo`. */
function prove(ctx: Context, repo = REPO) {
	const proof = { ...ctx.proof(), repo };
	expect(ctx.store.putAccessProof({ cohort: ctx.cohort, proof })).toBe(true);
}

/** A seeded child (Codex by default) that cares about a saved PATH, one sibling update waiting. */
async function waiting(summary?: string, client: Client = "codex", file = "codex-0.166.0.json") {
	const ctx = await context(client, file);
	mkdirSync(join(ctx.checkout, "src"));
	writeFileSync(join(ctx.checkout, PATH), "fixture");
	seedChild(ctx);
	interest(ctx);
	publish(ctx, summary);
	return ctx;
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

/** The files a recorded payload's worker hears reports about. */
function interests(ctx: Context): string[] {
	const state = join(feedRoot({ home: ctx.home }), "state", `${ctx.cohort}.json`);
	const { recipients } = JSON.parse(readFileSync(state, "utf8"));
	return recipients.find((row: { agentId: string }) => row.agentId === ctx.checkpoint.agent_id)
		.interests;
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
		const again = (change: object) => deliver({ ...read, ...change }, ctx.options);
		again({});
		again({
			tool_name: "mcp__pharaoh__get_blast_radius",
			tool_input: { repo: REPO, entity_type: "file", entity: PATH },
			tool_use_id: "file-selector",
		});
		again({ tool_response: { success: false }, tool_use_id: "failed-read" });
		const other = { file: { filePath: join(ctx.checkout, "other.ts") } };
		again({ tool_response: other, tool_use_id: "mismatched-read" });
		// Matching relative strings from a subdirectory cannot corroborate the root-relative notice.
		again({
			cwd: join(ctx.checkout, "src"),
			tool_input: { file_path: PATH },
			tool_response: { file: { filePath: PATH } },
			tool_use_id: "relative-read",
		});
		expect(singleRecap(ctx).followups.read).toBe(0);
		ctx.advance(1);
		again({ tool_use_id: "second-read" });
		expect(singleRecap(ctx).followups.read).toBe(1);
	});

	/** Breaks when: a worker stall past the hook's 150 ms quiet window empties the notice a test checks. */
	it("keeps the notice under test when the worker stalls past the hook's quiet window", async () => {
		const ctx = await waiting();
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
		const ctx = await waiting();
		const nested = join(ctx.checkout, "src");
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
		// The worker still hears reports about the files an accepted patch named.
		expect(interests(ctx)).toContain(changed);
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
		const ctx = await waiting(PRIVATE_DELTA, client, file);
		const otherRoot = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		interest(ctx, otherRoot);
		expect(text(deliver({ ...ctx.checkpoint, session_id: otherRoot }, ctx.options))).not.toContain(
			PRIVATE_DELTA,
		);
		expect(deliver({ ...ctx.checkpoint, agent_id: undefined }, ctx.options)).toBeNull();
		expect(text(deliver(ctx.checkpoint, ctx.options))).toContain(PRIVATE_DELTA);
	});

	it("suppresses an unknown negotiated profile and a saved opt-out", async () => {
		const ctx = await waiting(PRIVATE_DELTA, client, file);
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
		prove(ctx);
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
		prove(ctx);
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
			prove(ctx);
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
		const names = { codex: "codex-mcp-client", "claude-code": "claude-code" };
		expect(TESTED_FEED_PROFILES.map(({ name, version }) => `${name}@${version}`)).toEqual(
			profiles.map(({ client, version }) => `${names[client]}@${version}`),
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
		const ctx = await waiting("Contract update.");
		const boundary = { cohort: ctx.cohort, event: "PostToolUse", now: Date.now() };
		expect(resolveFeedProfile({ ...ctx.options, ...boundary }).admit).toBe(true);
		const child = coldHook(ctx.checkpoint, ctx.options);
		expect(child.status, child.stderr).toBe(0);
		expect(child.stdout).toContain("Contract update.");
	});
	// A portable command (synced Claude Code settings) names no registration: the launcher adds
	// this machine's, so every runtime's hook gets one, and a machine that never registered
	// (or another machine's registration) delivers nothing.
	it("runs this machine's registration when its command names none", async () => {
		const ctx = await waiting("Contract update.");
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
		const { recipientToken, runtime, answered } = shareRuntime(ctx);
		const summary = "Validator contract changed.";
		const report = { kind: "reported", summary, references: [PATH] };
		expect(runtime.share(report).isError).toBe(true);
		const pending = runtime.share({ ...report, recipientToken });
		expect(pending.isError).not.toBe(true);
		const reply = pending.content.find((block) => block.type === "text");
		if (!reply || reply.type !== "text") throw new Error("Missing share receipt");
		expect(JSON.parse(reply.text).state).toBe("awaiting_child_hook");
		answered(client === "claude-code" ? pending.content : pending);
		interest(ctx, ctx.rootId, SIBLING);
		const sibling = deliver({ ...ctx.checkpoint, agent_id: SIBLING }, ctx.options);
		expect(text(sibling)).toContain("Validator contract changed.");
	});
	it("names why a report was refused, and publishes the longest report the schema allows", async () => {
		// Stage 1 (2026-12-04): 83 of 91 worker reports drew one message. 43 had braces; 40 more
		// passed the tool's 240-character schema yet formatted past the store's 160-byte event.
		const ctx = await context("claude-code", "claude-code-2.1.334.json");
		const { recipientToken, runtime, answered } = shareRuntime(ctx);
		const report = (summary: string, references = ["src/provider.mjs"], token = recipientToken) =>
			runtime.share({ recipientToken: token, kind: "reported", summary, references });
		const share = (...args: Parameters<typeof report>) => report(...args)._meta?.errorCode;
		const { properties } = NATIVE_SHARE_TOOL.inputSchema;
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
		answered(longest.content);
		interest(ctx, ctx.rootId, SIBLING);
		expect(text(deliver({ ...ctx.checkpoint, agent_id: SIBLING }, ctx.options))).toContain(
			"a".repeat(121),
		);
		runtime.close();
		expect(share("Status moved.")).toBe("share_unavailable");
	});
	it("routes a report to a sibling that read the file only with cat", async () => {
		// debug-share 9eeb7dec (0.3.100, Claude Code 2.1.334): an accepted report on
		// src/provider.mjs never reached the worker that had only cat'ed that file.
		const ctx = await context("claude-code", "claude-code-2.1.334.json");
		mkdirSync(join(ctx.checkout, "src"));
		for (const name of ["example.ts", "other.ts"])
			writeFileSync(join(ctx.checkout, "src", name), "Fixture.\n");
		const { recipientToken, runtime, answered } = shareRuntime(ctx);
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
		const summary = "Validator contract changed.";
		const pending = runtime.share({
			...{ recipientToken, kind: "reported", summary, references: [PATH] },
		});
		answered(pending.content);
		expect(text(shell(SIBLING, "pwd"))).toContain("Validator contract changed.");
		expect(text(shell(decoy, "pwd"))).not.toContain("Validator contract changed.");
	});
	it("withholds a prior repository after its Git configuration is retargeted", async () => {
		const ctx = await waiting();
		writeFileSync(
			join(ctx.checkout, ".git", "config"),
			'[remote "origin"]\nurl=https://github.com/other/repo.git\n',
		);
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
	});
	it("withholds prior-branch events before background maintenance catches up", async () => {
		const ctx = await waiting();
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
		prove(ctx, repo);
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
			const emitted = () =>
				JSON.parse(readFileSync(file, "utf8")).recipients.find(
					(entry: { agentId: string }) => entry.agentId === ctx.agentId,
				).emitted;
			expect(emitted() ?? 0).toBe(0);
			if (output) confirmNativeFeedEmission(output);
			expect(emitted()).toBe(1);
		});
	});

	it("uses Codex's observed Bash payload without interpreting shell contents", async () => {
		const ctx = await context("codex", "codex-0.166.0.json");
		expect(ctx.fixture.checkpoint.tool_name).toBe("Bash");
		seedChild(ctx);
		publish(ctx);
		expect(deliver(ctx.checkpoint, ctx.options)).toBeNull();
		expect(interests(ctx)).toEqual([]);
		const structured = {
			...ctx.checkpoint,
			tool_name: "mcp__pharaoh__get_blast_radius",
			tool_input: { repo: REPO, entity_type: "file", entity: PATH },
		};
		const looksUp = (change: object) =>
			deliver({ ...structured, tool_input: { ...structured.tool_input, ...change } }, ctx.options);
		expect(looksUp({ repo: "another/repo" })).toBeNull();
		expect(looksUp({ entity_type: "function" })).toBeNull();
		expect(text(looksUp({ repo: "native-feed" }))).toContain(PRIVATE_DELTA);
		// The readiness tool selects a file only when it carries the lookup itself.
		const looked = { ...structured.tool_input, entity: "src/looked-up.ts" };
		const lookup = { ...structured, tool_name: "mcp__pharaoh__pharaoh_local_worktree_status" };
		deliver({ ...lookup, tool_input: looked }, ctx.options);
		expect(interests(ctx)).not.toContain("src/looked-up.ts");
		deliver({ ...lookup, tool_input: { ...looked, local_context: "a".repeat(43) } }, ctx.options);
		expect(interests(ctx)).toContain("src/looked-up.ts");
		// A patch counts once Codex confirms it, for the files it names.
		const file = "src/patched.ts";
		const patch = {
			...ctx.checkpoint,
			tool_name: "apply_patch",
			tool_input: { command: `*** Begin Patch\n*** Update File: ${file}\n*** End Patch\n` },
		};
		deliver({ ...patch, tool_response: "Failed to apply patch" }, ctx.options);
		expect(interests(ctx)).not.toContain(file);
		deliver(
			{ ...patch, tool_response: `Success. Updated the following files:\nM ${file}` },
			ctx.options,
		);
		expect(interests(ctx)).toContain(file);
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

	it("uses a verified repo's exact file search to deliver the feed", async () => {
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
});
