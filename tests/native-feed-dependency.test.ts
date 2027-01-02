/**
 * Dependency feed gate: an agent (helper or lead) that verifiably read a file hears, at its
 * next boundary, that the file changed on disk. Nobody else does. Real installed hook bundle,
 * real files and feed state; agents and their tool results are simulated.
 * Breaks when: a decoy, the writer or a self-writing reader is told; a change is missed at
 * the first eligible boundary; a stale or unknown handoff replays; the feed leaks when off.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setNativeFeedDependencyMode, syncNativeFeedHooks } from "../runtime/feed-hooks.mjs";
import { feedRoot, retryFeedLock } from "../runtime/feed-io.mjs";
import {
	confirmNativeFeedEmission,
	prepareNativeFeedOutput,
	readOnlyShell,
	recordOversizedNativeFeedBoundary,
	recordSearchFollowup,
	runNativeFeedHook,
	summarizeDependencyFeed,
} from "../runtime/native-feed-hook.mjs";
import {
	claimRuntimeDelivery,
	enableRuntime,
	flushRuntimeQueue,
	recordRuntimeHook,
	revokeRuntime,
} from "../runtime/runtime-client.mjs";
import {
	claudeReleases,
	coldHook,
	fixtureConnection,
	fixtureProof,
	nativeInstallation,
	registration,
	server,
} from "./native-feed-test-support.js";

type Client = "claude-code" | "codex";
const ROOT = "11111111-1111-4111-8111-111111111111";
const [ROOT2, ROOT3] = [
	"22222222-2222-4222-8222-222222222222",
	"33333333-3333-4333-8333-333333333333",
];
const REPO = "fixture/dependency";
const [A, B, C, D] = [
	"a1111111111111111",
	"a2222222222222222",
	"a3333333333333333",
	"a4444444444444444",
];
// Claude Code names no agent on the lead's own calls.
const LEAD = "";
const homes: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("feed lock retry", () => {
	const name = "cohort.lock";

	function lockDirectory() {
		const directory = mkdtempSync(join(tmpdir(), "pharaoh-feed-lock-"));
		homes.push(directory);
		return directory;
	}

	it.each([true, false])("retries beyond eight attempts only with a deadline (%s)", (deadline) => {
		const directory = lockDirectory();
		const lock = join(directory, name);
		mkdirSync(lock, { mode: 0o700 });
		let elapsed = 0;
		vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
			elapsed += 2;
			if (elapsed === 16) rmSync(lock, { recursive: true });
			return "timed-out";
		});
		const now = vi.fn(Date.now);
		const run = vi.fn(() => "read recorded");

		expect(
			retryFeedLock(directory, run, name, now, deadline ? () => elapsed >= 125 : undefined),
		).toBe(deadline ? "read recorded" : null);
		expect(now).toHaveBeenCalledTimes(deadline ? 9 : 8);
		expect(wait).toHaveBeenCalledTimes(deadline ? 8 : 7);
		expect(run).toHaveBeenCalledTimes(deadline ? 1 : 0);
	});

	it.each([
		["the caller's deadline", 25, 25],
		["the safety ceiling", 150, Infinity],
	])("stops after waking at %s, even if the lock is free", (_, wakeTime, deadline) => {
		const directory = lockDirectory();
		const lock = join(directory, name);
		mkdirSync(lock, { mode: 0o700 });
		let elapsed = 0;
		vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
			elapsed = wakeTime;
			rmSync(lock, { recursive: true });
			return "timed-out";
		});
		const now = vi.fn(Date.now);
		const run = vi.fn(() => "read recorded");

		expect(retryFeedLock(directory, run, name, now, () => elapsed >= deadline)).toBeNull();
		expect(now).toHaveBeenCalledTimes(1);
		expect(wait).toHaveBeenCalledTimes(1);
		expect(run).not.toHaveBeenCalled();
	});

	it("allows an uncontested first attempt while late and returns its null result once", () => {
		const now = vi.fn(Date.now);
		const run = vi.fn(() => null);
		expect(retryFeedLock(lockDirectory(), run, name, now, () => true)).toBeNull();
		expect(now).toHaveBeenCalledTimes(1);
		expect(run).toHaveBeenCalledTimes(1);
	});
});

async function feed(
	mode: string | null = "1",
	client: Client = "claude-code",
	version = "2.1.334",
) {
	let clock = Date.now();
	const now = () => clock;
	const install = await nativeInstallation(now, REPO, "private-access", client);
	const { home, credentialsPath, checkout, generation: signIn, cohort, store } = install;
	homes.push(home);
	const [name, clientVersion] =
		client === "codex" ? ["codex-mcp-client", "0.166.0"] : ["claude-code", version];
	const connection = fixtureConnection(cohort, signIn, checkout, { client, name, clientVersion });
	expect(store.recordFeedConnection(connection)).toBe(true);
	const proof = () => fixtureProof(signIn, checkout, clock, { owner: 456, repo: REPO, epoch: 1 });
	const prove = () => store.putAccessProof({ cohort, proof: proof() });
	expect(prove()).toBe(true);
	const scope = { client, registration, server, serverArgv: [], home, credentialsPath, now };
	// A fixed native profile: the default one, whatever this test process runs under.
	// No quiet-window deadline (startedAt: Infinity): on a loaded runner one call can outlast
	// 150 ms and drop a notice. The window's own cases pass a real startedAt.
	const options = {
		...{ ...scope, env: {} as Record<string, string> },
		...{ launch: () => {}, dependencyFeed: mode, dependencyHooks: false, startedAt: Infinity },
	};
	const file = (path: string) => join(checkout, path);
	const text = (path: string) => readFileSync(file(path), "utf8");
	const put = (path: string, value: string) => {
		mkdirSync(dirname(file(path)), { recursive: true });
		writeFileSync(file(path), value);
	};
	const base = (agent: string) => ({
		...{ hook_event_name: "PostToolUse", session_id: ROOT, cwd: checkout },
		...(agent && { agent_id: agent, agent_type: "general-purpose" }),
	});
	const tool = (agent: string, tool_name: string, tool_input: object, tool_response: unknown) => ({
		...base(agent),
		...{ tool_name, tool_input, tool_response },
	});
	const read = (agent: string, path: string, startLine = 1, count?: number) => {
		const at = isAbsolute(path) ? path : file(path);
		const all = readFileSync(at, "utf8").split("\n").slice(0, -1);
		const lines = all.slice(startLine - 1, count && startLine - 1 + count);
		// A whole file as Claude Code 2.1.334 returns it (recorded live): the final newline
		// kept, and the empty segment after it counted. Partial reads count text lines.
		const whole = startLine === 1 && !count;
		const content = whole ? `${lines.join("\n")}\n` : lines.join("\n");
		const numLines = whole ? lines.length + 1 : lines.length;
		const result = { filePath: at, content, numLines };
		const shown = { ...result, startLine, totalLines: whole ? numLines : all.length };
		return tool(agent, "Read", { file_path: at }, { type: "text", file: shown });
	};
	const shell = (agent: string, command: string, stdout = "") =>
		tool(agent, "Bash", { command }, { stdout, stderr: "", interrupted: false });
	const bash = (agent: string, command: string, effect = () => {}) => {
		effect();
		return shell(agent, command);
	};
	// Verified own saves carry the shapes recorded in fixtures/native-feed/README.md.
	const saved = (originalFile: string, path: string) => ({
		...{ filePath: file(path), originalFile, structuredPatch: [], userModified: false },
	});
	const edit = (agent: string, path: string, oldString: string, newString: string) => {
		const originalFile = text(path);
		put(path, originalFile.replace(oldString, newString));
		const input = { file_path: file(path), old_string: oldString, new_string: newString };
		const result = { ...saved(originalFile, path), oldString, newString, replaceAll: false };
		return tool(agent, "Edit", { ...input, replace_all: false }, result);
	};
	const write = (agent: string, path: string, content: string) => {
		const result = { ...saved(text(path), path), type: "update", content };
		put(path, content);
		return tool(agent, "Write", { file_path: file(path), content }, result);
	};
	/** One boundary through the native transport; returns only dependency notice lines. */
	const hook = (payload: object, confirm = true) => {
		clock += 1;
		const output = runNativeFeedHook(payload, options);
		if (output && confirm && prepareNativeFeedOutput(output)) confirmNativeFeedEmission(output);
		const context = output?.hookSpecificOutput.additionalContext ?? "";
		return { output, notices: context.split("\n").filter((line) => line.startsWith("Pharaoh: ")) };
	};
	const start = (...agents: string[]) => {
		for (const agent of agents) hook({ ...base(agent), hook_event_name: "SubagentStart" });
	};
	/** Helpers A and B are live, and the file `reader` just read has changed on disk. */
	const stale = (path: string, reader = A) => {
		put(path, "1\n");
		start(A, B);
		hook(read(reader, path));
		put(path, "2\n");
	};
	const counts = () => summarizeDependencyFeed({ home, credentialsPath }).roots[0]?.counts;
	const advance = (ms: number) => (clock += ms);
	const stateDir = (base = join(feedRoot({ home }), "dependency-v1")) =>
		join(base, readdirSync(base)[0], readdirSync(join(base, readdirSync(base)[0]))[0]);
	const files = { home, options, file, text, put, read, shell, bash, edit, write };
	return { ...files, base, hook, start, stale, counts, prove, tool, advance, stateDir, now };
}

