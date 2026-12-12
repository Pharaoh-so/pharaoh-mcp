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
const MAX_IN_FLIGHT = 24;
const RECENT_CALLS = 24;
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
const GIT_LIMIT =
	/^(?:please )?(?:(?:do not|don['’]t) (?:commit(?: or push)?|push)|leave (?:it|(?:the|these|my|your) changes?) uncommitted|no (?:commits?(?: or pushes)?|push(?:es)?))[.!]?$/i;
// "Fix the git push documentation" names a topic. "Run git push" gives an order.
const GIT_REQUEST =
	/(?:^|[:,]\s*|\b(?:then|now|actually|and|please|may|can|must|should|run|execute|to)\s+)(?:git\s+|force[- ]|(?:create|make) (?:a )?)?(commit|push)\b/gi;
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

// Keep the existing capital-letter boundary for prose. A lowercase limit
// also starts a sentence so it doesn't become part of a command to run.
function taskSentences(line) {
	const parts = [];
	for (const sentence of line.split(/(?<=[.!?])\s+/)) {
		if (!parts.length || /^\p{Lu}/u.test(sentence) || GIT_LIMIT.test(sentence))
			parts.push(sentence);
		else parts[parts.length - 1] += ` ${sentence}`;
	}
	return parts;
}

function* gitStatements(prompt) {
	let exampleDepth = 0;
	let exampleParagraph = false;
	let condition = false;
	for (const raw of prompt.split(/\r?\n/)) {
		if (/^(?:\s*>| {4}|\t)/.test(raw)) continue;
		const line = raw.trim().replace(/^[-*]\s+/, "");
		const depth = /^#+/.exec(line)?.[0].length;
		if (depth || !line) {
			// Subheadings and blank lines still belong to the example section.
			if (depth && (!exampleDepth || depth <= exampleDepth))
				exampleDepth = /^#+\s*(?:examples?|samples?|quoted text)\b/i.test(line) ? depth : 0;
			exampleParagraph = false;
			condition = false;
			continue;
		}
		if (/^(?:for example|examples?|sample|quoted text)(?:[.:,]|$)/i.test(line))
			exampleParagraph = true;
		if (exampleDepth || exampleParagraph || NEXT_ACTION.test(line)) continue;
		for (const sentence of line.split(/(?<=[.!?])\s+/)) {
			// A soft line break after "If the tests fail," doesn't end the condition.
			if (condition || /^(?:if|when|unless)\b/i.test(sentence)) {
				condition = !/[.!?]$/.test(sentence);
				continue;
			}
			yield sentence;
		}
	}
}

// A later paragraph can restrict the task, but only a complete, standalone
// prohibition may travel with it. Decline conflicting requests and overflow.
function withGitLimits(objective, prompt, nextAction) {
	const task = taskLine(objective);
	if (!task) return;
	const limits = new Set();
	const requested = new Set();
	function collectRequests(text) {
		for (const action of text.matchAll(GIT_REQUEST)) requested.add(action[1].toLowerCase());
	}
	for (const sentence of gitStatements(prompt)) {
		if (GIT_LIMIT.test(sentence)) limits.add(sentence);
		else collectRequests(sentence);
	}
	if (!limits.size) return task;
	if (nextAction) {
		for (const step of nextAction.split(/(?<=[.!?])\s+/)) collectRequests(step);
	}
	const suffix = [...limits].join(" ");
	for (const action of requested) if (suffix.toLowerCase().includes(action)) return;
	return taskLine(`${task} ${suffix}`);
}

/** Keep one objective and one authored next step. An explicit label takes precedence. */
export function screenHandoffPrompt(prompt) {
	if (!eligiblePrompt(prompt)) return;
	const lines = prompt
		.split(/\r?\n/)
		.filter((line) => !/^(?:\s*[#>]| {4}|\t)/.test(line))
		.map((line) => line.trim())
		.filter(Boolean);
	const sentences = lines
		.slice(0, MAX_TASK_LINES)
		.filter((line) => !NEXT_ACTION.test(line))
		.map((line) =>
			taskSentences(line.replace(/^(?:[-*]\s+)?(?:(?:task|goal|objective|request):\s+)?/i, "")),
		)
		.find((parts) => parts.some((sentence) => ACTION.test(sentence)));
	if (!sentences) return;
	const objective = sentences.findIndex((sentence) => ACTION.test(sentence));
	const next = lines.filter((line) => NEXT_ACTION.test(line));
	// Only a direct follow-up check on the same line belongs to this objective.
	// Never search later background paragraphs or fill in conflicting labels.
	const check = sentences[objective + 1];
	let nextAction;
	if (next.length === 1) nextAction = taskLine(next[0].replace(/^next action:\s+/i, ""));
	else if (
		!next.length &&
		sentences.slice(objective + 2).every((sentence) => GIT_LIMIT.test(sentence)) &&
		/^then (?:run|verify|check|test|validate)\s/i.test(check)
	)
		nextAction = taskLine(check);
	const task = withGitLimits(sentences[objective], prompt, nextAction);
	if (task) return { task, ...(nextAction && { nextAction }) };
}

// Only creation and bulk pruning need the home-wide cap lock. A different
// session writing an edit must never block this session's checkpoint.
function catalogLock(directory, operation) {
	return runtimeLock(directory, operation, Date.now(), 10_000, "handoff-drafts.lock");
}

function draftLock(directory, file, operation) {
	return runtimeLock(directory, operation, Date.now(), 10_000, `${file}.lock`);
}

/** The caller holds the catalog lock and, on creation, the file it replaces. */
function pruneDrafts(directory, group, replacing) {
	let live = 0;
	for (const name of readdirSync(directory).filter((name) => DRAFT_FILE.test(name))) {
		if (name === replacing) continue;
		const path = join(directory, name);
		const draft = readRuntimeJSON(path, MAX_BYTES);
		if (!draft) continue;
		if (draft.expiresAt <= Date.now() || (group && draft.group === group)) {
			// No other session can start a replacement under the catalog lock.
			// Count a busy draft against the cap until a later prune.
			const removed = draftLock(directory, name, () => {
				if (readRuntimeJSON(path, MAX_BYTES)) unlinkSync(path);
				return true;
			});
			if (removed) continue;
		}
		live++;
	}
	return live;
}

function sameExpected(left, right) {
	return left?.taskId === right?.taskId && left?.pin === right?.pin;
}

// Keep recent IDs for the hook's fast replay check. Older calls stay fenced for the
// entire grant with a 128-bit fingerprint each, under the same sealed file limit.
const callFingerprint = (call) =>
	createHash("sha256").update(call).digest().subarray(0, 16).toString("base64url");

function finish(state, call) {
	const completed = [...state.completed, call];
	const archived =
		completed.length > RECENT_CALLS
			? [...(state.archived ?? []), callFingerprint(completed.shift())]
			: state.archived;
	return {
		...state,
		edits: state.edits.filter((edit) => edit.call !== call),
		completed,
		archived,
	};
}

// A post callback may never arrive after compaction. Close every receipt
// from the old revision, including verified quota candidates, in the pin write.
function atRevision(state, { taskId, pin }) {
	const expected = { taskId, pin };
	if (sameExpected(state.expected, expected)) return state;
	const retired = state.edits.reduce((draft, edit) => finish(draft, edit.call), state);
	return { ...retired, expected };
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
		return draftLock(directory, file, () => {
			if (!current() || expiresAt <= Date.now()) return;
			const previous = read();
			const write = (record) => {
				const cipher = handoffDraftCipher(scope, { home, create });
				if (cipher === null) return null;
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
				return catalogLock(directory, () => {
					if (pruneDrafts(directory, undefined, file) >= MAX_DRAFTS) return false;
					return write({ expiresAt, authored, expected, origin, edits: [], completed: [] });
				});
			}, true);
		},
		read,
		observe(call, before) {
			update((previous, write) => {
				if (
					!previous ||
					previous.edits.length >= MAX_IN_FLIGHT ||
					previous.completed.includes(call) ||
					previous.archived?.includes(callFingerprint(call)) ||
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
		// Hold the draft lock across a card or compaction save. Only future edits
		// can use the new pin. Late callbacks must not claim the new revision.
		advance(expected, save) {
			return update((previous, write) => {
				const result = save();
				if (result?.status === "saved" && previous && sameExpected(previous.expected, expected))
					write(atRevision(previous, result));
				return result;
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
					write({ ...atRevision(finish(previous, call), result), authored: undefined });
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
		for (const file of [draftFile(sessionRef), draftFile(sessionRef.slice(0, 2))]) {
			const path = join(directory, file);
			if (readRuntimeJSON(path, MAX_BYTES)?.ref === ref)
				draftLock(directory, file, () => {
					if (readRuntimeJSON(path, MAX_BYTES)?.ref === ref) unlinkSync(path);
				});
		}
	} catch {
		// An invalidated epoch cannot release even a draft that could not be removed.
	}
}

export function discardHandoffCheckoutDrafts(home, installation, checkout) {
	const directory = memoryClientRoot(home);
	try {
		privatePath(dirname(directory), true);
		privatePath(directory, true);
		catalogLock(directory, () => pruneDrafts(directory, draftGroup(installation, checkout)));
	} catch {
		// The consent generation still fences state that could not be removed.
	}
}
