/** The managed launch must prove caller, registration, server, checkout, and hook consent. */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { conversationMemoryBinding } from "../project-memory/local.mjs";
import { PROJECT_MEMORY_ORIGIN } from "../project-memory/memory-api.mjs";
import type { HandoffManagerSession } from "../runtime/handoff.mjs";
import type { Backend } from "../src/backend.js";
import { HandoffConnection, type HandoffHost } from "../src/handoff-tools.js";
import { handoffHost } from "../src/local-host.js";
import { handoffFixtureAnalyzer } from "./fixtures/memory-runtime.js";

const f = vi.hoisted(() => ({
	credentials: vi.fn(),
	registration: vi.fn(),
	verified: vi.fn(),
	checkout: vi.fn(),
	analyzer: undefined as unknown,
	access: vi.fn(),
	catalog: vi.fn(),
	manager: vi.fn(),
}));
vi.mock("../src/credentials.js", async (original) => ({
	...(await original<typeof import("../src/credentials.js")>()),
	readCredentials: f.credentials,
}));
vi.mock("../runtime/feed-identity.mjs", async (original) => ({
	...(await original<typeof import("../runtime/feed-identity.mjs")>()),
	readFeedRegistration: f.registration,
}));
vi.mock("../src/client-install.js", () => ({ verifiedCodingClients: f.verified }));
vi.mock("../src/local/scope.js", async (original) => {
	const scope = await original<typeof import("../src/local/scope.js")>();
	return {
		...scope,
		resolveLocalCheckout: f.checkout.mockImplementation(scope.resolveLocalCheckout),
	};
});
vi.mock("../src/local/worker-host.js", async (original) => {
	const host = await original<typeof import("../src/local/worker-host.js")>();
	const installed = (path?: string) => f.analyzer ?? host.installedLocalAnalyzer(path);
	return { ...host, installedLocalAnalyzer: installed };
});
vi.mock("../runtime/handoff-move-command.mjs", () => ({ createHandoffCatalogAccess: f.access }));
vi.mock("../runtime/handoff-tasks.mjs", async (original) => ({
	...(await original<typeof import("../runtime/handoff-tasks.mjs")>()),
	runHandoffTasks: f.catalog,
}));
vi.mock("../runtime/handoff.mjs", () => ({ runAuthorizedHandoffManager: f.manager }));

const savedArgs = process.argv;
const registration = "224b3702-3471-4a3e-a70c-84d05d3d3219";
f.analyzer = handoffFixtureAnalyzer(afterAll).analyzer;
const home = realpathSync(mkdtempSync(join(tmpdir(), "handoff-folders-")));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const root = join(home, "repo");
const git = (...args: string[]) => execFileSync("git", ["-C", home, ...args]);
const repo = (name: string, host: string) => {
	git("init", "-q", "-b", "main", name);
	git("-C", name, "remote", "add", "origin", `https://${host}/example/work.git`);
	return join(home, name);
};
repo("repo", "github.com");
const uri = pathToFileURL(root).href;
const feed = ["--feed-client", "codex", "--feed-registration", registration];
const launch = (...extra: string[]) => {
	process.argv = [...savedArgs.slice(0, 2), ...feed, ...extra];
};
beforeEach(() => {
	vi.clearAllMocks();
	launch();
	f.credentials.mockReturnValue({ sse_url: new URL("/sse", PROJECT_MEMORY_ORIGIN).href });
	f.registration.mockReturnValue(registration);
	f.verified.mockReturnValue(["codex", "claude-code"]);
	vi.spyOn(process, "cwd").mockReturnValue(root);
	f.catalog.mockResolvedValue({ status: "ok" });
});
afterEach(() => {
	process.argv = savedArgs;
});

/** Bind to the repo's folder, or to a client without roots. A refusal has no `current`. */
const bind = (host: HandoffHost, client: "codex" | "claude-code", roots = [uri]) =>
	host.bind(client, roots) as Exclude<ReturnType<HandoffHost["bind"]>, { refused: string }>;

