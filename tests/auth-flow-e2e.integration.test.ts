/**
 * End-to-end integration tests for auth-required → SSE swaps and the built CLI.
 *
 * Spawns the real proxy as a child process (via tsx so we can run from source
 * without a prior build; CLI cases use the built binary) and drives it through three scenarios that together
 * prove the "session never disconnects" property:
 *
 *   1. Cold start with empty credentials → proxy serves shim catalog → mock
 *      server authorizes the device code → swap to SSE → next tool call goes
 *      through the real MCP client → success.
 *   2. Refresh-expired creds (refresh_expires_at in past) → identical flow,
 *      verifying that a dead refresh token short-circuits cleanly into the
 *      auth-required mode instead of a process exit.
 *   3. Mid-session swap-back (LOAD-BEARING): start with valid creds → first
 *      tool call succeeds over real SSE → force the next SSE connection to
 *      401 → proxy swaps to AuthRequiredBackend without killing stdio →
 *      simulate user authorization → proxy swaps back to SSE → tool call
 *      succeeds again. This is the one that proves the "Claude Code stays
 *      connected the whole time" guarantee.
 *
 * Every child_process.spawn sets PHARAOH_MCP_DISABLE_BROWSER=1 as a belt-and-
 * suspenders guard on top of gateway.ts's dependency-injection — child processes
 * bypass vi.mock entirely, so the env kill switch in auth.ts is what actually
 * prevents real browser tabs from opening. Zero browser tabs during the suite
 * is a contract, not an aspiration.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import {
	CallToolRequestSchema,
	type CallToolResult,
	type ClientCapabilities,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { syncLocalWorktreeHooks } from "../runtime/runtime-hooks.mjs";
import { configureClients } from "../src/client-install.js";

// Point at the package source via an absolute path so tsx can run index.ts
// directly, no prior build required. Using pathResolve so the test passes
// regardless of where vitest was invoked from.
const INDEX_PATH = pathResolve(__dirname, "..", "src", "index.ts");
const BUILT_INDEX_PATH = pathResolve(__dirname, "..", "dist", "index.js");
const ACCESS_TOKEN = "phat_initial";
const REFRESH_TOKEN = "phrt_initial";
// Opaque tokens deliberately evade index.ts's legacy phat_/phrt_ regex mask.
const CLI_ACCESS_TOKEN = "opaque.access+[1](token)";
const CLI_REFRESH_TOKEN = "opaque.refresh$[2](token)";

/** A single ISO timestamp expiry helper for fixtures. */
function iso(offsetMs: number): string {
	return new Date(Date.now() + offsetMs).toISOString();
}

/** Signed-in credentials for alice@acme, pointing the proxy at the mock server. */
function writeValidCredentials(
	homeDir: string,
	serverUrl: string,
	overrides: Record<string, unknown> = {},
): void {
	writeFileSync(
		join(homeDir, ".pharaoh", "credentials.json"),
		JSON.stringify({
			version: 2,
			access_token: ACCESS_TOKEN,
			refresh_token: REFRESH_TOKEN,
			expires_at: iso(3600_000),
			refresh_expires_at: iso(180 * 86_400_000),
			expires_in: 3600,
			sse_url: `${serverUrl}/sse`,
			github_login: "alice",
			tenant_name: "acme",
			repos: [],
			...overrides,
		}),
	);
}

// ── Mock Pharaoh server ────────────────────────────────────────────────────

/**
 * State knobs for the mock server. Each request handler reads these at call
 * time so tests can flip behavior between calls without rebuilding the server.
 */
interface MockState {
	/** If set, /device/token returns authorized with this token response. */
	authorizeOnPoll: boolean;
	/** If set, /device/token-refresh returns invalid_grant → action=reauth. */
	refreshInvalidGrant: boolean;
	/** If set, /device/token-refresh returns 200 with fresh tokens. */
	refreshSuccess: boolean;
	/** Fail the N-th SSE GET request with 401 (1-indexed). 0 = never fail. */
	failSseGetAttempt: number;
	failSseGetStatus: number;
	/** How many /sse GETs have been served so far. */
	sseGetCount: number;
	/** The access tokens we've issued, in order. */
	issuedAccessTokens: string[];
	/** Capabilities actually negotiated by each upstream MCP connection. */
	initializedCapabilities: ClientCapabilities[];
	/** Params of each notifications/pharaoh/client the proxy sent, in order. */
	clientReports: unknown[];
	/** The upstream session each of those reports arrived on. */
	clientReportSessions: string[];
	/** If set, the server rejects notifications/pharaoh/client with a 500. */
	failClientReport: boolean;
	toolCalls: Array<{ name: string; arguments?: Record<string, unknown> }>;
	holdCapture: boolean;
	/** Optional CLI result and HTTP failure body, including hostile token echoes. */
	toolResult?: CallToolResult;
	errorBody?: string;
	failToolPost?: boolean;
	failAllSseGets?: boolean;
	refreshFailureStatus?: number;
	refreshRedirect?: string;
	requestCount: number;
	refreshCount: number;
}

interface MockServer {
	url: string;
	state: MockState;
	close: () => Promise<void>;
	/** Current MCP server — reset between connections. */
	mcpSession: { server: McpServer; transport: SSEServerTransport } | null;
}

/**
 * Start a mock Pharaoh server that handles:
 *   POST /device                 → device code
 *   POST /device/token           → polling; authorized once state.authorizeOnPoll flips
 *   POST /device/token-refresh   → silent refresh grant
 *   GET  /sse                    → real MCP SSE transport
 *   POST /sse/messages           → MCP message POST
 */
