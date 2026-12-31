/**
 * Regression tests for SseProxyBackend's reconnect loop: it never gives up on
 * an outage (a sleeping laptop burned the old 5-attempt budget and the proxy
 * exited for good), it counts every attempt once, and a waiting request is
 * either served promptly or refused, never sent late.
 *
 * H3 (PR review of #884): the original loop had two `attempt++` sites (one in
 * the try block after waitForClose, one in the catch block after a failed
 * reconnectAfter). A single failed reconnect consumed TWO backoff steps, so
 * the 4s and 16s delays were skipped entirely. The backoff schedule below pins
 * the single count so a future refactor can't regress back to it.
 *
 * Test strategy: mock `waitForClose` and `connectOnce` (or `reconnectAfter`)
 * on the instance so the loop logic runs in isolation from the MCP SDK and
 * EventSource; the backoff schedule runs on fake timers. The full-stack
 * behavior is covered by backend.integration.test.ts + Session C's
 * auth-flow-e2e suite.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import {
	CallToolRequestSchema,
	type CallToolResult,
	type JSONRPCRequest,
	LATEST_PROTOCOL_VERSION,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SseProxyBackend } from "../src/backend.js";
import { TenantSuspendedError, TokenExpiredError } from "../src/proxy.js";

function disconnectedBackend() {
	const backend = new SseProxyBackend("http://fake.local/sse", "fake-token");
	const client = {
		listTools: vi.fn().mockResolvedValue({ tools: [] }),
		callTool: vi.fn().mockResolvedValue({ content: [] }),
		close: vi.fn().mockResolvedValue(undefined),
	};
	const attach = () => {
		Object.assign(backend, { client });
	};
	return { backend, client, attach };
}

/**
 * A started backend whose stream has just dropped. Each `reconnects` entry is
 * one reconnect's outcome (true: connected); past the list every one fails.
 * The real backoff schedule and readiness checks run on fake timers.
 */
async function droppedBackend(reconnects: boolean[]) {
	vi.useFakeTimers();
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const { backend, client } = disconnectedBackend();
	const internals = backend as unknown as { connectedClient: unknown; wakeWaiters(): void };
	let drop = () => {};
	vi.spyOn(
		backend as unknown as { waitForClose(): Promise<void> },
		"waitForClose",
	).mockImplementation(() =>
		internals.connectedClient
			? new Promise<void>((resolve) => {
					drop = () => {
						internals.connectedClient = null;
						resolve();
					};
				})
			: Promise.resolve(),
	);
	const outcomes = [true, ...reconnects]; // start()'s own connect succeeds
	const connect = vi
		.spyOn(backend as unknown as { connectOnce(): Promise<void> }, "connectOnce")
		.mockImplementation(async () => {
			if (!outcomes.shift()) throw new Error("fetch failed");
			Object.assign(backend, { client, connectedClient: client });
			internals.wakeWaiters();
		});
	await backend.start();
	connect.mockClear();
	drop();
	return { backend, client, connect, drop: () => drop() };
}

