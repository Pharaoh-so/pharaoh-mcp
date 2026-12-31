/** Native scope needs a harmless attachment proof and an exact, later local call. */
import * as child from "node:child_process";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import {
	chmodSync,
	existsSync,
	type FSWatcher,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	watch,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	assertMemoryActivationCompatible,
	memoryActivePath,
	memoryClientRoot,
} from "../project-memory/client-settings.mjs";
import { setMemoryInstallScope } from "../project-memory/install-scope.mjs";
import {
	conversationMemoryBinding,
	markSessionLocal,
	sessionLocalSensitivity,
} from "../project-memory/local.mjs";
import { writeHookPreferences } from "../project-memory/preferences.mjs";
import {
	admitAppMemoryCall,
	consumeLocalWorktreeContext,
	consumeNativeMemoryCall,
	handleLocalWorktreeHook,
	type LocalRuntimeGeneration,
	localWorktreeBinding,
	localWorktreeClaimCurrent,
	localWorktreeDiagnosticsReady,
	localWorktreeShellReady,
	memoryRuntimeStates,
	nativeMemoryCallCurrent,
	nativeMemoryRuntimeBinding,
	observeRuntimeGeneration,
	recordDeliveredLocalWorktreeAnswer,
	releaseRuntimeGeneration,
	runHook,
	runtimeConversationBinding,
	verifiedSessionRuntime,
	verifyRuntimeSession,
} from "../runtime/local-worktree-hook.mjs";
import { handoffDeadline, syncLocalWorktreeHooks } from "../runtime/runtime-hooks.mjs";
import { readRuntimeJSON, runtimeLock } from "../runtime/runtime-storage.mjs";
import { configureClients } from "../src/client-install.js";
import { visualRequest } from "../src/design-first-prompt.js";
import type { CheckoutEvidence } from "../src/local/dispatch.js";
import * as local from "../src/local/scope.js";
import { captureLocalSnapshot } from "../src/local/snapshot.js";
import { checkoutFixture, temporaryHome } from "./fixtures/handoff-install.js";
import {
	activate,
	claudeHookFixture,
	handoffFixtureAnalyzer,
	indexedSignIn,
	memoryRuntime,
} from "./fixtures/memory-runtime.js";
import { fixtureCredentials } from "./native-feed-test-support.js";

vi.mock("node:child_process", async (load) => ({ ...(await load<object>()) }));
vi.mock("node:fs", async (load) => ({ ...(await load<object>()), watch: vi.fn() }));

const START = Date.now();
const APPROVAL_MS = 30 * 60_000;
const checkout = {
	root: "/private/worktree",
	repoSlug: "example/work",
	worktreeId: "b".repeat(64),
	device: "1",
	inode: "1",
};
const launch = "/private/managed/dist/index.js";
const credentials = { refresh_token: "test-refresh", sse_url: "https://example.test/sse" };
const query = {
	repo: checkout.repoSlug,
	entity: "src/edited.ts:localOnly",
	entity_type: "function",
};
const turn = { session_id: "session-one", prompt_id: "prompt-one", cwd: checkout.root };
const tool = {
	hook_event_name: "PreToolUse",
	tool_name: "mcp__pharaoh__get_blast_radius",
	tool_use_id: "native-call-one",
	mcp_server: { name: "pharaoh", source: "user" },
};
const status = {
	...tool,
	tool_name: "mcp__pharaoh__pharaoh_local_worktree_status",
	tool_use_id: "native-scope-probe",
};
const memoryTool = {
	...tool,
	tool_name: "mcp__pharaoh__pharaoh_memory_recall",
	tool_use_id: "native-memory-call",
};
const clients = ["claude-code", "codex"] as const;
const claudeSources = ["local", "user"] as const;
const otherServers = (source: string) => [
	...[source === "local" ? "user" : "local", "project", undefined, "unknown"].map((source) => ({
		name: "pharaoh",
		source,
	})),
	{ name: "other", source },
];
type HookOptions = Parameters<typeof handleLocalWorktreeHook>[1];

