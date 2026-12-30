/** A desktop worktree session starts this proxy in the main checkout; the client's roots name the worktree. */
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeProcess from "node:process";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	type CallToolResult,
	ListRootsRequestSchema,
	ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setMemoryInstallScope } from "../project-memory/install-scope.mjs";
import { nativeFeedRegistration } from "../runtime/feed-hooks.mjs";
import { feedRoot, readFeedJSON } from "../runtime/feed-io.mjs";
import {
	appMemoryRuntimeBinding,
	handleLocalWorktreeHook,
	localWorktreeBinding,
	localWorktreeClaimCurrent,
	nativeMemoryRuntimeBinding,
} from "../runtime/local-worktree-hook.mjs";
import type { Backend } from "../src/backend.js";
import { saveAuthorizedCredentials } from "../src/credentials.js";
import { HandoffConnection } from "../src/handoff-tools.js";
import { createLocalBlastRuntime } from "../src/local/runtime.js";
import * as scope from "../src/local/scope.js";
import * as workers from "../src/local/worker-host.js";
import { savedSignIn } from "../src/local-host.js";
import { NATIVE_SHARE_TOOL, NativeFeedRuntime } from "../src/native-feed.js";
import { ProxyServer } from "../src/proxy-server.js";
import { handoffFixtureAnalyzer } from "./fixtures/memory-runtime.js";
import { claudeReleases, fixtureCredentials, server } from "./native-feed-test-support.js";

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
type Paths = Record<Place | "home" | "plain" | "broken", string>;
interface Options {
	roots?: (paths: Paths) => string[]; // the client's MCP roots; none: no roots capability
	silent?: true; // the client never answers its roots request
	cwd?: Place; // where the proxy starts
	session?: Place; // where the native session runs
	local?: Place; // a Local install's root
	remote?: false; // the repository has no GitHub remote
	appCopy?: true; // Claude's desktop app passes its own copy, which answers every tool both list
	slow?: true; // looking at the start folder fails until the test sets `disk.slow` to false
	chat?: string; // the native chat id Claude Code gives the process it starts
	desktopApp?: true; // the app's entrypoint value, which a `claude -p` started in its chats inherits
}

