/** Coordinates the local authorization, capture, analysis and result lifetime. */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
	admitAppMemoryCall,
	consumeLocalWorktreeContext,
	consumeNativeMemoryCall,
	type LocalRuntimeGeneration,
	localWorktreeBinding,
	localWorktreeClaimCurrent,
	nativeMemoryCallCurrent,
	nativeMemoryRuntimeBinding,
	observeRuntimeGeneration,
	recordDeliveredLocalWorktreeAnswer,
	releaseRuntimeGeneration,
	runtimeConversationBinding,
	verifyRuntimeSession,
} from "../../runtime/local-worktree-hook.mjs";
import { runtimeClient } from "../../runtime/runtime-native.mjs";
import { privateStorageRefusalText } from "../../runtime/runtime-storage.mjs";
import type { Credentials } from "../credentials.js";
import { createLocalAuthorization, LocalAuthorizationError } from "./authorization.js";
import {
	type LocalBlastRuntime,
	type LocalDelivery,
	type LocalHost,
	type LocalSignIn,
	localRefusal,
} from "./contracts.js";
import type { BlastRoute, CheckoutEvidence, VerifiedCheckout } from "./dispatch.js";
import { formatLocalBlastRadius, formatOneHopCallers } from "./format.js";
import { resolveLocalCheckout, rootCheckouts } from "./scope.js";
import { captureLocalSnapshot } from "./snapshot.js";
import { installedLocalAnalyzer, type LocalAnalyzer, runLocalAnalyzer } from "./worker-host.js";

type Claimed = Extract<BlastRoute, { kind: "local" }>;

async function answerLocal(
	server: string,
	signIn: LocalSignIn,
	analyzer: LocalAnalyzer,
	route: Claimed,
	signal: AbortSignal,
	onDelivery: (settle: LocalDelivery) => void,
	expectedSignIn?: Credentials,
): Promise<CallToolResult> {
	if (route.query.oneHop && analyzer.oneHopCallersV1 !== true) {
		return localRefusal(
			"local_analyzer_upgrade_required",
			"The installed local analyzer does not support one-hop caller rows. Update Pharaoh to use this format. Ordinary local callers and impact queries are still available.",
		);
	}
	let authorization: ReturnType<typeof createLocalAuthorization> | undefined;
	let permit:
		| Awaited<ReturnType<ReturnType<typeof createLocalAuthorization>["reserve"]>>
		| undefined;
	let settled = false;
	try {
		signal.throwIfAborted();
		const { checkout } = route;
		const large = analyzer.largeRepoCallersV1 === true;
		const query =
			large && route.query.oneHop ? { ...route.query, callbacks: true as const } : route.query;
		// The file in "src/a.ts", "src/a.ts:run" or "org/repo:src/a.ts:run".
		const prefix = `${checkout.repoSlug}:`.toLowerCase();
		const [file] = query.entity
			.slice(query.entity.toLowerCase().startsWith(prefix) ? prefix.length : 0)
			.split(":");
		const capture = () =>
			captureLocalSnapshot(
				checkout,
				analyzer.reader,
				signal,
				query.oneHop ? "one-hop" : undefined,
				undefined,
				[file],
				large,
			);
		authorization = createLocalAuthorization({ server, signIn, expectedSignIn });
		permit = await authorization.reserve(checkout.repoSlug, signal);
		// A stale capture never earns an answer. Try once more if a save races a query.
		for (let attempt = 0; attempt < 2; attempt++) {
			signal.throwIfAborted();
			const snapshot = await capture();
			if (snapshot.sources.size === 0) {
				return localRefusal(
					"unsupported_worktree",
					"No supported saved source files were captured.",
				);
			}
			const result = await runLocalAnalyzer(analyzer, snapshot, checkout.repoSlug, query, signal);
			if (expectedSignIn && !localWorktreeClaimCurrent(checkout)) {
				return localRefusal(
					"native_scope_changed",
					"The active worktree turn changed. Make a fresh local call.",
				);
			}
			signal.throwIfAborted();
			authorization.assertCurrentSignIn();
			const callers = [...result.callers, ...(result.callbacks ?? [])];
			const hasAnswer =
				callers.length > 0 || (result.status === "empty" && result.targets.length > 0);
			if (hasAnswer) {
				await authorization.confirm(permit, signal);
			} else {
				await authorization.abort(permit, "error", signal);
				settled = true;
			}
			// A save can land during the last authorization round trip.
			const checked = await capture();
			if (
				snapshot.fingerprint !== checked.fingerprint ||
				(query.oneHop && snapshot.incomplete !== checked.incomplete)
			) {
				if (settled) break;
				continue;
			}
			signal.throwIfAborted();
			authorization.assertCurrentSignIn();
			if (hasAnswer && Date.now() >= permit.expiresAt)
				throw new LocalAuthorizationError("permit_expired");
			if (expectedSignIn && !localWorktreeClaimCurrent(checkout)) {
				return localRefusal(
					"native_scope_changed",
					"The active worktree turn changed. Make a fresh local call.",
				);
			}
			const answer = query.oneHop
				? formatOneHopCallers(result, snapshot)
				: formatLocalBlastRadius(result, snapshot);
			if (hasAnswer) {
				const currentAuthorization = authorization;
				const currentPermit = permit;
				const outcome = callers.length > 0 ? "answered" : "valid_empty";
				onDelivery(async (written) => {
					try {
						if (written) {
							if (
								expectedSignIn &&
								query.entityType === "function" &&
								result.targets.length === 1 &&
								result.status !== "missing" &&
								result.status !== "ambiguous"
							) {
								recordDeliveredLocalWorktreeAnswer(
									checkout,
									result.targets[0].name,
									[...result.targets, ...callers].map(({ file }) => file),
									snapshot.sources,
									snapshot.capturedAt,
								);
							}
							await currentAuthorization.commit(currentPermit, outcome, AbortSignal.timeout(5_000));
						} else await currentAuthorization.abort(currentPermit, "cancelled");
					} catch {
						// A lost receipt never turns a delivered answer into a refusal.
					}
				});
				settled = true;
			}
			return answer;
		}
		return localRefusal(
			"worktree_changed",
			"The worktree kept changing during analysis. Make a fresh local call.",
		);
	} catch (error) {
		if (error instanceof LocalAuthorizationError) return localRefusal(error.code, error.message);
		return localRefusal(
			signal.aborted ? "local_cancelled" : "local_unavailable",
			signal.aborted
				? "Local worktree analysis was cancelled."
				: (privateStorageRefusalText(error) ??
						"Local worktree analysis could not finish. Make a fresh local call."),
		);
	} finally {
		if (authorization && permit && !settled)
			await authorization.abort(permit, signal.aborted ? "cancelled" : "error").catch(() => {});
	}
}