describe.skipIf(process.platform === "win32")("linked Claude launches", () => {
	const client = "claude-code";
	let home: string;
	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-links-")));
		vi.stubGlobal(Symbol.for("pharaoh.launcher"), { path: launch });
	});
	afterEach(() => {
		setMemoryInstallScope();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		rmSync(home, { recursive: true, force: true });
	});
	const variants = [false, true];
	const git = (root: string, ...args: string[]) =>
		execFileSync("git", ["-C", root, ...args], {
			encoding: "utf8",
			stdio: "pipe",
			env: { HOME: home, PATH: process.env.PATH },
		}).trim();
	function commit(root: string, contents: string) {
		writeFileSync(join(root, "sample.ts"), contents);
		git(root, "add", "sample.ts");
		const identity = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];
		git(root, ...identity, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
		return git(root, "rev-parse", "HEAD");
	}
	function worktrees(main: string, bare: boolean, ...roots: string[]) {
		git(main, "symbolic-ref", "HEAD", "refs/heads/main");
		const base = commit(main, "main");
		const parent = bare ? join(main, "parent.git") : main;
		if (bare) {
			git(main, "clone", "--bare", "-q", main, parent);
			git(parent, "remote", "set-url", "origin", "https://github.com/example/work.git");
		}
		for (const root of roots) {
			git(parent, "worktree", "add", "-q", "--detach", root);
			mkdirSync(join(root, "src/lib"), { recursive: true });
		}
		return { parent, base };
	}
	function family(bare = false) {
		const [a, b, other] = ["one", "two", "other"].map((name) => join(home, name));
		const primary = join(home, "main");
		git(home, "init", "-q", primary);
		const { parent: main } = worktrees(primary, bare, a, b, other);
		const dir = join(home, "custom");
		mkdirSync(dir);
		const env = { CLAUDE_CONFIG_DIR: dir };
		const profile = join(dir, "settings.json");
		const local = (root: string) => join(root, ".claude/settings.local.json");
		const sync = (root: string, remove = false, node = process.execPath) =>
			syncLocalWorktreeHooks(client, remove ? null : launch, {
				home,
				env,
				scope: { kind: "local", root },
				viaLauncher: true,
				node,
			});
		const cwd = vi.spyOn(process, "cwd");
		const handle = vi.fn();
		const verify = vi.fn(() => [client]);
		const repaired = vi.fn();
		const repairClaudeDiscovery = async () => {
			await Promise.resolve();
			repaired();
		};
		async function invoke(argv: string[], start: string, current = start, payload: object = {}) {
			cwd.mockReturnValue(current);
			handle.mockClear();
			const readInput = vi.fn(async () => ({
				...turn,
				cwd: current,
				hook_event_name: "SessionStart",
				...payload,
			}));
			const output = await runHook(
				client,
				async () => ({
					verifiedCodingClients: verify,
					installedLocalAnalyzer: handle,
					resolveLocalCheckout: () => ({ kind: "unavailable" }),
				}),
				{
					argv,
					home,
					repairClaudeDiscovery,
					env: { ...env, CLAUDE_PROJECT_DIR: start },
					readInput,
				},
			);
			return [
				readInput.mock.calls.length,
				handle.mock.calls.length,
				handle.mock.calls.length ? undefined : output,
			];
		}
		const native = (root: string) => [
			client,
			"--pharaoh-local-worktree-v1",
			"--install-scope",
			"local",
			"--install-root",
			root,
		];
		return { main, a, b, other, profile, local, sync, invoke, native, verify, repaired, dir, env };
	}
	const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
	const write = (path: string, data: object) => writeFileSync(path, JSON.stringify(data));
	function args(group: { hooks: { command: string }[] }) {
		return Array.from(
			group.hooks[0].command.matchAll(/'([^']*)'|([^ ]+)/g),
			(match) => match[1] ?? match[2],
		).slice(4);
	}
	const silent = [0, 0, undefined];
	const once = [1, 1, undefined];

	it.each(
		variants,
	)("shares one profile command across equivalent Node paths (alias first %s)", async (aliasFirst) => {
		const { a, b, sync, profile, invoke } = family();
		const alias = join(home, "alternate node");
		symlinkSync(process.execPath, alias);
		sync(a, false, aliasFirst ? alias : process.execPath);
		sync(b, false, aliasFirst ? process.execPath : alias);
		const groups = read(profile).hooks.SessionStart;
		expect(groups).toHaveLength(1);
		expect(groups[0].hooks[0].command).toContain(`'${alias}'`);
		const command = args(groups[0]);
		for (const root of [a, b]) expect(await invoke(command, join(root, "src/lib"))).toEqual(once);
		sync(a, true);
		expect(await invoke(command, join(b, "src/lib"))).toEqual(once);
	});

	it("keeps the profile alias when the previous Node binary disappears", async () => {
		const { a, profile, sync, invoke } = family();
		const node = process.execPath,
			old = join(home, "node-v1"),
			alias = join(home, "node");
		writeFileSync(old, "");
		symlinkSync(old, alias);
		try {
			process.execPath = old;
			sync(a, false, alias);
		} finally {
			process.execPath = node;
		}
		rmSync(old);
		rmSync(alias);
		symlinkSync(node, alias);
		sync(a, false, alias);
		const [slot] = read(profile).hooks.SessionStart;
		expect(slot.hooks[0].command).toContain(`'${alias}'`);
		expect(await invoke(args(slot), join(a, "src"))).toEqual(once);
	});
	it("binds inherited native hooks to launch even after cd and awaits native repair", async () => {
		const { main, a, invoke, native, verify, repaired } = family();
		expect(await invoke(native(main), join(a, "src"), main)).toEqual(silent);
		expect(await invoke(native(a), a)).toEqual(once);
		expect(verify).toHaveBeenCalledOnce();
		expect(repaired).toHaveBeenCalledBefore(verify);
	});
	it.each(variants)("dispatches one selected subfolder event with bare parent %s", async (bare) => {
		const { main, a, b, other, profile, sync, invoke, native, verify } = family(bare);
		if (!bare) {
			sync(main);
			expect(existsSync(profile)).toBe(false);
		}
		sync(a);
		sync(b);
		const groups = read(profile).hooks.SessionStart;
		expect(groups).toHaveLength(1);
		const command = args(groups[0]);
		const start = join(a, "src/lib");
		for (const path of [main, a, join(other, "src")])
			expect(await invoke(command, path)).toEqual(silent);
		if (!bare) {
			expect(await invoke(command, start, main)).toEqual(silent);
			expect(await invoke(native(main), start, main)).toEqual(silent);
			expect(await invoke(native(main), start)).toEqual(silent);
		}
		expect(await invoke(command, start)).toEqual(once);
		expect(await invoke(native(a), start)).toEqual(silent);
		expect(await invoke(command, join(b, "src"))).toEqual(once);
		verify.mockReturnValueOnce([]);
		expect(await invoke(command, start)).toEqual(silent);
		for (const payload of [{ cwd: b }, { hook_event_name: "Stop" }])
			expect(await invoke(command, start, start, payload)).toEqual([1, 0, undefined]);
		git(home, "init", "-q", start);
		expect(await invoke(command, start)).toEqual(silent);
		sync(a, true);
		expect(read(profile).hooks.SessionStart).toHaveLength(1);
		renameSync(b, `${b}-old`);
		git(main, "worktree", "add", "--force", "-q", "--detach", b);
		mkdirSync(join(b, "src"));
		expect(await invoke(command, join(b, "src"))).toEqual(silent);
		sync(b, true);
		expect(read(profile).hooks.SessionStart).toBeUndefined();
	});
	it("revokes loaded commands before stdin independently for both live groups", async () => {
		const { a, profile, sync, local, invoke } = family();
		sync(a);
		const start = join(a, "src/lib");
		const hooks = read(profile).hooks;
		const graph = args(hooks.PreToolUse[0]);
		const edit = args(hooks.PreToolUse[1]);
		const event = { ...status, tool_input: {} };
		expect(await invoke(graph, start, start, event)).toEqual(once);
		expect(await invoke(edit, start, start, event)).toEqual([1, 0, undefined]);
		const change = { ...event, tool_name: "Edit", tool_input: { file_path: join(a, "x.ts") } };
		const prompt = { hook_event_name: "UserPromptSubmit", prompt: "test" };
		expect(await invoke(edit, start, start, change)).toEqual(once);
		expect(await invoke(args(hooks.UserPromptSubmit[0]), start, start, prompt)).toEqual(once);
		for (const path of [profile, local(a)]) {
			const original = read(path);
			for (const change of ["remove", "edit", "duplicate", "disabled", "all"]) {
				const next = structuredClone(original);
				const groups = next.hooks.PreToolUse;
				if (change === "remove") groups.pop();
				if (change === "edit") groups[1].hooks[0].timeout++;
				if (change === "duplicate") groups.push(groups[1]);
				if (change === "disabled") groups[1].enabled = false;
				if (change === "all") next.disableAllHooks = true;
				write(path, next);
				expect(await invoke(edit, start, start, event)).toEqual(silent);
				if (change !== "all") expect(await invoke(graph, start, start, event)).toEqual(once);
				write(path, original);
			}
		}
		delete hooks.UserPromptSubmit;
		write(profile, { hooks, statusLine: { type: "command", command: "custom" } });
		sync(a);
		expect(read(profile).hooks.UserPromptSubmit).toBeUndefined();
		sync(a, true);
		expect(read(profile).statusLine.command).toBe("custom");
	});
	function linkedFixture(bare: boolean) {
		vi.unstubAllGlobals();
		const fixture = claudeHookFixture(home, true, credentials);
		const main = fixture.root;
		const a = join(home, "linked checkout");
		const cwd = join(a, "src/lib");
		const { parent, base } = worktrees(main, bare, a);
		const admin = git(a, "rev-parse", "--absolute-git-dir");
		return { ...fixture, main, parent, a, cwd, admin, base };
	}
	it("stops at bare storage inside a verified ordinary checkout", () => {
		const { main, parent, admin, connect } = linkedFixture(true);
		const { resolveCheckout } = connect(main);
		for (const path of [parent, join(parent, "objects"), admin]) {
			expect.soft(resolveCheckout(path).kind, path).not.toBe("checkout");
		}
	});
	it("ascends through ordinary files named HEAD, objects and refs", () => {
		const { main, connect } = linkedFixture(true);
		const { resolveCheckout } = connect(main);
		const nested = join(main, "documents");
		mkdirSync(nested);
		writeFileSync(join(nested, "HEAD"), "contents");
		const expected = resolveCheckout(main);
		expect(resolveCheckout(nested)).toEqual(expected);
		for (const name of ["objects", "refs"]) writeFileSync(join(nested, name), "contents");
		expect(resolveCheckout(nested)).toEqual(expected);
	});
	function verifiedLinkedCheckout(path: string) {
		const reader = handoffFixtureAnalyzer().analyzer.reader;
		const current = () => local.resolveLocalCheckout(path, reader);
		const evidence = current();
		if (evidence.kind !== "checkout") throw new Error("Missing linked checkout");
		return { reader, current, evidence, checkout: evidence.checkout };
	}
	it.each([
		"--merge",
		"--apply",
	])("knows a stopped rebase from a checkout with no branch (%s)", (kind) => {
		const { a, cwd, base } = linkedFixture(true);
		git(a, "config", "user.name", "Fixture");
		git(a, "config", "user.email", "test@example.invalid");
		const upstream = commit(a, "upstream");
		git(a, "switch", "-q", "-c", "topic", base);
		commit(a, "topic");
		const { reader, checkout } = verifiedLinkedCheckout(cwd);
		const read = () => local.readHandoffGitHead(checkout, reader, performance.now() + 8000);
		expect(read()).toMatchObject({ branch: "topic" });
		expect(() => git(a, "rebase", kind, upstream)).toThrow();
		expect(read()).toEqual({ branch: null, head: upstream, shallow: false, rebasing: true });
		git(a, "rebase", "--abort");
		expect(read()).not.toHaveProperty("rebasing");
		git(a, "switch", "-q", "--detach");
		expect(read()).not.toHaveProperty("rebasing");
	});
	it("reads the linked index, detached commit and separate main history from bare storage", () => {
		const { a, cwd, base } = linkedFixture(true);
		const head = commit(a, "linked");
		const blob = git(a, "rev-parse", "HEAD:sample.ts");
		const path = "src/lib/pending.ts";
		writeFileSync(join(a, path), "staged");
		git(a, "add", path);
		const staged = git(a, "rev-parse", ":" + path);
		writeFileSync(join(a, path), "saved");
		const { reader, checkout } = verifiedLinkedCheckout(cwd);
		expect(checkout).toMatchObject({ root: a, repoSlug: "example/work" });
		const deadline = performance.now() + 8000;
		expect(local.readHandoffGitHead(checkout, reader, deadline)).toEqual({
			branch: null,
			head,
			shallow: false,
		});
		expect(local.readHandoffCommitTree(checkout, reader, head, deadline)?.get("sample.ts")).toBe(
			"100644 " + blob,
		);
		expect(
			local
				.readHandoffBlobs(checkout, reader, new Set([blob]), 100, deadline)
				?.get(blob)
				?.toString(),
		).toBe("linked");
		expect(local.readLocalHistory(checkout, reader, "sample.ts", deadline)).toMatchObject({
			ref: "main",
			head: base,
			commits: [{ sha: base }],
		});
		const inventory = local.listSavedCheckoutPaths(checkout, reader, deadline);
		expect(inventory?.indexEntries.get(path)).toBe("100644 " + staged);
		expect(inventory?.paths).toContain(path);
		expect(readFileSync(join(checkout.root, path), "utf8")).toBe("saved");
	});
	it("reads what matters most in a checkout above the file limit", async () => {
		const { a } = linkedFixture(true);
		const { reader, checkout } = verifiedLinkedCheckout(a);
		const add = (path: string, text = "") => {
			mkdirSync(dirname(join(a, path)), { recursive: true });
			writeFileSync(join(a, path), text);
		};
		const { signal } = new AbortController();
		const capture = (mode?: "design" | "one-hop", first?: string[], large?: boolean) =>
			captureLocalSnapshot(checkout, reader, signal, mode, undefined, first, large);
		// Named to sort last, where a plain cut-off would drop them.
		const kept = ["zz/caller.ts", "zz/package.json", "zz/theme.css"];
		for (const path of kept) add(path, "{}");
		for (let i = 0; i < 2_100; i++) add(`a/tests/t${i}.ts`);
		const asked = "a/tests/t2099.ts";

		const design = await capture("design", [asked]);
		const paths = [...design.sources.keys(), ...design.configFiles.keys()];
		expect(paths).toEqual(expect.arrayContaining([...kept, asked]));
		expect(paths.length).toBeLessThanOrEqual(2_048);
		expect(design).toMatchObject({ incomplete: true, leftOut: expect.any(Array) });
		expect(design.leftOut?.every((path) => path.startsWith("a/tests/"))).toBe(true);
		expect((await capture()).incomplete).toBe(true);
		// Exact callers never come from tests, so naming the unread ones keeps that answer whole.
		const exact = await capture("one-hop");
		expect(exact.sources.has("zz/caller.ts")).toBe(true);
		expect(exact.incomplete).toBe(false);
		expect(exact.omittedSources?.length).toBeGreaterThan(50);

		// Too much production code: the files around the question win, and the answer is partial.
		for (let i = 0; i < 2_100; i++) add(`b/f${i}.ts`);
		add("zz.ts");
		// A bare name is no file, and a file at the top says nothing about distant folders.
		for (const first of [["zz/new.tsx"], ["zz/new.tsx", "run"], ["zz/new.tsx", "top.ts"]]) {
			const near = await capture("design", first);
			expect(near.sources.has("zz/caller.ts")).toBe(true);
			expect(near.leftOut?.some((path) => path.startsWith("b/"))).toBe(true);
		}
		expect((await capture("design", ["top.ts"])).sources.has("zz.ts")).toBe(true);

		// An analyzer for large repos gets every file, over several runs of the reader.
		const large = await capture(undefined, [asked], true);
		expect(large.sources.size).toBeGreaterThan(4_200);
		expect(large).toMatchObject({ incomplete: false });
		expect(large.leftOut).toBeUndefined();
		expect((await capture("one-hop", [asked], true)).omittedSources).toBeUndefined();
		// More bytes than one run returns. The asked-for file survives a full capture.
		for (let i = 0; i < 40; i++) add(`c/big${i}.ts`, " ".repeat(900_000));
		const bytes = async (big: boolean) => {
			const { sources } = await capture(undefined, ["c/big39.ts"], big);
			expect(sources.has("c/big39.ts")).toBe(true);
			return [...sources.values()].reduce((sum, source) => sum + source.byteLength, 0);
		};
		expect(await bytes(true)).toBeGreaterThan(36_000_000);
		expect(await bytes(false)).toBeLessThanOrEqual(32 * 1024 * 1024);
	});
	it.each([
		900_000, 450_000,
	])("keeps nearer files first when files of %i bytes fill several runs", async (size) => {
		const { a } = linkedFixture(true);
		const { reader, checkout } = verifiedLinkedCheckout(a);
		const add = (path: string, bytes: number) => {
			mkdirSync(dirname(join(a, path)), { recursive: true });
			writeFileSync(join(a, path), "");
			truncateSync(join(a, path), bytes);
		};
		// The first run fills up on near files, and the second returns as much from far ones.
		const near = Array.from({ length: 40_500_000 / size }, (_, i) => `near/b${i}.ts`);
		for (let i = 0; i < 1_900; i++) add(`near/a${i}.ts`, 0);
		for (const path of near) add(path, size);
		add("near/huge.ts", 1_100_000);
		for (let i = 0; i < 180_000_000 / size; i++) add(`zz/far/deep/f${i}.ts`, size);
		const run = vi.spyOn(child, "spawn");
		onTestFinished(() => run.mockRestore());
		const capture = async (mode?: "design" | "one-hop", large?: boolean) => {
			run.mockClear();
			const { signal } = new AbortController();
			const asked = ["near/a0.ts"];
			const { sources, incomplete } = await captureLocalSnapshot(
				...[checkout, reader, signal, mode, undefined, asked, large],
			);
			let bytes = 0;
			for (const source of sources.values()) bytes += source.byteLength;
			expect(sources.has("near/huge.ts")).toBe(false);
			expect(incomplete).toBe(true);
			return { sources, bytes, runs: run.mock.calls.filter(([file]) => file === reader).length };
		};
		for (const mode of [undefined, "one-hop"] as const) {
			const { sources, bytes, runs } = await capture(mode, true);
			expect(near.filter((path) => !sources.has(path))).toEqual([]);
			// Two runs, then one more for what they refused. The far files never all fit.
			expect(runs).toBe(3);
			expect(bytes).toBeLessThanOrEqual(60 * 1024 * 1024);
			expect(bytes).toBeGreaterThan(60 * 1024 * 1024 - 1_000_000);
		}
		// One run holds all a standard capture may keep, so nothing is read twice.
		for (const mode of [undefined, "design"] as const) {
			const { bytes, runs } = await capture(mode);
			expect(runs).toBe(1);
			expect(bytes).toBeGreaterThan(32 * 1024 * 1024 - 1_000_000);
		}
	});
	it("preserves one-hop saved paths, callers and omissions across the entry limit", async () => {
		const { a, parent } = linkedFixture(true);
		const { reader, checkout } = verifiedLinkedCheckout(a);
		const deps = join(a, "node_modules");
		const ignore = join(a, ".gitignore");
		const visible = "node_modules/visible.ts";
		const caller = "export function savedCaller() { return target(); }";
		writeFileSync(join(a, "sample.ts"), caller);
		const saved = () => local.listSavedCheckoutPaths(checkout, reader);
		const direct = () => local.listOneHopCheckoutPaths(checkout, reader);
		const capture = (inventory?: ReturnType<typeof saved>) =>
			captureLocalSnapshot(checkout, reader, new AbortController().signal, "one-hop", inventory);
		async function compare(omitted?: string, installed = false) {
			const parked = join(home, "installed");
			if (installed) renameSync(deps, parked);
			const control = saved();
			if (!control) throw new Error("Missing saved walk control");
			const { fingerprint, omittedSources, incomplete } = await capture(control);
			if (installed) renameSync(parked, deps);
			expect(direct()).toEqual(control);
			const snapshot = await capture();
			expect(snapshot.fingerprint).toBe(fingerprint);
			expect(snapshot.omittedSources).toEqual(omittedSources);
			expect(snapshot.incomplete).toBe(incomplete);
			expect(snapshot.incomplete).toBe(false);
			expect(snapshot.omittedSources).toEqual(omitted ? [omitted] : undefined);
			expect(new TextDecoder().decode(snapshot.sources.get("sample.ts"))).toBe(caller);
		}
		// A refused file stays known: a source by its path, a config as doubt over every import.
		const refused = [(await capture()).fingerprint];
		for (const [file, config, expected] of [
			["src/lib/big.ts", undefined, { omittedSources: ["src/lib/big.ts"] }],
			["tsconfig.json", undefined, { configReadRefused: true }],
			["base.json", '{ "extends": "./base.json" }', { configReadRefused: true }],
		] as const) {
			writeFileSync(join(a, file), " ".repeat(1_000_001));
			if (config) writeFileSync(join(a, "tsconfig.json"), config);
			const { fingerprint, incomplete, omittedSources, configReadRefused } = await capture();
			expect({ incomplete, omittedSources, configReadRefused }).toEqual({
				incomplete: true,
				...expected,
			});
			refused.push(fingerprint);
			rmSync(join(a, file));
			rmSync(join(a, "tsconfig.json"), { force: true });
		}
		expect(new Set(refused).size).toBe(4);
		// A linked config in a test folder casts no doubt, until a config outside that folder extends it.
		const fixture = "tests/fixtures/app";
		mkdirSync(join(a, fixture), { recursive: true });
		writeFileSync(join(a, fixture, "tsconfig.json"), '{ "extends": "./tsconfig.base.json" }');
		symlinkSync("../base.json", join(a, fixture, "tsconfig.base.json"));
		const doubt = async () => (await capture()).configReadRefused;
		expect(await doubt()).toBeUndefined();
		for (const base of ["tsconfig.base.json", "tsconfig.json"]) {
			writeFileSync(join(a, "tsconfig.json"), JSON.stringify({ extends: `./${fixture}/${base}` }));
			expect(await doubt()).toBe(true);
		}
		rmSync(join(a, "tsconfig.json"));
		rmSync(join(a, "tests"), { recursive: true });
		mkdirSync(deps);
		writeFileSync(join(a, visible), "target();");
		const include = "node_modules/*\n!node_modules/visible.ts\n";
		writeFileSync(ignore, include);
		await compare(visible);
		writeFileSync(ignore, "node_modules/\n");
		git(a, "add", "-f", visible);
		await compare(visible);
		renameSync(join(a, visible), join(home, "missing.ts"));
		await compare();
		renameSync(join(home, "missing.ts"), join(a, visible));
		git(a, "rm", "--cached", visible);
		// Count the directories and .git as well as regular files.
		const entries = fs.readdirSync(a, { recursive: true }).length;
		for (let i = entries; i < 25_000; i++) writeFileSync(join(deps, String(i)), "");
		expect(saved()?.paths).toContain("sample.ts");
		writeFileSync(join(deps, "extra"), "");
		expect(saved()).toBeUndefined();
		git(a, "add", "-f", visible);
		await expect(capture()).rejects.toThrow("Worktree inventory unavailable");
		git(a, "rm", "--cached", visible);
		writeFileSync(ignore, include);
		expect(direct()).toBeUndefined();
		writeFileSync(ignore, "node_modules/\n");
		await compare(undefined, true);
		writeFileSync(join(a, "pending.ts"), "target();");
		git(a, "add", "-N", "pending.ts");
		await compare(undefined, true);
		git(parent, "worktree", "add", "-q", "--detach", join(a, "nested"));
		await compare(undefined, true);
		const blob = git(a, "rev-parse", "HEAD:sample.ts");
		const hidden = "nested/hidden.ts";
		git(a, "update-index", "--add", "--cacheinfo", "100644", blob, hidden);
		await compare(hidden, true);
		renameSync(join(a, "nested"), join(home, "outside"));
		symlinkSync(join(home, "outside"), join(a, "nested"));
		symlinkSync(join(home, "absent"), join(a, "src/.gitignore"));
		await compare(hidden, true);
	});
	it("rechecks bare config, origin, overrides and both reciprocal links before reading", () => {
		const { a, parent, admin } = linkedFixture(true);
		const { reader, current, evidence, checkout } = verifiedLinkedCheckout(a);
		const head = git(a, "rev-parse", "HEAD");
		const blob = git(a, "rev-parse", "HEAD:sample.ts");
		const config = join(parent, "config");
		const valid = readFileSync(config, "utf8");
		const withoutBare = valid.replace(/^\s*bare\s*=\s*true\s*$/im, "");
		expect(withoutBare).not.toBe(valid);
		function rejects(path: string, text: string, originChanged = false) {
			const original = readFileSync(path);
			writeFileSync(path, text);
			try {
				if (!originChanged) expect(current().kind).not.toBe("checkout");
				expect(local.sameLocalCheckout(checkout, reader)).toBe(false);
				const deadline = performance.now() + 5000;
				expect(local.listSavedCheckoutPaths(checkout, reader, deadline)).toBeUndefined();
				expect(local.readHandoffGitHead(checkout, reader, deadline)).toBeUndefined();
				expect(local.readHandoffCommitTree(checkout, reader, head, deadline)).toBeUndefined();
				expect(
					local.readHandoffBlobs(checkout, reader, new Set([blob]), 100, deadline),
				).toBeUndefined();
				expect(local.readLocalHistory(checkout, reader, "sample.ts", deadline)).toBeUndefined();
			} finally {
				writeFileSync(path, original);
			}
			expect(current()).toEqual(evidence);
		}
		rejects(join(admin, "gitdir"), join(home, "checkout/.git"));
		rejects(join(admin, "commondir"), "../../objects");
		rejects(config, withoutBare);
		for (const value of ["false", "maybe", "false\n bare = true"])
			rejects(config, withoutBare + "\n[core]\n bare = " + value + "\n");
		rejects(config, valid + "\n[include]\n path = extra\n");
		rejects(config, valid.replace("example/work", "example/other"), true);
		writeFileSync(join(admin, "config.worktree"), "[core]\n ignorecase = true\n");
		rejects(config, valid + "\n[extensions]\n worktreeConfig = true\n");
	});
	it("accepts only the inert config.worktree settings desktop apps write", () => {
		const { a, admin } = linkedFixture(false);
		const { reader, evidence } = verifiedLinkedCheckout(a);
		git(a, "config", "extensions.worktreeConfig", "true");
		git(a, "config", "--worktree", "core.longpaths", "true");
		git(a, "config", "--worktree", "core.hooksPath", "C:\\made up\\hooks");
		const saved = readFileSync(join(admin, "config.worktree"), "utf8");
		const accepted = [
			saved,
			"",
			"[codex]\n localEnvironmentConfigPath = /made up/env.toml\n",
			"[core]\n\thooksPath = /made up/.git/hooks\n\tuntrackedCache = true\n",
			'[core]\r\n  longpaths = true\r\n  hooksPath = "C:\\\\made up\\\\hooks"\r\n',
			"[Core]\n\tHOOKSPATH=hooks\n\tLongPaths = off",
		];
		const refused = [
			"[core]\n\tfsmonitor = /made/up\n",
			"[core]\n\tworktree = /made/up\n",
			"[core]\n\tlongpaths = true\n\tlongPaths = true\n",
			"[core]\n\tlongpaths = true\n[core]\n\tuntrackedCache = true\n",
			"[codex]\n localEnvironmentConfigPath = /a\n[core]\n\tlongpaths = true\n",
			"[core]\n\tlongpaths = true\n[include]\n\tpath = extra\n",
			'[includeIf "gitdir:/"]\n\tpath = extra\n',
			'[core "x"]\n\tlongpaths = true\n',
			"[core] longpaths = true\n",
			"\tlongpaths = true\n",
			"[core]\n\tlongpaths\n",
			"[core]\n\tuntrackedCache = keep\n",
			"[core]\n\tlongpaths = true # note\n",
			"[core]\n\t; note\n",
			"[core]\n\thooksPath =\n",
			"[core]\n\thooksPath = /a;b\n",
			"[core]\n\thooksPath = C:\\made\n",
			"[core]\n\thooksPath = /a\\\n\tfsmonitor = /b\n",
			'[core]\n\thooksPath = "/a\\n"\n',
			'[core]\n\thooksPath = "/a" b\n',
			"[core]\n\thooksPath = /a\u0001\n",
		];
		const kinds = (texts: string[]) =>
			texts.map((text) => {
				writeFileSync(join(admin, "config.worktree"), text);
				const current = local.resolveLocalCheckout(a, reader);
				return [text, current.kind === "checkout" && current];
			});
		expect(kinds(accepted)).toEqual(accepted.map((text) => [text, evidence]));
		expect(kinds(refused)).toEqual(refused.map((text) => [text, false]));
	});
	it.each(
		variants,
	)("runs a compiled profile command once in a real linked subfolder with the local registration (bare %s)", (bare) => {
		const { a, cwd, profile, connect } = linkedFixture(bare);
		const scope = { kind: "local" as const, root: a };
		const settings = {
			home,
			scope,
			env: { HOME: home, PATH: process.env.PATH, CLAUDE_PROJECT_DIR: cwd },
		};
		const installed = join(home, "hook-fixture");
		const launch = {
			command: process.execPath,
			args: [join(installed, "dist/index.js"), "--install-scope", "local", "--install-root", a],
		};
		expect(
			configureClients([{ client, path: profile, cli: "claude" }], launch, settings)[0].status,
		).toBe("configured");
		syncLocalWorktreeHooks(client, join(installed, "runtime/local-worktree-hook.mjs"), settings);
		const { generation } = connect(a);
		const hooks = read(join(home, ".claude/settings.json")).hooks;
		const run = (event: object, group: { hooks: { command: string }[] }) =>
			execFileSync("/bin/sh", ["-c", group.hooks[0].command], {
				env: settings.env,
				cwd,
				encoding: "utf8",
				timeout: 5000,
				input: JSON.stringify({ ...turn, ...event, cwd }),
			});
		const output = run({ hook_event_name: "UserPromptSubmit" }, hooks.UserPromptSubmit[0]);
		const challenge = /challenge: "([A-Za-z0-9_-]{43})"/.exec(
			JSON.parse(output).hookSpecificOutput.additionalContext,
		)?.[1];
		expect(challenge).toBeTruthy();
		expect(
			run(
				{ ...status, mcp_server: { name: "pharaoh", source: "local" }, tool_input: { challenge } },
				hooks.PreToolUse[0],
			),
		).toBe("");
		expect(verifyRuntimeSession(generation, challenge)?.checkout.root).toBe(a);
	});
	it("preserves a user disable and a removed profile slot across retries", () => {
		const { a, b, sync, profile } = family();
		write(profile, { disableAllHooks: true });
		sync(a);
		expect(read(profile)).toEqual({ disableAllHooks: true });
		write(profile, {});
		sync(a);
		const next = read(profile);
		delete next.hooks.SessionStart;
		next.hooks.PreToolUse[1].hooks[0].enabled = false;
		write(profile, next);
		sync(b);
		sync(a, true);
		sync(b, true);
		sync(b);
		expect(read(profile).hooks.SessionStart).toBeUndefined();
		expect(
			read(profile).hooks.PreToolUse.find((g: { matcher: string }) => g.matcher.includes("Edit"))
				.hooks[0].enabled,
		).toBe(false);
	});
	function interruptWrite(profile: string, after: boolean, action: () => void) {
		const original = fs.renameSync;
		const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (to !== profile) return original(from, to);
			if (after) original(from, to);
			throw new Error("interrupted");
		});
		action();
		rename.mockRestore();
	}
	it.each(variants)("settles a profile write interrupted after replacement %s", async (after) => {
		const { a, sync, profile, invoke } = family();
		interruptWrite(profile, after, () => sync(a));
		expect(existsSync(profile)).toBe(after);
		sync(a);
		const groups = read(profile).hooks.SessionStart;
		expect(groups).toHaveLength(1);
		expect(await invoke(args(groups[0]), join(a, "src"))).toEqual(once);
	});
	it("settles pending additions after an unrelated concurrent profile edit", async () => {
		const { a, profile, sync, invoke } = family();
		const original = fs.writeFileSync;
		const edit = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
			original(file, data, options);
			if (String(file).endsWith(".runtime.tmp") && String(file).startsWith(join(home, "custom/")))
				original(profile, '{"theme":"dark"}');
		});
		sync(a);
		edit.mockRestore();
		expect(read(profile)).toEqual({ theme: "dark" });
		sync(a);
		const { theme, hooks } = read(profile);
		expect(theme).toBe("dark");
		expect(hooks.SessionStart).toHaveLength(1);
		expect(await invoke(args(hooks.SessionStart[0]), join(a, "src"))).toEqual(once);
	});
	it("settles interrupted final cleanup and permits a new install", () => {
		const { a, sync, profile } = family();
		sync(a);
		interruptWrite(profile, true, () => sync(a, true));
		expect(read(profile).hooks.SessionStart).toBeUndefined();
		sync(a, true);
		sync(a);
		expect(read(profile).hooks.SessionStart).toHaveLength(1);
	});
	it("leaves a deleted profile absent on final cleanup", () => {
		const { a, sync, profile } = family();
		sync(a);
		rmSync(profile);
		sync(a, true);
		expect(existsSync(profile)).toBe(false);
	});
	it.each(variants)("keeps tracked profiles unchanged with symlinked ancestor %s", (alias) => {
		const { a, dir, env, sync } = family();
		if (alias) {
			mkdirSync(join(dir, "profiles/custom"), { recursive: true });
			symlinkSync(join(dir, "profiles"), join(home, "alias"));
			env.CLAUDE_CONFIG_DIR = join(home, "alias/custom");
		}
		const profile = join(env.CLAUDE_CONFIG_DIR, "settings.json");
		writeFileSync(profile, "{}");
		git(home, "init", "-q", dir);
		git(dir, "add", realpathSync(profile));
		sync(a);
		expect(readFileSync(profile, "utf8")).toBe("{}");
		expect(
			fs.readdirSync(memoryClientRoot(home)).filter((name) => name.startsWith("claude-linked-")),
		).toEqual([]);
		sync(a, true);
		expect(readFileSync(profile, "utf8")).toBe("{}");
	});
	it("respects disabled profile slots after replacement with a pending receipt", async () => {
		const { a, profile, invoke, native, sync } = family();
		const cwd = join(a, "src/lib");
		const start = () => invoke(native(a), cwd);
		interruptWrite(profile, false, () => sync(a));
		expect(await start()).toEqual(once);
		interruptWrite(profile, true, () => sync(a));
		const settings = read(profile);
		settings.hooks.SessionStart[0].hooks[0].enabled = false;
		write(profile, settings);
		expect(await start()).toEqual([1, 0, undefined]);
		const prompt = { hook_event_name: "UserPromptSubmit", prompt: "test" };
		expect(await invoke(native(a), cwd, cwd, prompt)).toEqual(once);
		delete settings.hooks.SessionStart;
		write(profile, settings);
		expect(await start()).toEqual([1, 0, undefined]);
	});
	it("falls back once to a live native handler when linked delivery cannot run", async () => {
		const { a, profile, local, invoke, native, sync } = family();
		const cwd = join(a, "src/lib");
		interruptWrite(profile, false, () => sync(a));
		expect(existsSync(profile)).toBe(false);
		const fromCheckout = () => invoke(native(a), cwd);
		expect(await fromCheckout()).toEqual(once);
		sync(a);
		const command = args(read(profile).hooks.SessionStart[0]);
		expect(await invoke(command, cwd)).toEqual(once);
		expect(await fromCheckout()).toEqual(silent);
		const settings = read(local(a));
		const handler = settings.hooks.SessionStart[0].hooks[0];
		handler.timeout = 45;
		write(local(a), settings);
		expect(await invoke(command, cwd)).toEqual(silent);
		expect(await fromCheckout()).toEqual(once);
		handler.enabled = false;
		write(local(a), settings);
		expect(await fromCheckout()).toEqual(silent);
	});
});

