/**
 * Dependency feed gate: a native worker that verifiably read a file hears, at its next
 * boundary, that the file changed on disk. Nobody else does. Real installed hook bundle,
 * real files and feed state; workers and their tool results are simulated.
 * Breaks when: a decoy, the writer or a self-writing reader is told; a change is missed at
 * the first eligible boundary; a stale or unknown handoff replays; the feed leaks when off.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { setNativeFeedDependencyMode } from "../runtime/feed-hooks.mjs";
import { feedRoot } from "../runtime/feed-io.mjs";
import {
	confirmNativeFeedEmission,
	prepareNativeFeedOutput,
	readOnlyShell,
	recordOversizedNativeFeedBoundary,
	runNativeFeedHook,
	summarizeDependencyFeed,
} from "../runtime/native-feed-hook.mjs";
import {
	fixtureConnection,
	fixtureProof,
	nativeInstallation,
	registration,
	server,
} from "./native-feed-test-support.js";

type Client = "claude-code" | "codex";
const ROOT = "11111111-1111-4111-8111-111111111111";
const REPO = "fixture/dependency";
const [A, B, C, D] = [
	"a1111111111111111",
	"a2222222222222222",
	"a3333333333333333",
	"a4444444444444444",
];
const homes: string[] = [];
afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

async function feed(mode: string | null = "1", client: Client = "claude-code") {
	let clock = Date.now();
	const now = () => clock;
	const install = await nativeInstallation(now, REPO, "private-access", client);
	const { home, credentialsPath, checkout, generation: signIn, cohort, store } = install;
	homes.push(home);
	const [name, clientVersion] =
		client === "codex" ? ["codex-mcp-client", "0.166.0"] : ["claude-code", "2.1.334"];
	const connection = fixtureConnection(cohort, signIn, checkout, { client, name, clientVersion });
	expect(store.recordFeedConnection(connection)).toBe(true);
	const proof = () => fixtureProof(signIn, checkout, clock, { owner: 456, repo: REPO, epoch: 1 });
	const prove = () => store.putAccessProof({ cohort, proof: proof() });
	expect(prove()).toBe(true);
	const scope = { client, registration, server, serverArgv: [], home, credentialsPath, now };
	const options = { ...scope, launch: () => {}, dependencyFeed: mode };
	const file = (path: string) => join(checkout, path);
	const text = (path: string) => readFileSync(file(path), "utf8");
	const put = (path: string, value: string) => {
		mkdirSync(dirname(file(path)), { recursive: true });
		writeFileSync(file(path), value);
	};
	const base = (agent: string) => ({
		...{ hook_event_name: "PostToolUse", session_id: ROOT, agent_id: agent },
		...{ agent_type: "general-purpose", cwd: checkout },
	});
	const tool = (agent: string, tool_name: string, tool_input: object, tool_response: unknown) => ({
		...base(agent),
		...{ tool_name, tool_input, tool_response },
	});
	const read = (agent: string, path: string, startLine = 1, count?: number) => {
		const at = isAbsolute(path) ? path : file(path);
		const all = readFileSync(at, "utf8").split("\n").slice(0, -1);
		const lines = all.slice(startLine - 1, count && startLine - 1 + count);
		const result = { filePath: at, content: lines.join("\n"), numLines: lines.length };
		const shown = { ...result, startLine, totalLines: all.length };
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
	const counts = () => summarizeDependencyFeed({ home, credentialsPath }).roots[0]?.counts;
	const advance = (ms: number) => (clock += ms);
	const stateDir = (base = join(feedRoot({ home }), "dependency-v1")) =>
		join(base, readdirSync(base)[0], readdirSync(join(base, readdirSync(base)[0]))[0]);
	const files = { home, options, file, text, put, read, shell, bash, edit, write };
	return { ...files, hook, start, counts, prove, tool, advance, stateDir };
}

type Feed = Awaited<ReturnType<typeof feed>>;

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
	it("emits nothing when the final recheck outlasts the hook's deadline", async () => {
		const f = await feed();
		f.put("src/d.ts", "1\n");
		f.start(A, B);
		f.hook(f.read(C, "src/d.ts"), false);
		f.put("src/d.ts", "2\n");
		const startedAt = performance.now() - 90;
		const output = runNativeFeedHook(f.bash(C, "ls"), { ...f.options, startedAt });
		const seeded = /recipientToken=[\s\S]*changed on/;
		expect(output?.hookSpecificOutput.additionalContext).toMatch(seeded);
		// Hold every recipient lock so the claim recheck spins past the 150 ms deadline.
		const rootDir = f.stateDir();
		for (const name of readdirSync(rootDir).filter((entry) => entry.endsWith(".json")))
			mkdirSync(join(rootDir, name.replace(".json", ".lock")), { mode: 0o700 });
		// The first recheck still passes at 138 ms; the claim recheck then spins at least 16 ms.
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
		f.put("src/h.ts", "1\n");
		f.start(A, B);
		f.hook(f.read(A, "src/h.ts"));
		f.put("src/h.ts", "2\n");
		expect(f.hook(f.bash(A, "pwd")).notices).toEqual([]);
		f.hook(f.read(A, "src/h.ts"));
		expect(f.counts()).toMatchObject({
			shadowHandoffs: 1,
			shadowFollowupReads: 1,
			claims: 0,
			handoffs: 0,
		});
	});

	it("writes nothing when off, and stops after sign-out", async () => {
		const off = await feed(null);
		off.put("src/o.ts", "1\n");
		off.start(A, B);
		off.hook(off.read(A, "src/o.ts"));
		off.put("src/o.ts", "2\n");
		expect(off.hook(off.bash(A, "npm test")).notices).toEqual([]);
		expect(existsSync(join(feedRoot({ home: off.home }), "dependency-v1"))).toBe(false);
		const f = await feed();
		f.put("src/o.ts", "1\n");
		f.start(A, B);
		f.hook(f.read(A, "src/o.ts"));
		f.put("src/o.ts", "2\n");
		rmSync(join(f.home, ".pharaoh", "credentials.json"));
		expect(f.hook(f.bash(A, "pwd")).output).toBeNull();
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
	it("keeps a delivering boundary within the packaged 150 ms budget", async () => {
		const f = await feed();
		for (let n = 0; n < 24; n++)
			f.put(`src/l${n}.ts`, `export const l${n} = ${"x".repeat(2000)};\n`);
		f.start(A, B);
		for (let n = 0; n < 24; n++) f.hook(f.read(A, `src/l${n}.ts`));
		const module = pathToFileURL(join(import.meta.dirname, "../runtime/native-feed-hook.mjs")).href;
		const driver = `import {readFileSync} from 'node:fs';import {runNativeFeedHook,prepareNativeFeedOutput,confirmNativeFeedEmission} from ${JSON.stringify(module)};const {payload,options}=JSON.parse(readFileSync(0,'utf8'));const output=runNativeFeedHook(payload,{...options,startedAt:performance.now()-process.uptime()*1000,launch:()=>{}});if(output&&prepareNativeFeedOutput(output)){process.stdout.write(JSON.stringify(output));confirmNativeFeedEmission(output);}`;
		let delivered = 0;
		// "On" goes through the session variable; "off" adds nothing to the base hook.
		const options = { ...f.options, now: undefined, dependencyFeed: undefined };
		const sample = (on: boolean, index: number) => {
			if (on) f.put(`src/l${index}.ts`, `export const l = ${randomUUID()};\n`);
			f.prove();
			const started = performance.now();
			const child = spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
				input: JSON.stringify({ payload: f.bash(A, "pwd"), options }),
				env: { ...process.env, PHARAOH_NATIVE_DEPENDENCY_FEED: on ? "1" : "0" },
				encoding: "utf8",
				timeout: 2_000,
			});
			expect(child.status, child.stderr).toBe(0);
			if (child.stdout.includes("changed on disk")) delivered++;
			return performance.now() - started;
		};
		const p95 = (values: number[]) =>
			values.sort((l, r) => l - r)[Math.ceil(values.length * 0.95) - 1];
		const on: number[] = [];
		const off: number[] = [];
		for (let index = 0; index < 24; index++) {
			const timeOn = sample(true, index);
			const timeOff = sample(false, index);
			if (index < 4) continue;
			on.push(timeOn);
			off.push(timeOff);
		}
		const report = `on p95 ${p95(on).toFixed(1)} ms, off p95 ${p95(off).toFixed(1)} ms, ${delivered}/24 delivered`;
		console.info(`dependency feed latency: ${report}`);
		expect(p95(on), report).toBeLessThanOrEqual(150);
		// Deadlines run from process start, as installed; a loaded machine defers some notices.
		expect(delivered, report).toBeGreaterThanOrEqual(12);
	});
});