async function startMockServer(): Promise<MockServer> {
	const state: MockState = {
		authorizeOnPoll: false,
		refreshInvalidGrant: false,
		refreshSuccess: false,
		failSseGetAttempt: 0,
		failSseGetStatus: 401,
		sseGetCount: 0,
		issuedAccessTokens: [],
		initializedCapabilities: [],
		clientReports: [],
		clientReportSessions: [],
		failClientReport: false,
		toolCalls: [],
		holdCapture: false,
		requestCount: 0,
		refreshCount: 0,
	};

	const ctx: { mcpSession: MockServer["mcpSession"]; baseUrl: string } = {
		mcpSession: null,
		baseUrl: "",
	};

	const httpServer: Server = createServer(async (req, res) => {
		state.requestCount++;
		const url = new URL(req.url ?? "/", "http://localhost");
		// Read body for POST; needed for /device/token's POST-messages handling.
		let body = "";
		req.on("data", (chunk) => {
			body += chunk;
		});
		req.on("end", async () => {
			try {
				if (req.method === "POST" && url.pathname === "/device") {
					const deviceCode = `dev_code_${Date.now()}`;
					const userCode = "TEST-CODE";
					const payload = {
						device_code: deviceCode,
						user_code: userCode,
						verification_uri: `${ctx.baseUrl}/activate`,
						verification_uri_complete: `${ctx.baseUrl}/activate?code=${userCode}`,
						expires_in: 300,
						interval: 1,
					};
					res.statusCode = 200;
					res.setHeader("Content-Type", "application/json");
					res.end(JSON.stringify(payload));
					return;
				}

				if (req.method === "POST" && url.pathname === "/device/token") {
					if (state.authorizeOnPoll) {
						const accessToken = `phat_issued_${state.issuedAccessTokens.length + 1}`;
						state.issuedAccessTokens.push(accessToken);
						const payload = {
							access_token: accessToken,
							refresh_token: `phrt_issued_${state.issuedAccessTokens.length}`,
							token_type: "bearer",
							expires_in: 604_800,
							refresh_token_expires_in: 180 * 24 * 60 * 60,
							sse_url: `${ctx.baseUrl}/sse`,
							github_login: "alice",
							tenant_name: "acme",
							repos: ["acme/repo-1"],
						};
						res.statusCode = 200;
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify(payload));
						return;
					}
					// Still pending
					res.statusCode = 400;
					res.setHeader("Content-Type", "application/json");
					res.end(JSON.stringify({ error: "authorization_pending" }));
					return;
				}

				if (req.method === "POST" && url.pathname === "/device/token-refresh") {
					state.refreshCount++;
					if (state.refreshRedirect) {
						res.writeHead(307, { Location: state.refreshRedirect }).end();
						return;
					}
					if (state.refreshInvalidGrant) {
						res.statusCode = 400;
						res.setHeader("Content-Type", "application/json");
						res.end(
							JSON.stringify({
								error: "invalid_grant",
								error_description: "refresh token rejected",
							}),
						);
						return;
					}
					if (state.refreshSuccess) {
						const accessToken = `phat_refreshed_${state.issuedAccessTokens.length + 1}`;
						state.issuedAccessTokens.push(accessToken);
						const payload = {
							access_token: accessToken,
							refresh_token: `phrt_refreshed_${state.issuedAccessTokens.length}`,
							expires_in: 604_800,
							refresh_token_expires_in: 180 * 24 * 60 * 60,
						};
						res.statusCode = 200;
						res.setHeader("Content-Type", "application/json");
						res.end(JSON.stringify(payload));
						return;
					}
					res.statusCode = state.refreshFailureStatus ?? 500;
					res.end(JSON.stringify({ error: "refresh_not_configured" }));
					return;
				}

				if (req.method === "GET" && url.pathname === "/sse") {
					state.sseGetCount++;
					if (
						state.failAllSseGets ||
						(state.failSseGetAttempt > 0 && state.sseGetCount === state.failSseGetAttempt)
					) {
						// Simulate token rejection — the proxy's classifier looks at
						// SseError.code === 401 to throw TokenExpiredError.
						res.statusCode = state.failSseGetStatus;
						res.setHeader("Content-Type", "application/json");
						res.end(state.errorBody ?? JSON.stringify({ error: "token_rejected" }));
						return;
					}
					// Real MCP SSE session. Build a small server that advertises a
					// single tool and returns a canned result.
					const mcp = new McpServer(
						{ name: "mock-pharaoh", version: "0.0.0" },
						{ capabilities: { tools: { listChanged: true } } },
					);
					mcp.oninitialized = () => {
						state.initializedCapabilities.push(mcp.getClientCapabilities() ?? {});
					};
					mcp.fallbackNotificationHandler = async (n) => {
						if (n.method !== "notifications/pharaoh/client") return;
						state.clientReports.push(n.params);
						state.clientReportSessions.push(transport.sessionId);
					};
					mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
						tools: [
							{
								name: "get_codebase_map",
								description: "mock real tool",
								inputSchema: { type: "object" },
								_meta: { "anthropic/alwaysLoad": true },
							},
						],
					}));
					mcp.setRequestHandler(CallToolRequestSchema, async (req2, extra) => {
						state.toolCalls.push({ name: req2.params.name, arguments: req2.params.arguments });
						if (state.holdCapture && req2.params.name === "pharaoh_memory_capture") {
							await new Promise<void>((resolve) =>
								extra.signal.addEventListener("abort", () => resolve(), { once: true }),
							);
						}
						if (state.toolResult) return state.toolResult;
						return {
							content: [{ type: "text", text: `mock pharaoh: tool=${req2.params.name}` }],
							isError: false,
							...(Array.isArray(
								mcp.getClientCapabilities()?.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes,
							) &&
							(
								mcp.getClientCapabilities()?.extensions?.["io.modelcontextprotocol/ui"]
									?.mimeTypes as string[]
							).includes("text/html;profile=mcp-app")
								? { _meta: { test_trace: { version: "1.1", label: "module" }, empty: false } }
								: {}),
						};
					});
					const transport = new SSEServerTransport("/sse/messages", res);
					ctx.mcpSession = { server: mcp, transport };
					await mcp.connect(transport);
					return;
				}

				if (req.method === "POST" && url.pathname.startsWith("/sse/messages")) {
					if (!ctx.mcpSession) {
						res.statusCode = 500;
						res.end("No active MCP session");
						return;
					}
					// Hand-parse the body JSON (we already drained the stream above)
					const message = JSON.parse(body);
					if (
						(state.failClientReport && message.method === "notifications/pharaoh/client") ||
						(state.failToolPost && message.method === "tools/call")
					) {
						res.statusCode = 500;
						res.end(state.errorBody ?? "report rejected");
						return;
					}
					await ctx.mcpSession.transport.handlePostMessage(req, res, message);
					return;
				}

				res.statusCode = 404;
				res.end();
			} catch (err) {
				res.statusCode = 500;
				res.end(String(err));
			}
		});
	});

	return new Promise<MockServer>((resolve, reject) => {
		httpServer.listen(0, "127.0.0.1", () => {
			const addr = httpServer.address() as AddressInfo;
			ctx.baseUrl = `http://127.0.0.1:${addr.port}`;
			resolve({
				url: ctx.baseUrl,
				state,
				close: () =>
					new Promise<void>((r) => {
						ctx.mcpSession?.transport.close().catch(() => {});
						ctx.mcpSession = null;
						httpServer.close(() => r());
					}),
				get mcpSession() {
					return ctx.mcpSession;
				},
			});
		});
		httpServer.on("error", reject);
	});
}

// ── Proxy harness — spawn the real index.ts as a child process ─────────────

interface ProxyHarness {
	stdout: string[];
	stderr: string[];
	writeMessage(msg: unknown): void;
	/** Wait for a JSON-RPC response with the given id. */
	waitForResponse(id: number, timeoutMs?: number): Promise<Record<string, unknown>>;
	kill(): Promise<void>;
	/** Wait for a CLI process to exit after its single call. */
	waitForExit(): Promise<number | null>;
}

