/**
 * Integration tests for ProxyServer ↔ Backend — uses the MCP SDK's in-memory
 * transport to wire a real Client to a real Server within the same process.
 * The value is catching SDK-contract bugs that mocks wouldn't surface:
 * did we register the right request schema, does sendToolListChanged actually
 * traverse the transport, does the Backend swap take effect at the SDK level.
 *
 * What this file does NOT cover: SseProxyBackend's SSE wiring. That's tested
 * implicitly by the proxy.ts reconnect logic (preserved verbatim from
 * the old startProxy) and end-to-end in Session C's auth-flow-e2e suite.
 * Here we substitute a stub Backend so the test stays fast and deterministic.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nodeProcess from "node:process";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	type CallToolResult,
	type ClientCapabilities,
	type Tool,
	ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	handleLocalWorktreeHook,
	localWorktreeBinding,
	localWorktreeClaimCurrent,
} from "../runtime/local-worktree-hook.mjs";
import * as tls from "../runtime/pharaoh-tls.mjs";
import { AuthRequiredBackend, type Backend, type DownstreamClient } from "../src/backend.js";
import { loadBundledCatalog } from "../src/catalog.js";

// Exercise hosted catalog discovery independently of the analyzer installed on the test runner.
vi.mock(import("../src/local/worker-host.js"), async (importOriginal) => ({
	...(await importOriginal()),
	installedLocalAnalyzer: () => undefined,
}));

// Stub openBrowser — this test uses a stub gateway so the real import is
// never called, but belt-and-suspenders against Stryker mutations that
// might execute unexpected code paths.
vi.mock("../src/auth.js", async () => {
	const actual = await vi.importActual<typeof import("../src/auth.js")>("../src/auth.js");
	return { ...actual, openBrowser: vi.fn() };
});

// These sessions exercise hosted catalogs outside a verified local checkout.
// The installed-design acceptance job exercises the optional checkout capability.
vi.mock("../src/design-evaluate.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/design-evaluate.js")>()),
	localDesignCheckout() {
		throw new Error("No local checkout for the hosted catalog fixture");
	},
}));

import type { DeviceFlowGateway, ToolAuthResponse } from "../src/gateway.js";
import type { LocalBlastRuntime } from "../src/local/contracts.js";
import { createLocalBlastRuntime } from "../src/local/runtime.js";
import * as scope from "../src/local/scope.js";
import * as workers from "../src/local/worker-host.js";
import { savedSignIn } from "../src/local-host.js";
import { NATIVE_SHARE_TOOL, NativeFeedRuntime } from "../src/native-feed.js";
import { TenantSuspendedError, TokenExpiredError } from "../src/proxy.js";
import { managedMemoryRepair, ProxyServer } from "../src/proxy-server.js";
import {
	fixtureCredentials,
	nativeInstallation,
	registration,
	server,
} from "./native-feed-test-support.js";

/**
 * Gateway stub that returns a canned ToolAuthResponse on the first call and
 * null afterwards. Tracks call count for assertions. Kept inline instead of
 * pulling createGateway because the value here is exercising the Backend
 * contract, not the state machine (which gateway.integration.test.ts covers).
 */
function stubGateway(
	options: { authResponse?: ToolAuthResponse; authOnSecondCall?: boolean } = {},
) {
	const authResponse: ToolAuthResponse = options.authResponse ?? {
		content: [{ type: "text", text: "Pharaoh auth required — visit https://example/activate" }],
		isError: true,
		_meta: {
			auth_url: "https://example/activate?code=ABCD-EFGH",
			user_code: "ABCD-EFGH",
			expires_in_seconds: 300,
		},
	};
	let calls = 0;
	const gateway: DeviceFlowGateway = {
		async handleToolCall() {
			calls++;
			if (options.authOnSecondCall && calls >= 2) return null;
			return authResponse;
		},
		hasValidCredentials: () => false,
		getCredentials: () => null,
	};
	return { gateway, calls: () => calls, authResponse };
}

/** Backend stub that returns a configurable tool catalog and a canned result. */
class StubBackend implements Backend {
	readonly name = "sse" as const;
	constructor(
		private readonly tools: Tool[],
		private readonly result: CallToolResult,
	) {}
	async listTools(): Promise<Tool[]> {
		return this.tools;
	}
	async callTool(): Promise<CallToolResult> {
		return this.result;
	}
}