describe("SseProxyBackend reconnect loop", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	// A transport that dies on an auth error leaves the loop through its catch,
	// and recovery swaps backends; the dead client must get no report meanwhile.
	// Breaks when the connected client is cleared only after a clean close.
	it("reports nothing on a client whose transport failed with an auth error", async () => {
		const backend = new SseProxyBackend("http://fake.local/sse", "fake-token");
		const notification = vi.fn().mockResolvedValue(undefined);
		const client = { notification };
		const transport = {
			onclose: undefined as (() => void) | undefined,
			onerror: undefined as ((e: Error) => void) | undefined,
			close: vi.fn(async () => transport.onclose?.()),
		};
		Object.assign(backend, {
			client,
			connectedClient: client,
			transport,
		});
		const closed = (backend as unknown as { waitForClose(): Promise<void> }).waitForClose();
		transport.onerror?.(Object.assign(new Error("Unauthorized"), { code: 401 }));
		await expect(closed).rejects.toBeInstanceOf(TokenExpiredError);
		backend.identifyClient({ client: { name: "claude-code" }, plugin: "absent" });
		expect(notification).not.toHaveBeenCalled();
	});

	// A late reply to a canceled upstream request is a protocol diagnostic, not a dropped SSE stream.
	it("keeps a concurrent request connected after a canceled request receives a late reply", async () => {
		const [transport, peer] = InMemoryTransport.createLinkedPair();
		const calls: JSONRPCRequest[] = [];
		peer.onmessage = async (message) => {
			if (!("method" in message) || !("id" in message)) return;
			if (message.method === "initialize") {
				await peer.send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						protocolVersion: LATEST_PROTOCOL_VERSION,
						capabilities: { tools: {} },
						serverInfo: { name: "fixture", version: "1" },
					},
				});
			} else if (message.method === "tools/call") calls.push(message);
		};
		const client = new Client({ name: "fixture", version: "1" });
		const backend = new SseProxyBackend("http://fake.local/sse", "fake-token");
		vi.spyOn(
			backend as unknown as { connectOnce(): Promise<void> },
			"connectOnce",
		).mockImplementation(async () => {
			Object.assign(backend, { client, connectedClient: client, transport });
		});
		const reconnect = vi
			.spyOn(backend as unknown as { reconnectAfter(n: number): Promise<void> }, "reconnectAfter")
			.mockRejectedValue(new Error("Unexpected reconnect"));
		try {
			await client.connect(transport);
			await backend.start();
			const controller = new AbortController();
			const canceled = expect(
				backend.callTool("pharaoh_memory_expand", {}, { signal: controller.signal }),
			).rejects.toThrow("user canceled");
			const concurrent = backend
				.callTool("get_codebase_map", {})
				.catch((error: unknown) => ({ error }));
			await expect.poll(() => calls.length).toBe(2);
			controller.abort(new Error("user canceled"));
			await canceled;
			await peer.send({ jsonrpc: "2.0", id: calls[0].id, result: { content: [] } });
			const result = { content: [{ type: "text", text: "still connected" }] };
			await peer.send({ jsonrpc: "2.0", id: calls[1].id, result });
			expect(await concurrent).toEqual(result);
			expect(reconnect).not.toHaveBeenCalled();
		} finally {
			await backend.stop();
			await peer.close();
		}
	});

	it("bounds a disconnected read to 15 seconds without dispatching it later", async () => {
		vi.useFakeTimers();
		const { backend, client, attach } = disconnectedBackend();
		attach();
		let settled = false;
		const failure = expect(
			backend.listTools().finally(() => {
				settled = true;
			}),
		).rejects.toThrow("still recovering");
		await vi.advanceTimersByTimeAsync(14_999);
		expect(settled).toBe(false);
		expect(client.listTools).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await failure;
		Object.assign(backend, { connectedClient: client });
		expect(await backend.listTools()).toEqual([]);
		expect(client.listTools).toHaveBeenCalledTimes(1);
	});

	it.each([
		"cancel",
		"stop",
	])("settles a waiting capture on %s without dispatch", async (action) => {
		const { backend, client, attach } = disconnectedBackend();
		attach();
		const controller = new AbortController();
		const failure = expect(
			backend.callTool("pharaoh_memory_capture", {}, { signal: controller.signal }),
		).rejects.toThrow(action === "cancel" ? "user canceled" : "connection stopped");
		if (action === "cancel") controller.abort(new Error("user canceled"));
		else await backend.stop();
		await failure;
		Object.assign(backend, { connectedClient: client });
		if (action === "cancel") expect(await backend.listTools()).toEqual([]);
		else await expect(backend.listTools()).rejects.toThrow("connection stopped");
		expect(client.callTool).not.toHaveBeenCalled();
	});

	// The field failure: a laptop's sleep outlasted the old budget and the proxy
	// exited for good. Breaks when a failed attempt is counted twice (H3), the
	// delays stop repeating at 32s, the loop ends while the outage lasts, or a
	// successful reconnect doesn't start the schedule over.
	it("waits 2, 4, 8, 16, then 32s between attempts until the network is back", async () => {
		const failures = Array(6).fill(false);
		const { backend, client, connect, drop } = await droppedBackend([...failures, true]);
		let ended = false;
		void backend.waitForExit().then(() => {
			ended = true;
		});
		for (const [i, step] of [2000, 4000, 8000, 16000, 32000, 32000, 32000].entries()) {
			await vi.advanceTimersByTimeAsync(step - 1);
			expect(connect).toHaveBeenCalledTimes(i);
			await vi.advanceTimersByTimeAsync(1);
			expect(connect).toHaveBeenCalledTimes(i + 1);
		}
		expect(ended).toBe(false);
		expect(await backend.callTool("get_codebase_map", {})).toEqual({ content: [] });
		expect(client.callTool).toHaveBeenCalledTimes(1);
		// The next outage starts the schedule over: 2s, then 4s.
		drop();
		await vi.advanceTimersByTimeAsync(2000);
		expect(connect).toHaveBeenCalledTimes(8);
		await vi.advanceTimersByTimeAsync(3999);
		expect(connect).toHaveBeenCalledTimes(8);
		await vi.advanceTimersByTimeAsync(1);
		expect(connect).toHaveBeenCalledTimes(9);
		await backend.stop();
		await vi.advanceTimersByTimeAsync(0);
		expect(ended).toBe(true);
	});

	// After a wake the 32s timer can still have most of its time left (its
	// clock stops during sleep). Breaks when the first call after a wake has to
	// wait it out, or when calls can cut a running step short.
	it("reconnects at once for the first calls after a sleep, never before a step is due", async () => {
		const { backend, client, connect } = await droppedBackend([false, false, false, false, true]);
		await vi.advanceTimersByTimeAsync(30_000); // 2+4+8+16s failed; the fifth waits 32s
		expect(connect).toHaveBeenCalledTimes(4);
		const early = expect(backend.listTools()).rejects.toThrow("still recovering");
		await vi.advanceTimersByTimeAsync(15_000);
		await early;
		expect(connect).toHaveBeenCalledTimes(4);
		vi.setSystemTime(Date.now() + 3_600_000); // an hour asleep; no timer fired
		const [a, b] = await Promise.all([backend.listTools(), backend.listTools()]);
		expect([a, b]).toEqual([[], []]);
		expect(connect).toHaveBeenCalledTimes(5);
		expect(client.listTools).toHaveBeenCalledTimes(2);
	});

	// Breaks when a request whose limit ran out during a sleep is dispatched on
	// the reconnect that follows the wake.
	it("refuses a call that outwaited its limit across a sleep instead of sending it late", async () => {
		const { backend, client } = await droppedBackend([true]);
		const late = expect(backend.callTool("pharaoh_memory_capture", {})).rejects.toThrow(
			"still recovering",
		);
		vi.setSystemTime(Date.now() + 3_600_000);
		await vi.advanceTimersByTimeAsync(2000); // the 2s step ends; the reconnect succeeds
		await late;
		expect(client.callTool).not.toHaveBeenCalled();
		expect(await backend.callTool("pharaoh_memory_capture", {})).toEqual({ content: [] });
		expect(client.callTool).toHaveBeenCalledTimes(1);
	});

	it("does not reconnect a superseded backend after stop closes its transport", async () => {
		const backend = new SseProxyBackend("http://fake.local/sse", "fake-token");
		let close!: () => void;
		vi.spyOn(
			backend as unknown as { waitForClose(): Promise<void> },
			"waitForClose",
		).mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					close = resolve;
				}),
		);
		const reconnect = vi.spyOn(
			backend as unknown as { reconnectAfter(n: number): Promise<void> },
			"reconnectAfter",
		);
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const loop = (backend as unknown as { runReconnectLoop(): Promise<void> }).runReconnectLoop();
		await backend.stop();
		close();
		await loop;
		expect(reconnect).not.toHaveBeenCalled();
	});

	// No timer runs: stop() itself ends the wait, or this times out.
	it("does not reconnect if stopped during backoff", async () => {
		vi.useFakeTimers();
		onTestFinished(() => vi.useRealTimers());
		const backend = new SseProxyBackend("http://fake.local/sse", "fake-token");
		const connect = vi
			.spyOn(backend as unknown as { connectOnce(): Promise<void> }, "connectOnce")
			.mockResolvedValue();
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const pending = (
			backend as unknown as { reconnectAfter(n: number): Promise<void> }
		).reconnectAfter(5);
		await backend.stop();
		await pending;
		expect(connect).not.toHaveBeenCalled();
	});

	// Typed auth failures must settle waiting requests and reach the supervisor
	// on the first attempt, leaving auth recovery to the existing backend swap.
	it.each([401, 403])("settles waiting calls with the typed %s recovery failure", async (code) => {
		const { backend, client, attach } = disconnectedBackend();
		vi.spyOn(
			backend as unknown as { connectOnce(): Promise<void> },
			"connectOnce",
		).mockImplementation(async () => attach());
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const reconnectSpy = vi
			.spyOn(backend as unknown as { reconnectAfter(n: number): Promise<void> }, "reconnectAfter")
			.mockRejectedValue(Object.assign(new Error("SSE authorization failed"), { code }));
		const typed = code === 401 ? TokenExpiredError : TenantSuspendedError;
		await backend.start();
		await Promise.all([
			expect(backend.waitForExit()).rejects.toBeInstanceOf(typed),
			expect(backend.callTool("pharaoh_memory_expand", {})).rejects.toBeInstanceOf(typed),
		]);
		expect(client.callTool).not.toHaveBeenCalled();
		expect(reconnectSpy).toHaveBeenCalledTimes(1);
	});
});

