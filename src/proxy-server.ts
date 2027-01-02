/**
 * ProxyServer — owns the stdio MCP Server and delegates tool calls through a
 * mutable Backend reference. The whole point of this abstraction is that we
 * can swap the backend under a running server without restarting stdio, which
 * means Claude Code never has to reconnect.
 *
 * Two entry points cover the interesting startup shapes:
 *
 * - startInAuthRequiredMode: cold start, no (or expired-refresh) credentials.
 *   Spins up a gateway, wraps it in AuthRequiredBackend, starts the server.
 *   The caller supplies an `onAuthorized` callback that fires from inside the
 *   backend the moment device flow completes — the callback swaps ProxyServer
 *   over to an SseProxyBackend in place.
 *
 * - startInSseMode: happy path — valid credentials are already on disk. Starts
 *   the server directly with an SSE backend.
 *
 * Lifecycle:
 * - `waitForLifetime()` is the single awaitable the main loop blocks on. It
 *   resolves when Claude Code disconnects (stdio transport closed) and rejects
 *   with typed errors when the active backend hits a terminal failure. Backend
 *   swaps happen internally via callbacks; the main loop does NOT re-await.
 */

import { randomBytes } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
	CallToolRequestSchema,
	type CallToolResult,
	type ClientCapabilities,
	type JSONRPCMessage,
	ListToolsRequestSchema,
	type RequestId,
	RootsListChangedNotificationSchema,
	type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { memoryScopeMatches } from "../project-memory/install-scope.mjs";
import { memoryEgressDecision } from "../project-memory/local.mjs";
import { PROJECT_MEMORY_ORIGIN, requestSignal } from "../project-memory/memory-api.mjs";
import {
	type MemoryHookClient,
	memoryDiagnosticsForClient,
	memoryHookStateForClient,
	nativeMemoryClient,
} from "../project-memory/preferences.mjs";
import { ensureMemoryHooks, repairInstalledMemoryRuntimes } from "../project-memory/setup.mjs";
import {
	deriveFeedCohortKey,
	readFeedRegistration,
	readFeedSignInGeneration,
} from "../runtime/feed-identity.mjs";
import {
	feedHash,
	feedLock,
	privateFeedPath,
	readFeedJSON,
	removeFeedFile,
	retryFeedLock,
	writeFeedJSON,
} from "../runtime/feed-io.mjs";
import { createFeedStore } from "../runtime/feed-store.mjs";
import { selectVersion, stagedReleaseVerified } from "../runtime/launcher-v1.mjs";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import {
	recordRunningBuilds,
	recordRuntimeReceipt,
	runtimeRequestMetadata,
} from "../runtime/runtime-client.mjs";
import { RUNTIME_TOOL_NAMES, sanitizeRuntimeResult } from "../runtime/runtime-native.mjs";
import { ensurePrivateDirectory, privatePath } from "../runtime/runtime-storage.mjs";
import {
	AuthRequiredBackend,
	type Backend,
	createSseBackend,
	type DownstreamClient,
} from "./backend.js";
import { loadBundledCatalog } from "./catalog.js";
import { verifiedCodingClients, verifiedRepairLauncher } from "./client-install.js";
import {
	CREDENTIALS_PATH,
	type Credentials,
	firstMemoryIndexHint,
	readCredentials,
} from "./credentials.js";
import { followChat, keepHostedList } from "./desktop-chat.js";
import { createGateway, type DeviceFlowGateway } from "./gateway.js";
import { HandoffConnection, type HandoffHost, reservedHandoff } from "./handoff-tools.js";
import { claudePluginState, instructionStates } from "./install-skills.js";
import type { InstallScope } from "./install-types.js";
import { type LocalBlastRuntime, type LocalDelivery, localRefusal } from "./local/contracts.js";
import { selectBlastRoute } from "./local/dispatch.js";
import { createLocalBlastRuntime } from "./local/runtime.js";
import { handoffHost, localHost, reconcileClaudeStartup } from "./local-host.js";
import { sameSignIn, stillCurrent, watchMemoryHint } from "./memory-hint.js";
import { NATIVE_SHARE_TOOL, type NativeFeedRuntime } from "./native-feed.js";
import { TenantSuspendedError, TokenExpiredError } from "./proxy.js";
import { sameCredentialSnapshot } from "./refresh.js";
import { markedProfileDirectory, resolveLaunchNode, withProtectedProfile } from "./runtime.js";
import { registerTraceResource } from "./trace-resource.js";
import { getPackageVersion, launcherInfo } from "./version.js";

interface MemoryLaunch {
	server: string;
	serverArgv?: string[];
	args: string[];
	entry: string;
	feedClient?: MemoryHookClient;
	feedRegistration?: string;
	scope?: InstallScope;
}

/** Check the actual selected release and the initiating registration before considering a peer. */
function verifiedRepairClients(
	{ server, args, entry, feedClient, feedRegistration, scope }: MemoryLaunch,
	home: string,
	projectRoot: string,
	identified?: MemoryHookClient,
) {
	if (server !== PROJECT_MEMORY_ORIGIN) return [];
	const launcher = verifiedRepairLauncher(home, entry);
	if (!launcher) return [];
	const registration = {
		home,
		scope,
		projectRoot,
		rejectProjectOverrides: true,
		requireWorktreeHooks: true,
		requiredProxy: { server, minimumVersion: launcher.version },
	};
	const command = process.execPath;
	const runningLaunch = { command, args: [launcher.path, ...args] };
	if (!feedClient) {
		if (!identified || feedRegistration || args.some((arg) => arg.startsWith("--feed-"))) return [];
		// Optional feed setup failed. Only the caller's exact managed launch can
		// maintain its existing installation, never its peer's or an absent one.
		return verifiedCodingClients({ ...registration, runningLaunch, requireExactArgs: true }).filter(
			(client) => client === identified,
		);
	}
	if (
		!feedRegistration ||
		readFeedRegistration({ home, client: feedClient }) !== feedRegistration ||
		!verifiedCodingClients({
			...registration,
			runningLaunch,
			requiredFeedRegistration: feedRegistration,
		}).includes(feedClient)
	)
		return [];
	// Local registrations have distinct feed identities but must share the exact scoped launch.
	const common = args.filter((_, i) => !args[i - (i % 2)].startsWith("--feed-"));
	const clients = verifiedCodingClients({
		...registration,
		runningLaunch: { command, args: [launcher.path, ...common] },
	});
	return clients.includes(feedClient) ? clients : [];
}

/** Snapshot the native scope before the check. A late denial cannot revoke a newer grant. */
function repairDenial(
	{ feedClient: client, feedRegistration: registration, server, serverArgv }: MemoryLaunch,
	home: string,
	checkout: string | undefined,
	deadline: number,
) {
	if (!client || !registration || !checkout) return;
	const signIn = readFeedSignInGeneration({ home });
	if (!signIn) return;
	const cohort = deriveFeedCohortKey({
		client,
		registration,
		server,
		serverArgv,
		signIn,
		checkout,
	});
	if (!cohort) return;
	const store = createFeedStore({ home });
	const expectedRevision = store.readScopeRevision({ cohort });
	if (!expectedRevision) throw new Error("Native feed scope unavailable during repair.");
	// The store retries synchronously. Yield between attempts so that a hook
	// releasing the lock on this event loop can finish, too. Like feed maintenance,
	// never clear a revision other than the one sent for verification.
	return async (current: () => boolean) => {
		for (let attempt = 0; attempt <= 10; attempt++) {
			if (!current() || readFeedSignInGeneration({ home }) !== signIn) return;
			if (store.clearFeedScope({ cohort, expectedRevision })) return;
			if (attempt === 10 || performance.now() + 5 >= deadline) return;
			await delay(5);
			const revision = store.readScopeRevision({ cohort });
			if (revision && revision !== expectedRevision) return;
		}
	};
}

