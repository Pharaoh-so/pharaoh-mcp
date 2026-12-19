/** A desktop worktree session starts this proxy in the main checkout; the client's roots name the worktree. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeProcess from "node:process";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type CallToolResult, ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setMemoryInstallScope } from "../project-memory/install-scope.mjs";
import {
	handleLocalWorktreeHook,
	localWorktreeBinding,
	localWorktreeClaimCurrent,
	nativeMemoryRuntimeBinding,
} from "../runtime/local-worktree-hook.mjs";
import type { Backend } from "../src/backend.js";
import { createLocalBlastRuntime } from "../src/local/runtime.js";
import * as scope from "../src/local/scope.js";
import * as workers from "../src/local/worker-host.js";
import { savedSignIn } from "../src/local-host.js";
import { ProxyServer } from "../src/proxy-server.js";
import { handoffFixtureAnalyzer } from "./fixtures/memory-runtime.js";
import { fixtureCredentials, server } from "./native-feed-test-support.js";

const STATUS = "pharaoh_local_worktree_status";
const RECALL = "pharaoh_memory_recall";
const REPO = "example/work";
const READY = "Pharaoh can analyze saved files in this worktree.";
const REFUSED = "Pharaoh could not verify this saved-worktree request.";
const WITHHELD = "Pharaoh withheld this automatic project memory request";
const recallArgs = { repo: REPO, terms: ["made-up decision"] };
const target = { repo: REPO, entity: "a.ts:target", entity_type: "function" };
const contextOf = (status: string) => /local_context "([\w-]{43})"/.exec(status)?.[1] ?? "";
const blast = (status: string) => ({ ...target, local_context: contextOf(status) });
const uri = (path: string) => pathToFileURL(path).href;
const tick = async () => {
	for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve));
};

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const step of cleanup.reverse()) await step();
	cleanup = [];
	setMemoryInstallScope();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

type Place = "main" | "worktree" | "other";
type Paths = Record<Place | "home" | "plain", string>;
interface Options {
	roots?: (paths: Paths) => string[]; // the client's MCP roots; none: no roots capability
	silent?: true; // the client never answers its roots request
	cwd?: Place; // where the proxy starts
	session?: Place; // where the native session runs
	local?: Place; // a Local install's root
}

/** A stdio proxy started in `cwd` as Claude Code launches it, the real hook run in-process for `session`. */
async function desktopSession(o: Options = {}) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-roots-")));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	vi.stubEnv("HOME", home);
	const names = ["main", "worktree", "other", "plain"];
	const p = { home, ...Object.fromEntries(names.map((name) => [name, join(home, name)])) } as Paths;
	for (const dir of [p.main, p.plain]) mkdirSync(dir);
	const env = { HOME: home, PATH: process.env.PATH };
	const git = (...args: string[]) => execFileSync("git", args, { cwd: p.main, env, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("remote", "add", "origin", `https://github.com/${REPO}.git`);
	writeFileSync(join(p.main, "a.ts"), "export function target() {}\n");
	git("add", "a.ts");
	git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "a");
	for (const tree of [p.worktree, p.other]) git("worktree", "add", "-q", "--detach", tree);
	const credentials = fixtureCredentials(REPO);
	const saved = join(home, ".pharaoh", "credentials.json");
	mkdirSync(dirname(saved), { mode: 0o700 });
	writeFileSync(saved, JSON.stringify(credentials), { mode: 0o600 });
	const { analyzer } = handoffFixtureAnalyzer();
	vi.spyOn(workers, "installedLocalAnalyzer").mockReturnValue(analyzer);
	const rootReads = vi.spyOn(scope, "rootCheckouts");
	vi.spyOn(process, "cwd").mockReturnValue(p[o.cwd ?? "main"]);
	const local = o.local && { kind: "local" as const, root: p[o.local] };
	setMemoryInstallScope(local);
	const [entry, client] = [join(home, "launcher"), "claude-code" as const];
	const managed = { entry, signIn: savedSignIn(saved), managedClients: () => [client] };
	const runtime = createLocalBlastRuntime(server, { ...managed, scope: local });
	if (!runtime) throw new Error("Missing local runtime");
	const answered: string[] = [];
	runtime.answer = async (route) => {
		answered.push(route.checkout.root);
		expect(localWorktreeClaimCurrent(route.checkout)).toBe(true);
		return { content: [{ type: "text", text: "local answer" }] };
	};
	// Like the SSE backend: the last memory check runs right before the request leaves.
	const [sent, hold] = [[] as string[], { sends: undefined as Promise<void> | undefined }];
	const callTool = vi.fn(async (name: string, _: unknown, c?: { beforeSend?(): unknown }) => {
		await hold.sends;
		const refused = c?.beforeSend?.();
		if (refused) return refused;
		sent.push(name);
		return { content: [{ type: "text", text: "remembered" }] };
	});
	const backend = { name: "sse", listTools: async () => [], callTool } as unknown as Backend;
	const proxy = new ProxyServer(backend, undefined, runtime, local);
	const [input, output] = [new PassThrough(), new PassThrough()];
	const io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } = nodeProcess;
	vi.spyOn(io, "stdin", "get").mockReturnValue(input);
	vi.spyOn(io, "stdout", "get").mockReturnValue(output);
	await proxy.start();
	// Each roots request answers what the client listed when asked; the first waits for `roots`.
	let listed = o.roots?.(p) ?? [];
	const roots = Promise.withResolvers<void>();
	const waits = [roots.promise];
	cleanup.push(() => roots.resolve());
	const listRoots = async () => {
		const answer = listed;
		await (o.silent ? new Promise(() => {}) : waits.shift());
		return { roots: answer.map((uri) => ({ uri })) };
	};
	const capabilities = o.roots ? { roots: { listChanged: true } } : {};
	const mcp = new Client({ name: client, version: "2.1.347" }, { capabilities });
	if (o.roots) mcp.setRequestHandler(ListRootsRequestSchema, listRoots);
	cleanup.push(() => mcp.close().finally(() => proxy.stop()));
	await mcp.connect(new StdioServerTransport(output, input));
	const binding = localWorktreeBinding(client, entry, credentials, local);
	const memoryRuntime = nativeMemoryRuntimeBinding(client, entry, local);
	const resolveCheckout = (path: string) => scope.resolveLocalCheckout(path, analyzer.reader);
	const hookOptions = { home, client, binding, memoryRuntime, resolveCheckout };
	const mcp_server = { name: "pharaoh", source: local ? "local" : "user" };
	const session = { session_id: "made-up-session", cwd: p[o.session ?? "worktree"] };
	let [prompts, uses] = [0, 0];
	const hook = (event: object) =>
		handleLocalWorktreeHook({ ...session, prompt_id: `p${prompts}`, ...event }, hookOptions);
	/** A native prompt: its readiness challenge, or a made-up one when the hook issues none. */
	const prompt = () => {
		prompts++;
		const cue = hook({ hook_event_name: "UserPromptSubmit" })?.hookSpecificOutput;
		return /challenge: "([\w-]{43})"/.exec(cue?.additionalContext ?? "")?.[1] ?? "A".repeat(43);
	};
	/** A tool call the native client approved with its PreToolUse hook first; returns its text. */
	const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
		const tool = { tool_name: `mcp__pharaoh__${name}`, tool_use_id: `${++uses}`, mcp_server };
		hook({ hook_event_name: "PreToolUse", ...tool, tool_input: args });
		const result = await mcp.callTool({ name, arguments: args }, undefined, { signal });
		return (result as CallToolResult).content.map((c) => ("text" in c ? c.text : "")).join("");
	};
	const changeRoots = async (next: (paths: Paths) => string[]) => {
		listed = next(p);
		await mcp.sendRootsListChanged().then(tick);
	};
	return { ...p, mcp, sent, hold, callTool, roots, rootReads, answered, prompt, call, changeRoots };
}
type Session = Awaited<ReturnType<typeof desktopSession>>;