/** A stdio proxy started in `cwd` as Claude Code launches it, the real hook run in-process for `session`. */
async function desktopSession(o: Options = {}) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-roots-")));
	cleanup.push(() => rmSync(home, { recursive: true, force: true }));
	vi.stubEnv("HOME", home);
	const names = ["main", "worktree", "other", "plain", "broken"];
	const p = { home, ...Object.fromEntries(names.map((name) => [name, join(home, name)])) } as Paths;
	for (const dir of [p.main, p.plain, p.broken]) mkdirSync(dir);
	writeFileSync(join(p.broken, ".git"), "gitdir: /made-up/gone\n");
	const env = { HOME: home, PATH: process.env.PATH };
	const git = (...args: string[]) => execFileSync("git", args, { cwd: p.main, env, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	if (o.remote !== false) git("remote", "add", "origin", `https://github.com/${REPO}.git`);
	writeFileSync(join(p.main, "a.ts"), "export function target() {}\n");
	git("add", "a.ts");
	git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "a");
	for (const tree of [p.worktree, p.other]) git("worktree", "add", "-q", "--detach", tree);
	const credentials = fixtureCredentials(REPO);
	const saved = join(home, ".pharaoh", "credentials.json");
	mkdirSync(dirname(saved), { mode: 0o700 });
	await saveAuthorizedCredentials(credentials, saved);
	const { analyzer } = handoffFixtureAnalyzer();
	vi.spyOn(workers, "installedLocalAnalyzer").mockReturnValue(analyzer);
	const rootReads = vi.spyOn(scope, "rootCheckouts");
	const [disk, look] = [{ slow: o.slow }, scope.resolveLocalCheckout];
	if (o.slow)
		vi.spyOn(scope, "resolveLocalCheckout").mockImplementation((...args) =>
			disk.slow ? { kind: "unverified" } : look(...args),
		);
	vi.spyOn(process, "cwd").mockReturnValue(p[o.cwd ?? "main"]);
	const local = o.local && { kind: "local" as const, root: p[o.local] };
	setMemoryInstallScope(local);
	const [entry, client] = [join(home, "launcher"), "claude-code" as const];
	const managed = {
		entry,
		signIn: savedSignIn(saved),
		managedClients: () => [client],
		desktopApp: o.appCopy || o.desktopApp,
		chat: o.chat,
	};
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
	const inputSchema = { type: "object" as const };
	const hosted = { lists: 0, repo: "one's repo", connection: {} };
	const listTools = async () => {
		hosted.lists++;
		return [{ name: "hosted", title: hosted.repo, inputSchema }];
	};
	const lists = { listTools, listSource: () => hosted.connection };
	const backend = { name: "sse", ...lists, callTool } as unknown as Backend;
	const feed = new NativeFeedRuntime({
		client,
		registration: nativeFeedRegistration(client, { home }),
		server,
		serverArgv: [],
		credentials,
		home,
		followsRoots: true,
	});
	/** Where this process is registered for swarm notices. */
	const registered = () => {
		const directory = join(feedRoot({ home }), "connections");
		const names = readdirSync(feedRoot({ home })).includes("connections")
			? readdirSync(directory)
			: [];
		return names.map((name) => readFeedJSON(join(directory, name), 2048)?.checkout);
	};
	// Handoff's own checks have their own tests; a chat that names itself lists its tools.
	const tasks = o.chat ? { bind: () => ({ current: () => true }) as never } : undefined;
	const none = undefined;
	if (o.chat) vi.spyOn(HandoffConnection.prototype, "available").mockReturnValue(true);
	const proxy = new ProxyServer(backend, none, runtime, local, none, feed, none, none, tasks);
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
		const answer = listed; // read before waiting, as a slow client would
		await (o.silent ? new Promise(() => {}) : waits.shift());
		return { roots: answer.map((uri) => ({ uri })) };
	};
	const capabilities = o.roots ? { roots: { listChanged: true } } : {};
	const mcp = new Client({ name: client, version: claudeReleases().qualified }, { capabilities });
	if (o.roots) mcp.setRequestHandler(ListRootsRequestSchema, listRoots);
	cleanup.push(() => mcp.close().finally(() => proxy.stop()));
	await mcp.connect(new StdioServerTransport(output, input));
	// One long-lived copy outside any checkout, under the app's own client name.
	const app = new Client({ name: "local-agent-mode-pharaoh", version: "1.0.0" });
	if (o.appCopy) {
		const [appInput, appOutput] = [new PassThrough(), new PassThrough()];
		vi.spyOn(io, "stdin", "get").mockReturnValue(appInput);
		vi.spyOn(io, "stdout", "get").mockReturnValue(appOutput);
		const copy = new ProxyServer(backend, undefined, createLocalBlastRuntime(server, managed));
		await copy.start();
		cleanup.push(() => app.close().finally(() => copy.stop()));
		await app.connect(new StdioServerTransport(appOutput, appInput));
	}
	const binding = localWorktreeBinding(client, entry, credentials, local);
	const memoryRuntime = nativeMemoryRuntimeBinding(client, entry, local);
	const resolveCheckout = (path: string) => scope.resolveLocalCheckout(path, analyzer.reader);
	const appMemoryRuntime = appMemoryRuntimeBinding(entry);
	const hookOptions = { home, client, binding, memoryRuntime, appMemoryRuntime, resolveCheckout };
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
		const toApp = o.appCopy && name !== STATUS;
		const mcp_server = { name: "pharaoh", source: toApp ? "sdk" : local ? "local" : "user" };
		const tool = { tool_name: `mcp__pharaoh__${name}`, tool_use_id: `${++uses}`, mcp_server };
		const decision = hook({ hook_event_name: "PreToolUse", ...tool, tool_input: args });
		const denied = decision?.hookSpecificOutput.permissionDecisionReason;
		if (o.appCopy && denied) return denied; // the client never sends a denied call
		const copy = toApp ? app : mcp;
		const result = await copy.callTool({ name, arguments: args }, undefined, { signal });
		return (result as CallToolResult).content.map((c) => ("text" in c ? c.text : "")).join("");
	};
	const changeRoots = async (next: (paths: Paths) => string[]) => {
		listed = next(p);
		await mcp.sendRootsListChanged().then(tick);
	};
	const signInAs = (github_login: string) =>
		saveAuthorizedCredentials({ ...credentials, github_login }, saved);
	const chat = { mcp, app, hook, disk, hosted, signInAs };
	const seen = { ...chat, sent, hold, callTool, roots, waits, rootReads, answered };
	return { ...p, ...seen, feed, credentials, registered, prompt, call, changeRoots };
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

