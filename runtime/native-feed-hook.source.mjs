/** Synchronous, bounded native child context delivery; preparation runs in a separate process. */
import { randomUUID } from "node:crypto";
import { lstatSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
	advanceDependencyFeed,
	dependencyCandidate,
	dependencyFailureCandidate,
	dependencyFeedMode,
	isDependencyClaimCurrent,
	markDependencyIntent,
	pruneDependencyFeed,
	settleDependencyClaim,
	shellReadPaths,
} from "./feed-dependency.source.mjs";
import {
	deriveFeedCohortKey,
	feedCheckoutIdentity,
	feedServerOrigin,
	nativeFeedPreviewEnabled,
	readFeedBranch,
	readFeedHeadIdentity,
	readFeedSignInGeneration,
	resolveFeedCheckout,
	resolveFeedProfile,
} from "./feed-identity.mjs";
import { launchFeedMaintenance } from "./feed-launcher.mjs";
import { nativeSaveHostInstance } from "./feed-native-host.mjs";
import { canonicalRecapTool } from "./feed-recap.mjs";
import {
	boundHostedModuleWatch,
	createFeedStore,
	FEED_PACKET_BYTES,
	feedAuthorizationIdentity,
	formatFeedEvent,
	formatNativeSave,
	HOSTED_MODULE_WATCH_KEY,
	HOSTED_MODULE_WATCH_PREFIX,
	hostedModuleWatchText,
	isHostedFeedModule,
} from "./feed-store.mjs";
import { nativeIdentifier } from "./runtime-native.mjs";
import { boundaryPrefix, recordSearchFollowup } from "./search-followups.mjs";

export { readOnlyShell, summarizeDependencyFeed } from "./feed-dependency.source.mjs";
export { recordSearchFollowup } from "./search-followups.mjs";

const EVENTS = new Set(["SessionStart", "UserPromptSubmit", "SubagentStart", "PostToolUse"]);
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const QUIET_MS = 150;
// Leave room to count a producer cutoff and hand existing packet items to the host.
const SAVE_WRITE_RESERVE_MS = 12;
// Dependency file checks stop early enough to recheck the claim and write stdout.
const DEPENDENCY_RESERVE_MS = 25;
// Payloads above the normal cap are parsed only to mark a possibly-writing boundary.
const OVERSIZED_BYTES = 8 * 1024 * 1024;
// A byte ceiling is deliberately conservative across native model tokenizers.
const MAX_OUTPUT = FEED_PACKET_BYTES;
const GAP = "Context gap; recheck files.\n";
const emissions = new WeakMap();
const pendingSaves = new WeakMap();