/** Check live access without publishing any grant. Definitive denials also retire native context. */
async function repairFeedAccess(
	credentials: Credentials,
	repo: string,
	deadline: number,
	scope: {
		launch: MemoryLaunch;
		home: string;
		projectRoot?: string;
		current: () => boolean;
		signal?: AbortSignal;
	},
): Promise<boolean | "map-only"> {
	const revoke = repairDenial(scope.launch, scope.home, scope.projectRoot, deadline);
	if (!scope.current()) return false;
	const timeout = Math.floor(deadline - performance.now());
	if (timeout < 1) return false;
	const response = await pharaohFetch(`${PROJECT_MEMORY_ORIGIN}/api/local/v1/feed-access`, {
		method: "POST",
		redirect: "error",
		cache: "no-store",
		headers: {
			Authorization: `Bearer ${credentials.access_token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ version: 1, repoSlug: repo }),
		signal: requestSignal(timeout, scope.signal),
	});
	if (response.status !== 200 || !response.body) {
		void response.body?.cancel().catch(() => {});
		if ([401, 402, 403, 409, 410].includes(response.status)) await revoke?.(scope.current);
		return response.status === 402 ? "map-only" : false;
	}
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	for await (const part of response.body) {
		bytes += part.byteLength;
		if (bytes > 4096) return false;
		chunks.push(part);
	}
	const proof = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	return (
		Object.keys(proof).sort().join() === "accessEpoch,githubUserId,repoSlug,tenantId,version" &&
		proof.version === 1 &&
		Number.isSafeInteger(proof.githubUserId) &&
		proof.githubUserId > 0 &&
		typeof proof.tenantId === "string" &&
		proof.tenantId.length > 0 &&
		proof.tenantId.length <= 128 &&
		typeof proof.repoSlug === "string" &&
		proof.repoSlug.toLowerCase() === repo.toLowerCase() &&
		Number.isSafeInteger(proof.accessEpoch) &&
		proof.accessEpoch > 0
	);
}

/** Only a verified repair can ask the prompt to wait. Each proxy retires just its own entry. */
function signalRepair(
	home: string,
	root: string,
	repo: string,
	creds: Credentials,
	deadline: number,
) {
	const version = launcherInfo()?.version;
	if (!version || performance.now() >= deadline) return;
	const parent = join(home, ".pharaoh");
	const directory = join(parent, "project-memory-client");
	const key = [root, repo.toLowerCase(), version, creds.access_token, creds.project_memory];
	if (creds.project_memory_index) key.push(creds.project_memory_index.generation);
	const prefix = `repair-${feedHash(JSON.stringify(key))}`;
	const name = `${prefix}.json`;
	const path = join(directory, name);
	const lock = `${name}.lock`;
	const generation = randomBytes(32).toString("hex");
	const expiresAt = Date.now() + Math.floor(deadline - performance.now());
	const owner = { generation, pid: process.pid, expiresAt };
	const marker = (id: string) => `${prefix}.${id}.json`;
	const file = join(directory, marker(generation));
	const same = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
	let rootStat: Stats | undefined;
	let owned: Stats | undefined;
	const checkDirectory = () => {
		privatePath(parent, true);
		const current = privatePath(directory, true);
		if (rootStat && !same(rootStat, current)) throw new Error("Memory directory changed.");
		rootStat = current;
	};
	const removeMarker = (target: string, expected: Stats) => {
		checkDirectory();
		const current = privateFeedPath(target, false, true);
		if (current && same(expected, current) && expected.ctimeMs === current.ctimeMs)
			removeFeedFile(target);
	};
	// Only registration and best-effort pruning share a lock. A stale index alone cannot delay a prompt.
	const updateIndex = (register: boolean) => {
		checkDirectory();
		const saved = readFeedJSON(path, 4096);
		if (!register && (!Array.isArray(saved) || !saved.includes(generation))) return;
		const ids = Array.isArray(saved) && saved.length <= 32 ? saved : [];
		const now = Date.now();
		const remaining = ids.filter((id) => {
			if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) return false;
			const target = join(directory, marker(id));
			const stat = lstatSync(target, { throwIfNoEntry: false });
			if (!stat?.isFile()) return false;
			const entry = readFeedJSON(target, 256) as typeof owner | null;
			if (entry?.generation !== id || !Number.isSafeInteger(entry.expiresAt)) return false;
			if (entry.expiresAt > now) return entry.expiresAt <= now + 3000;
			removeMarker(target, stat);
			return false;
		});
		checkDirectory();
		if (register && remaining.length < 32 && performance.now() < deadline) {
			if (lstatSync(file, { throwIfNoEntry: false })) return;
			writeFeedJSON(directory, marker(generation), owner, 256);
			owned = privatePath(file);
			remaining.push(generation);
		}
		if (remaining.length) writeFeedJSON(directory, name, remaining, 4096);
		else removeFeedFile(path);
	};
	const retire = () => {
		if (!owned) return;
		try {
			removeMarker(file, owned);
			feedLock(directory, () => updateIndex(false), lock);
		} catch {
			// ALLOWED-CATCH: a revoked or expired marker no longer needs cleanup.
		}
	};
	try {
		checkDirectory();
		retryFeedLock(directory, () => updateIndex(true), lock, Date.now);
		return retire;
	} catch {
		// ALLOWED-CATCH: optional signaling cannot prevent the verified repair.
		retire();
	}
}

/** What the second try gets. Nothing waits for it. */
const SECOND_TRY_MS = 20_000;
const REPAIR_TIMED_OUT =
	"Pharaoh ran out of time to update its hooks. It tries again when your next session starts.";

/** One operation per proxy. Superseded requests can neither commit nor permit fresh enrollment. */
export function managedMemoryRepair(launch: MemoryLaunch) {
	const { scope, feedClient } = launch;
	const home = homedir();
	const packageRoot = new URL("../", pathToFileURL(launch.entry));
	const path = join(home, ".pharaoh", "credentials.json");
	let generation = 0;
	let closed = false;
	let credentials: Credentials | null = null;
	let identified: MemoryHookClient | undefined;
	let canEnroll: ((client: string, root?: string) => boolean) | undefined;
	let endSignal: (() => void) | undefined;
	let late = false;
	let secondTry: AbortController | undefined;
	const clearSignal = () => {
		endSignal?.();
		endSignal = undefined;
	};
	/** For the next answered tool call. The first repair runs before the proxy that carries them. */
	const notices: string[] = [];
	let timeoutNoticed = false;
	return {
		notices,
		get credentials() {
			return credentials;
		},
		get options() {
			const launcher = launcherInfo();
			const codexLaunch =
				feedClient === "codex" && scope?.kind !== "local" && launcher
					? {
							node: resolveLaunchNode(),
							launcher: launcher.path,
							entry: launch.entry,
							selectVersion,
							stagedReleaseVerified,
							registered: () => canEnroll?.("codex") === true,
						}
					: undefined;
			return { scope, home, packageRoot, codexLaunch };
		},
		identify(client: MemoryHookClient, installing?: Promise<void>) {
			if (closed || feedClient || identified) return;
			identified = client;
			if (credentials) return this.run(credentials, installing);
		},
		canEnroll: (client: string, root?: string) => canEnroll?.(client, root) === true,
		close() {
			closed = true;
			canEnroll = undefined;
			clearSignal();
			secondTry?.abort();
		},
		/** One more try for a repair that ran out of time, in the background with a longer limit. */
		tryAgain(installing?: Promise<void>) {
			if (!closed && late) return this.run(credentials, installing, new AbortController());
		},
		async run(next: Credentials | null, installing?: Promise<void>, background?: AbortController) {
			if (closed) return false;
			const operation = ++generation;
			late = false;
			secondTry?.abort();
			secondTry = background;
			credentials = next;
			canEnroll = undefined;
			clearSignal();
			if (!next?.access_token) return false;
			if (!feedClient && !identified) return true; // Wait for the MCP client identity.
			// A peer can replace eligibility without changing either token or the inline hint.
			const savedCredentials = () => {
				if (closed || operation !== generation) return null;
				const saved = readCredentials(path);
				return saved && stillCurrent(saved, next) && Date.parse(saved.expires_at) > Date.now()
					? saved
					: null;
			};
			const current = () => savedCredentials() !== null;
			try {
				// An update on trial may still hand back to the version before it, which must be able
				// to read this setup. So nothing here may be what the first answer waits for.
				const answered = launcherInfo()?.answered;
				if (answered) {
					await answered;
					if (!current()) return false;
				}
				if (installing) {
					await installing;
					if (!current()) return false;
				}
				let projectRoot: string | undefined;
				const absent = await repairInstalledMemoryRuntimes(next, {
					scope,
					home,
					packageRoot,
					savedCredentials,
					current,
					onlyClient: identified,
					verifiedClients(root) {
						projectRoot = root;
						return verifiedRepairClients(launch, home, root, identified);
					},
					...(background && { limit: SECOND_TRY_MS, signal: background.signal }),
					starting(repo, deadline) {
						// A prompt waits for the first try only.
						if (!background && projectRoot && current())
							endSignal = signalRepair(home, projectRoot, repo, next, deadline);
					},
					feedAccess: (repo, deadline) =>
						repairFeedAccess(next, repo, deadline, {
							launch,
							home,
							projectRoot,
							current,
							signal: background?.signal,
						}),
					ended(how) {
						if (!current()) return;
						const unseen = notices.indexOf(REPAIR_TIMED_OUT);
						if (how === "done") {
							// The hooks are up to date, so a line nobody has seen yet goes.
							if (unseen >= 0) notices.splice(unseen, 1);
						} else if (!background) late = true;
						else if (!timeoutNoticed) {
							timeoutNoticed = true;
							notices.push(REPAIR_TIMED_OUT);
							process.stderr.write(`${REPAIR_TIMED_OUT}\n`);
						}
					},
				});
				if (!current()) return false;
				if (!feedClient) return true;
				canEnroll = (client, root) =>
					client === feedClient &&
					absent.includes(client) &&
					!!projectRoot &&
					(root === undefined || root === projectRoot) &&
					verifiedRepairClients(launch, home, projectRoot).includes(client) &&
					current();
				return true;
			} catch {
				// ALLOWED-CATCH: a failed optional repair leaves local hooks alone and hosted MCP available.
				return false;
			} finally {
				if (operation === generation) clearSignal();
			}
		},
	};
}

type MemoryRepair = ReturnType<typeof managedMemoryRepair>;
type InstallSkills = (current: () => boolean) => Promise<void>;

const MEMORY_OPERATIONS = new Map<string, "recall" | "expand" | "capture" | "feedback">([
	["pharaoh_memory_recall", "recall"],
	["pharaoh_memory_expand", "expand"],
	["pharaoh_memory_capture", "capture"],
	["pharaoh_memory_feedback", "feedback"],
]);
const MEMORY_PROTECTED: CallToolResult = {
	isError: true,
	content: [
		{
			type: "text",
			text: "Pharaoh withheld this automatic project memory request to protect saved-worktree details.",
		},
	],
};
const WORKTREE_STORAGE = { ensurePrivateDirectory, privatePath };
const LOCAL_READINESS: Tool = {
	name: "pharaoh_local_worktree_status",
	_meta: { "anthropic/alwaysLoad": true },
	annotations: { readOnlyHint: true },
	description:
		"Verify the active local worktree connection using only the opaque challenge from the current Pharaoh hook. Returns whether saved files are available before you submit a caller or blast-radius selector.",
	inputSchema: {
		type: "object",
		properties: { challenge: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } },
		required: ["challenge"],
		additionalProperties: false,
	},
};
/**
 * The same tool for Claude Code, where it also takes the lookup. Claude's desktop app passes its own
 * copy of Pharaoh into a Code chat, and that copy answers every tool both list, get_blast_radius too.
 */
const CLAUDE_READINESS: Tool = {
	...LOCAL_READINESS,
	description:
		"Check the local worktree connection, or read saved files to find what calls a function, file or module. The check takes only the challenge from the current Pharaoh hook and returns whether saved files are available, plus a local_context. The lookup takes that local_context with repo, entity and entity_type, analyzes the checkout's saved source files on this computer, unpushed edits included, and returns the callers' file paths and names. Never send challenge with a lookup.",
	inputSchema: {
		type: "object",
		properties: {
			challenge: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
			local_context: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" },
			repo: { type: "string" },
			entity: {
				type: "string",
				description: "file:qualifiedName (e.g. src/auth.ts:Auth.check), file path or module name",
			},
			entity_type: { enum: ["function", "file", "module"], type: "string" },
			depth: { type: "integer", minimum: 1, maximum: 5 },
			format: { enum: ["text", "rows"], type: "string" },
			calls_only: { type: "boolean" },
			scope: { enum: ["local"], type: "string" },
		},
		additionalProperties: false,
	},
};

function writeLocalStdioReply(output: Writable, message: JSONRPCMessage): Promise<void> {
	return new Promise((resolve, reject) => {
		output.write(serializeMessage(message), (error) => (error ? reject(error) : resolve()));
	});
}

function withoutMemoryFeedback(result: CallToolResult): CallToolResult {
	const content = result.content.map((block) => {
		if (block.type !== "text") return block;
		try {
			const packet = JSON.parse(block.text);
			if (!packet || typeof packet !== "object" || !Object.hasOwn(packet, "feedbackRequest"))
				return block;
			delete packet.feedbackRequest;
			return { ...block, text: JSON.stringify(packet) };
		} catch {
			return block;
		}
	});
	if (!result._meta) return { ...result, content };
	const { feedbackRequest: _feedbackRequest, ...metadata } = result._meta;
	return { ...result, content, _meta: metadata };
}

/** Whether this sign-in has a repo with project memory, the condition the prompt hook also uses. */
function hasMemoryHint(signIn: Credentials): boolean {
	return !!signIn.project_memory?.length || !!firstMemoryIndexHint(CREDENTIALS_PATH, signIn);
}

const deferredBackends = new WeakSet<Backend>();
// Native clients can abandon discovery after 30s and keep an empty tool picker.
const CATALOG_DISCOVERY_MS = 5_000;
const CATALOG_REFRESH_MS = 90_000;
/** How long calls still running may take to answer once the client has closed our stdin. */
const CLIENT_GONE_GRACE_MS = 60_000;

/** Only a hosted operation starts SSE; its availability cannot block local dispatch. */
function deferHostedBackend(backend: Backend): Backend {
	if (backend.name !== "sse" || deferredBackends.has(backend)) return backend;
	let started: Promise<void> | undefined;
	let stopped = false;
	let finish!: () => void;
	let fail!: (error: unknown) => void;
	const exit = new Promise<void>((resolve, reject) => {
		finish = resolve;
		fail = reject;
	});
	// The supervisor attaches when stdio is ready.
	void exit.catch(() => {});

	const ensureStarted = () => {
		if (stopped) return Promise.reject(new Error("Hosted connection has closed"));
		started ??= Promise.resolve()
			.then(() => backend.start?.())
			.then(
				() => {
					if (stopped) return backend.stop?.();
					const lifetime = backend.waitForExit?.();
					if (lifetime) void lifetime.then(finish, fail);
				},
				(error: unknown) => {
					started = undefined;
					if (error instanceof TokenExpiredError || error instanceof TenantSuspendedError)
						fail(error);
					throw error;
				},
			);
		return started;
	};

	const deferred: Backend = {
		name: "sse",
		matchesCredentials: (credentials) =>
			!stopped && backend.matchesCredentials?.(credentials) === true,
		listSource: () => (stopped ? undefined : backend.listSource?.()),
		async listTools(options) {
			try {
				await ensureStarted();
				options?.signal?.throwIfAborted();
				return await backend.listTools(options);
			} catch {
				options?.signal?.throwIfAborted();
				return loadBundledCatalog().tools;
			}
		},
		async callTool(name, args, options) {
			await ensureStarted();
			options?.signal?.throwIfAborted();
			return backend.callTool(name, args, options);
		},
		identifyClient: (client) => backend.identifyClient?.(client),
		withClientCapabilities(capabilities) {
			const next = backend.withClientCapabilities?.(capabilities) ?? backend;
			return next === backend ? deferred : deferHostedBackend(next);
		},
		waitForExit: () => exit,
		async stop() {
			stopped = true;
			try {
				await backend.stop?.();
			} finally {
				finish();
			}
		},
	};
	deferredBackends.add(deferred);
	return deferred;
}

/** Bound the entire request, including a shared handshake which outlives its callers. */
async function listWithinDeadline(
	list: (signal: AbortSignal) => Promise<Tool[]>,
	caller: AbortSignal,
	budget: number,
): Promise<Tool[] | undefined> {
	caller.throwIfAborted();
	const controller = new AbortController();
	const timeout = new Error("Catalog discovery deadline");
	const cancel = () => controller.abort(caller.reason);
	let rejectWait!: (reason: unknown) => void;
	const interrupted = new Promise<never>((_, reject) => {
		rejectWait = reject;
	});
	const interrupt = () => rejectWait(controller.signal.reason);
	controller.signal.addEventListener("abort", interrupt, { once: true });
	caller.addEventListener("abort", cancel, { once: true });
	const timer = setTimeout(() => controller.abort(timeout), budget);
	try {
		return await Promise.race([list(controller.signal), interrupted]);
	} catch (error) {
		caller.throwIfAborted();
		if (controller.signal.reason === timeout) return undefined;
		throw error;
	} finally {
		clearTimeout(timer);
		caller.removeEventListener("abort", cancel);
		controller.signal.removeEventListener("abort", interrupt);
	}
}

/** Own the bounded discovery and single recovery attempt for the current hosted backend. */
function createCatalogDiscovery(
	list: (signal: AbortSignal) => Promise<Tool[]>,
	notify: () => Promise<void>,
	hasMemory: () => boolean,
) {
	let generation = 0;
	let sequence = 0;
	let first = true;
	let refresh: AbortController | undefined;
	let recovered: { tools: Tool[]; id: number; expires: number } | undefined;

	async function discoverTools(signal: AbortSignal, localFirst: boolean): Promise<Tool[]> {
		signal.throwIfAborted();
		const handoff = recovered;
		recovered = undefined;
		if (handoff && handoff.expires > Date.now()) {
			process.stderr.write(
				`Pharaoh: catalog ${handoff.id} relist returned recovered live tools.\n`,
			);
			return handoff.tools;
		}

		const owner = generation;
		// The bundled schema already accepts a local claim. A feed relist
		// during recovery must not start another foreground hosted request.
		const immediate = localFirst && (first || refresh !== undefined);
		first = false;
		const tools = immediate
			? undefined
			: await listWithinDeadline(list, signal, CATALOG_DISCOVERY_MS);
		signal.throwIfAborted();
		const { tools: bundled, memoryTools } = loadBundledCatalog();
		if (tools && tools !== bundled) return tools;
		if (!refresh && !recovered && owner === generation) {
			const id = ++sequence;
			process.stderr.write(
				`Pharaoh: catalog ${id} returned bundled tools while the hosted list was unavailable.\n`,
			);
			void refreshCatalog(id);
		}
		// Codex reads the list once and ignores the notice that follows, so the stand-in needs the
		// memory tools its prompt hook names.
		return hasMemory() ? [...bundled, ...memoryTools] : bundled;
	}

	async function refreshCatalog(id: number): Promise<void> {
		const controller = new AbortController();
		refresh = controller;
		try {
			// Give the SDK a chance to send the bundled response before notifying it.
			await new Promise<void>((resolve) => setImmediate(resolve));
			const tools = await listWithinDeadline(
				async (signal) => {
					let backoff = 1000;
					for (;;) {
						signal.throwIfAborted();
						try {
							const result = await list(signal);
							if (result !== loadBundledCatalog().tools) return result;
						} catch (error) {
							signal.throwIfAborted();
							if (error instanceof TokenExpiredError || error instanceof TenantSuspendedError)
								throw error;
						}
						if (backoff === 1000)
							process.stderr.write(
								`Pharaoh: catalog ${id} refresh is retrying hosted discovery.\n`,
							);
						await delay(backoff, undefined, { signal });
						backoff = Math.min(backoff * 2, 15_000);
					}
				},
				controller.signal,
				CATALOG_REFRESH_MS,
			);
			if (controller.signal.aborted) return;
			if (!tools) {
				process.stderr.write(`Pharaoh: catalog ${id} refresh deadline elapsed.\n`);
				return;
			}
			// The client's relist may have the same slow upstream. Hand it these exact schemas once.
			recovered = { tools, id, expires: Date.now() + CATALOG_REFRESH_MS };
			try {
				await notify();
				if (!controller.signal.aborted)
					process.stderr.write(
						`Pharaoh: catalog ${id} recovered live tools and requested a relist.\n`,
					);
			} catch {
				if (!controller.signal.aborted)
					process.stderr.write(
						`Pharaoh: catalog ${id} could not notify the client of live tools.\n`,
					);
			}
		} catch {
			if (!controller.signal.aborted)
				process.stderr.write(`Pharaoh: catalog ${id} could not refresh the hosted list.\n`);
		} finally {
			if (refresh === controller) refresh = undefined;
		}
	}

	return {
		discoverTools,
		reset() {
			generation++;
			first = true;
			recovered = undefined;
			refresh?.abort();
			refresh = undefined;
		},
	};
}

/**
 * Stdio MCP server with a swappable backend. The Server instance is
 * long-lived across backend swaps; only the Backend reference moves.
 */
export class ProxyServer {
	private server: Server;
	private transport: Transport | null = null;
	private backend: Backend;
	private started = false;
	private stopping = false;
	private clientCapabilities: ClientCapabilities = {};
	private clientInitialized = false;
	private downstream: DownstreamClient | null = null;
	/** The backend sign-in whose memory hint decides startup hooks. */
	private memoryCredentials: Credentials | null = null;
	private stopMemoryChecks?: () => void;
	private repairing?: Promise<boolean>;
	private installing?: Promise<void>;
	private installSettled = false;
	private secondTry?: Promise<boolean>;
	private installDue = false;
	private idleInstall?: ReturnType<typeof setTimeout>;
	private startupRequests = new Set<RequestId>();
	private feedConnected = false;
	private listedWithoutFeed = false;
	private pendingSignIn?: Credentials;
	/** Lines for the user about their hooks, carried by the next answered tool call. */
	private readonly memoryNotice: string[];
	private memoryMigrationNoticed = false;
	private capabilityUpdate: Promise<void> = Promise.resolve();
	private readonly hostedList = keepHostedList(() => {
		if (!this.localBlast?.besideAppCopy?.()) return;
		const [connection, signIn] = [this.backend.listSource?.(), this.localBlast.signIn?.()];
		return connection && signIn ? { connection, signIn } : undefined;
	});
	private readonly catalogDiscovery = createCatalogDiscovery(
		async (signal) => {
			await this.capabilityUpdate;
			signal.throwIfAborted();
			return this.hostedList.list(() => this.backend.listTools({ signal }));
		},
		() => this.server.sendToolListChanged(),
		() => {
			const signIn = this.memoryCredentials ?? this.startup?.credentials;
			return !!signIn && hasMemoryHint(signIn);
		},
	);
	private localDeliveries = new Map<RequestId, { settle: LocalDelivery; detach: () => void }>();
	private deliverySettlements = new Set<Promise<void>>();
	private transportClosed: Promise<void>;
	private transportClosedResolve!: () => void;
	private readonly deferHosted: boolean;
	private readonly handoff: HandoffConnection;
	/** The latest roots request, shared by local scope and the feed; a newer one aborts it. */
	private clientRoots?: AbortController;
	private unfollowChat?: () => void;

	constructor(
		initialBackend: Backend,
		private readonly requestTimeout?: number,
		private readonly localBlast?: LocalBlastRuntime,
		private readonly installScope?: InstallScope,
		private readonly managedHookClients?: () => readonly string[],
		private readonly nativeFeed?: NativeFeedRuntime,
		private readonly designServer = "https://mcp.pharaoh.so",
		private readonly memoryRepair?: MemoryRepair,
		handoff?: HandoffHost,
		credentials?: Credentials,
		private readonly startup?: { credentials: Credentials; install: InstallSkills },
	) {
		this.deferHosted =
			localBlast?.invocation.kind === "checkout" || localBlast?.canDeferHostedStartup?.() === true;
		this.backend = this.deferHosted ? deferHostedBackend(initialBackend) : initialBackend;
		this.memoryNotice = memoryRepair?.notices ?? [];
		this.server = new Server(
			{ name: "pharaoh-proxy", version: getPackageVersion() },
			{
				// tools.listChanged is required for sendToolListChanged() not
				// to throw; the SDK's assertNotificationCapability gates it.
				capabilities: { tools: { listChanged: true } },
				// Same instructions the remote server sends. initialize happens
				// before any backend is connected, so they come from the bundle.
				instructions: loadBundledCatalog().instructions,
			},
		);
		this.transportClosed = new Promise<void>((resolve) => {
			this.transportClosedResolve = resolve;
		});
		this.handoff = new HandoffConnection(this.server, () => this.backend, handoff, credentials);
		// One handler per method: this replaces HandoffConnection's own and keeps its effect.
		this.server.setNotificationHandler(RootsListChangedNotificationSchema, () => {
			this.handoff.rootsChanged();
			this.followRoots();
		});
		this.registerHandlers();
		registerTraceResource(this.server, () => this.handoff.available());
		this.server.oninitialized = () => {
			if (this.clientInitialized || this.stopping) return;
			this.clientInitialized = true;
			if (this.memoryRepair) this.memoryCredentials = this.memoryRepair.credentials;
			const info = this.server.getClientVersion();
			this.ensureHooks(info);
			this.labelRunningBuilds(info);
			if (!this.startup && this.managedHookClients)
				this.nativeFeed?.refreshHooks(info, this.managedHookClients, this.installScope);
			const downstream: DownstreamClient = {
				client: { name: info?.name, version: info?.version },
				plugin: claudePluginState(),
				memoryHooks: memoryHookStateForClient(info, { scope: this.installScope }),
				instructions: instructionStates(info?.name),
			};
			this.downstream = downstream;
			if (this.transport instanceof StdioServerTransport) {
				this.localBlast?.connect?.(info?.name);
				this.connectFeed();
				this.followRoots();
				const chat = this.localBlast?.besideAppCopy?.();
				if (chat) this.unfollowChat = followChat(chat, () => this.listAgain());
			}
			this.retryLateRepair();
			this.clientCapabilities = this.server.getClientCapabilities() ?? {};
			const next = this.backend.withClientCapabilities?.(this.clientCapabilities) ?? this.backend;
			// Only the backend that serves this client is told about it: a warm
			// session replaced below never takes a tool call. setBackend names the
			// client to its replacement once that has started.
			if (next === this.backend) {
				this.backend.identifyClient?.(downstream);
				return;
			}
			// Warm startup happens before the frontend initializes. Replace that
			// conservative connection only when real UI support is negotiated.
			this.capabilityUpdate = this.replaceBackend(next, true).catch((error) => {
				if (error instanceof TokenExpiredError || error instanceof TenantSuspendedError)
					throw error;
				// UI negotiation is optional: keep the already-started plain-text
				// backend healthy when its replacement hits a transient failure.
				this.backend.identifyClient?.(downstream);
				process.stderr.write(
					"Pharaoh: compact UI negotiation unavailable; continuing with text responses.\n",
				);
			});
			this.capabilityUpdate.catch(() => {
				// Tool handlers and waitForLifetime consume this error, including
				// typed auth failures that must reach the existing recovery loop.
			});
			this.backendSwappedSignal();
		};
	}

	/** The app's copy of Pharaoh may have replaced this chat's tools: have the client merge both. */
	private listAgain(): void {
		if (this.localBlast?.canCheckReadiness?.() === false) {
			this.localBlast.lookAgain?.();
			if (this.localBlast.canCheckReadiness()) this.followRoots();
		}
		this.hostedList.noticed();
		void this.server.sendToolListChanged().catch(() => {
			// ALLOWED-CATCH: the client can close before this notice.
		});
	}

	/**
	 * Ask the client which folders this session works in, without waiting. The answer binds local
	 * scope only inside a later readiness, memory or local call (LocalBlastRuntime.settle); there,
	 * no roots, a failed request or the 2 s timeout leave the start folder.
	 */
	private followRoots(): void {
		if (this.stopping || !(this.transport instanceof StdioServerTransport)) return;
		const local = this.localBlast?.followsRoots?.() ? this.localBlast : undefined;
		const feed = this.nativeFeed?.followsRoots === true;
		if (!local?.useRoots && !feed) return;
		const roots = this.requestClientRoots();
		if (roots) local?.useRoots?.(roots);
		if (feed) this.followFeedRoots(roots);
	}

	/** The roots' URIs, or nothing when the client can't list them; no request without support. */
	private requestClientRoots(): Promise<string[] | undefined> | undefined {
		if (!this.server.getClientCapabilities()?.roots) return undefined;
		this.clientRoots?.abort();
		const controller = new AbortController();
		this.clientRoots = controller;
		return this.server.listRoots(undefined, { signal: controller.signal, timeout: 2_000 }).then(
			({ roots }) => roots.map(({ uri }) => uri),
			// ALLOWED-CATCH: each caller decides what a client that can't list its roots means.
			() => undefined,
		);
	}

	/**
	 * Register the feed where the session's hooks look for it. Only a client without roots uses the
	 * start folder: a wrong folder would send one session's notices to another, so an unanswered
	 * request leaves no registration and the next heartbeat asks again.
	 */
	private followFeedRoots(answer: Promise<string[] | undefined> | undefined): void {
		const feed = this.nativeFeed;
		if (!feed) return;
		if (!answer) {
			feed.followCheckout("launch");
			return;
		}
		feed.followCheckout(null);
		const request = this.clientRoots;
		void answer.then((uris) => {
			// A newer request answers for this session now.
			if (this.stopping || request !== this.clientRoots) return;
			if (uris) feed.followCheckout(uris);
			else feed.followCheckout(null, () => this.followFeedRoots(this.requestClientRoots()));
			this.announceFeed();
		});
	}

	/** The client's one verified checkout root, when it shares its roots (rootCheckoutDirectory). */
	private async clientRootCheckout(signal: AbortSignal): Promise<string | undefined> {
		if (!this.clientCapabilities.roots) return undefined;
		try {
			const { roots } = await this.server.listRoots(undefined, { signal, timeout: 2_000 });
			const [{ rootCheckoutDirectory }, { installedLocalAnalyzer }] = await Promise.all([
				import("./design-evaluate.js"),
				import("./local/worker-host.js"),
			]);
			const reader = installedLocalAnalyzer()?.reader;
			return reader
				? rootCheckoutDirectory(
						roots.map((root) => root.uri),
						reader,
					)
				: undefined;
		} catch {
			signal.throwIfAborted();
			// ALLOWED-CATCH: a client that can't list its roots leaves the explicit or process directory.
			return undefined;
		}
	}

	/**
	 * Wire up list/call handlers. Each handler reads this.backend fresh at
	 * dispatch time — do NOT hoist the reference into a local, or setBackend()
	 * won't take effect for subsequent calls. This is the core property that
	 * makes mutable-backend swaps safe.
	 */
	private registerHandlers(): void {
		this.server.setRequestHandler(ListToolsRequestSchema, async (_req, extra) => {
			extra.signal.throwIfAborted();
			this.trackStartupReply(extra.requestId, extra.signal);
			const catalog =
				this.backend.name === "auth-required"
					? await this.backend.listTools({ signal: extra.signal })
					: await this.catalogDiscovery.discoverTools(
							extra.signal,
							!!this.startup &&
								nativeMemoryClient(this.downstream?.client) === "codex" &&
								this.localBlast?.canCheckReadiness?.() === true,
						);
			// Only the installed transport can read a checkout. Drop any legacy hosted placeholder.
			const tools = catalog.filter(
				(tool) => tool.name !== "design_context" && !reservedHandoff(tool.name),
			);
			const { DESIGN_CONTEXT_TOOL, localDesignCheckout } = await import("./design-evaluate.js");
			try {
				const { checkout } = localDesignCheckout();
				if (this.installScope?.kind !== "local" || this.installScope.root === checkout.root)
					tools.push(DESIGN_CONTEXT_TOOL);
			} catch {
				// ALLOWED-CATCH: absence of a verified checkout removes this optional local capability.
			}
			if (this.nativeFeed?.available()) tools.push(NATIVE_SHARE_TOOL);
			else if (this.startup ? this.nativeFeed : this.nativeFeed?.followsRoots)
				this.listedWithoutFeed = true;
			tools.push(...(await this.handoff.tools(extra.signal)));
			return {
				tools: this.localBlast?.canCheckReadiness?.()
					? [
							...tools,
							nativeMemoryClient(this.downstream?.client) === "claude-code"
								? CLAUDE_READINESS
								: LOCAL_READINESS,
						]
					: tools,
			};
		});
		this.server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
			extra.signal.throwIfAborted();
			this.trackStartupReply(extra.requestId, extra.signal);
			const { name } = req.params;
			let args = req.params.arguments ?? {};
			// Never submit private operations to hosted handlers or their sign-in replay.
			if (reservedHandoff(name) || Object.hasOwn(args, "handoff"))
				return this.handoff.call(name, args, extra.signal, req.params._meta?.threadId);
			if (name === "design_context") {
				const { agentDesignContext, localDesignCheckout, readDesignContext } = await import(
					"./design-evaluate.js"
				);
				const { safeDesignError } = await import("./design-cli.js");
				try {
					if (
						typeof args.target !== "string" ||
						(args.search !== undefined && typeof args.search !== "string") ||
						(args.knownVision !== undefined &&
							(typeof args.knownVision !== "string" || !/^[a-f0-9]{64}$/.test(args.knownVision))) ||
						Object.keys(args).some((key) => !["target", "search", "knownVision"].includes(key))
					)
						return localRefusal("invalid_local_request");
					// The client's one checkout root, else this process's directory: a desktop worktree
					// session starts this server in the main checkout but lists the worktree as its root (QA F1).
					const directory = (await this.clientRootCheckout(extra.signal)) ?? process.cwd();
					const { checkout, analyzer } = localDesignCheckout(directory);
					if (this.installScope?.kind === "local" && this.installScope.root !== checkout.root)
						return localRefusal("unverified_worktree");
					const context = await readDesignContext(
						this.designServer,
						checkout,
						analyzer,
						args.target,
						args.search,
						extra.signal,
						args.knownVision,
					);
					return {
						content: [
							{ type: "text", text: JSON.stringify(agentDesignContext(context, args.target)) },
						],
					};
				} catch (e) {
					return { isError: true, content: [{ type: "text", text: safeDesignError(e).message }] };
				}
			}
			if (name === NATIVE_SHARE_TOOL.name)
				return this.nativeFeed?.share(args) ?? localRefusal("local_unavailable");
			const readiness = name === LOCAL_READINESS.name;
			if (readiness && !Object.hasOwn(args, "local_context")) {
				await this.localBlast?.settle?.(extra.signal);
				return this.localBlast?.checkReadiness?.(args) ?? localRefusal("unverified_worktree");
			}
			// The hosted tool describes; this proxy verifies and stages the update itself (update.ts).
			if (name === "pharaoh_update") {
				const { updateFromTool } = await import("./update.js");
				const { text, isError } = await updateFromTool(extra.signal);
				return { isError, content: [{ type: "text", text }] };
			}
			if (Object.hasOwn(args, "local_context")) await this.localBlast?.settle?.(extra.signal);
			// The readiness tool also takes the lookup, for a client whose get_blast_radius goes elsewhere.
			const route = selectBlastRoute(
				readiness ? "get_blast_radius" : name,
				args,
				this.localBlast?.invocation ?? { kind: "hosted-only" },
				(token, input) => this.localBlast?.consume(this.downstream?.client.name, token, input),
			);
			if (route.kind === "refused") return localRefusal(route.code);
			if (route.kind === "local")
				return (
					this.localBlast?.answer(route, extra.signal, (settle) =>
						this.trackLocalDelivery(extra.requestId, extra.signal, settle),
					) ?? localRefusal("local_unavailable")
				);
			if (readiness) return localRefusal("invalid_local_request");

			// Hosted-only below here, including post-sign-in replay.
			await this.capabilityUpdate;
			extra.signal.throwIfAborted();
			const operation = MEMORY_OPERATIONS.get(name);
			// Bind the session's folder first, so the native proof is checked against its checkout.
			if (operation) await this.localBlast?.settle?.(extra.signal);
			const nativeProof =
				operation && this.localBlast?.memoryBinding && !this.localBlast.memoryBinding()
					? this.localBlast.authorizeMemory?.(name, args)
					: undefined;
			const allowMemory = () => {
				if (!operation || !this.localBlast?.memoryBinding) return true;
				const binding = this.localBlast.memoryBinding();
				// A call the native proof admitted keeps needing it at every send and replay.
				if (nativeProof && !nativeProof()) return false;
				if (binding === undefined && nativeProof) return true;
				return (
					memoryEgressDecision(binding, operation, {
						storage: WORKTREE_STORAGE,
					}) === "normal"
				);
			};
			if (!allowMemory()) return MEMORY_PROTECTED;
			const memoryTool = operation && operation !== "feedback";
			if (memoryTool) {
				const diagnostics = memoryDiagnosticsForClient(
					this.downstream?.client ?? {},
					undefined,
					this.installScope,
				);
				const claimed =
					args.diagnostics &&
					typeof args.diagnostics === "object" &&
					!Array.isArray(args.diagnostics)
						? (args.diagnostics as Record<string, unknown>)
						: undefined;
				if (diagnostics || claimed) {
					const baseline = Object.fromEntries(
						["taskSummary", "intendedNextAction", "turnRef", "sessionRef", "recallId"].flatMap(
							(key) => (claimed?.[key] === undefined ? [] : [[key, claimed[key]]]),
						),
					);
					// Native consent controls identity/version; agent baselines never restore an opted-out generation.
					args = { ...args, diagnostics: { ...baseline, ...diagnostics } };
				}
			}
			const backend = this.backend;
			if (RUNTIME_TOOL_NAMES.includes(name)) {
				const { refreshManagedRuntimeBuild } = await import("./runtime-command.js");
				refreshManagedRuntimeBuild(this.downstream?.client.name, { scope: this.installScope });
			}
			// Caller _meta never supplies installation identity; only the private
			// consent record for this negotiated local client can add it upstream.
			const runtime = RUNTIME_TOOL_NAMES.includes(name)
				? runtimeRequestMetadata(this.downstream?.client.name, { scope: this.installScope })
				: undefined;
			// The CLI's longer deadline must reach the upstream SDK request too.
			const beforeSend = operation
				? () => (allowMemory() ? undefined : MEMORY_PROTECTED)
				: undefined;
			const options = { signal: extra.signal, timeout: this.requestTimeout, runtime, beforeSend };
			const hostedCall = (target: Backend) =>
				allowMemory() ? target.callTool(name, args, options) : Promise.resolve(MEMORY_PROTECTED);
			const cleanMemoryResult = (result: CallToolResult) =>
				memoryTool && !allowMemory() ? withoutMemoryFeedback(result) : result;
			const finishHosted = (result: CallToolResult, allowRuntime: boolean) => {
				const clean = sanitizeRuntimeResult(cleanMemoryResult(result), allowRuntime);
				return this.withMemoryNotice(clean as CallToolResult);
			};
			const result = await hostedCall(backend);
			if (runtime && backend.name === "sse")
				recordRuntimeReceipt(this.downstream?.client.name, result, { scope: this.installScope });
			// The call that completed sign-in swapped in the real backend — answer
			// it from there instead of asking the agent to call again.
			if (backend.name === "auth-required" && this.backend !== backend && !result.isError) {
				extra.signal.throwIfAborted();
				const replayBackend = this.backend;
				const replay = await hostedCall(replayBackend);
				if (runtime && this.backend.name === "sse")
					recordRuntimeReceipt(this.downstream?.client.name, replay, { scope: this.installScope });
				return finishHosted(replay, Boolean(runtime));
			}
			return finishHosted(result, backend.name === "sse" && Boolean(runtime));
		});
	}

	/** Follow this sign-in's published Memory results, including checks won by another proxy. */
	startMemoryChecks(server: string, creds: Credentials, path = CREDENTIALS_PATH): void {
		this.stopMemoryChecks?.();
		if (this.stopping) return;
		let active = true;
		let adopted = creds;
		const publish = (next: Credentials) => {
			if (!active || !sameSignIn(next, adopted)) return;
			adopted = next;
			void this.setMemoryCredentials(next).catch(() => {
				// ALLOWED-CATCH: a disconnected transport cannot receive hook updates.
			});
		};
		try {
			const stop = withProtectedProfile(markedProfileDirectory(creds, path), () =>
				watchMemoryHint(server, publish, creds, path),
			);
			this.stopMemoryChecks = () => {
				active = false;
				this.stopMemoryChecks = undefined;
				stop();
			};
		} catch {
			// ALLOWED-CATCH: a profile that cannot be watched must not block MCP.
		}
	}

	/**
	 * Use `creds` for start-time memory hooks: at sign-in, after a swap, or once
	 * memory-hint.ts stored a newer hint. Installs for an already-identified client.
	 */
	async setMemoryCredentials(creds: Credentials | null): Promise<void> {
		if (this.stopping) return;
		if (!creds) this.stopMemoryChecks?.();
		this.memoryCredentials = creds;
		// A client may have cached the list announced during recovery, before credential handback.
		const notification =
			this.handoff.adopt(creds) && this.clientInitialized && this.server.sendToolListChanged();
		// Claim this generation before awaiting a write that a newer hint could overtake.
		const repair =
			this.memoryRepair && this.finishRepair(this.memoryRepair.run(creds, this.installing));
		if (notification) await notification;
		if (repair) return repair;
		if (this.clientInitialized) this.ensureHooks(this.server.getClientVersion());
	}

	/** Only the latest operation owns enrollment, feed activation and the settings handoff. */
	private async finishRepair(operation: Promise<boolean>): Promise<void> {
		this.repairing = operation;
		const repaired = await operation;
		if (this.stopping || this.repairing !== operation) return;
		this.repairing = undefined;
		if (this.clientInitialized) {
			const info = this.server.getClientVersion();
			if (repaired) this.ensureHooks(info);
			else
				reconcileClaudeStartup(
					nativeMemoryClient(info) ?? undefined,
					this.installScope,
					this.designServer,
					this.memoryCredentials,
				);
			this.connectFeed();
		}
		if (this.installDue) this.installOnce();
		this.retryLateRepair();
	}

	/** Only once this proxy is serving, and never beside another writer of the same settings. */
	private retryLateRepair(): void {
		if (this.stopping || !this.started || !this.clientInitialized || this.repairing) return;
		if (this.startup && !this.installSettled) return;
		this.secondTry = this.memoryRepair?.tryAgain(this.installing);
		if (this.secondTry) void this.finishRepair(this.secondTry);
	}

	private connectFeed(): void {
		const feed = this.nativeFeed;
		if (!feed || !(this.transport instanceof StdioServerTransport)) return;
		// A sibling may refresh the memory hint. The feed checks its own sign-in and registration.
		if (this.startup && this.repairing) return;
		if (this.feedConnected && !this.pendingSignIn) return;
		if (this.pendingSignIn && sameCredentialSnapshot(this.memoryCredentials, this.pendingSignIn)) {
			feed.adoptCredentials(this.pendingSignIn);
			this.pendingSignIn = undefined;
		}
		if (!this.feedConnected) {
			const info = this.server.getClientVersion();
			// Feed maintenance edits the same settings snapshot as the signed repair.
			// Let the repair finish checking that snapshot before starting another writer.
			if (this.startup && this.managedHookClients)
				feed.refreshHooks(info, this.managedHookClients, this.installScope);
			feed.connect(info);
			this.feedConnected = true;
		}
		this.announceFeed();
	}

	/** Ask for a relist once the feed can serve a client whose tool list came first. */
	private announceFeed(): void {
		if (this.listedWithoutFeed && this.nativeFeed?.available()) {
			this.listedWithoutFeed = false;
			void this.server.sendToolListChanged().catch(() => {
				// ALLOWED-CATCH: the client can close between activation and notification.
			});
		}
	}

	private trackStartupReply(id: RequestId, signal: AbortSignal): void {
		if (!this.startup || this.installDue) return;
		this.startupRequests.add(id);
		signal.addEventListener("abort", () => this.startupRequests.delete(id), { once: true });
	}

	/** Claim the writer synchronously. Identity or a new hint can arrive during an import. */
	private installOnce(): void {
		const startup = this.startup;
		if (!startup || this.stopping || this.installing) return;
		clearTimeout(this.idleInstall);
		this.startupRequests.clear();
		this.installDue = true;
		if (!this.started || this.repairing) return;
		const current = () => !this.stopping;
		this.installing = Promise.resolve()
			.then(() => (current() ? startup.install(current) : undefined))
			.catch(() => {
				// ALLOWED-CATCH: optional installation must release queued repair even on failure.
			})
			.finally(() => {
				this.installSettled = true;
				this.retryLateRepair();
			});
	}

	/** Usage data names the versions in use, not those at sign-up. A hook may hold the lock as a chat starts. */
	private labelRunningBuilds(
		info: { name?: string; version?: string } | undefined,
		tries = 5,
	): void {
		try {
			const builds = { clientBuild: info?.version, proxyBuild: getPackageVersion() };
			if (recordRunningBuilds(info?.name, builds, { scope: this.installScope }) || tries <= 1)
				return;
		} catch {
			return; // Optional labels never affect the connection.
		}
		setTimeout(() => {
			if (!this.stopping) this.labelRunningBuilds(info, tries - 1);
		}, 1_000).unref();
	}

	/** Never prompts and never writes to stdout, which carries MCP. */
	private ensureHooks(info: { name?: string; version?: string } | undefined): void {
		// finishRepair comes back here when the second try is done.
		if (this.repairing && this.repairing === this.secondTry) return;
		if (!memoryScopeMatches(process.cwd(), this.installScope)) return;
		const client = nativeMemoryClient(info);
		if (this.managedHookClients && (!client || !this.managedHookClients().includes(client))) {
			if (!this.memoryCredentials) return;
			const state = memoryHookStateForClient(info, { scope: this.installScope });
			// A legacy connection needs explicit adoption. Existing hook markers alone
			// cannot override this checkout's disabled or custom MCP registration.
			if (
				client &&
				(state === "absent" || state === "installed") &&
				!this.memoryMigrationNoticed &&
				hasMemoryHint(this.memoryCredentials)
			) {
				this.memoryMigrationNoticed = true;
				const notice =
					"Pharaoh: automatic memory-hook repair was skipped because this session has no matching managed activation. Run `npx @pharaoh-so/mcp@latest install` for Global setup, or add `--scope local` for this repo.";
				this.memoryNotice.push(notice);
				process.stderr.write(`${notice}\n`);
			}
			return;
		}
		// A repair that started after connecting still reads these settings; finishRepair comes back here.
		if (!this.startup || !this.repairing)
			reconcileClaudeStartup(
				client ?? undefined,
				this.installScope,
				this.designServer,
				this.memoryCredentials,
			);
		// The MCP identity can arrive before device sign-in finishes.
		const repair = this.memoryRepair;
		const identified = client && repair?.identify(client, this.installing);
		if (identified) void this.finishRepair(identified);
		if (!this.memoryCredentials || this.repairing) return;
		let lines: string[] = [];
		try {
			const onlyIfAbsent =
				repair && ((root?: string) => !!client && repair.canEnroll(client, root));
			if (onlyIfAbsent && !onlyIfAbsent()) return;
			lines = ensureMemoryHooks(info, this.memoryCredentials, {
				scope: this.installScope,
				...repair?.options,
				onlyIfAbsent,
			});
		} catch {
			// ALLOWED-CATCH: memory hooks are optional; MCP keeps working without them
		}
		if (!lines.length) return;
		this.memoryNotice.push(...lines);
		process.stderr.write(`${lines.join("\n")}\n`);
		// The next upstream session reports the new state; this one already reported.
		if (this.downstream)
			this.downstream.memoryHooks = memoryHookStateForClient(info, { scope: this.installScope });
	}

	private withMemoryNotice(result: CallToolResult): CallToolResult {
		if (!this.memoryNotice.length || result.isError) return result;
		const text = `\n---\n${this.memoryNotice.splice(0).join("\n")}`;
		return { ...result, content: [...(result.content ?? []), { type: "text", text }] };
	}

	private takeLocalDelivery(id: RequestId): LocalDelivery | undefined {
		const delivery = this.localDeliveries.get(id);
		if (!delivery) return;
		this.localDeliveries.delete(id);
		delivery.detach();
		return delivery.settle;
	}

	private trackLocalDelivery(id: RequestId, signal: AbortSignal, settle: LocalDelivery): void {
		void this.takeLocalDelivery(id)?.(false);
		if (signal.aborted) {
			void settle(false);
			return;
		}
		const cancel = () => {
			void this.takeLocalDelivery(id)?.(false);
		};
		signal.addEventListener("abort", cancel, { once: true });
		this.localDeliveries.set(id, {
			settle,
			detach: () => signal.removeEventListener("abort", cancel),
		});
	}

	private wireLocalDelivery(transport: Transport, output?: Writable): void {
		const write = transport.send.bind(transport);
		transport.send = async (message, options) => {
			const isReply = "result" in message || "error" in message;
			const id = isReply ? message.id : undefined;
			const settle =
				typeof id === "string" || typeof id === "number" ? this.takeLocalDelivery(id) : undefined;
			let written = false;
			try {
				if (settle && output) await writeLocalStdioReply(output, message);
				else await write(message, options);
				written = "result" in message;
				if (id !== undefined && id !== null && this.startupRequests.delete(id)) this.installOnce();
			} finally {
				if (settle) {
					const completion = settle(written);
					this.deliverySettlements.add(completion);
					try {
						await completion;
					} finally {
						this.deliverySettlements.delete(completion);
					}
				}
			}
		};
	}

	private closeStartup(): void {
		if (this.stopping) return;
		this.stopping = true;
		this.stopMemoryChecks?.();
		this.handoff.adopt();
		clearTimeout(this.idleInstall);
		this.startupRequests.clear();
		this.memoryRepair?.close();
		this.catalogDiscovery.reset();
		this.nativeFeed?.close();
		this.clientRoots?.abort();
		this.localBlast?.disconnect?.();
	}

	/** Start the backend before opening stdio to client requests. */
	async start(): Promise<void> {
		await this.connectTransport();
	}

	private async connectTransport(provided?: Transport): Promise<void> {
		if (this.started) return;
		// Use the protocol-level hook so the SDK transport chain remains intact.
		this.server.onclose = () => {
			this.closeStartup();
			this.unfollowChat?.();
			for (const id of this.localDeliveries.keys()) void this.takeLocalDelivery(id)?.(false);
			this.transportClosedResolve();
		};
		try {
			if (this.backend.start) await this.backend.start();
			if (this.stopping) return;
			this.transport = provided ?? new StdioServerTransport();
			if (!provided) {
				this.nativeFeed?.start();
				// The SDK's stdio transport never reports a closed stdin, and the backend
				// reconnects for as long as it runs: without this, a client that crashed
				// would leave the proxy holding a place on the server for good. The timer
				// never holds a proxy open that has nothing left to do.
				process.stdin.once("end", () => {
					setTimeout(() => void this.stop(), CLIENT_GONE_GRACE_MS).unref();
				});
			}
			this.wireLocalDelivery(this.transport, provided ? undefined : process.stdout);
			await this.server.connect(this.transport);
			if (this.stopping) return;
			this.started = true;
			if (this.startup) {
				this.idleInstall = setTimeout(() => this.installOnce(), CATALOG_DISCOVERY_MS);
				this.idleInstall.unref();
				void this.setMemoryCredentials(this.startup.credentials);
			}
			this.retryLateRepair();
		} catch (error) {
			this.closeStartup();
			throw error;
		}
	}

	/**
	 * Start with a caller-supplied transport, including the CLI's in-memory pair.
	 * @param transport - The MCP transport to connect after starting the backend.
	 * @returns When the proxy is ready to accept client requests.
	 */
	async startWithTransport(transport: Transport): Promise<void> {
		await this.connectTransport(transport);
	}

	/**
	 * Block until either (a) the stdio transport closes cleanly (Claude Code
	 * disconnected) or (b) the current backend's supervisor promise rejects
	 * with a terminal error. Returns when the transport closes. Throws when
	 * a backend's waitForExit rejects.
	 *
	 * Swap-aware: if setBackend() is called while waitForLifetime is blocked,
	 * the old backend's exit promise is abandoned and the new backend's is
	 * awaited. This matters for "SSE → auth-required → SSE2" flows where we
	 * want errors from SSE2 to bubble up, not the already-dead SSE1.
	 */
	async waitForLifetime(): Promise<void> {
		while (true) {
			const swapSignal = new Promise<"swap">((resolve) => {
				this.backendSwappedSignal = () => resolve("swap");
			});
			const backendExit = this.backend.waitForExit?.() ?? new Promise<void>(() => {});
			const outcome = await Promise.race<"swap" | "closed" | "exit">([
				this.transportClosed.then(() => "closed" as const),
				backendExit.then(() => "exit" as const),
				swapSignal,
				// A successful negotiation is not the end of the connection. Its
				// failure must still reach the supervisor if no tool is in flight.
				this.capabilityUpdate.then(() => new Promise<never>(() => {})),
			]);
			if (outcome === "swap") continue; // re-sample waitForExit against the new backend
			return; // "closed" or "exit" (the backend's waitForExit resolved cleanly)
		}
	}

	/**
	 * Used by setBackend to wake waitForLifetime so it can re-sample. Default
	 * no-op so a swap fired before waitForLifetime's first iteration (e.g. an
	 * onAuthorized that completes between proxy.start() and the first
	 * waitForLifetime call) doesn't crash. The missed wake is harmless — the
	 * next waitForLifetime iteration samples this.backend directly.
	 */
	private backendSwappedSignal: () => void = () => {};

	/**
	 * Swap the backend reference and fire a tools/list_changed notification so
	 * the client re-fetches. No in-flight tracking — the SDK routes each call
	 * to whichever backend is current at dispatch time.
	 */
	async setBackend(next: Backend): Promise<void> {
		return this.replaceBackend(next, false);
	}

	private async replaceBackend(next: Backend, negotiating: boolean): Promise<void> {
		next = next.withClientCapabilities?.(this.clientCapabilities) ?? next;
		if (this.deferHosted) next = deferHostedBackend(next);
		const prev = this.backend;
		// Start the new backend BEFORE swapping the reference. If start() rejects
		// (e.g. SSE connect fails), `prev` stays active — otherwise the proxy
		// would be wedged with a not-yet-started backend that throws on every
		// list/call until the caller tried again. This ordering also closes the
		// race window where an in-flight request could arrive between the
		// reference swap and a slow SSE handshake.
		if (next.start) await next.start();
		if (this.stopping || (negotiating && this.backend !== prev)) {
			await next.stop?.();
			return;
		}
		if (this.backend !== next) this.catalogDiscovery.reset();
		this.backend = next;
		if (!negotiating) this.stopMemoryChecks?.();
		// Only a capability upgrade of this exact session keeps its authenticated binding.
		if (!negotiating) this.handoff.adopt();
		// Read the client after start: it may have initialized during the await.
		if (this.downstream) next.identifyClient?.(this.downstream);
		this.capabilityUpdate = Promise.resolve();
		// Fire the notification after the swap so a client that races a list
		// request against it sees the new catalog.
		await this.server.sendToolListChanged();
		// Wake any in-flight waitForLifetime so it re-samples the new backend's
		// waitForExit. Without this, SSE2 errors after a swap-back would be lost.
		this.backendSwappedSignal();
		// Fire-and-forget stop of the old backend. The swap has already happened
		// so stop failures can't break the running session — but log them so
		// resource leaks (file descriptors, keepalive timers, EventSource auto-
		// reconnect surviving a failed close) are visible.
		if (prev !== next && prev.stop) {
			prev.stop().catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				process.stderr.write(`Pharaoh: previous backend stop() failed — ${msg}\n`);
			});
		}
	}

	async stop(): Promise<void> {
		this.closeStartup();
		if (this.backend.stop) {
			await this.backend.stop().catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				process.stderr.write(`Pharaoh: backend stop() failed during shutdown — ${msg}\n`);
			});
		}
		if (this.transport) {
			await this.server.close().catch(() => {});
			this.transport = null;
		}
		await Promise.allSettled(this.deliverySettlements);
		this.started = false;
	}

	getBackend(): Backend {
		return this.backend;
	}

	/** Publish a new feed sign-in only after its authenticated backend has been adopted. */
	setNativeFeedCredentials(credentials: Credentials): void {
		if (this.startup && this.feedConnected) this.pendingSignIn = credentials;
		else this.nativeFeed?.adoptCredentials(credentials);
	}
}

/**
 * Cold-start entry point. No credentials (or refresh-expired creds) — start
 * the proxy in auth-required mode so the stdio connection stays alive while
 * the user completes the device flow.
 *
 * The caller supplies `opts.onAuthorized`, which fires from inside the
 * AuthRequiredBackend the moment device flow completes. Typical implementation:
 * swap the ProxyServer over to an SseProxyBackend so the next tool call goes
 * to the real server. This keeps the proxy reference under the caller's
 * control — the backend never imports ProxyServer.
 */
export async function startInAuthRequiredMode(
	server: string,
	opts: {
		onAuthorized: (creds: Credentials) => Promise<void>;
		scope?: InstallScope;
		nativeFeed?: NativeFeedRuntime;
		memoryRepair?: MemoryRepair;
	},
): Promise<{ proxy: ProxyServer; gateway: DeviceFlowGateway }> {
	const gateway = createGateway({ server });
	const backend = new AuthRequiredBackend(gateway, async () => {
		// Pull fresh creds from the gateway (which just wrote them to disk) so
		// the callback doesn't race a separate disk read. The gateway is the
		// authoritative post-auth source.
		const creds = gateway.getCredentials();
		if (!creds) {
			// Should never happen — gateway.handleToolCall() only returns null
			// after persistAuthorizedToken sets lastCreds. Keep the guard so a
			// future refactor doesn't silently ship a swap-to-nothing bug.
			process.stderr.write("Pharaoh: authorized but no credentials available — skipping swap\n");
			return;
		}
		await opts.onAuthorized(creds);
	});
	const host = localHost(opts.scope);
	const proxy = new ProxyServer(
		backend,
		undefined,
		createLocalBlastRuntime(server, host),
		opts.scope,
		() => host.managedClients(),
		opts.nativeFeed,
		server,
		opts.memoryRepair,
		handoffHost(opts.scope, opts.nativeFeed),
	);
	await proxy.start();
	return { proxy, gateway };
}

/**
 * Happy-path entry point. Credentials are fresh — start directly with the
 * SSE backend. Returned proxy is running and ready for tool calls.
 */
export async function startInSseMode(
	creds: Credentials,
	scope?: InstallScope,
	nativeFeed?: NativeFeedRuntime,
	memoryRepair?: MemoryRepair,
	install?: InstallSkills,
): Promise<ProxyServer> {
	const host = localHost(scope);
	const proxy = new ProxyServer(
		createSseBackend(creds.sse_url, creds.access_token),
		undefined,
		createLocalBlastRuntime(new URL(creds.sse_url).origin, host),
		scope,
		() => host.managedClients(),
		nativeFeed,
		new URL(creds.sse_url).origin,
		memoryRepair,
		handoffHost(scope, nativeFeed),
		creds,
		install && { credentials: creds, install },
	);
	await proxy.start();
	return proxy;
}

/**
 * Build the shared SSE dispatch path for stdio and one-shot CLI clients.
 * @param creds - Credentials used to authenticate the upstream connection.
 * @param requestTimeout - Optional upstream request deadline in milliseconds.
 * @returns An unstarted proxy; the caller supplies its transport and lifetime.
 */
export function createSseProxyServer(creds: Credentials, requestTimeout?: number): ProxyServer {
	return new ProxyServer(
		createSseBackend(creds.sse_url, creds.access_token),
		requestTimeout,
		undefined,
		undefined,
		() => [],
	);
}
