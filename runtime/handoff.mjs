/** Installed, on-device checkpoint commands. Only the verified repo slug goes to authority. */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import { safeRecap } from "../project-memory/execute-turn.mjs";
import { memoryOff } from "../project-memory/graph-cues.mjs";
import { comparePortableCheckout } from "../project-memory/handoff-portable.mjs";
import {
	acknowledgeHandoffManifest,
	acknowledgeLegacyHandoffManifest,
	activeHandoffTask,
	admitHandoff,
	advanceConflictingHandoffManifest,
	committedHandoffEdit,
	continueHandoff,
	DETACHED_SCOPE,
	describeHandoff,
	discardHandoffReservations,
	finishHandoff,
	handoffManifest,
	handoffPass,
	handoffRetirementPending,
	handoffRetirementTarget,
	hasNativeManagerSession,
	initializeHandoffDraft,
	legacyHandoffManifest,
	localHandoffTaskIds,
	nativeManagerLaunch,
	nativeManagerRoute,
	openHandoff,
	reconcileLegacyHandoff,
	reserveHandoffEdit,
	retireHandoff,
	saveHandoff,
	settleHandoffEdit,
	unmanagedHandoffReader,
	withHandoffManagerState,
} from "../project-memory/handoff-store.mjs";
import { conversationMemoryBinding, sessionLocalSensitivity } from "../project-memory/local.mjs";
import {
	HandoffAuthorityRevoked,
	HandoffPublicationDeferred,
	handoffWindowDelay,
	PilotError,
	PROJECT_MEMORY_ORIGIN,
	REFUSAL_PATIENCE_MS,
	reserveHandoffLaunch,
} from "../project-memory/memory-api.mjs";
import { readHookPreferences } from "../project-memory/preferences.mjs";
import {
	continuationRequest,
	discardHandoffCheckoutDrafts,
	extendRequest,
	handoffCallSettled,
	handoffTurnOpen,
	isHandoffContinuation,
	pendingHandoffLocator,
	pendingHandoffTurn,
	screenHandoffPrompt,
	withLegacyHandoffDraft,
} from "./handoff-pending.mjs";
import {
	claimLockedHandoffLine,
	lockedHandoffPlan,
	NO_BRANCH,
	parseHandoffTaskArgs,
	REBASING,
	runHandoffTasks,
} from "./handoff-tasks.mjs";
import {
	captureHandoffTranscript,
	displayHandoffCards,
	mergeHandoffTranscript,
	projectHandoffCards,
} from "./handoff-transcript.mjs";
import { pharaohFetch } from "./pharaoh-tls.mjs";
import { nativeIdentifier, runtimeUuid } from "./runtime-native.mjs";
import {
	ensurePrivateDirectory,
	privatePath,
	readRuntimeJSON,
	runtimeLock,
	serverOrigin,
	writeRuntimeJSON,
} from "./runtime-storage.mjs";

const NOTICE = [
	"Pharaoh Handoff can save your task after a verified edit. The task and Git evidence stay on this device.",
	"Pharaoh sends the repo name and opaque task metadata to check access, plan, and counts. With Pro or an active trial, you can reopen the task on this checkout if you still have access.",
	"Send Pharaoh handoff consent to enable it, then Pharaoh handoff resume to reopen a saved task.",
].join("\n\n");
const RETRY = "Send the Handoff command again in a new turn.";
const EDIT_MS = 5 * 60_000;
const EXPIRED_EDIT =
	"The time to confirm this edit expired. Stop all work here and check your files. To clear all pending drafts in this checkout, send Pharaoh handoff off. Then send Pharaoh handoff setup.";
const RESTATE =
	"Handoff didn't save this request. Restate the task in plain language, without private details or pasted text, then make a verified edit.";
const SETUP =
	"Send Pharaoh handoff setup in this session and read the notice before sending Pharaoh handoff consent.";
const MIGRATION_NOTICE =
	"Update every client before saving or organizing tasks. Older versions cannot read the new format.";
const proResume = (setup) =>
	`For Pro, open ${setup} with the account that saved the work. With Pro or an active trial, send Pharaoh handoff resume`;
const UPGRADE_NOTICE =
	"Older clients won’t be able to read saved tasks on this device after this change. Update those clients first. To continue, send this command.";
const SYNTAX =
	"Send Pharaoh handoff setup or Pharaoh handoff resume. To open a specific revision, add a space and its 32-character pin after resume.";
const CHECKPOINT =
	"Start with Pharaoh handoff checkpoint. For updates, keep the same task ID after checkpoint on the first line. Put JSON with task, nextAction and selector (file:function) on the next line.";
const UNCHECKED = "Handoff couldn't check access to this repo, so it";
const REPLY_MS = 300;
// How long one background process has to send a task list before another may start.
const LIST_SEND_MS = 15_000;
const LOST_MESSAGE = `${UNCHECKED} won't save this message's edits. To save them, send the message again.`;
const LOST_EDIT = `${UNCHECKED} didn't save this edit. The next edit tries again.`;
const LOST_START =
	"Handoff has no copy from before this edit, so it can't confirm what changed and saved nothing. The next edit tries again.";