it("uses the one repo among a chat's folders, and says why when there are two", async () => {
	const [plain, branch] = [join(home, "plain"), join(home, "branch")];
	mkdirSync(plain);
	const author = ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid"];
	git("-C", "repo", ...author, "commit", "-q", "--allow-empty", "-m", "a");
	git("-C", "repo", "worktree", "add", "-q", "-b", "side", branch);
	let folders: string[] = [];
	const c = managed(true, true, () => folders);
	/** The same chat's next call after its folders change. */
	const open = async (...paths: string[]) => {
		folders = paths.map((path) => pathToFileURL(path).href);
		c.rootsChanged();
		f.access.mockClear();
		const names = (await c.tools(signal)).map(({ name }) => name).join();
		const reply = await c.call("pharaoh_handoff", { handoff: { action: "list" } }, signal);
		return [f.access.mock.calls[0]?.[0].cwd, names, JSON.stringify(reply.content)];
	};
	expect((await open(root, plain))[0]).toBe(root);
	expect((await open(plain, root, join(root, ".git/..")))[0]).toBe(root);
	expect((await open(branch, plain))[0]).toBe(branch);
	for (const second of [branch, repo("other", "github.com"), repo("gitlab", "gitlab.com")])
		for (const list of [
			[root, second],
			[second, plain, root],
		])
			expect(await open(...list)).toEqual([
				undefined,
				"pharaoh_handoff,pharaoh_handoff_manage",
				expect.stringContaining("more than one repo or worktree open"),
			]);
	expect((await open(root, join(home, "gone")))[2]).toContain("couldn't check every folder");
	expect((await open(plain)).slice(0, 2)).toEqual([undefined, ""]);
	expect((await open(root))[0]).toBe(root);
});

it("never takes global cwd, a claimed peer, a changed profile, or a different scoped checkout as authority", () => {
	const global = handoffHost();
	expect(global.bind("codex")).toBeUndefined();
	expect(bind(global, "claude-code")).toBeUndefined();
	const local = handoffHost({ kind: "local", root });
	expect(local.bind("codex")).toBeUndefined();
	expect(bind(local, "codex")?.current()).toBe(true);
	expect(bind(handoffHost({ kind: "local", root: resolve("other") }), "codex")).toBeUndefined();
	const bound = bind(global, "codex");
	expect(bound).toBeDefined();
	expect(f.verified).toHaveBeenCalledWith(
		expect.objectContaining({
			projectRoot: root,
			requireExactArgs: true,
			requireWorktreeHooks: true,
			rejectProjectOverrides: true,
			runningLaunch: { command: process.execPath, args: [expect.any(String), ...feed] },
			requiredFeedRegistration: registration,
		}),
	);
	f.registration.mockReturnValue("rotated");
	expect(bound?.current()).toBe(false);
	expect(bind(global, "codex")).toBeUndefined();
	expect(f.catalog).not.toHaveBeenCalled();
});

it.each([
	undefined,
	PROJECT_MEMORY_ORIGIN,
	"https://other.invalid",
])("retains the server launch argument %s for catalog authority", async (server) => {
	launch(...(server ? ["--server", server] : []));
	f.credentials.mockReturnValue({ sse_url: new URL("/sse", server ?? PROJECT_MEMORY_ORIGIN).href });
	const global = handoffHost();
	const bound = bind(global, "codex");
	expect(bound).toBeDefined();
	await bound?.run({ action: "list" }, () => true);
	expect(f.access).toHaveBeenCalledWith(
		expect.objectContaining({ client: "codex", server, cwd: root }),
	);
	const current = f.catalog.mock.calls[0][1].current;
	expect(current()).toBe(true);
	f.checkout.mockReturnValueOnce({ kind: "checkout", checkout: { root, worktreeId: "changed" } });
	expect(current()).toBe(false);
	f.credentials.mockReturnValue({ sse_url: "https://wrong.invalid/sse" });
	expect(bind(global, "codex")).toBeUndefined();
});

it("supports verified Claude Code with no feed, then closes when registration is removed", () => {
	process.argv = savedArgs.slice(0, 2);
	f.verified.mockReturnValue(["claude-code"]);
	const host = handoffHost();
	expect(bind(host, "codex")).toBeUndefined();
	const bound = bind(host, "claude-code");
	expect(bound?.current()).toBe(true);
	f.verified.mockReturnValue([]);
	expect(bound?.current()).toBe(false);
});