function record(value) {
	return value && typeof value === "object" && !Array.isArray(value);
}
function pathReference(value, checkout) {
	if (typeof value !== "string" || value.length > 4096 || /[\0\r\n]/.test(value)) return null;
	const candidate = isAbsolute(value) ? relative(checkout, value) : value;
	if (
		!candidate ||
		isAbsolute(candidate) ||
		candidate.split(/[\\/]/).some((part) => !part || part === ".." || part === ".git") ||
		candidate.length > 240
	)
		return null;
	return candidate.split(sep).join("/");
}
function failed(response) {
	return (
		record(response) &&
		(response.isError === true || response.is_error === true || response.success === false)
	);
}
function responseTexts(response, allowArray = false) {
	if (typeof response === "string") return [response];
	const blocks = allowArray && Array.isArray(response) ? response : response?.content;
	return Array.isArray(blocks)
		? blocks.flatMap((item) =>
				item?.type === "text" && typeof item.text === "string" ? [item.text] : [],
			)
		: [];
}
function matchesVerifiedRepo(value, repo, allowShort) {
	if (typeof value !== "string" || !repo) return false;
	const slug = repo.toLowerCase();
	const selector = value.toLowerCase();
	return selector === slug || (allowShort && selector === slug.split("/")[1]);
}
// A native Claude file result names its absolute path. If that path is missing,
// noncanonical or on another checkout, it cannot corroborate this file's callback.
function confirmedClaudeFile(requested, reported, checkout) {
	if (requested !== reported || typeof reported !== "string" || !isAbsolute(reported)) return false;
	if (!pathReference(reported, checkout)) return false;
	try {
		return realpathSync(reported) === reported;
	} catch {
		return false;
	}
}
// The opt-in pilot is qualified separately from the existing feed and preview.
function savePilotEnabled(client, profile) {
	return (
		process.platform === "darwin" &&
		process.env.PHARAOH_NATIVE_SIBLING_SAVES === "1" &&
		profile.admit &&
		client === "claude-code" &&
		profile.pilotHostVersion === "2.1.328"
	);
}
// These two successful native Claude results name the actual saved path. Never
// infer the writer of sampled bytes. Codex 0.166.0 does not attest locality.
function verifiedNativeSave(payload, client, checkout, toolUseId) {
	if (client !== "claude-code" || !toolUseId) return null;
	const r = payload.tool_response;
	const input = payload.tool_input;
	if (!record(r) || !record(input) || failed(r) || r.userModified !== false) return null;
	if (!Array.isArray(r.structuredPatch)) return null;
	const write =
		payload.tool_name === "Write" &&
		((r.type === "create" && r.originalFile === null) ||
			(r.type === "update" && typeof r.originalFile === "string")) &&
		typeof input.content === "string" &&
		input.content === r.content;
	const edit =
		payload.tool_name === "Edit" &&
		typeof r.originalFile === "string" &&
		typeof input.old_string === "string" &&
		input.old_string === r.oldString &&
		typeof input.new_string === "string" &&
		input.new_string === r.newString &&
		typeof r.replaceAll === "boolean" &&
		(input.replace_all ?? false) === r.replaceAll;
	if (!(write || edit) || !confirmedClaudeFile(input.file_path, r.filePath, checkout)) return null;
	try {
		if (!lstatSync(r.filePath).isFile() || resolveFeedCheckout(dirname(r.filePath)) !== checkout)
			return null;
		return [pathReference(r.filePath, checkout)];
	} catch {
		return null;
	}
}
function observation(payload, client, checkout, repo) {
	if (failed(payload.tool_response)) return null;
	const input = record(payload.tool_input) ? payload.tool_input : {};
	const selected = observedSelection(payload, input, client, repo, checkout);
	if (!selected) return null;
	const paths = [
		...new Set(selected.paths.map((value) => pathReference(value, checkout)).filter(Boolean)),
	];
	return paths.length && paths.length <= 20
		? { paths, kind: selected.kind, qualified: selected.qualified === true }
		: null;
}
function observedSelection(payload, input, client, repo, checkout) {
	const tool = payload.tool_name;
	if (client === "claude-code" && ["Read", "Edit", "Write", "MultiEdit"].includes(tool)) {
		// Preserve normal file interest, but link later work only with a matching native result.
		const response = payload.tool_response;
		const completedPath = tool === "Read" ? response?.file?.filePath : response?.filePath;
		return {
			paths: [input.file_path],
			kind: tool === "Read" ? "read" : "edit",
			qualified: confirmedClaudeFile(input.file_path, completedPath, checkout),
		};
	}
	if (client === "codex" && tool === "apply_patch") return patchSelection(payload, input);
	// Workers often read with `cat` (debug-share 9eeb7dec: a report on src/provider.mjs never
	// reached the worker that had only cat'ed it). Unqualified: interest only, no follow-up credit.
	if (client === "claude-code" && tool === "Bash")
		return { paths: shellReadPaths(input.command, payload.cwd, checkout), kind: "read" };
	return { paths: [pharaohFileSelector(tool, input, repo)], kind: "read" };
}
function patchSelection(payload, input) {
	const patch = typeof input.command === "string" ? input.command : input.patch;
	if (
		typeof patch !== "string" ||
		patch.length > 64_000 ||
		!patch.startsWith("*** Begin Patch\n") ||
		!responseTexts(payload.tool_response).some((text) =>
			/^Success\. Updated the following files:/m.test(text),
		)
	)
		return null;
	return {
		paths: [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)].map(
			(match) => match[1],
		),
		kind: "edit",
		// Codex 0.166.0 can patch a remote executor. Its PostToolUse payload has
		// no executor identity and may report the local hook host's fallback cwd.
		// Even matching success rows cannot corroborate a change to this checkout.
		qualified: false,
	};
}
function pharaohFileSelector(tool, input, repo) {
	if (
		// Beside the desktop app's own copy, the lookup goes to the readiness tool.
		(tool === "mcp__pharaoh__get_blast_radius" ||
			(tool === "mcp__pharaoh__pharaoh_local_worktree_status" && input.local_context)) &&
		input.entity_type === "file" &&
		matchesVerifiedRepo(input.repo, repo, input.scope !== "hosted")
	)
		// A file selector establishes interest, without asserting anything from the tool response.
		return input.entity;
	if (
		tool === "mcp__pharaoh__search_functions" &&
		matchesVerifiedRepo(input.repo, repo, false) &&
		typeof input.file === "string" &&
		input.file.includes("/")
	)
		// The hosted search also accepts substrings. Observe only path-shaped selectors.
		return input.file;
	return null;
}
function hostedModuleWatch(payload, client, repo) {
	const input = payload.tool_input;
	const response = payload.tool_response;
	if (
		payload.tool_name !== "mcp__pharaoh__get_module_context" ||
		!record(input) ||
		failed(response) ||
		!matchesVerifiedRepo(input.repo, repo, false) ||
		!isHostedFeedModule(input.module)
	)
		return null;
	if (client === "claude-code" && Array.isArray(response))
		return contentArrayWatch(response, repo, input.module);
	if (!record(response?._meta)) return null;
	const watch = boundHostedModuleWatch(response._meta[HOSTED_MODULE_WATCH_KEY], input);
	return watch?.repo === repo ? watch.module : null;
}
function contentArrayWatch(response, repo, module) {
	if (response.length < 2) return null;
	const expected = hostedModuleWatchText(repo, module);
	let found = false;
	for (const block of response) {
		if (failed(block)) return null;
		if (typeof block?.text !== "string" || !block.text.startsWith(HOSTED_MODULE_WATCH_PREFIX))
			continue;
		if (found || !isExactWatchBlock(block, expected)) return null;
		found = true;
	}
	return found ? module : null;
}
function isExactWatchBlock(block, expected) {
	return (
		record(block) &&
		block.type === "text" &&
		Object.keys(block).length === 2 &&
		block.text === expected
	);
}
function shareReceipt(payload, client) {
	if (payload.tool_name !== "mcp__pharaoh__pharaoh_share" || failed(payload.tool_response))
		return null;
	for (const text of responseTexts(payload.tool_response, client === "claude-code")) {
		if (text.length > 1024) continue;
		try {
			const value = JSON.parse(text);
			if (
				value?.version === 1 &&
				value.state === "awaiting_child_hook" &&
				typeof value.receiptId === "string" &&
				/^[a-f0-9-]{36}$/.test(value.receiptId)
			)
				return value.receiptId;
		} catch {
			/* Not a structured successful local receipt. */
		}
	}
	return null;
}