const CARD_GAP = "card-evidence-unavailable";
const CARD_ID = /^[A-Za-z0-9_-]{32}$/;
const FULL_HEAD = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest = (parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function accessGuidance(error, sent, transportFailed) {
	if (transportFailed) return "Check your connection and try again in a new turn.";
	if (!(error instanceof PilotError)) return RETRY;
	switch (error.status) {
		case 401:
			// The client can also report 401 before sending a signed request.
			return sent
				? "Pharaoh rejected this sign-in. Sign in again and retry."
				: "Sign in to Pharaoh on this device, then try again.";
		case 404:
			// A neutral refusal does not establish that the repo exists.
			return "Check your Pharaoh account and access, then try again.";
		case 429:
			return "Pharaoh reached its request limit. Wait a moment and try again.";
		default:
			return RETRY;
	}
}

// Only format the validated command fields. Never relay the raw prompt,
// task titles, or saved content as instructions to the assistant.
function upgradeReply(request, result) {
	const { continuation, version } = result;
	const { action, until, purge, pins } = request;
	let command;
	if (!action) {
		command = `${request.operation} ${request.pin} --upgrade ${continuation}`;
	} else {
		const words = ["tasks", action];
		if (until) words.push("--until", until);
		if (purge) words.push("--purge");
		if (action === "delete") words.push("--version", version, "--confirm", continuation);
		else words.push("--version", continuation);
		if (pins) words.push("--", ...pins);
		command = words.join(" ");
	}
	return {
		status: "confirm",
		instruction:
			"Show message verbatim once in your normal reply with the command on its own line. Do not run it. Wait for a new user submission.",
		message: [result.message, UPGRADE_NOTICE, "Pharaoh handoff " + command]
			.filter(Boolean)
			.join("\n"),
	};
}

// Both plain spellings parse to just { action: "list" }. Filtered reads and
// discovery still need the catalog's compatibility notice.
function nativeTaskReply(args, result, setup) {
	if (result.continuation) return upgradeReply(args, result);
	if (args.action !== "list" || Object.keys(args).length !== 1 || result.status !== "ok")
		return result;
	const { migrationRequired, message, ...rest } = result;
	const page = migrationRequired === true && message === MIGRATION_NOTICE ? rest : result;
	if (page.canOpen !== false || page.message || !page.counts) return page;
	const { ready, later, archived, finished } = page.counts;
	if (ready > 0) return { ...page, message: `${proResume(setup)} here.` };
	if (ready === 0 && (later > 0 || archived > 0 || finished > 0))
		return { ...page, message: `Open ${setup} for Pro.` };
	return page;
}

// Build the restricted reply from the count and opaque pin only. Never echo
// an unrecognized pin, or point a reader at a different task after a miss.
function resumeSummary(selected, totals, canOpen, requestedPin, setup) {
	if (selected.status === "available") {
		return {
			status: "locked",
			...totals,
			pin: selected.pin,
			message: `${proResume(setup)} ${selected.pin} here.`,
		};
	}
	if (selected.status !== "missing") return { status: selected.status, ...totals };
	if (requestedPin) {
		return {
			status: "missing",
			...totals,
			message:
				"Check the pin from the original checkout. There, send Pharaoh handoff resume followed by a space and the saved pin.",
		};
	}
	if (totals.count === 0) {
		return {
			status: "missing",
			...totals,
			message:
				"No saved tasks here. Check the original checkout or make a verified edit to save a task.",
		};
	}
	return {
		status: canOpen === true ? "missing" : "locked",
		...totals,
		message:
			canOpen === true
				? "Send Pharaoh handoff resume in the original checkout where you saved the task."
				: `${proResume(setup)} in the original checkout where you saved the task.`,
	};
}

const batchNumbers = [
	"all",
	"one",
	"two",
	"three",
	"four",
	"five",
	"six",
	"seven",
	"eight",
	"nine",
	"ten",
	"eleven",
	"twelve",
	"thirteen",
	"fourteen",
	"fifteen",
	"sixteen",
];

// Only a complete, direct takeover request may authorize the root to manage saved work.
// A quote, an excluded branch, or a separate instruction must never broaden the scope.
export function handoffPromptIntent(input) {
	if (
		input.hook_event_name !== "UserPromptSubmit" ||
		input.agent_id != null ||
		input.agent_type != null ||
		typeof input.prompt !== "string" ||
		input.prompt.length > 512 ||
		/[\r\n]/.test(input.prompt)
	)
		return;
	const prompt = input.prompt
		.trim()
		.toLowerCase()
		.replace(/[ \t]+/g, " ")
		.replaceAll("’", "'")
		.replace(
			/^(?:claude (?:froze|hit its limit|ran out of credits)|i (?:hit my limit|ran out of credits) (?:in|on) claude)[.,!] /,
			"",
		)
		.replace(
			/^(?:please |i want you to |i'd like you to |i need you to )?(?:use pharaoh(?: handoff)? to )?/,
			"",
		)
		.replace(/[.!]$/, "");
	const discovery =
		/^(?:show|list|find)(?: me)? (?:all )?(?:my )?(?:saved )?(?:work|sessions|tasks|handoffs) from (claude(?: code)?|codex)\??$/.exec(
			prompt,
		) ??
		/^what (?:work|tasks|sessions) (?:can i (?:resume|continue) from|did i leave in) (claude(?: code)?|codex)\??$/.exec(
			prompt,
		) ??
		/^(?:i want to )?(?:resume|continue|pick up) (?:my )?(?:work|where i left off) (?:from|in) (claude(?: code)?|codex|another agent)\??$/.exec(
			prompt,
		);
	if (discovery) {
		if (discovery[1] === "another agent") return { kind: "discover" };
		return { kind: "discover", sourceClient: discovery[1] === "codex" ? "codex" : "claude-code" };
	}
	if (["plan", "read-only"].includes(input.permission_mode)) return;
	const action =
		/^(?:pick up|resume|continue|take over|recover|bring over) (.+?)(?: in (?:this checkout|this repo|codex))?,? (?:and(?: then)?|then) (.+)$/.exec(
			prompt,
		);
	if (!action) return;
	const goal = action[2]
		.replace(/ without (?:me babysitting (?:it|them)|a recap|my help)$/, "")
		.replace(/ in codex$/, "");
	const completion =
		/^(manage|see|run|take|carry|finish|complete) (?:them|them all|it|the work|each one)(?: (.+))?$/.exec(
			goal,
		);
	if (!completion) return;
	if (completion[2]) {
		if (
			!/^(?:through(?: to)? completion|to completion|until (?:they're|they are|it's|it is) (?:done|finished|complete)|through|to the finish|all the way through)$/.test(
				completion[2],
			)
		)
			return;
	} else if (!["manage", "finish", "complete"].includes(completion[1])) return;
	const selection = action[1].replace(/^all (?:of )?/, "").replace(/^(?:my|the) /, "");
	const [first] = selection.split(" ");
	const count = /^[1-9]\d?$/.test(first) ? Number(first) : batchNumbers.indexOf(first);
	const explicit = count > 0 && count < batchNumbers.length;
	const source = explicit
		? selection.slice(first.length + 1).replace(/^of (?:my|the) /, "")
		: selection;
	if (
		!/^(?:saved )?(?:claude(?: code)? (?:sessions|chats|tasks|handoffs)|(?:sessions|chats|tasks|handoffs) from claude(?: code)?)$/.test(
			source,
		)
	)
		return;
	if (!explicit) return action[1].startsWith("all ") ? { kind: "manage", count: 0 } : undefined;
	return { kind: "manage", count };
}

function command(input) {
	if (input.hook_event_name !== "UserPromptSubmit" || typeof input.prompt !== "string") return;
	const prompt = input.prompt.trim();
	if (!/^pharaoh handoff\b/i.test(prompt)) return;
	const manager = /^pharaoh handoff manager(?:[ ]+([^\r\n]+)|\r?\n([^\r\n]+))?$/i.exec(prompt);
	if (manager) {
		try {
			return manager[2]
				? { operation: "manager", args: JSON.parse(manager[2]) }
				: { operation: "manager", tokens: manager[1]?.split(/ +/) ?? ["status"] };
		} catch {
			return { syntax: "Send Pharaoh handoff manager status." };
		}
	}
	const tasks = /^pharaoh handoff tasks(?: +([A-Za-z0-9_ -]+))?$/i.exec(prompt);
	if (tasks) {
		const args = parseHandoffTaskArgs(tasks[1]?.split(/ +/) ?? []);
		return args
			? { operation: "tasks", args }
			: { syntax: "Send Pharaoh handoff tasks to review saved tasks." };
	}
	const upgrade = /^pharaoh handoff (done|withdraw) ([\w-]{32}) --upgrade ([\w-]{32})$/i.exec(
		prompt,
	);
	if (upgrade) return { operation: upgrade[1].toLowerCase(), pin: upgrade[2], upgrade: upgrade[3] };
	const handback = /^pharaoh handoff resume ([\w-]{32}) ([\w-]{32})$/i.exec(prompt);
	if (handback) return { operation: "resume", pin: handback[1], handbackRef: handback[2] };
	const match = /^pharaoh handoff ([\w-]+)(?: ([\w-]{32}))?(?:\r?\n([\s\S]+))?$/i.exec(prompt);
	// Keep syntax and recovery together. Only known actions can appear in a reply.
	const operation = /^pharaoh handoff ([\w-]+)(?=\s|$)/i.exec(prompt)?.[1].toLowerCase();
	const [, , pin, body] = match ?? [];
	const request = { operation, pin, body };
	switch (operation) {
		case "setup":
		case "consent":
		case "off":
			return match && !pin && !body
				? request
				: { syntax: `Send Pharaoh handoff ${operation} on its own.` };
		case "child":
			return pin && body
				? request
				: {
						syntax:
							"Send Pharaoh handoff child PARENT_PIN and put the new coding task on the next line.",
					};
		case "checkpoint":
			return match && body ? request : { syntax: CHECKPOINT };
		case "resume":
			return match && !body ? request : { syntax: SYNTAX };
		case "done":
		case "withdraw":
			return pin && !body
				? request
				: {
						syntax: `Send Pharaoh handoff ${operation} followed by a space and the 32-character pin.`,
					};
		case "suggest-card":
		case "withdraw-card": {
			if (pin && body) return request;
			const field = operation === "suggest-card" ? "card text" : "card ID";
			return {
				syntax: `Send Pharaoh handoff ${operation} followed by a space and the 32-character pin. Put the ${field} on the next line.`,
			};
		}
		default:
			return { syntax: SYNTAX };
	}
}

function authoredTask(body) {
	if (Buffer.byteLength(body) > 3_200) return;
	let value;
	try {
		value = JSON.parse(body);
	} catch {
		return;
	}
	const { task, nextAction, selector } = value ?? {};
	if (
		!value ||
		Object.keys(value).length !== 3 ||
		typeof task !== "string" ||
		!task.trim() ||
		task.length > 1_000 ||
		!safeRecap(task) ||
		typeof nextAction !== "string" ||
		!nextAction.trim() ||
		nextAction.length > 1_000 ||
		!safeRecap(nextAction) ||
		typeof selector !== "string" ||
		!/^[\w@./-]{1,256}:[\w$.]{1,256}$/.test(selector) ||
		selector
			.split(":")[0]
			.split("/")
			.some((part) => !part || part === "." || part === ".." || part === ".git")
	)
		return;
	return { task: task.trim(), nextAction: nextAction.trim(), selector };
}

function installationFor(entry, origin, scope) {
	return digest(["handoff-v1", entry, origin, scope]);
}

// A worker may publish after the async route lookup and before we acquire the
// request window. Only absence is safe here. Never interpret a locator as authority.
function noManagerLocator(home, destination) {
	const name = `route-${createHash("sha256").update(destination).digest("hex")}.json`;
	try {
		lstatSync(join(memoryClientRoot(home), "handoff-v1", name));
		return false;
	} catch (error) {
		return error.code === "ENOENT";
	}
}

// A local turn can expire before its supervised worker exits. This lookup
// can only require admission. It cannot grant access or authorize an edit.
export async function assignedHandoffEditor(entry, origin, scope, options) {
	if (!options.destination || !options.sessionRef) return false;
	let installation = installationFor(entry, origin, scope);
	if (scope.kind === "local") {
		const { managerRouteHint } = await import("./handoff-workers.mjs");
		const locator = await managerRouteHint(options.home, options.destination).catch(
			() => undefined,
		);
		if (locator) installation = locator.installation;
	}
	return hasNativeManagerSession(installation, options);
}

function memoryAllowed(home, client) {
	if (!["codex", "claude-code"].includes(client)) return false;
	try {
		const preference = readHookPreferences(home)[client];
		return preference?.memory !== false && preference?.capture !== false;
	} catch {
		return false;
	}
}

function consentOwner(authority) {
	return digest([
		authority.actor,
		authority.tenantId,
		authority.installationId,
		authority.githubRepoId,
		authority.repoAccessEpoch,
	]);
}

// A pending request identifies an explicit native prompt. It cannot stand in
// for a catalog grant. Its digest binds the caller, checkout and existing
// consent to this sign-in without saving the prompt, reference or credential.
const REQUEST_TTL = 5 * 60_000;
function requestDigest(signIn, grant, ref, { count, expires }, { owner, generation }, source) {
	if (!runtimeUuid(signIn)) return;
	const { root, branch, head, repo, checkout, localInstallation } = source;
	return createHmac("sha256", signIn)
		.update(
			JSON.stringify([
				"handoff-request-v1",
				grant,
				ref,
				count,
				expires,
				owner,
				generation,
				root,
				branch,
				head,
				repo,
				checkout,
				localInstallation,
			]),
		)
		.digest("hex");
}

// Two independent prompts fit the existing 512-byte consent record. Keep
// the original slot readable and never evict a live request for a new one.
function pendingRequests(record) {
	const now = Date.now();
	return [record.pending, record.pendingNext].filter(
		(entry) =>
			Number.isSafeInteger(entry?.expires) &&
			entry.expires > now &&
			entry.expires <= now + REQUEST_TTL &&
			Number.isSafeInteger(entry.count) &&
			entry.count >= 0 &&
			entry.count <= 16 &&
			typeof entry.digest === "string" &&
			/^[a-f0-9]{64}$/.test(entry.digest),
	);
}

function pendingBatch(session, ref, grant) {
	const scope = session.taskScope;
	const choice = choiceAt(session.home, scope.localInstallation, scope.checkout);
	const authorized = () => {
		const record = choice.read();
		if (
			session.client !== "codex" ||
			!session.current() ||
			!session.nativeReady ||
			!session.canOpen ||
			!activeChoice(record) ||
			record.generation !== session.generation ||
			record.owner !== consentOwner({ ...scope, actor: scope.actorId })
		)
			return;
		const signIn = session.pendingSignIn?.();
		const source = { ...scope, root: session.root, head: session.head };
		return pendingRequests(record).find(
			(entry) =>
				entry.digest === requestDigest(signIn, grant, ref, entry, record, source) &&
				entry.expires > Date.now(),
		);
	};
	const pending = authorized();
	if (pending)
		return { grant, count: pending.count, current: () => authorized()?.digest === pending.digest };
}

function activeChoice(record) {
	return record?.status === "enabled" || record?.status === "automatic";
}

function validChoice(record) {
	if (record?.status === "off") return true;
	const digestField = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
	if (record?.status === "noticed")
		return (
			digestField(record.sessionRef) && (record.owner === undefined || digestField(record.owner))
		);
	return activeChoice(record) && digestField(record.owner) && runtimeUuid(record.generation);
}

function enabled(choice, owner, generation) {
	const latest = choice.read();
	return activeChoice(latest) && latest.owner === owner && latest.generation === generation;
}

// Only null means lock contention. Refusals, invalidation and storage errors are final.
async function retryBusyLock(deadline, attempt, budgetMs = 500, intervalMs = 15) {
	const until = Math.min(deadline, performance.now() + budgetMs);
	while (performance.now() < until) {
		const result = attempt();
		if (result !== null) return result;
		await delay(intervalMs);
	}
}

// Two readers can meet at the shared prompt registry before either sends a request.
// Retry only the original, unissued grant for a direct, unmanaged resume.
export async function retryResumeGrant(input, options, issue) {
	const {
		client,
		entry,
		scope,
		home,
		server,
		credentials,
		checkout,
		analysis,
		analyzer,
		deadline,
	} = options;
	const request = command(input);
	const binding = conversationMemoryBinding(client, input.session_id);
	if (
		request?.operation !== "resume" ||
		request.pin ||
		!binding ||
		input.agent_id != null ||
		input.agent_type != null ||
		["plan", "read-only"].includes(input.permission_mode)
	)
		return;
	const origin = new URL(server ?? PROJECT_MEMORY_ORIGIN).origin;
	if (new URL(credentials.sse_url).origin !== origin) return;
	const installation = installationFor(entry, origin, scope);
	const choice = choiceAt(home, installation, checkout.worktreeId);
	const saved = choice.read();
	if (!activeChoice(saved)) return;
	const route = { home, destination: checkout.root, sessionRef: binding.sessionRef };
	const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
	const read = () => analysis.readHandoffCheckout(checkout, analyzer, signal);
	const { first } = options;
	if (first?.worktreeId !== checkout.worktreeId || !FULL_HEAD.test(first.head)) return;
	const granted = await retryBusyLock(deadline, () => {
		const at = read();
		if (
			at?.worktreeId !== first.worktreeId ||
			at.head !== first.head ||
			at.branch !== first.branch ||
			!memoryAllowed(home, client) ||
			!enabled(choice, saved.owner, saved.generation) ||
			!unmanagedHandoffReader(installation, route) ||
			!noManagerLocator(home, checkout.root)
		)
			return;
		return issue();
	});
	if (granted)
		return { ...first, root: checkout.root, owner: saved.owner, generation: saved.generation };
}

async function resolveChoice(choice, saved, owner, current, deadline) {
	if (saved !== undefined) return activeChoice(saved) && saved.owner === owner ? saved : undefined;
	return retryBusyLock(deadline, () =>
		choice.update((write) => {
			const latest = choice.read();
			if (!current() || performance.now() >= deadline) return;
			if (latest !== undefined)
				return activeChoice(latest) && latest.owner === owner ? latest : undefined;
			// Automatic capture and affirmative legacy consent have distinct provenance.
			const record = { status: "automatic", owner, generation: randomUUID() };
			write(record);
			return record;
		}),
	);
}

function choiceAt(home, localInstallation, checkout) {
	const directory = memoryClientRoot(home);
	const file = `handoff-choice-${digest([localInstallation, checkout])}.json`;
	return {
		read() {
			try {
				privatePath(join(home, ".pharaoh"), true);
				privatePath(directory, true);
				privatePath(join(directory, file));
			} catch (error) {
				// Only absence is eligible for automatic activation. An observed file
				// must survive the bounded private read, including concurrent replacement.
				return error.code === "ENOENT" ? undefined : null;
			}
			const record = readRuntimeJSON(join(directory, file), 512);
			return validChoice(record) ? record : null;
		},
		update(operation) {
			ensurePrivateDirectory(join(home, ".pharaoh"));
			ensurePrivateDirectory(directory);
			return runtimeLock(
				directory,
				() => operation((value) => writeRuntimeJSON(directory, file, value, 512)),
				Date.now(),
				10_000,
				`${file}.lock`,
			);
		},
	};
}

/**
 * A local native entry point. No repo, credentials or saved content is rendered, and nothing is
 * requested. An account that can't open its saved tasks here gets their count, once a week.
 */
export function handoffSessionNotice(options) {
	const { client, home, scope, entry, origin, checkout, credentials, newChat, readCheckout } =
		options;
	if (!memoryAllowed(home, client)) return;
	const localInstallation = installationFor(entry, origin, scope);
	const saved = choiceAt(home, localInstallation, checkout.worktreeId).read();
	if (saved !== undefined && !activeChoice(saved)) return;
	const { account, due } = (saved && lockedHandoffPlan(home, checkout.repoSlug, credentials)) || {};
	if (account && saved.owner === consentOwner(account) && !memoryOff(credentials, home)) {
		// Only a chat that can show the line spends time reading Git.
		if (!newChat || !due) return;
		const branch = scopeBranch(readCheckout());
		const { count } = branch
			? describeHandoff(scopeFor(account, localInstallation, checkout, branch), { home })
			: { count: 0 };
		if (count > 0) {
			if (!claimLockedHandoffLine(home, checkout.repoSlug, credentials)) return;
			const [tasks, them] = count === 1 ? ["1 task", "it"] : [`${count} tasks`, "them"];
			return `Pharaoh saved ${tasks} here. Open ${them} with Pro: ${origin}/setup?utm_source=npx&utm_campaign=handoff`;
		}
	}
	return "If this account has access to Handoff in this checkout, Pharaoh can save progress on this device after verified edits. To reopen a saved task with Pro or an active trial, send Pharaoh handoff resume. Send Pharaoh handoff tasks to choose saved work.";
}

// An ordinary checkout's name for its saved work. A rebase only borrows the checkout, so it has none.
function scopeBranch(at) {
	return at?.branch ?? (at && !at.rebasing ? DETACHED_SCOPE : undefined);
}

function scopeFor(authority, localInstallation, checkout, branch) {
	const { actor, tenantId, installationId, githubRepoId, repoAccessEpoch } = authority;
	return {
		localInstallation,
		actorId: actor,
		tenantId,
		installationId,
		githubRepoId,
		repoAccessEpoch,
		repo: checkout.repoSlug,
		branch,
		checkout: checkout.worktreeId,
	};
}

/** Bind a reviewed move to this managed checkout and its live Premium owner. */
export async function handoffMoveConsent(options) {
	if (options.authority?.canOpen !== true) return;
	return handoffCatalogConsent(options);
}

export async function handoffCatalogConsent({
	home,
	client,
	entry,
	origin,
	scope,
	checkout,
	authority,
	branch,
	current: verified,
}) {
	if (typeof authority?.canOpen !== "boolean" || !checkout?.worktreeId || !branch) return;
	const localInstallation = installationFor(entry, origin, scope);
	const choice = choiceAt(home, localInstallation, checkout.worktreeId);
	const owner = consentOwner(authority);
	const eligible = () => memoryAllowed(home, client) && verified();
	if (!eligible()) return;
	const record = await resolveChoice(
		choice,
		choice.read(),
		owner,
		eligible,
		performance.now() + 4000,
	);
	if (!record) return;
	const { generation } = record;
	const current = () => memoryAllowed(home, client) && enabled(choice, owner, generation);
	if (!current()) return;
	return {
		taskScope: scopeFor(authority, localInstallation, checkout, branch),
		owner,
		generation,
		current,
		tryWithConsent(action) {
			return choice.update(() => (current() ? action() : undefined));
		},
		withConsent(action) {
			return choice.update(() => (current() ? action() : undefined)) ?? undefined;
		},
	};
}

/** The kept access check for one checkout, client, sign-in and choice to use Handoff. */
export function handoffListPass({
	home,
	localInstallation,
	server,
	checkout,
	client,
	owner,
	generation,
	credentials,
}) {
	const signIn = digest([credentials.access_token]);
	return handoffPass(
		localInstallation,
		[
			server,
			checkout.repoSlug.toLowerCase(),
			checkout.worktreeId,
			client,
			owner,
			generation,
			signIn,
		],
		{ home },
	);
}

export function handoffListDigest(taskScope, home) {
	const manifest = handoffManifest(taskScope, { home });
	return manifest && digest([manifest.installationRef, manifest.taskIds]);
}

/** Names one account, checkout, branch and choice to use Handoff, without saying which. */
export const handoffListTarget = (taskScope, generation) => digest([taskScope, generation]);

/** Retry exactly the committed membership, including an empty last checkout. */
export async function reconcileHandoff(taskScope, home, publish, afterConfirmedWrite = false) {
	const legacy = legacyHandoffManifest(taskScope, { home });
	if (
		legacy &&
		((await publish(legacy, legacyHandoffManifest, afterConfirmedWrite)) !== true ||
			acknowledgeLegacyHandoffManifest(taskScope, legacy, { home }) !== true)
	)
		return false;
	let manifest = handoffManifest(taskScope, { home });
	// Missing or unreadable local state is never proof of a hosted acknowledgment.
	if (!manifest) return false;
	let published = await publish(manifest, handoffManifest, afterConfirmedWrite && !legacy);
	if (published === "conflict") {
		if (!advanceConflictingHandoffManifest(taskScope, manifest, { home })) return false;
		manifest = { ...manifest, sequence: manifest.sequence + 1 };
		published = await publish(manifest, handoffManifest, false);
	}
	return published === true && acknowledgeHandoffManifest(taskScope, manifest, { home }) === true;
}

function quoted(result) {
	return JSON.stringify(result)?.replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
}

function sourceWorkWarning(localEdits) {
	const observed = {
		observed: "The source checkpoint recorded local edits.",
		"none-observed-in-inspected-files":
			"The source checkpoint saw no edits in the inspected files. Other files may have changed.",
		unknown: "The source checkpoint had insufficient evidence about local edits.",
	};
	return `${observed[localEdits]} This brief carries no files. Transfer any needed source changes separately.`;
}

function observedChanges(before, after) {
	return before.flatMap(([path, previous], index) => {
		const current = after[index][1];
		return current === previous
			? []
			: [{ path, change: previous === null ? "added" : current === null ? "removed" : "modified" }];
	});
}

// A task's saves add up. The latest edit leads, and each file keeps its latest state.
function mergeChanges(latest, earlier) {
	if (!latest || !earlier) return latest ?? earlier;
	const seen = new Set(latest.map(({ path }) => path));
	const merged = [...latest, ...earlier.filter(({ path }) => !seen.has(path))];
	return merged.slice(0, Math.max(8, latest.length));
}

function captureTime(milliseconds) {
	return Number.isSafeInteger(milliseconds) ? new Date(milliseconds).toJSON() : null;
}

/** Keep unrelated prompts and edit events in the normal hook flow. */
export async function runHandoff(input, options) {
	if (input.agent_id != null || input.agent_type != null) return;
	const intent = options.client === "codex" && options.directPrompt && handoffPromptIntent(input);
	const request =
		command(input) ??
		(intent
			? {
					operation: "tasks",
					args: { action: "list", state: "ready", sourceClient: intent.sourceClient },
				}
			: undefined);
	if (request?.tokens) {
		const { parseManagerArgs } = await import("./handoff-manager.mjs");
		request.args = parseManagerArgs(request.tokens);
		if (!request.args) request.syntax = "Send Pharaoh handoff manager status.";
	}
	const {
		client,
		home,
		scope,
		entry,
		configuredServer,
		credentials,
		analyzer,
		analysis,
		handoffFetch = pharaohFetch,
		checkout,
		binding,
		protect,
		deadline,
		eligibleCheckpoint,
		eligibleTaskCard,
		env,
		automaticPrompt,
		automaticEdit,
		editFingerprints,
		pendingFingerprints,
		quota,
		epoch,
		expiresAt,
	} = options;
	const { grantOrigin } = options;
	let recovered = Boolean(grantOrigin);
	const current = () => (recovered ? options.resumeCurrent() : options.current());
	// Fingerprints cover only local source files. Bind the exact ordered patch
	// and its working directory, including endpoints outside that set.
	const patchDigest =
		automaticEdit && client === "codex" && typeof input.tool_input?.command === "string"
			? digest([input.cwd, input.tool_input.command])
			: undefined;
	if (request?.syntax) {
		return quoted({
			status: "unavailable",
			message: checkout && binding && current() ? request.syntax : RETRY,
		});
	}
	const interruption = ["StopFailure", "Interrupt"].includes(input.hook_event_name);
	const child = request?.operation === "child";
	const screened = child
		? screenHandoffPrompt(request.body, request.body, { child: true })
		: screenHandoffPrompt(automaticPrompt, input.prompt);
	if (
		child &&
		(!options.directPrompt ||
			input.agent_id != null ||
			input.agent_type != null ||
			["plan", "read-only"].includes(input.permission_mode) ||
			!screened?.task)
	)
		return quoted({ status: "invalid_checkpoint", message: RESTATE });
	const continuation = isHandoffContinuation(automaticPrompt, input.prompt);
	if (
		!request &&
		!eligibleCheckpoint &&
		!screened &&
		!continuation &&
		!automaticEdit &&
		!eligibleTaskCard &&
		!interruption &&
		!quota
	)
		return;
	const respond = (value) => request && (typeof value === "string" ? value : quoted(value));
	let authorityRevoked = false;
	let failure = RETRY;
	// Set only while Pharaoh or the network is failing. A refusal or a choice to turn Handoff off
	// stays quiet, because the person already knows or decided that.
	let unreachable = false;
	let lostSave = () => undefined;
	const unavailable = () =>
		!request && unreachable && !authorityRevoked && current()
			? lostSave()
			: authorityRevoked && current()
				? respond({
						status: "revoked",
						message:
							"Handoff access was revoked. Ask an admin to restore access before trying again.",
					})
				: respond({
						status: "unavailable",
						message: failure !== RETRY && current() ? failure : RETRY,
					});
	if (!checkout || !binding || !analysis?.handoffAuthority) return unavailable();
	const beforeEdit = automaticEdit && input.hook_event_name === "PreToolUse";
	if (!beforeEdit && !current()) return unavailable();
	try {
		const origin = serverOrigin(configuredServer ?? PROJECT_MEMORY_ORIGIN);
		if (
			!origin ||
			serverOrigin(credentials?.sse_url) !== origin ||
			(origin !== PROJECT_MEMORY_ORIGIN &&
				!["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname))
		)
			return unavailable();
		const setupUrl = origin + "/setup";
		const localInstallation = installationFor(entry, origin, scope);
		const routes = scope?.kind === "local" ? await import("./handoff-workers.mjs") : undefined;
		const locator = await routes?.managerRouteHint(home, checkout.root);
		const lookup = locator?.installation ?? localInstallation;
		const routeOptions = {
			home,
			destination: checkout.root,
			client,
			sessionRef: binding.sessionRef,
		};
		// Fail closed only for an exact supervised session. No early return,
		// throttled check or lost write below can allow an untracked edit.
		if (beforeEdit) {
			if (hasNativeManagerSession(lookup, routeOptions)) options.managedEdit?.(false);
			if (!current()) return unavailable();
		}
		if (interruption && !hasNativeManagerSession(lookup, routeOptions)) return;
		const choice = choiceAt(home, localInstallation, checkout.worktreeId);
		const saved = choice.read();
		const operation = request?.operation;
		const mayEdit =
			input.agent_id == null && !["plan", "read-only"].includes(input.permission_mode);
		const allowed = () => memoryAllowed(home, client);
		if (
			grantOrigin &&
			(!activeChoice(saved) ||
				saved.owner !== grantOrigin.owner ||
				saved.generation !== grantOrigin.generation)
		)
			return unavailable();
		if (!request && !mayEdit) return;
		if (operation === "off") {
			return (
				(await retryBusyLock(deadline, () =>
					choice.update((write) => {
						if (!current() || performance.now() >= deadline) return;
						write({ status: "off" });
						discardHandoffCheckoutDrafts(home, localInstallation, checkout.worktreeId);
						if (!discardHandoffReservations(localInstallation, checkout.worktreeId, home))
							return null;
						return respond({ status: "disabled" });
					}),
				)) ?? unavailable()
			);
		}
		if (!allowed() || saved === null) return unavailable();
		const setup = (owner) =>
			choice.update((write) => {
				if (quoted(choice.read()) !== quoted(saved) || !current() || !allowed())
					return unavailable();
				if (activeChoice(saved) && saved.owner === owner) return respond({ status: "enabled" });
				write({ status: "noticed", sessionRef: binding.sessionRef, owner });
				return respond(NOTICE);
			}) ?? unavailable();
		if (operation === "setup" && !saved?.owner) return setup();
		if (
			operation === "consent" &&
			!activeChoice(saved) &&
			(saved?.status !== "noticed" || saved.sessionRef !== binding.sessionRef)
		)
			return respond({ status: "notice_required", message: SETUP });
		// Boundaries, unmatched edits and quota callbacks cannot start a task.
		lostSave = () => {
			if (
				!activeChoice(saved) ||
				!enabled(choice, saved.owner, saved.generation) ||
				!allowed() ||
				locator ||
				hasNativeManagerSession(lookup, routeOptions)
			)
				return;
			if (input.hook_event_name === "UserPromptSubmit")
				return screened?.task || continuation
					? quoted({ status: "unsaved", message: LOST_MESSAGE })
					: undefined;
			return handoffTurnOpen(home, binding.sessionRef, epoch) && editedSource()
				? quoted({ status: "unsaved", message: LOST_EDIT })
				: undefined;
		};
		const firstUse =
			saved === undefined &&
			mayEdit &&
			(((!request || child) && screened) ||
				operation === "resume" ||
				operation === "tasks" ||
				operation === "manager" ||
				(operation === "checkpoint" && !request.pin && authoredTask(request.body)));
		if (!firstUse && !activeChoice(saved) && operation !== "setup" && operation !== "consent")
			return respond({ status: "consent_required", message: SETUP });
		const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
		const background = request === undefined;
		const turnRef = digest([binding.sessionRef, options.turnRef]);
		const grantRef = digest([epoch, turnRef]);
		const draftOrigin = digest([
			client,
			binding.sessionRef,
			options.nativeTurn,
			"automatic-checkpoint",
		]);
		const nativeCall = automaticEdit && nativeIdentifier(input.tool_use_id);
		const failedPost =
			input.hook_event_name === "PostToolUseFailure" ||
			input.tool_response?.success === false ||
			input.tool_response?.is_error === true ||
			input.tool_response?.isError === true;
		const editedSource = () =>
			nativeCall &&
			input.hook_event_name === "PostToolUse" &&
			eligibleCheckpoint &&
			!failedPost &&
			Boolean(editFingerprints(true)?.length);
		const eligibleGlobal = () => scope?.kind === "global" && options.rawGlobal?.() === true;
		const inputRef = nativeCall && eligibleGlobal() && options.completeEdit?.();
		const originalGrant =
			scope?.kind === "global" &&
			(nativeCall || quota || (!request && screened?.task && eligibleGlobal())) &&
			options.globalGrant?.();
		const draftOptions = {
			home,
			sessionRef: binding.sessionRef,
			epoch,
			nativeTurn: options.turnRef,
			expiresAt,
			checkSource: Boolean(nativeCall || quota),
		};
		// A commit on this branch does not end a prompt. Keep the turn readable for
		// ordinary admission, and bind local comparisons to their exact HEAD separately.
		const sourceFor = (at) =>
			originalGrant && scopeBranch(at) && FULL_HEAD.test(at.head)
				? digest([originalGrant, scopeBranch(at), at.worktreeId])
				: undefined;
		const liveGrant = (at) => {
			if (!originalGrant || options.globalGrant() !== originalGrant) return false;
			const now = analysis.readHandoffCheckout(checkout, analyzer, signal);
			return (
				now?.worktreeId === checkout.worktreeId &&
				now.branch === at.branch &&
				now.head === at.head &&
				now.rebasing === at.rebasing
			);
		};
		const editId = (origin, call) => digest([binding.sessionRef, turnRef, origin, call]);
		// An edit that never finishes blocks another session's resume, so it expires well before
		// its turn does. A turn that ran local analysis always gave its edits the longer time.
		const reserve = (pending, taskScope, before, guard) =>
			pending.observe(
				nativeCall,
				before,
				{ tool: input.tool_name, patchDigest, input: inputRef, local: guard ? true : undefined },
				({ origin, expected, expiresAt }, install) =>
					reserveHandoffEdit(
						taskScope,
						{
							id: editId(origin, nativeCall),
							patchDigest,
							expiresAt: options.analysisUsed
								? expiresAt
								: Math.min(expiresAt, Date.now() + EDIT_MS),
							turnExpiresAt: expiresAt,
							origin,
							expected,
							turnRef,
							sessionRef: binding.sessionRef,
							client,
							grantRef,
						},
						{ home, guard: guard && { ...guard, install } },
					),
			);
		const settle = (taskScope, id, receipt, guard) =>
			settleHandoffEdit(
				taskScope,
				{
					id,
					patchDigest,
					grantRef,
					sessionRef: binding.sessionRef,
					turnRef,
					writerRef: receipt.expected?.writerRef,
				},
				{ home, guard },
			);
		const guardFor = (at, valid, match) => ({
			...routeOptions,
			origin: draftOrigin,
			unrouted: () => noManagerLocator(home, checkout.root),
			current: () => eligibleGlobal() && valid() && liveGrant(at) && match(),
		});

		// Only a local reservation or an exact unchanged pair can finish here.
		// A changed Post always enters the normal two independent checks below.
		const probe = () => {
			if (
				options.skipProbe ||
				!originalGrant ||
				!inputRef ||
				!activeChoice(saved) ||
				(!beforeEdit && (failedPost || !eligibleCheckpoint || !input.tool_response))
			)
				return;
			const locator = pendingHandoffLocator(home, localInstallation, binding.sessionRef, epoch);
			if (!locator || consentOwner(locator) !== saved.owner) return;
			const at = analysis.readHandoffCheckout(checkout, analyzer, signal);
			const source = sourceFor(at);
			if (!source) return;
			const taskScope = scopeFor(locator, localInstallation, checkout, scopeBranch(at));
			const valid = () =>
				!signal.aborted &&
				current() &&
				allowed() &&
				choice.read()?.status === saved.status &&
				enabled(choice, saved.owner, saved.generation);
			const pending = pendingHandoffTurn({
				...draftOptions,
				scope: taskScope,
				source,
				head: at.head,
				current: valid,
				consentGeneration: saved.generation,
			});
			return choice.update(() => {
				const draft = pending.read();
				if (
					!draft?.locator ||
					draft.creditHead !== at.head ||
					draft.origin !== draftOrigin ||
					draft.source !== source ||
					draft.expected
				)
					return;
				const files = editFingerprints(!beforeEdit);
				if (!files?.length) return;
				const guard = guardFor(
					at,
					valid,
					() => quoted(files) === quoted(editFingerprints(!beforeEdit)),
				);
				if (beforeEdit) return reserve(pending, taskScope, files, guard);
				return pending.settle(nativeCall, inputRef, undefined, (receipt) => {
					if (
						receipt.local &&
						receipt.tool === input.tool_name &&
						receipt.patchDigest === patchDigest &&
						quoted(files) === quoted(receipt.before)
					)
						return settle(taskScope, editId(draft.origin, nativeCall), receipt, guard);
				});
			});
		};
		const probed = probe();
		if (probed === true) return;
		if (probed?.status === "managed") {
			if (beforeEdit && hasNativeManagerSession(lookup, routeOptions)) options.managedEdit?.(false);
			return runHandoff(input, { ...options, skipProbe: true });
		}

		// A private locator can point to another installation. Only a matching
		// assignment in its encrypted ledger can use reserved request capacity.
		const lookupLaunch = () =>
			nativeManagerLaunch(lookup, routeOptions, operation === "resume" ? request.pin : undefined);
		let assigned =
			(operation === "resume" && request.pin) || automaticEdit || interruption
				? lookupLaunch()
				: undefined;
		if (assigned === null) {
			assigned = await retryBusyLock(deadline, () => current() && lookupLaunch(), 12_000, 80);
			if (!assigned || !current()) return unavailable();
		}
		const launchId = locator && assigned !== locator.launchId ? undefined : assigned;
		if (launchId && automaticEdit) {
			// The edit and receipt run as separate processes, possibly a
			// window apart. Leave room for the confirmed supervisor exit.
			const slots = beforeEdit ? 8 : 6;
			while (!reserveHandoffLaunch({ home }, launchId, slots)) {
				const wait = Math.max(15, handoffWindowDelay({ home, launchId }, slots, true));
				if (performance.now() + wait >= deadline) return unavailable();
				await delay(wait);
				if (!current() || signal.aborted || !allowed() || lookupLaunch() !== launchId)
					return unavailable();
			}
		}
		// A branch switch during the very first access check must not move
		// the native request to a different set of saved tasks.
		let original =
			intent?.kind === "manage"
				? await analysis.readHandoffCheckout(checkout, analyzer, signal)
				: grantOrigin;
		if (intent?.kind === "manage" && original?.branch === null)
			failure = original.rebasing ? REBASING : NO_BRANCH;
		if (
			intent?.kind === "manage" &&
			(!runtimeUuid(input.session_id) ||
				binding.client !== client ||
				conversationMemoryBinding(client, input.session_id)?.sessionRef !== binding.sessionRef ||
				!original?.branch ||
				!FULL_HEAD.test(original.head) ||
				original.worktreeId !== checkout.worktreeId)
		)
			return unavailable();
		const sameOrigin = (at) =>
			at?.worktreeId === checkout.worktreeId &&
			at.worktreeId === original?.worktreeId &&
			at.branch === original?.branch &&
			at.head === original?.head &&
			(!recovered || original.root === checkout.root);
		const deferRequest = async (error, prior = saved) => {
			// A busy first read cannot enroll a checkout or switch owners.
			if (
				intent?.kind !== "manage" ||
				!activeChoice(prior) ||
				!(error instanceof PilotError) ||
				![429, 503].includes(error.status) ||
				!mayEdit ||
				!current() ||
				!allowed() ||
				!protect()
			)
				return unavailable();
			const expires = Math.min(expiresAt, Date.now() + REQUEST_TTL);
			// With Memory off no repo is listed, so there is no memory session.
			const signIn =
				credentials.runtime_session ??
				credentials.project_memory_session ??
				credentials.native_feed_generation;
			if (!runtimeUuid(signIn) || !Number.isSafeInteger(expires) || expires <= Date.now())
				return unavailable();
			const at = await analysis.readHandoffCheckout(checkout, analyzer, signal);
			if (!sameOrigin(at)) return unavailable();
			const grant = randomBytes(24).toString("base64url");
			const requested = { count: intent.count, expires };
			const reply = await retryBusyLock(deadline, () =>
				choice.update((write) => {
					const record = choice.read();
					if (
						!activeChoice(record) ||
						!current() ||
						signal.aborted ||
						!allowed() ||
						record.generation !== prior.generation ||
						record.owner !== prior.owner ||
						expires <= Date.now()
					)
						return;
					const retained = pendingRequests(record);
					if (retained.length >= 2) return;
					const digest = requestDigest(signIn, grant, binding.sessionRef, requested, record, {
						localInstallation,
						checkout: checkout.worktreeId,
						root: checkout.root,
						repo: checkout.repoSlug,
						branch: at.branch,
						head: at.head,
					});
					const [pending, pendingNext] = [...retained, { ...requested, digest }];
					write({ ...record, pending, pendingNext });
					return respond({
						status: "waiting",
						grant,
						message: `Access checks are busy. Call pharaoh_handoff_batch now with ${JSON.stringify({ op: "start", grant })}. Repeat that call while waiting. No workers have started.`,
					});
				}),
			);
			return reply ?? unavailable();
		};
		const canRequest = () =>
			!authorityRevoked &&
			!signal.aborted &&
			allowed() &&
			current() &&
			(!launchId || lookupLaunch() === launchId);
		const unmanaged = () =>
			unmanagedHandoffReader(localInstallation, routeOptions) &&
			noManagerLocator(home, checkout.root);
		const readerAllowed = () => enabled(choice, saved.owner, saved.generation) && unmanaged();
		const resume = {
			deadline,
			signal,
			async refresh() {
				const workers = routes ?? (await import("./handoff-workers.mjs"));
				return !(await workers.managerRouteHint(home, checkout.root));
			},
			canDebit: () =>
				sameOrigin(analysis.readHandoffCheckout(checkout, analyzer, signal)) && readerAllowed(),
		};
		// Pin a direct reader only on a verified request-window or draft collision.
		const arm = () => {
			if (
				!options.resumeCurrent() ||
				!allowed() ||
				!enabled(choice, saved.owner, saved.generation) ||
				!unmanaged()
			)
				return false;
			const at = analysis.readHandoffCheckout(checkout, analyzer, signal);
			if (at?.worktreeId !== checkout.worktreeId || !FULL_HEAD.test(at.head)) return false;
			if (recovered && !sameOrigin(at)) return false;
			original = { ...at, root: checkout.root };
			recovered = true;
			return true;
		};
		const directResume =
			operation === "resume" &&
			options.deferResume &&
			options.directPrompt &&
			options.nativeTurn &&
			options.resumeCurrent &&
			mayEdit &&
			!quota &&
			!request.handbackRef &&
			!locator &&
			!launchId &&
			activeChoice(saved) &&
			binding.client === client &&
			conversationMemoryBinding(client, input.session_id)?.sessionRef === binding.sessionRef;
		if (grantOrigin && !directResume) return unavailable();
		let firstResume = directResume;
		// Automatic work nobody supervises. Managed work has its own retries, and a person waits
		// for the answer to a request they typed.
		const ordinary = () =>
			background &&
			activeChoice(saved) &&
			!launchId &&
			!locator &&
			!hasNativeManagerSession(lookup, routeOptions);
		const requestAccess = async (optional, consented = () => true) => {
			if (!canRequest() || !consented()) return;
			const recovery = firstResume
				? { ...resume, arm, armed: recovered }
				: recovered
					? { ...resume, optional }
					: undefined;
			firstResume = false;
			// The memory client normalizes transport failures and unusable replies to
			// the same error. Only a failed fetch warrants connection advice.
			let sent = false;
			let transportFailed = false;
			const fetcher = async (url, init) => {
				if (!consented()) throw new PilotError(RETRY, true);
				try {
					sent = true;
					return await handoffFetch(url, init);
				} catch (error) {
					transportFailed = true;
					throw error;
				}
			};
			try {
				const latest = await analysis.handoffAuthority(checkout.repoSlug, credentials, {
					fetcher,
					home,
					canSend: () => canRequest() && consented(),
					server: configuredServer,
					background,
					launchId,
					recovery,
					patience: ordinary() ? options.accessRetry : undefined,
					// A check that uses up the hook's time leaves none to say the save is lost.
					timeoutMs: Math.max(
						1,
						Math.floor(deadline - performance.now() - (background && !launchId ? REPLY_MS : 0)),
					),
				});
				unreachable = false;
				return latest;
			} catch (error) {
				unreachable =
					transportFailed || !error?.rejected || error.status === 429 || error.status >= 500;
				if (error instanceof HandoffPublicationDeferred) throw error;
				if (!(error instanceof HandoffAuthorityRevoked)) {
					// The evidence reader can catch a failed confirmation before we reply.
					failure = accessGuidance(error, sent, transportFailed);
					throw error;
				}
				authorityRevoked = true;
			}
		};
		// One 5xx loses an ordinary automatic save, because nothing runs its hook again. Repeat
		// that access check once per hook, never the write, and never through a long outage.
		const askAccess = async (optional) => {
			try {
				return await requestAccess(optional);
			} catch (error) {
				const budget = options.accessRetry;
				const wait = Math.max(error?.retryAfterMs ?? 0, 120);
				if (
					!(error?.status >= 500) ||
					!budget?.left ||
					!ordinary() ||
					wait > REFUSAL_PATIENCE_MS ||
					performance.now() + wait >= deadline
				)
					throw error;
				budget.left -= 1;
				await delay(wait);
				// Consent can be withdrawn while waiting here or for a request slot.
				return requestAccess(optional, () => enabled(choice, saved.owner, saved.generation));
			}
		};
		// Automatic saves stay on this device, so one passed check covers them for up to six
		// hours. A request someone made, managed work and any plan answer always ask again.
		const pass =
			ordinary() && Date.parse(credentials.expires_at) > Date.now()
				? handoffListPass({
						home,
						localInstallation,
						server: configuredServer,
						checkout,
						client,
						owner: saved.owner,
						generation: saved.generation,
						credentials,
					})
				: undefined;
		const reusable = () =>
			pass && canRequest() && !hasNativeManagerSession(lookup, routeOptions) && unmanaged();
		// A Free account can upgrade at any time. While its "Open them with Pro" line is still to
		// be shown, its messages ask, so the next chat knows the current plan. Edits don't wait.
		const planDue = () =>
			input.hook_event_name === "UserPromptSubmit" &&
			lockedHandoffPlan(home, checkout.repoSlug, credentials)?.due;
		let passId;
		const authorize = async (optional = false, asked = false) => {
			const kept = !asked && reusable() && !planDue() ? pass.read() : undefined;
			if (kept) {
				passId = kept.id;
				return kept.scope;
			}
			const checkedAt = Date.now();
			const latest = await askAccess(optional);
			if (latest && reusable() && consentOwner(latest) === saved.owner)
				passId = pass.save(latest, checkedAt)?.id;
			return latest;
		};
		// A native edit has only one Pre/Post pair. Retry transient access
		// failures inside that hook, never the mutation or a denied request.
		// A pinned prompt can race the supervisor's first session binding.
		const retryAccess =
			((operation === "resume" && request.pin) || automaticEdit) &&
			(launchId || hasNativeManagerSession(lookup, routeOptions));
		let authority;
		try {
			authority = retryAccess
				? await (routes ?? (await import("./handoff-workers.mjs"))).retrySupervisorCheck(
						authorize,
						deadline,
					)
				: await authorize();
		} catch (error) {
			return await deferRequest(error);
		}
		if (!authority || !current() || signal.aborted) return unavailable();
		const live = await analysis.readHandoffCheckout(checkout, analyzer, signal);
		if (
			!live ||
			(original && !sameOrigin(live)) ||
			(!live.branch && !FULL_HEAD.test(live.head)) ||
			live.worktreeId !== checkout.worktreeId ||
			!current() ||
			signal.aborted
		)
			return unavailable();
		// A worker's checkout keeps its own scope. Everyone else's work without a branch shares one.
		const workerBranch = `detached@${live.head}`;
		const workerScope = scopeFor(authority, lookup, checkout, workerBranch);
		const managedHead = !live.branch && Boolean(nativeManagerRoute(workerScope, routeOptions));
		const branchScope = managedHead ? workerBranch : scopeBranch(live);
		if (!branchScope) {
			failure = REBASING;
			return unavailable();
		}
		if (operation === "manager" && branchScope === DETACHED_SCOPE) {
			failure = NO_BRANCH;
			return unavailable();
		}
		const taskScope = scopeFor(authority, localInstallation, checkout, branchScope);

		const matchesCheckout = (identity, expectedHead) =>
			identity?.worktreeId === checkout.worktreeId &&
			identity.branch === live.branch &&
			(managedHead || !identity.rebasing) &&
			(!recovered || sameOrigin(identity)) &&
			(expectedHead === undefined || identity.head === expectedHead);
		const sameCheckout = (expectedHead) =>
			matchesCheckout(analysis.readHandoffCheckout(checkout, analyzer, signal), expectedHead);
		const owner = consentOwner(authority);
		if (operation === "setup") return setup(owner);
		if (operation === "consent") {
			return (
				choice.update((write) => {
					const latest = choice.read();
					if (!current() || !allowed() || signal.aborted || quoted(latest) !== quoted(saved))
						return unavailable();
					if (latest.owner && latest.owner !== owner)
						return respond({ status: "notice_required", message: SETUP });
					if (activeChoice(saved)) {
						// Automatic recovery is already active. Never turn it into affirmative consent.
						if (latest.owner !== owner || latest.generation !== saved.generation)
							return unavailable();
						return respond({ status: "enabled" });
					}
					if (latest.status !== "noticed" || latest.sessionRef !== binding.sessionRef)
						return unavailable();
					write({ status: "enabled", owner, generation: randomUUID() });
					return respond({ status: "enabled" });
				}) ?? unavailable()
			);
		}
		// A rejected first request may receive advice, but cannot activate capture.
		const adviceOnly = screened?.reason === "unsafe_prompt";
		const record =
			adviceOnly && firstUse
				? undefined
				: await resolveChoice(
						choice,
						saved,
						owner,
						() => !signal.aborted && current() && allowed() && sameCheckout(live.head),
						deadline,
					);
		if (!record && !(adviceOnly && firstUse)) return unavailable();
		const stillEnabled = () =>
			!authorityRevoked &&
			!signal.aborted &&
			allowed() &&
			current() &&
			(record ? enabled(choice, owner, record.generation) : choice.read() === undefined);
		const confirm = async (premium = false, expectedHead, optional = false) => {
			if (!stillEnabled()) return false;
			const latest = await authorize(optional, premium);
			if (!latest || (premium && latest.canOpen !== true) || !stillEnabled()) return false;
			const scopeNow = scopeFor(latest, localInstallation, checkout, branchScope);
			if (quoted(taskScope) !== quoted(scopeNow)) return false;
			const identity = await analysis.readHandoffCheckout(checkout, analyzer, signal);
			return matchesCheckout(identity, expectedHead) && stillEnabled();
		};
		// A managed destination is fenced even when the prompt, session or checkout
		// does not match. Nothing there may fall through to ordinary writer selection.
		const routeForHook = () =>
			locator
				? routes.verifiedManagerRoute(taskScope, routeOptions, locator, record?.generation)
				: nativeManagerRoute(taskScope, routeOptions);
		let route = routeForHook();
		if (route && authority.canOpen === undefined) {
			// This work became managed after a kept answer, which says nothing about the plan.
			const latest = await authorize(false, true);
			if (
				!latest ||
				quoted(scopeFor(latest, localInstallation, checkout, branchScope)) !== quoted(taskScope)
			)
				return unavailable();
			authority = latest;
			route = routeForHook();
			if (!route) return unavailable();
		}
		if (recovered && route) return unavailable();
		if (launchId && route?.launchId !== launchId) return unavailable();
		if (route) {
			const starting = route.status === "starting" && operation === "resume" && request.pin;
			if ((!starting && route.status !== "bound") || authority.canOpen !== true || !mayEdit)
				return unavailable();
			const {
				retrySupervisorCheck,
				handoffCheckoutDigest,
				matchingHandoffCheckout,
				expectedManagedEdit,
			} = await import("./handoff-workers.mjs");
			// The supervisor authenticates thread.started while the prompt hook
			// starts. Overlap the second live check with waiting for that exact
			// session. Neither alone can authorize delivery or an edit.
			const [verified, authorized] = await Promise.all([
				starting
					? retryBusyLock(
							deadline,
							() => {
								const next = routeForHook();
								return next?.status === "starting" ? null : next;
							},
							12_000,
						)
					: route,
				retrySupervisorCheck(() => confirm(true, live.head), deadline),
			]);
			if (verified?.status !== "bound" || !authorized || !stillEnabled() || !protect())
				return unavailable();
			route = verified;
			const source = analysis.resolveLocalCheckout(route.origin, analyzer.reader).checkout;
			if (
				source?.root !== route.origin ||
				source.worktreeId !== route.originScope.checkout ||
				source.repoSlug !== checkout.repoSlug
			)
				return unavailable();
			if (
				locator &&
				installationFor(entry, origin, { kind: "local", root: source.root }) !==
					route.originScope.localInstallation
			)
				return unavailable();
			const originChoice = choiceAt(home, route.originScope.localInstallation, source.worktreeId);
			const currentManaged = () => {
				const dest = statSync(checkout.root, { bigint: true });
				const at = analysis.readHandoffCheckout(source, analyzer, signal);
				return (
					stillEnabled() &&
					sameCheckout(route.destinationHead) &&
					at?.worktreeId === source.worktreeId &&
					at.branch === route.originScope.branch &&
					at.head === route.head &&
					`${dest.dev}:${dest.ino}` === route.destinationIdentity &&
					enabled(originChoice, owner, route.consentGeneration)
				);
			};
			const { recordHandoffEvent } = await import("./handoff-manager.mjs");
			const mutate = (callback) =>
				retryBusyLock(
					deadline,
					() => {
						try {
							return originChoice.update(
								() =>
									currentManaged() &&
									withHandoffManagerState(
										route.originScope,
										{
											home,
											generation: route.consentGeneration,
											canOpen: true,
											current: currentManaged,
											verifyEvent: (a, e) =>
												a.expectedSession === binding.sessionRef &&
												e.session === binding.sessionRef &&
												a.destination === checkout.root &&
												a.generation === route.generation &&
												a.launchId === route.launchId &&
												a.consentGeneration === route.consentGeneration &&
												a.provider === (client === "claude-code" ? "claude" : client),
										},
										true,
										(state, store) => {
											const run = state.runs.find((r) =>
												r.assignments.some((a) => a.launchId === route.launchId),
											);
											const a = run?.assignments.find((a) => a.launchId === route.launchId);
											if (
												!a ||
												(a.exit &&
													!["PostToolUse", "PostToolUseFailure"].includes(input.hook_event_name)) ||
												a.released ||
												!currentManaged()
											)
												throw new Error("managed writer unavailable");
											const event = (kind, detail = {}) => ({
												kind,
												launchId: a.launchId,
												taskId: a.id,
												generation: a.generation,
												destination: checkout.root,
												session: binding.sessionRef,
												pin: a.pin,
												observedAt: Date.now(),
												...detail,
											});
											const apply = (kind, detail) =>
												recordHandoffEvent(state, store, event(kind, detail));
											return callback({ a, run, store, apply, event });
										},
									),
							);
						} catch (error) {
							if (error.code === "HANDOFF_STORE_BUSY") return null;
							throw error;
						}
					},
					2500,
				);
			if (interruption) {
				await mutate(({ apply }) =>
					apply("provider_failure", {
						reason:
							input.hook_event_name === "Interrupt" ? "native_interruption" : "native_stop_failure",
					}),
				);
				return;
			}
			if (operation === "resume" && request.pin) {
				if (
					!(await matchingHandoffCheckout({
						origin: route.origin,
						destination: checkout.root,
						destinationIdentity: route.destinationIdentity,
						originBaseline: route.originBaseline,
						baseline: route.baseline ?? route.originBaseline,
						head: route.head,
						destinationHead: route.destinationHead,
						branch: route.destinationBranch,
					}))
				)
					return unavailable();
				const packet = await mutate(({ a, run, store, apply, event }) => {
					if (request.pin !== a.pin) throw new Error("wrong managed pin");
					apply("bind");
					const opened = store.openOrigin(run, a, event("opened"));
					apply("opened");
					return opened;
				});
				return packet && currentManaged()
					? respond({ status: "available", ...packet })
					: unavailable();
			}
			const call = automaticEdit && nativeIdentifier(input.tool_use_id);
			if (
				!call ||
				!options.turnRef ||
				!["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(input.hook_event_name)
			)
				return unavailable();
			const operationId = digest([
				route.launchId,
				binding.sessionRef,
				options.turnRef,
				call,
				input.tool_name,
			]);
			const isPost = input.hook_event_name !== "PreToolUse";
			const failed =
				input.hook_event_name === "PostToolUseFailure" ||
				input.tool_response?.success === false ||
				input.tool_response?.is_error === true ||
				input.tool_response?.isError === true;
			if (isPost && !failed && (!eligibleCheckpoint || !input.tool_response)) return;
			// Failed native calls carry the original input paths, not a success receipt.
			const fingerprints = editFingerprints(isPost && !failed);
			if (!fingerprints?.length) return;
			const [originBaseline, baseline] = await Promise.all([
				handoffCheckoutDigest(source.root),
				handoffCheckoutDigest(checkout.root),
			]);
			if (originBaseline !== route.originBaseline) return unavailable();
			const expectedEdit =
				!isPost && patchDigest && input.tool_name === "apply_patch"
					? await expectedManagedEdit(
							checkout.root,
							input.cwd,
							input.tool_input.command,
							fingerprints,
						).catch(() => undefined)
					: undefined;
			const admitted = await mutate(({ a, apply }) => {
				const op = a.operations.find((row) => row.id === operationId);
				if (!isPost) {
					if (op) return;
					if (baseline !== a.baseline) throw new Error("managed checkout changed");
					apply("admit", { operationId, digest: digest(fingerprints) });
					Object.assign(a.operations.at(-1), {
						before: fingerprints,
						patchDigest,
						...(expectedEdit && { expectedEdit }),
					});
					return true;
				}
				if (
					!op ||
					op.receipt ||
					op.patchDigest !== patchDigest ||
					op.before?.length !== fingerprints.length ||
					op.before.some(([path], i) => path !== fingerprints[i][0])
				)
					return;
				const changes = observedChanges(op.before, fingerprints);
				// No edit means no new pin. Bind the receipt to the same operation, paths,
				// file fingerprints and checkout (including its Git index).
				if (!changes.length) {
					if (baseline === op.baseline && digest(fingerprints) === op.digest) {
						apply("settle", {
							operationId,
							digest: op.digest,
							noChange: true,
							afterBaseline: baseline,
							receipt: digest(["unchanged", operationId, baseline, op.digest]),
						});
						delete op.before;
					}
					return;
				}
				// A failed tool can leave partial writes. Retain its fence until explicit review.
				if (failed) return;
				const opened = openHandoff(route.originScope, { home, pin: a.currentPin });
				if (
					opened.status !== "available" ||
					opened.taskId !== a.id ||
					opened.writerSession !== binding.sessionRef
				)
					throw new Error("origin writer changed");
				apply("settle", {
					operationId,
					digest: op.digest,
					turnRef,
					receipt: digest([operationId, fingerprints]),
					afterBaseline: baseline,
					checkpoint: {
						...opened.checkpoint,
						observedChanges: changes,
						managedWorktree: { worktreeId: checkout.worktreeId, head: live.head, digest: baseline },
					},
				});
				a.observedFiles = fingerprints.filter(([path]) =>
					changes.some((change) => change.path === path),
				);
				delete op.before;
			});
			if (beforeEdit && admitted === true && currentManaged()) options.managedEdit?.(true);
			return;
		}
		if (interruption) return;
		if (adviceOnly) {
			// The hook can be reading its first-prompt cue in parallel. Confirm at delivery.
			await options.promptReady;
			if (!(await confirm(false, live.head))) return;
			return (
				choice.update(() => (stillEnabled() && sameCheckout(live.head) ? RESTATE : undefined)) ??
				undefined
			);
		}
		let mirrorGuard;
		const canSend = () =>
			(!mirrorGuard || mirrorGuard()) &&
			stillEnabled() &&
			sameCheckout() &&
			sessionLocalSensitivity(binding, { home }) !== "unknown";
		const metadataOptions = (optional = false) => ({
			server: configuredServer,
			home,
			canSend,
			background,
			// Metadata canSend already checks the pinned checkout inside the window
			// lock. Check consent and assignments there without a second Git read.
			recovery: recovered ? { ...resume, optional, canDebit: readerAllowed } : undefined,
			timeoutMs: Math.min(500, Math.floor(deadline - performance.now() - 150)),
		});
		const publish = async (manifest, currentManifest, writeAuthorized) => {
			if (metadataOptions().timeoutMs < 100) return false;
			try {
				if (!writeAuthorized && !(await confirm(false, undefined, true))) return false;
			} catch (error) {
				if (error instanceof HandoffPublicationDeferred) return false;
				throw error;
			}
			try {
				const { status } = await analysis.handoffMirror(
					checkout.repoSlug,
					authority,
					manifest,
					credentials,
					{
						...metadataOptions(true),
						canSend: () =>
							canSend() && quoted(currentManifest(taskScope, { home })) === quoted(manifest),
					},
				);
				return ["mirrored", "unchanged"].includes(status) && canSend();
			} catch (error) {
				if (error?.mirrorFailure === "conflict" && canSend()) return "conflict";
				return false;
			}
		};
		// `later` is for a save nobody waits on: a separate process sends the list after this hook.
		const mirror = async ({ afterConfirmedWrite = false, later = false } = {}) => {
			if (!analysis.handoffMirror || !canSend()) return false;
			const id = passId;
			const listed = () => handoffListDigest(taskScope, home);
			const list = listed();
			const kept = id && list ? pass.read() : undefined;
			if (
				kept?.id === id &&
				kept?.mirrored === list &&
				!legacyHandoffManifest(taskScope, { home }) &&
				!handoffRetirementPending(taskScope, { home })
			)
				return true;
			// That process reads its own home folder, so another home never uses this sign-in.
			if (later && list && reusable() && analysis.sendHandoffList && home === homedir()) {
				// Quick edits to one task share the process already sending its list.
				const [sending, since] = kept?.id === id ? (kept?.mirrored?.split(" ") ?? []) : [];
				if (sending === list && Math.abs(Date.now() - Number(since)) < LIST_SEND_MS) return;
				if (id) pass.mark(id, `${list} ${Date.now()}`);
				return analysis.sendHandoffList(checkout.root, [
					client,
					handoffListTarget(taskScope, record.generation),
					binding.sessionRef,
					...(configuredServer ? [configuredServer] : []),
				]);
			}
			// Another hook can send at the same time, so nothing counts as sent until this ends.
			if (id) pass.mark(id);
			const sent = await reconcileHandoff(taskScope, home, publish, afterConfirmedWrite);
			if (sent && id && list && listed() === list) pass.mark(id, list);
			return sent;
		};
		const nativePrompt = () => ({
			client,
			sessionRef: binding.sessionRef,
			turnRef: options.directPrompt && options.turnRef ? turnRef : undefined,
			generation: record.generation,
			head: live.head,
			canOpen: authority.canOpen,
		});
		if (operation === "tasks" || operation === "manager") {
			if (!mayEdit || !live.head || !protect()) return unavailable();
			const valid = () => stillEnabled() && sameCheckout(live.head);
			const access = async () => ({
				projectLocal: scope?.kind === "local",
				nativePrompt:
					entry === join(home, ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs")
						? "launcher"
						: "direct",
				root: checkout.root,
				client,
				server: configuredServer,
				home,
				taskScope,
				generation: record.generation,
				head: live.head,
				canOpen: authority.canOpen,
				current: valid,
				withConsent: (action) => choice.update(() => valid() && action()),
				confirm: async () => {
					const latest = await authorize();
					return (
						latest?.canOpen === authority.canOpen &&
						quoted(scopeFor(latest, localInstallation, checkout, branchScope)) ===
							quoted(taskScope) &&
						valid()
					);
				},
				reconcile: () => mirror({ afterConfirmedWrite: true }),
			});
			if (intent?.kind === "manage") {
				if (!authority.canOpen)
					return respond({ status: "denied", message: "Trial and Pro can manage saved tasks." });
				const { issueHandoffBatch } = await import("./handoff-manager.mjs");
				try {
					const grant = await issueHandoffBatch(await access(), binding.sessionRef, intent.count);
					return valid() ? respond(grant) : unavailable();
				} catch (error) {
					return await deferRequest(error, record);
				}
			}
			if (operation === "tasks") {
				const result = await runHandoffTasks(request.args, { access, native: nativePrompt() });
				return respond(nativeTaskReply(request.args, result, setupUrl));
			}
			return respond(
				await runAuthorizedHandoffManager(request.args, {
					access,
					rootIntent: () => (valid() && mayEdit && protect() ? request.args : undefined),
				}),
			);
		}
		const counts = async (local, reconciled) => {
			if (
				!analysis.handoffCount ||
				metadataOptions().timeoutMs < 100 ||
				!canSend() ||
				!(await confirm())
			)
				return { count: local };
			// Subtract every committed local ID from the hosted union, even when
			// snooze or projected aging hides that task from the visible local count.
			const manifest = handoffManifest(taskScope, { home });
			const ids = localHandoffTaskIds(taskScope, { home });
			if (ids.length < local) return { count: local };
			try {
				const { count: hosted, overlap } = await analysis.handoffCount(
					checkout.repoSlug,
					authority,
					ids,
					credentials,
					metadataOptions(),
				);
				if (
					(!reconciled && manifest) ||
					!canSend() ||
					handoffRetirementPending(taskScope, { home }) ||
					describeHandoff(taskScope, { home }).count !== local ||
					quoted(handoffManifest(taskScope, { home })) !== quoted(manifest)
				)
					return { count: local };
				return { count: local + hosted - overlap, sources: { local, hosted, overlap } };
			} catch {
				return { count: local };
			}
		};
		const readTranscript = (previous, cardCursor) =>
			captureHandoffTranscript(input, {
				binding,
				checkoutRoot: checkout.root,
				home,
				env,
				signal,
				previous,
				cardCursor,
			});
		const admissionCursor = () => (client === "claude-code" ? readTranscript().cursor : undefined);
		const source = managedHead ? undefined : sourceFor(live);
		const pendingTurn = (startSource = source) =>
			pendingHandoffTurn({
				...draftOptions,
				scope: taskScope,
				source: startSource,
				head: live.head,
				consentGeneration: record.generation,
				current: stillEnabled,
			});
		let assignedObjective = false;
		const startDraft = (authored, expected) => {
			const origin = draftOrigin;
			const authority = {
				origin,
				expected,
				turnRef,
				sessionRef: binding.sessionRef,
				grantRef,
				goalRef: authored?.goalRef,
				parentPin: child ? request.pin : undefined,
			};
			return (
				stillEnabled() &&
				sameCheckout() &&
				pendingTurn(active ? null : source).start(authored, expected, origin, (install) => {
					const result = initializeHandoffDraft(taskScope, authority, install, { home });
					assignedObjective = result?.status === "assigned";
					return result?.status === "busy" ? null : result === true;
				})
			);
		};
		const saveBoundary = (parent, save) =>
			parent &&
			(eligibleTaskCard || ["PreCompact", "PostCompact", "Stop"].includes(input.hook_event_name))
				? pendingTurn().advance(parent, save)
				: save();
		if (operation === "suggest-card" || operation === "withdraw-card") {
			// Only a verified, root native user prompt can author a card transition.
			if (
				input.agent_id != null ||
				["plan", "read-only"].includes(input.permission_mode) ||
				authority.canOpen !== true ||
				!(await confirm(true)) ||
				!protect()
			)
				return unavailable();
			const parent = openHandoff(taskScope, { home, pin: request.pin });
			if (parent.status !== "available") return respond({ status: parent.status });
			const writer = activeHandoffTask(taskScope, binding.sessionRef, {
				home,
				taskId: parent.taskId,
			});
			if (!writer || writer.pin !== parent.pin || parent.writerRef !== writer.writerRef)
				return respond({ status: "stale" });
			const existing = parent.checkpoint.cards ?? [];
			const value = request.body.trim();
			const eventId = digest([
				client,
				binding.sessionRef,
				options.nativeTurn,
				operation,
				parent.taskId,
			]);
			let cards;
			let cardId;
			if (operation === "suggest-card") {
				if (!value || value.length > 280 || /[\r\n<>{}`]/.test(value) || !safeRecap(value))
					return respond({ status: "invalid_card" });
				cardId = createHash("sha256")
					.update(eventId)
					.digest()
					.subarray(0, 24)
					.toString("base64url");
				if (existing.some(({ id }) => id === cardId))
					return respond({ status: "unchanged", pin: parent.pin, cardId });
				if (existing.length >= 8) return respond({ status: "limit" });
				cards = [...existing, { id: cardId, state: "suggested", label: value }];
			} else {
				cardId = value;
				const card = CARD_ID.test(cardId) && existing.find(({ id }) => id === cardId);
				if (!card) return respond({ status: "missing" });
				if (card.state === "withdrawn")
					return respond({ status: "unchanged", pin: parent.pin, cardId });
				cards = existing.map((entry) =>
					entry === card ? { ...entry, state: "withdrawn" } : entry,
				);
			}
			const updated = choice.update(
				() =>
					stillEnabled() &&
					sameCheckout() &&
					saveHandoff(
						taskScope,
						{
							taskId: parent.taskId,
							expectedPin: parent.pin,
							writerRef: writer.writerRef,
							sessionRef: binding.sessionRef,
							turnRef,
							cursor: writer.cursor + 1,
							eventId,
							checkpoint: { ...parent.checkpoint, cards },
						},
						{ home },
					),
			);
			if (updated?.status === "saved") await mirror({ afterConfirmedWrite: true });
			if (authorityRevoked || !updated) return unavailable();
			return respond(updated.status === "saved" ? { ...updated, cardId } : updated);
		}
		if (operation === "resume") {
			const reconciled = await mirror();
			if (authorityRevoked) return unavailable();
			const selected = describeHandoff(taskScope, { home, pin: request.pin });
			if (selected.status !== "available" || authority.canOpen !== true) {
				const totals = await counts(selected.count, reconciled);
				if (!stillEnabled() || !sameCheckout()) return unavailable();
				return respond(resumeSummary(selected, totals, authority.canOpen, request.pin, setupUrl));
			}
			const opened = openHandoff(taskScope, { home, pin: selected.pin });
			if (opened.status !== "available") return respond({ status: opened.status });
			const { authored, baseline, transcript, nativeCards, nativeCardGap, imported } =
				opened.checkpoint;
			const requiredHead = opened.recovered ? baseline.head : imported ? live.head : undefined;
			if ((imported || opened.recovered) && !request.pin)
				return stillEnabled() && sameCheckout(requiredHead)
					? respond({
							status: "pin_required",
							pin: opened.pin,
							command: `Pharaoh handoff resume ${opened.pin}`,
						})
					: unavailable();
			const cards = displayHandoffCards(opened.checkpoint.cards, nativeCards);
			let confirmed = false;
			const evidence = await analysis.resumeHandoffEvidence(
				checkout,
				analyzer,
				baseline,
				authored?.selector,
				signal,
				async () => {
					confirmed = await confirm(true, requiredHead);
					return confirmed;
				},
			);
			if (
				!confirmed ||
				evidence?.gaps?.includes("worktree-changed") ||
				!stillEnabled() ||
				!sameCheckout(requiredHead)
			)
				return unavailable();
			const retryClaim = directResume && !route && !imported && !opened.legacyWriter;
			// The native hook invokes this after its final grant check, in the same
			// synchronous delivery as the confirmed response.
			const deliver = () => {
				if (!stillEnabled() || !sameCheckout(requiredHead) || (recovered && !unmanaged()))
					return unavailable();
				// Retirement or invalidation can race the analyzer. Recheck the exact revision before delivery.
				const selection = () => ({
					pin: opened.pin,
					head: live.head,
					observed: {
						taskId: opened.taskId,
						writerRef: opened.writerRef,
						...(retryClaim && !request.pin && { writerSession: opened.writerSession }),
					},
					explicit: Boolean(request.pin),
					handbackRef: request.handbackRef,
					sessionRef: binding.sessionRef,
					turnRef,
					cardCursor: admissionCursor(),
				});
				const claimWithDraft = (claimOptions) =>
					pendingTurn().claim(draftOrigin, (install) =>
						continueHandoff(
							taskScope,
							{
								...selection(),
								...claimOptions,
								installDraft: (expected) =>
									stillEnabled() &&
									sameCheckout(requiredHead) &&
									install(expected) &&
									stillEnabled() &&
									sameCheckout(requiredHead),
							},
							{ home },
						),
					);
				const auto = opened.checkpoint.automatic;
				let commitComparison;
				let status;
				let disposition;
				const recover = `Another chat holds this task. Wait for that chat and all its commands to stop. Then open a terminal in this checkout and run the command below.\npharaoh-mcp handoff recover ${opened.pin}`;
				if (imported) {
					if (
						!mayEdit ||
						baseline.worktreeId !== checkout.worktreeId ||
						baseline.branch !== live.branch ||
						evidence?.head !== live.head ||
						evidence.baselineHead !== baseline.head ||
						!FULL_HEAD.test(live.head)
					)
						return unavailable();
					// The comparison covers commits. The evidence describes this destination worktree only.
					const identity = { ...live, repo: taskScope.repo, githubRepoId: taskScope.githubRepoId };
					const treeRead = analysis.verifyHandoffSourceTree(
						checkout,
						analyzer,
						imported.head,
						signal,
					);
					commitComparison = comparePortableCheckout(imported, identity, treeRead);
					if (["repo-mismatch", "branch-mismatch"].includes(commitComparison)) return unavailable();
					const claimImport = (claimed) =>
						(claimed || (commitComparison === "match" && baseline.head === imported.head)) &&
						stillEnabled() &&
						sameCheckout(live.head) &&
						protect() &&
						sameCheckout(live.head) &&
						stillEnabled();
					const result = choice.update(() => claimWithDraft({ claimImport }));
					if (result?.reason === "compacted" && stillEnabled() && sameCheckout(live.head))
						return respond({ status: "unavailable", pin: opened.pin, message: EXPIRED_EDIT });
					if (
						result?.status === "assigned" &&
						result.recoverable &&
						baseline.head === live.head &&
						stillEnabled() &&
						sameCheckout(live.head)
					)
						return respond({ status: "unavailable", pin: opened.pin, message: recover });
					if (result?.status !== "continued") return unavailable();
					status = "available";
					if (result.handbackRef)
						disposition = {
							handbackCommand: `Pharaoh handoff resume ${opened.pin} ${result.handbackRef}`,
						};
				} else {
					if (!protect()) return unavailable();
					// Manually authored pins also serve as card and transcript inspection commands.
					const writable =
						mayEdit &&
						opened.pin === opened.currentPin &&
						(auto || !request.pin || request.handbackRef);
					const claimWriter = (legacyEnvelope) => claimWithDraft({ legacyEnvelope });
					const result =
						writable &&
						choice.update(
							() =>
								stillEnabled() &&
								sameCheckout() &&
								(opened.legacyWriter
									? withLegacyHandoffDraft(taskScope, home, opened.writerSession, claimWriter)
									: claimWriter()),
						);
					// Only null means the choice or draft lock refused entry. A writer
					// can report "busy" after a mutation and must never be replayed.
					if (retryClaim && result === null) {
						if (!recovered && (!arm() || !sameOrigin(live))) return unavailable();
						return null;
					}
					if (writable && !result) return unavailable();
					const claim = result?.status ?? "continued";
					if (["unresolved", "assigned"].includes(claim))
						disposition = {
							readOnly: true,
							...(result.receipt && { receipt: result.receipt, boundClient: result.client }),
							message:
								claim === "assigned"
									? result.recoverable && baseline.head === live.head && sameCheckout(live.head)
										? recover
										: "Another session holds this checkpoint."
									: result.reason === "compacted"
										? EXPIRED_EDIT
										: result.receipt
											? "Check the session that started this edit. Its completion receipt is still unresolved."
											: "Review this checkpoint in the original client session. The legacy draft has no verifiable completion receipt for this head.",
						};
					if (request.handbackRef && !writable) return unavailable();
					if (!writable) disposition = { readOnly: true };
					if (result?.status === "continued" && result.handbackRef)
						disposition = {
							handbackCommand: `Pharaoh handoff resume ${opened.pin} ${result.handbackRef}`,
						};
					if ((!writable || claim !== "continued") && (!sameCheckout() || !stillEnabled()))
						return unavailable();
					if (result?.writerChanged && describeHandoff(taskScope, { home }).pin !== opened.pin)
						return unavailable();
					status =
						writable && claim === "continued"
							? "available"
							: claim === "continued" || disposition?.readOnly
								? describeHandoff(taskScope, { home, pin: opened.pin }).status
								: claim;
				}
				if (status !== "available")
					return ["retired", "invalidated"].includes(status) ? respond({ status }) : unavailable();
				const capturedAt = captureTime(evidence.capturedAt);
				const gaps = capturedAt
					? evidence.gaps
					: [...evidence.gaps, "caller-snapshot-time-unavailable"];
				return respond({
					status: "opened",
					...disposition,
					pin: opened.pin,
					taskId: opened.taskId,
					...authored,
					...(imported && {
						imported,
						commitComparison,
						destinationHead: live.head,
						sourceWorkWarning: sourceWorkWarning(imported.localEdits),
					}),
					...(auto && {
						observedChanges: opened.checkpoint.observedChanges,
						nextActionSource: authored.nextAction ? "authored" : "inferred",
						nextAction:
							authored.nextAction ??
							"Review the saved changes and affected callers before making another edit.",
					}),
					baseline: {
						head: baseline.head,
						branch: baseline.branch,
						capturedAt: captureTime(baseline.capturedAt),
						gaps: baseline.gaps,
					},
					...(cards?.length && { cards }),
					transcript: {
						captured: Boolean(transcript?.cursor),
						compacted: Boolean(transcript?.compaction),
						...(transcript?.compaction && { compactionTrigger: transcript.compaction.trigger }),
						gaps: [
							...(transcript?.gaps ?? ["transcript-unavailable", CARD_GAP]).filter(
								(gap) => gap !== CARD_GAP || (!cards.length && !nativeCardGap),
							),
							...(nativeCardGap ? [nativeCardGap] : []),
						],
					},
					evidence: {
						...evidence,
						scope: "local",
						capturedAt,
						coverage: gaps.length || evidence.coverage === "incomplete" ? "incomplete" : "complete",
						gaps,
					},
				});
			};
			// Start the short retry budget at the collision. A slow first checkout
			// read still counts against the native deadline. Each attempt rechecks
			// the grant, checkout, consent and exact writer synchronously.
			if (retryClaim)
				return () => {
					const reply = deliver();
					if (reply !== null) return reply;
					return retryBusyLock(deadline, deliver).then((result) => result ?? unavailable());
				};
			return options.deferResume ? deliver : Promise.resolve().then(deliver);
		}
		if (operation === "done" || operation === "withdraw") {
			const observed = handoffRetirementTarget(taskScope, request.pin, { home });
			if (!(await confirm())) return unavailable();
			const endTask = operation === "done" ? finishHandoff : retireHandoff;
			const outcome = choice.update(
				() =>
					stillEnabled() &&
					sameCheckout() &&
					endTask(taskScope, request.pin, {
						home,
						observed: observed ?? {},
						sessionRef: binding.sessionRef,
						native: nativePrompt(),
						upgrade: request.upgrade,
					}),
			);
			if (!outcome) return unavailable();
			if (outcome.continuation) return respond(upgradeReply(request, outcome));
			if (["retired", "finished"].includes(outcome.status))
				await mirror({ afterConfirmedWrite: true });
			if (authorityRevoked) return unavailable();
			return respond(outcome);
		}
		let active =
			!request || request.pin
				? activeHandoffTask(taskScope, binding.sessionRef, {
						home,
						taskId: request?.pin,
						...(!request && !automaticPrompt ? { turnRef } : {}),
					})
				: undefined;
		if (eligibleTaskCard) {
			if (!active) return;
			const { nativeCards, nativeCardGap, transcript: prior } = active.checkpoint;
			const captured = active.cardCursor && readTranscript(prior, active.cardCursor);
			if (captured?.gaps.includes("transcript-stale")) return;
			const { card, ...cursor } = captured || {};
			const changes =
				card && projectHandoffCards(nativeCards, card, digest([binding.sessionRef, active.taskId]));
			if (card && !changes) return; // No native ID from outside the admitted parent may become a card.
			const gap = changes
				? undefined
				: !active.cardCursor
					? "card-evidence-turn-unavailable"
					: captured.gaps.includes("transcript-unavailable")
						? "card-evidence-transcript-unavailable"
						: "card-evidence-pair-unavailable";
			// This native update writes only to the private store. It shows no card to the chat.
			if ((!changes && gap === nativeCardGap) || !(await confirm())) return;
			const transcript = changes
				? mergeHandoffTranscript(prior, cursor, "PostToolUse").evidence
				: prior;
			const saveCard = () =>
				saveHandoff(
					taskScope,
					{
						taskId: active.taskId,
						expectedPin: active.pin,
						writerRef: active.writerRef,
						sessionRef: binding.sessionRef,
						turnRef,
						cursor: active.cursor + 1,
						eventId: digest([client, binding.sessionRef, eligibleTaskCard, "native-task-card"]),
						checkpoint: {
							...active.checkpoint,
							transcript,
							nativeCards: changes ?? nativeCards,
							nativeCardGap: gap,
						},
					},
					{ home },
				);
			const savedCard = choice.update(
				() => stillEnabled() && sameCheckout() && saveBoundary(active, saveCard),
			);
			if (savedCard?.status === "saved") await mirror({ afterConfirmedWrite: true, later: true });
			return;
		}
		if (child) {
			// The user chose an exact parent. Never infer ancestry from a title, transcript or timing.
			if (!protect() || !(await confirm(false, live.head))) return unavailable();
			const objective = { ...screened, goalRef: digest(["child", request.pin, screened.goalRef]) };
			const enrolled = await retryBusyLock(deadline, () => startDraft(objective, undefined));
			return respond(
				enrolled
					? {
							status: "pending",
							message: "The first verified edit will save a child of the selected task.",
						}
					: {
							status: "unavailable",
							message:
								"Check the parent in Pharaoh handoff tasks. Use its current pin and a fresh turn.",
						},
			);
		}
		if (screened) {
			withLegacyHandoffDraft(
				taskScope,
				home,
				binding.sessionRef,
				(draft) => draft && reconcileLegacyHandoff(taskScope, binding.sessionRef, draft, { home }),
			);
			const matching = activeHandoffTask(taskScope, binding.sessionRef, {
				home,
				goalRef: screened.goalRef,
			});
			const expected = matching && {
				taskId: matching.taskId,
				pin: matching.pin,
				writerRef: matching.writerRef,
			};
			// Repeating a request keeps whatever a later message added to its task.
			let objective = screened;
			if (matching?.child)
				objective = screenHandoffPrompt(automaticPrompt, input.prompt, {
					child: true,
					names: true,
				});
			else if (matching && screened.task) {
				const { task, nextAction } = matching.checkpoint.authored;
				const extended = extendRequest(
					task,
					screened.task,
					screened.nextAction ?? nextAction,
					automaticPrompt,
				);
				if (!extended) return;
				objective = { ...screened, task: extended };
			}
			await retryBusyLock(deadline, () => startDraft(objective, expected));
			if (assignedObjective) {
				await options.promptReady;
				if (await confirm(false, live.head))
					return "Another session holds the saved checkpoint for this task. Review its current pin before continuing.";
			}
			return;
		}
		if (!request && automaticPrompt) {
			if (active && continuation && stillEnabled() && sameCheckout()) {
				const { automatic, authored, goalRef } = active.checkpoint;
				const added = automatic && !active.child && continuationRequest(automaticPrompt);
				const task =
					added && extendRequest(authored.task, added, authored.nextAction, automaticPrompt);
				// A message that contradicts the task's Git limits leaves the saved task alone.
				if (added && !task) return;
				const admission = admitHandoff(
					taskScope,
					{ ...active, turnRef, cardCursor: admissionCursor() },
					{ home },
				);
				if (admission.status === "admitted")
					startDraft(task ? { ...authored, task, goalRef } : undefined, {
						taskId: active.taskId,
						pin: active.pin,
						writerRef: active.writerRef,
					});
			}
			return;
		}

		const pending = nativeCall || quota ? pendingTurn() : undefined;
		let pendingEdit = pending?.read();
		const editFailure = input.hook_event_name === "PostToolUseFailure";
		if (
			editFailure &&
			(client !== "claude-code" ||
				!pendingEdit ||
				typeof input.error !== "string" ||
				!input.error.trim() ||
				input.tool_response != null)
		)
			return;
		if (
			nativeCall &&
			input.hook_event_name === "PreToolUse" &&
			!pendingEdit &&
			active &&
			!active.checkpoint.automatic
		) {
			if (
				startDraft(undefined, {
					taskId: active.taskId,
					pin: active.pin,
					writerRef: active.writerRef,
				})
			)
				pendingEdit = pending.read();
		}
		const verified = quota
			? (pendingEdit?.edits.filter((entry) => entry.after && !entry.conflicted) ?? [])
			: [];
		const liveSource = () =>
			stillEnabled() && choice.read()?.status === record.status && liveGrant(live);
		const deliverPin = (pin) => {
			const deliver = () =>
				eligibleGlobal() && liveSource() ? quoted({ status: "saved", pin }) : undefined;
			return options.deferResume ? deliver : deliver();
		};
		const markedQuotaId = (raw) =>
			"q" +
			digest(["handoff-quota-v1", raw, source, taskScope, binding.sessionRef, turnRef]).slice(1);
		const committedQuota = (id) => {
			if (typeof id !== "string" || !stillEnabled() || !sameCheckout()) return false;
			let raw = id;
			if (id.startsWith("q")) {
				if (!/^q[a-f0-9]{63}$/.test(id) || !eligibleGlobal() || !source || !liveSource())
					return false;
				const latest = pending.read();
				const matches =
					latest?.source === source &&
					latest.proofs?.filter((proof) => markedQuotaId(proof) === id);
				if (matches?.length !== 1) return false;
				raw = matches[0];
			}
			return (
				/^[a-f0-9]{64}$/.test(raw) &&
				Boolean(
					committedHandoffEdit(taskScope, raw, binding.sessionRef, turnRef, { home, grantRef }),
				)
			);
		};
		const runQuota = async (receiptId, checkpoint) => {
			const { advanceClaudeQuota } = await import("./handoff-quota.mjs");
			return advanceClaudeQuota(input, {
				home,
				sessionRef: binding.sessionRef,
				scopeRef: digest(["claude-quota", taskScope]),
				receiptId,
				checkpoint,
				committed: committedQuota,
			});
		};
		if (quota && verified.length !== 1) {
			await runQuota(undefined, () => false);
			return;
		}
		const call = quota ? verified[0].call : nativeCall;
		const checkpointEvent = quota ? "PostToolUse" : input.hook_event_name;

		const receiptId = call && editId(pendingEdit?.origin, call);
		const selected = pendingEdit?.edits.find((item) => item.call === call);
		const marked = selected?.local;
		if (marked && (!eligibleGlobal() || !source || pendingEdit.source !== source)) return;
		const quotaId = marked ? markedQuotaId(receiptId) : receiptId;
		if (pendingEdit?.source && !liveSource()) return;
		if (input.hook_event_name === "PreToolUse") {
			if (pendingEdit && !pendingEdit.completed.includes(call)) {
				const before = editFingerprints(false);
				if (before?.length) {
					const admission = choice.update(
						() => stillEnabled() && sameCheckout() && reserve(pending, taskScope, before),
					);
					if (admission !== true)
						return quoted({
							status: "unsaved",
							message:
								"This edit has no checkpoint reservation. Check the active session and saved pin.",
						});
				}
			}
			return;
		}
		// Rebuild evidence on the successor only if this sealed admission was carried
		// there by its writer. A different grant, task or generation cannot authorize a retry.
		const advancedReceipt = (expected) => {
			if (pendingEdit?.source && !liveSource()) return false;
			if (quota || !stillEnabled() || performance.now() >= deadline) return false;
			const latest = pending.read();
			const edit = latest?.edits.find((item) => item.call === call);
			const next = edit?.expected;
			return (
				latest?.origin === pendingEdit?.origin &&
				!edit?.conflicted &&
				next &&
				next.pin !== expected?.pin &&
				(!expected || (next.writerRef === expected.writerRef && next.taskId === expected.taskId))
			);
		};
		let draft;
		let after;
		let changes;
		let readAfter;
		let matchedTranscript;
		if (pendingEdit) {
			let receipt = selected;
			if (
				receipt?.input &&
				!quota &&
				(receipt.input !== inputRef || receipt.tool !== input.tool_name)
			)
				return;
			if (!receipt && !quota && !handoffCallSettled(pendingEdit, call) && editedSource())
				return stillEnabled() ? quoted({ status: "unsaved", message: LOST_START }) : undefined;
			if (!receipt || receipt.conflicted || (editFailure && receipt.after)) return;
			const samePatch = receipt.patchDigest === patchDigest;
			if (!samePatch && receipt.patchDigest !== undefined) return;
			// The catalog write may have committed just before the draft acknowledgment was lost.
			if (receipt.after && marked) {
				// A prior attempt may have died on either side of the catalog commit.
				// Confirm independently before acknowledging or returning any saved pin.
				if (
					!quota &&
					(failedPost ||
						!eligibleCheckpoint ||
						!input.tool_response ||
						options.validEditResponse?.() === false)
				)
					return;
				const priorCommit = committedHandoffEdit(
					taskScope,
					receiptId,
					binding.sessionRef,
					turnRef,
					{ home, grantRef },
				);
				if (priorCommit && (!(await confirm(false, live.head)) || !liveSource())) return;
				const repair = choice.update(
					() =>
						liveSource() &&
						pending.promote(
							call,
							receipt.expected,
							receipt.after,
							() => {
								const found = committedHandoffEdit(
									taskScope,
									receiptId,
									binding.sessionRef,
									turnRef,
									{
										home,
										grantRef,
										outstanding: {
											writerRef: receipt.expected?.writerRef,
											patchDigest,
											reverted: () => {
												const disk = quota
													? pendingFingerprints(receipt.before.map(([path]) => path))
													: editFingerprints(true);
												return quoted(disk) === quoted(receipt.before);
											},
										},
									},
								);
								if (found?.committedPin && priorCommit?.committedPin !== found.committedPin) return;
								return found;
							},
							receiptId,
						),
				);
				if (repair?.acknowledged) {
					if (quota) {
						await runQuota(quotaId, () => false);
						return;
					}
					return deliverPin(repair.committedPin);
				}
				if (repair?.status !== "outstanding") return;
			} else if (receipt.after) {
				const committed = committedHandoffEdit(taskScope, receiptId, binding.sessionRef, turnRef, {
					home,
					grantRef,
				});
				if (committed) {
					const repaired = pending.promote(call, receipt.expected, receipt.after, () => committed);
					if (!repaired || !stillEnabled()) return;
					if (quota) {
						await runQuota(receiptId, () => true);
						return;
					}
					return quoted({ status: "saved", pin: committed.committedPin });
				}
			}
			// A pre-upgrade receipt without a digest can acknowledge an already
			// committed pin above, but cannot prove a new patch save or no-op.
			if (!samePatch) return;
			const consumeReceipt = () => {
				// Settle the exact admission before removing the draft's evidence. A late
				// successful callback cannot save against a consumed reservation.
				if (settle(taskScope, receiptId, receipt).status === "settled") pending.stale(call);
			};
			if (
				!quota &&
				(editFailure ||
					input.tool_response?.success === false ||
					input.tool_response?.is_error === true ||
					input.tool_response?.isError === true)
			) {
				if (receipt.after || receipt.tool !== input.tool_name) return;
				// Verify the callback's own input. Reading just the reserved paths
				// would let a failure for a different file consume this admission.
				const current = editFingerprints(false);
				if (
					!current ||
					current.length !== receipt.before.length ||
					current.some(([path], index) => path !== receipt.before[index][0]) ||
					!stillEnabled() ||
					!sameCheckout()
				)
					return;
				if (JSON.stringify(current) === JSON.stringify(receipt.before)) consumeReceipt();
				else if (!editFailure) pending.conflict(call);
				return;
			}
			// An ambiguous callback fences replay but cannot certify settlement.
			if (
				!quota &&
				(!eligibleCheckpoint ||
					(receipt.tool !== undefined && receipt.tool !== input.tool_name) ||
					!input.tool_response)
			) {
				pending.conflict(call);
				return;
			}
			// A sibling callback can promote every receipt while this callback is reading evidence.
			const readCurrent = () =>
				pending.currentReceipt(call, (taskId) =>
					activeHandoffTask(taskScope, binding.sessionRef, { home, taskId }),
				);
			let current = readCurrent();
			if (current === null) {
				current = await retryBusyLock(deadline, readCurrent);
				if (!current && stillEnabled() && !quota)
					return quoted({
						status: "unsaved",
						message: "The edit receipt is busy. Check the saved pin before retrying.",
					});
			}
			if (!current) return;
			receipt = current.receipt;
			active = current.active;
			const { before, expected } = receipt;
			readAfter = quota
				? () => pendingFingerprints(receipt.after.map(([path]) => path))
				: () => editFingerprints(true);
			after = readAfter();
			if (
				!after ||
				before.length !== after.length ||
				before.some(([path], index) => path !== after[index][0])
			) {
				pending.conflict(call);
				return;
			}
			changes = observedChanges(before, after);
			if (!changes.length) {
				if (marked && receipt.after) {
					return;
				}
				if (
					receipt.input &&
					receipt.head === live.head &&
					!receipt.local &&
					!expected &&
					!receipt.after &&
					source &&
					pendingEdit.origin === draftOrigin
				) {
					const { actor, tenantId, installationId, githubRepoId, repoAccessEpoch } = authority;
					const locator = { actor, tenantId, installationId, githubRepoId, repoAccessEpoch };
					const guard = guardFor(live, stillEnabled, () => quoted(readAfter()) === quoted(before));
					choice.update(() =>
						pending.settle(call, inputRef, locator, (item) =>
							settle(taskScope, receiptId, item, guard),
						),
					);
					return;
				}
				consumeReceipt();
				return;
			}
			const observedTranscript = receipt.after
				? receipt.transcript
				: readTranscript(expected ? active?.checkpoint.transcript : undefined);
			const verify = () => pending.verify(call, expected, after, observedTranscript);
			let latched = verify();
			if (latched === null) latched = await retryBusyLock(deadline, verify);
			if (!latched && advancedReceipt(expected)) return runHandoff(input, options);
			if (!latched)
				return stillEnabled() && !quota
					? quoted({
							status: "unsaved",
							message:
								"The verified edit has no save receipt. Check the current pin in the active session.",
						})
					: undefined;
			matchedTranscript = latched.transcript;
			draft = { authored: pendingEdit.authored, expected, origin: pendingEdit.origin };
		}
		// A native post must never fall through to the authored checkpoint path.
		// Losing the draft does not cancel the admission or authorize an unbound write.
		if (!request && !draft && checkpointEvent === "PostToolUse") {
			if (!active || !eligibleCheckpoint || !(await confirm(false, live.head))) return;
			return stillEnabled() && sameCheckout(live.head)
				? quoted({
						status: "unsaved",
						message:
							"Handoff couldn't verify the edit receipt. The previous checkpoint is still available.",
					})
				: undefined;
		}
		const prior = draft && !draft.expected ? undefined : active;
		if (!request && !draft && !prior) return;
		if (request?.pin && active?.taskId !== request.pin) return respond({ status: "missing" });
		const { goalRef, parentTaskId, ...fields } =
			(request
				? authoredTask(request.body)
				: (draft?.authored ??
					(prior && { ...prior.checkpoint.authored, goalRef: prior.checkpoint.goalRef }))) ?? {};
		const authored = fields.task ? fields : undefined;
		const imported = prior?.checkpoint.imported;
		if (!authored && (request || !imported))
			return respond({ status: "invalid_checkpoint", message: CHECKPOINT });
		const event =
			checkpointEvent === "PostToolUse"
				? call || nativeIdentifier(input.tool_use_id)
				: options.nativeTurn;
		if (!event || !stillEnabled()) return unavailable();
		const automatic = Boolean((draft && !prior) || prior?.checkpoint.automatic);
		const previousTranscript = prior?.checkpoint.transcript;
		const capturedTranscript = draft
			? (matchedTranscript ?? { gaps: ["transcript-unavailable", "card-evidence-unavailable"] })
			: readTranscript(previousTranscript);
		const { evidence: transcript, changed: transcriptChanged } = mergeHandoffTranscript(
			previousTranscript,
			capturedTranscript,
			checkpointEvent,
		);
		let confirmedSave = false;
		let changedDuringCapture = false;
		const persist = async (quotaExpiresAt = Infinity) => {
			const baseline = await analysis.captureHandoffEvidence(
				checkout,
				analyzer,
				signal,
				authored?.selector,
			);
			if (
				!baseline ||
				(imported &&
					(!FULL_HEAD.test(live.head) ||
						baseline.head !== live.head ||
						baseline.branch !== live.branch ||
						baseline.worktreeId !== checkout.worktreeId ||
						baseline.gaps.includes("worktree-changed")))
			)
				return;
			if (
				!(await confirm(false, imported || marked ? live.head : undefined)) ||
				Date.now() >= quotaExpiresAt ||
				// A background save returns at most an opaque pin. Only conversations
				// receiving private evidence must stay local for subsequent memory calls.
				(!background && !protect())
			)
				return;
			confirmedSave = true;
			if (draft && JSON.stringify(after) !== JSON.stringify(readAfter())) {
				changedDuringCapture = true;
				return;
			}
			const previous = prior?.checkpoint.baseline;
			const progress = ({ capturedAt: _time, ...facts }) => quoted(facts);
			const stableBaseline =
				previous &&
				quoted(prior.checkpoint.authored) === quoted(authored) &&
				progress(previous) === progress(baseline)
					? previous
					: baseline;
			const checkpoint =
				stableBaseline === previous && !transcriptChanged && !changes
					? prior.checkpoint
					: {
							authored,
							goalRef,
							cards: prior?.checkpoint.cards,
							nativeCards: prior?.checkpoint.nativeCards,
							nativeCardGap: prior?.checkpoint.nativeCardGap,
							baseline: stableBaseline,
							transcript,
							...(automatic && {
								automatic,
								observedChanges: prior?.child
									? (changes ?? prior.checkpoint.observedChanges)
									: mergeChanges(changes, prior?.checkpoint.observedChanges),
							}),
						};
			const storeCheckpoint = () => {
				const result = saveHandoff(
					taskScope,
					{
						...(draft && { receiptId, grantRef, parentTaskId, patchDigest }),
						sourceClient: client,
						progress: Boolean(changes?.length),
						...(prior && {
							taskId: prior.taskId,
							expectedPin: draft?.expected?.pin ?? prior.pin,
							writerRef: draft?.expected ? draft.expected.writerRef : prior.writerRef,
						}),
						sessionRef: binding.sessionRef,
						turnRef,
						cardCursor:
							client === "claude-code" && capturedTranscript.sessionRef === binding.sessionRef
								? capturedTranscript.cursor
								: undefined,
						cursor: prior ? prior.cursor + 1 : 0,
						eventId: draft
							? prior
								? receiptId
								: draft.origin
							: digest([
									client,
									binding.sessionRef,
									event,
									checkpointEvent,
									...(checkpointEvent === "PostCompact" && transcriptChanged
										? [
												transcript?.cursor?.digest,
												transcript?.compaction?.trigger,
												transcript?.gaps,
											]
										: []),
								]),
						checkpoint,
					},
					{ home },
				);
				// An idempotent store return can also describe an origin replay. Only the
				// exact receipt can remove a local latch or leave a quota proof.
				if (marked && result.status === "unchanged") {
					const committed = committedHandoffEdit(
						taskScope,
						receiptId,
						binding.sessionRef,
						turnRef,
						{ home, grantRef },
					);
					if (!committed || committed.committedPin !== result.pin) return { status: "stale" };
				}
				// A matched, verified edit that hit storage limits is settled, but never saved.
				// Keep its grant available for a new edit without carrying this admission forward.
				if (
					draft &&
					result.status === "limit" &&
					settleHandoffEdit(
						taskScope,
						{
							id: receiptId,
							patchDigest,
							grantRef,
							sessionRef: binding.sessionRef,
							turnRef,
							writerRef: draft.expected?.writerRef,
						},
						{ home },
					).status === "settled"
				)
					return { ...result, settled: true };
				return result;
			};
			const save = draft ? storeCheckpoint : () => saveBoundary(prior, storeCheckpoint);
			const savedRevision = choice.update(
				() =>
					Date.now() < quotaExpiresAt &&
					stillEnabled() &&
					sameCheckout(imported ? live.head : undefined) &&
					(!pendingEdit?.source || liveSource()) &&
					(draft
						? pending.promote(call, draft.expected, after, save, marked ? receiptId : undefined)
						: save()),
			);
			if (savedRevision?.status === "saved") {
				if (marked) mirrorGuard = liveSource;
				await mirror({ afterConfirmedWrite: true, later: true });
			}
			return savedRevision;
		};
		if (quota) {
			await runQuota(quotaId, async ({ expiresAt }) => {
				const result = await persist(expiresAt);
				if (marked) return committedQuota(quotaId);
				return result?.status === "saved" || result?.status === "unchanged";
			});
			return;
		}
		const savedRevision = await persist();
		if (marked && savedRevision?.acknowledged !== undefined) {
			if (!savedRevision.acknowledged || savedRevision.status !== "saved") return;
			return deliverPin(savedRevision.pin);
		}
		if (
			!savedRevision &&
			draft &&
			confirmedSave &&
			!changedDuringCapture &&
			advancedReceipt(draft.expected)
		)
			return runHandoff(input, options);
		if (authorityRevoked) return unavailable();
		if (
			!request &&
			draft &&
			confirmedSave &&
			stillEnabled() &&
			sameCheckout() &&
			!["saved", "unchanged"].includes(savedRevision?.status)
		)
			return quoted({
				status: "unsaved",
				message: changedDuringCapture
					? "The file changed while Handoff was saving. Check the current edit before continuing."
					: savedRevision?.status === "limit"
						? "Checkpoint storage is full. Review and retire a saved task, then retry the edit."
						: "Check the active session and saved pin before retrying this edit.",
			});
		if (!request)
			return savedRevision?.status === "saved" && input.hook_event_name === "PostToolUse"
				? quoted({ status: "saved", pin: savedRevision.pin })
				: undefined;
		return savedRevision ? respond(savedRevision) : unavailable();
	} catch {
		// A failed optional save never interrupts a tool or exposes private failure details.
		return unavailable();
	}
}

/** All installed surfaces use the same fresh account and checkout authority. */
export async function runAuthorizedHandoffManager(
	input,
	{ access, rootIntent, nativeSessionRef, current, home },
) {
	const request = structuredClone(input);
	const { isDeepStrictEqual } = await import("node:util");
	if (request?.action === "batch") {
		// Neither the literal JSON command nor a tool argument may supply thread identity.
		if (
			rootIntent ||
			typeof nativeSessionRef !== "string" ||
			!/^[a-f0-9]{64}$/.test(nativeSessionRef)
		)
			return { status: "denied" };
	} else if (
		nativeSessionRef !== undefined ||
		(request?.action !== "status" &&
			(!rootIntent || !isDeepStrictEqual(await rootIntent(), request)))
	)
		return { status: "denied" };
	const { runInstalledHandoffManager } = await import("./handoff-manager.mjs");
	const { productionManagerServices } = await import("./handoff-workers.mjs");
	return runInstalledHandoffManager(request, {
		access,
		...productionManagerServices(home),
		pending: pendingBatch,
		current,
		nativeSessionRef,
	});
}

export async function runHandoffSupervisor(launchId, client, server) {
	const { installedHandoffSupervisor } = await import("./handoff-manager.mjs");
	const { supervisorInstallation, monitorHandoffWorker } = await import("./handoff-workers.mjs");
	const { access, adapter, withExitJournal } = await supervisorInstallation(
		launchId,
		client,
		server,
	);
	const service = installedHandoffSupervisor(launchId, access, adapter);
	await monitorHandoffWorker(launchId, withExitJournal(service));
}
