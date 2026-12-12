/** Installed, on-device checkpoint commands. Only the verified repo slug goes to authority. */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import { safeRecap } from "../project-memory/execute-turn.mjs";
import { comparePortableCheckout } from "../project-memory/handoff-portable.mjs";
import {
	acknowledgeHandoffManifest,
	acknowledgeLegacyHandoffManifest,
	activeHandoffTask,
	admitHandoff,
	continueHandoff,
	describeHandoff,
	handoffManifest,
	handoffRetirementPending,
	legacyHandoffManifest,
	localHandoffTaskIds,
	openHandoff,
	retireHandoff,
	saveHandoff,
} from "../project-memory/handoff-store.mjs";
import { sessionLocalSensitivity } from "../project-memory/local.mjs";
import {
	HandoffAuthorityRevoked,
	PilotError,
	PROJECT_MEMORY_ORIGIN,
} from "../project-memory/memory-api.mjs";
import { readHookPreferences } from "../project-memory/preferences.mjs";
import {
	discardHandoffCheckoutDrafts,
	isHandoffContinuation,
	pendingHandoffTurn,
	screenHandoffPrompt,
} from "./handoff-pending.mjs";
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
	writeRuntimeJSON,
} from "./runtime-storage.mjs";

const NOTICE = [
	"Pharaoh Handoff can save your task after a verified edit. The task and Git evidence stay on this device.",
	"Pharaoh sends the repo name and opaque task metadata to check access, plan, and counts. With Pro or an active trial, you can reopen the task on this checkout if you still have access.",
	"Send Pharaoh handoff consent to enable it, then Pharaoh handoff resume to reopen a saved task.",
].join("\n\n");
const RETRY = "Send the Handoff command again in a new turn.";
const RESTATE =
	"Handoff didn't save this request. Restate the task in plain language without private details, then make a verified edit.";
const SETUP =
	"Send Pharaoh handoff setup in this session and read the notice before sending Pharaoh handoff consent.";
const SYNTAX =
	"Send Pharaoh handoff setup or Pharaoh handoff resume. To open a specific revision, add a space and its 32-character pin after resume.";
const CHECKPOINT =
	"Start with Pharaoh handoff checkpoint. For updates, keep the same task ID after checkpoint on the first line. Put JSON with task, nextAction and selector (file:function) on the next line.";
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

