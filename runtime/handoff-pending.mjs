/** A private, short-lived draft and matched edit receipts for one native turn. */
import { createHash } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import { safeRecap } from "../project-memory/execute-turn.mjs";
import { handoffDraftCipher, legacyDraftPruner } from "../project-memory/handoff-store.mjs";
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
	/(?:\b[a-f\d]{32,}\b|:\/\/|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|password|\b(?:secret|credential|api.?key|access.?token)\b)/i;
const REQUEST_PREFIX =
	/^(?:(?:(?:can|could|would|will) you|(?:we|i) (?:need|want) to|we should|let['’]s)\s+)?(?:please\s+)?/i;
const ACTION =
	/^(?:fix|add|update|change|implement|remove|replace|repair|make|refactor|wire|support|enable|prevent|restore|handle|rename|move|finish|resolve|create|write|build|debug|migrate|delete|improve|optimize|upgrade|convert|extend|rewrite)\s+\S/i;
const INVESTIGATE_FIX = /^investigate\s+.+\b(?:and|then)\s+fix\s+\S/i;
const DISCUSSION =
	/^(?:write|create|build|make)\s+(?:me\s+)?(?:(?:a|an|the)\s+)?(?:plan|summary|review|explanation|proposal|poem|story)\b/i;

function requestsEdit(sentence) {
	const request = sentence.replace(REQUEST_PREFIX, "");
	if (DISCUSSION.test(request)) return false;
	return ACTION.test(request) || INVESTIGATE_FIX.test(request);
}

const READ_ONLY = [
	/^\s*read[- ]only(?:\s|[:.]|$)|\b(?:read[- ]only (?:\w+ )?(?:check|plan|pass|exercise|investigation)|keep (?:this|it) read[- ]only)\b/im,
	/\b(?:do not|don['’]t)\s+(?:(?:make|apply)\s+(?:any\s+)?(?:changes|edits)|(?:edit|modify|change|touch)\s+(?:any\s+)?(?:files|code|(?:the\s+)?(?:repo(?:sitory)?|source|worktree)))\b/i,
	/\b(?:without making (?:any )?(?:changes|edits)|(?:review|inspect|investigate|explain|plan) only|only (?:review|inspect|investigate|explain|plan)|no (?:file|code) (?:changes|edits)|no (?:changes|edits)(?=[\s,.!?]*$|[.!?]|\s+please\b))\b/i,
	/\bwithout\s+(?:editing|modifying|touching)(?=[\s,.!?]*$|\s+(?:any\s+)?(?:files|code|the (?:repo(?:sitory)?|worktree))\b)/im,
	/\b(?:keep (?:this|it) private|(?:no|skip|disable|without|do not use|don['’]t use) (?:pharaoh )?(?:handoff|(?:project )?memory))\b/i,
];
const RETENTION_DIRECTIVE =
	/\b(?:(?:do\s+not|don['’]t|never)\s+(?:ever\s+)?(?:save|record|remember|capture|store|persist|retain|log)|(?:avoid|(?<!\b(?:not|don['’]t|never)\s+(?:ever\s+)?)stop)\s+(?:saving|recording|remembering|capturing|storing|persisting|retaining|logging))\b/i;
const PRIVATE_OBJECT =
	/\b(?:tasks?|prompts?|requests?|chats?|sessions?|conversations?|turns?|discussions?|exchanges?|transcripts?|work|details?|messages?|history|context|handoff|memory)\b/g;

// A retention request can name the conversation deep inside the object,
// e.g. "a copy of the contents of this conversation". Check the whole
// directive, regardless of how many qualifiers come before the noun.
function namesPrivateObject(phrase) {
	for (const noun of phrase.matchAll(PRIVATE_OBJECT)) {
		const suffix = phrase.slice(noun.index + noun[0].length);
		// In "session ID" and "message field" the noun describes an application
		// attribute. Keep looking for a separate instruction about the chat.
		if (/^(?:['’]s)?[ -](?:ids?|keys?|fields?|columns?|attributes?)\b/.test(suffix)) continue;
		return true;
	}
	return false;
}

// "This" can stand for the conversation itself or introduce application
// data ("this field"). Only treat it as a reference when it stands alone.
function refersToTurn(phrase) {
	return (
		/^(?:it|anything|everything)\b/.test(phrase) ||
		/\b(?:the above|what (?:i|we) (?:said|wrote|sent))\b/.test(phrase) ||
		/\b(?:this|that|these|those|it)(?:$|,| (?:please|anywhere|ever|again|in|to|for|as|on|from|after|when|at|beyond)\b)/.test(
			phrase,
		)
	);
}

function declinesTurnRetention(rest) {
	// A bare opt-out can precede the task on its own line. Also check for
	// a reference that wraps onto the following line.
	const text = rest.toLowerCase();
	const line = text.split(/[\r\n]/, 1)[0].trim();
	if (!line || /^[,:]/.test(line) || refersToTurn(line)) return true;
	const phrase = text.trim().replace(/\s+/g, " ");
	return namesPrivateObject(phrase) || refersToTurn(phrase);
}

function declinesCapture(prompt) {
	// An instruction about an application field can precede a separate opt-out.
	for (const sentence of prompt.split(/[.!?;]/)) {
		const [, ...objects] = sentence.split(RETENTION_DIRECTIVE);
		if (objects.some(declinesTurnRetention)) return true;
	}
	return false;
}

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
const DRAFT_FILE = /^handoff-turn-(?:[a-f0-9]{2}|[a-f0-9]{64}|v2-[a-f0-9]{64})\.json$/;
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

function candidatePrompt(prompt) {
	return (
		typeof prompt === "string" &&
		prompt.length <= 4_096 &&
		!skipMemoryPrompt(prompt) &&
		!READ_ONLY.some((pattern) => pattern.test(prompt)) &&
		!declinesCapture(prompt)
	);
}

function safePrompt(prompt) {
	return safeRecap(prompt) && !SECRET.test(prompt);
}

export function isHandoffContinuation(prompt, original = prompt) {
	return (
		candidatePrompt(prompt) &&
		/^\s*(?:please\s+)?(?:continue|resume)\b/i.test(prompt) &&
		safePrompt(prompt) &&
		candidatePrompt(original) &&
		safePrompt(original)
	);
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

function* instructions(lines) {
	let exampleDepth = 0;
	let exampleParagraph = false;
	let condition = false;
	for (const [index, raw] of lines.entries()) {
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
		if (exampleDepth || exampleParagraph) continue;
		if (!condition && NEXT_ACTION.test(line)) {
			yield { index, line, clauses: [{ text: line, start: 0 }] };
			continue;
		}
		const clauses = [];
		let offset = 0;
		for (const sentence of line.split(/(?<=[.!?])\s+/)) {
			const start = line.indexOf(sentence, offset);
			offset = start + sentence.length;
			// A soft line break after "If the tests fail," doesn't end the condition.
			if (condition || /^(?:if|when|unless)\b/i.test(sentence)) {
				condition = !/[.!?]$/.test(sentence);
				continue;
			}
			clauses.push({ text: sentence, start });
		}
		if (clauses.length) yield { index, line, clauses };
	}
}

// A later paragraph can restrict the task, but only a complete, standalone
// prohibition may travel with it. Decline conflicting requests and overflow.
function withGitLimits(objective, statements, nextAction) {
	const task = taskLine(objective);
	if (!task) return;
	const limits = new Set();
	const requested = new Set();
	function collectRequests(text) {
		for (const action of text.matchAll(GIT_REQUEST)) requested.add(action[1].toLowerCase());
	}
	for (const sentence of statements) {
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

// Match the 0.3.114 digest, including background that distinguishes two requests.
// Remove the parsed span, including a bullet on a standalone next action.
// The raw objective (including its own list marker) stays in the digest.
function goalReference(lines, label) {
	const goal = lines
		.map((raw, index) => {
			if (label?.index !== index) return raw;
			if (!label.before) return "";
			const end = raw.indexOf(label.before) + label.before.length;
			return [raw.slice(0, end), label.rest].join(" ");
		})
		.filter((line) => !/^\s*next action:/i.test(line))
		.map((line) => line.trim().replace(/\s+/g, " "))
		.filter(Boolean);
	return createHash("sha256").update(JSON.stringify(goal)).digest("hex");
}

// Only inspect unconditional instructions. A standalone label can include
// several sentences. An inline one ends at the next sentence boundary.
function nextStep(lines) {
	let label;
	for (const { index, line, clauses } of lines) {
		for (const clause of clauses) {
			const { text, start } = clause;
			for (const match of text.matchAll(/(?:^|\s+)next action:/gi)) {
				if (label) return null;
				const value = text.slice(match.index + match[0].length);
				if (!/^\s+\S/.test(value)) return null;
				label = {
					index,
					clause,
					value,
					prefix: text.slice(0, match.index),
					before: line.slice(0, start + match.index).trimEnd(),
					rest: line.slice(start + text.length),
				};
			}
		}
	}
	return label;
}

function findObjective(lines, label) {
	for (const { index, line } of lines.slice(0, MAX_TASK_LINES)) {
		if (NEXT_ACTION.test(line)) continue;
		const inline = label?.index === index;
		const text = inline ? label.before : line;
		const sentences = taskSentences(text.replace(/^(?:task|goal|objective|request):\s+/i, ""));
		const start = sentences.findIndex(requestsEdit);
		if (start < 0) continue;
		// Don't take the next step from an unrelated paragraph.
		if (label?.before && !inline) return;
		return sentences.slice(start);
	}
}

// Strip only the step from its own sentence. Joining the surrounding text
// can hide a standalone prohibition when the task has no closing period.
function requirements(lines, label) {
	return lines.flatMap(({ clauses }) =>
		clauses.map((clause) => (clause === label?.clause ? label.prefix : clause.text)),
	);
}

/** An objective, a reason alone for blocked edits, or silence for unrelated turns. */
export function screenHandoffPrompt(prompt, original = prompt) {
	if (!candidatePrompt(prompt) || !candidatePrompt(original)) return;
	const safe = safePrompt(original) && safePrompt(prompt);
	const raw = prompt.split(/\r?\n/);
	const lines = [...instructions(raw)];
	const label = nextStep(lines);
	if (label === null) return;
	const objective = findObjective(lines, label);
	if (!objective) return;
	const [task, check, ...remaining] = objective;
	let nextAction = taskLine(label?.value);
	if (!safe || (label && !nextAction) || !taskLine(task)) return { reason: "unsafe_prompt" };

	// Only a direct follow-up check on the same line belongs to this objective.
	if (
		!label &&
		remaining.every((sentence) => GIT_LIMIT.test(sentence)) &&
		/^then (?:run|verify|check|test|validate)\s/i.test(check)
	)
		nextAction = taskLine(check);

	const limited = withGitLimits(task, requirements(lines, label), nextAction);
	if (!limited) return;
	return { task: limited, ...(nextAction && { nextAction }), goalRef: goalReference(raw, label) };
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
function pruneDrafts(home, installation, group, replacing) {
	const directory = memoryClientRoot(home);
	let pruneLegacy;
	let live = 0;
	for (const name of readdirSync(directory).filter((name) => DRAFT_FILE.test(name))) {
		if (name === replacing) continue;
		const path = join(directory, name);
		const draft = readRuntimeJSON(path, MAX_BYTES);
		if (!draft) continue;
		const revoked = group && draft.group === group;
		if (draft.expiresAt <= Date.now() || revoked) {
			// Expired legacy evidence no longer occupies a live slot. Only
			// revocation for this checkout can drop an unresolved guard.
			if (!revoked && !name.startsWith("handoff-turn-v2-")) {
				draftLock(directory, name, () => {
					try {
						pruneLegacy ??= legacyDraftPruner(home, installation);
						const guard = pruneLegacy(readRuntimeJSON(path, MAX_BYTES));
						if (guard === null) unlinkSync(path);
						else if (guard) writeRuntimeJSON(directory, name, guard, MAX_BYTES);
					} catch {
						// Keep the original evidence if cleanup cannot replace it.
					}
				});
				continue;
			}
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
	return (
		left?.taskId === right?.taskId &&
		left?.pin === right?.pin &&
		left?.writerRef === right?.writerRef
	);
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

// A checkpoint can advance while another admitted edit is still waiting for its post.
function conflict(state, call) {
	return {
		...state,
		edits: state.edits.map((edit) => (edit.call === call ? { ...edit, conflicted: true } : edit)),
	};
}

function atRevision(state, { taskId, pin }) {
	const expected = { taskId, pin, writerRef: state.expected?.writerRef };
	return { ...state, expected, edits: state.edits.map((edit) => ({ ...edit, expected })) };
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
	const file = draftFile(`v2-${draftRef(sessionRef, epoch)}`);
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
				const envelope = {
					...header,
					scope: cipher.scopeDigest,
					sealed: cipher.seal(header, draft),
				};
				if (Buffer.byteLength(JSON.stringify(envelope)) > MAX_BYTES) return false;
				writeRuntimeJSON(directory, file, envelope, MAX_BYTES);
				return true;
			};
			return apply(previous, write);
		});
	};
	return {
		start(authored, expected, origin, authorize) {
			return update((previous, write) => {
				if (previous)
					return previous.origin === origin && sameExpected(previous.expected, expected);
				return catalogLock(directory, () => {
					if (pruneDrafts(home, scope.localInstallation, undefined, file) >= MAX_DRAFTS)
						return false;
					const install = (parentTaskId) =>
						write({
							expiresAt,
							authored: parentTaskId ? { ...authored, parentTaskId } : authored,
							expected,
							origin,
							edits: [],
							completed: [],
						});
					return authorize ? authorize(install) : install();
				});
			}, !authorize);
		},
		claim(origin, operation) {
			return update((previous, write) =>
				catalogLock(directory, () => {
					let installed = false;
					const result = operation((expected) => {
						if (!current() || expiresAt <= Date.now()) return false;
						if (previous)
							return previous.origin === origin && sameExpected(previous.expected, expected);
						if (pruneDrafts(home, scope.localInstallation, undefined, file) >= MAX_DRAFTS)
							return false;
						installed = write({ expiresAt, expected, origin, edits: [], completed: [] }) === true;
						return installed;
					});
					if (installed && result?.status !== "continued") unlinkSync(path);
					return result;
				}),
			);
		},
		read,
		observe(call, before, { tool, patchDigest } = {}, reserve) {
			return update((previous, write) => {
				const existing = previous?.edits.find((item) => item.call === call);
				if (existing) {
					if (
						existing.conflicted ||
						existing.tool !== tool ||
						existing.patchDigest !== patchDigest ||
						JSON.stringify(existing.before) !== JSON.stringify(before)
					)
						return false;
					return !reserve || reserve(previous)?.status === "admitted";
				}
				if (
					!previous ||
					previous.edits.length >= MAX_IN_FLIGHT ||
					previous.completed.includes(call) ||
					previous.archived?.includes(callFingerprint(call))
				)
					return;
				const stored = write({
					...previous,
					edits: [
						...previous.edits,
						{ call, before, tool, patchDigest, expected: previous.expected },
					],
				});
				if (!stored || !reserve) return stored;
				const admission = reserve(previous);
				if (admission?.status === "admitted") return true;
				write(previous);
				return admission?.status === "completed" || admission;
			});
		},
		stale(call) {
			update((previous, write) => {
				if (previous?.edits.some((edit) => edit.call === call)) write(finish(previous, call));
			});
		},
		conflict(call) {
			return update((previous, write) => {
				if (previous?.edits.some((edit) => edit.call === call))
					return write(conflict(previous, call));
			});
		},
		currentReceipt(call, lookup) {
			return update((previous, write) => {
				const receipt = previous?.edits.find((edit) => edit.call === call);
				if (!receipt || receipt.conflicted) return;
				const active = receipt.expected && lookup(receipt.expected.taskId);
				if (receipt.expected && !sameExpected(receipt.expected, active)) {
					write(conflict(previous, call));
					return;
				}
				return { receipt, active };
			});
		},
		verify(call, expected, after, transcript) {
			return update((previous, write) => {
				const edit = previous?.edits.find((item) => item.call === call);
				if (!edit || edit.conflicted || !sameExpected(edit.expected, expected)) return false;
				if (
					!sameExpected(previous.expected, expected) ||
					(edit.after && JSON.stringify(edit.after) !== JSON.stringify(after))
				) {
					write(conflict(previous, call));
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
		// Carry each still-admitted call to the successor under the draft lock.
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
					edit.conflicted ||
					!sameExpected(edit.expected, expected) ||
					JSON.stringify(edit.after) !== JSON.stringify(after)
				)
					return;
				if (!sameExpected(previous.expected, expected)) return;
				const result = save();
				if (result?.status === "saved" || result?.status === "unchanged")
					write({ ...atRevision(finish(previous, call), result), authored: undefined });
				else if (result?.status === "limit" && result.settled) write(finish(previous, call));
				return result;
			});
		},
	};
}

/** Lock the old session envelope before inspecting the catalog. A sibling's draft is never detached. */
export function withLegacyHandoffDraft(scope, home, sessionRef, operation) {
	if (!SESSION.test(sessionRef)) return;
	const directory = memoryClientRoot(home);
	const file = draftFile(sessionRef);
	if (!readRuntimeJSON(join(directory, file), MAX_BYTES)) return operation(undefined);
	return draftLock(directory, file, () => {
		const path = join(directory, file);
		const envelope = readRuntimeJSON(path, MAX_BYTES);
		const result = operation(
			envelope?.group === draftGroup(scope.localInstallation, scope.checkout)
				? envelope
				: undefined,
		);
		if (result?.legacySettled) unlinkSync(path);
		return result;
	});
}

export function discardHandoffCheckoutDrafts(home, installation, checkout) {
	const directory = memoryClientRoot(home);
	try {
		privatePath(dirname(directory), true);
		privatePath(directory, true);
		catalogLock(directory, () =>
			pruneDrafts(home, installation, draftGroup(installation, checkout)),
		);
	} catch {
		// The consent generation still fences state that could not be removed.
	}
}