/** Process one verified native boundary, returning bounded additionalContext or a quiet null. */
export function runNativeFeedHook(payload, options) {
	const started = options?.startedAt ?? performance.now();
	const now = options?.now ?? Date.now;
	// Launching needs time left; delivery stops once none is. Both read the same clock.
	const quiet = () => performance.now() - started < QUIET_MS;
	const late = () => performance.now() - started >= QUIET_MS;
	const saveCutoff = () => performance.now() - started >= QUIET_MS - SAVE_WRITE_RESERVE_MS;
	const dependencyCutoff = () => performance.now() - started >= QUIET_MS - DEPENDENCY_RESERVE_MS;
	try {
		if (!options) return null;
		// A failed call never gets context; with the dependency feed on it only marks a possible write.
		if (payload?.hook_event_name === "PostToolUseFailure") {
			markBoundary(payload, options, dependencyFailureCandidate(payload));
			return null;
		}
		options = {
			...options,
			hostInstance: options.hostInstance ?? nativeSaveHostInstance(options.client),
		};
		const boundary = admittedBoundary(payload, options, now);
		if (!boundary) return null;
		const { checkout, cohort, profile } = boundary;
		// A sibling's hook may hold the cohort lock; wait for it only while this hook has time.
		const store = createFeedStore({ ...options, late });
		const rootId = payload.session_id;
		store.registerFeedRoot({
			cohort,
			rootId,
			checkout,
			basis: profile.basis,
			exactVersion: profile.exactVersion,
		});
		const child =
			typeof payload.agent_id === "string" && ID.test(payload.agent_id) ? payload.agent_id : null;
		const recap = recapBoundary(payload, child);
		const job = maintenanceJob(options, boundary, rootId);
		const launch = options.launch ?? launchFeedMaintenance;
		const maintain = () => {
			if (quiet()) launch(job, now());
		};
		if (!child) {
			if (quiet()) store.recordRecapBoundary({ cohort, rootId, ...recap });
			maintain();
			return null;
		}
		const scope = { cohort, rootId, agentId: child };
		return childPacket({
			...boundary,
			payload,
			options,
			store,
			scope,
			recap,
			maintain,
			late,
			saveCutoff,
			dependencyCutoff,
			now,
		});
	} catch {
		return null;
	}
}