/** The tools listed again once `change` has made the chat's copy send a notice. */
async function listedAfter(s: Session, change: () => unknown) {
	const noticed = new Promise<void>((resolve) =>
		s.mcp.setNotificationHandler(ToolListChangedNotificationSchema, () => resolve()),
	);
	await change();
	await noticed;
	return (await s.mcp.listTools()).tools.map((tool) => tool.title ?? tool.name);
}

describe.skipIf(process.platform === "win32")(
	"a Code chat beside the desktop app's own copy",
	() => {
		const open = () => desktopSession({ appCopy: true, cwd: "worktree" });

		it("answers a saved-file lookup on the tool only this chat's server lists", async () => {
			const s = await open();
			const challenge = s.prompt();
			// Without a checked connection, the shared tool says to check first.
			expect(await s.call("get_blast_radius", { ...target, scope: "local" })).toMatch(
				/Call pharaoh_local_worktree_status with the challenge/,
			);
			const status = await s.call(STATUS, { challenge });
			expect(status).toContain("call pharaoh_local_worktree_status again with local_context");
			const lookup = blast(status);
			expect(await s.call("get_blast_radius", lookup)).toMatch(
				/Send the same arguments to pharaoh_local_worktree_status instead/,
			);
			expect(await s.call(STATUS, { ...lookup, repo: "example/other" })).toContain(REPO);
			expect(await s.call(STATUS, { ...lookup, scope: "hosted" })).toContain("can't use these");
			expect(await s.call(STATUS, { ...lookup, challenge })).toContain("can't use these arguments");
			expect(s.answered).toEqual([]);
			expect(await s.call(STATUS, lookup)).toBe("local answer");
			expect(await s.call(STATUS, { ...lookup, scope: "local", depth: 1 })).toBe("local answer");
			expect(s.answered).toEqual([s.worktree, s.worktree]);
			// A lookup no hook approved is refused here, never forwarded.
			const unapproved = await s.mcp.callTool({ name: STATUS, arguments: { ...lookup, depth: 2 } });
			expect(unapproved.isError).toBe(true);
			expect(s.callTool).not.toHaveBeenCalled();
			s.hook({ hook_event_name: "Stop" });
			expect(await s.call(STATUS, lookup)).toContain("checking again won't change that");
		});

		it("holds a recall once any chat that sent the same one used saved files", async () => {
			const s = await open();
			const other = { ...recallArgs, terms: ["another question"] };
			const status = await s.call(STATUS, { challenge: s.prompt() });
			// One copy serves every chat. Both chats' hooks approve the same arguments before either is sent.
			const second = { session_id: "second-chat", prompt_id: "second-prompt" };
			s.hook({ hook_event_name: "UserPromptSubmit", ...second });
			const mcp_server = { name: "pharaoh", source: "sdk" };
			const recall = {
				hook_event_name: "PreToolUse",
				tool_name: `mcp__pharaoh__${RECALL}`,
				mcp_server,
			};
			const approve = (id: string, tool_input: object) =>
				s.hook({ ...recall, ...second, tool_use_id: id, tool_input });
			expect(approve("same", recallArgs)).toBeUndefined();
			const send = async (args: Record<string, unknown>) =>
				JSON.stringify(await s.app.callTool({ name: RECALL, arguments: args }));
			const records = join(s.home, ".pharaoh", "local-worktree", "memory-calls.json");
			const gate = Promise.withResolvers<void>();
			s.hold.sends = gate.promise;
			const waiting = [s.call(RECALL, recallArgs), send(recallArgs)];
			await tick();
			expect(s.callTool).toHaveBeenCalledTimes(2);
			expect(await s.call(STATUS, blast(status))).toBe("local answer");
			const recorded = readFileSync(records);
			// The records expire or make room for others while both calls wait.
			writeFileSync(records, JSON.stringify({ version: 1, calls: [] }));
			gate.resolve();
			// Identical arguments can't say which chat a call came from, so neither goes out.
			for (const reply of await Promise.all(waiting)) expect(reply).toContain(WITHHELD);
			writeFileSync(records, recorded);
			expect(await send(recallArgs)).toContain(WITHHELD);
			// Unreadable records prove nothing, so the call is held until a hook writes good ones.
			writeFileSync(records, "{");
			expect(await send(other)).toContain(WITHHELD);
			expect(s.sent).toEqual([]);
			expect(await s.call(RECALL, recallArgs)).toContain("used local checkout analysis");
			// The second chat's own question still goes out.
			expect(approve("own", other)).toBeUndefined();
			expect(await send(other)).toContain("remembered");
		});

		it("offers this chat's own tools again on each message, for one hosted list per account", async () => {
			const s = await desktopSession({ appCopy: true, chat: "made-up-session" });
			const own = [STATUS, "design_context", "pharaoh_handoff", "pharaoh_handoff_manage"];
			const again = () => listedAfter(s, () => s.prompt());
			for (const repo of ["one's repo", "one's repo", "one's repo", "two's repo"]) {
				if (repo !== s.hosted.repo) await s.signInAs("someone-else");
				s.hosted.repo = repo;
				expect(await again()).toEqual(expect.arrayContaining([...own, repo]));
			}
			expect(s.hosted.lists).toBe(2);
		});

		it("sends a terminal chat no notice, and reads its hosted list each time", async () => {
			const s = await desktopSession({ chat: "made-up-session" });
			const notice = vi.fn();
			s.mcp.setNotificationHandler(ToolListChangedNotificationSchema, notice);
			s.prompt();
			await new Promise((resolve) => setTimeout(resolve, 300)); // well past a watch event
			expect(notice).not.toHaveBeenCalled();
			await s.mcp.listTools();
			await s.mcp.listTools();
			expect(s.hosted.lists).toBe(2);
		});

		it("offers saved files after a slow disk made its first look fail", async () => {
			const slow = { desktopApp: true, session: "main", slow: true } as const;
			const s = await desktopSession({ ...slow, chat: "made-up-session" });
			expect(JSON.stringify(await s.mcp.listTools())).not.toContain(STATUS);
			s.disk.slow = undefined;
			let challenge = "";
			expect(await listedAfter(s, () => (challenge = s.prompt()))).toContain(STATUS);
			expect(await s.call(STATUS, { challenge })).toContain(READY);
		});

		it("answers on both tools when only the app's entrypoint value was inherited", async () => {
			const s = await desktopSession({ desktopApp: true, cwd: "worktree" });
			const status = await s.call(STATUS, { challenge: s.prompt() });
			expect(status).toContain("call pharaoh_local_worktree_status again with local_context");
			expect(await s.call(STATUS, blast(status))).toBe("local answer");
			expect(await s.call("get_blast_radius", { ...blast(status), depth: 1 })).toBe("local answer");
		});

		it("never lets an ended turn's unused record hold back an ordinary chat", async () => {
			const s = await open();
			s.prompt();
			const event = { hook_event_name: "PreToolUse", tool_name: `mcp__pharaoh__${RECALL}` };
			const mcp_server = { name: "pharaoh", source: "sdk" };
			const recall = { ...event, mcp_server, tool_use_id: "unused", tool_input: recallArgs };
			expect(s.hook(recall)).toBeUndefined();
			s.hook({ hook_event_name: "Stop" });
			// The app's copy also answers chats without hooks, so a call it can't record goes ahead.
			expect(s.hook({ ...recall, tool_use_id: "late" })).toBeUndefined();
			const reply = await s.app.callTool({ name: RECALL, arguments: recallArgs });
			expect(JSON.stringify(reply)).toContain("remembered");
		});
	},
);

