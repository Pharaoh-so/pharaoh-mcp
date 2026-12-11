/** Coordinates the local authorization, capture, analysis and result lifetime. */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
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
import { resolveLocalCheckout } from "./scope.js";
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
		const { checkout, query } = route;
		const capture = () =>
			captureLocalSnapshot(checkout, analyzer.reader, signal, query.oneHop ? "one-hop" : undefined);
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
			const result =
				query.oneHop && snapshot.incomplete
					? {
							status: "incomplete" as const,
							coverage: "incomplete" as const,
							depth: 1,
							targets: [],
							callers: [],
						}
					: await runLocalAnalyzer(analyzer, snapshot, checkout.repoSlug, query, signal);
			if (expectedSignIn && !localWorktreeClaimCurrent(checkout)) {
				return localRefusal(
					"native_scope_changed",
					"The active worktree turn changed. Make a fresh local call.",
				);
			}
			signal.throwIfAborted();
			authorization.assertCurrentSignIn();
			const hasAnswer =
				result.callers.length > 0 || (result.status === "empty" && result.targets.length > 0);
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
				const outcome = result.callers.length > 0 ? "answered" : "valid_empty";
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
									[...result.targets, ...result.callers].map(({ file }) => file),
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
				: "Local worktree analysis could not finish. Make a fresh local call.",
		);
	} finally {
		if (authorization && permit && !settled)
			await authorization.abort(permit, signal.aborted ? "cancelled" : "error").catch(() => {});
	}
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
	let generation: LocalRuntimeGeneration | undefined;
	const managed = (client: LocalRuntimeGeneration["client"]) =>
		host.managedClients().includes(client);
	const currentCheckout = (): CheckoutEvidence => {
		try {
			const evidence = resolveLocalCheckout(process.cwd());
			if (
				host.scope?.kind === "local" &&
				evidence.kind === "checkout" &&
				evidence.checkout.root !== host.scope.root
			)
				return { kind: "unverified" };
			return evidence;
		} catch {
			return { kind: "unverified" };
		}
	};
	return {
		invocation,
		canDeferHostedStartup() {
			return host.managedClients().length > 0 && currentCheckout().kind === "checkout";
		},
		connect(name) {
			const client = runtimeClient(name);
			if (!client || !managed(client)) return;
			const evidence = currentCheckout();
			if (evidence.kind === "checkout") {
				const binding = localWorktreeBinding(client, entry, signIn.read(), host.scope);
				generation = observeRuntimeGeneration(client, binding, evidence.checkout, {
					resolveCheckout: resolveLocalCheckout,
					memoryRuntime: nativeMemoryRuntimeBinding(client, entry, host.scope),
				});
			}
		},
		canCheckReadiness: () => generation !== undefined,
		checkReadiness(args) {
			const client = generation?.client;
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
			return {
				content: [
					{
						type: "text",
						text: `Pharaoh can analyze saved files in this worktree. For callers or impact in ${verified.checkout.repoSlug}, call get_blast_radius with local_context "${verified.token}".${callerRows} Choose scope hosted for an independent default-branch query.`,
					},
				],
			};
		},
		memoryBinding: () => (generation ? runtimeConversationBinding(generation) : null),
		authorizeMemory(name, args) {
			const client = generation?.client;
			if (!client || !managed(client)) return undefined;
			const proof = consumeNativeMemoryCall(generation, name, args);
			return proof ? () => nativeMemoryCallCurrent(proof) : undefined;
		},
		disconnect: () => releaseRuntimeGeneration(generation),
		consume(name, token, args) {
			const client = runtimeClient(name);
			if (!client || client !== generation?.client || !managed(client)) return undefined;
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