describe.skipIf(process.platform === "win32")("native local-worktree proof", () => {
	let home: string;
	let evidence: CheckoutEvidence;
	let generation: LocalRuntimeGeneration | undefined;
	const options = (now = START) => ({
		client: "claude-code" as const,
		binding: localWorktreeBinding("claude-code", launch, credentials),
		memoryRuntime: nativeMemoryRuntimeBinding("claude-code", launch),
		resolveCheckout: () => evidence,
		home,
		now,
	});
	const prompt = (identity = turn, now = START) =>
		handleLocalWorktreeHook({ ...identity, hook_event_name: "UserPromptSubmit" }, options(now))
			?.hookSpecificOutput.additionalContext ?? "";
	const getChallenge = (cue: string) => {
		const token = /challenge: "([A-Za-z0-9_-]{43})"/.exec(cue)?.[1];
		if (!token) throw new Error("Native prompt did not produce a readiness challenge.");
		return token;
	};
	const preTool = (
		args: Record<string, unknown>,
		now = START,
		overrides: Partial<typeof turn & typeof tool> = {},
	) => handleLocalWorktreeHook({ ...turn, ...tool, ...overrides, tool_input: args }, options(now));
	const runtime = (now = START) => ({ ...options(now), generation });
	const consume = (
		args: Record<string, unknown> & { local_context: string },
		connection: Parameters<typeof consumeLocalWorktreeContext>[2] = runtime(),
	) => consumeLocalWorktreeContext(args.local_context, args, connection);
	function approveProbe(
		challenge: string,
		identity: { session_id: string; cwd: string },
		hookOptions: HookOptions,
	) {
		expect(
			handleLocalWorktreeHook({ ...identity, ...status, tool_input: { challenge } }, hookOptions),
		).toBeUndefined();
	}
	function attach(cue = prompt()) {
		const challenge = getChallenge(cue);
		approveProbe(challenge, turn, options());
		const ready = verifyRuntimeSession(generation, challenge, { now: START });
		if (!ready) throw new Error("Current connection did not attach to the native turn.");
		return ready;
	}

	function recheckFixture(client: "claude-code" | "codex") {
		const before = createHash("sha256").update("before").digest("hex");
		const after = createHash("sha256").update("after").digest("hex");
		const path = "src/private-caller.ts";
		const fingerprints = new Map<string, string | null>([[path, before]]);
		const sourceTexts = new Map<string, string>();
		const reads: string[] = [];
		const visible = new Set([path]);
		const identity = { ...turn, turn_id: "codex-turn" };
		const current = {
			...options(),
			client,
			binding: localWorktreeBinding(client, launch, credentials),
			isSourcePath: (path: string) => path.endsWith(".ts"),
			readSourceFingerprints: (
				_checkout: unknown,
				paths: readonly string[],
				visit?: (path: string, bytes: Buffer) => void,
			) =>
				new Map(
					paths.flatMap((path) => {
						reads.push(path);
						const fingerprint = fingerprints.get(path);
						const text = sourceTexts.get(path);
						if (fingerprint && text !== undefined) visit?.(path, Buffer.from(text));
						return fingerprint === undefined ? [] : [[path, fingerprint] as const];
					}),
				),
			visibleSourcePaths: () => [...visible],
		};
		releaseRuntimeGeneration(generation);
		generation = observeRuntimeGeneration(client, current.binding, checkout, current);
		const handle = (input: object, now = START) =>
			handleLocalWorktreeHook({ ...identity, ...input }, { ...current, now });
		const challenge = getChallenge(
			handle({ hook_event_name: "UserPromptSubmit" })?.hookSpecificOutput.additionalContext ?? "",
		);
		approveProbe(challenge, identity, current);
		const ready = verifyRuntimeSession(generation, challenge, { now: START });
		if (!ready) throw new Error("Missing local scope");
		const args = { ...query, local_context: ready.token };
		expect(handle({ ...tool, tool_input: args })).toBeUndefined();
		const claim = consumeLocalWorktreeContext(ready.token, args, { ...current, generation });
		if (!claim) throw new Error("Missing local claim");
		const deliver = (fingerprint = before, now = START) =>
			recordDeliveredLocalWorktreeAnswer(
				claim,
				"localOnly",
				[path],
				new Map([[path, Buffer.from(fingerprint === before ? "before" : "after")]]),
				now,
				now,
			);
		const edit = (
			id: string,
			file = path,
			{ post = false, add = false, fail = false, cwd = checkout.root, now = START } = {},
		) =>
			handle(
				{
					cwd,
					hook_event_name: post ? "PostToolUse" : "PreToolUse",
					tool_use_id: id,
					...(client === "claude-code"
						? {
								tool_name: add ? "Write" : "Edit",
								tool_input: { file_path: file },
								tool_response: { success: !fail },
							}
						: {
								tool_name: "apply_patch",
								tool_input: {
									command: `*** Begin Patch\n*** ${add ? "Add" : "Update"} File: ${file}\n*** End Patch\n`,
								},
								tool_response: fail ? "Patch failed" : "Success. Updated the following files:",
							}),
				},
				now,
			);
		const claimAgain = () => {
			const approval = handle({ ...tool, tool_use_id: "another-native-call", tool_input: args });
			expect(approval).toBeUndefined();
			return consumeLocalWorktreeContext(ready.token, args, { ...current, generation });
		};
		return {
			after,
			before,
			path,
			fingerprints,
			sourceTexts,
			reads,
			visible,
			handle,
			deliver,
			edit,
			claimAgain,
		};
	}

	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-local-proof-")));
		evidence = { kind: "checkout", checkout };
		const current = options();
		generation = observeRuntimeGeneration(current.client, current.binding, checkout, current);
	});
	afterEach(() => {
		setMemoryInstallScope();
		releaseRuntimeGeneration(generation);
		rmSync(home, { recursive: true, force: true });
	});

	it("gives only the requesting Codex root a usable batch grant through a registered hook", () => {
		const fixture = checkoutFixture(temporaryHome(), "caller");
		const root = "12345678-1234-4234-8234-123456789abc";
		let n = 0;
		const ask = (prompt: string, plan = "trial", extra = {}, client = "codex") => {
			const id = `turn-${++n}`;
			return fixture.send(
				{
					hook_event_name: "UserPromptSubmit",
					prompt,
					session_id: root,
					turn_id: id,
					prompt_id: id,
					...extra,
				},
				{ plan, client },
			).context;
		};
		const seed = (client: string, task: string) => {
			const brief = {
				task,
				nextAction: "Inspect the saved caller before editing",
				selector: "target.ts:target",
			};
			const command = `Pharaoh handoff checkpoint\n${JSON.stringify(brief)}`;
			const saved = JSON.parse(ask(command, "free", { session_id: "made-up-" + client }, client));
			expect(saved.status).toBe("saved");
			return saved;
		};
		const saved = seed("claude-code", "Made-up task about a handler");
		const codex = seed("codex", "Made-up Codex-only objective");
		expect(codex.pin).not.toBe(saved.pin);
		const request = "Pick up all my Claude sessions and manage them through to completion.";
		const discovery = JSON.parse(ask("Show my saved work from Claude"));
		expect(discovery).toMatchObject({
			status: "ok",
			counts: { ready: 1 },
			tasks: [{ pin: saved.pin }],
		});
		expect(JSON.stringify(discovery)).not.toContain(codex.pin);
		expect(JSON.stringify(discovery)).not.toContain("Codex-only");
		expect(JSON.parse(ask("Show my saved work from Codex"))).toMatchObject({
			counts: { ready: 1 },
			tasks: [{ pin: codex.pin }],
		});
		const free = JSON.parse(ask("Show my saved work from Claude", "free"));
		expect(free.counts.ready).toBe(1);
		expect(free).not.toHaveProperty("tasks");
		expect(JSON.parse(ask("Pharaoh handoff tasks")).counts.ready).toBe(2);
		expect(discovery).not.toHaveProperty("grant");
		for (const extra of [
			{ permission_mode: "plan" },
			{ permission_mode: "read-only" },
			{ agent_id: "child" },
		]) {
			expect(ask(request, "trial", extra)).not.toMatch(/grant|pharaoh_handoff_batch/);
		}
		expect(JSON.parse(ask(request, "free"))).toMatchObject({ status: "denied" });
		expect(JSON.parse(ask(request.replace("all my", "all 10")))).toMatchObject({
			status: "blocked",
		});
		const issued = JSON.parse(ask(request));
		expect(issued).toMatchObject({
			status: "ok",
			count: 1,
			grant: expect.stringMatching(/^[a-zA-Z0-9_-]{32}$/),
		});
		expect(issued.message).toContain("pharaoh_handoff_batch");
		expect(issued.message).toContain(issued.grant);
		expect(JSON.parse(ask(request, "premium")).grant).toBe(issued.grant);
		const direct = { action: "batch", op: "start", grant: issued.grant };
		expect(JSON.parse(ask(`Pharaoh handoff manager\n${JSON.stringify(direct)}`))).toMatchObject({
			status: "denied",
		});
	}, 30_000);

	it.each(clients)("cues once after a real relevant save in %s", (client) => {
		const fixture = recheckFixture(client);
		const { after, before, path, fingerprints, deliver, edit } = fixture;
		edit("undelivered");
		fingerprints.set(path, after);
		expect(edit("undelivered", path, { post: true })).toBeUndefined();
		fingerprints.set(path, before);
		deliver();
		edit("noop");
		expect(edit("noop", path, { post: true })).toBeUndefined();
		edit("failed");
		fingerprints.set(path, after);
		expect(edit("failed", path, { post: true, fail: true })).toBeUndefined();
		fingerprints.set(path, before);
		edit("changed");
		fingerprints.set(path, after);
		expect(edit("changed", path, { post: true })).toEqual({
			hookSpecificOutput: {
				hookEventName: "PostToolUse",
				additionalContext:
					"Saved source changed after the earlier local Pharaoh blast-radius answer. That answer may be stale. When the related edits are saved, rerun the same local query before relying on it.",
			},
		});
		expect(edit("changed", path, { post: true })).toBeUndefined();
		deliver(after);
		edit("changed-again");
		fingerprints.set(path, before);
		expect(edit("changed-again", path, { post: true })).toBeUndefined();
	});

	it.each(clients)("requires a proven visible addition for an unknown file in %s", (client) => {
		const { after, before, fingerprints, reads, visible, deliver, edit } = recheckFixture(client);
		deliver();
		const unrelated = "src/unrelated.ts";
		fingerprints.set(unrelated, before);
		visible.add(unrelated);
		edit("unrelated-existing", unrelated, { add: true });
		fingerprints.set(unrelated, after);
		expect(edit("unrelated-existing", unrelated, { add: true, post: true })).toBeUndefined();
		const added = "src/new-caller.ts";
		fingerprints.set(added, null);
		edit("new-but-ignored", added, { add: true });
		reads.length = 0;
		fingerprints.set(added, after);
		expect(edit("new-but-ignored", added, { add: true, post: true })).toBeUndefined();
		expect(reads).not.toContain(added);
		fingerprints.set(added, null);
		edit("new", added, { add: true });
		fingerprints.set(added, after);
		visible.add(added);
		expect(
			edit("new", added, { add: true, post: true })?.hookSpecificOutput.additionalContext,
		).toContain("Saved source changed");
	});

	it.each(
		clients,
	)("cues after an existing visible file gains a call to a valid-empty target in %s", (client) => {
		const { after, before, fingerprints, sourceTexts, visible, deliver, edit } =
			recheckFixture(client);
		expect(deliver()).toBe("recorded");
		const file = "src/existing.ts";
		visible.add(file);
		fingerprints.set(file, before);
		sourceTexts.set(file, 'import { localOnly } from "./edited";');
		edit("unrelated", file);
		fingerprints.set(file, after);
		sourceTexts.set(file, 'import { localOnly } from "./edited";\n// localOnly()\n"localOnly()"');
		expect(edit("unrelated", file, { post: true })).toBeUndefined();
		edit("new-call", file);
		fingerprints.set(file, before);
		sourceTexts.set(
			file,
			'import { localOnly } from "./edited";\nexport const use = () => localOnly();',
		);
		expect(edit("new-call", file, { post: true })?.hookSpecificOutput.additionalContext).toContain(
			"Saved source changed",
		);
	});

	it.each([
		{ why: "one swap", swaps: 1, mode: 0o600, opens: 2, read: { left: 0 } },
		{ why: "three swaps", swaps: 3, mode: 0o600, opens: 4, read: { left: 0 } },
		{ why: "gives up after the last try", swaps: 9, mode: 0o600, opens: 4, read: null },
		{ why: "refuses a readable-by-others swap", swaps: 1, mode: 0o644, opens: 1, read: null },
	])("rereads a shared file replaced mid-read: $why", (row) => {
		const file = join(home, "shared.json");
		const replace = (left: number, mode: number) => {
			writeFileSync(`${file}.next`, JSON.stringify({ left }), { mode });
			renameSync(`${file}.next`, file);
		};
		replace(row.swaps, 0o600);
		let left = row.swaps;
		const original = fs.openSync;
		const open = vi.spyOn(fs, "openSync").mockImplementation((...args) => {
			if (left > 0) replace(--left, row.mode);
			return original(...args);
		});
		const read = readRuntimeJSON(file);
		const opens = open.mock.calls.length;
		open.mockRestore();
		expect({ read, opens }).toEqual({ read: row.read, opens: row.opens });
	});

	it("separates cue writes from live grants and reports a busy recorder without private details", () => {
		const { after, path, fingerprints, deliver, edit, claimAgain } = recheckFixture("claude-code");
		const directory = join(home, ".pharaoh", "local-worktree");
		runtimeLock(
			directory,
			() => {
				expect(deliver()).toBe("unavailable");
				expect(claimAgain()).toEqual(checkout);
			},
			START,
			60_000,
			"blast-rechecks.lock",
		);
		expect(deliver()).toBe("recorded");
		runtimeLock(
			directory,
			() => {
				edit("live-edit");
				fingerprints.set(path, after);
				expect(
					edit("live-edit", path, { post: true })?.hookSpecificOutput.additionalContext,
				).toContain("Saved source changed");
			},
			START,
		);
	});

	it("never cues from a save completed after the grant was revoked", () => {
		const { after, path, fingerprints, deliver, edit, handle } = recheckFixture("claude-code");
		deliver();
		edit("stale");
		handle({ hook_event_name: "Stop" });
		fingerprints.set(path, after);
		expect(edit("stale", path, { post: true })).toBeUndefined();
	});

	it("requires inactive and readable project memory state for a shell answer", () => {
		const root = join(home, "repo");
		const legacy = join(root, ".claude");
		mkdirSync(legacy, { recursive: true, mode: 0o755 });
		expect(localWorktreeShellReady(root, home)).toBe(true);
		writeFileSync(join(legacy, "settings.local.json"), "{}", { mode: 0o644 });
		expect(localWorktreeShellReady(root, home)).toBe(true);

		const memory = join(home, ".pharaoh", "project-memory-client");
		mkdirSync(memory, { recursive: true, mode: 0o700 });
		const preferences = join(memory, "hook-preferences-v1.json");
		const savePreferences = (clients: object) =>
			writeFileSync(preferences, JSON.stringify({ version: 1, clients }), { mode: 0o600 });
		savePreferences({ codex: { diagnostics: true } });
		expect(localWorktreeShellReady(root, home)).toBe(false);
		savePreferences({ codex: { memory: false, diagnostics: false } });
		expect(localWorktreeShellReady(root, home)).toBe(true);

		const activation = join(memory, "active.json");
		writeFileSync(activation, JSON.stringify({ codex: "a".repeat(64) }), { mode: 0o600 });
		expect(localWorktreeShellReady(root, home)).toBe(false);
		rmSync(activation);
		writeFileSync(preferences, "{invalid");
		expect(localWorktreeShellReady(root, home)).toBe(false);
		rmSync(preferences);

		const marker = createHash("sha256").update(`claude-code\0${root}`).digest("hex");
		const command = `node pharaoh-memory-hook.mjs # pharaoh-project-memory:${marker}`;
		writeFileSync(
			join(legacy, "settings.local.json"),
			JSON.stringify({
				hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] },
			}),
			{ mode: 0o600 },
		);
		expect(localWorktreeShellReady(root, home)).toBe(false);
	});

	it("allows resolving a split only when every unopened checkout stays compatible", () => {
		const local = { kind: "local", root: join(home, "unopened") } as const;
		const old = { codex: "a".repeat(64) };
		const next = { codex: "b".repeat(64) };
		const project = () => assertMemoryActivationCompatible(home, undefined, next);
		mkdirSync(memoryClientRoot(home), { recursive: true, mode: 0o700 });
		activate(home, old);
		activate(home, next, local);
		expect(project).not.toThrow();
		expect(() => assertMemoryActivationCompatible(home, local, next)).toThrow();
		const other = { ...local, root: join(home, "other") };
		activate(home, old, other);
		expect(project).toThrow();
		activate(home, { ...next, "claude-code": "partial" }, other);
		expect(project).toThrow();
	});

	it("stops Global delivery while this checkout still has a previous Local receipt", () => {
		const local = { kind: "local", root: checkout.root } as const;
		const current = "a".repeat(64);
		memoryRuntime(home, current);
		activate(home, { codex: current });
		const { deliver } = recheckFixture("codex");
		expect(deliver()).toBe("recorded");
		const other = "b".repeat(64);
		activate(home, { codex: other }, { ...local, root: join(home, "elsewhere") });
		expect(deliver()).toBe("recorded");
		activate(home, { codex: other }, local);
		expect(deliver()).toBe("skipped");
		activate(home, { codex: current }, local);
		expect(deliver()).toBe("recorded");
	});

	it("rechecks both Local runtimes after consumption with diagnostics off", () => {
		const local = { kind: "local", root: checkout.root } as const;
		const current = "a".repeat(64);
		memoryRuntime(home, current);
		activate(home, { codex: current, "claude-code": current }, local);
		setMemoryInstallScope(local);
		const { deliver } = recheckFixture("codex");
		setMemoryInstallScope();
		expect(deliver()).toBe("recorded");
		activate(home, { codex: current, "claude-code": "b".repeat(64) }, local);
		expect(deliver()).toBe("skipped");
		activate(home, { codex: current, "claude-code": "partial" }, local);
		expect(localWorktreeDiagnosticsReady(home, local)).toBe(false);
		expect(deliver()).toBe("skipped");
		activate(home, { codex: current }, local);
		chmodSync(memoryActivePath(memoryClientRoot(home), local), 0o644);
		expect(deliver()).toBe("skipped");
		setMemoryInstallScope({ ...local, root: "/private/another" });
		expect(observeRuntimeGeneration("codex", undefined, checkout, options())).toBeUndefined();
	});

	/** Breaks when: a memory runtime whose files differ from this package's, or that can't be
	 * read, lets local context through for any client, or a matching one withholds it. */
	it("withholds local context from every client while one memory runtime is stale", () => {
		const [older, current] = ["a".repeat(64), "b".repeat(64)];
		const states = (scope?: { kind: "local"; root: string }) =>
			memoryRuntimeStates(home, scope).map(({ state }) => state);
		expect(states()).toEqual(["absent", "absent"]);
		expect(localWorktreeDiagnosticsReady(home)).toBe(true);
		memoryRuntime(home, older, undefined, "local.mjs");
		memoryRuntime(home, current);
		activate(home, { "claude-code": older, codex: current });
		expect(states()).toEqual(["stale", "current"]);
		expect(localWorktreeDiagnosticsReady(home)).toBe(false);
		activate(home, { "claude-code": current, codex: current });
		expect(localWorktreeDiagnosticsReady(home)).toBe(true);
		activate(home, { "claude-code": current, codex: "partial" });
		expect(states()).toEqual(["unreadable", "unreadable"]);
		activate(home, { "claude-code": current, codex: current });
		const local = { kind: "local", root: join(home, "repo") } as const;
		activate(home, { codex: older }, local);
		expect(states(local)).toEqual(["current", "split"]);
		expect(localWorktreeDiagnosticsReady(home, local)).toBe(false);
		chmodSync(join(memoryClientRoot(home), current), 0o755);
		expect(states()).toEqual(["unreadable", "unreadable"]);
		expect(localWorktreeDiagnosticsReady(home)).toBe(false);
		activate(home, {});
		expect(states()).toEqual(["unreadable", "unreadable"]);
		rmSync(memoryActivePath(memoryClientRoot(home)));
		writeFileSync(
			join(memoryClientRoot(home), "hook-preferences-v1.json"),
			JSON.stringify({ version: 1, clients: { codex: { diagnostics: true } } }),
			{ mode: 0o600 },
		);
		expect(states()).toEqual(["absent", "unbound"]);
		expect(localWorktreeDiagnosticsReady(home)).toBe(false);
	});

	it.each(
		clients,
	)("accepts ordinary %s checkout settings and refuses a linked legacy file", (client) => {
		const root = join(home, "repo");
		const codex = client === "codex";
		const directory = join(root, codex ? ".codex" : ".claude");
		const settings = join(directory, codex ? "hooks.json" : "settings.local.json");
		const native = { ...options(), client };
		evidence = { kind: "checkout", checkout: { ...checkout, root } };
		mkdirSync(directory, { recursive: true, mode: 0o755 });
		const submit = () =>
			handleLocalWorktreeHook(
				{ ...turn, turn_id: "native-turn", cwd: root, hook_event_name: "UserPromptSubmit" },
				native,
			)?.hookSpecificOutput.additionalContext;
		expect(submit()).toContain("pharaoh_local_worktree_status");
		writeFileSync(settings, "{}", { mode: 0o644 });
		expect(submit()).toContain("pharaoh_local_worktree_status");
		rmSync(settings);
		const other = join(home, "settings.json");
		writeFileSync(other, "{}", { mode: 0o600 });
		symlinkSync(other, settings);
		// Linked legacy settings refuse a local grant; empty context instead of a hosted-default cue (#2120).
		expect(submit()).toBe("");
	});

	it.each(claudeSources)("honors Claude's installed %s server on both saved calls", (source) => {
		const local = source === "local";
		const { root, sibling, profile, run, connect } = claudeHookFixture(home, local, credentials);
		// Claude retains the original launch folder even when the shell changes directory.
		const execute = child.execFileSync;
		const shell = vi.spyOn(child, "execFileSync").mockImplementation(((
			file: string,
			args: string[],
			options: import("node:child_process").ExecFileSyncOptions,
		) => {
			if (file === "/bin/sh")
				options = { ...options, env: { ...options.env, CLAUDE_PROJECT_DIR: root } };
			return execute(file, args, options);
		}) as typeof execute);
		onTestFinished(() => shell.mockRestore());
		const other = connect(sibling);
		const connection = connect();
		const mcp_server = { name: "pharaoh", source };
		const rejectOtherServers = (input: object) => {
			for (const mcp_server of otherServers(source)) {
				const result = handleLocalWorktreeHook({ ...input, mcp_server }, connection);
				expect(result?.hookSpecificOutput.permissionDecision).toBe("deny");
			}
		};
		mkdirSync(join(root, "src"));
		const entry = join(home, "hook-fixture/dist/index.js");
		const clear = (term: string) => {
			const args = { repo: query.repo, terms: [term] };
			return admitAppMemoryCall(entry, "pharaoh_memory_recall", args, { home })();
		};
		for (const prompt_id of ["first", "second"]) {
			const caller = `export function ${prompt_id}() { return localOnly(); }`;
			writeFileSync(join(root, "src/edited.ts"), `export function localOnly() {}\n${caller}\n`);
			const identity = { ...turn, prompt_id, cwd: root };
			const output = run({ ...identity, hook_event_name: "UserPromptSubmit" });
			const challenge = getChallenge(JSON.parse(output).hookSpecificOutput.additionalContext);
			if (prompt_id === "first") {
				const tool_input = { repo: query.repo, terms: ["stable"] };
				const recall = () =>
					consumeNativeMemoryCall(connection.generation, "pharaoh_memory_recall", tool_input);
				expect(run({ ...identity, ...memoryTool, mcp_server, tool_input })).toBe("");
				expect(nativeMemoryCallCurrent(recall())).toBe(true);
				expect(recall()).toBeUndefined();
				// The desktop app's copy has its own record, which this server never takes.
				const app = {
					...memoryTool,
					tool_use_id: "app",
					mcp_server: { name: "pharaoh", source: "sdk" },
				};
				expect(run({ ...identity, ...app, tool_input })).toBe("");
				expect(recall()).toBeUndefined();
				expect(clear("stable")).toBe(true);
			}
			const tool_use_id = `probe-${prompt_id}`;
			const probe = { ...identity, ...status, mcp_server, tool_use_id, tool_input: { challenge } };
			rejectOtherServers(probe);
			const attach = () => verifyRuntimeSession(connection.generation, challenge);
			if (local) {
				expect(run(probe, sibling)).toBe("");
				expect(attach()).toBeUndefined();
				expect(run({ ...probe, cwd: sibling })).toBe("");
				expect(attach()).toBeUndefined();
			}
			expect(run(probe)).toBe("");
			expect(verifyRuntimeSession(other.generation, challenge)).toBeUndefined();
			const ready = attach();
			if (!ready) throw new Error("Claude status could not attach");
			const args = { ...query, local_context: ready.token, scope: "local" };
			const blast = { ...identity, ...tool, mcp_server, tool_use_id: prompt_id, tool_input: args };
			const claim = (runtime = connection) =>
				consumeLocalWorktreeContext(ready.token, args, runtime);
			rejectOtherServers(blast);
			expect(run(blast)).toBe("");
			// This chat is local now, so the app's copy holds what it recorded, and only that.
			expect([clear("stable"), clear("another question")]).toEqual([false, true]);
			expect(claim(other)).toBeUndefined();
			const claimed = claim();
			expect(claimed).toEqual(ready.checkout);
			expect(claimed && localWorktreeClaimCurrent(claimed)).toBe(true);
			expect(claim()).toBeUndefined();
			if (local && prompt_id === "second") {
				writeFileSync(profile, "{}");
				const denied = run({ ...blast, tool_use_id: "unregistered" });
				expect(JSON.parse(denied).hookSpecificOutput.permissionDecision).toBe("deny");
				expect(claim()).toBeUndefined();
			}
		}
	});

	it("grants scope only after the native probe reaches an initialized connection", () => {
		const cue = prompt();
		expect(cue).not.toContain(checkout.root);
		expect(cue).not.toContain(query.entity);
		expect(cue).not.toContain("local_context");
		const challenge = getChallenge(cue);
		expect(verifyRuntimeSession(generation, challenge, { now: START })).toBeUndefined();
		const ready = attach(cue);
		expect(runtimeConversationBinding(generation)).toEqual(ready.memoryBinding);
		expect(sessionLocalSensitivity(ready.memoryBinding, { home })).toBe("clear");
		expect(verifyRuntimeSession(generation, challenge, { now: START })).toBeUndefined();
		expect(verifiedSessionRuntime(generation, START)).toBe(true);
	});

	it.each([
		["claude-code", "global"],
		["claude-code", "local"],
		["codex", "global"],
		["codex", "local"],
	] as const)("proves ordinary %s memory before readiness on a %s install", (client, kind) => {
		const scope = kind === "local" ? { kind, root: checkout.root } : undefined;
		const source = scope ? "local" : "user";
		setMemoryInstallScope(scope);
		const unsigned = {
			...options(),
			client,
			scope,
			binding: undefined,
			memoryRuntime: nativeMemoryRuntimeBinding(client, launch, scope),
		};
		const identity = { ...turn, turn_id: "turn-one" };
		handleLocalWorktreeHook({ ...identity, hook_event_name: "UserPromptSubmit" }, unsigned);
		const connection = observeRuntimeGeneration(unsigned.client, undefined, checkout, unsigned);
		const args = {
			repo: checkout.repoSlug,
			terms: ["stable"],
			diagnostics: { taskSummary: "look up a decision" },
		};
		const request = {
			...identity,
			...memoryTool,
			mcp_server: client === "claude-code" ? { name: "pharaoh", source } : undefined,
			tool_input: args,
		};
		const consume = (input = args) =>
			consumeNativeMemoryCall(connection, "pharaoh_memory_recall", input, unsigned);
		expect(consume()).toBeUndefined();
		if (client === "claude-code") {
			for (const mcp_server of otherServers(source)) {
				expect(handleLocalWorktreeHook({ ...request, mcp_server }, unsigned)).toBeUndefined();
				expect(consume()).toBeUndefined();
			}
		}
		expect(handleLocalWorktreeHook(request, unsigned)).toBeUndefined();
		expect(consume({ ...args, terms: ["other"] })).toBeUndefined();
		const proof = consume({ diagnostics: args.diagnostics, terms: args.terms, repo: args.repo });
		expect(nativeMemoryCallCurrent(proof, { now: START })).toBe(true);
		expect(runtimeConversationBinding(connection)).toBeUndefined();
		expect(consume()).toBeUndefined();
		expect(handleLocalWorktreeHook(request, unsigned)?.hookSpecificOutput.permissionDecision).toBe(
			"deny",
		);
		handleLocalWorktreeHook({ ...identity, hook_event_name: "Stop" }, unsigned);
		expect(nativeMemoryCallCurrent(proof, { now: START })).toBe(false);
		releaseRuntimeGeneration(connection);
	});

	it("rejects ambiguous concurrent memory proofs and prevents tainted arguments at older proxies", () => {
		const args = { repo: checkout.repoSlug, terms: ["same exact request"] };
		const sibling = { ...turn, session_id: "concurrent-memory" };
		for (const identity of [turn, sibling]) {
			prompt(identity);
			expect(
				handleLocalWorktreeHook({ ...identity, ...memoryTool, tool_input: args }, options()),
			).toBeUndefined();
		}
		const recall = () =>
			consumeNativeMemoryCall(generation, "pharaoh_memory_recall", args, { now: START });
		expect(recall()).toBeUndefined();
		handleLocalWorktreeHook({ ...sibling, hook_event_name: "SessionEnd" }, options());
		const proof = recall();
		expect(nativeMemoryCallCurrent(proof, { now: START })).toBe(true);
		const binding = conversationMemoryBinding("claude-code", turn.session_id);
		expect(markSessionLocal(binding, { home })).toBe(true);
		expect(nativeMemoryCallCurrent(proof, { now: START })).toBe(false);
		const older = { ...options(), binding: undefined, memoryRuntime: undefined };
		for (const session_id of [turn.session_id, undefined]) {
			const request = { ...turn, ...memoryTool, session_id, tool_input: args };
			const result = handleLocalWorktreeHook(request, older);
			expect(result?.hookSpecificOutput.permissionDecision).toBe("deny");
		}
	});

	it("accepts one exact call after an ordinary delayed native approval", () => {
		const { token, memoryBinding } = attach();
		const args = { ...query, local_context: token, format: "rows" };
		expect(consume(args)).toBeUndefined();
		expect(preTool(args, START + 500)).toBeUndefined();
		expect(sessionLocalSensitivity(memoryBinding, { home })).toBe("local");
		const delayed = runtime(START + APPROVAL_MS);
		expect(consume({ ...args, format: "text" }, delayed)).toBeUndefined();
		expect(consume({ ...args, depth: 1 }, delayed)).toBeUndefined();
		expect(consume(args, { ...delayed, binding: "a".repeat(64) })).toBeUndefined();
		const claimed = consume(args, delayed);
		expect(claimed).toEqual(checkout);
		expect(consume(args, delayed)).toBeUndefined();
		if (!claimed) throw new Error("Native claim was unavailable.");
		expect(localWorktreeClaimCurrent(claimed, delayed.now)).toBe(true);
		const memory = join(home, ".pharaoh", "project-memory-client");
		mkdirSync(memory, { mode: 0o700 });
		const preferences = join(memory, "hook-preferences-v1.json");
		writeFileSync(
			preferences,
			JSON.stringify({ version: 1, clients: { "claude-code": { diagnostics: true } } }),
			{ mode: 0o600 },
		);
		expect(localWorktreeClaimCurrent(claimed, delayed.now)).toBe(false);
		rmSync(preferences);
		expect(localWorktreeClaimCurrent(claimed, delayed.now)).toBe(true);
		handleLocalWorktreeHook({ ...turn, hook_event_name: "Stop" }, delayed);
		expect(localWorktreeClaimCurrent(claimed, delayed.now)).toBe(false);
	});

	it("keeps a turn through a compaction, and never reopens one that ended", () => {
		const args = { ...query, local_context: attach().token };
		const memory = { terms: ["parser"], repo: checkout.repoSlug };
		const at = START + 10 * 60_000;
		const send = (event: object) =>
			handleLocalWorktreeHook({ ...turn, ...event }, options(at))?.hookSpecificOutput
				.permissionDecision;
		const recall = (session_id = turn.session_id) =>
			send({ ...memoryTool, session_id, tool_use_id: "recall", tool_input: memory });
		const compact = { hook_event_name: "SessionStart", source: "compact", prompt_id: undefined };
		send(compact);
		// Local analysis closes a session to memory, so ask for memory first.
		expect(recall()).toBeUndefined();
		expect(preTool(args, at)).toBeUndefined();
		const session_id = "no-analysis";
		prompt({ ...turn, session_id }, at);
		for (const event of [{ hook_event_name: "Stop" }, compact]) {
			send(event);
			send({ ...event, session_id });
		}
		expect(preTool(args, at, { tool_use_id: "late" })?.hookSpecificOutput.permissionDecision).toBe(
			"deny",
		);
		expect(recall(session_id)).toBe("deny");
		// With no approval for saved files left, a compaction without the turn's id ends the memory one.
		prompt({ ...turn, session_id }, at - 40 * 60_000);
		expect(recall(session_id)).toBeUndefined();
		send({ ...compact, session_id });
		expect(recall(session_id)).toBe("deny");
		send({ hook_event_name: "Stop", session_id });
		expect(recall(session_id)).toBe("deny");
	});

	it.each([
		{ why: "idle", minute: 6 },
		{ why: "idle and nearly over", minute: 26 },
		{ why: "over", minute: 1 },
	])("drops a turn that is $why before one that analysis still uses", ({ why, minute }) => {
		const args = { ...query, local_context: attach().token };
		const later = START + minute * 60_000;
		const other = (n: number, now: number) => prompt({ ...turn, session_id: `other-${n}` }, now);
		other(0, START);
		if (why === "over") {
			const ended = { ...turn, session_id: "other-0", hook_event_name: "Stop" };
			handleLocalWorktreeHook(ended, options(later));
		}
		for (let n = 1; n <= 31; n++) expect(other(n, later)).toContain("challenge");
		expect(preTool(args, later)).toBeUndefined();
	});

	it("never takes an older client's new turn for an idle one", () => {
		attach();
		const other = (n: number) => prompt({ ...turn, session_id: `other-${n}` });
		other(0);
		// An older client gives a turn 5 minutes.
		const path = join(home, ".pharaoh", "local-worktree", "grants.json");
		const table = JSON.parse(readFileSync(path, "utf8"));
		table.grants[0].expiresAt = START + 5 * 60_000;
		delete table.grants[0].issuedAt;
		writeFileSync(path, JSON.stringify(table), { mode: 0o600 });
		for (let n = 1; n <= 31; n++) other(n);
		const kept: { expiresAt: number }[] = JSON.parse(readFileSync(path, "utf8")).grants;
		expect(kept).toHaveLength(32);
		expect(kept.at(-1)?.expiresAt).toBe(START + 5 * 60_000);
	});

	it("binds exact one-hop invocation rows into the native worktree claim", () => {
		const { token } = attach();
		const args = { ...query, local_context: token, format: "rows", depth: 1, calls_only: true };
		expect(preTool(args, START + 500)).toBeUndefined();
		const delayed = runtime(START + 501);
		expect(consume({ ...args, calls_only: false }, delayed)).toBeUndefined();
		expect(consume({ ...args, depth: 2 }, delayed)).toBeUndefined();
		expect(consume(args, delayed)).toEqual(checkout);
	});

	it("denies a copied proof in another session and revokes pending approval on a new prompt", () => {
		const { token } = attach();
		const args = { ...query, local_context: token };
		const copied = preTool(args, START + 1, { session_id: "session-two" });
		expect(copied?.hookSpecificOutput.permissionDecision).toBe("deny");
		expect(preTool(args, START + 2)).toBeUndefined();
		prompt({ ...turn, prompt_id: "prompt-two" }, START + 3);
		expect(consume(args, runtime(START + 4))).toBeUndefined();
	});

	it("preserves hosted blast and recon, and denies an unproved or shadowed local tool", () => {
		const { token } = attach();
		expect(preTool({ ...query, scope: "hosted" })).toBeUndefined();
		expect(preTool(query)).toBeUndefined();
		expect(preTool({ ...query, repo: "other/work" })).toBeUndefined();
		const local = preTool({ ...query, scope: "local" });
		expect(local?.hookSpecificOutput.permissionDecision).toBe("deny");
		const recon = { repo: checkout.repoSlug, blast_radius: [{ entity: "stable" }] };
		expect(preTool(recon, START, { tool_name: "mcp__pharaoh__pharaoh_recon" })).toBeUndefined();
		const mcp_server = { name: "pharaoh", source: "project" };
		const shadowed = preTool({ ...query, local_context: token }, START, { mcp_server });
		expect(shadowed?.hookSpecificOutput.permissionDecision).toBe("deny");
		// Another server gets no retry and no hosted query: either would send it the selector.
		for (const source of ["project", "sdk"]) {
			const event = { ...turn, ...status, mcp_server: { name: "pharaoh", source } };
			for (const tool_input of [
				{ challenge: "a".repeat(43) },
				{ ...query, local_context: token },
			]) {
				const reason = handleLocalWorktreeHook({ ...event, tool_input }, options())
					?.hookSpecificOutput.permissionDecisionReason;
				expect(reason).toContain("Checking again won't change that");
				expect(reason).not.toContain("hosted");
			}
		}
	});

	it("says what clears each refusal of this client's own server", () => {
		const challenge = getChallenge(prompt());
		const refusal = (args: object, overrides: object = {}) =>
			handleLocalWorktreeHook({ ...turn, ...status, ...overrides, tool_input: args }, options())
				?.hookSpecificOutput.permissionDecisionReason;
		const guess = { ...query, local_context: "b".repeat(43) };
		expect(refusal(guess)).toContain("Call pharaoh_local_worktree_status with the challenge");
		expect(refusal({ challenge })).toBeUndefined();
		const { token } = verifyRuntimeSession(generation, challenge, { now: START }) ?? {};
		const lookup = { ...query, local_context: token };
		expect(refusal({ challenge }, { tool_use_id: "again" })).toContain("already used");
		expect(refusal(guess)).toContain("already used");
		expect(refusal({ ...lookup, extra: 1.5 })).toContain("can't use these arguments");
		expect(refusal({ ...lookup, repo: "other" })).toContain(
			`This checkout is ${checkout.repoSlug}`,
		);
		expect(refusal(lookup)).toBeUndefined();
		expect(refusal(lookup, { tool_use_id: "twice" })).toContain("hasn't run yet");
		evidence = { kind: "hosted-only" };
		expect(refusal(lookup)).toContain("isn't in a checkout");
		evidence = { kind: "checkout", checkout };
		handleLocalWorktreeHook({ ...turn, hook_event_name: "Stop" }, options());
		expect(refusal(lookup)).toContain("The next message can start a new check");
	});

	it("keeps Codex transport proofs in simultaneous sibling worktrees separate", () => {
		const sibling = { ...checkout, root: "/private/sibling", worktreeId: "d".repeat(64) };
		const codex = {
			...options(),
			client: "codex" as const,
			binding: localWorktreeBinding("codex", launch, credentials),
			resolveCheckout: (cwd: string): CheckoutEvidence => ({
				kind: "checkout",
				checkout: cwd === sibling.root ? sibling : checkout,
			}),
		};
		const sessions = [
			{ session_id: "codex-one", turn_id: "turn-one", cwd: checkout.root },
			{ session_id: "codex-two", turn_id: "turn-two", cwd: sibling.root },
		];
		const connections = [checkout, sibling].map((root) =>
			observeRuntimeGeneration(codex.client, codex.binding, root, codex),
		);
		const challenges = sessions.map((session) => {
			const cue =
				handleLocalWorktreeHook({ ...session, hook_event_name: "UserPromptSubmit" }, codex)
					?.hookSpecificOutput.additionalContext ?? "";
			const challenge = getChallenge(cue);
			approveProbe(challenge, session, codex);
			return challenge;
		});
		expect(verifyRuntimeSession(connections[0], challenges[1], { now: START })).toBeUndefined();
		const args = challenges.map((challenge, index) => {
			const ready = verifyRuntimeSession(connections[index], challenge, { now: START });
			if (!ready) throw new Error("Codex connection did not attach to its own worktree.");
			const args = { ...query, local_context: ready.token };
			expect(
				handleLocalWorktreeHook({ ...sessions[index], ...tool, tool_input: args }, codex),
			).toBeUndefined();
			return args;
		});
		const connection = (index: number) => ({ ...codex, generation: connections[index] });
		expect(consume(args[1], connection(0))).toBeUndefined();
		for (const [index, root] of [checkout, sibling].entries()) {
			expect(consume(args[index], connection(index))).toEqual(root);
			releaseRuntimeGeneration(connections[index]);
		}
	});

	it.each([
		{ from: 2_250, to: 0, open: false },
		{ from: 0, to: 2_250, open: false },
		{ from: 1_000, to: 1_000, open: false },
		{ from: 300, to: 300, open: true },
	])("ends the turn when a move's lookups are slow ($from ms, $to ms)", ({ from, to, open }) => {
		const { token } = attach();
		let clock = 0;
		const timer = vi.spyOn(performance, "now").mockImplementation(() => clock);
		const inner = `${checkout.root}/inner`;
		const move = { hook_event_name: "CwdChanged", old_cwd: checkout.root, new_cwd: inner };
		handleLocalWorktreeHook(
			{ ...turn, ...move, cwd: inner },
			{
				...options(),
				resolveCheckout: (cwd: string, _reader?: string, until = Infinity) => {
					clock = Math.min(until, clock + (cwd === inner ? to : from));
					return clock < until ? evidence : { kind: "unverified" };
				},
			},
		);
		timer.mockRestore();
		// The client stops the hook after 3 seconds, and the reset must come before that.
		expect(clock).toBeLessThan(2_000);
		const denied = preTool({ ...query, local_context: token });
		expect(denied?.hookSpecificOutput.permissionDecision).toBe(open ? undefined : "deny");
	});

	it("keeps conversation provenance after disconnection and refuses stale local proof", () => {
		const { token, memoryBinding } = attach();
		const args = { ...query, local_context: token };
		expect(preTool(args)).toBeUndefined();
		releaseRuntimeGeneration(generation);
		expect(verifiedSessionRuntime(generation, START)).toBe(false);
		expect(runtimeConversationBinding(generation)).toEqual(memoryBinding);
		expect(consume(args)).toBeUndefined();
	});

	it("refreshes a connection's sign-in binding only through a new native proof", () => {
		const prior = attach();
		const identity = { ...turn, prompt_id: "new-prompt" };
		const rotated = { ...options(), binding: "e".repeat(64) };
		const cue = handleLocalWorktreeHook(
			{ ...identity, hook_event_name: "UserPromptSubmit" },
			rotated,
		)?.hookSpecificOutput.additionalContext;
		const challenge = getChallenge(cue ?? "");
		approveProbe(challenge, identity, rotated);
		expect(verifyRuntimeSession(generation, challenge, { now: START })).toBeUndefined();
		const ready = verifyRuntimeSession(generation, challenge, {
			now: START,
			binding: rotated.binding,
		});
		expect(ready?.memoryBinding).toEqual(prior.memoryBinding);
		expect(ready?.token).not.toEqual(prior.token);
	});

	it.each([
		[5_000, true],
		[5_001, false],
	])("keeps approvals when the clock steps back %i ms: %s", (back, kept) => {
		const now = START - back;
		const args = { ...query, local_context: attach().token };
		expect(preTool(args, now) === undefined).toBe(kept);
		const input = { repo: checkout.repoSlug, terms: ["x"] };
		const signedIn = {
			...options(),
			memoryRuntime: nativeMemoryRuntimeBinding("claude-code", launch),
		};
		const connection = observeRuntimeGeneration("claude-code", undefined, checkout, signedIn);
		const identity = { ...turn, session_id: "memory-session" };
		handleLocalWorktreeHook({ ...identity, hook_event_name: "UserPromptSubmit" }, signedIn);
		const mcp_server = { name: "pharaoh", source: "user" };
		const request = { ...identity, ...memoryTool, mcp_server, tool_input: input };
		expect(handleLocalWorktreeHook(request, signedIn)).toBeUndefined();
		const call = consumeNativeMemoryCall(connection, "pharaoh_memory_recall", input, { now });
		expect(Boolean(call)).toBe(kept);
		const { after, path, fingerprints, deliver, edit } = recheckFixture("claude-code");
		expect(deliver()).toBe("recorded");
		edit("save");
		fingerprints.set(path, after);
		expect(Boolean(edit("save", path, { post: true, now }))).toBe(kept);
	});

	it("refuses approval after expiry or a worktree identity change", () => {
		const { token } = attach();
		const args = { ...query, local_context: token };
		expect(preTool(args)).toBeUndefined();
		expect(consume(args, runtime(START + APPROVAL_MS + 1))).toBeUndefined();
		evidence = { kind: "checkout", checkout: { ...checkout, worktreeId: "c".repeat(64) } };
		expect(consume(args, runtime(START + 1000))).toBeUndefined();
	});
});