/** Wire a ProxyServer to an in-memory Client. Returns both for test assertions. */
async function wireClientAndServer(
	initial: Backend | ProxyServer,
	capabilities: ClientCapabilities = {},
) {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const proxy = initial instanceof ProxyServer ? initial : new ProxyServer(initial);
	// biome-ignore lint/suspicious/noExplicitAny: InMemoryTransport doesn't match StdioServerTransport nominally but implements Transport
	await proxy.startWithTransport(serverTransport as any);
	const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities });
	await client.connect(clientTransport);
	return {
		client,
		proxy,
		closeAll: async () => {
			await client.close().catch(() => {});
			await proxy.stop().catch(() => {});
		},
	};
}

it("does not forward caller runtime identity or expose an unbound runtime receipt", async () => {
	let upstream: unknown;
	const backend: Backend = {
		name: "sse",
		async listTools() {
			return [];
		},
		async callTool(_name, args, options) {
			upstream = { args, runtime: options?.runtime };
			return {
				content: [{ type: "text", text: "answer" }],
				_meta: { other: "preserved", "pharaoh/runtime": { receipt: "fake", expiresAt: "invalid" } },
			};
		},
	};
	const harness = await wireClientAndServer(backend);
	try {
		const result = await harness.client.callTool({
			name: "get_codebase_map",
			arguments: { repo: "owner/repo" },
			_meta: { "pharaoh/runtime": { credential: "caller-supplied" } },
		});
		expect(upstream).toEqual({ args: { repo: "owner/repo" }, runtime: undefined });
		expect(result._meta).toEqual({ other: "preserved" });
	} finally {
		await harness.closeAll();
	}
});

const rejectWith = (error: Error) => vi.fn<() => Promise<never>>().mockRejectedValue(error);

async function wireAuth(failure?: Error) {
	const stub = stubGateway({ authOnSecondCall: !!failure });
	const onAuthorized = failure ? rejectWith(failure) : undefined;
	const initial = new AuthRequiredBackend(stub.gateway, onAuthorized);
	const harness = await wireClientAndServer(initial);
	return { ...harness, initial, calls: stub.calls, authResponse: stub.authResponse };
}

describe("ProxyServer with AuthRequiredBackend", () => {
	let harness: Awaited<ReturnType<typeof wireAuth>>;

	beforeEach(async () => {
		harness = await wireAuth();
	});

	afterEach(() => harness.closeAll());

	// Before sign-in the agent must already see the real tools (and Claude Code
	// must load the always-load ones). Breaks when the pre-auth catalog differs
	// from the bundled one.
	it("lists the bundled tool catalog before sign-in", async () => {
		const res = await harness.client.listTools();
		expect(res.tools).toEqual(loadBundledCatalog().tools);
	});

	// Resource reads must never start device auth or forward arbitrary URIs.
	it("serves only the bundled static Trace shell before and after sign-in", async () => {
		const uri = "ui://pharaoh/trace/v1.1.html";
		const listed = await harness.client.listResources();
		expect(listed.resources).toEqual([
			expect.objectContaining({ uri, mimeType: "text/html;profile=mcp-app" }),
		]);
		const shell = await harness.client.readResource({ uri });
		expect(shell.contents[0]).toMatchObject({
			uri,
			mimeType: "text/html;profile=mcp-app",
			text: readFileSync(join(import.meta.dirname, "../trace-app.html"), "utf8"),
			_meta: {
				ui: {
					csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
					permissions: {},
				},
			},
		});
		for (const rejected of ["file:///etc/passwd", "https://example.com/", `${uri}?repo=private`]) {
			await expect(harness.client.readResource({ uri: rejected })).rejects.toThrow(/resource/i);
		}
		expect(harness.calls()).toBe(0);
		await harness.proxy.setBackend(new StubBackend([], { content: [] }));
		expect(await harness.client.readResource({ uri })).toEqual(shell);
	});

	it("propagates the gateway auth response with _meta intact", async () => {
		const canonicalAuth = harness.authResponse;
		const res = await harness.client.callTool({
			name: "get_codebase_map",
			arguments: { repo: "acme/example" },
		});
		expect(res.isError).toBe(true);
		// Content text is preserved verbatim.
		expect(res.content).toEqual(canonicalAuth.content);
		// _meta survives the SDK round-trip.
		const meta = (res as { _meta?: Record<string, unknown> })._meta;
		expect(meta).toBeDefined();
		expect(meta?.auth_url).toBe(canonicalAuth._meta.auth_url);
		expect(meta?.user_code).toBe(canonicalAuth._meta.user_code);
		expect(meta?.expires_in_seconds).toBe(canonicalAuth._meta.expires_in_seconds);
		expect(harness.calls()).toBe(1);
	});

	it("routes unknown tool names through the same gateway call", async () => {
		// The backend handles any tool call by delegating to the gateway, even
		// a name outside the catalog, so the agent's first call never hits
		// "tool not found".
		const res = await harness.client.callTool({ name: "search_functions", arguments: {} });
		expect(res.isError).toBe(true);
		expect(harness.calls()).toBe(1);
	});
});

