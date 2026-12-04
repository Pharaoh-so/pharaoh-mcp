/**
 * The hop to Pharaoh is hybrid post-quantum TLS 1.3 or nothing, against loopback TLS stand-ins
 * (certificate made per run). Breaks when a classical-only server receives a request byte or the
 * refusal retries classically, a hybrid server stops getting the request intact, a silent server
 * hangs the caller, a streamed body stops arriving chunk by chunk or outlives its abort, or a runtime
 * without ML-KEM sends anything, retries classically or says so more than once.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server, type TLSSocket } from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createPharaohFetch,
	PostQuantumRefused,
	PQ_GROUP,
	pharaohHop,
	runtimeRefusal,
} from "../runtime/pharaoh-tls.mjs";

const REQUEST = {
	method: "POST",
	headers: { "Content-Type": "application/json", Authorization: "Bearer phat_secret" },
	body: '{"device_code":"dc_1"}',
	redirect: "error",
} as const;
const OK = 'HTTP/1.1 200 OK\r\ncontent-length: 11\r\nconnection: close\r\n\r\n{"ok":true}';
const servers: Array<Pick<Server, "close">> = [];
let scratch: string;
let cert: Buffer;
let key: Buffer;

beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), "pharaoh-tls-"));
	const args = "req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext";
	execFileSync(
		"openssl",
		[...args.split(" "), "subjectAltName=IP:127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem"],
		{ cwd: scratch, stdio: "ignore" },
	);
	[cert, key] = ["cert.pem", "key.pem"].map((name) => readFileSync(join(scratch, name)));
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => {
	for (const server of servers) server.close();
	rmSync(scratch, { recursive: true, force: true });
});

/** A loopback TLS server offering only `ecdhCurve`, recording every application byte, that `reply`s. */
async function pharaohStandIn(ecdhCurve: string, reply = (socket: TLSSocket) => socket.end(OK)) {
	const seen = { handshakes: 0, received: "", refusals: 0 };
	const server = createServer({ cert, key, ecdhCurve }, (socket) => {
		seen.handshakes++;
		socket.on("data", (chunk) => {
			seen.received += chunk.toString();
			if (seen.received.endsWith(REQUEST.body)) reply(socket);
		});
	}).on("tlsClientError", () => seen.refusals++);
	servers.push(server);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return { url: `https://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

describe("hybrid-only hop to Pharaoh", () => {
	let notices: string[] = [];
	const notice = (line: string) => notices.push(line);
	const send = (handshakeMs?: number) =>
		createPharaohFetch({ ca: cert, loopbackExempt: false, notice, handshakeMs });
	afterEach(() => (notices = []));

	it("refuses a server offering only classical X25519 before any request byte reaches it", async () => {
		const classical = await pharaohStandIn("X25519");
		const pharaohFetch = send();
		const refused = await pharaohFetch(`${classical.url}/device/token`, REQUEST).catch((e) => e);
		expect(refused).toBeInstanceOf(PostQuantumRefused);
		// Asked again, it refuses again (no classical retry) and doesn't repeat its line.
		const again = await pharaohFetch(`${classical.url}/x`, REQUEST).catch((e) => e.code);
		expect(again).toBe("PHARAOH_PQ_REFUSED");
		await vi.waitFor(() => expect(classical.seen.refusals).toBe(2));
		// No handshake completed, so no request line, token or body was sent.
		expect(classical.seen).toEqual({ handshakes: 0, received: "", refusals: 2 });
		expect(notices).toEqual([refused.message]);
	});

	it(`delivers the request intact to a server that negotiates ${PQ_GROUP}`, async () => {
		const hybrid = await pharaohStandIn(PQ_GROUP);
		const response = await send()(`${hybrid.url}/device/token`, REQUEST);
		expect([response.status, await response.json()]).toEqual([200, { ok: true }]);
		expect(hybrid.seen.received).toMatch(/^POST \/device\/token HTTP\/1\.1\r\n/);
		expect(hybrid.seen.received).toContain("authorization: Bearer phat_secret\r\n");
		expect(hybrid.seen.received.endsWith(`\r\n\r\n${REQUEST.body}`)).toBe(true);
		expect(notices).toEqual([]);
	});

	it("gives up on a server that never answers the hybrid hello, with its one line", async () => {
		const silent = createTcpServer((socket) => socket.resume());
		servers.push(silent);
		await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
		const url = `https://127.0.0.1:${(silent.address() as { port: number }).port}/device`;
		const stalled = await send(100)(url, REQUEST).catch((e) => e);
		expect(stalled).toBeInstanceOf(PostQuantumRefused);
		expect(notices).toEqual([expect.stringContaining("didn't answer the post-quantum TLS hello")]);
	});

	it("streams an event-stream body chunk by chunk and ends it when the caller aborts", async () => {
		let stream: TLSSocket | undefined;
		let closed = false;
		const sse = await pharaohStandIn(PQ_GROUP, (socket) => {
			stream = socket.on("close", () => (closed = true));
			socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: one\n\n");
		});
		const abort = new AbortController();
		const response = await send()(`${sse.url}/sse`, { ...REQUEST, signal: abort.signal });
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		const next = async () => new TextDecoder().decode((await reader.read()).value);
		// The second event is written only after the first was read: nothing waits for the end.
		expect(await next()).toBe("data: one\n\n");
		stream?.write("data: two\n\n");
		expect(await next()).toBe("data: two\n\n");
		abort.abort();
		await expect(reader.read()).rejects.toThrow();
		await vi.waitFor(() => expect(closed).toBe(true));
	});

	it("refuses on a runtime without ML-KEM before connecting, naming the Node to install", async () => {
		const answer = vi.fn(async () => Response.json({ ok: true }));
		vi.stubGlobal("fetch", answer);
		const hybrid = await pharaohStandIn(PQ_GROUP);
		// Node 20's OpenSSL, stubbed: this runtime's own can do ML-KEM.
		const old = createPharaohFetch({ openssl: "3.0.15", ca: cert, loopbackExempt: false, notice });
		const refused = await old(`${hybrid.url}/device/token`, REQUEST).catch((e) => e);
		expect(refused).toBeInstanceOf(PostQuantumRefused);
		expect(refused.message).toMatch(/^Pharaoh needs Node 22\.20 or later.*OpenSSL 3\.0\.15/);
		await expect(old(`${hybrid.url}/device/token-refresh`, REQUEST)).rejects.toThrow(
			refused.message,
		);
		// Nothing reached the server or went out classically, and the line printed once.
		expect([hybrid.seen.handshakes, answer.mock.calls.length]).toEqual([0, 0]);
		expect(notices).toEqual([refused.message]);
		// OpenSSL decides, not Node: 3.5 and every later version can offer ML-KEM.
		expect(["3.5.1", "3.10.0", "4.1.1"].map((v) => runtimeRefusal(v))).toEqual([null, null, null]);
		expect(pharaohHop("https://mcp.pharaoh.so")).toMatchObject({ hybrid: true });
		expect(pharaohHop("http://localhost:3100").hybrid).toBe(false);
		// Loopback (local dev) stays on the global fetch.
		await createPharaohFetch({ openssl: "3.0.15" })("http://127.0.0.1:3100/x", REQUEST);
		expect(answer).toHaveBeenLastCalledWith("http://127.0.0.1:3100/x", REQUEST);
	});
});