/** The hook's checkout identity: the same root, origin and worktree. */
function sameIdentity(a: VerifiedCheckout, b: VerifiedCheckout) {
	return a.root === b.root && a.repoSlug === b.repoSlug && a.worktreeId === b.worktreeId;
}

/** Wait for `answer`, or stop with the caller's cancellation. */
function untilAborted<T>(answer: Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		answer.then(
			(value) => {
				signal.removeEventListener("abort", abort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}

/**
 * Prepare the installed analyzer and bind native scope only after stdio negotiation.
 * @param server - Existing Pharaoh origin used for authorization metadata only
 * @param host - The sign-in, launch entry and managed clients, from the composition root
 * @param invocation - Optional trusted CLI workspace evidence
 * @returns The local dispatcher when its exact installed assets are present
 */
export function createLocalBlastRuntime(
	server: string,
	host: LocalHost,
	invocation: CheckoutEvidence = { kind: "hosted-only" },
): LocalBlastRuntime | undefined {
	const analyzer = installedLocalAnalyzer();
	if (!analyzer) return undefined;
	// What registrations name: the launcher when one started this proxy (binds the hook's grants too).
	const { entry, signIn } = host;
	const claimedSignIns = new WeakMap<VerifiedCheckout, Credentials>();
	// The connection's latest generation. Once one existed it stays set, even released, so memory
	// never reads as a proven hosted transport (null) after local scope closes.
	let generation: LocalRuntimeGeneration | undefined;
	// Claude's desktop app connects under its own name. Its Code chats' hooks leave records for it.
	let codingClient = true;
	const managed = (client: LocalRuntimeGeneration["client"]) =>
		host.managedClients().includes(client);
	const inScope = (checkout: VerifiedCheckout) =>
		host.scope?.kind !== "local" || checkout.root === host.scope.root;
	const currentCheckout = (): CheckoutEvidence => {
		try {
			const evidence = resolveLocalCheckout(process.cwd());
			if (evidence.kind === "checkout" && !inScope(evidence.checkout))
				return { kind: "unverified" };
			return evidence;
		} catch {
			return { kind: "unverified" };
		}
	};
	// A desktop worktree session starts this process in the main checkout, while its hook and its
	// MCP roots name the worktree. The start folder binds at connect; the roots answer rebinds it
	// lazily, inside the first readiness, memory or local call, and only while no call used it.
	let start: { directory: string; checkout: VerifiedCheckout } | undefined;
	let bound: VerifiedCheckout | undefined;
	let used = false;
	let roots: { answer: Promise<readonly string[] | undefined>; version: number } | undefined;
	let applied = 0;
	// The client whose first look at the start folder couldn't finish, as on a slow disk.
	let unfinished: LocalRuntimeGeneration["client"] | undefined;
	const observe = (client: LocalRuntimeGeneration["client"], checkout: VerifiedCheckout) =>
		observeRuntimeGeneration(
			client,
			localWorktreeBinding(client, entry, signIn.read(), host.scope),
			checkout,
			{
				resolveCheckout: resolveLocalCheckout,
				memoryRuntime: nativeMemoryRuntimeBinding(client, entry, host.scope),
			},
		);
	let desktopChat: string | undefined;
	const look = (client: LocalRuntimeGeneration["client"]) => {
		const evidence = currentCheckout();
		if (evidence.kind === "checkout") {
			generation = observe(client, evidence.checkout);
			if (generation) {
				start = { directory: process.cwd(), checkout: evidence.checkout };
				bound = evidence.checkout;
			}
		}
		unfinished = generation || evidence.kind === "hosted-only" ? undefined : client;
	};
	/** The one checkout the roots name, the start folder's when they name none, else none. */
	const rootTarget = (answer: readonly string[] | undefined): VerifiedCheckout | undefined => {
		if (!start || answer === undefined) return start?.checkout;
		const { checkouts, complete } = rootCheckouts(answer, analyzer.reader, {
			directories: [start.directory, start.checkout.root],
			checkout: start.checkout,
		});
		if (!complete || checkouts.length > 1) return undefined;
		if (checkouts.length === 0) return start.checkout;
		return inScope(checkouts[0]) ? checkouts[0] : undefined;
	};
	const bind = (answer: readonly string[] | undefined) => {
		const client = generation?.client;
		if (!client) return;
		const target = rootTarget(answer);
		if (target && bound && sameIdentity(target, bound)) return;
		releaseRuntimeGeneration(generation);
		bound = undefined;
		const next = target && observe(client, target);
		if (next) {
			generation = next;
			bound = target;
		}
	};
	/** An explicit call reads this generation: from here on, it never moves to another checkout. */
	const use = () => {
		if (generation) used = true;
		return generation;
	};
	return {
		invocation,
		canDeferHostedStartup() {
			return host.managedClients().length > 0 && currentCheckout().kind === "checkout";
		},
		connect(name) {
			const client = runtimeClient(name);
			codingClient = Boolean(client);
			if (!client || !managed(client)) return;
			if (client === "claude-code" && host.desktopApp) desktopChat = host.chat;
			look(client);
		},
		besideAppCopy: () => desktopChat,
		signIn: () => host.signIn.read(),
		lookAgain() {
			if (unfinished) look(unfinished);
		},
		followsRoots: () => start !== undefined,
		useRoots(answer) {
			if (!start) return;
			roots = { answer, version: (roots?.version ?? 0) + 1 };
			if (!used) return;
			// Close at once, so no held call reaches the old checkout after the client moved.
			releaseRuntimeGeneration(generation);
			bound = undefined;
		},
		async settle(signal) {
			while (roots && !used && applied !== roots.version) {
				const { answer, version } = roots;
				const listed = await untilAborted(answer, signal);
				// A newer answer supersedes this one; a concurrent call may have bound it already.
				if (used || roots.version !== version || applied === version) continue;
				applied = version;
				bind(listed);
			}
		},
		canCheckReadiness: () => generation !== undefined,
		checkReadiness(args) {
			const client = use()?.client;
			const verified =
				client &&
				Object.keys(args).length === 1 &&
				managed(client) &&
				verifyRuntimeSession(generation, args.challenge, {
					binding: localWorktreeBinding(client, entry, signIn.read(), host.scope),
				});
			if (!verified) return localRefusal("unverified_worktree");
			const callerRows = analyzer.oneHopCallersV1
				? " For exact local invocation rows use scope local, a file-qualified function, depth 1, calls_only true and format rows."
				: "";
			// Claude's desktop app passes its own copy of Pharaoh into a Code chat. That copy answers
			// every tool both list and can't read the checkout; this tool is only on this connection.
			const appCopy = client === "claude-code" && host.desktopApp === true;
			const lookup = appCopy
				? `call pharaoh_local_worktree_status again with local_context "${verified.token}", repo, entity and entity_type`
				: `call get_blast_radius with local_context "${verified.token}"`;
			const hosted = appCopy
				? "Use get_blast_radius with scope hosted for an independent default-branch query."
				: "Choose scope hosted for an independent default-branch query.";
			return {
				content: [
					{
						type: "text",
						text: `Pharaoh can analyze saved files in this worktree. For callers or impact in ${verified.checkout.repoSlug}, ${lookup}.${callerRows} ${hosted}`,
					},
				],
			};
		},
		memoryBinding: () => (generation ? runtimeConversationBinding(generation) : null),
		authorizeMemory(name, args) {
			if (!codingClient) return admitAppMemoryCall(entry, name, args);
			const client = use()?.client;
			if (!client || !managed(client)) return undefined;
			const proof = consumeNativeMemoryCall(generation, name, args);
			return proof ? () => nativeMemoryCallCurrent(proof) : undefined;
		},
		disconnect: () => releaseRuntimeGeneration(generation),
		consume(name, token, args) {
			const client = runtimeClient(name);
			if (!client || client !== use()?.client || !managed(client)) return undefined;
			const credentials = signIn.read();
			if (!credentials) return undefined;
			const checkout = consumeLocalWorktreeContext(token, args, {
				client,
				binding: localWorktreeBinding(client, entry, credentials, host.scope),
				resolveCheckout: resolveLocalCheckout,
				generation,
			});
			if (checkout) claimedSignIns.set(checkout, credentials);
			return checkout;
		},
		answer: (route, signal, onDelivery) =>
			answerLocal(
				server,
				signIn,
				analyzer,
				route,
				signal,
				onDelivery,
				claimedSignIns.get(route.checkout),
			),
	};
}