function catalogChanges(client: Client) {
	const changed = vi.fn();
	client.setNotificationHandler(ToolListChangedNotificationSchema, changed);
	return changed;
}

const credentialFailures = () => [
	new TokenExpiredError(),
	new TenantSuspendedError("Tenant suspended"),
];

describe("hosted tool discovery over MCP", () => {
	type DiscoveryOptions = Parameters<Backend["listTools"]>[0];
	const tools: Tool[] = [
		{
			name: "live_lookup",
			description: "Live deployment schema",
			inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			_meta: { "pharaoh/deployment": "live" },
		},
	];
	const answer: CallToolResult = { content: [{ type: "text", text: "Hosted answer" }] };
	let harness: Awaited<ReturnType<typeof wireClientAndServer>> | undefined;

	async function watchCatalog(initial: Backend | ProxyServer) {
		harness = await wireClientAndServer(initial);
		return { ...harness, changed: catalogChanges(harness.client) };
	}

	function watchRecovery(client: Client, backend: Backend) {
		const relist = vi.fn(() => client.listTools());
		client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
			await relist();
		});
		async function expectRecovery() {
			expect(backend.listTools).toHaveBeenCalledTimes(3);
			expect((await relist.mock.results[0].value).tools).toEqual(tools);
			const request = { name: "live_lookup", arguments: { path: "entry.ts" } };
			expect(await client.callTool(request)).toEqual(answer);
			expect(backend.callTool).toHaveBeenCalledTimes(1);
		}
		return { relist, expectRecovery };
	}

	function gate() {
		const { promise: waits, resolve: open } = Promise.withResolvers<void>();
		return { waits, open };
	}

	// Protocol messages and the post-reply refresh run normally; only deadlines use fake time.
	const nextLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
	async function expectFallback(client: Client) {
		const first = client.listTools();
		await nextLoop();
		await vi.advanceTimersByTimeAsync(5000);
		expect((await first).tools).toEqual(loadBundledCatalog().tools);
		await nextLoop();
	}

	function waitingBackend(startup: ReturnType<typeof gate>, failure?: Error) {
		return {
			name: "sse" as const,
			start: vi.fn(async () => {
				await startup.waits;
				if (failure) throw failure;
			}),
			listTools: vi.fn(async () => tools),
			callTool: async () => answer,
		};
	}

	const local: LocalBlastRuntime = {
		invocation: { kind: "hosted-only" },
		canDeferHostedStartup: () => true,
		consume: () => undefined,
		answer: async () => {
			throw new Error("Expected hosted dispatch");
		},
	};

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	});
	afterEach(async () => {
		await harness?.closeAll();
		harness = undefined;
		vi.useRealTimers();
	});

	const startupCases = ["pending", "settled", "peer"];
	it.each(
		startupCases,
	)("serves the first Codex question over stdio with %s repair", async (mode) => {
		const { home, checkout: root, credentialsPath, store, cohort } = await nativeInstallation();
		vi.stubEnv("HOME", home);
		vi.spyOn(process, "cwd").mockReturnValue(root);
		const credentials = fixtureCredentials();
		const client = new Client({ name: "codex-mcp-client", version: "0.166.0" });
		const input = new PassThrough(),
			output = new PassThrough();
		const native = { home, credentials, registration, server, cwd: root, serverArgv: [] };
		const feed = new NativeFeedRuntime({ ...native, client: "codex" });
		const refresh = vi.spyOn(feed, "refreshHooks");
		const entry = join(home, "launcher");
		const identity = { worktreeId: "a".repeat(64), device: "1", inode: "1" };
		const checkout = { root, repoSlug: "owner/repo", ...identity };
		vi.spyOn(scope, "resolveLocalCheckout").mockReturnValue({ kind: "checkout", checkout });
		vi.spyOn(workers, "installedLocalAnalyzer").mockReturnValue({ root, entry, reader: entry });
		const managedClients = () =>
			mode === "peer" ? (["claude-code"] as const) : (["codex"] as const);
		const host = { entry, managedClients, signIn: savedSignIn(credentialsPath) };
		const runtime = createLocalBlastRuntime(server, host);
		if (!runtime) throw new Error("Missing local runtime");
		const launch = { server, entry, args: [], feedRegistration: registration };
		const repair = managedMemoryRepair({ ...launch, feedClient: "codex" });
		const access = vi.spyOn(tls, "pharaohFetch").mockRejectedValue(new Error("Unexpected request"));
		const held = gate(),
			hosted = gate(),
			cancel = gate();
		const run = repair.run;
		vi.spyOn(repair, "run").mockImplementationOnce(async (creds) => {
			const current = await run(creds);
			await held.waits;
			return current;
		});
		const listTools = vi.fn(() => hosted.waits.then(() => tools));
		const backend = { name: "sse" as const, listTools, callTool: vi.fn() };
		const startup = { credentials, install: vi.fn(async () => {}) };
		const localArgs = [backend, undefined, runtime, undefined, managedClients, feed] as const;
		const proxy = new ProxyServer(...localArgs, server, repair, undefined, credentials, startup);
		const changed = catalogChanges(client);
		try {
			if (mode !== "pending") held.open();
			if (mode === "peer") hosted.open();
			const io: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream } = nodeProcess;
			vi.spyOn(io, "stdin", "get").mockReturnValue(input);
			vi.spyOn(io, "stdout", "get").mockReturnValue(output);
			await proxy.start();
			expect(input.listenerCount("data")).toBe(1);
			await client.connect(new StdioServerTransport(output, input));
			const status = "pharaoh_local_worktree_status",
				blast = "get_blast_radius";
			const first = (await client.listTools()).tools;
			expect(access).not.toHaveBeenCalled();
			const probe = first.find(({ name }) => name === status);
			if (mode === "peer") return expect(probe).toBeUndefined();
			const bundled = loadBundledCatalog().tools;
			expect(probe?.inputSchema.required).toEqual(["challenge"]);
			expect(first.find(({ name }) => name === blast)?.inputSchema.properties).toHaveProperty(
				"local_context",
			);
			await nextLoop();
			expect(listTools).toHaveBeenCalledTimes(1);
			const complete = [...bundled, NATIVE_SHARE_TOOL, probe];
			if (mode === "settled") return expect(first).toEqual(complete);
			expect(first).toEqual([...bundled, probe]);
			expect(store.readCohort(cohort)).toMatchObject({ connections: [{ state: "pending" }] });
			expect(startup.install).not.toHaveBeenCalled();
			expect(refresh).not.toHaveBeenCalled();
			held.open();
			await nextLoop();
			expect(refresh).toHaveBeenCalledTimes(1);
			expect(changed).toHaveBeenCalledTimes(1);
			expect((await client.listTools()).tools).toEqual(complete);
			expect(startup.install).toHaveBeenCalledTimes(1);

			const turn = { session_id: "fixture", turn_id: "first", cwd: root };
			const binding = localWorktreeBinding("codex", entry, credentials);
			const resolveCheckout = scope.resolveLocalCheckout;
			const options = { home, client: "codex" as const, binding, resolveCheckout };
			const hook = (event: object) => handleLocalWorktreeHook({ ...turn, ...event }, options);
			const call = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
				const tool = { tool_name: `mcp__pharaoh__${name}`, tool_use_id: signal ? "cancel" : name };
				expect(hook({ ...tool, hook_event_name: "PreToolUse", tool_input: args })).toBeUndefined();
				return client.callTool({ name, arguments: args }, undefined, { signal });
			};
			const prompt = hook({ hook_event_name: "UserPromptSubmit" });
			const challenge = prompt?.hookSpecificOutput.additionalContext?.split('"')[1];
			const proof = await call(status, { challenge });
			const local_context = JSON.stringify(proof.content).match(/[\w-]{43}/)?.[0];
			const query = { repo: checkout.repoSlug, entity: "a.ts:target", entity_type: "function" };
			const args = { ...query, local_context };
			const settled = vi.fn(async (_written: boolean) => {});
			const caller = { content: [{ type: "text" as const, text: "savedCaller in src/b.ts" }] };
			runtime.answer = async (route, _signal, deliver) => {
				expect(localWorktreeClaimCurrent(route.checkout)).toBe(true);
				deliver(settled);
				if (settled.mock.calls.length) await cancel.waits;
				return caller;
			};
			output.cork();
			const reply = call(blast, args);
			await nextLoop();
			expect(output.writableLength).toBeGreaterThan(0);
			expect(settled).not.toHaveBeenCalled();
			output.uncork();
			expect(await reply).toEqual(caller);
			await nextLoop();
			expect(settled.mock.calls).toEqual([[true]]);
			const controller = new AbortController();
			const canceled = expect(call(blast, args, controller.signal)).rejects.toThrow();
			await nextLoop();
			controller.abort();
			await canceled;
			await nextLoop();
			expect(settled.mock.calls).toEqual([[true], [false]]);
			expect(backend.callTool).not.toHaveBeenCalled();
			hosted.open();
			await nextLoop();
			expect(changed).toHaveBeenCalledTimes(2);
			expect((await client.listTools()).tools).toEqual([...tools, NATIVE_SHARE_TOOL, probe]);
		} finally {
			cancel.open();
			held.open();
			hosted.open();
			await client.close();
			await proxy.stop();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("hands the notified client the fetched live schemas when every upstream list takes eight seconds", async () => {
		const listTools = vi.fn(async (options?: DiscoveryOptions) => {
			await new Promise<void>((resolve) => setTimeout(resolve, 8000));
			options?.signal?.throwIfAborted();
			return tools;
		});
		const backend = { name: "sse" as const, listTools, callTool: vi.fn(async () => answer) };
		let visible = false;
		const feed = new NativeFeedRuntime({
			client: "claude-code",
			registration: "fixture",
			server: "https://example.test",
			serverArgv: [],
			cwd: tmpdir(),
		});
		vi.spyOn(feed, "available").mockImplementation(() => visible);
		vi.spyOn(feed, "close").mockImplementation(() => {});
		const proxy = new ProxyServer(
			backend,
			undefined,
			{ ...local, canCheckReadiness: () => visible },
			undefined,
			undefined,
			feed,
		);
		harness = await wireClientAndServer(proxy);
		const { client } = harness;
		const { relist, expectRecovery } = watchRecovery(client, backend);

		const first = client.listTools();
		const second = client.listTools();
		await nextLoop();
		await vi.advanceTimersByTimeAsync(4999);
		visible = true;
		await vi.advanceTimersByTimeAsync(1);
		const expected = [
			...loadBundledCatalog().tools,
			NATIVE_SHARE_TOOL,
			expect.objectContaining({ name: "pharaoh_local_worktree_status" }),
		];
		expect((await first).tools).toEqual(expected);
		expect((await second).tools).toEqual(expected);
		await nextLoop();
		expect(listTools).toHaveBeenCalledTimes(3);
		expect(listTools.mock.calls.map(([options]) => options?.signal?.aborted)).toEqual([
			true,
			true,
			false,
		]);
		await vi.advanceTimersByTimeAsync(7000);
		expect(relist).not.toHaveBeenCalled();

		visible = false;
		await vi.advanceTimersByTimeAsync(1000);
		await nextLoop();
		expect(relist).toHaveBeenCalledTimes(1);
		await expectRecovery();

		const later = client.listTools();
		await nextLoop();
		expect(listTools).toHaveBeenCalledTimes(4);
		await vi.advanceTimersByTimeAsync(5000);
		expect((await later).tools).toEqual(loadBundledCatalog().tools);
		await nextLoop();
		expect(listTools).toHaveBeenCalledTimes(5);
	});

	it.each([
		"direct",
		"deferred",
	])("retries a fifteen-second %s readiness failure and automatically delivers live schemas", async (mode) => {
		let attempts = 0;
		const listTools = vi.fn(async (options?: DiscoveryOptions) => {
			if (++attempts <= 2) {
				await new Promise<void>((resolve) => setTimeout(resolve, 15_000));
				options?.signal?.throwIfAborted();
				throw new Error("Pharaoh connection is still recovering");
			}
			return tools;
		});
		const backend = { name: "sse" as const, listTools, callTool: vi.fn(async () => answer) };
		harness = await wireClientAndServer(
			mode === "deferred" ? new ProxyServer(backend, undefined, local) : backend,
		);
		const { client } = harness;
		const { relist, expectRecovery } = watchRecovery(client, backend);
		await expectFallback(client);
		await vi.advanceTimersByTimeAsync(14_999);
		expect(relist).not.toHaveBeenCalled();
		// Only the proxy retries. The client sends a single relist when it is notified.
		await vi.advanceTimersByTimeAsync(2000);
		// Some Node versions keep the imported timers/promises backoff on the real clock.
		await vi.waitFor(() => expect(relist).toHaveBeenCalledTimes(1), { timeout: 2500 });
		await expectRecovery();
	});

	it.each([
		"cancel",
		"deadline",
	])("waits for shared deferred startup and handles a foreground %s", async (end) => {
		const startup = gate();
		const backend = waitingBackend(startup);
		const { client, changed } = await watchCatalog(new ProxyServer(backend, undefined, local));
		const cancel = new AbortController();
		const first = client.listTools(undefined, { signal: cancel.signal });
		await nextLoop();
		if (end === "cancel") {
			const rejection = expect(first).rejects.toThrow();
			cancel.abort(new Error("Caller canceled discovery"));
			await rejection;
		}
		await vi.advanceTimersByTimeAsync(5000);
		if (end === "deadline") expect((await first).tools).toEqual(loadBundledCatalog().tools);
		await nextLoop();
		expect(backend.start).toHaveBeenCalledTimes(1);
		expect(backend.listTools).not.toHaveBeenCalled();
		startup.open();
		await nextLoop();
		// The expired/canceled foreground request never dispatches. A deadline starts one refresh.
		expect(backend.listTools).toHaveBeenCalledTimes(end === "deadline" ? 1 : 0);
		expect(changed).toHaveBeenCalledTimes(end === "deadline" ? 1 : 0);
	});

	it("bounds capability negotiation and leaves discovery of its replacement to the swap notification", async () => {
		const negotiation = gate();
		const replacement = waitingBackend(negotiation);
		const original = {
			name: "sse" as const,
			withClientCapabilities: () => replacement,
			listTools: vi.fn(async () => []),
			callTool: async () => answer,
		};
		const { client, changed } = await watchCatalog(original);
		await expectFallback(client);
		negotiation.open();
		await nextLoop();
		expect(changed).toHaveBeenCalledTimes(1);
		expect(original.listTools).not.toHaveBeenCalled();
		expect(replacement.listTools).not.toHaveBeenCalled();
		expect((await client.listTools()).tools).toEqual(tools);
	});

	it.each([
		"swap",
		"shutdown",
		"transport close",
		"refresh deadline",
	])("discards a late hosted refresh after %s", async (end) => {
		const upstream = gate();
		const listTools = vi.fn(async (_options?: DiscoveryOptions) => {
			await upstream.waits;
			return tools; // A backend may finish even after its signal was aborted.
		});
		const backend = { name: "sse" as const, listTools, callTool: async () => answer };
		const { client, proxy, changed } = await watchCatalog(backend);
		await expectFallback(client);
		const refresh = listTools.mock.calls[1][0]?.signal;
		expect(refresh?.aborted).toBe(false);
		if (end === "swap") await proxy.setBackend(new StubBackend([], answer));
		else if (end === "shutdown") await proxy.stop();
		else if (end === "transport close") await client.close();
		else await vi.advanceTimersByTimeAsync(90_000);
		expect(refresh?.aborted).toBe(true);
		upstream.open();
		await nextLoop();
		expect(changed).toHaveBeenCalledTimes(end === "swap" ? 1 : 0);
	});

	it.each(
		credentialFailures(),
	)("keeps the deferred catalog fallback and reports %s to the supervisor", async (failure) => {
		const startup = gate();
		const backend = waitingBackend(startup, failure);
		const { client, proxy, changed } = await watchCatalog(
			new ProxyServer(backend, undefined, local),
		);
		const recovered = expect(proxy.waitForLifetime()).rejects.toBe(failure);
		await expectFallback(client);
		startup.open();
		await recovered;
		await nextLoop();
		expect(backend.listTools).not.toHaveBeenCalled();
		expect(changed).not.toHaveBeenCalled();
	});
});

