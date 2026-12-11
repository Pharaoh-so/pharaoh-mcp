/** A private, short-lived draft and matched edit receipts for one native turn. */
import { createHash } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import { safeRecap } from "../project-memory/execute-turn.mjs";
import { handoffDraftCipher } from "../project-memory/handoff-store.mjs";
import { skipMemoryPrompt } from "../project-memory/hook-events.mjs";
import {
	ensurePrivateDirectory,
	privatePath,
	readRuntimeJSON,
	runtimeLock,
	writeRuntimeJSON,
} from "./runtime-storage.mjs";

const MAX_BYTES = 65_536;
const MAX_CALLS = 24;
const MAX_PENDING_MS = 3 * 60_000;
const MAX_TASK_LINES = 12;
const SECRET =
	/(?:\b[a-f\d]{32,}\b|:\/\/|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b(?:secret|password|credential|api.?key|access.?token)\b)/i;
const ACTION =
	/^(?:(?:(?:can|could|would|will) you|(?:we|i) (?:need|want) to|we should|let['’]s)\s+)?(?:please\s+)?(?:fix|add|update|change|implement|remove|replace|repair|make|refactor|wire|support|enable|prevent|restore|handle|rename|move|finish|resolve)\b/i;
const READ_ONLY = [
	/^\s*read[- ]only(?:\s|[:.]|$)|\b(?:read[- ]only (?:\w+ )?(?:check|plan|pass|exercise|investigation)|keep (?:this|it) read[- ]only)\b/im,
	/\b(?:do not|don['’]t)\s+(?:(?:make|apply)\s+(?:any\s+)?(?:changes|edits)|(?:edit|modify|change|touch)\s+(?:any\s+)?(?:files|code|(?:the\s+)?(?:repo(?:sitory)?|source|worktree)))\b/i,
	/\b(?:without making (?:any )?(?:changes|edits)|(?:review|inspect|investigate|explain|plan) only|only (?:review|inspect|investigate|explain|plan)|no (?:file|code) (?:changes|edits))\b/i,
	/\bwithout\s+(?:editing|modifying|touching)(?=[\s,.!?]*$|\s+(?:any\s+)?(?:files|code|the (?:repo(?:sitory)?|worktree))\b)/im,
];
const NEXT_ACTION = /^next action:\s+\S/i;
const draftRef = (sessionRef, epoch) =>
	createHash("sha256")
		.update(JSON.stringify([sessionRef, epoch]))
		.digest("hex");
const draftFile = (sessionRef) => `handoff-turn-${sessionRef}.json`;
const DRAFT_FILE = /^handoff-turn-(?:[a-f0-9]{2}|[a-f0-9]{64})\.json$/;
const SESSION = /^[a-f0-9]{64}$/;
const MAX_DRAFTS = 256;
const draftGroup = (installation, checkout) =>
	createHash("sha256")
		.update(JSON.stringify([installation, checkout]))
		.digest("hex");

function taskLine(line) {
	const text = line?.replace(/\s+/g, " ").trim();
	if (
		text?.length >= 8 &&
		text.length <= 360 &&
		safeRecap(text) &&
		!SECRET.test(text) &&
		!/[<>{}\x60;]|=>|^\s*[#[]|\b(?:exec_command|apply_patch)\b/i.test(text)
	)
		return text;
}

function eligiblePrompt(prompt) {
	return (
		typeof prompt === "string" &&
		prompt.length <= 4_096 &&
		!skipMemoryPrompt(prompt) &&
		!READ_ONLY.some((pattern) => pattern.test(prompt)) &&
		safeRecap(prompt) &&
		!SECRET.test(prompt)
	);
}

export function isHandoffContinuation(prompt) {
	return eligiblePrompt(prompt) && /^\s*(?:please\s+)?(?:continue|resume)\b/i.test(prompt);
}

/** Keep one authored objective and an explicitly labeled next action, without copying the prompt. */
export function screenHandoffPrompt(prompt) {
	if (!eligiblePrompt(prompt)) return;
	const lines = prompt
		.split(/\r?\n/)
		.filter((line) => !/^(?:\s*[#>]| {4}|\t)/.test(line))
		.map((line) => line.trim())
		.filter(Boolean);
	const objective = lines
		.slice(0, MAX_TASK_LINES)
		.filter((line) => !NEXT_ACTION.test(line))
		.flatMap((line) =>
			line
				.replace(/^(?:[-*]\s+)?(?:(?:task|goal|objective|request):\s+)?/i, "")
				.split(/(?<=[.!?])\s+(?=\p{Lu})/u),
		)
		.find((sentence) => ACTION.test(sentence));
	const task = taskLine(objective);
	if (!task) return;
	const next = lines.filter((line) => NEXT_ACTION.test(line));
	const nextAction =
		next.length === 1 ? taskLine(next[0].replace(/^next action:\s+/i, "")) : undefined;
	return { task, ...(nextAction && { nextAction }) };
}

function draftLock(directory, operation) {
	return runtimeLock(directory, operation, Date.now(), 10_000, "handoff-drafts.lock");
}

/** Remove expired drafts on the next write, and revoke all drafts for an opted-out checkout. */
function pruneDrafts(directory, group) {
	let live = 0;
	for (const name of readdirSync(directory).filter((name) => DRAFT_FILE.test(name))) {
		const path = join(directory, name);
		const draft = readRuntimeJSON(path, MAX_BYTES);
		if (!draft) continue;
		if (draft.expiresAt <= Date.now() || (group && draft.group === group)) unlinkSync(path);
		else live++;
	}
	return live;
}

function sameExpected(left, right) {
	return left?.taskId === right?.taskId && left?.pin === right?.pin;
}

function finish(state, call) {
	return {
		...state,
		edits: state.edits.filter((edit) => edit.call !== call),
		completed: [...state.completed, call],
	};
}

/** Store a sealed draft and exact edit receipts for one live, consented native turn. */
export function pendingHandoffTurn({
	home,
	scope,
	sessionRef,
	epoch,
	nativeTurn,
	expiresAt,
	consentGeneration,
	current,
}) {
	if (!SESSION.test(sessionRef)) throw new Error("Invalid Handoff draft session.");
	const directory = memoryClientRoot(home);
	const file = draftFile(sessionRef);
	const path = join(directory, file);
	const identity = {
		binding: createHash("sha256")
			.update(JSON.stringify([scope, sessionRef, epoch, nativeTurn, consentGeneration]))
			.digest("hex"),
		group: draftGroup(scope.localInstallation, scope.checkout),
		ref: draftRef(sessionRef, epoch),
	};
	const read = () => {
		try {
			if (!current() || expiresAt <= Date.now()) return;
			privatePath(dirname(directory), true);
			privatePath(directory, true);
			const value = readRuntimeJSON(path, MAX_BYTES);
			if (
				value?.binding !== identity.binding ||
				value.group !== identity.group ||
				value.ref !== identity.ref ||
				!Number.isSafeInteger(value.expiresAt) ||
				value.expiresAt <= Date.now() ||
				value.expiresAt > expiresAt ||
				typeof value.sealed !== "string"
			)
				return;
			const header = { ...identity, expiresAt: value.expiresAt };
			const draft = handoffDraftCipher(scope, { home })?.open(header, value.sealed);
			if (draft) return { ...draft, expiresAt: header.expiresAt };
		} catch {
			// An unavailable or invalid draft never authorizes an automatic capture.
		}
	};
	const update = (apply, create = false) => {
		if (!current() || expiresAt <= Date.now()) return;
		ensurePrivateDirectory(dirname(directory));
		ensurePrivateDirectory(directory);
		return draftLock(directory, () => {
			if (!current() || expiresAt <= Date.now()) return;
			const previous = read();
			const write = (record) => {
				const cipher = handoffDraftCipher(scope, { home, create });
				if (!cipher) return false;
				const { expiresAt, ...draft } = record;
				const header = { ...identity, expiresAt };
				writeRuntimeJSON(
					directory,
					file,
					{ ...header, sealed: cipher.seal(header, draft) },
					MAX_BYTES,
				);
				return true;
			};
			return apply(previous, write);
		});
	};
	return {
		start(authored, expected, origin) {
			return update((previous, write) => {
				if (previous)
					return previous.origin === origin && sameExpected(previous.expected, expected);
				if (pruneDrafts(directory) >= MAX_DRAFTS) return false;
				return write({
					expiresAt: Math.min(Date.now() + MAX_PENDING_MS, expiresAt),
					authored,
					expected,
					origin,
					edits: [],
					completed: [],
				});
			}, true);
		},
		read,
		observe(call, before) {
			update((previous, write) => {
				if (
					!previous ||
					previous.edits.length + previous.completed.length >= MAX_CALLS ||
					previous.completed.includes(call) ||
					previous.edits.some((item) => item.call === call)
				)
					return;
				write({
					...previous,
					edits: [...previous.edits, { call, before, expected: previous.expected }],
				});
			});
		},
		stale(call) {
			update((previous, write) => {
				if (previous?.edits.some((edit) => edit.call === call)) write(finish(previous, call));
			});
		},
		verify(call, expected, after, transcript) {
			return update((previous, write) => {
				const edit = previous?.edits.find((item) => item.call === call);
				if (!edit || !sameExpected(edit.expected, expected)) return false;
				if (
					!sameExpected(previous.expected, expected) ||
					(edit.after && JSON.stringify(edit.after) !== JSON.stringify(after))
				) {
					write(finish(previous, call));
					return false;
				}
				if (edit.after) return edit;
				const verified = { ...edit, after, transcript };
				const stored = write({
					...previous,
					edits: previous.edits.map((item) => (item === edit ? verified : item)),
				});
				return stored ? verified : false;
			});
		},
		promote(call, expected, after, save) {
			return update((previous, write) => {
				const edit = previous?.edits.find((item) => item.call === call);
				if (
					!edit ||
					!sameExpected(edit.expected, expected) ||
					JSON.stringify(edit.after) !== JSON.stringify(after)
				)
					return;
				if (!sameExpected(previous.expected, expected)) {
					write(finish(previous, call));
					return;
				}
				const result = save();
				if (result?.status === "saved" || result?.status === "unchanged")
					write({
						...finish(previous, call),
						authored: undefined,
						expected: { taskId: result.taskId, pin: result.pin },
					});
				else if (["stale", "retired", "missing"].includes(result?.status))
					write(finish(previous, call));
				return result;
			});
		},
	};
}

/** Drop exactly the draft invalidated by the native boundary. */
export function discardHandoffDraft(home, sessionRef, epoch) {
	if (!SESSION.test(sessionRef)) return;
	const directory = memoryClientRoot(home);
	try {
		privatePath(dirname(directory), true);
		privatePath(directory, true);
		const ref = draftRef(sessionRef, epoch);
		const path = join(directory, draftFile(sessionRef));
		if (readRuntimeJSON(path, MAX_BYTES)?.ref === ref)
			draftLock(directory, () => {
				if (readRuntimeJSON(path, MAX_BYTES)?.ref === ref) unlinkSync(path);
			});
		const legacyFile = draftFile(sessionRef.slice(0, 2));
		const legacyPath = join(directory, legacyFile);
		if (readRuntimeJSON(legacyPath, MAX_BYTES)?.ref === ref)
			runtimeLock(
				directory,
				() => {
					if (readRuntimeJSON(legacyPath, MAX_BYTES)?.ref === ref) unlinkSync(legacyPath);
				},
				Date.now(),
				10_000,
				`${legacyFile}.lock`,
			);
	} catch {
		// An invalidated epoch cannot release even a draft that could not be removed.
	}
}

export function discardHandoffCheckoutDrafts(home, installation, checkout) {
	const directory = memoryClientRoot(home);
	try {
		privatePath(dirname(directory), true);
		privatePath(directory, true);
		draftLock(directory, () => pruneDrafts(directory, draftGroup(installation, checkout)));
	} catch {
		// The consent generation still fences state that could not be removed.
	}
}