type Feed = Awaited<ReturnType<typeof feed>>;

describe("a later Claude Code patch nobody has qualified yet", () => {
	const notice = "Pharaoh: src/api.ts changed on disk after you read it (1 line, writer unknown).";
	type Payload = Record<string, unknown> & { tool_response?: { file?: Record<string, unknown> } };
	/** A reader, a live sibling, an out-of-band change, then the reader's next boundary. */
	async function heard(version: string, change: (payload: Payload) => object = (p) => p) {
		const f = await feed("1", "claude-code", version);
		f.put("src/api.ts", "export type Order = { id: string };\n");
		f.put("src/other.ts", "export const other = 1;\n");
		f.start(A, B);
		f.hook(change(f.read(A, "src/api.ts") as Payload));
		f.put("src/api.ts", "export type Order = { id: number };\n");
		return f.hook(change(f.read(A, "src/other.ts") as Payload)).notices;
	}

	it("delivers on a later 2.1 patch, and not on an older build or a new minor", async () => {
		expect(await heard(claudeReleases().untested)).toEqual([notice]);
		expect(await heard("2.1.333")).toEqual([]);
		expect(await heard(claudeReleases().nextMinor)).toEqual([]);
	});

	// An untested build whose payload shape changed must stay quiet, never guess.
	it.each([
		[
			// Each change below would deliver if its own check were removed.
			"a renamed result field",
			(p: Payload) => ({ ...p, tool_response: { type: "text", files: p.tool_response?.file } }),
		],
		[
			"a changed result type",
			(p: Payload) => ({ ...p, tool_response: { ...p.tool_response, type: "image" } }),
		],
		[
			"a result for a different file than the one requested",
			(p: Payload) => ({
				...p,
				tool_input: {
					file_path: String(p.tool_response?.file?.filePath).replace(/\.ts$/, ".elsewhere.ts"),
				},
			}),
		],
		[
			// The #1921 kind of change: a count that agrees with neither counting rule.
			"changed line-count semantics",
			(p: Payload) => ({
				...p,
				tool_response: { ...p.tool_response, file: { ...p.tool_response?.file, numLines: 99 } },
			}),
		],
		["a missing child id", ({ agent_id: _agent, ...rest }: Payload) => rest],
		["a malformed session id", (p: Payload) => ({ ...p, session_id: "not a session" })],
	])("stays quiet on %s", async (_name, change) => {
		expect(await heard(claudeReleases().untested, change)).toEqual([]);
	});
});

