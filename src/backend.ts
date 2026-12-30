/**
 * Backend interface — the abstraction the ProxyServer delegates tool calls to.
 *
 * Two concrete implementations:
 *
 * 1. AuthRequiredBackend — advertises the real tool catalog (bundled at build
 *    time, see catalog.ts) and turns every invocation into a device-flow state
 *    step. Used while the proxy is waiting for the user to authorize.
 *
 * 2. SseProxyBackend (returned by createSseBackend) — wraps an MCP Client
 *    connected to the remote Pharaoh SSE server. Forwards list/call requests
 *    verbatim and preserves the ghost-session reconnect fix from proxy.ts.
 *
 * ProxyServer swaps between the two by reassigning a reference. The SDK
 * resolves each tool call's handler at request-arrival time, so in-flight
 * calls complete against whichever backend started them.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
	type CallToolResult,
	type ClientCapabilities,
	type Tool,
	ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { MemoryHookState } from "../project-memory/preferences.mjs";
import { pharaohFetch, pharaohHop } from "../runtime/pharaoh-tls.mjs";
import type { RuntimeRequestMetadata } from "../runtime/runtime-client.mjs";
import { RUNTIME_META } from "../runtime/runtime-native.mjs";
import { loadBundledCatalog } from "./catalog.js";
import type { Credentials } from "./credentials.js";
import type { DeviceFlowGateway } from "./gateway.js";
import { supportsApps } from "./handoff-resource.js";
import type { InstructionState, ManagedBlockState } from "./install-skills.js";
import { classifySSEError, TenantSuspendedError, TokenExpiredError } from "./proxy.js";
import { TRACE_MIME_TYPE } from "./trace-resource.js";
import { getPackageVersion } from "./version.js";

/**
 * Notification that tells Pharaoh which client the proxy serves. Pharaoh sees
 * the proxy itself as `pharaoh-proxy`; this lands on the session's row.
 * Mirrors PROXY_CLIENT_NOTIFICATION in src/mcp/server.ts.
 */
export const CLIENT_NOTIFICATION = "notifications/pharaoh/client";

/** What the proxy reports about the client behind it. */
export type DownstreamClient = {
	/** The client's own `initialize` clientInfo (e.g. claude-code 2.1.3). */
	client: { name?: string; version?: string };
	/** Pharaoh's Claude Code plugin as ~/.claude/settings.json lists it. */
	plugin: "enabled" | "disabled" | "absent" | "unknown";
	/** Client-reported reminder configuration, never native trust or execution. */
	memoryHooks?: MemoryHookState;
	/** What the client's instruction files say about Pharaoh (install-skills.ts instructionStates); never their text. */
	instructions?: {
		user: InstructionState;
		managed: ManagedBlockState;
		project: InstructionState;
	};
	/** The runtime's OpenSSL version and whether this proxy's hop to Pharaoh is hybrid post-quantum; the backend adds it. */
	tls?: { openssl: string; hybrid: boolean };
};

type RequestOptions = {
	signal?: AbortSignal;
	timeout?: number;
	runtime?: RuntimeRequestMetadata;
	beforeSend?: () => CallToolResult | undefined;
};

/** The contract ProxyServer uses to delegate tool handling. */
export interface Backend {
	readonly name: "auth-required" | "sse";
	/** Check an authenticated handback without exposing credentials to callers. */
	matchesCredentials?(creds: Credentials): boolean;
	listTools(options?: RequestOptions): Promise<Tool[]>;
	/** The connection behind the current tool list: a new object once it reconnects or its list changes. */
	listSource?(): object | undefined;
	callTool(
		name: string,
		args: Record<string, unknown>,
		options?: RequestOptions,
	): Promise<CallToolResult>;
	/** Optional one-time startup (e.g. connect SSE). Idempotent. */
	start?(): Promise<void>;
	/** Optional teardown (e.g. close SSE). Idempotent. */
	stop?(): Promise<void>;
	/**
	 * Optional long-running promise that completes on clean exit or rejects with
	 * a typed error (TokenExpiredError, TenantSuspendedError) the main loop can
	 * act on. Backends without a supervisor loop (AuthRequiredBackend) omit this.
	 */
	waitForExit?(): Promise<void>;
	/** Return an unstarted replacement only if the negotiated UI support changed. */
	withClientCapabilities?(capabilities: ClientCapabilities): Backend;
	/** Report the client behind the proxy to every upstream session, reconnects included. */
	identifyClient?(downstream: DownstreamClient): void;
}