/** A real SSE server whose `swap()` does what a deploy does: old streams stay open, their POSTs get `status`. */
async function deployedBackend(status = 410) {
	const live = new Map<string, SSEServerTransport>();
	const streams: http.ServerResponse[] = [];
	const state = { status, ran: [] as string[], finish: () => {}, refuseAll: false };
	const running = new Promise<void>((resolve) => {
		state.finish = resolve;
	});
	const web = http.createServer(async (req, res) => {
		if (req.method === "GET") {
			streams.push(res);
			const transport = new SSEServerTransport("/message", res);
			live.set(transport.sessionId, transport);
			const mcp = new Server({ name: "f", version: "1" }, { capabilities: { tools: {} } });
			mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
				state.ran.push(params.name);
				if (params.name === "slow") await running;
				return { content: [{ type: "text", text: params.name }] };
			});
			return mcp.connect(transport);
		}
		const id = new URL(req.url ?? "", "http://f").searchParams.get("sessionId") ?? "";
		let body = "";
		for await (const chunk of req) body += chunk;
		const message = JSON.parse(body);
		const transport = state.refuseAll && message.method === "tools/call" ? undefined : live.get(id);
		if (transport) return transport.handlePostMessage(req, res, message);
		res.writeHead(state.status).end();
	});
	await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
	const { port } = web.address() as AddressInfo;
	const backend = new SseProxyBackend(`http://127.0.0.1:${port}/sse`, "fake-token");
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	vi.spyOn(
		backend as unknown as { reconnectAfter(n: number): Promise<void> },
		"reconnectAfter",
	).mockImplementation(() =>
		(backend as unknown as { connectOnce(): Promise<void> }).connectOnce(),
	);
	await backend.start();
	backend.waitForExit().catch(() => {});
	const text = async (call: Promise<CallToolResult>) => (await call).content;
	return Object.assign(state, {
		backend,
		streams,
		swap: () => live.clear(),
		call: (name: string, beforeSend?: () => CallToolResult | undefined) =>
			text(backend.callTool(name, {}, { beforeSend })),
		async [Symbol.asyncDispose]() {
			await backend.stop();
			web.closeAllConnections();
			web.close();
			vi.restoreAllMocks();
		},
	});
}
const answer = (text: string) => [{ type: "text", text }];