describe("dependency feed delivery", () => {
	it("tells every verified reader at its next boundary, and nobody else, once", async () => {
		const f = await feed();
		f.put("src/api.ts", "export type Order = { id: string };\n");
		f.put("src/other.ts", "export const other = 1;\n");
		f.start(A, B, C, D);
		f.hook(f.read(A, "src/api.ts"));
		// A plain shell read counts once its printed text matches the file.
		f.hook(f.shell(C, "cd src && cat api.ts", f.text("src/api.ts")));
		f.hook(f.read(B, "src/api.ts"));
		f.hook(f.read(D, "src/other.ts"));
		// The writer is also a reader: its own verified edit explains its change.
		expect(
			f.hook(f.edit(B, "src/api.ts", "id: string", "id: string; cursor: string")).notices,
		).toEqual([]);
		const notice =
			"Pharaoh: src/api.ts changed on disk after you read it (1 line, writer unknown).";
		expect(f.hook(f.read(A, "src/other.ts")).notices).toEqual([notice]);
		expect(f.hook(f.bash(C, "git status --short")).notices).toEqual([notice]);
		expect(f.hook(f.read(D, "src/other.ts")).notices).toEqual([]);
		expect(f.hook(f.read(B, "src/other.ts")).notices).toEqual([]);
		expect(f.hook(f.read(A, "src/other.ts")).notices).toEqual([]);
		// A writer who is also a verified consumer hears a later, distinguishable change.
		f.hook(f.write(A, "src/api.ts", "export type Order = { id: number };\n"));
		expect(f.hook(f.read(B, "src/other.ts")).notices).toEqual([
			"Pharaoh: src/api.ts changed on disk after your last edit (1 line, writer unknown).",
		]);
		expect(f.counts()).toMatchObject({ handoffs: 3, deltas: 3, ownWrites: 2, followupEdits: 1 });
	});

	it.each([
		[
			"the reader's own shell wrote it",
			(f: Feed) =>
				f.bash(A, "sed -i '' s/1/2/ src/x.ts", () => f.put("src/x.ts", "export const x = 2;\n")),
		],
		[
			"a sibling's change is first seen at the reader's test command",
			(f: Feed) => {
				f.put("src/x.ts", "export const x = 2;\n");
				return f.bash(A, "npm test");
			},
		],
		[
			"the reader's own shell write was reported as a failed call",
			(f: Awaited<ReturnType<typeof feed>>) => {
				f.put("src/x.ts", "export const x = 2;\n");
				const failed = { ...f.bash(A, "npm run gen"), hook_event_name: "PostToolUseFailure" };
				expect(runNativeFeedHook(failed, f.options)).toBeNull();
				return f.shell(A, "git diff --stat");
			},
		],
	])("stays quiet when %s, keeps the baseline and reports a later change", async (_, change) => {
		const f = await feed();
		for (const name of ["x", "y"]) f.put(`src/${name}.ts`, `export const ${name} = 1;\n`);
		f.start(A, B);
		f.hook(f.read(A, "src/x.ts"));
		expect(f.hook(change(f)).notices).toEqual([]);
		expect(f.hook(f.read(A, "src/y.ts")).notices).toEqual([]);
		f.put("src/x.ts", "export const x = 3;\n");
		expect(f.hook(f.read(A, "src/y.ts")).notices).toHaveLength(1);
		expect(f.counts()).toMatchObject({ blocked: 1, handoffs: 1 });
	});

	it("tells the lead and its one helper about each other's changes, and gives the lead nothing else", async () => {
		const f = await feed();
		f.put("src/a.ts", "1\n");
		f.put("src/b.ts", "1\n");
		f.hook(f.read(LEAD, "src/a.ts"));
		f.start(B);
		f.hook(f.read(B, "src/b.ts"));
		expect(f.hook(f.edit(B, "src/a.ts", "1", "2")).notices).toEqual([]);
		const told = f.hook(f.edit(LEAD, "src/b.ts", "1", "2"));
		const changed = (path: string) =>
			`Pharaoh: ${path} changed on disk after you read it (1 line, writer unknown).`;
		// No helper's share token and no findings: the lead's whole packet is the notice.
		expect(told.output?.hookSpecificOutput.additionalContext).toBe(changed("src/a.ts"));
		expect(f.hook(f.bash(B, "ls")).notices).toEqual([changed("src/b.ts")]);
		expect(f.hook(f.bash(LEAD, "ls")).output).toBeNull();
	});

	it("never tells a lead what changed while it worked alone, but does tell it a helper's next save", async () => {
		const f = await feed();
		f.put("src/x.ts", "1\n");
		f.hook(f.read(LEAD, "src/x.ts"));
		f.put("src/x.ts", "2\n");
		expect(f.hook(f.bash(LEAD, "ls")).notices).toEqual([]);
		expect(f.hook(f.bash(LEAD, "ls")).notices).toEqual([]);
		f.start(B);
		expect(f.hook(f.bash(LEAD, "ls")).notices).toEqual([]);
		f.hook(f.edit(B, "src/x.ts", "2", "3"));
		expect(f.hook(f.bash(LEAD, "ls")).notices).toHaveLength(1);
		expect(f.counts()).toMatchObject({ noSibling: 1, blocked: 0, handoffs: 1 });
	});

	it.each([
		["an agent type without an id", { agent_type: "general-purpose" }],
		["a malformed agent id", { agent_id: "not an id", agent_type: "general-purpose" }],
		["an empty agent id", { agent_id: "" }],
	])("never treats %s as the lead", async (_, identity) => {
		const f = await feed();
		f.put("src/x.ts", "1\n");
		f.start(B);
		const reads = f.counts()?.reads;
		expect(f.hook({ ...f.read(LEAD, "src/x.ts"), ...identity }).output).toBeNull();
		f.hook(f.edit(B, "src/x.ts", "1", "2"));
		expect(f.hook({ ...f.bash(LEAD, "ls"), ...identity }).output).toBeNull();
		expect(f.counts()?.reads).toBe(reads);
	});

	// The reader's own test command could have written the file. Only bytes, path and file
	// identity that match a sibling's own save receipt settle that it did not.
	it.each<[string, number, (f: Feed) => void]>([
		["is exactly what a sibling saved", 1, (f) => f.hook(f.edit(B, "src/x.ts", "1", "2"))],
		[
			"was reformatted after the sibling's save",
			0,
			(f) => {
				const saved = f.edit(B, "src/x.ts", "1", "2");
				f.put("src/x.ts", "2;\n");
				f.hook(saved);
			},
		],
		[
			"lost only its final newline after the sibling's save",
			0,
			(f) => {
				const saved = f.edit(B, "src/x.ts", "1", "2");
				f.put("src/x.ts", "2");
				f.hook(saved);
			},
		],
		[
			"holds the same text the sibling saved, but was written again",
			0,
			(f) => {
				f.hook(f.edit(B, "src/x.ts", "1", "2"));
				unlinkSync(f.file("src/x.ts"));
				f.put("src/x.ts", "2\n");
			},
		],
	])("after the reader's own test command, a file that %s gives %i notice", async (_, told, change) => {
		for (const reader of [A, LEAD]) {
			const f = await feed();
			f.put("src/x.ts", "1\n");
			f.start(A, B);
			f.hook(f.read(reader, "src/x.ts"));
			change(f);
			expect(f.hook(f.bash(reader, "npm test")).notices).toHaveLength(told);
			expect(f.hook(f.bash(reader, "ls")).notices).toEqual([]);
			expect(f.counts()).toMatchObject({ blocked: 1 - told });
		}
	});

	it("withholds a notice when the branch changes between assembly and stdout", async () => {
		const f = await feed();
		f.put(".git/HEAD", "ref: refs/heads/main\n");
		expect(f.prove()).toBe(true);
		f.put("src/x.ts", "1\n");
		f.start(B);
		for (const reader of [B, LEAD]) f.hook(f.read(reader, "src/x.ts"));
		f.put("src/x.ts", "2\n");
		const outputs = [B, LEAD].map((reader) => f.hook(f.bash(reader, "ls"), false));
		for (const { notices } of outputs) expect(notices).toHaveLength(1);
		f.put(".git/HEAD", "ref: refs/heads/another\n");
		for (const { output } of outputs) {
			expect(prepareNativeFeedOutput(output!)).toBe(false);
			expect(output?.hookSpecificOutput.additionalContext).toBe("");
		}
	});

	it("treats a possibly-writing boundary that never finished as ambiguous", async () => {
		const f = await feed();
		f.put("src/x.ts", "a\n");
		f.put("src/y.ts", "b\n");
		f.start(A, B);
		f.hook(f.read(A, "src/x.ts"));
		f.put("src/x.ts", "own\n");
		// The hook ran out of time before its dependency step: only the mark remains.
		expect(
			runNativeFeedHook(f.bash(A, "make"), { ...f.options, startedAt: performance.now() - 140 }),
		).toBeNull();
		expect(f.hook(f.read(A, "src/y.ts")).notices).toEqual([]);
		f.hook(f.read(A, "src/x.ts"));
		f.put("src/x.ts", "own again\n");
		expect(
			recordOversizedNativeFeedBoundary(
				f.tool(A, "Write", { file_path: f.file("src/x.ts") }, "large"),
				f.options,
			),
		).toBe(true);
		expect(f.hook(f.read(A, "src/y.ts")).notices).toEqual([]);
		// Oversized searches never mark; an oversized failed shell call does.
		const big = (tool: string, hook_event_name = "PostToolUse") => ({
			...f.tool(A, tool, { command: "make" }, "x"),
			hook_event_name,
		});
		expect(recordOversizedNativeFeedBoundary(big("Grep"), f.options)).toBe(false);
		expect(recordOversizedNativeFeedBoundary(big("ToolSearch"), f.options)).toBe(false);
		expect(recordOversizedNativeFeedBoundary(big("Bash", "PostToolUseFailure"), f.options)).toBe(
			true,
		);
		// A verified own edit whose hook stopped early is a gap too, never someone else's change.
		f.hook(f.read(A, "src/x.ts"));
		const cut = { ...f.options, startedAt: performance.now() - 140 };
		expect(runNativeFeedHook(f.edit(A, "src/x.ts", "own again", "edited"), cut)).toBeNull();
		expect(f.hook(f.read(A, "src/y.ts")).notices).toEqual([]);
		expect(f.counts()).toMatchObject({ gapMarks: 4, blocked: 3, deltas: 0 });
	});

	it("reports a change made before the reader's own edit", async () => {
		const f = await feed();
		f.put("src/z.ts", "one\ntwo\n");
		f.start(A, B);
		f.hook(f.read(A, "src/z.ts"));
		f.put("src/z.ts", "one\ntwo\nthree\n");
		expect(f.hook(f.edit(A, "src/z.ts", "one", "ONE")).notices).toEqual([
			"Pharaoh: src/z.ts had changed on disk before your edit (2→3 lines, writer unknown).",
		]);
		expect(f.hook(f.bash(A, "ls")).notices).toEqual([]);
	});

	it("watches only the lines a partial read returned", async () => {
		const f = await feed();
		f.put("src/p.ts", "1\n2\n3\n4\n5\n");
		f.start(A, B);
		f.hook(f.read(A, "src/p.ts", 2, 2));
		f.hook(f.shell(B, "sed -n '2,3p' src/p.ts", "2\n3\n"));
		f.put("src/p.ts", "1\n2\n3\n4\nfive\n");
		expect(f.hook(f.bash(A, "pwd")).notices).toEqual([]);
		expect(f.hook(f.bash(B, "pwd")).notices).toEqual([]);
		f.put("src/p.ts", "1\ntwo\n3\n4\nfive\n");
		expect(f.hook(f.bash(A, "pwd")).notices).toHaveLength(1);
		expect(f.hook(f.bash(B, "pwd")).notices).toHaveLength(1);
		// A narrow peek after a whole read cannot hide a change elsewhere in the file.
		f.hook(f.read(C, "src/p.ts"));
		f.put("src/p.ts", "1\ntwo\n3\n4\nFIVE\n");
		expect(f.hook(f.shell(C, "head -n 1 src/p.ts", "1\n")).notices).toHaveLength(1);
		// Older payloads count a trimmed whole file's text lines; a count matching neither is refused.
		const shown = (content: string, numLines: number) => ({
			type: "text",
			file: { filePath: f.file("src/p.ts"), content, numLines, startLine: 1, totalLines: numLines },
		});
		const refused = f.counts().readsUncorroborated;
		f.hook(f.tool(D, "Read", { file_path: f.file("src/p.ts") }, shown(f.text("src/p.ts"), 9)));
		f.hook(
			f.tool(D, "Read", { file_path: f.file("src/p.ts") }, shown(f.text("src/p.ts").trimEnd(), 5)),
		);
		expect(f.counts().readsUncorroborated).toBe(refused + 1);
		f.put("src/p.ts", "one\ntwo\n3\n4\nFIVE\n");
		expect(f.hook(f.bash(D, "pwd")).notices).toHaveLength(1);
	});

	it("cancels a claimed notice on reread and never replays a stale callback or an unknown handoff", async () => {
		const f = await feed();
		f.put("src/r.ts", "v1\n");
		f.start(A, B);
		const stale = f.read(A, "src/r.ts");
		f.hook(stale);
		f.put("src/r.ts", "v2\n");
		// A late duplicate callback for the old read cannot move the baseline past the change,
		// and its boundary is the first chance to say so.
		expect(f.hook(stale).notices).toHaveLength(1);
		f.hook(f.read(A, "src/r.ts"));
		f.put("src/r.ts", "v3\n");
		const unwritten = f.hook(f.bash(A, "ls"), false);
		expect(unwritten.notices).toHaveLength(1);
		f.hook(f.read(A, "src/r.ts"));
		expect(prepareNativeFeedOutput(unwritten.output!)).toBe(false);
		expect(unwritten.output!.hookSpecificOutput.additionalContext).not.toContain("r.ts");
		// The same old callback after the reread cannot restore the old baseline either.
		expect(f.hook(stale).notices).toEqual([]);
		f.put("src/r.ts", "v4\n");
		expect(f.hook(f.bash(A, "ls"), false).notices).toHaveLength(1);
		f.advance(3_000);
		f.prove();
		expect(f.hook(f.bash(A, "ls")).notices).toEqual([]);
		expect(f.counts()).toMatchObject({
			cancelledByReread: 1,
			readsUncorroborated: 2,
			released: 1,
			handoffsUnknown: 1,
			handoffs: 1,
			followupReads: 1,
		});
	});

	it("reports deletion and replacement, defers what does not fit, and ignores symlinked reads", async () => {
		const f = await feed();
		const long = (n: number) =>
			`src/${"nested-directory-name/".repeat(3)}file-with-a-long-name-${n}.ts`;
		for (const n of [1, 2, 3]) f.put(long(n), `export const v${n} = 1;\n`);
		for (const path of ["src/gone.ts", "src/swap.ts", "src/real.ts"]) f.put(path, "x\n");
		symlinkSync(f.file("src/real.ts"), f.file("src/link.ts"));
		f.start(A, B);
		for (const path of [...[1, 2, 3].map(long), "src/gone.ts", "src/swap.ts"])
			f.hook(f.read(A, path));
		f.hook(f.read(A, "src/link.ts"));
		for (const n of [1, 2, 3]) f.put(long(n), `export const v${n} = 2;\n`);
		unlinkSync(f.file("src/gone.ts"));
		unlinkSync(f.file("src/swap.ts"));
		symlinkSync(f.file("src/real.ts"), f.file("src/swap.ts"));
		f.put("src/real.ts", "y\n");
		const first = f.hook(f.bash(A, "pwd")).notices;
		expect(first).toContain("Pharaoh: src/gone.ts was deleted after you read it (writer unknown).");
		expect(first).toContain(
			"Pharaoh: src/swap.ts was replaced after you read it (writer unknown).",
		);
		const all = [...first];
		for (let i = 0; i < 5; i++) all.push(...f.hook(f.bash(A, "pwd")).notices);
		expect(all.filter((line) => line.includes("long-name"))).toHaveLength(3);
		expect(all.some((line) => line.includes("link.ts") || line.includes("real.ts"))).toBe(false);
		expect(f.counts()?.budgetMissed).toBeGreaterThan(0);
	});
});