/** Readiness, a clean recall and one local call all answer for `root`, or none does. */
async function expectSession(s: Session, root: string | undefined) {
	const status = await s.call(STATUS, { challenge: s.prompt() });
	expect(status).toContain(root ? READY : REFUSED);
	expect(await s.call(RECALL, recallArgs)).toContain(root ? "remembered" : WITHHELD);
	expect(s.sent.filter((name) => name === RECALL)).toEqual(root ? [RECALL] : []);
	if (root) expect(await s.call("get_blast_radius", blast(status))).toBe("local answer");
	expect(s.answered).toEqual(root ? [root] : []);
}

describe.skipIf(process.platform === "win32")("desktop worktree sessions", () => {
	const one = (p: Paths) => [uri(p.worktree)];
	const plus = (root: (p: Paths) => string) => (p: Paths) => [...one(p), root(p)];

	it.each([RECALL, STATUS])("serve the worktree to a proxy in main, %s first", async (first) => {
		const s = await desktopSession({ roots: one });
		const challenge = s.prompt();
		// Listing tools and hosted calls never wait for roots; the first explicit call does.
		const pending = first === RECALL ? s.call(RECALL, recallArgs) : s.call(STATUS, { challenge });
		expect((await s.mcp.listTools()).tools.map(({ name }) => name)).toContain(STATUS);
		expect(await s.call("search_functions", { repo: REPO, query: "target" })).toBe("remembered");
		await tick();
		expect(s.sent).toEqual(["search_functions"]);
		s.roots.resolve();
		const reply = await pending;
		const status = first === STATUS ? reply : await s.call(STATUS, { challenge });
		expect(status).toContain(READY);
		expect(first === RECALL ? reply : await s.call(RECALL, recallArgs)).toBe("remembered");
		expect(await s.call("get_blast_radius", blast(status))).toBe("local answer");
		expect(s.answered).toEqual([s.worktree]);
		// The conversation saw saved worktree details: its later recalls stay local.
		expect(await s.call(RECALL, { ...recallArgs, terms: ["another"] })).toContain(WITHHELD);
		expect(s.sent).toEqual(["search_functions", RECALL]);
	});

	/** Options, the checkout every call answers for (none: all refused), and root lookups (1). */
	const cases: Record<string, [Options, Place?, number?]> = {
		"a CLI session's start folder": [{ cwd: "worktree", roots: one }, "worktree"],
		"no roots, in main": [{ session: "main" }, "main", 0],
		"no roots, in a worktree": [{}, undefined, 0],
		"main when roots never come": [{ session: "main", roots: one, silent: true }, "main", 0],
		"a worktree beside a plain folder": [{ roots: plus((p) => uri(p.plain)) }, "worktree"],
		"a worktree listed twice": [{ roots: plus((p) => uri(p.worktree)) }, "worktree"],
		"nothing for two worktrees": [{ roots: plus((p) => uri(p.other)) }],
		"nothing for main and its worktree": [{ roots: plus((p) => uri(p.main)) }],
		"nothing for a root on another host": [{ roots: plus(() => "file://elsewhere.invalid/w") }],
		"nothing for a missing folder": [{ roots: plus((p) => uri(join(p.home, "gone"))) }],
		"nothing for 17 roots": [{ roots: (p) => Array<string>(17).fill(uri(p.worktree)) }],
		"nothing outside a Local install": [{ local: "main", roots: one }],
	};
	it.each(Object.entries(cases))("bind %s", async (_, [options, place, reads = 1]) => {
		const s = await desktopSession(options);
		s.roots.resolve();
		await expectSession(s, place && s[place]);
		expect(s.rootReads).toHaveBeenCalledTimes(reads);
	});

	it("close a used connection for good when its roots change", async () => {
		const s = await desktopSession({ roots: one });
		s.roots.resolve();
		const challenge = s.prompt();
		const held = Promise.withResolvers<void>();
		s.hold.sends = held.promise;
		const pending = s.call(RECALL, recallArgs);
		await tick();
		expect(s.callTool).toHaveBeenCalledTimes(1);
		// A clean conversation binding never stands in for the proof that admitted the held recall.
		const status = await s.call(STATUS, { challenge });
		expect(status).toContain(READY);
		await s.changeRoots((p) => [uri(p.other)]);
		held.resolve();
		expect(await pending).toContain(WITHHELD);
		expect(await s.call("get_blast_radius", blast(status))).toContain(REFUSED);
		await s.changeRoots(one);
		expect(await s.call(STATUS, { challenge: s.prompt() })).toContain(REFUSED);
		expect([s.sent, s.answered]).toEqual([[], []]);
	});

	it("rebind an unused connection to the latest roots, ignoring a late stale answer", async () => {
		const s = await desktopSession({ roots: (p) => [uri(p.other)] });
		await s.changeRoots(one);
		s.roots.resolve();
		await expectSession(s, s.worktree);
	});

	it("release a caller that cancels while roots are pending", async () => {
		const s = await desktopSession({ roots: (p) => [uri(p.other)] });
		const controller = new AbortController();
		const call = s.call(STATUS, { challenge: s.prompt() }, controller.signal);
		const cancelled = expect(call).rejects.toThrow();
		await tick();
		controller.abort();
		await cancelled;
		s.roots.resolve();
		await tick();
		// Had the cancelled call gone on, it would have used the connection and this change would close it.
		await s.changeRoots(one);
		await expectSession(s, s.worktree);
	});
});

it("rootCheckouts reads known folders without a lookup and marks folders it could not verify", () => {
	const checkout = { root: "/w", repoSlug: REPO, worktreeId: "w", device: "1", inode: "1" };
	const known = { directories: ["/w/src", "/w"], checkout };
	// This reader doesn't exist, so any real lookup fails; web roots are skipped.
	const read = (...paths: string[]) =>
		scope.rootCheckouts([...paths.map(uri), "https://example.invalid/"], "/missing-reader", known);
	expect(read("/w/src", "/w")).toEqual({ checkouts: [checkout], complete: true });
	expect(read("/elsewhere")).toEqual({ checkouts: [], complete: false });
});