// Build the restricted reply from the count and opaque pin only. Never echo
// an unrecognized pin, or point a reader at a different task after a miss.
function resumeSummary(selected, totals, canOpen, requestedPin) {
	if (selected.status === "available") {
		return {
			status: "locked",
			...totals,
			pin: selected.pin,
			message: `With Pro or an active trial, send Pharaoh handoff resume ${selected.pin} here.`,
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
				: "With Pro or an active trial, send Pharaoh handoff resume in the original checkout where you saved the task.",
	};
}

function command(input) {
	if (input.hook_event_name !== "UserPromptSubmit" || typeof input.prompt !== "string") return;
	const prompt = input.prompt.trim();
	if (!/^pharaoh handoff\b/i.test(prompt)) return;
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
async function retryBusyLock(deadline, attempt) {
	const until = Math.min(deadline, performance.now() + 500);
	while (performance.now() < until) {
		const result = attempt();
		if (result !== null) return result;
		await delay(15);
	}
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

/** A local native entry point. No repo, task count, credentials or saved content is rendered. */
export function handoffSessionNotice({ client, home, scope, entry, origin, checkout }) {
	if (!memoryAllowed(home, client)) return;
	const localInstallation = installationFor(entry, origin, scope);
	const saved = choiceAt(home, localInstallation, checkout.worktreeId).read();
	if (saved !== undefined && !activeChoice(saved)) return;
	return "If this account has access to Handoff in this checkout, Pharaoh can save progress on this device after verified edits. To reopen a saved task with Pro or an active trial, send Pharaoh handoff resume.";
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
export async function handoffMoveConsent({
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
	if (authority?.canOpen !== true || !checkout?.worktreeId || !branch) return;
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
		generation,
		current,
		withConsent(action) {
			return choice.update(() => (current() ? action() : undefined)) ?? undefined;
		},
	};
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

function captureTime(milliseconds) {
	return Number.isSafeInteger(milliseconds) ? new Date(milliseconds).toJSON() : null;
}

/** Keep unrelated prompts and edit events in the normal hook flow. */
export async function runHandoff(input, options) {
	const request = command(input);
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
		current,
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
	if (request?.syntax) {
		return quoted({
			status: "unavailable",
			message: checkout && binding && current() ? request.syntax : RETRY,
		});
	}
	const screened = screenHandoffPrompt(automaticPrompt, input.prompt);
	const continuation = isHandoffContinuation(automaticPrompt, input.prompt);
	if (
		!request &&
		!eligibleCheckpoint &&
		!screened &&
		!continuation &&
		!automaticEdit &&
		!eligibleTaskCard &&
		!quota
	)
		return;
	const respond = (value) => request && (typeof value === "string" ? value : quoted(value));
	let authorityRevoked = false;
	let failure = RETRY;
	const unavailable = () =>
		authorityRevoked && current()
			? respond({
					status: "revoked",
					message:
						"Handoff access was revoked. Ask an admin to restore access before trying again.",
				})
			: respond({
					status: "unavailable",
					message: failure !== RETRY && current() ? failure : RETRY,
				});
	if (!checkout || !binding || !current() || !analysis?.handoffAuthority) return unavailable();
	try {
		const origin = new URL(configuredServer ?? PROJECT_MEMORY_ORIGIN).origin;
		if (new URL(credentials?.sse_url).origin !== origin) return unavailable();
		const localInstallation = installationFor(entry, origin, scope);
		const choice = choiceAt(home, localInstallation, checkout.worktreeId);
		const saved = choice.read();
		const operation = request?.operation;
		const mayEdit =
			input.agent_id == null && !["plan", "read-only"].includes(input.permission_mode);
		const allowed = () => memoryAllowed(home, client);
		if (!request && !mayEdit) return;
		if (operation === "off") {
			return (
				(await retryBusyLock(deadline, () =>
					choice.update((write) => {
						if (!current() || performance.now() >= deadline) return;
						write({ status: "off" });
						discardHandoffCheckoutDrafts(home, localInstallation, checkout.worktreeId);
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
		const firstUse =
			saved === undefined &&
			mayEdit &&
			((!request && screened) ||
				operation === "resume" ||
				(operation === "checkpoint" && !request.pin && authoredTask(request.body)));
		if (!firstUse && !activeChoice(saved) && operation !== "setup" && operation !== "consent")
			return respond({ status: "consent_required", message: SETUP });
		const signal = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
		const background = request === undefined;
		const authorize = async () => {
			if (authorityRevoked || !allowed() || !current() || signal.aborted) return;
			// The memory client normalizes transport failures and unusable replies to
			// the same error. Only a failed fetch warrants connection advice.
			let sent = false;
			let transportFailed = false;
			const fetcher = async (url, init) => {
				try {
					sent = true;
					return await handoffFetch(url, init);
				} catch (error) {
					transportFailed = true;
					throw error;
				}
			};
			try {
				return await analysis.handoffAuthority(checkout.repoSlug, credentials, {
					fetcher,
					server: configuredServer,
					background,
					timeoutMs: Math.max(1, Math.floor(deadline - performance.now())),
				});
			} catch (error) {
				if (!(error instanceof HandoffAuthorityRevoked)) {
					// The evidence reader can catch a failed confirmation before we reply.
					failure = accessGuidance(error, sent, transportFailed);
					throw error;
				}
				authorityRevoked = true;
			}
		};
		const authority = await authorize();
		if (!authority || !current() || signal.aborted) return unavailable();
		const live = await analysis.readHandoffCheckout(checkout, analyzer, signal);
		if (!live?.branch || live.worktreeId !== checkout.worktreeId || !current() || signal.aborted)
			return unavailable();
		const taskScope = scopeFor(authority, localInstallation, checkout, live.branch);
		const turnRef = digest([binding.sessionRef, options.turnRef]);
		const sameCheckout = (expectedHead) => {
			const identity = analysis.readHandoffCheckout(checkout, analyzer, signal);
			return (
				identity?.branch === live.branch &&
				identity.worktreeId === checkout.worktreeId &&
				(expectedHead === undefined || identity.head === expectedHead)
			);
		};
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
		const confirm = async (premium = false, expectedHead) => {
			if (!stillEnabled()) return false;
			const latest = await authorize();
			if (!latest || (premium && latest.canOpen !== true) || !stillEnabled()) return false;
			const scopeNow = scopeFor(latest, localInstallation, checkout, live.branch);
			if (quoted(taskScope) !== quoted(scopeNow)) return false;
			const identity = await analysis.readHandoffCheckout(checkout, analyzer, signal);
			return (
				identity?.branch === live.branch &&
				identity.worktreeId === checkout.worktreeId &&
				(expectedHead === undefined || identity.head === expectedHead) &&
				stillEnabled()
			);
		};
		if (adviceOnly) {
			// The hook can be reading its first-prompt cue in parallel. Confirm at delivery.
			await options.promptReady;
			if (!(await confirm(false, live.head))) return;
			return (
				choice.update(() => (stillEnabled() && sameCheckout(live.head) ? RESTATE : undefined)) ??
				undefined
			);
		}
		const canSend = () =>
			stillEnabled() && sameCheckout() && sessionLocalSensitivity(binding, { home }) !== "unknown";
		const metadataOptions = () => ({
			server: configuredServer,
			canSend,
			background,
			timeoutMs: Math.min(500, Math.floor(deadline - performance.now() - 150)),
		});
		const publish = async (manifest, currentManifest, writeAuthorized) => {
			if (metadataOptions().timeoutMs < 100 || (!writeAuthorized && !(await confirm())))
				return false;
			try {
				const { status } = await analysis.handoffMirror(
					checkout.repoSlug,
					authority,
					manifest,
					credentials,
					{
						...metadataOptions(),
						canSend: () =>
							canSend() && quoted(currentManifest(taskScope, { home })) === quoted(manifest),
					},
				);
				return ["mirrored", "unchanged"].includes(status) && canSend();
			} catch {
				return false;
			}
		};
		const mirror = async ({ afterConfirmedWrite = false } = {}) => {
			if (!analysis.handoffMirror || !canSend()) return false;
			const legacy = legacyHandoffManifest(taskScope, { home });
			if (
				legacy &&
				(!(await publish(legacy, legacyHandoffManifest, afterConfirmedWrite)) ||
					acknowledgeLegacyHandoffManifest(taskScope, legacy, { home }) !== true)
			)
				return false;
			const manifest = handoffManifest(taskScope, { home });
			return (
				!manifest ||
				((await publish(manifest, handoffManifest, afterConfirmedWrite && !legacy)) &&
					acknowledgeHandoffManifest(taskScope, manifest, { home }) === true)
			);
		};
		const counts = async (local, reconciled) => {
			if (
				!analysis.handoffCount ||
				metadataOptions().timeoutMs < 100 ||
				!canSend() ||
				!(await confirm())
			)
				return { count: local };
			const ids = localHandoffTaskIds(taskScope, { home });
			if (ids.length !== local) return { count: local };
			const manifest = handoffManifest(taskScope, { home });
			try {
				const { count: hosted, overlap } = await analysis.handoffCount(
					checkout.repoSlug,
					authority,
					ids,
					credentials,
					metadataOptions(),
				);
				if (
					!reconciled ||
					!canSend() ||
					handoffRetirementPending(taskScope, { home }) ||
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
		const pendingTurn = () =>
			pendingHandoffTurn({
				home,
				scope: taskScope,
				sessionRef: binding.sessionRef,
				epoch,
				nativeTurn: options.turnRef,
				expiresAt,
				consentGeneration: record.generation,
				current: stillEnabled,
			});
		const startDraft = (authored, expected) =>
			stillEnabled() &&
			sameCheckout() &&
			pendingTurn().start(
				authored,
				expected,
				digest([client, binding.sessionRef, options.nativeTurn, "automatic-checkpoint"]),
			);
		const saveBoundary = (parent, save) =>
			parent?.checkpoint.automatic &&
			(eligibleTaskCard || ["PreCompact", "PostCompact"].includes(input.hook_event_name))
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
			if (!writer || writer.pin !== parent.pin) return respond({ status: "stale" });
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
				return respond(resumeSummary(selected, totals, authority.canOpen, request.pin));
			}
			const opened = openHandoff(taskScope, { home, pin: selected.pin });
			if (opened.status !== "available") return respond({ status: opened.status });
			const { authored, baseline, transcript, nativeCards, nativeCardGap, imported } =
				opened.checkpoint;
			if (imported && !request.pin)
				return stillEnabled() && sameCheckout()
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
					confirmed = await confirm(true, imported ? live.head : undefined);
					return confirmed;
				},
			);
			if (
				!confirmed ||
				evidence?.gaps?.includes("worktree-changed") ||
				!stillEnabled() ||
				!sameCheckout(imported ? live.head : undefined)
			)
				return unavailable();
			// Retirement or invalidation can race the analyzer. Recheck the exact revision before delivery.
			const selection = () => ({
				pin: opened.pin,
				sessionRef: binding.sessionRef,
				turnRef,
				cardCursor: admissionCursor(),
			});
			const auto = opened.checkpoint.automatic;
			let commitComparison;
			let status;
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
				const claim = choice.update(() =>
					continueHandoff(taskScope, { ...selection(), claimImport }, { home }),
				)?.status;
				status = claim === "continued" ? "available" : claim;
			} else {
				if (!protect()) return unavailable();
				const claim = request.pin
					? "continued"
					: continueHandoff(taskScope, selection(), { home }).status;
				if (
					claim === "continued" &&
					auto &&
					!request.pin &&
					mayEdit &&
					!startDraft(undefined, { taskId: opened.taskId, pin: opened.pin })
				)
					return unavailable();
				if (!sameCheckout() || !stillEnabled()) return unavailable();
				status =
					claim === "continued"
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
		}
		if (operation === "done" || operation === "withdraw") {
			if (!(await confirm())) return unavailable();
			const retired = retireHandoff(taskScope, request.pin, { home });
			if (retired.status === "retired") await mirror({ afterConfirmedWrite: true });
			if (authorityRevoked) return unavailable();
			return respond(retired);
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
			if (savedCard?.status === "saved") await mirror({ afterConfirmedWrite: true });
			return;
		}
		if (screened) {
			const matching = activeHandoffTask(taskScope, binding.sessionRef, {
				home,
				goalRef: screened.goalRef,
			});
			const expected = matching && { taskId: matching.taskId, pin: matching.pin };
			await retryBusyLock(deadline, () => startDraft(screened, expected));
			return;
		}
		if (!request && automaticPrompt) {
			if (active && continuation && stillEnabled() && sameCheckout()) {
				const admission = admitHandoff(
					taskScope,
					{ ...active, turnRef, cardCursor: admissionCursor() },
					{ home },
				);
				if (admission.status === "admitted" && active.checkpoint.automatic)
					startDraft(undefined, { taskId: active.taskId, pin: active.pin });
			}
			return;
		}
		const nativeCall = automaticEdit && nativeIdentifier(input.tool_use_id);
		const pending = nativeCall || quota ? pendingTurn() : undefined;
		const pendingEdit = pending?.read();
		const verified = quota ? (pendingEdit?.edits.filter((entry) => entry.after) ?? []) : [];
		if (quota && verified.length !== 1) return;
		const call = quota ? verified[0].call : nativeCall;
		const checkpointEvent = quota ? "PostToolUse" : input.hook_event_name;

		if (input.hook_event_name === "PreToolUse") {
			if (pendingEdit && !pendingEdit.completed.includes(call)) {
				const before = editFingerprints(false);
				if (before?.length) pending.observe(call, before, input.tool_name);
			}
			return;
		}
		let draft;
		let after;
		let changes;
		let readAfter;
		let matchedTranscript;
		if (pendingEdit) {
			const receipt = pendingEdit.edits.find((edit) => edit.call === call);
			if (!receipt) return;
			// A failed callback consumes its receipt. A later replay must not be
			// able to claim an unrelated change to the same file.
			if (
				!quota &&
				(!eligibleCheckpoint ||
					// Older pre-edit receipts only bound the call and paths. Still require
					// a successful result and a changed fingerprint for those exact paths.
					(receipt.tool !== undefined && receipt.tool !== input.tool_name) ||
					!input.tool_response ||
					input.tool_response.success === false)
			) {
				pending.stale(call);
				return;
			}
			const { before, expected } = receipt;
			if (expected)
				active = activeHandoffTask(taskScope, binding.sessionRef, {
					home,
					taskId: expected.taskId,
				});
			if (expected && (expected.taskId !== active?.taskId || expected.pin !== active.pin)) {
				pending.stale(call);
				return;
			}
			readAfter = quota
				? () => pendingFingerprints(receipt.after.map(([path]) => path))
				: () => editFingerprints(true);
			after = readAfter();
			if (
				!after ||
				before.length !== after.length ||
				before.some(([path], index) => path !== after[index][0])
			) {
				pending.stale(call);
				return;
			}
			changes = observedChanges(before, after);
			if (!changes.length) {
				pending.stale(call);
				return;
			}
			const observedTranscript = receipt.after
				? receipt.transcript
				: readTranscript(expected ? active?.checkpoint.transcript : undefined);
			const latched = pending.verify(call, expected, after, observedTranscript);
			if (!latched) return;
			matchedTranscript = latched.transcript;
			draft = { authored: pendingEdit.authored, expected, origin: pendingEdit.origin };
		}
		const prior = draft && !draft.expected ? undefined : active;
		if (!request && !draft && (!prior || (automaticEdit && prior.checkpoint.automatic))) return;
		if (request?.pin && active?.taskId !== request.pin) return respond({ status: "missing" });
		const { goalRef, ...fields } =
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
		const automatic = Boolean(draft || prior?.checkpoint.automatic);
		const previousTranscript = prior?.checkpoint.transcript;
		const capturedTranscript = draft
			? (matchedTranscript ?? { gaps: ["transcript-unavailable", "card-evidence-unavailable"] })
			: readTranscript(previousTranscript);
		const { evidence: transcript, changed: transcriptChanged } = mergeHandoffTranscript(
			previousTranscript,
			capturedTranscript,
			checkpointEvent,
		);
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
				!(await confirm(false, imported ? live.head : undefined)) ||
				Date.now() >= quotaExpiresAt ||
				// A background save returns at most an opaque pin. Only conversations
				// receiving private evidence must stay local for subsequent memory calls.
				(!background && !protect())
			)
				return;
			if (draft && JSON.stringify(after) !== JSON.stringify(readAfter())) return;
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
								observedChanges: changes ?? prior?.checkpoint.observedChanges,
							}),
						};
			const storeCheckpoint = () =>
				saveHandoff(
					taskScope,
					{
						...(prior && {
							taskId: prior.taskId,
							expectedPin: draft?.expected?.pin ?? prior.pin,
							writerRef: prior.writerRef,
						}),
						sessionRef: binding.sessionRef,
						turnRef,
						cardCursor:
							client === "claude-code" && capturedTranscript.sessionRef === binding.sessionRef
								? capturedTranscript.cursor
								: undefined,
						cursor: prior ? prior.cursor + 1 : 0,
						eventId:
							draft && !prior
								? draft.origin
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
			const save = draft ? storeCheckpoint : () => saveBoundary(prior, storeCheckpoint);
			const savedRevision = choice.update(
				() =>
					Date.now() < quotaExpiresAt &&
					stillEnabled() &&
					sameCheckout(imported ? live.head : undefined) &&
					(draft ? pending.promote(call, draft.expected, after, save) : save()),
			);
			if (savedRevision?.status === "saved") await mirror({ afterConfirmedWrite: true });
			return savedRevision;
		};
		if (quota) {
			const { advanceClaudeQuota } = await import("./handoff-quota.mjs");
			await advanceClaudeQuota(input, {
				home,
				sessionRef: binding.sessionRef,
				scopeRef: digest(["claude-quota", taskScope]),
				checkpoint: async ({ expiresAt: quotaExpiresAt }) => {
					const result = await persist(quotaExpiresAt);
					return result?.status === "saved" || result?.status === "unchanged";
				},
			});
			return;
		}
		const savedRevision = await persist();
		if (authorityRevoked) return unavailable();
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