describe("dependency feed boundaries", () => {
	const readOnly = [
		...["git status --short", "sed -n '1,80p' a.ts", "cat a.ts 2>/dev/null | head -5"],
		...["cd src && rg foo", "ls -la > /dev/null", "find . -name '*.ts'"],
	];
	const writing = [
		...["cat < a; rm -rf b", "sort -ro out in", "uniq in out", "file -C -m x", "npm test"],
		...["echo hi > out", "git checkout main", "sed -i '' s/a/b/ f", "find . -delete"],
		...["rg --pre ./x foo", "cat $(ls)", "tail -f log &", "cat <<EOF"],
	];
	it.each(readOnly)("classifies %j as read-only", (c) => expect(readOnlyShell(c)).toBe(true));
	it.each(writing)("classifies %j as writing", (c) => expect(readOnlyShell(c)).toBe(false));
	// Stage 1 (2026-12-04): a worker's only call between a sibling's change and its own reread
	// was a ToolSearch, then outside the matcher; an unknown tool would block the delta.
	it.each([
		["ToolSearch", { query: "select:Monitor", max_results: 1 }, 1],
		["SendMessage", { to: "main", message: "Row formatter done." }, 1],
		// A stopped background process may write as it exits: heard, but ambiguous.
		["TaskStop", { task_id: "b1" }, 0],
	] as const)("hears a %s call and tells the reader only if it writes no files", async (name, input, told) => {
		const f = await feed();
		f.put("src/x.ts", "export const x = 1;\n");
		f.start(A, B);
		f.hook(f.read(A, "src/x.ts"));
		f.put("src/x.ts", "export const x = 2;\n");
		expect(f.hook(f.tool(A, name, input, {})).notices).toHaveLength(told);
		expect(f.counts()).toMatchObject({ blocked: 1 - told, handoffs: told });
	});
	it("emits nothing when the final recheck outlasts the hook's deadline", async () => {
		const f = await feed();
		f.put("src/d.ts", "1\n");
		f.start(A, B);
		f.hook(f.read(C, "src/d.ts"), false);
		f.put("src/d.ts", "2\n");
		// The hook's whole 150 ms budget: a busy runner can take more than 60 ms to seed.
		const startedAt = performance.now();
		const output = runNativeFeedHook(f.bash(C, "ls"), { ...f.options, startedAt });
		const seeded = /recipientToken=[\s\S]*changed on/;
		expect(output?.hookSpecificOutput.additionalContext).toMatch(seeded);
		// Hold every recipient lock so the claim recheck spins past the 150 ms deadline.
		const rootDir = f.stateDir();
		for (const name of readdirSync(rootDir).filter((entry) => entry.endsWith(".json")))
			mkdirSync(join(rootDir, name.replace(".json", ".lock")), { mode: 0o700 });
		// The first recheck still passes at 138 ms; the claim recheck then spins at least 14 ms.
		while (performance.now() < startedAt + 138);
		expect(prepareNativeFeedOutput(output!)).toBe(false);
		expect(output?.hookSpecificOutput.additionalContext).toBe("");
	});

	it("needs a live sibling and stays inside one checkout", async () => {
		const f = await feed();
		f.put("src/s.ts", "1\n");
		f.start(A);
		f.hook(f.read(A, "src/s.ts"));
		f.put("src/s.ts", "2\n");
		expect(f.hook(f.bash(A, "pwd")).notices).toEqual([]);
		// Files of another checkout, outside or nested inside this one, never qualify.
		for (const other of [join(f.home, "other"), f.file("vendor/lib")]) {
			mkdirSync(join(other, ".git"), { recursive: true });
			writeFileSync(join(other, "x.ts"), "1\n");
			f.hook(f.read(A, join(other, "x.ts")));
		}
		f.start(B);
		for (const other of [join(f.home, "other"), f.file("vendor/lib")])
			writeFileSync(join(other, "x.ts"), "2\n");
		expect(f.hook(f.bash(A, "pwd")).notices).toHaveLength(1);
		expect(f.counts()).toMatchObject({ noSibling: 1, reads: 1, handoffs: 1 });
	});

	it("qualifies no Codex shell read, even when its output matches a local file", async () => {
		const f = await feed("1", "codex");
		f.put("src/c.ts", "same\n");
		f.start(A, B);
		f.hook(f.tool(A, "Bash", { command: "cat src/c.ts" }, "same\n"));
		f.put("src/c.ts", "changed\n");
		expect(f.hook(f.tool(A, "Bash", { command: "ls" }, "")).notices).toEqual([]);
		expect(f.counts()).toMatchObject({ reads: 0, deltas: 0 });
	});

	it("records a shadow handoff and follow-up without emitting anything", async () => {
		const f = await feed("shadow");
		// The install's enrollment chooses the arm when no session override is set.
		Reflect.deleteProperty(f.options, "dependencyFeed");
		setNativeFeedDependencyMode("claude-code", "shadow", { home: f.home });
		f.stale("src/h.ts");
		expect(f.hook(f.bash(A, "pwd")).notices).toEqual([]);
		f.hook(f.read(A, "src/h.ts"));
		expect(f.counts()).toMatchObject({
			shadowHandoffs: 1,
			shadowFollowupReads: 1,
			claims: 0,
			handoffs: 0,
		});
	});

	it("is on by default with its hooks registered, off when chosen, and stops after sign-out", async () => {
		// Hooks registered (PHARAOH_DEPENDENCY_HOOKS=1); A read a file that then changed.
		const notices = async (choose: (f: Feed) => void) => {
			const f = await feed(null);
			f.options.dependencyHooks = true;
			choose(f);
			f.stale("src/o.ts");
			return f.hook(f.bash(A, "pwd")).notices.length;
		};
		const saved = (f: Feed, text: string, mode: number) => {
			mkdirSync(feedRoot({ home: f.home }), { recursive: true, mode: 0o700 });
			writeFileSync(join(feedRoot({ home: f.home }), "dependency-claude-code.json"), text, {
				mode,
			});
		};
		const deliver = JSON.stringify({ version: 1, mode: "deliver" });
		expect(await notices(() => {})).toBe(1);
		expect(await notices((f) => setNativeFeedDependencyMode("claude-code", "off", f))).toBe(0);
		expect(await notices((f) => Object.assign(f.options, { dependencyFeed: "0" }))).toBe(0);
		// A malformed choice, or a choice others can write, turns it off rather than falling back.
		expect(await notices((f) => saved(f, "{", 0o600))).toBe(0);
		expect(await notices((f) => saved(f, deliver, 0o666))).toBe(0);
		// Hooks that predate the signal, and no choice: nothing runs.
		const off = await feed(null);
		off.stale("src/o.ts");
		expect(off.hook(off.bash(A, "npm test")).notices).toEqual([]);
		expect(existsSync(join(feedRoot({ home: off.home }), "dependency-v1"))).toBe(false);
		const f = await feed();
		f.stale("src/o.ts");
		rmSync(join(f.home, ".pharaoh", "credentials.json"));
		expect(f.hook(f.bash(A, "pwd")).output).toBeNull();
	});

	it("delivers by default through the command install registers, and not without its signal", async () => {
		const run = async (signal: boolean) => {
			const f = await feed(null);
			const settingsPath = join(f.home, ".claude", "settings.json");
			mkdirSync(dirname(settingsPath), { recursive: true });
			const hookPath = join(import.meta.dirname, "../runtime/native-feed-hook.mjs");
			syncNativeFeedHooks("claude-code", hookPath, { home: f.home, settingsPath, registration });
			const { hooks } = JSON.parse(readFileSync(settingsPath, "utf8"));
			const registered: string = hooks.PostToolUse.at(-1).hooks[0].command;
			const command = signal ? registered : registered.replace(/^PHARAOH_DEPENDENCY_HOOKS=1 /, "");
			const env: NodeJS.ProcessEnv = { ...process.env, HOME: f.home };
			delete env.PHARAOH_NATIVE_DEPENDENCY_FEED;
			delete env.PHARAOH_DEPENDENCY_HOOKS;
			// The CLI subtracts process uptime from performance.now() to charge for startup.
			// Only startup age is synthetic, so elapsed lock waits still count.
			const preload = join(f.home, "hook-startup-age.mjs");
			writeFileSync(
				preload,
				`if (process.argv[1] === ${JSON.stringify(hookPath)}) {
					const startupMs = Number(process.env.FIXTURE_HOOK_STARTUP_MS);
					process.uptime = () => startupMs / 1000;
				}`,
			);
			env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${pathToFileURL(preload).href}`]
				.filter(Boolean)
				.join(" ");
			// Claude Code runs a hook command through a shell.
			const fire = (payload: object, startupMs = 0) => {
				const child = spawnSync("/bin/sh", ["-c", command], {
					input: JSON.stringify(payload),
					env: { ...env, FIXTURE_HOOK_STARTUP_MS: String(startupMs) },
					encoding: "utf8",
					timeout: 5_000,
				});
				expect(child.error).toBeUndefined();
				expect(child.status, child.stderr || String(child.signal)).toBe(0);
				return child.stdout;
			};
			f.put("src/x.ts", "1\n");
			for (const agent_id of [A, B])
				fire({ hook_event_name: "SubagentStart", session_id: ROOT, agent_id, cwd: f.file(".") });
			fire(f.read(A, "src/x.ts"));
			f.put("src/x.ts", "2\n");
			const boundary = f.shell(A, "pwd");
			if (signal) expect(fire(boundary, 200)).toBe("");
			return {
				registered,
				out: fire(boundary),
				state: existsSync(join(feedRoot({ home: f.home }), "dependency-v1")),
			};
		};
		const on = await run(true);
		expect(on.registered.startsWith("PHARAOH_DEPENDENCY_HOOKS=1 ")).toBe(true);
		expect(on.out).toContain("src/x.ts changed on disk after you read it");
		const off = await run(false);
		expect(off.out).not.toContain("changed on disk");
		expect(off.state).toBe(false);
	});

	it("runs as the installed command through a symlinked path", async () => {
		const f = await feed();
		const linked = join(f.home, "linked-runtime");
		symlinkSync(join(import.meta.dirname, "../runtime"), linked);
		const args = ["--client", "claude-code", "--feed-registration", registration];
		const start = {
			hook_event_name: "SubagentStart",
			session_id: ROOT,
			agent_id: A,
			cwd: f.file("."),
		};
		// The hook's 150 ms budget counts Node's start; a busy machine may defer one boundary.
		const runs = [A, B, C].map((agent_id) =>
			spawnSync(process.execPath, [join(linked, "native-feed-hook.mjs"), ...args], {
				input: JSON.stringify({ ...start, agent_id }),
				env: { ...process.env, HOME: f.home },
				encoding: "utf8",
			}),
		);
		expect(runs.map((run) => run.stdout).join("")).toContain("recipientToken=");
	});
	// Breaks when a boundary that finds the cohort lock held gives up instead of waiting its turn.
	it("records both workers' reads when their hooks contend for the cohort lock at once", async () => {
		const f = await feed();
		const rounds = 10;
		for (let r = 0; r < rounds; r++) for (const w of "ab") f.put(`src/${w}${r}.ts`, `${w}${r}\n`);
		f.start(A, B);
		f.prove();
		const module = pathToFileURL(join(import.meta.dirname, "../runtime/native-feed-hook.mjs")).href;
		// Each round, both processes wait at a file barrier, then run one read boundary at once.
		// No hook deadline (startedAt: Infinity): this proves contention, and the deadline cases prove the budget.
		const driver = `import {existsSync,readFileSync,writeFileSync} from 'node:fs';import {runNativeFeedHook,prepareNativeFeedOutput,confirmNativeFeedEmission} from ${JSON.stringify(module)};const {payloads,options,self,other}=JSON.parse(readFileSync(0,'utf8'));for(const [round,payload] of payloads.entries()){writeFileSync(self+round,'');const until=Date.now()+5000;while(!existsSync(other+round)&&Date.now()<until);const output=runNativeFeedHook(payload,{...options,startedAt:Infinity,launch:()=>{}});if(output&&prepareNativeFeedOutput(output))confirmNativeFeedEmission(output);}`;
		const barrier = join(f.home, "barrier-");
		const worker = (agent: string, self: string, other: string) =>
			new Promise<number | null>((resolve) => {
				const args = ["--input-type=module", "-e", driver];
				const child = spawn(process.execPath, args, { stdio: ["pipe", "ignore", "inherit"] });
				child.on("exit", resolve);
				const payloads = Array.from({ length: rounds }, (_, r) =>
					f.read(agent, `src/${self}${r}.ts`),
				);
				const options = { ...f.options, now: undefined };
				child.stdin.end(
					JSON.stringify({ payloads, options, self: barrier + self, other: barrier + other }),
				);
			});
		expect(await Promise.all([worker(A, "a", "b"), worker(B, "b", "a")])).toEqual([0, 0]);
		expect(f.counts()).toMatchObject({ reads: 2 * rounds, readsUncorroborated: 0 });
	});
	it("leaves another runtime's recipient state alone", async () => {
		const f = await feed();
		f.start(A, B);
		const foreign = join(f.stateDir(), `${"f".repeat(64)}.json`);
		writeFileSync(foreign, JSON.stringify({ version: 2, lastSeen: 0 }), { mode: 0o600 });
		f.put("src/m.ts", "1\n");
		f.hook(f.read(A, "src/m.ts"));
		f.put("src/m.ts", "2\n");
		expect(f.hook(f.bash(A, "pwd")).notices).toHaveLength(1);
		expect(existsSync(foreign)).toBe(true);
	});
});

describe("dependency feed latency", () => {
	it("delivers a notice when the quiet window includes process startup", async () => {
		const f = await feed();
		f.put("src/l.ts", `export const l = ${"x".repeat(2000)};\n`);
		f.start(A, B);
		f.hook(f.read(A, "src/l.ts"));
		f.put("src/l.ts", `export const l = ${randomUUID()};\n`);
		f.prove();
		const options = { ...f.options, now: undefined, dependencyFeed: undefined };
		const fire = (on: boolean) => {
			const env = { PHARAOH_NATIVE_DEPENDENCY_FEED: on ? "1" : "0" };
			const child = coldHook(f.bash(A, "pwd"), options, true, env);
			expect(child.status, child.stderr).toBe(0);
			return child.stdout;
		};
		expect(fire(false)).not.toContain("changed on disk");
		// A busy machine can spend the quiet window on startup. The notice waits for the next boundary.
		let delivered = "";
		for (let n = 0; n < 3 && !delivered.includes("changed on disk"); n++) delivered += fire(true);
		expect(delivered).toContain("changed on disk");
	});
});

/**
 * A real runtime analytics enrollment in the fixture home; the fake server keeps uploads.
 * Enrolls the default profile, activated at the feed's clock unless told otherwise.
 */
async function runtimeAnalytics(f: Feed, activated = f.now()) {
	let activatedAt = new Date(activated).toISOString();
	const signIn = {
		access_token: "fixture-access",
		expires_at: "2999-01-01T00:00:00.000Z",
		sse_url: `${server}/sse`,
		runtime_session: randomUUID(),
	};
	const batches: Array<{ policyVersion: string; events: Array<Record<string, unknown>> }> = [];
	const approvalId = "a".repeat(64);
	const options = {
		home: f.home,
		env: {},
		clientBuild: "2.1.334",
		proxyBuild: "0.3.99",
		readOAuthCredentials: () => signIn,
		onApproval: () => {},
		wait: async () => {},
		fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
			const path = new URL(String(input)).pathname;
			const body = JSON.parse(String(init?.body));
			if (path.endsWith("/approvals")) {
				const verificationUrl = `${server}/setup/runtime-approval?code=${approvalId}`;
				const expiresAt = new Date(Date.now() + 120_000).toISOString();
				return Response.json({ approvalId, verificationUrl, expiresAt }, { status: 201 });
			}
			if (path.endsWith("/installations")) {
				const { installationId, generation, policyVersion } = body;
				const answer = { installationId, generation, policyVersion };
				const credential = "fixture-runtime-credential-0123456789abcdef";
				const granted = { credential, metadataVersion: 1, activatedAt, expiresAt: null };
				return Response.json({ ...answer, ...(body.enabled ? granted : { revoked: true }) });
			}
			batches.push(body);
			const ids = body.events.map((event: { eventId: string }) => event.eventId);
			return Response.json({ acceptedEventIds: ids, rejectedEventIds: [], pendingEventIds: [] });
		},
	};
	const hookPath = join(f.home, "pinned", "hook.mjs");
	/** Enroll (again, after a revoke: a new generation), activated at the given feed time. */
	const enable = async (at: number) => {
		activatedAt = new Date(at).toISOString();
		expect(await enableRuntime("claude-code", server, hookPath, options)).toBe(true);
	};
	await enable(activated);
	Object.assign(f.options, { readOAuthCredentials: () => signIn });
	const queue = join(f.home, ".pharaoh", "runtime-observations", "claude-code", "queue.json");
	return {
		batches,
		queued: () => (existsSync(queue) ? JSON.parse(readFileSync(queue, "utf8")) : []),
		enable,
		revoke: () => revokeRuntime("claude-code", options),
		hook: (input: Record<string, unknown>) => recordRuntimeHook("claude-code", input, options),
		/** Send whatever is queued, as the runtime hook's detached sender does. */
		upload: async () => {
			const lease = claimRuntimeDelivery("claude-code", options);
			if (lease) await flushRuntimeQueue("claude-code", lease, options);
			return batches.flatMap((batch) => batch.events);
		},
	};
}

/** A lead and two helpers: a read, a sibling's edit, one notice and the reader's reread. */
function session(f: Feed) {
	f.put("src/api.ts", "export type Order = { id: string };\n");
	f.put("src/other.ts", "export const other = 1;\n");
	f.hook(f.bash(LEAD, "ls"));
	f.start(A, B);
	f.hook(f.read(A, "src/api.ts"));
	f.hook(f.read(B, "src/api.ts"));
	f.hook(f.edit(B, "src/api.ts", "id: string", "id: number"));
	f.hook(f.read(A, "src/other.ts"));
	f.hook(f.read(A, "src/api.ts"));
}

/** Age the only session's state past its 30-minute TTL; prune reads the directory's mtime. */
function expire(f: Feed) {
	const past = new Date(Date.now() - 31 * 60_000);
	utimesSync(f.stateDir(), past, past);
}

/** A new session's first boundary, which prunes other sessions' expired state. */
const prune = (f: Feed, root: string) => f.hook({ ...f.read(C, "src/other.ts"), session_id: root });

// Breaks when an expired session's counts leave as anything but one bounded event with no
// string that could hold a path, or when counts queue while runtime is revoked or the feed is off.
describe("dependency feed counts upload", () => {
	it("queues one bounded feed_counts event in the standard envelope per expired session", async () => {
		const f = await feed();
		const runtime = await runtimeAnalytics(f);
		session(f);
		expect(runtime.queued()).toEqual([]);
		expire(f);
		prune(f, ROOT2);
		const events = await runtime.upload();
		expect(events).toHaveLength(1);
		const [event] = events;
		expect(Object.keys(event).sort()).toEqual(
			[
				...["eventId", "observedAt", "sessionRef", "episodeRef", "kind", "ancestry"],
				...["clientBuild", "proxyBuild", "workers", "reads", "deltas", "blocked"],
				...["budgetMissed", "noSibling", "notices", "followupReads", "followupEdits"],
			].sort(),
		);
		const counts = {
			...{ workers: 2, reads: 4, deltas: 1, blocked: 0, budgetMissed: 0, noSibling: 0 },
			...{ notices: 1, followupReads: 1, followupEdits: 0 },
		};
		expect(event).toMatchObject({ ...counts, kind: "feed_counts", ancestry: "root" });
		for (const field of Object.keys(counts)) {
			expect(Number.isSafeInteger(event[field])).toBe(true);
			expect(event[field]).toBeLessThanOrEqual(field === "workers" ? 64 : 10_000);
		}
		const uploaded = JSON.stringify(runtime.batches);
		for (const secret of ["api.ts", "src/", A, B, ROOT, f.home])
			expect(uploaded).not.toContain(secret);
		// The session is referenced exactly as the runtime hook references it, never by its id.
		runtime.hook({ hook_event_name: "UserPromptSubmit", session_id: ROOT, cwd: f.home });
		const [prompt] = (await runtime.upload()).slice(1);
		expect(prompt.sessionRef).toBe(event.sessionRef);
		expect(event.episodeRef).not.toBe(prompt.episodeRef);
		// The session's state is gone with its report: a later prune sends nothing more.
		prune(f, ROOT3);
		expect((await runtime.upload()).filter((sent) => sent.kind === "feed_counts")).toHaveLength(1);
	});

	it("queues one event of zero notices for a lead and helper whose files never changed", async () => {
		const f = await feed();
		const runtime = await runtimeAnalytics(f);
		f.put("src/other.ts", "1\n");
		f.start(B);
		for (const agent of [LEAD, B, LEAD, B]) f.hook(f.read(agent, "src/other.ts"));
		expire(f);
		prune(f, ROOT2);
		const events = await runtime.upload();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ kind: "feed_counts", workers: 1, reads: 4, notices: 0 });
	});

	/** Rewrite each agent's saved state; the lead's is the one with a role. */
	const rewrite = (f: Feed, change: (state: Record<string, unknown>) => unknown) => {
		for (const name of readdirSync(f.stateDir()).filter((entry) => entry.endsWith(".json"))) {
			const path = join(f.stateDir(), name);
			writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")))));
		}
	};
	it.each<[string, (f: Feed) => void]>([
		["the lead never used the feed", (f) => rewrite(f, (s) => ({ ...s, role: undefined }))],
		["no helper used the feed", (f) => rewrite(f, (s) => ({ ...s, role: "lead" }))],
		["one agent's state can't be read", (f) => rewrite(f, (s) => (s.role ? s : { version: 0 }))],
		["it only ever ran in shadow", (f) => rewrite(f, (s) => ({ ...s, modes: ["shadow"] }))],
		["a release before modes ran there", (f) => rewrite(f, (s) => ({ ...s, modes: undefined }))],
		[
			"the feed was switched to shadow partway",
			(f) => {
				f.options.dependencyFeed = "shadow";
				f.hook(f.read(A, "src/other.ts"));
				f.options.dependencyFeed = "1";
				f.hook(f.read(A, "src/other.ts"));
			},
		],
	])("queues nothing for a session it can't count whole: %s", async (_, change) => {
		const f = await feed();
		const runtime = await runtimeAnalytics(f);
		session(f);
		change(f);
		expire(f);
		prune(f, ROOT2);
		expect(runtime.queued()).toEqual([]);
	});

	// Consent belongs to the session: each case leaves an enrollment that may collect now, so
	// only the observation-time and profile checks keep the session's counts local.
	it.each([
		[
			"began before runtime analytics was enabled",
			async (f: Feed) => {
				session(f);
				return runtimeAnalytics(f, f.now() + 1);
			},
		],
		[
			"ran while runtime analytics was revoked, before a re-enable",
			async (f: Feed) => {
				const runtime = await runtimeAnalytics(f);
				expect(await runtime.revoke()).toBe(true);
				session(f);
				await runtime.enable(f.now() + 1);
				return runtime;
			},
		],
		[
			"ran under another native profile than the enrolled default one",
			async (f: Feed) => {
				const runtime = await runtimeAnalytics(f);
				f.options.env = { CLAUDE_CONFIG_DIR: join(f.home, "opted-out-profile") };
				session(f);
				f.options.env = {};
				return runtime;
			},
		],
	])("queues nothing for a session that %s", async (_, setUp) => {
		const f = await feed();
		const runtime = await setUp(f);
		expire(f);
		prune(f, ROOT2);
		expect(runtime.queued()).toEqual([]);
		// The expired session was still dropped: only the new session's one read remains.
		expect(f.counts()).toMatchObject({ reads: 1 });
	});

	it("queues nothing once the feed is switched off, and drops the session's state", async () => {
		const f = await feed();
		const runtime = await runtimeAnalytics(f);
		session(f);
		f.options.dependencyFeed = "0";
		expire(f);
		f.hook({ ...f.base(C), hook_event_name: "SubagentStart", session_id: ROOT2 });
		expect(runtime.queued()).toEqual([]);
		expect(f.counts()).toBeUndefined();
	});
});

/** Age every session's search follow-up state past its 30-minute TTL. */
function expireFollowups(f: Feed) {
	const base = join(feedRoot({ home: f.home }), "followups-v1");
	const past = new Date(Date.now() - 31 * 60_000);
	for (const name of readdirSync(base)) utimesSync(join(base, name), past, past);
}

// Breaks when a search after a Pharaoh answer lands in the wrong class, tool or window, when a
// pattern, path or session id leaves the machine, or when anything is kept without enrollment.
describe("search follow-ups upload", () => {
	const answer = (f: Feed, tool: string) =>
		f.tool(A, `mcp__pharaoh__${tool}`, { repo: "x" }, [{ type: "text", text: "answer" }]);
	/** One boundary as the hook entry point runs it: the feed first, then the count. */
	const hook = (f: Feed, payload: Record<string, unknown>) => {
		f.hook(payload);
		recordSearchFollowup(payload, f.options, f.now());
	};
	const prompt = (f: Feed, session: string) =>
		hook(f, { hook_event_name: "UserPromptSubmit", session_id: session, cwd: f.home });

	it("keeps eight lock attempts when search follow-ups have no deadline", async () => {
		const f = await feed();
		await runtimeAnalytics(f);
		const payload = answer(f, "get_blast_radius");
		recordSearchFollowup(payload, f.options, f.now());
		const directory = join(feedRoot({ home: f.home }), "followups-v1");
		const [state] = readdirSync(directory);
		expect(state).toMatch(/\.json$/);
		mkdirSync(join(directory, state.replace(/\.json$/, ".lock")), { mode: 0o700 });
		let elapsed = 0;
		vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		const wait = vi.spyOn(Atomics, "wait").mockImplementation(() => {
			elapsed += 2;
			return "timed-out";
		});

		recordSearchFollowup(payload, f.options, f.now());
		expect(wait).toHaveBeenCalledTimes(7);
	});

	it("queues one event per tool with the searches each answer was followed by", async () => {
		const f = await feed();
		const runtime = await runtimeAnalytics(f);
		f.put("src/api.ts", "export const api = 1;\n");
		hook(f, answer(f, "get_blast_radius"));
		hook(f, f.shell(A, 'rg -n "resolveWidget\\(" src'));
		hook(f, f.tool(A, "Grep", { pattern: "resolveWidget", glob: "*.test.ts" }, {}));
		hook(f, f.read(A, "src/api.ts"));
		hook(f, f.shell(A, "git log --oneline | grep secretToken"));
		// A grep that finds nothing exits 1: Claude Code reports it as a failure.
		hook(f, {
			...f.shell(A, 'grep -rn "NO_SUCH_TEXT" src'),
			hook_event_name: "PostToolUseFailure",
		});
		hook(f, f.shell(A, "rg fooBarAfterFive src"));
		hook(f, answer(f, "search_functions"));
		f.advance(11 * 60_000);
		hook(f, f.shell(A, "rg fooBarAfterTenMinutes src"));
		expireFollowups(f);
		prompt(f, ROOT2);
		const events = (await runtime.upload()).filter((sent) => sent.kind === "search_followups");
		const base = { testSearch: 0, callerSearch: 0, literalSearch: 0, bodyRead: 0 };
		const none = { ...base, notSearch: 0, fileReads: 0, firstWithin60s: 0 };
		expect(events.map(({ tool, ...rest }) => ({ tool, ...rest }))).toMatchObject([
			{
				tool: "get_blast_radius",
				answers: 1,
				...{ testSearch: 1, callerSearch: 1, literalSearch: 1, bodyRead: 0 },
				...{ notSearch: 1, fileReads: 1, firstWithin60s: 1 },
				ancestry: "root",
			},
			{ tool: "search_functions", answers: 1, ...none, ancestry: "root" },
		]);
		const uploaded = JSON.stringify(runtime.batches);
		for (const secret of ["resolveWidget", "secretToken", "NO_SUCH_TEXT", "src", ROOT, f.home])
			expect(uploaded).not.toContain(secret);
		// The session's state left with its report.
		expect(readdirSync(join(feedRoot({ home: f.home }), "followups-v1"))).toEqual([]);
	});

	it("keeps no state when runtime analytics is not enrolled", async () => {
		const f = await feed();
		hook(f, answer(f, "get_blast_radius"));
		hook(f, f.shell(A, 'rg -n "resolveWidget\\(" src'));
		expect(existsSync(join(feedRoot({ home: f.home }), "followups-v1"))).toBe(false);
	});
});