/**
 * Pre-auth backend. Every tool call triggers a device-flow state step via the
 * gateway; returns a structured auth-required response. Once the gateway
 * reports the user has authorized (handleToolCall returns null), this backend
 * invokes the onAuthorized callback so the caller (index.ts main loop) can
 * swap the ProxyServer over to an SseProxyBackend. The backend itself does NOT
 * swap — callbacks keep the ownership of the proxy reference in one place.
 */
export class AuthRequiredBackend implements Backend {
	readonly name = "auth-required" as const;
	constructor(
		private readonly gateway: DeviceFlowGateway,
		private readonly onAuthorized?: () => Promise<void>,
	) {}

	/**
	 * The real catalog (bundled at build time), so the agent learns every tool
	 * — and Claude Code loads the always-load ones — before sign-in. Each call
	 * returns the sign-in steps until the user authorizes.
	 */
	async listTools(): Promise<Tool[]> {
		return loadBundledCatalog().tools;
	}

	async callTool(_name: string, _args: Record<string, unknown>): Promise<CallToolResult> {
		const response = await this.gateway.handleToolCall();
		if (response === null) {
			// Credentials just became valid. Fire the authorization callback
			// BEFORE returning success so the caller's backend swap is in place
			// by the time the next tool call arrives.
			if (this.onAuthorized) {
				try {
					await this.onAuthorized();
				} catch (err) {
					// TenantSuspendedError from the post-auth SSE handshake means
					// the tenant was suspended between authorize and swap. Rethrow
					// so the supervisor exits cleanly instead of looping in
					// auth-required mode forever.
					if (err instanceof TenantSuspendedError) throw err;
					// Any other swap failure (SSE start rejected, gateway returned
					// no creds, network blip) must surface as an error to the
					// agent. Returning success would leave the proxy in a zombie
					// state — this backend still active, onAuthorized already
					// fired, every subsequent tool call burning a fresh device
					// flow cycle. isError:true lets the agent see the failure and
					// retry the tool call, which will re-enter the gateway's post-
					// auth branch and attempt the swap again.
					const msg = err instanceof Error ? err.message : String(err);
					process.stderr.write(`Pharaoh: onAuthorized callback failed — ${msg}\n`);
					return {
						content: [
							{
								type: "text",
								text: `Pharaoh: authenticated but backend swap failed — ${msg}. Retry the tool call.`,
							},
						],
						isError: true,
					};
				}
			}
			return {
				content: [
					{
						type: "text",
						// ProxyServer re-runs the call on the new backend; this text
						// only reaches the agent if no backend swap happened.
						text: "Pharaoh: authenticated. Call the tool again.",
					},
				],
				isError: false,
			};
		}
		// The gateway response shape is CallToolResult-compatible (content,
		// isError, _meta) — the MCP SDK accepts it verbatim.
		return response as unknown as CallToolResult;
	}
}

/** Backoff schedule for reconnect attempts (milliseconds); the last step repeats until the stream is back. */
const BACKOFF_MS = [2000, 4000, 8000, 16000, 32000];
// Each request waits only this long; the existing shared supervisor owns retries.
const READINESS_TIMEOUT_MS = 15_000;

/**
 * This message's own POST was answered 410: the server doesn't know the stream (it was
 * replaced by a deploy) and refused the message before running anything. The only failure
 * that proves a call never ran, so the only one after which it may be sent again.
 */
class StreamGoneError extends Error {
	constructor() {
		super(
			"Pharaoh's server no longer knows this connection, so the request did not run (HTTP 410)",
		);
		this.name = "StreamGoneError";
	}
}

/** pharaohFetch for the transport's POSTs, with a 410 answer as a StreamGoneError. */
const postMessage: typeof pharaohFetch = async (input, init) => {
	const response = await pharaohFetch(input, init);
	if (response.status !== 410) return response;
	await response.body?.cancel();
	throw new StreamGoneError();
};

/**
 * Build the SSEClientTransport with Bearer token auth. Injects the
 * Authorization header into both the SSE connection (via custom fetch) and
 * POST requests (via requestInit). Both go over pharaohFetch's hybrid-only TLS.
 */
function createSSETransport(sseUrl: string, token: string): SSEClientTransport {
	const authHeader = `Bearer ${token}`;
	return new SSEClientTransport(new URL(sseUrl), {
		fetch: postMessage,
		eventSourceInit: {
			fetch: (url, init) => {
				const h = new Headers(init.headers as HeadersInit);
				h.set("Authorization", authHeader);
				return pharaohFetch(url, { ...init, headers: h } as RequestInit);
			},
		},
		requestInit: {
			headers: { Authorization: authHeader },
		},
	});
}