it.each([
	undefined,
	{ kind: "local" as const, root },
])("requires native rootless Codex proof for %j", (scope) => {
	const connection = { codexCheckout: vi.fn(() => root) };
	const host = handoffHost(scope, connection);
	const active = host.bind("codex") as ReturnType<typeof bind>;
	expect(active?.requiresThread).toBe(true);
	expect(
		handoffHost({ kind: "local", root: resolve("different") }, connection).bind("codex"),
	).toBeUndefined();
	expect(host.bind("claude-code")).toBeUndefined();
	connection.codexCheckout.mockReturnValue(resolve("wrong"));
	expect(active?.current()).toBe(false);
	expect(host.bind("codex")).toBeUndefined();
	process.argv = savedArgs.slice(0, 2);
	expect(handoffHost(scope, connection).bind("codex")).toBeUndefined();
});

const batch = "pharaoh_handoff_batch";
const thread = "12345678-1234-1234-1234-123456789abc";
const start = { op: "start", grant: "g".repeat(32) };
const signal = new AbortController().signal;

function managed(roots: boolean, lease = true, folders = () => [uri]) {
	const server = {
		getClientVersion: () => ({ name: "codex-mcp-client", version: "0.1" }),
		getClientCapabilities: () => ({
			...(roots && { roots: { listChanged: true } }),
			...(lease && { extensions: { "codex/connection-lease": {} } }),
		}),
		listRoots: async () => ({ roots: folders().map((uri) => ({ uri })) }),
		setNotificationHandler: vi.fn(),
	} as unknown as Server;
	const backend = { name: "sse", matchesCredentials: () => true } as unknown as Backend;
	const creds = { ...f.credentials(), expires_at: new Date(Date.now() + 60_000).toISOString() };
	f.credentials.mockReturnValue(creds);
	const connection = { codexCheckout: vi.fn(() => root) };
	return new HandoffConnection(server, () => backend, handoffHost(undefined, connection), creds);
}

it.each([
	true,
	false,
])("binds a batch to the native Codex thread, including explicit roots %s", async (roots) => {
	const c = managed(roots);
	expect((await c.tools(signal)).some((tool) => tool.name === batch)).toBe(true);
	f.manager.mockResolvedValue({
		status: "ok",
		private: "do not return",
		tasks: [{ title: "fixture", failedPrerequisite: "fictional-parent", unsafe: "do not return" }],
	});
	expect((await c.call(batch, start, signal)).isError).toBe(true);
	expect((await c.call(batch, { ...start, threadId: thread }, signal, thread)).isError).toBe(true);
	expect((await c.call(batch, { ...start, op: "finish" }, signal, thread)).isError).toBe(true);
	expect(f.manager).not.toHaveBeenCalled();
	const result = await c.call(batch, start, signal, thread);
	expect(result.isError).toBeFalsy();
	expect(JSON.stringify(result)).not.toContain("do not return");
	expect(JSON.stringify(result)).toContain("fictional-parent");
	expect(f.manager).toHaveBeenCalledWith(
		{ action: "batch", ...start },
		expect.objectContaining({
			nativeSessionRef: conversationMemoryBinding("codex", thread)?.sessionRef,
		}),
	);
	expect(f.manager.mock.calls[0][1].rootIntent).toBeUndefined();
	expect((await c.call(batch, start, signal, registration)).isError).toBe(true);
	expect((await c.call(batch, start, signal, thread)).isError).toBe(true);
	expect(f.manager).toHaveBeenCalledTimes(1);
	expect(
		(await managed(roots).call(batch, { ...start, op: "wait" }, signal, thread)).isError,
	).toBeFalsy();
});