describe.skipIf(process.platform === "win32")("desktop worktree sessions", () => {
	const one = (p: Paths) => [uri(p.worktree)];
	const plus = (root: (p: Paths) => string) => (p: Paths) => [...one(p), root(p)];

	const plainFirst = (p: Paths) => [uri(p.plain), ...one(p)];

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

	/**
	 * Options, the checkout every call answers for (none: all refused), root lookups (1), and where
	 * swarm notices are registered when that differs (null: nowhere).
	 */
	const cases: Record<string, [Options, Place?, number?, (Place | null)?]> = {
		"a CLI session's start folder": [{ cwd: "worktree", roots: one }, "worktree"],
		"no roots, in main": [{ session: "main" }, "main", 0],
		"no roots, in a worktree": [{}, undefined, 0, "main"],
		"main when roots never come": [{ session: "main", roots: one, silent: true }, "main", 0, null],
		"a worktree before a plain folder": [{ roots: plus((p) => uri(p.plain)) }, "worktree"],
		"no notices when a plain folder is first": [{ roots: plainFirst }, "worktree", 1, null],
		"a worktree listed twice": [{ roots: plus((p) => uri(p.worktree)) }, "worktree"],
		"nothing for two worktrees": [{ roots: plus((p) => uri(p.other)) }],
		"nothing for main and its worktree": [{ roots: plus((p) => uri(p.main)) }],
		"nothing for a root on another host": [{ roots: plus(() => "file://elsewhere.invalid/w") }],
		"nothing for a missing folder": [{ roots: plus((p) => uri(join(p.home, "gone"))) }],
		"nothing beside a broken Git link": [{ roots: plus((p) => uri(p.broken)) }],
		"nothing for 17 roots": [{ roots: (p) => Array<string>(17).fill(uri(p.worktree)) }],
		"nothing outside a Local install": [{ local: "main", roots: one }, undefined, 1, "worktree"],
		"main for an empty list": [{ session: "main", roots: () => [] }, "main", 1, null],
	};
	it.each(Object.entries(cases))("bind %s", async (_, [
		options,
		place,
		reads = 1,
		feed = place,
	]) => {
		const s = await desktopSession(options);
		expect(s.registered()).toEqual(options.roots ? [] : [s.main]);
		s.roots.resolve();
		await expectSession(s, place && s[place]);
		expect(s.rootReads).toHaveBeenCalledTimes(reads);
		expect(s.registered()).toEqual(feed ? [s[feed]] : []);
	});

	it("moves swarm notices with the client's roots, never leaving a stale folder", async () => {
		vi.useFakeTimers({ toFake: ["setInterval"] });
		cleanup.push(() => vi.useRealTimers());
		// The feed needs no GitHub remote, unlike local scope.
		const s = await desktopSession({ roots: one, remote: false });
		const relisted = vi.fn();
		s.mcp.setNotificationHandler(ToolListChangedNotificationSchema, relisted);
		const names = async () => (await s.mcp.listTools()).tools.map(({ name }) => name);
		// A slow answer registers nothing, whatever else happens meanwhile.
		expect(await names()).not.toContain(NATIVE_SHARE_TOOL.name);
		s.feed.adoptCredentials(s.credentials);
		vi.advanceTimersByTime(10_000);
		expect(s.registered()).toEqual([]);
		s.roots.resolve();
		await tick();
		expect(s.registered()).toEqual([s.worktree]);
		expect(relisted).toHaveBeenCalledOnce();
		expect(await names()).toContain(NATIVE_SHARE_TOOL.name);

		const late = Promise.withResolvers<void>();
		s.waits.push(late.promise);
		await s.changeRoots((p) => [uri(p.main)]);
		expect(s.registered()).toEqual([]);
		await s.changeRoots((p) => [uri(p.other)]);
		expect(s.registered()).toEqual([s.other]);
		late.resolve();
		await tick();
		expect(s.registered()).toEqual([s.other]);

		// A failed request never falls back to the start folder; the next heartbeat asks again.
		s.waits.push(Promise.reject(new Error("made-up failure")));
		await s.changeRoots(one);
		expect(s.registered()).toEqual([]);
		vi.advanceTimersByTime(10_000);
		await tick();
		expect(s.registered()).toEqual([s.worktree]);

		// A closed connection stays closed, even when an answer is still on its way.
		const closing = Promise.withResolvers<void>();
		s.waits.push(closing.promise);
		await s.changeRoots((p) => [uri(p.other)]);
		await s.mcp.close();
		closing.resolve();
		await tick();
		vi.advanceTimersByTime(10_000);
		expect(s.registered()).toEqual([]);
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