/**
 * Real SSE-backed backend. Owns an MCP Client + SSEClientTransport and a
 * reconnect loop. Forwards listTools/callTool to the remote server.
 *
 * Reconnect semantics (preserved verbatim from the old startProxy):
 *   EventSource's built-in auto-reconnect creates ghost sessions on the
 *   server (new auth, new session ID per 3s reconnect). On any non-fatal
 *   error we explicitly close() the transport to kill EventSource, then
 *   let this loop create a fresh transport for the next attempt. Retries
 *   wait 2s, 4s, 8s, 16s, then every 32s until the stream is back: an
 *   outage (a sleeping laptop, a Wi-Fi switch) never ends the process, since
 *   MCP clients don't restart a local server that exits. Only a typed
 *   401/403 leaves the loop.
 */
export class SseProxyBackend implements Backend {
	readonly name = "sse" as const;
	private client: Client | null = null;
	private transport: SSEClientTransport | null = null;
	private stopped = false;

	matchesCredentials(creds: Credentials): boolean {
		return !this.stopped && this.sseUrl === creds.sse_url && this.token === creds.access_token;
	}
	private reconnectPromise: Promise<void> | null = null;
	private readonly clientCapabilities: ClientCapabilities;
	private downstream: DownstreamClient | null = null;
	/** The client whose `connect` has finished; null while connecting or after its transport closed. */
	private connectedClient: Client | null = null;
	/** Stands for the current connection's tool list; see listSource. */
	private listedBy = {};
	private readonly readyWaiters = new Set<() => void>();
	/** Requests awaiting an answer on each client, including one whose stream was replaced. */
	private readonly inFlight = new Map<Client, number>();
	private recoveryError: Error | null = null;
	/** The pending backoff step: when the wall clock says it is over, and a release that ends it now. */
	private backoff: { due: number; release: () => void } | null = null;
	/** Set once a report fails; see reportClient. */
	private reportsOff = false;

	constructor(
		private readonly sseUrl: string,
		private readonly token: string,
		capabilities: ClientCapabilities = {},
	) {
		// The proxy can deliver only this static UI extension. Advertising other
		// capabilities (sampling, elicitation, etc.) would promise unsupported RPCs.
		// The second extension says this package's card has the settings switches: the server
		// answers a package without it in text.
		this.clientCapabilities = supportsApps(capabilities)
			? {
					extensions: {
						"io.modelcontextprotocol/ui": { mimeTypes: [TRACE_MIME_TYPE] },
						"so.pharaoh/settings": {},
					},
				}
			: {};
	}

	identifyClient(downstream: DownstreamClient): void {
		this.downstream = downstream;
		void this.reportClient();
	}

	/**
	 * Tell the connected session which client the proxy serves. Never awaited.
	 * The SDK also hands a failed POST to the transport's onerror, which
	 * reconnects, so after one failure this backend stops reporting: a server
	 * that rejects reports costs one reconnect, not a loop.
	 */
	private async reportClient(): Promise<void> {
		const client = this.connectedClient;
		if (!client || !this.downstream || this.reportsOff) return;
		await client
			.notification({
				method: CLIENT_NOTIFICATION,
				params: { ...this.downstream, tls: pharaohHop(this.sseUrl) },
			})
			.catch((error: unknown) => {
				// ALLOWED-CATCH: telemetry; reportsOff bounds the reconnect a failed POST triggers
				this.reportsOff = true;
				const msg = error instanceof Error ? error.message : String(error);
				process.stderr.write(`Pharaoh: client report not sent, not retrying (${msg})\n`);
			});
	}

	withClientCapabilities(capabilities: ClientCapabilities): Backend {
		const next = new SseProxyBackend(this.sseUrl, this.token, capabilities);
		return JSON.stringify(next.clientCapabilities) === JSON.stringify(this.clientCapabilities)
			? this
			: next;
	}

	async start(): Promise<void> {
		if (this.client) return; // idempotent
		await this.connectOnce();
		// Keep the reconnect loop alive in the background. It resolves on
		// stop(); on typed errors (401/403) it throws.
		this.reconnectPromise = this.runReconnectLoop();
		// Surface typed errors at the top level so the CLI (or future
		// supervisor) can act on them.
		this.reconnectPromise.catch((error: unknown) => {
			this.recoveryError = error instanceof Error ? error : new Error("SSE recovery failed");
			this.wakeWaiters();
		});
	}

	/**
	 * Expose the long-running reconnect loop so a supervisor can await it.
	 * Session C uses this to bubble TokenExpiredError / TenantSuspendedError
	 * up to the same handler that used to wrap `startProxy`.
	 */
	waitForExit(): Promise<void> {
		return this.reconnectPromise ?? Promise.resolve();
	}