it("rejects inventory connections and stops when the checkout registration changes", async () => {
	const inventory = managed(false, false);
	expect((await inventory.tools(signal)).some((tool) => tool.name === batch)).toBe(false);
	expect((await inventory.call(batch, start, signal, thread)).isError).toBe(true);
	const c = managed(true);
	f.manager.mockImplementationOnce(async () => {
		f.registration.mockReturnValue("changed");
		return { status: "ok", message: "private" };
	});
	expect((await c.call(batch, start, signal, thread)).isError).toBe(true);
	expect(f.manager).toHaveBeenCalledTimes(1);
});

it("shows the exact reviewable snapshot but never task data while awaiting capacity", async () => {
	const c = managed(true);
	const args = { ...start, op: "wait" };
	const task = {
		pin: "p".repeat(32),
		snapshot: "b".repeat(64),
		reviewableEdit: true,
		unresolvedOperations: 1,
	};
	const wait = () => c.call(batch, args, signal, thread);
	const notice = { status: "waiting", message: "Retry", retryAfterMs: 2000 };
	f.manager.mockResolvedValueOnce({ ...notice, runId: "private", tasks: [task] });
	expect((await wait()).content).toEqual([{ type: "text", text: JSON.stringify(notice) }]);
	const message = "Inspect this exact snapshot and submit review";
	f.manager.mockResolvedValueOnce({ status: "ok", message, tasks: [task] });
	const result = await wait();
	expect(JSON.stringify(result)).toContain("reviewableEdit");
	expect(JSON.stringify(result)).toContain(task.snapshot);
	expect(JSON.stringify(result)).toContain("submit review");
});

it("keeps the grant across reviews and requires a pin and snapshot per worker", async () => {
	const c = managed(true);
	f.manager.mockResolvedValue({ status: "ok" });
	const worker = { ...start, pin: "p".repeat(32), snapshot: "a".repeat(64) };
	const review = { ...worker, op: "review", verdict: "pass", check: "Checked fixture output" };
	for (const args of [
		{ ...review, check: "" },
		{ ...review, check: "x".repeat(241) },
		{ ...review, check: "hidden\ncontrol" },
		{ ...review, verdict: "done" },
		{ ...review, snapshot: "a".repeat(63) },
		{ ...review, pin: "p".repeat(31) },
		{ ...review, rootIntent: true },
		{ ...worker, op: "finish", verdict: "pass" },
		{ ...worker, op: "continue", check: "prior result" },
	]) {
		expect((await c.call(batch, args, signal, thread)).isError).toBe(true);
	}
	expect(f.manager).not.toHaveBeenCalled();
	for (const args of [
		start,
		{ ...start, op: "wait" },
		review,
		{ ...worker, op: "finish" },
		{ ...review, verdict: "retry" },
		{ ...worker, op: "continue" },
	]) {
		expect((await c.call(batch, args, signal, thread)).isError).toBeFalsy();
		expect(f.manager).toHaveBeenLastCalledWith({ action: "batch", ...args }, expect.any(Object));
	}
});

it("stops ongoing operations and withholds private replies when the transport is cancelled", async () => {
	const controller = new AbortController();
	const c = managed(true);
	const confirm = vi.fn(async () => true);
	const reconcile = vi.fn(async () => true);
	const write = vi.fn();
	const consent = (fn: () => unknown) => fn();
	f.access.mockReturnValueOnce(async () => ({
		root,
		client: "codex",
		current: () => true,
		withConsent: consent,
		tryWithConsent: consent,
		confirm,
		reconcile,
	}));
	let observed: unknown;
	f.manager.mockImplementationOnce(
		async (_input, { access }: { access: () => Promise<HandoffManagerSession> }) => {
			const session = await access();
			const initially = session.current();
			controller.abort();
			observed = [
				initially,
				session.current(),
				await session.confirm(),
				await session.reconcile(),
				session.withConsent(write),
				session.tryWithConsent?.(write),
			];
			return { status: "ok", message: "private reply" };
		},
	);
	const result = await c.call(batch, start, controller.signal, thread);
	expect(observed).toEqual([true, false, false, false, false, false]);
	for (const callback of [confirm, reconcile, write]) expect(callback).not.toHaveBeenCalled();
	expect(result.isError).toBe(true);
	expect(JSON.stringify(result)).not.toContain("private reply");
});