// The backend reconnects for as long as it runs, so only this ends a proxy whose
// client crashed. Breaks when a closed stdin goes unnoticed, or cuts off a call
// that is still running.
it("stops a minute after its client closes stdin, answering the call still running", async () => {
	vi.useFakeTimers();
	const input = new PassThrough();
	const output = new PassThrough();
	vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
	vi.spyOn(process, "stdout", "get").mockReturnValue(output as unknown as typeof process.stdout);
	let sent = "";
	output.on("data", (chunk) => {
		sent += chunk;
	});
	const stop = vi.fn(async () => {});
	const backend: Backend = {
		name: "sse",
		listTools: async () => [],
		callTool: () =>
			new Promise((resolve) =>
				setTimeout(() => resolve({ content: [{ type: "text", text: "late answer" }] }), 30_000),
			),
		stop,
	};
	const proxy = new ProxyServer(backend);
	try {
		await proxy.start();
		const ended = vi.fn();
		void proxy.waitForLifetime().then(ended);
		const send = (message: object) =>
			input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
		const clientInfo = { name: "crashing-client", version: "1" };
		send({
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
		});
		send({ method: "notifications/initialized" });
		send({ id: 2, method: "tools/call", params: { name: "get_codebase_map", arguments: {} } });
		input.end();

		await vi.advanceTimersByTimeAsync(59_000);
		expect(sent).toContain("late answer");
		expect(stop).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(ended).toHaveBeenCalledTimes(1);
	} finally {
		await proxy.stop();
		vi.restoreAllMocks();
		vi.useRealTimers();
	}
});