// The conversation marker fences hosted memory. Only a shown design cue may set it, and words
// the client or another agent wrapped around the prompt never ask for one (2026-12-10: briefs and
// task notifications matched "background", and the decisions-only read marked every prompt).
describe.skipIf(process.platform === "win32")("first-prompt conversation marker", () => {
	let home: string;
	let designReads: string[];
	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-first-prompt-mark-")));
		mkdirSync(join(home, ".git"));
		mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
		writeFileSync(join(home, ".pharaoh", "credentials.json"), JSON.stringify(credentials), {
			mode: 0o600,
		});
		designReads = [];
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));
	const run = (prompt: string, session: string, cwd = home) =>
		runHook(
			"claude-code",
			async () => ({
				visualRequest,
				readFirstPromptDesign: async (_cwd: string, designPrompt: string) => {
					designReads.push(designPrompt);
					return { text: "Pharaoh observed these local design references near ui/Pricing.tsx." };
				},
				resolveLocalCheckout: () => ({ kind: "checkout", checkout: { ...checkout, root: home } }),
				verifiedCodingClients: () => ["claude-code"],
				installedLocalAnalyzer: () => ({ reader: {} }),
			}),
			{
				readInput: async () => ({
					hook_event_name: "UserPromptSubmit",
					session_id: session,
					prompt_id: `${session}-prompt`,
					cwd,
					prompt,
				}),
				argv: [],
				home,
				// A worker's clock started long before this test; a hook process's starts with it.
				designDeadline: performance.now() + 10_000,
			},
		);
	const marked = (session: string) =>
		sessionLocalSensitivity(conversationMemoryBinding("claude-code", session), { home });

	const publishes = ["global", "local", "subscribe", "already finished", "indexed", "Memory off"];
	const skipped = [
		"declined",
		"no hint",
		"no repair",
		"other checkout",
		"old release",
		"expired",
		"missing owner",
		"wrong owner",
		"linked owner",
		"invalid key",
	];
	const boundaries = ["UserPromptSubmit", "SessionStart"];
	const cases = [
		...publishes,
		...skipped,
		...boundaries,
		"expiry",
		"withdrawn",
		"failed",
		"owner removed",
	];
	it.each(cases)("reserves one Codex prompt across activation (%s)", async (mode) => {
		const older = "a".repeat(64),
			current = "b".repeat(64);
		const local = mode === "local" ? { kind: "local" as const, root: home } : undefined;
		memoryRuntime(home, older, undefined, "local.mjs");
		memoryRuntime(home, current);
		const publish = () => activate(home, { codex: current }, local);
		const decline = () => writeHookPreferences({ codex: { memory: false } }, home);
		const hint = [{ repo: checkout.repoSlug, revision: null }];
		const off = mode === "Memory off";
		const project_memory = off || mode === "no hint" ? [] : hint;
		const signIn =
			mode === "indexed"
				? indexedSignIn(home, fixtureCredentials(), checkout.repoSlug, null)
				: { ...fixtureCredentials(), project_memory, project_memory_off: off };
		writeFileSync(join(home, ".pharaoh/credentials.json"), JSON.stringify(signIn));
		const input = { ...turn, cwd: home, hook_event_name: "UserPromptSubmit", turn_id: "one" };
		const evidence = { kind: "checkout" as const, checkout: { ...checkout, root: home } };
		const binding = localWorktreeBinding("codex", launch, signIn);
		const opts = { home, client: "codex" as const, binding, resolveCheckout: () => evidence };
		const prior = handleLocalWorktreeHook(input, opts)?.hookSpecificOutput.additionalContext;
		const challenge = prior?.split('"')[1];
		expect(challenge).toHaveLength(43);
		activate(home, { codex: older }, local);
		if (mode === "declined") decline();
		const version = "0.3.118";
		const root = mode === "other checkout" ? checkout.root : home;
		const release = mode === "old release" ? "0.3.117" : version;
		const key = [root, checkout.repoSlug, release, signIn.access_token, signIn.project_memory];
		if ("project_memory_index" in signIn) key.push(signIn.project_memory_index.generation);
		const digest = createHash("sha256").update(JSON.stringify(key)).digest("hex");
		const prefix = join(memoryClientRoot(home), `repair-${digest}`);
		const signal = `${prefix}.json`;
		const generation = mode === "invalid key" ? "z".repeat(64) : "a".repeat(64);
		const marker = `${prefix}.${generation}.json`;
		const expiresAt = Date.now() + (mode === "expired" ? -1 : 3000);
		const owner = { pid: process.pid, generation, expiresAt };
		if (mode === "wrong owner") owner.generation = "b".repeat(64);
		if (mode !== "no repair") {
			writeFileSync(signal, JSON.stringify([generation]), { mode: 0o600 });
			if (mode === "linked owner") {
				writeFileSync(`${marker}.target`, JSON.stringify(owner), { mode: 0o600 });
				symlinkSync(`${marker}.target`, marker);
			} else if (mode !== "missing owner")
				writeFileSync(marker, JSON.stringify(owner), { mode: 0o600 });
		}
		const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
		vi.mocked(watch)
			.mockReset()
			.mockImplementation(() => {
				if (mode === "subscribe" || mode === "already finished") publish();
				if (mode === "already finished") rmSync(signal);
				return watcher as unknown as FSWatcher;
			});
		vi.stubGlobal(Symbol.for("pharaoh.launcher"), { path: launch, version });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		try {
			const load = async () => ({
				resolveLocalCheckout: opts.resolveCheckout,
				verifiedCodingClients: () => ["codex"],
				installedLocalAnalyzer: () => ({ reader: launch }),
			});
			const readInput = async () => ({ ...input, turn_id: "two" });
			const pending = runHook("codex", load, { home, argv: [], readInput });
			await vi.advanceTimersByTimeAsync(0);
			const probe = { ...input, ...status, tool_input: { challenge } };
			expect(handleLocalWorktreeHook(probe, opts)?.hookSpecificOutput.permissionDecision).toBe(
				"deny",
			);
			expect(watch).toHaveBeenCalledTimes(skipped.includes(mode) ? 0 : 1);
			if (mode === "withdrawn") decline();
			if (boundaries.includes(mode))
				handleLocalWorktreeHook({ ...input, hook_event_name: mode, turn_id: "three" }, opts);
			if (mode === "expiry") await vi.advanceTimersByTimeAsync(2400);
			else if (mode === "failed" || mode === "owner removed") {
				const removed = mode === "failed" ? signal : marker;
				rmSync(removed);
				watcher.emit("change", "rename", basename(removed));
			} else if (mode !== "subscribe" && mode !== "already finished") {
				publish();
				const path = memoryActivePath(memoryClientRoot(home), local);
				watcher.emit("change", "rename", basename(path));
			}
			expect(watcher.close).toHaveBeenCalledTimes(skipped.includes(mode) ? 0 : 1);
			const cue = (await pending)?.hookSpecificOutput?.additionalContext;
			if (publishes.includes(mode)) expect(cue).toContain("challenge:");
			else expect(cue).toBe("");
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	});

	it("leaves a non-visual prompt's conversation clear", async () => {
		await run("Fix the first-prompt latency.", "plain");
		expect(designReads).toEqual([]);
		expect(marked("plain")).toBe("clear");
	});

	it("reads no design for a session brief's heading or a task notification", async () => {
		await run(
			"Background (from the session that started this one):\nFix the first-prompt latency.\n" +
				"<task-notification>Background command finished</task-notification>",
			"harness",
		);
		expect(designReads).toEqual([]);
		expect(marked("harness")).toBe("clear");
	});

	it.each([
		[
			"a brief's shell job",
			"Create a scratch file, start a background `sleep 60` and end your turn.",
		],
		[
			"a quoted reply",
			"<!-- reply 1 -->\n> Restyle the pricing cards?\n>\n> Use new colors.\n\nNot now",
		],
	])("reads no design for %s", async (name, prompt) => {
		await run(prompt, "everyday");
		expect(designReads, name).toEqual([]);
		expect(marked("everyday")).toBe("clear");
	});

	it("reads a design request written under a quoted reply", async () => {
		await run("<!-- reply 1 -->\n> Which first?\n\nRestyle the pricing cards", "under");
		expect(designReads).toEqual(["Restyle the pricing cards"]);
	});

	it("marks the conversation when it shows the user's own design cue", async () => {
		const result = await run("Make the pricing cards' padding roomier", "visual");
		expect(designReads).toEqual(["Make the pricing cards' padding roomier"]);
		expect(result?.hookSpecificOutput?.additionalContext).toContain("near ui/Pricing.tsx");
		expect(marked("visual")).toBe("local");
	});

	it("withholds a Global prompt 32 directories below an upgrading Local checkout", async () => {
		const deep = join(home, "sub/".repeat(32));
		mkdirSync(deep, { recursive: true });
		const current = "a".repeat(64);
		const local = { kind: "local", root: home } as const;
		memoryRuntime(home, current);
		activate(home, { codex: current });
		activate(home, { codex: "b".repeat(64) }, local);
		const ask = async (session: string, cwd: string) =>
			(await run("Restyle the pricing cards", session, cwd))?.hookSpecificOutput?.additionalContext;
		expect(await ask("deep", deep)).toBe("");
		expect(marked("deep")).toBe("clear");
		expect(designReads).toEqual([]);
		activate(home, { codex: current }, local);
		expect(await ask("ready", home)).toContain("near ui/Pricing.tsx");
		expect(await ask("deep-ready", deep)).toContain("near ui/Pricing.tsx");
		rmSync(join(home, ".git"), { recursive: true });
		expect(await ask("unverified", deep)).toBe("");
	});

	it.each(claudeSources)("denies %s memory for sensitive or unreadable sessions", (source) => {
		const mcp_server = { name: "pharaoh", source };
		const tool_input = { repo: "a/b", terms: ["x"] };
		const reason = (session_id: string) => {
			const input = { ...turn, ...memoryTool, mcp_server, session_id, tool_input };
			const result = handleLocalWorktreeHook(input, {
				client: "claude-code",
				scope: source === "local" ? { kind: "local", root: checkout.root } : undefined,
				resolveCheckout: () => ({ kind: "checkout", checkout }),
				home,
			});
			expect(result?.hookSpecificOutput.permissionDecision).toBe("deny");
			return result?.hookSpecificOutput.permissionDecisionReason;
		};
		markSessionLocal(conversationMemoryBinding("claude-code", "local-one"), { home });
		expect(reason("local-one")).toContain("because it used local checkout analysis");
		const damaged = conversationMemoryBinding("claude-code", "damaged-one");
		writeFileSync(
			join(home, ".pharaoh", "local-worktree", "conversation-v1", `${damaged?.sessionRef}.local`),
			"damaged",
		);
		expect(reason("damaged-one")).toContain("couldn't confirm whether it used local checkout");
	});

	it("shows no cue when the marker can't be written", async () => {
		const binding = conversationMemoryBinding("claude-code", "damaged");
		const markers = join(home, ".pharaoh", "local-worktree", "conversation-v1");
		mkdirSync(markers, { recursive: true, mode: 0o700 });
		writeFileSync(join(markers, `${binding?.sessionRef}.local`), "damaged");
		const result = await run("Make the pricing cards' padding roomier", "damaged");
		expect(designReads).toHaveLength(1);
		expect(result?.hookSpecificOutput?.additionalContext ?? "").not.toContain("ui/Pricing.tsx");
	});
});