/**
 * A payload above the normal input cap gets no context. When the dependency feed is on,
 * a possibly-writing child boundary still leaves its ambiguity mark.
 */
export function recordOversizedNativeFeedBoundary(payload, options) {
	const event = payload?.hook_event_name;
	if (event !== "PostToolUse" && event !== "PostToolUseFailure") return false;
	// A completed typed save wrote; everything else is classified as a failed call would be.
	const saved =
		event === "PostToolUse" && ["Edit", "Write", "MultiEdit"].includes(payload.tool_name);
	return markBoundary(
		payload,
		options,
		saved ? { kind: "ambiguous" } : dependencyFailureCandidate(payload),
	);
}
/** Leave only the dependency mark for a boundary that delivers no context. */
function markBoundary(payload, options, candidate) {
	try {
		if (!options || !candidate) return false;
		const boundary = { ...payload, hook_event_name: "PostToolUse" };
		return Boolean(admittedBoundary(boundary, options, options.now ?? Date.now, candidate));
	} catch {
		return false;
	}
}

/** Canonical metadata from an admitted hook. Never forward tool input, output or a custom name. */
function recapBoundary(payload, child) {
	const event = payload.hook_event_name;
	// The supported clients omit the child identity on parent calls. Malformed child
	// identities and child-only boundaries without an identity remain unattributed.
	const incompleteChild =
		event === "SubagentStart" || payload.agent_id !== undefined || payload.agent_type !== undefined;
	const actor = child ? "worker" : incompleteChild ? "unknown" : "parent";
	if (event !== "PostToolUse") return { actor, event };
	const toolUseId = nativeIdentifier(payload.tool_use_id) ?? undefined;
	return { actor, event, tool: canonicalRecapTool(payload.tool_name), toolUseId };
}

function maintenanceJob(options, { cohort, signIn, checkout }, rootId) {
	return {
		client: options.client,
		registration: options.registration,
		server: options.server,
		serverArgv: options.serverArgv ?? [],
		cohort,
		signIn,
		checkout,
		rootId,
		home: options.home ?? homedir(),
		credentialsPath: options.credentialsPath,
	};
}

/** The boundary's sign-in, checkout, cohort and profile once it is admitted; otherwise null. */
function admittedBoundary(payload, options, now, forced) {
	if (!validBoundary(payload, options)) return null;
	const event = payload.hook_event_name;
	const signIn = readFeedSignInGeneration(options);
	const checkout = resolveFeedCheckout(payload.cwd);
	if (!signIn || !checkout || !feedServerOrigin(options.server)) return null;
	const cohort = deriveFeedCohortKey({ ...options, signIn, checkout });
	if (!cohort) return null;
	const profile = resolveFeedProfile({
		...options,
		cohort,
		event,
		now: now(),
		checkedSignIn: signIn,
	});
	const dependency = dependencyIntent(payload, options, { checkout, cohort, profile }, now, forced);
	if (forced) return dependency?.mark ? { dependency } : null;
	return profile.admit ? { event, signIn, checkout, cohort, profile, dependency } : null;
}

/**
 * Classify a child boundary for the dependency feed and, when it may have written files,
 * mark it first. A transient admission gap (no live connection yet) still marks, so a
 * skipped own write can never later look like someone else's change. Opt-outs do not.
 */