describe("a call made just after a deploy", () => {
	it("is sent once more after a 410, while a call already running finishes on the old stream", async () => {
		await using server = await deployedBackend();
		const slow = server.call("slow");
		await expect.poll(() => server.ran).toEqual(["slow"]);
		server.swap();
		const check = vi.fn(() => undefined);
		expect(await Promise.all([server.call("a", check), server.call("b")])).toEqual([
			answer("a"),
			answer("b"),
		]);
		expect(check).toHaveBeenCalledTimes(2);
		expect(server.streams).toHaveLength(2);
		expect(server.streams[0].closed).toBe(false);
		server.finish();
		expect(await slow).toEqual(answer("slow"));
		expect(server.ran.sort()).toEqual(["a", "b", "slow"]);
		await expect.poll(() => server.streams.map((s) => s.closed)).toEqual([true, false]);
	});

	it("marks a tool list as old after a reconnect, a hosted list change or a stop", async () => {
		await using server = await deployedBackend();
		const { backend, streams } = server;
		const first = backend.listSource();
		await server.call("a");
		expect(backend.listSource()).toBe(first);
		const changed = '{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}';
		streams[0].write(`event: message\ndata: ${changed}\n\n`);
		await expect.poll(() => backend.listSource() !== first).toBe(true);
		const second = backend.listSource();
		server.swap();
		await server.call("b");
		expect([undefined, first, second]).not.toContain(backend.listSource());
		await backend.stop();
		expect(backend.listSource()).toBeUndefined();
	});

	it("is not sent again when a check now refuses it, or when the second send gets a 410 too", async () => {
		await using server = await deployedBackend();
		server.swap();
		const refusal = { content: answer("refused") } as CallToolResult;
		const check = vi.fn().mockReturnValueOnce(undefined).mockReturnValue(refusal);
		expect(await server.call("a", check)).toEqual(refusal.content);
		server.refuseAll = true;
		const second = vi.fn(() => undefined);
		await expect(server.call("a", second)).rejects.toThrow("HTTP 410");
		expect(second).toHaveBeenCalledTimes(2);
		expect(server.ran).toEqual([]);
	});

	// Its write may have been saved, so sending it again could save it twice.
	it.each([
		"stream closes",
		"timeout",
		404,
		500,
		503,
	])("is never sent again after: %s", async (how) => {
		await using server = await deployedBackend(typeof how === "number" ? how : 410);
		const check = vi.fn(() => undefined);
		if (typeof how === "number") {
			server.swap();
			await expect(server.call("slow", check)).rejects.toThrow();
		} else {
			const timeout = how === "timeout" ? 200 : undefined;
			const call = expect(
				server.backend.callTool("slow", {}, { beforeSend: check, timeout }),
			).rejects.toThrow(how === "timeout" ? "timed out" : "Connection closed");
			await expect.poll(() => server.ran).toEqual(["slow"]);
			// The timed-out call's cancel notice then gets a 410 of its own.
			server.swap();
			if (how !== "timeout") {
				// Another call's 410 leaves this one alone; losing the old stream ends it.
				expect(await server.call("a")).toEqual(answer("a"));
				server.streams[0].destroy();
			}
			await call;
		}
		expect(await server.call("after")).toEqual(answer("after"));
		expect(check).toHaveBeenCalledTimes(1);
		expect(server.ran.filter((name) => name === "slow").length).toBeLessThanOrEqual(1);
	});
});