function spawnProxy(opts: {
	serverUrl: string;
	homeDir: string;
	cliArgs?: string[];
	brokenPipe?: boolean;
}): ProxyHarness {
	const require = createRequire(import.meta.url);
	const tsxCli = require.resolve("tsx/cli");
	const child: ChildProcess = spawn(
		process.execPath,
		[
			...(opts.cliArgs ? [BUILT_INDEX_PATH, ...opts.cliArgs] : [tsxCli, INDEX_PATH]),
			"--server",
			opts.serverUrl,
		],
		{
			stdio: ["pipe", "pipe", "pipe"],
			// Outside any repo, so the project instruction state is a stable "unknown".
			cwd: opts.homeDir,
			env: {
				...process.env,
				// Primary kill switch — the only guard that works for child
				// processes, since vi.mock can't intercept a separate module graph.
				PHARAOH_MCP_DISABLE_BROWSER: "1",
				BROWSER: "none",
				// Isolate credentials to the test's tempdir so we don't read or
				// write the developer's ~/.pharaoh/credentials.json.
				HOME: opts.homeDir,
				CLAUDE_CONFIG_DIR: undefined,
				CODEX_HOME: undefined,
				// Suppress skill-install chatter during tests — not load-bearing
				// for the flow, noisy in stderr.
				PHARAOH_DEBUG: opts.cliArgs ? "1" : "0",
			},
		},
	);

	const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
	if (opts.brokenPipe) child.stdout?.destroy();
	const stdoutBuf: string[] = [];
	const stderrBuf: string[] = [];
	// Line buffer for JSON-RPC on stdout.
	let stdoutLineBuf = "";
	// Pending waiters indexed by response id.
	const pending = new Map<number, (msg: Record<string, unknown>) => void>();

	child.stdout?.setEncoding("utf-8");
	child.stdout?.on("data", (chunk: string) => {
		stdoutBuf.push(chunk);
		stdoutLineBuf += chunk;
		// Process complete lines.
		let idx = stdoutLineBuf.indexOf("\n");
		while (idx !== -1) {
			const line = stdoutLineBuf.slice(0, idx).trim();
			stdoutLineBuf = stdoutLineBuf.slice(idx + 1);
			if (line) {
				try {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					if (typeof parsed.id === "number") {
						const waiter = pending.get(parsed.id);
						if (waiter) {
							pending.delete(parsed.id);
							waiter(parsed);
						}
					}
				} catch {
					// non-JSON lines are ignored; the proxy writes only valid JSON-RPC
				}
			}
			idx = stdoutLineBuf.indexOf("\n");
		}
	});
	child.stderr?.setEncoding("utf-8");
	child.stderr?.on("data", (chunk: string) => {
		stderrBuf.push(chunk);
	});

	function writeMessage(msg: unknown): void {
		child.stdin?.write(`${JSON.stringify(msg)}\n`);
	}

	function waitForResponse(id: number, timeoutMs = 10_000): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`timeout waiting for response id=${id}: stderr=${stderrBuf.join("")}`));
			}, timeoutMs);
			pending.set(id, (msg) => {
				clearTimeout(timer);
				resolve(msg);
			});
		});
	}

	async function kill(): Promise<void> {
		if (child.exitCode === null && !child.killed) {
			child.kill("SIGTERM");
			await new Promise<void>((r) => {
				const t = setTimeout(() => {
					child.kill("SIGKILL");
					r();
				}, 1000);
				child.once("exit", () => {
					clearTimeout(t);
					r();
				});
			});
		}
	}

	return {
		stdout: stdoutBuf,
		stderr: stderrBuf,
		writeMessage,
		waitForResponse,
		kill,
		waitForExit: () => exited,
	};
}

/**
 * Initialize the MCP session with the proxy (required before any tool call).
 * Returns the initialize result (serverInfo, capabilities, instructions).
 */
async function initializeProxy(
	harness: ProxyHarness,
	capabilities: ClientCapabilities = {},
	clientInfo = { name: "e2e-test", version: "0.0.0" },
): Promise<Record<string, unknown>> {
	harness.writeMessage({
		jsonrpc: "2.0",
		id: 0,
		method: "initialize",
		params: { protocolVersion: "2024-11-05", capabilities, clientInfo },
	});
	const res = await harness.waitForResponse(0);
	expect(res.result).toBeDefined();
	// initialized notification (fire and forget)
	harness.writeMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
	return res.result as Record<string, unknown>;
}