function dependencyIntent(payload, options, { checkout, cohort, profile }, now, forced) {
	const mode = dependencyFeedMode(options.client, options);
	const agentId =
		typeof payload.agent_id === "string" && ID.test(payload.agent_id) ? payload.agent_id : null;
	// Switched off: write nothing, and let state from when it was on expire.
	if (!mode && payload.hook_event_name === "SubagentStart") pruneDependencyFeed(options, now());
	if (!mode || !agentId || !(profile.admit || profile.reason === "unavailable")) return null;
	const candidate = forced ?? dependencyCandidate(payload, options.client, checkout);
	if (!candidate) return null;
	const checkoutIdentity = feedCheckoutIdentity(checkout);
	if (!checkoutIdentity) return null;
	// A verified own write marks too: if its hook stops early, that edit must stay quiet.
	const mark =
		candidate.kind === "ambiguous" || candidate.kind === "write"
			? markDependencyIntent({
					options,
					cohort,
					rootId: payload.session_id,
					agentId,
					checkoutIdentity,
					now,
				})
			: null;
	return { mode, candidate, checkoutIdentity, mark };
}
function validBoundary(payload, options) {
	return (
		record(payload) &&
		options &&
		["codex", "claude-code"].includes(options.client) &&
		EVENTS.has(payload.hook_event_name) &&
		ID.test(payload.session_id ?? "") &&
		typeof payload.cwd === "string"
	);
}