	private async connectOnce(): Promise<void> {
		const transport = createSSETransport(this.sseUrl, this.token);
		const client = new Client(
			{ name: "pharaoh-proxy", version: getPackageVersion() },
			{ capabilities: this.clientCapabilities },
		);
		client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
			this.listedBy = {};
		});
		this.transport = transport;
		this.client = client;
		try {
			await client.connect(transport);
		} catch (error) {
			// A failed warm capability handshake must not leave EventSource's
			// automatic retries alive beside the previous backend.
			await client.close().catch(() => {
				process.stderr.write("Pharaoh: failed SSE connection cleanup\n");
			});
			if (this.transport === transport) this.transport = null;
			if (this.client === client) this.client = null;
			// Initial and negotiated connects need the same typed auth recovery
			// as reconnects. Generic failures still surface to the caller.
			if (error instanceof Error) classifySSEError(error);
			throw error;
		}
		// A stop or a newer connect while this one was in flight owns the backend now.
		if (this.stopped || this.client !== client) return;
		this.connectedClient = client;
		this.listedBy = {};
		this.wakeWaiters();
		// Every new upstream session (reconnects too) hears which client this is,
		// without holding up startup or reconnect supervision.
		void this.reportClient();
	}

	/** Wait for the current transport to close, then decide what to do. */
	private waitForClose(): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			if (!this.transport || !this.client) {
				resolve();
				return;
			}
			const sse = this.transport;
			const client = this.client;
			const disconnected = () => {
				if (this.client !== client) return;
				this.connectedClient = null;
				this.wakeWaiters();
			};
			// The client is gone the moment its transport closes or errors,
			// whichever way the loop then leaves (backoff or typed recovery).
			// Preserve the SDK's transport chain so it clears state and rejects
			// interrupted requests. Protocol errors (e.g. a canceled request's late
			// response) must not tear down an otherwise healthy shared connection.
			const onclose = sse.onclose;
			const onerror = sse.onerror;
			sse.onclose = () => {
				onclose?.();
				disconnected();
				resolve();
			};
			sse.onerror = (err) => {
				onerror?.(err);
				disconnected();
				try {
					classifySSEError(err);
				} catch (typed) {
					reject(typed);
				}
				// The server refused this message but may still be answering others on
				// this stream (the old server outlives a deploy). Reconnect beside it;
				// the last of those requests closes it (see request).
				if (err instanceof StreamGoneError && this.inFlight.has(client)) {
					resolve();
					return;
				}
				// Non-fatal — explicitly close the transport to kill
				// EventSource's built-in auto-reconnect. Without this,
				// EventSource reconnects every ~3s, creating ghost sessions
				// on the server (100+ auth successes, zero tool calls
				// completing). close() fires onclose which resolves this
				// promise, handing control back to the backoff loop.
				sse.close().catch(reject);
			};
		});
	}

	/**
	 * Wait out one backoff step. setTimeout's clock stops while the computer
	 * sleeps, so after a wake the step can still have most of its time left:
	 * readyClient releases it once the wall clock says it is over, and stop()
	 * releases it at once.
	 */
	private waitBackoff(delay: number): Promise<void> {
		return new Promise<void>((resolve) => {
			const release = () => {
				clearTimeout(timer);
				if (this.backoff?.release === release) this.backoff = null;
				resolve();
			};
			const timer = setTimeout(release, delay);
			this.backoff = { due: Date.now() + delay, release };
		});
	}

	private async reconnectAfter(attempt: number): Promise<void> {
		const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1];
		process.stderr.write(`Pharaoh: reconnecting in ${delay / 1000}s (attempt ${attempt})...\n`);
		await this.waitBackoff(delay);
		if (this.stopped) return;
		await this.connectOnce();
		process.stderr.write("Pharaoh: reconnected\n");
	}

	private async runReconnectLoop(): Promise<void> {
		process.stderr.write("Pharaoh: connected\n");
		let attempt = 0;
		while (!this.stopped) {
			try {
				await this.waitForClose();
				if (this.stopped) return;
				// Counted once per attempt, here only: a second bump in the catch
				// would skip backoff steps (H3, PR review of #884).
				attempt++;
				await this.reconnectAfter(attempt);
				attempt = 0;
			} catch (err) {
				if (err instanceof TokenExpiredError || err instanceof TenantSuspendedError) {
					throw err;
				}
				// connectOnce() inside reconnectAfter() can throw an SseError with
				// code === 401 / 403 when the stored token is rejected on
				// reconnect (the common mid-session token-expiry shape). Run it
				// through classifySSEError — that helper throws typed errors,
				// which propagate out of the current catch via the enclosing
				// catch's implicit re-throw. The session supervisor sees the
				// typed error and can swap backends instead of treating it as a
				// transient retry. Anything else is an outage: try again.
				if (err instanceof Error) classifySSEError(err);
			}
		}
	}

	private wakeWaiters(): void {
		for (const wake of this.readyWaiters) wake();
	}

	private async readyClient(signal?: AbortSignal): Promise<Client> {
		const deadline = Date.now() + READINESS_TIMEOUT_MS;
		while (true) {
			signal?.throwIfAborted();
			if (this.stopped) throw new Error("Pharaoh connection stopped");
			if (this.recoveryError) throw this.recoveryError;
			// Wall-clock time, checked before the client: a request that outwaited
			// its limit (its timer stops while the computer sleeps) fails instead
			// of going out late.
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error("Pharaoh connection is still recovering");
			if (this.connectedClient) return this.connectedClient;
			if (!this.client && !this.reconnectPromise) throw new Error("SseProxyBackend before start()");
			// A backoff step the computer slept through ends now, so the first call
			// after a wake reconnects. A step still running is left alone: callers
			// never retry faster than the schedule.
			if (this.backoff && Date.now() >= this.backoff.due) this.backoff.release();
			await new Promise<void>((resolve, reject) => {
				const finish = (error?: unknown) => {
					clearTimeout(timer);
					this.readyWaiters.delete(wake);
					signal?.removeEventListener("abort", abort);
					if (error !== undefined) reject(error);
					else resolve();
				};
				const wake = () => finish();
				const abort = () => finish(signal?.reason);
				const timer = setTimeout(
					() => finish(new Error("Pharaoh connection is still recovering")),
					remaining,
				);
				this.readyWaiters.add(wake);
				signal?.addEventListener("abort", abort, { once: true });
			});
		}
	}

	/**
	 * Send one request on the current connection. An interrupted write has an uncertain
	 * outcome, so it is never sent again, with one exception: a 410 to the request's own
	 * POST proves it never ran, and it is sent once more after the reconnect. `send`
	 * holds every check that must pass before each send.
	 */
	private async request<T>(
		signal: AbortSignal | undefined,
		send: (client: Client) => Promise<T>,
	): Promise<T> {
		for (let resent = false; ; resent = true) {
			const client = await this.readyClient(signal);
			this.inFlight.set(client, (this.inFlight.get(client) ?? 0) + 1);
			try {
				return await send(client);
			} catch (error) {
				if (resent || !(error instanceof StreamGoneError)) throw error;
			} finally {
				const left = (this.inFlight.get(client) ?? 1) - 1;
				if (left > 0) this.inFlight.set(client, left);
				else {
					this.inFlight.delete(client);
					// A replaced stream stayed open only for these requests. Closing it must
					// never cost the answer that just arrived.
					if (this.connectedClient !== client) await client.close().catch(() => {});
				}
			}
		}
	}

	async listTools(options?: RequestOptions): Promise<Tool[]> {
		const res = await this.request(options?.signal, (client) =>
			client.listTools(undefined, options),
		);
		return res.tools;
	}

	listSource(): object | undefined {
		return this.connectedClient ? this.listedBy : undefined;
	}

	async callTool(
		name: string,
		args: Record<string, unknown>,
		options?: RequestOptions,
	): Promise<CallToolResult> {
		const { runtime, beforeSend, ...requestOptions } = options ?? {};
		const bound =
			runtime && runtime.server === new URL(this.sseUrl).origin ? runtime.metadata : undefined;
		return this.request(options?.signal, async (client) => {
			const refused = beforeSend?.();
			if (refused) return refused;
			const res = await client.callTool(
				{ name, arguments: args, ...(bound && { _meta: { [RUNTIME_META]: bound } }) },
				undefined,
				requestOptions,
			);
			return res as CallToolResult;
		});
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.connectedClient = null;
		this.backoff?.release();
		this.wakeWaiters();
		if (this.transport) {
			await this.transport.close().catch(() => {});
			this.transport = null;
		}
		if (this.client) {
			await this.client.close().catch(() => {});
			this.client = null;
		}
		// Replaced streams still answering a request.
		for (const client of this.inFlight.keys()) await client.close().catch(() => {});
	}
}

/**
 * Public factory — ProxyServer / Session C build SSE backends via this.
 * Keeps the SseProxyBackend class private so callers can't accidentally
 * depend on its internal reconnect state.
 */
export function createSseBackend(sseUrl: string, token: string): SseProxyBackend {
	return new SseProxyBackend(sseUrl, token);
}