describe("direct requests for a Claude handoff", () => {
	const input = {
		hook_event_name: "UserPromptSubmit",
		prompt:
			"Pick up all 10 Claude sessions and manage them through to completion without me babysitting it.",
	};
	it.each([
		[input.prompt, 10],
		["Please resume all ten saved Claude Code chats and see them through to completion.", 10],
		["Take over all my Claude sessions and finish them.", 0],
		["Please pick up all of my saved Claude sessions and manage them through to completion.", 0],
		["Please pick up all 10 of my Claude Code sessions and see them through.", 10],
		[
			"Claude froze. I want you to use Pharaoh Handoff to pick up all 10 saved Claude sessions in this checkout and manage them through completion in Codex.",
			10,
		],
		["Continue all 3 sessions from Claude and manage them until they're done.", 3],
	] as const)("selects the exact scope of %s", async (prompt, count) => {
		const { handoffPromptIntent } = await import("../runtime/handoff.mjs");
		const direct = { ...input, prompt };
		const intent = handoffPromptIntent(direct);
		expect(intent).toEqual({ kind: "manage", count });
		expect(handoffDeadline(direct, intent?.kind === "manage")).toBe(19_000);
		expect(handoffDeadline({ ...direct, hook_event_name: "Stop" }, true)).toBe(8_400);
	});
	it("distinguishes browsing, exact commands and unsafe instructions from a new batch", async () => {
		const { handoffPromptIntent } = await import("../runtime/handoff.mjs");
		expect(handoffPromptIntent({ ...input, prompt: "Show my saved work from Claude" })).toEqual({
			kind: "discover",
			sourceClient: "claude-code",
		});
		expect(
			handoffPromptIntent({ ...input, prompt: "What sessions did I leave in Claude Code?" }),
		).toEqual({ kind: "discover", sourceClient: "claude-code" });
		expect(
			handoffPromptIntent({ ...input, prompt: "Continue where I left off in another agent" }),
		).toEqual({ kind: "discover" });
		for (const prompt of [
			"Pharaoh handoff tasks",
			"Pharaoh handoff resume",
			`Don't ${input.prompt}`,
			`I read: ${input.prompt}`,
			`Can I ${input.prompt}`,
			"Pick up all 10 Claude and Codex sessions and manage them through to completion.",
			"Pick up all 10 Claude sessions except one and finish them.",
			"Pick up all 10 Claude sessions and manage them through to completion. Wait for my approval.",
			"Pick up all 17 Claude sessions and finish them.",
			"Pick up all 0 Claude sessions and finish them.",
			"Pick up all sessions and finish them.",
			"Pick up all 10 interrupted Claude sessions and finish them.",
			"Pick up all 10 Claude sessions and see them.",
			`"${input.prompt}"`,
			`<task-notification>${input.prompt}</task-notification>`,
		])
			expect(handoffPromptIntent({ ...input, prompt })?.kind, prompt).not.toBe("manage");
		for (const fields of [
			{ permission_mode: "read-only" },
			{ permission_mode: "plan" },
			{ agent_id: "child" },
			{ agent_type: "worker" },
			{ hook_event_name: "Stop" },
		])
			expect(handoffPromptIntent({ ...input, ...fields })?.kind).not.toBe("manage");
	});
});