describe("ProxyServer.setBackend swap", () => {
	function liveCatalog(names: string[], description = "full") {
		const tools: Tool[] = names.map((name) => ({
			name,
			description,
			inputSchema: { type: "object" },
		}));
		return new StubBackend(tools, { content: [{ type: "text", text: "ok" }], isError: false });
	}

	it.each(
		credentialFailures(),
	)("surfaces a typed warm capability failure %s to recovery", async (failure) => {
		const initial = Object.assign(new StubBackend([], { content: [] }), {
			withClientCapabilities: () =>
				Object.assign(new StubBackend([], { content: [] }), { start: rejectWith(failure) }),
		});
		const { client, proxy, closeAll } = await wireClientAndServer(initial, {
			extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
		});
		try {
			await Promise.all([
				expect(proxy.waitForLifetime()).rejects.toBe(failure),
				expect(client.listTools()).rejects.toThrow(failure.message),
			]);
			expect(proxy.getBackend()).toBe(initial);
			await proxy.setBackend(new AuthRequiredBackend(stubGateway().gateway));
			expect((await client.listTools()).tools).toEqual(loadBundledCatalog().tools);
		} finally {
			await closeAll();
		}
	});

	it("emits exactly one tools/list_changed notification per swap and serves the new catalog", async () => {
		const { client, proxy, closeAll, calls } = await wireAuth();
		const changed = catalogChanges(client);

		// Pre-swap: the bundled catalog from AuthRequiredBackend.
		const before = await client.listTools();
		expect(before.tools.map((t) => t.name)).toEqual(loadBundledCatalog().tools.map((t) => t.name));

		const names = ["get_codebase_map", "search_functions", "get_module_context"];
		await proxy.setBackend(liveCatalog(names));

		// Give the SDK a tick to deliver the notification — InMemoryTransport
		// resolves send() synchronously but notification dispatch queues on a
		// microtask, so listTools() below also acts as the synchronization point.
		const after = await client.listTools();
		expect(after.tools).toHaveLength(3);
		expect(after.tools.map((t) => t.name)).toEqual(names);

		// One swap, one notification — no diff logic, no de-dup.
		expect(changed).toHaveBeenCalledTimes(1);

		// Post-swap callTool hits the new backend, not the gateway.
		const callRes = await client.callTool({ name: "get_codebase_map", arguments: {} });
		expect(callRes.isError).toBe(false);
		expect(calls()).toBe(0); // gateway never saw this call

		await closeAll();
	});

	it("second swap fires another notification", async () => {
		// Guards against "fire-once-then-stop" regressions — the SDK can coalesce
		// notifications silently if the capability isn't declared correctly.
		const { client, proxy, closeAll } = await wireAuth();
		const changed = catalogChanges(client);

		for (const names of [[], ["x"]]) {
			await proxy.setBackend(liveCatalog(names, ""));
			await client.listTools(); // Synchronize the notification with the client.
		}
		expect(changed).toHaveBeenCalledTimes(2);

		await closeAll();
	});

	// A swap still starting when the client initializes (token recovery racing
	// `initialize`) must name the client to the new backend once it is up.
	// Breaks when setBackend reads the client before the new backend starts.
	it("names the client to a backend whose start was still running when the client initialized", async () => {
		const identified: DownstreamClient[] = [];
		let finishStart = () => {};
		const next = Object.assign(new StubBackend([], { content: [] }), {
			start: () => new Promise<void>((resolve) => (finishStart = resolve)),
			identifyClient: (d: DownstreamClient) => identified.push(d),
		});
		// No ~/.claude/settings.json in this HOME, so the plugin reads as absent.
		const home = process.env.HOME;
		process.env.HOME = mkdtempSync(join(tmpdir(), "pharaoh-race-"));
		const proxy = new ProxyServer(new StubBackend([], { content: [] }));
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		// biome-ignore lint/suspicious/noExplicitAny: InMemoryTransport implements Transport
		await proxy.startWithTransport(serverTransport as any);
		const swap = proxy.setBackend(next);
		const client = new Client({ name: "claude-code", version: "2.1.3" });
		await client.connect(clientTransport);
		await client.ping();
		finishStart();
		await swap;
		process.env.HOME = home;
		// project reads the test's own working directory, so only its shape is fixed here.
		expect(identified).toEqual([
			{
				client: { name: "claude-code", version: "2.1.3" },
				plugin: "absent",
				memoryHooks: process.platform === "win32" ? "unsupported" : "absent",
				instructions: { user: "missing", managed: "absent", project: expect.any(String) },
			},
		]);
		await client.close();
		await proxy.stop();
	});

	it("does not swap the active backend if next.start() rejects", async () => {
		// Regression test for H2 (PR review of #884): setBackend previously
		// assigned `this.backend = next` BEFORE awaiting `next.start()`. A
		// failing start left the proxy with a started-false backend while
		// handlers were already dispatching to it — list/call would throw
		// "before start()" until someone called setBackend again.
		const { client, proxy, closeAll, initial } = await wireAuth();
		const unreachable = async () => {
			throw new Error("should not be reachable — start() should have rejected");
		};
		const start = rejectWith(new Error("simulated SSE connect failure"));
		const failing = { name: "sse" as const, listTools: unreachable, callTool: unreachable, start };

		await expect(proxy.setBackend(failing)).rejects.toThrow("simulated SSE connect failure");

		// The active backend must still be the original — the failing backend
		// was never installed. Verify by listing tools: the pre-auth catalog
		// should come back.
		const tools = await client.listTools();
		expect(tools.tools.map((t) => t.name)).toEqual(loadBundledCatalog().tools.map((t) => t.name));
		expect(proxy.getBackend()).toBe(initial);
		expect(start).toHaveBeenCalledTimes(1);

		// Stronger assertion: the session must still route end-to-end through
		// the old backend — not just listTools. Call a tool and verify we get
		// the auth-required shim response. Pre-fix, a failed swap could leave
		// the server wedged even though `this.backend` still pointed at prev.
		const res = await client.callTool({ name: "get_codebase_map", arguments: {} });
		expect(res.isError).toBe(true);

		await closeAll();
	});
});