/** A native child's packet: record its tool use, then drain what it may see while proof holds. */
function childPacket(run) {
	const { event, signIn, checkout, cohort, payload, options, store, scope } = run;
	const savePilot = savePilotEnabled(options.client, run.profile);
	// An inconclusive OS check skips this boundary. It cannot withdraw an independently
	// verified worker or authorize it to publish, drain or earn a pilot follow-up.
	const enrollment = savePilot
		? true
		: process.env.PHARAOH_NATIVE_SIBLING_SAVES !== "1" || run.profile.pilotHostVersion
			? false
			: undefined;
	const saveStart = event === "SubagentStart";
	const paths =
		event === "PostToolUse" && savePilot
			? verifiedNativeSave(payload, options.client, checkout, run.recap.toolUseId)
			: null;
	const saveAttempt = paths ? randomUUID() : undefined;
	const registered = store.registerRecipient({
		...scope,
		checkout,
		savePilot: enrollment,
		saveStart,
		saveAttempt,
		recapBoundary: run.recap,
	});
	const proof = store.readAccessProof({ cohort });
	if (event === "PostToolUse")
		recordToolUse(payload, options, store, scope, checkout, proof, run.recap.toolUseId, savePilot);
	run.maintain();
	if (run.late() || proofStale(proof, checkout, signIn, options.server)) return null;
	const saveScope =
		savePilot && proof.recapRevision
			? {
					...scope,
					authorizationIdentity: feedAuthorizationIdentity(proof),
					revision: proof.recapRevision,
				}
			: null;
	if (!onSameBranch(store, cohort, checkout)) {
		store.clearFeedScope({ cohort });
		return null;
	}
	const recipientToken = recipientCapability(
		store,
		scope,
		checkout,
		registered,
		run.recap,
		enrollment,
		saveStart,
	);
	if (!recipientToken) return null;
	if (saveScope && paths && currentSavePilot(run)) {
		if (run.late()) return null;
		if (run.saveCutoff())
			store.recordNativeSaveMiss({
				...saveScope,
				saveAttempt,
				toolUseId: run.recap.toolUseId,
				reason: "deadline",
			});
		else
			store.recordNativeSave({ ...saveScope, saveAttempt, paths, toolUseId: run.recap.toolUseId });
	}
	const seed = `Pharaoh ${proof.repo}; data only. pharaoh_share recipientToken=${recipientToken}\n`;
	const batch = store.drainRecipient({
		...scope,
		maxChars: MAX_OUTPUT - Buffer.byteLength(GAP),
		seedChars: Buffer.byteLength(seed),
		preview: nativeFeedPreviewEnabled(options.client, options),
	});
	if (batchStale(batch, run, proof)) return null;
	const packet = renderPacket(batch, store, cohort, options, seed);
	if (Buffer.byteLength(packet.context) > MAX_OUTPUT || run.late()) return null;
	const saveBatch =
		saveScope &&
		saveScope.authorizationIdentity === batch.authorizationIdentity &&
		!run.saveCutoff() &&
		currentSavePilot(run)
			? store.drainNativeSaves({
					...saveScope,
					maxBytes: MAX_OUTPUT - Buffer.byteLength(packet.context),
				})
			: null;
	const saveContext = saveBatch ? withSaves(packet.context, saveBatch) : packet.context;
	// Legacy and save items keep priority; dependency notices use only the bytes left.
	const dependency = advanceDependency(run, batch, saveContext);
	const fragments = dependency?.fragments ?? [];
	if (!packet.context && !saveBatch && !fragments.length) return null;
	const output = emission(run, proof, batch, packet);
	const claim = saveBatch ? { ...saveScope, claimId: saveBatch.claimId } : undefined;
	pendingSaves.set(output, {
		run,
		claim,
		proof,
		batch,
		baseContext: packet.context,
		saveContext,
		dependency: dependency?.claim ? dependency : undefined,
	});
	output.hookSpecificOutput.additionalContext = combine(saveContext, fragments);
	return output;
}
const combine = (base, more) => [base, ...more].filter(Boolean).join("\n");
function withSaves(base, saveBatch) {
	let context = combine(base, saveBatch.paths.map(formatNativeSave));
	if (saveBatch.overflow > 0) {
		const extended = combine(context, [`${saveBatch.overflow} more saved paths pending.`]);
		if (Buffer.byteLength(extended) <= MAX_OUTPUT) context = extended;
	}
	return context;
}
/** Run the dependency step once legacy proof, branch and capability checks have passed. */
function advanceDependency(run, batch, context) {
	const dependency = run.dependency;
	if (!dependency || run.dependencyCutoff()) return null;
	return advanceDependencyFeed({
		options: run.options,
		cohort: run.cohort,
		rootId: run.scope.rootId,
		agentId: run.scope.agentId,
		checkout: run.checkout,
		checkoutIdentity: dependency.checkoutIdentity,
		authorization: batch.authorizationIdentity,
		candidate: dependency.candidate,
		mode: dependency.mode,
		mark: dependency.mark,
		maxBytes: MAX_OUTPUT - Buffer.byteLength(context) - (context ? 1 : 0),
		late: run.dependencyCutoff,
		now: run.now,
	});
}
function recordToolUse(payload, options, store, scope, checkout, proof, toolUseId, savePilot) {
	const observed = observation(payload, options.client, checkout, proof?.repo);
	if (observed) store.recordObservation({ ...scope, ...observed, toolUseId, savePilot });
	const receiptId = shareReceipt(payload, options.client);
	if (receiptId) store.consumeShareReceipt({ ...scope, receiptId });
	if (
		proof &&
		payload.tool_name === "mcp__pharaoh__get_module_context" &&
		nativeFeedPreviewEnabled(options.client, options)
	)
		recordModuleWatch(payload, options.client, store, scope);
}
function recordModuleWatch(payload, client, store, scope) {
	const { cohort } = scope;
	const authorizationIdentity = store.currentAuthorizationIdentity({ cohort });
	const watchProof = authorizationIdentity && store.readAccessProof({ cohort });
	const module = watchProof && hostedModuleWatch(payload, client, watchProof.repo);
	if (module && authorizationIdentity)
		store.recordHostedModuleWatch({ ...scope, module, authorizationIdentity });
}
function proofStale(proof, checkout, signIn, server) {
	return (
		!proof ||
		proof.checkout !== checkout ||
		proof.checkoutIdentity !== feedCheckoutIdentity(checkout) ||
		proof.signIn !== signIn ||
		proof.issuer !== feedServerOrigin(server)
	);
}
function onSameBranch(store, cohort, checkout) {
	return sameBranch(store.readProducerState({ cohort }), checkout);
}
function sameBranch(producer, checkout) {
	return (
		!producer || !Object.hasOwn(producer, "branch") || producer.branch === readFeedBranch(checkout)
	);
}
function recipientCapability(
	store,
	scope,
	checkout,
	registered,
	recapBoundary,
	savePilot,
	saveStart,
) {
	let recipientToken = registered ? store.recipientCapability(scope) : null;
	if (!recipientToken) {
		// Maintenance can renew proof and replace the recipient scope after registration.
		store.registerRecipient({
			...scope,
			checkout,
			recapBoundary: registered ? undefined : recapBoundary,
			savePilot,
			saveStart,
		});
		recipientToken = store.recipientCapability(scope);
	}
	return recipientToken;
}
function batchStale(batch, { options, signIn, store, cohort, checkout, event, now }, proof) {
	if (!batch?.authorizationIdentity) return true;
	// One scope read answers both the authorization and the branch question.
	const scope = store.currentScope({ cohort });
	return (
		batch.authorizationIdentity !== scope?.authorizationIdentity ||
		proof.checkoutIdentity !== feedCheckoutIdentity(checkout) ||
		!sameBranch(scope.producer, checkout) ||
		!resolveFeedProfile({ ...options, cohort, event, now: now(), checkedSignIn: signIn }).admit ||
		// Read last, so a sign-in change during this check still marks the batch stale.
		readFeedSignInGeneration(options) !== signIn
	);
}
function renderPacket(batch, store, cohort, options, seed) {
	const hostedIds = batch.events.filter((entry) => entry.hosted).map((entry) => entry.id);
	const hostedCurrent = hostedIds.length
		? new Set(
				store.currentHostedModuleNoticeIds({
					cohort,
					authorizationIdentity: batch.authorizationIdentity,
					ids: hostedIds,
				}),
			)
		: undefined;
	const previewStillEnabled =
		(batch.hostedGap || batch.events.some((entry) => entry.previewOnly === true)) &&
		nativeFeedPreviewEnabled(options.client, options);
	const hostedGap = batch.hostedGap && previewStillEnabled;
	const visible = batch.events.filter(
		(entry) =>
			entry.previewOnly !== true ||
			(previewStillEnabled && (!entry.hosted || hostedCurrent?.has(entry.id))),
	);
	// Claims are independent. Only hide a fallback when its fact reached this packet.
	const enriched = new Set(
		visible
			.filter((entry) => entry.previewOnly === true && entry.kind === "fact" && entry.dedupeKey)
			.map((entry) => entry.dedupeKey),
	);
	const rendered = visible.filter(
		(entry) => entry.kind !== "invalidation" || !enriched.has(entry.dedupeKey),
	);
	let context = rendered.map(formatFeedEvent).join("\n");
	if (batch.gap || hostedGap) context = GAP + context;
	if (batch.seedNeeded) context = seed + context;
	return { context, hostedIds, hostedGap, rendered };
}
function emission({ event, checkout, store, cohort, scope }, proof, batch, packet) {
	const { context, hostedIds, hostedGap, rendered } = packet;
	const output = { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
	// A caller must confirm the successful stdout handoff; assembly is not emission.
	if (batch?.claimId)
		emissions.set(output, () => {
			if (
				proof.checkoutIdentity !== feedCheckoutIdentity(checkout) ||
				!onSameBranch(store, cohort, checkout)
			)
				return false;
			return store.markEmitted({
				...scope,
				claimId: batch.claimId,
				authorizationIdentity: batch.authorizationIdentity,
				hostedGap,
				renderedEventIds: rendered.map((entry) => entry.id),
				hostedNoticeIds: hostedIds.length
					? rendered.filter((entry) => entry.hosted).map((entry) => entry.id)
					: undefined,
			});
		});
	return output;
}

function currentSavePilot({ options, cohort, event, now }) {
	return savePilotEnabled(
		options.client,
		resolveFeedProfile({ ...options, cohort, event, now: now() }),
	);
}

/**
 * Recheck save and dependency claims just before stdout. A known dropped claim may retry
 * in its original scope; dependency notices also need the feed still switched on.
 */
export function prepareNativeFeedOutput(output) {
	const pending = pendingSaves.get(output);
	if (!pending) return false;
	const { run, claim, proof, batch, baseContext, saveContext, dependency } = pending;
	const baseCurrent = () =>
		!run.late() &&
		!batchStale(batch, run, proof) &&
		(!proof.recapRevision || readFeedHeadIdentity(run.checkout) === proof.recapRevision) &&
		!run.late();
	let context;
	if (
		claim &&
		currentSavePilot(run) &&
		run.store.isNativeSaveClaimCurrent(claim) &&
		Buffer.byteLength(saveContext) <= MAX_OUTPUT &&
		baseCurrent()
	)
		context = saveContext;
	else {
		if (claim) {
			run.store.releaseNativeSaveClaim(claim);
			delete pending.claim;
		}
		context = baseCurrent() ? baseContext : "";
	}
	if (dependency) {
		const combined = combine(context, dependency.fragments);
		const current =
			dependencyFeedMode(run.options.client, run.options) === "deliver" &&
			Buffer.byteLength(combined) <= MAX_OUTPUT &&
			isDependencyClaimCurrent(dependency.claim);
		// The recheck takes a lock and reads state: the base must still hold after it.
		const base = baseCurrent();
		if (current && base) context = combined;
		else {
			settleDependencyClaim(dependency.claim, false);
			delete pending.dependency;
		}
		if (!base) {
			if (pending.claim) {
				run.store.releaseNativeSaveClaim(pending.claim);
				delete pending.claim;
			}
			context = "";
		}
	}
	output.hookSpecificOutput.additionalContext = context;
	return Boolean(context);
}

/** Record stdout handoff once; this never claims that a model consumed or used the context. */
export function confirmNativeFeedEmission(output) {
	const complete = emissions.get(output);
	emissions.delete(output);
	const saved = pendingSaves.get(output);
	pendingSaves.delete(output);
	const base = complete?.() ?? false;
	const marked = saved?.claim && saved.run.store.markNativeSaveEmitted(saved.claim);
	const notified = saved?.dependency && settleDependencyClaim(saved.dependency.claim, true);
	return Boolean(base || marked || notified);
}

// Hook code rejects any argument it doesn't know, so a new signal from the registered
// command travels in its environment instead (PHARAOH_DEPENDENCY_HOOKS, set by feed-hooks.mjs).
function argumentsForHook(args) {
	const options = { server: "https://mcp.pharaoh.so", serverArgv: [] };
	for (let index = 0; index < args.length; index++) {
		const flag = args[index];
		if (flag === "--pharaoh-native-feed-v1") continue;
		if (!["--client", "--feed-registration", "--server"].includes(flag) || !args[index + 1])
			return null;
		const value = args[++index];
		if (flag === "--client") {
			if (options.client) return null;
			options.client = value;
		} else if (flag === "--feed-registration") {
			if (options.registration) return null;
			options.registration = value;
		} else {
			if (options.serverArgv.length) return null;
			options.server = value;
			options.serverArgv = ["--server", value];
		}
	}
	return options;
}

// Compare real paths, as the launcher does: a hook installed under a symlinked directory
// (macOS /var, a linked home) would otherwise never run.
function isEntrypoint() {
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (process.argv[1] && isEntrypoint()) {
	process.stdout.on("error", () => {});
	try {
		const bytes = Buffer.alloc(65_537);
		let length = 0;
		for (;;) {
			const count = readSync(0, bytes, length, bytes.length - length, null);
			if (!count) break;
			length += count;
			if (length > 65_536) break;
		}
		const options = argumentsForHook(process.argv.slice(2));
		// The dependency feed's hooks are registered: its default may deliver.
		if (options) options.dependencyHooks = process.env.PHARAOH_DEPENDENCY_HOOKS === "1";
		if (length <= 65_536) {
			if (options) options.startedAt = performance.now() - process.uptime() * 1000;
			const payload = JSON.parse(bytes.subarray(0, length).toString("utf8"));
			const output = runNativeFeedHook(payload, options);
			if (output && prepareNativeFeedOutput(output))
				process.stdout.write(`${JSON.stringify(output)}\n`, (error) => {
					if (!error) confirmNativeFeedEmission(output);
				});
			// Counted after the feed's output is settled, so it never spends the feed's budget.
			// It needs only runtime enrollment, not a mapped checkout or feed admission.
			if (options) recordSearchFollowup(payload, options, Date.now());
		} else if (options) {
			recordSearchFollowup(
				boundaryPrefix(bytes.subarray(0, length).toString("utf8")),
				options,
				Date.now(),
			);
		}
		if (length > 65_536 && options && dependencyFeedMode(options.client, options)) {
			// Too large for context, but a large Write, Edit or shell result may still change files.
			const chunks = [bytes.subarray(0, length)];
			let total = length;
			const chunk = Buffer.alloc(1_048_576);
			for (;;) {
				const count = readSync(0, chunk, 0, chunk.length, null);
				if (!count) break;
				total += count;
				if (total > OVERSIZED_BYTES) break;
				chunks.push(Buffer.from(chunk.subarray(0, count)));
			}
			if (total <= OVERSIZED_BYTES)
				recordOversizedNativeFeedBoundary(
					JSON.parse(Buffer.concat(chunks).toString("utf8")),
					options,
				);
		}
	} catch {
		/* Native hooks are optional and always quiet on failure. */
	}
}