/** The instructions and tool catalog bundled into the package at build time. */
function bundledCatalog(): { instructions: string; tools: Array<Record<string, unknown>> } {
	return JSON.parse(readFileSync(pathResolve(__dirname, "..", "inspect-tools.json"), "utf-8"));
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("auth-flow E2E", () => {
	let mockServer: MockServer;
	let homeDir: string;
	let harness: ProxyHarness | null;
	let otherServer: MockServer | null;

	// Root builds omit this package; compile current sources once, including standalone exports.
	beforeAll(() => {
		execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc")], {
			cwd: pathResolve(__dirname, ".."),
			stdio: "pipe",
		});
	}, 30_000);

	beforeEach(async () => {
		mockServer = await startMockServer();
		homeDir = mkdtempSync(join(tmpdir(), "pharaoh-e2e-"));
		// Ensure the ~/.pharaoh directory exists so the proxy's writeCredentials
		// doesn't race on mkdirSync-recursive timing.
		mkdirSync(join(homeDir, ".pharaoh"), { recursive: true, mode: 0o700 });
		harness = null;
		otherServer = null;
	});

	afterEach(async () => {
		if (harness) await harness.kill();
		await mockServer.close();
		await otherServer?.close();
		rmSync(homeDir, { recursive: true, force: true });
	});

	// These invoke dist/index.js: main used to enter stdio proxy mode and hang.
	// One table exercises the real parser, auth, SSE dispatch and output boundary.
	const answer: CallToolResult = {
		content: [
			{ type: "text", text: "- src/a.ts: caller\n\n---\n_Freshness: {}_" },
			{
				type: "text",
				text: "[DISPLAY TO USER]\n\u001b[33mpanel",
				annotations: { audience: ["user"] },
			},
			{ type: "text", text: "shared", annotations: { audience: ["user", "assistant"] } },
		],
		isError: false,
		_meta: { trace: "preserved" },
	};
	const rowAnswer: CallToolResult = {
		...answer,
		content: [
			{
				type: "text",
				text: JSON.stringify({
					version: 1,
					rows: [{ uid: "src/a.ts:caller", file: "src/a.ts", depth: 1 }],
				}),
				_meta: { "so.pharaoh/format": "caller-rows-v1" },
			},
			...answer.content.slice(1),
		],
	};
	// These cases exercise the hosted connection even in a Git checkout.
	const blast = [
		"get_blast_radius",
		"--repo",
		"r",
		"--entity",
		"f",
		"--entity-type",
		"function",
		"--scope",
		"hosted",
	];
	const refusal = {
		type: "text" as const,
		text: "This needs Pro: acme is limited. https://pharaoh.so/plans",
	};
	// Deliberately reuse the legacy plan text to make precedence observable.
	const untracked: CallToolResult = {
		content: [refusal],
		isError: false,
		_meta: { errorCode: "repo_ownership_denied:not_tracked" },
	};
	type CliCase = {
		name: string;
		args?: string[];
		code: number;
		state?: Partial<MockState>;
		result?: CallToolResult;
		stdout?: string;
		parsed?: CallToolResult;
		received?: Record<string, unknown>;
		connections?: number;
		noCredentials?: boolean;
		brokenPipe?: boolean;
		credentials?: Record<string, unknown>;
		preservesCredentials?: boolean;
		unchangedCredentials?: boolean;
		foreignCredentials?: boolean;
		redirectRefresh?: boolean;
		requests?: number;
		refreshes?: number;
	};
	const cliCases: CliCase[] = [
		{
			name: "text, exact audience filtering and freshness",
			code: 0,
			result: answer,
			stdout: "- src/a.ts: caller\n\n---\n_Freshness: {}_\nshared\n",
			received: { repo: "r", entity: "f", entity_type: "function", scope: "hosted" },
		},
		{
			name: "hosted row format passes through the CLI and preserves the complete JSON result",
			args: [...blast, "--format", "rows", "--json"],
			code: 0,
			result: rowAnswer,
			parsed: rowAnswer,
			received: {
				repo: "r",
				entity: "f",
				entity_type: "function",
				scope: "hosted",
				format: "rows",
			},
		},
		{
			name: "repeated, nested and overriding flags",
			code: 0,
			args: [
				"pharaoh_recon",
				"--repo",
				"r",
				"--modules",
				"one",
				"--modules",
				"two",
				"--blast-radius",
				'[{"entity":"f","entity_type":"function"}]',
				"--include_map",
				"false",
				"--args",
				'{"repo":"overridden","modules":["replaced"],"functions":["find"]}',
			],
			received: {
				repo: "r",
				modules: ["one", "two"],
				blast_radius: [{ entity: "f", entity_type: "function" }],
				include_map: false,
				functions: ["find"],
			},
		},
		{
			name: "integer flag",
			args: [...blast, "--depth", "2"],
			code: 0,
			received: { repo: "r", entity: "f", entity_type: "function", depth: 2, scope: "hosted" },
		},
		{
			name: "implicit true boolean",
			args: ["pharaoh_recon", "--repo", "r", "--include-map"],
			code: 0,
			received: { repo: "r", include_map: true },
		},
		...[
			[...blast, "--unknown", "value"],
			[...blast, "--args", "{"],
			["get_codebase_map"],
			["not_a_tool", "--repo", "r"],
			[...blast, "--depth", "not-an-integer"],
			["pharaoh_recon", "--repo", "r", "--blast-radius", "{}"],
		].map((args, index) => ({ name: `usage ${index}`, args, code: 2, connections: 0 })),
		{
			name: "hard tool error takes precedence over a plan marker",
			code: 1,
			result: {
				content: [{ type: "text", text: "repo missing" }],
				isError: true,
				_meta: { errorCode: "plan_wall:map_only" },
			},
			stdout: "repo missing\n",
		},
		{
			name: "soft refusal code takes precedence over legacy plan wording",
			code: 1,
			result: untracked,
			stdout: `${refusal.text}\n`,
		},
		{
			name: "JSON soft refusal retains the complete reply and exit status",
			args: [...blast, "--json"],
			code: 1,
			result: untracked,
			parsed: untracked,
		},
		{
			name: "setup guidance with a refusal code exits one",
			code: 1,
			result: {
				content: [{ type: "text", text: "Install the GitHub App first." }],
				isError: false,
				_meta: { errorCode: "setup_required" },
			},
			stdout: "Install the GitHub App first.\n",
		},
		// Breaks when pharaoh_setup leaves the shell tools or its guidance-flagged report exits
		// as a failure: an agent that just installed Pharaoh runs setup this way.
		{
			name: "setup report is an answer",
			args: ["pharaoh_setup", "--repo", "r"],
			code: 0,
			result: {
				content: [{ type: "text", text: "Pharaoh is connected." }],
				_meta: { guidance: true },
			},
			stdout: "Pharaoh is connected.\n",
			received: { repo: "r" },
		},
		{
			name: "setup with a refusal code exits one",
			args: ["pharaoh_setup", "--repo", "r"],
			code: 1,
			result: {
				content: [{ type: "text", text: "Install the GitHub App first." }],
				_meta: { errorCode: "setup_required", guidance: true },
			},
		},
		{
			name: "guidance takes precedence over legacy plan wording",
			code: 1,
			result: { content: [refusal], _meta: { guidance: true } },
			stdout: `${refusal.text}\n`,
		},
		{
			name: "empty result is a successful answer",
			code: 0,
			result: { content: [{ type: "text", text: "No matches." }], _meta: { empty: true } },
			stdout: "No matches.\n",
		},
		{
			name: "authenticated HTTP 500 with hostile body",
			code: 1,
			state: {
				failToolPost: true,
				errorBody: "opaque.access+[1](token) opaque.refresh$[2](token)",
			},
		},
		...[false, true].map((warning) => ({
			name: `legacy plan refusal warning=${warning}`,
			code: 4,
			result: {
				content: [
					refusal,
					...(warning ? [{ type: "text" as const, text: "ACCOUNT_SCOPE_WARNING" }] : []),
				],
				isError: false,
			},
		})),
		{
			name: "plan marker classifies revised wording with a scope warning",
			code: 4,
			result: {
				content: [
					{ type: "text", text: "Upgrade this workspace to use this tool." },
					{ type: "text", text: "ACCOUNT_SCOPE_WARNING" },
				],
				isError: false,
				_meta: { errorCode: "plan_wall:map_only" },
			},
			stdout: "Upgrade this workspace to use this tool.\nACCOUNT_SCOPE_WARNING\n",
		},
		{
			name: "map is never plan-walled",
			args: ["get_codebase_map", "--repo", "r"],
			code: 0,
			result: { content: [refusal], isError: false },
		},
		{ name: "signed out without setup writes", code: 3, noCredentials: true, connections: 0 },
		// Breaks when a result that needs sign-in (a local worktree answer) exits 3 without the hint.
		{
			name: "sign-in refusal in a result names where sign-in works",
			code: 3,
			result: {
				content: [{ type: "text", text: "Sign in to Pharaoh to use local worktree answers." }],
				isError: true,
				_meta: { errorCode: "sign_in_required" },
			},
			stdout: "Sign in to Pharaoh to use local worktree answers.\n",
		},
		{
			name: "expired credentials from another origin never leave disk",
			code: 1,
			credentials: { expires_at: iso(-3600_000) },
			foreignCredentials: true,
			connections: 0,
			requests: 0,
			refreshes: 0,
			unchangedCredentials: true,
		},
		{
			name: "refresh redirect never forwards credentials",
			code: 1,
			credentials: { expires_at: iso(-3600_000) },
			redirectRefresh: true,
			connections: 0,
			requests: 1,
			refreshes: 1,
			unchangedCredentials: true,
		},
		...[500, 400].map((refreshFailureStatus) => ({
			name: `initial expired refresh preserves credentials on HTTP ${refreshFailureStatus}`,
			code: 1,
			connections: 0,
			credentials: { expires_at: iso(-3600_000) },
			state: { refreshFailureStatus },
			preservesCredentials: true,
		})),
		{
			name: "initial expired refresh requires sign-in",
			code: 3,
			connections: 0,
			credentials: { expires_at: iso(-3600_000), refresh_expires_at: iso(-3600_000) },
			preservesCredentials: false,
		},
		{
			name: "suspended tenant",
			code: 1,
			connections: 1,
			state: { failSseGetAttempt: 1, failSseGetStatus: 403 },
		},
		{
			name: "one refresh after rejected access token",
			code: 0,
			connections: 2,
			state: { failSseGetAttempt: 1, refreshSuccess: true },
		},
		...[500, 400].map((refreshFailureStatus) => ({
			name: `rejected access token preserves credentials on refresh HTTP ${refreshFailureStatus}`,
			code: 1,
			connections: 1,
			refreshes: 1,
			unchangedCredentials: true,
			state: { failSseGetAttempt: 1, refreshFailureStatus },
		})),
		{
			name: "second rejected access token stops retrying",
			code: 3,
			connections: 2,
			state: { failAllSseGets: true, refreshSuccess: true },
		},
		{
			name: "failed refresh requires sign-in",
			code: 3,
			connections: 1,
			state: { failSseGetAttempt: 1, refreshInvalidGrant: true },
		},
		{
			name: "failed client report masks echoed credentials",
			code: 1,
			state: {
				failClientReport: true,
				failToolPost: true,
				errorBody: "opaque.access+[1](token) opaque.refresh$[2](token)",
			},
		},
		{
			name: "tokens in successful text are masked exactly",
			code: 0,
			result: {
				content: [{ type: "text", text: "opaque.access+[1](token) opaque.refresh$[2](token)" }],
			},
			stdout: "[REDACTED] [REDACTED]\n",
		},
		{
			name: "help without credentials or connection",
			args: ["get_blast_radius", "--help"],
			code: 0,
			noCredentials: true,
			connections: 0,
		},
		{ name: "broken stdout pipe", code: 0, result: answer, brokenPipe: true },
	];
	it.each(cliCases)("CLI $name", async (scenario) => {
		if (scenario.foreignCredentials || scenario.redirectRefresh)
			otherServer = await startMockServer();
		const credentialsPath = join(homeDir, ".pharaoh", "credentials.json");
		if (!scenario.noCredentials)
			writeValidCredentials(homeDir, mockServer.url, {
				access_token: CLI_ACCESS_TOKEN,
				refresh_token: CLI_REFRESH_TOKEN,
				...scenario.credentials,
				...(scenario.foreignCredentials ? { sse_url: `${otherServer?.url}/sse` } : {}),
			});
		const before = existsSync(credentialsPath) ? readFileSync(credentialsPath) : null;
		if (scenario.redirectRefresh)
			mockServer.state.refreshRedirect = `${otherServer?.url}/device/token-refresh`;
		Object.assign(mockServer.state, scenario.state, { toolResult: scenario.result });
		harness = spawnProxy({
			serverUrl: mockServer.url,
			homeDir,
			cliArgs: scenario.args ?? blast,
			brokenPipe: scenario.brokenPipe,
		});
		expect(await harness.waitForExit()).toBe(scenario.code);
		const stdout = harness.stdout.join("");
		const stderr = harness.stderr.join("");
		if (scenario.stdout !== undefined) {
			expect(stdout).toBe(scenario.stdout);
			if (scenario.code === 1) expect(stderr).not.toContain(scenario.stdout.trim());
		}
		if (scenario.parsed) expect(JSON.parse(stdout)).toEqual(scenario.parsed);
		if (scenario.received)
			expect(mockServer.state.toolCalls).toEqual([
				{ name: scenario.args?.[0] ?? "get_blast_radius", arguments: scenario.received },
			]);
		if (scenario.connections !== undefined)
			expect(mockServer.state.sseGetCount).toBe(scenario.connections);
		if (scenario.requests !== undefined)
			expect(mockServer.state.requestCount).toBe(scenario.requests);
		if (scenario.refreshes !== undefined)
			expect(mockServer.state.refreshCount).toBe(scenario.refreshes);
		if (otherServer) expect(otherServer.state.requestCount).toBe(0);
		if (scenario.unchangedCredentials) {
			expect(readFileSync(credentialsPath)).toEqual(before);
			expect(stderr).not.toContain("not signed in");
		}
		if (scenario.code === 2 || (scenario.code === 3 && !scenario.result)) expect(stdout).toBe("");
		if (scenario.code !== 0) expect(stderr).not.toBe("");
		if (scenario.code === 3) {
			expect(stderr).toContain(
				"Pharaoh: not signed in. Run npx @pharaoh-so/mcp in a terminal on a computer with Claude Code, Codex, Claude Desktop or Cursor to sign in.\nOther ways to connect: https://pharaoh.so/docs\n",
			);
		}
		if (scenario.preservesCredentials !== undefined)
			expect(existsSync(credentialsPath)).toBe(scenario.preservesCredentials);
		const current = existsSync(credentialsPath)
			? JSON.parse(readFileSync(credentialsPath, "utf8"))
			: {};
		for (const token of [
			CLI_ACCESS_TOKEN,
			CLI_REFRESH_TOKEN,
			...mockServer.state.issuedAccessTokens,
			current.access_token,
			current.refresh_token,
		].filter(Boolean)) {
			expect(stdout + stderr).not.toContain(token);
		}
		expect(existsSync(join(homeDir, ".claude"))).toBe(false);
	}, 15_000);

	// Claude Code reads server instructions and the tool list once, at connect —
	// before the user has signed in. A proxy that answers with a stub teaches the
	// agent nothing about Pharaoh for the whole session (VISION.md § Every
	// connection path delivers the same instructions and tool metadata).
	// Breaks when: the proxy stops sending the bundled instructions, or the
	// pre-auth tool list differs from the real catalog (names, alwaysLoad _meta).
	it("scenario 0 — before sign-in the proxy already serves Pharaoh's instructions and tools", async () => {
		harness = spawnProxy({ serverUrl: mockServer.url, homeDir });
		const bundle = bundledCatalog();

		const init = await initializeProxy(harness);
		harness.writeMessage({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		const list = (await harness.waitForResponse(1)).result as {
			tools: Array<{ name: string; _meta?: Record<string, unknown> }>;
		};

		expect(init.instructions).toBe(bundle.instructions);
		expect(init.instructions).toContain("get_blast_radius");
		expect(list.tools.map((t) => t.name)).toEqual(bundle.tools.map((t) => t.name));
		expect(list.tools.filter((t) => t._meta?.ui !== undefined).map((t) => t.name)).toEqual([
			"pharaoh_setup",
			"pharaoh_save_settings",
		]);
		const blast = list.tools.find((t) => t.name === "get_blast_radius");
		expect(blast?._meta?.["anthropic/alwaysLoad"]).toBe(true);
	}, 30_000);

	it("scenario 1 — cold start with no credentials swaps to SSE after authorization", async () => {
		// Start proxy with empty credentials. Should enter auth-required mode.
		harness = spawnProxy({ serverUrl: mockServer.url, homeDir });
		await initializeProxy(harness, {
			extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
		});

		// First tool call: proxy is in auth-required mode, returns the auth URL.
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const authResponse = await harness.waitForResponse(1);
		// Shape assertion: isError true, auth_url present in _meta.
		const result = authResponse.result as Record<string, unknown>;
		expect(result.isError).toBe(true);
		const meta = result._meta as Record<string, unknown>;
		expect(meta.auth_url).toContain("/activate?code=TEST-CODE");

		// Flip mock server to authorize on next poll.
		mockServer.state.authorizeOnPoll = true;

		// Gateway rate-limits polls by the server-specified interval (1s here).
		// Wait past the interval so the next tool call actually polls /device/token.
		await new Promise((r) => setTimeout(r, 1200));

		// Second tool call triggers the next poll; gateway sees "authorized",
		// onAuthorized callback fires → proxy.setBackend(SSE), and the proxy
		// answers this same call from the real server — no "call it again".
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const authorizedResponse = await harness.waitForResponse(2);
		const authorizedResult = authorizedResponse.result as Record<string, unknown>;
		expect(authorizedResult.isError).toBe(false);
		const authorizedContent = authorizedResult.content as Array<{ text: string }>;
		// Mock server's response text proves we're talking to it, not the shim.
		expect(authorizedContent[0].text).toContain("mock pharaoh: tool=get_codebase_map");
		expect(authorizedResult._meta).toEqual({
			test_trace: { version: "1.1", label: "module" },
			empty: false,
		});

		// The real server's tool metadata (alwaysLoad) reaches the client unchanged.
		harness.writeMessage({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} });
		const list = (await harness.waitForResponse(3)).result as {
			tools: Array<{ name: string; _meta?: Record<string, unknown> }>;
		};
		expect(list.tools.find((t) => t.name === "get_codebase_map")?._meta).toEqual({
			"anthropic/alwaysLoad": true,
		});
		// The backend swapped in after sign-in names the client to its session.
		expect(mockServer.state.clientReports).toEqual([
			{
				client: { name: "e2e-test", version: "0.0.0" },
				plugin: "absent",
				memoryHooks: "unsupported",
				instructions: { user: "missing", managed: "absent", project: "unknown" },
				// This mock Pharaoh is on loopback, which stays exempt: never a hybrid hop.
				tls: { openssl: process.versions.openssl, hybrid: false },
			},
		]);
	}, 30_000);

	it.skipIf(process.platform === "win32")(
		"the emitted Local worktree hook verifies the exact custom-server launch",
		() => {
			mkdirSync(join(homeDir, "local-repo"));
			const root = realpathSync(join(homeDir, "local-repo"));
			execFileSync("git", ["init", "--quiet", root]);
			const scope = { kind: "local" as const, root };
			const launch = {
				command: process.execPath,
				args: [
					BUILT_INDEX_PATH,
					"--server",
					mockServer.url,
					"--install-scope",
					"local",
					"--install-root",
					root,
				],
			};
			expect(
				configureClients(
					[{ client: "claude-code", path: join(homeDir, ".claude.json"), cli: "claude" }],
					launch,
					{ home: homeDir, env: {}, scope },
				)[0].status,
			).toBe("configured");
			const settingsPath = join(root, ".claude", "settings.local.json");
			syncLocalWorktreeHooks(
				"claude-code",
				pathResolve(__dirname, "..", "runtime", "local-worktree-hook.mjs"),
				{ settingsPath, scope, server: mockServer.url },
			);
			const command = JSON.parse(readFileSync(settingsPath, "utf8")).hooks.UserPromptSubmit[0]
				.hooks[0].command as string;
			const run = (command: string, launchRoot = root) =>
				execFileSync("/bin/sh", ["-c", command], {
					cwd: root,
					env: {
						...process.env,
						HOME: homeDir,
						CLAUDE_CONFIG_DIR: undefined,
						CLAUDE_PROJECT_DIR: launchRoot,
						CODEX_HOME: undefined,
					},
					input: JSON.stringify({
						hook_event_name: "UserPromptSubmit",
						cwd: root,
						session_id: "native-local-server",
						prompt_id: "first-turn",
					}),
					encoding: "utf8",
					timeout: 10_000,
				});
			const privateState = join(homeDir, ".pharaoh", "local-worktree");
			run(command, homeDir);
			expect(existsSync(privateState)).toBe(false);
			run(command.replace(mockServer.url, "https://wrong-server.invalid"));
			expect(existsSync(privateState)).toBe(false);
			run(command);
			expect(readdirSync(privateState).some((file) => /^epoch-[a-f0-9]{2}\.json$/.test(file))).toBe(
				true,
			);
			syncLocalWorktreeHooks("claude-code", null, { settingsPath, scope });
			expect(JSON.parse(readFileSync(settingsPath, "utf8")).hooks.UserPromptSubmit).toBeUndefined();
		},
	);

	// A warm proxy connects upstream before front initialization. It must not
	// claim UI support early, and must negotiate it before forwarding tool calls.
	it.each([
		{ ui: true, managed: false },
		{ ui: false, managed: false },
		{ ui: true, managed: true },
	])("negotiates warm UI=$ui for managed=$managed and keeps client state across reconnect", async ({
		ui,
		managed,
	}) => {
		// Pharaoh sees the proxy as pharaoh-proxy, so each upstream session that
		// serves the client (negotiated, then reconnected) hears which client the
		// proxy serves and whether Pharaoh's Claude Code plugin is enabled. Breaks
		// when a serving session misses that report, a replaced warm session gets
		// one, or the plugin state is misread.
		writeValidCredentials(homeDir, mockServer.url);
		mkdirSync(join(homeDir, ".claude"), { recursive: true });
		const settingsPath = join(homeDir, ".claude", "settings.json");
		const originalSettings = JSON.stringify({ enabledPlugins: { "pharaoh@pharaoh": true } });
		writeFileSync(settingsPath, originalSettings);
		if (managed) {
			const outcomes = configureClients(
				[{ client: "claude-code", path: join(homeDir, ".claude.json") }],
				{ command: process.execPath, args: [BUILT_INDEX_PATH, "--server", mockServer.url] },
				{ home: homeDir, env: {}, platform: process.platform },
			);
			expect(outcomes[0].status).toBe("configured");
		}
		const automaticMemory = managed && process.platform !== "win32";
		const report = {
			client: { name: "claude-code", version: "2.1.3" },
			plugin: "enabled",
			// Only a verified managed registration authorizes automatic global hook repair.
			memoryHooks:
				process.platform === "win32" ? "unsupported" : automaticMemory ? "installed" : "absent",
			instructions: { user: "missing", managed: "absent", project: "unknown" },
			tls: { openssl: process.versions.openssl, hybrid: false },
		};
		harness = spawnProxy({
			serverUrl: mockServer.url,
			homeDir,
			...(managed ? { cliArgs: [] } : {}),
		});
		await initializeProxy(
			harness,
			{
				extensions: {
					"io.modelcontextprotocol/ui": {
						mimeTypes: [ui ? "text/html;profile=mcp-app" : "text/html"],
					},
					"not-forwarded": {},
				},
				sampling: {},
			},
			report.client,
		);
		// Duplicate initialized notifications must not fan out upstream sessions
		// while the first negotiated connection is still being established.
		harness.writeMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const result = (await harness.waitForResponse(1)).result as Record<string, unknown>;
		const firstContent = [{ type: "text", text: "mock pharaoh: tool=get_codebase_map" }];
		expect(result.content, harness.stderr.join("")).toEqual(
			automaticMemory
				? [
						...firstContent,
						{ type: "text", text: expect.stringContaining("--disable-memory-hooks") },
					]
				: firstContent,
		);
		if (automaticMemory) {
			expect(JSON.parse(readFileSync(settingsPath, "utf8")).hooks.UserPromptSubmit).toBeDefined();
			expect(existsSync(join(homeDir, ".pharaoh", "project-memory-client", "active.json"))).toBe(
				true,
			);
		} else {
			expect(readFileSync(settingsPath, "utf8")).toBe(originalSettings);
			expect(existsSync(join(homeDir, ".pharaoh", "project-memory-client", "active.json"))).toBe(
				false,
			);
		}
		const negotiated = ui
			? {
					extensions: {
						"io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
						"so.pharaoh/settings": {},
					},
				}
			: {};
		const resultMeta = ui
			? { test_trace: { version: "1.1", label: "module" }, empty: false }
			: undefined;
		expect(result._meta).toEqual(resultMeta);
		expect(mockServer.state.initializedCapabilities).toEqual(ui ? [{}, negotiated] : [{}]);
		// Only the session that serves the client hears about it: the warm one a UI
		// swap replaces never takes a tool call, so reporting it would halve pickup.
		await expect.poll(() => mockServer.state.clientReports).toEqual([report]);

		const capture = {
			repo: "acme/repo-1",
			operationId: "11111111-1111-4111-8111-111111111111",
			kind: "lesson",
			summary: "A dropped response leaves the write outcome uncertain.",
		};
		const connections = mockServer.state.sseGetCount;
		let captureEndedBeforeReconnect = false;
		const interrupted = harness
			.waitForResponse(2, 5000)
			.then((response) => {
				captureEndedBeforeReconnect = mockServer.state.sseGetCount === connections;
				return response;
			})
			.catch(() => ({ timedOut: true }));
		mockServer.state.holdCapture = true;
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "pharaoh_memory_capture", arguments: capture },
		});
		await expect.poll(() => mockServer.state.toolCalls.length).toBe(2);
		await mockServer.mcpSession?.transport.close();
		await expect.poll(() => harness?.stderr.join("")).toContain("reconnecting in 2s");
		mockServer.state.holdCapture = false;
		// Ordered stdio messages cancel this queued write before recovery can dispatch it.
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: "pharaoh_memory_capture",
				arguments: {
					...capture,
					operationId: "22222222-2222-4222-8222-222222222222",
				},
			},
		});
		harness.writeMessage({
			jsonrpc: "2.0",
			method: "notifications/cancelled",
			params: { requestId: 5 },
		});
		const proxy = harness;
		const pending = [3, 4].map((id) => {
			const response = proxy.waitForResponse(id);
			proxy.writeMessage({
				jsonrpc: "2.0",
				id,
				method: "tools/call",
				params: { name: "get_codebase_map", arguments: {} },
			});
			return response;
		});
		await expect
			.poll(() => mockServer.state.initializedCapabilities.length, { timeout: 8000 })
			.toBe(ui ? 3 : 2);
		expect(mockServer.state.initializedCapabilities.at(-1)).toEqual(negotiated);
		await expect.poll(() => mockServer.state.clientReports).toEqual([report, report]);
		expect(new Set(mockServer.state.clientReportSessions).size).toBe(2);
		for (const response of await Promise.all(pending)) {
			expect(response.error).toBeUndefined();
			// The memory line rides only the first answered call.
			expect(response.result).toMatchObject({ content: (result.content as unknown[]).slice(0, 1) });
			expect((response.result as Record<string, unknown>)._meta).toEqual(resultMeta);
		}
		expect(await interrupted).toMatchObject({
			error: { message: expect.stringContaining("Connection closed") },
		});
		expect(captureEndedBeforeReconnect).toBe(true);
		expect(mockServer.state.sseGetCount).toBe(connections + 1);
		if (!automaticMemory) expect(readFileSync(settingsPath, "utf8")).toBe(originalSettings);
		expect(mockServer.state.toolCalls).toEqual([
			{ name: "get_codebase_map", arguments: {} },
			{ name: "pharaoh_memory_capture", arguments: capture },
			{ name: "get_codebase_map", arguments: {} },
			{ name: "get_codebase_map", arguments: {} },
		]);
	});

	it("scenario 2 — refresh-expired credentials trigger auth-required mode cleanly", async () => {
		// Seed creds with a refresh_expires_at in the past → loadAndRefresh
		// should short-circuit to action=reauth and the main loop should
		// enter auth-required mode without exiting.
		const deadCreds = {
			version: 2,
			access_token: "phat_dead",
			refresh_token: "phrt_dead",
			expires_at: iso(-3600_000),
			refresh_expires_at: iso(-3600_000),
			expires_in: 604_800,
			sse_url: `${mockServer.url}/sse`,
			github_login: "alice",
			tenant_name: "acme",
			repos: [],
		};
		writeFileSync(join(homeDir, ".pharaoh", "credentials.json"), JSON.stringify(deadCreds));

		harness = spawnProxy({ serverUrl: mockServer.url, homeDir });
		await initializeProxy(harness);

		harness.writeMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const authResponse = await harness.waitForResponse(1);
		const result = authResponse.result as Record<string, unknown>;
		expect(result.isError).toBe(true);
		const meta = result._meta as Record<string, unknown>;
		expect(meta.auth_url).toContain("/activate?code=TEST-CODE");

		// Authorize and swap to SSE — same verification as scenario 1.
		mockServer.state.authorizeOnPoll = true;
		// Wait past the poll interval (1s) to avoid gateway rate-limiting.
		await new Promise((r) => setTimeout(r, 1200));
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const authorizedResponse = await harness.waitForResponse(2);
		expect((authorizedResponse.result as Record<string, unknown>).isError).toBe(false);

		harness.writeMessage({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const sseResponse = await harness.waitForResponse(3);
		const sseContent = (sseResponse.result as { content: Array<{ text: string }> }).content;
		expect(sseContent[0].text).toContain("mock pharaoh");
	}, 30_000);

	it("recovers a 401 during warm UI negotiation without disconnecting stdio", async () => {
		writeValidCredentials(homeDir, mockServer.url);
		mockServer.state.failSseGetAttempt = 2;
		mockServer.state.refreshInvalidGrant = true;
		harness = spawnProxy({ serverUrl: mockServer.url, homeDir });
		await initializeProxy(harness, {
			extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
		});
		await expect
			.poll(() => harness?.stderr.join(""), { timeout: 5000 })
			.toContain("re-authentication required");
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const result = (await harness.waitForResponse(1)).result as Record<string, unknown>;
		expect((result._meta as Record<string, unknown>).auth_url).toContain("/activate");
		expect(mockServer.state.sseGetCount).toBe(2);
	});

	it("keeps a healthy warm text backend when the optional UI connection fails", async () => {
		writeValidCredentials(homeDir, mockServer.url);
		mockServer.state.failSseGetAttempt = 2;
		mockServer.state.failSseGetStatus = 500;
		harness = spawnProxy({ serverUrl: mockServer.url, homeDir });
		await initializeProxy(harness, {
			extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
		});
		harness.writeMessage({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		expect(((await harness.waitForResponse(1)).result as { tools: unknown[] }).tools).toHaveLength(
			1,
		);
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const result = (await harness.waitForResponse(2)).result as Record<string, unknown>;
		expect(result.content).toEqual([{ type: "text", text: "mock pharaoh: tool=get_codebase_map" }]);
		expect(result._meta).toBeUndefined();
		expect(harness.stderr.join("")).toContain("continuing with text responses");
		// Keep the process alive past EventSource's default retry delay: a failed
		// optional connection must be closed and repeated init must not retry it.
		harness.writeMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
		await new Promise((resolve) => setTimeout(resolve, 3300));
		expect(mockServer.state.sseGetCount).toBe(2);
		expect(mockServer.state.initializedCapabilities).toEqual([{}]);
		// The warm backend that keeps serving names the client after all.
		expect(mockServer.state.clientReports).toEqual([
			{
				client: { name: "e2e-test", version: "0.0.0" },
				plugin: "absent",
				memoryHooks: "unsupported",
				instructions: { user: "missing", managed: "absent", project: "unknown" },
				// This mock Pharaoh is on loopback, which stays exempt: never a hybrid hop.
				tls: { openssl: process.versions.openssl, hybrid: false },
			},
		]);
	});

	// The SDK hands a failed POST to the transport's onerror, which reconnects,
	// and every new session would report (and fail) again. Breaks when the proxy
	// keeps reporting after the server rejected a report.
	it("costs one reconnect, not a loop, when the server rejects the client report", async () => {
		writeValidCredentials(homeDir, mockServer.url);
		mockServer.state.failClientReport = true;
		harness = spawnProxy({ serverUrl: mockServer.url, homeDir });
		await initializeProxy(harness);
		await new Promise((resolve) => setTimeout(resolve, 5000));
		expect(mockServer.state.sseGetCount).toBe(2);
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const result = (await harness.waitForResponse(1)).result as Record<string, unknown>;
		expect(result.content).toEqual([{ type: "text", text: "mock pharaoh: tool=get_codebase_map" }]);
	}, 30_000);

	it("scenario 3 — mid-session 401 swaps to auth-required and back to SSE without disconnecting", async () => {
		// Valid creds + mock server configured to 401 the NEXT SSE GET after
		// the initial successful connection.
		const validCreds = {
			version: 2,
			access_token: ACCESS_TOKEN,
			refresh_token: REFRESH_TOKEN,
			expires_at: iso(3600_000),
			refresh_expires_at: iso(180 * 86_400_000),
			expires_in: 3600,
			sse_url: `${mockServer.url}/sse`,
			github_login: "alice",
			tenant_name: "acme",
			repos: ["acme/repo-1"],
		};
		writeFileSync(join(homeDir, ".pharaoh", "credentials.json"), JSON.stringify(validCreds));

		// Fail the THIRD SSE GET. First GET is the conservative warm connection;
		// the second negotiates UI after frontend initialization. We
		// then tear down the SSE session from the server side to trigger the
		// proxy's reconnect, which hits GET #3 and gets 401 → TokenExpiredError.
		// Also arm refresh to fail with invalid_grant so the proxy routes
		// through swapToAuthRequired (not silent refresh).
		mockServer.state.failSseGetAttempt = 3;
		mockServer.state.refreshInvalidGrant = true;

		harness = spawnProxy({ serverUrl: mockServer.url, homeDir });
		await initializeProxy(harness, {
			extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
		});

		// First call goes through real SSE.
		harness.writeMessage({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const sseOk = await harness.waitForResponse(1, 15_000);
		const sseOkContent = (sseOk.result as { content: Array<{ text: string }> }).content;
		expect(sseOkContent[0].text).toContain("mock pharaoh");
		expect((sseOk.result as Record<string, unknown>)._meta).toEqual({
			test_trace: { version: "1.1", label: "module" },
			empty: false,
		});

		// Force a reconnect by tearing down the server-side SSE session. The
		// proxy's SSE transport will see the stream end and try to reconnect,
		// which triggers GET #3 → 401 → TokenExpiredError → recoverFromTokenExpired.
		// With refreshInvalidGrant=true, recovery swaps to AuthRequiredBackend.
		await mockServer.mcpSession?.transport.close().catch(() => {});

		// Poll for swap: each tool call during the swap window either returns
		// the SSE error (connection lost) or the new auth-required response.
		// We retry up to ~5s to let the proxy's reconnect loop fire, hit 401,
		// swap backends, and the next tool call reach AuthRequiredBackend.
		let authPromptSeen = false;
		for (let attempt = 2; attempt <= 10; attempt++) {
			harness.writeMessage({
				jsonrpc: "2.0",
				id: attempt,
				method: "tools/call",
				params: { name: "get_codebase_map", arguments: {} },
			});
			const response = await harness.waitForResponse(attempt, 10_000);
			const r = response.result as Record<string, unknown> | undefined;
			const meta = r?._meta as Record<string, unknown> | undefined;
			if (meta && typeof meta.auth_url === "string" && meta.auth_url.includes("/activate")) {
				authPromptSeen = true;
				break;
			}
			// Still the old SSE backend during reconnect window — wait a beat.
			await new Promise((r2) => setTimeout(r2, 500));
		}
		if (!authPromptSeen) {
			// Fail loud with the proxy's stderr so the diagnostic surface is
			// the actual root cause (did the 401 fire? did the swap run?).
			throw new Error(`auth prompt never surfaced. proxy stderr:\n${harness.stderr.join("")}`);
		}
		expect(authPromptSeen).toBe(true);

		// Now authorize the device code — onAuthorized fires → swap back to
		// a new SSE backend. Also clear the 401 gate so SSE GETs succeed.
		mockServer.state.authorizeOnPoll = true;
		mockServer.state.failSseGetAttempt = 0;
		mockServer.state.refreshInvalidGrant = false;

		// Wait past the device-flow poll interval (1s) so the next tool call
		// actually polls /device/token instead of returning the cached
		// "authorization pending" response.
		await new Promise((r) => setTimeout(r, 1200));

		// Next tool call triggers the poll that returns authorized → swap, and
		// is answered by the new SSE backend.
		const postAuthId = 100;
		harness.writeMessage({
			jsonrpc: "2.0",
			id: postAuthId,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const swapResponse = await harness.waitForResponse(postAuthId, 10_000);
		const swapResult = swapResponse.result as Record<string, unknown>;
		expect(swapResult.isError).toBe(false);
		const swapContent = swapResult.content as Array<{ text: string }>;
		expect(swapContent[0].text).toContain("mock pharaoh: tool=get_codebase_map");

		// Tool call AFTER re-auth should now reach the mock SSE server again.
		const finalId = 101;
		harness.writeMessage({
			jsonrpc: "2.0",
			id: finalId,
			method: "tools/call",
			params: { name: "get_codebase_map", arguments: {} },
		});
		const finalResponse = await harness.waitForResponse(finalId, 10_000);
		const finalResult = finalResponse.result as Record<string, unknown>;
		const finalContent = finalResult.content as Array<{ text: string }>;
		expect(finalContent[0].text).toContain("mock pharaoh: tool=get_codebase_map");
		expect(finalResult._meta).toEqual({
			test_trace: { version: "1.1", label: "module" },
			empty: false,
		});
		// Sanity: we never exited. The harness child is still alive.
	}, 60_000);
});