// Session C regression: when onAuthorized throws, AuthRequiredBackend must
// NOT return the "authenticated" success shim — doing so leaves the proxy
// in a zombie state where every subsequent tool call hits AuthRequiredBackend,
// which re-enters the device flow, creating an endless reauth loop. See the
// PR review's critical finding.
describe("AuthRequiredBackend onAuthorized error handling", () => {
	let stderrSpy: ReturnType<typeof vi.spyOn>;
	let stderrChunks: string[];

	beforeEach(() => {
		stderrChunks = [];
		stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
			stderrChunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
			return true;
		});
	});

	afterEach(() => {
		stderrSpy.mockRestore();
	});

	it("returns isError:true when onAuthorized rejects (generic error)", async () => {
		const harness = await wireAuth(new Error("simulated SSE swap failure"));

		// First call: gateway returns the auth-required shim.
		const first = await harness.client.callTool({ name: "get_codebase_map", arguments: {} });
		expect(first.isError).toBe(true);

		// Second call: gateway returns null (creds materialized), onAuthorized
		// fires and throws. Pre-fix: isError:false with "authenticated" text.
		// Post-fix: isError:true so the agent sees the failure and can retry.
		const second = await harness.client.callTool({ name: "get_codebase_map", arguments: {} });
		expect(second.isError).toBe(true);
		const text = (second.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
		expect(text).toMatch(/backend swap failed/);
		expect(text).toMatch(/simulated SSE swap failure/);
		// Stderr diagnostic is also emitted so operators see the error class.
		expect(stderrChunks.join("")).toMatch(/onAuthorized callback failed/);

		await harness.closeAll();
	});

	it("propagates TenantSuspendedError out of callTool (non-recoverable)", async () => {
		const harness = await wireAuth(new TenantSuspendedError("Tenant suspended by administrator"));

		// First call primes the gateway so the next returns null.
		await harness.client.callTool({ name: "get_codebase_map", arguments: {} });

		// Second call: onAuthorized throws TenantSuspendedError. Unlike generic
		// errors (which become isError:true), suspension must rethrow so the
		// supervisor's waitForProxyLifetime catch handler can exit the process
		// cleanly. The SDK surfaces the throw as an MCP protocol-level error
		// (JSON-RPC code -32603) which the client rejects on. The important
		// property is that the backend did NOT silently swallow the error into
		// the "authenticated" success shim.
		await expect(
			harness.client.callTool({ name: "get_codebase_map", arguments: {} }),
		).rejects.toThrow(/Tenant suspended by administrator/);

		await harness.closeAll();
	});
});

// Breaks when proxy source uses an API newer than Node 18 at load time: index.ts loads every
// src module before main() runs, and an old Node has to get that far to hear its refusal.
// `import.meta.dirname` is undefined before Node 20.11, and the catalog serves the refusal.
describe("proxy source loads on the Nodes it refuses", () => {
	it("uses no import.meta.dirname or import.meta.filename", () => {
		const srcDir = join(import.meta.dirname, "..", "src");
		const offenders = readdirSync(srcDir)
			.filter((f) => f.endsWith(".ts"))
			.filter((f) =>
				/import\.meta\.(dirname|filename)/.test(readFileSync(join(srcDir, f), "utf-8")),
			);
		expect(offenders).toEqual([]);
	});
});
