/** A private, short-lived draft and matched edit receipts for one native turn. */
import { createHash } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import { safeRecap } from "../project-memory/execute-turn.mjs";
import { REQUEST_CAUTION, REQUEST_LIMIT } from "../project-memory/handoff-portable.mjs";
import {
	handoffDraftCipher,
	handoffDraftLocator,
	legacyDraftPruner,
} from "../project-memory/handoff-store.mjs";
import { skipMemoryPrompt } from "../project-memory/hook-events.mjs";
import { handoffDraftFile, handoffDraftRef } from "../project-memory/local.mjs";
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
	/\b(?:keep\s+(?:this|it)\s+private|(?:no|skip|disable|without|do\s+not\s+use|don['’]?t\s+use)\s+(?:pharaoh\s+)?(?:handoff|(?:project\s+)?memory))\b/i,
];
// Asking not to save this chat, in words that don't start with "do not save".
//
// People rarely say "this chat" about an app, so that with a word for not saving, or for private,
// in one clause is an opt-out. APP leaves out clauses about an app's own users or bugs. Anything
// looser ("this", "Handoff", "saving") counts only as an order of its own: "make it private",
// "with memory off" and "delete the conversation" describe code. Missing an unusual wording is
// better than silently dropping someone's work, and the docs name three phrases that always work.
const TALK = String.raw`(?:this|our)\s+(?:whole\s+|entire\s+)?(?:chat|conversation|discussion|exchange)\b(?!['’]s)`;
const APP = String.raw`(?<!\b(?:where|when|if|which|that|so|users?|people|button|banner|label)\b[^.!?;,\n]{0,80})`;
// "Do not stop saving this chat" asks for the opposite.
const WORDS = String.raw`(?:\s+(?!(?:stop|skip|avoid|forget)\b)[\w'’]+)`;
const NOT = String.raw`(?:n['’]?t|\s*not|\s+never)`;
const NEVER = String.raw`(?:do\s+not|don['’]?t|never)`;
const NO = String.raw`\b(?:not|never|no|none|nothing|without|(?<!(?:\bnot|n['’]?t|\bnever)\s+(?:ever\s+)?)(?:avoid|stop|skip)|(?:do|did|ca|should|must|need|wo)n['’]?t|cannot)\b`;
const KEEP = "(?:save|store|record|remember|capture|persist|retain|log|keep)";
const KEEPING =
	"(?:sav(?:e|ing)|stor(?:e|ing)|record(?:ing)?|remember(?:ing)?|captur(?:e|ing)|persist(?:ing)?|retain(?:ing)?|log(?:ging)?|keep(?:ing)?|track(?:ing)?|copy(?:ing)?|back(?:ing)?\\s+up)";
const KEPT = "(?:saved|stored|recorded|remembered|captured|persisted|retained|logged|kept)";
const ORDER = String.raw`(?:^[ \t>*_-]*|[.!?;:,]\s+|[(*_\u2013\u2014]\s*|\s-\s+|\b(?:and|but|then|also)\s+)(?:please\s+)?`;
const ENDS = String.raw`(?=\s*(?:[.,;:!?)*_\u2013\u2014]|$)|\s+(?:-\s|(?:please|thanks|anywhere|anymore|afterwards?|at\s+all|first|here|(?:when|once|while|until|before)\s+(?:you|we|i|done)|because|since|as|and|but|or|it\s+has|for\s+(?:now|me)|(?:for|in|on|to|by|with|from)\s+(?:this|our|pharaoh|hand-?off))\b))`;
const THIS = String.raw`(?:${TALK}|(?:(?:this|my)\s+(?:session|thread|prompt|message|request|turn|task)|this(?:\s+one)?|any(?:thing)?\s+(?:of|in|from|about)\s+(?:this|it))${ENDS})`;
const TOOL = String.raw`(?:(?:the\s+|pharaoh(?:['’]?s)?\s+)?(?:hand-?off|project\s+memory)|pharaoh(?:(?:['’]?s)?\s+memory)?)`;
const KEEPS_OUT = [
	String.raw`${APP}${NO}${WORDS}{0,4}?\s+(?:${KEEPING}${WORDS}{0,3}?|writ(?:e|ing)|includ(?:e|ing))\s+${TALK}`,
	String.raw`${APP}(?:${NO}${WORDS}{0,3}?\s+${TALK}|${TALK}\s+(?:(?:should|must|may|ought)${NOT}|is${NOT}\s+to))${WORDS}{0,3}?\s+${KEPT}\b`,
	String.raw`${APP}\b${TALK}${WORDS}{0,4}?\s+(?:private|confidential|secret|unsaved|to\s+(?:yourself|ourselves)|between\s+us|off\s+the\s+record)\b`,
	String.raw`${APP}\bthis\s+(?:is\s+)?(?:a\s+)?(?:private|confidential)\s+(?:chat|conversation)\b`,
	String.raw`${ORDER}(?:forget|delete|erase|exclude|omit|ignore)\s+(?:everything\s+in\s+)?${TALK}(?!\s+(?:button|row|page|menu|dialog|action|link)s?\b)`,
	String.raw`${ORDER}(?:make\s+sure|ensure|(?:i|we)(?:['’]?d|\s+would)?\s+(?:rather|prefer)|(?:it['’]?s\s+)?better\s+if)\s+(?:that\s+)?(?:${TALK}\s+(?:is|was|were|gets)?${NOT}(?:\s+be)?\s+${KEPT}|this\s+(?:is|was|were|gets)${NOT}\s+saved)${ENDS}`,
	String.raw`\bwithout\s+(?:(?:ever\s+)?(?:saving\s+${THIS}|${KEEPING}\s+${TALK})|this\s+being\s+saved${ENDS})`,
	String.raw`\bkeep\s+(?:this|it)(?:\s+one)?\s+(?:to\s+(?:yourself|ourselves)|between\s+us|off\s+the\s+record)\b`,
	String.raw`${ORDER}(?:this\s+is\s+)?(?:strictly\s+)?(?:(?:off|not\s+for)\s+the\s+record|between\s+us|for\s+your\s+eyes\s+only)${ENDS}`,
	String.raw`${ORDER}this(?:\s+(?:one|session|thread|prompt|message|request|turn|task))?\s+(?:(?:should|must)${NOT}|is${NOT}\s+to)\s+(?:ever\s+)?(?:be|get)\s+saved${ENDS}`,
	String.raw`${ORDER}(?:i|we)\s+${NEVER}\s+want\s+(?:this\s+(?:to\s+be\s+|being\s+)?saved|(?:you|pharaoh|hand-?off)\s+to\s+save\s+this)${ENDS}`,
	String.raw`${ORDER}(?:${NEVER}|you\s+(?:should|must|may|can?)${NOT})\s+save\s+${THIS}`,
	String.raw`${ORDER}save\s+(?:nothing|none\s+of\s+(?:it|this(?:\s+(?:chat|conversation))?))${ENDS}`,
	String.raw`${ORDER}(?:no|not|skip|pause|hold\s+off\s+on|refrain\s+from)\s+saving(?:${ENDS}|\s+${THIS}|\s+anything${ENDS})`,
	// Handoff, Pharaoh and its memory.
	String.raw`${ORDER}(?:(?:can|could)\s+you\s+)?(?:please\s+)?(?:turn|switch)\s+(?:off\s+(?:${TOOL}|memory|saving)|(?:${TOOL}(?:\s+feature)?|memory|saving)\s+off)${ENDS}`,
	String.raw`${ORDER}(?:(?:pause|stop|disable|no|skip|ignore|bypass)\s+${TOOL}s?|(?:keep\s+|leave\s+)?${TOOL}\s+(?:(?:should|must)\s+(?:be|stay)\s+)?(?:off|disabled|paused))${ENDS}`,
	String.raw`${APP}\bwith\s+${TOOL}\s+(?:turned\s+|switched\s+)?off${ENDS}|\bwithout\s+(?:(?:using\s+)?${TOOL}|(?:creating\s+)?a\s+hand-?off)${ENDS}`,
	String.raw`${ORDER}(?:leave|keep|exclude|omit|opt)\s+(?:${TALK}\s+(?:out\s+of|off|from|away\s+from)\s+(?:${TOOL}|memory)|(?:this|it|me)(?:\s+(?:one|session|message|request|task))?\s+(?:out\s+of|off|from|away\s+from)\s+${TOOL})\b`,
	String.raw`${ORDER}(?:keep\s+(?:pharaoh|hand-?off)\s+out\b|(?:i\s+)?opt\s+out\s+of\s+(?:${TOOL}|saving)${ENDS})`,
	String.raw`${ORDER}${NEVER}\s+(?:hand-?\s?off(?:${ENDS}|\s+${THIS})|hand\s+(?:${TALK}|this)\s+(?:off|over)${ENDS}|(?:create|make|do)\s+a\s+hand-?off${ENDS})`,
	String.raw`${ORDER}${NEVER}\s+(?:(?:let|allow)\s+(?:pharaoh|hand-?off)\s+(?:to\s+)?(?:${KEEP}|see|read)\s+(?:this|it|any(?:thing)?)|(?:add|send|put|include)\s+this\s+(?:in|to|into)\s+(?:pharaoh|hand-?off))\b`,
	String.raw`${ORDER}(?:pharaoh|hand-?off)\s+(?:(?:should|must|may)${NOT}\s+(?:${KEEP}|see|read)|(?:should|must)\s+(?:ignore|skip))\s+${THIS}`,
	String.raw`${ORDER}stop\s+(?:pharaoh|hand-?off)\s+(?:from\s+)?${KEEPING}\s+${THIS}`,
].map((pattern) => new RegExp(pattern, "im"));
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
// "Continue" changes a task that may already carry a limit, so any other mention of the action
// contradicts it, however it is phrased. "Don't push yet" and "the push button" don't.
const NOT_GIT_ACTION =
	/\b(?:not|never|without|no|avoid|don['’]t)\s+(?:(?:git|ever|force)[- ]+)?(?:push|commit)\w*(?:\s+(?:or|and)\s+(?:push|commit)\w*)?|\b(?:the|an?|this|that|each|every|last|latest|first|previous|git)\s+(?:push|commit)\b|\b(?:push|commit)\s+(?:notification|button|message|hash|event|hook|handler)s?\b/gi;
const GIT_ACTION = /\b(push|commit)(?:t?ing)?\b/gi;
const draftFile = (sessionRef) => `handoff-turn-${sessionRef}.json`;
const DRAFT_FILE = /^handoff-turn-(?:[a-f0-9]{2}|[a-f0-9]{64}|v2-[a-f0-9]{64})\.json$/;
const SESSION = /^[a-f0-9]{64}$/;
const MAX_DRAFTS = 256;
/** How long an expired turn can still learn that its edits are no longer saved. */
const EXPIRED_MS = 24 * 60 * 60_000;
const draftGroup = (installation, checkout) =>
	createHash("sha256")
		.update(JSON.stringify([installation, checkout]))
		.digest("hex");

const CODE = /[<>{}\x60;]|=>|^\s*[#[]|\b(?:exec_command|apply_patch)\b/i;
const CODE_NAME = /^[a-z_$][\w$]{0,63}(?:\.[a-z_$][\w$]{0,63})?(?:\(\))?$/i;
const TASK_LABEL = /^(?:task|goal|objective|request):\s+/i;
const BARE_CONTINUE =
	/^(?:please\s+)?(?:continue|resume)(?:\s+(?:with\s+)?(?:it|this|that|(?:(?:the|this|that|my)\s+)?(?:saved\s+)?(?:task|work|handoff)))?[.!]*$/i;

function taskLine(line) {
	const text = line?.replace(/\s+/g, " ").trim();
	if (
		text?.length >= 8 &&
		text.length <= 360 &&
		safeRecap(text) &&
		!SECRET.test(text) &&
		!CODE.test(text)
	)
		return text;
}

function candidatePrompt(prompt) {
	return (
		typeof prompt === "string" &&
		prompt.length <= 4_096 &&
		!skipMemoryPrompt(prompt) &&
		![...READ_ONLY, ...KEEPS_OUT].some((pattern) => pattern.test(prompt)) &&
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

// `skip` hears about every nonblank line or sentence left out of the instructions.
function* instructions(lines, skip = () => {}) {
	let exampleDepth = 0;
	let exampleParagraph = false;
	let condition = false;
	for (const [index, raw] of lines.entries()) {
		if (/^(?:\s*>| {4}|\t)/.test(raw)) {
			if (raw.trim()) skip();
			continue;
		}
		const line = raw.trim().replace(/^[-*]\s+/, "");
		const depth = /^#+/.exec(line)?.[0].length;
		if (depth || !line) {
			// Subheadings and blank lines still belong to the example section.
			if (depth && (!exampleDepth || depth <= exampleDepth))
				exampleDepth = /^#+\s*(?:examples?|samples?|quoted text)\b/i.test(line) ? depth : 0;
			exampleParagraph = false;
			condition = false;
			// A one-word heading, like "Task", only labels what follows.
			if (line && !/^#+\s+\w+:?$/.test(line)) skip();
			continue;
		}
		if (/^(?:for example|examples?|sample|quoted text)(?:[.:,]|$)/i.test(line))
			exampleParagraph = true;
		if (exampleDepth || exampleParagraph) {
			skip();
			continue;
		}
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
				skip();
				continue;
			}
			clauses.push({ text: sentence, start });
		}
		if (clauses.length) yield { index, line, clauses };
	}
}

// Collect the standalone Git limits, or decline a request that contradicts one.
function gitLimits(statements, nextAction) {
	const limits = new Set();
	const requested = new Set();
	function collectRequests(text) {
		for (const action of text.matchAll(GIT_REQUEST)) requested.add(action[1].toLowerCase());
	}
	for (const sentence of statements) {
		if (GIT_LIMIT.test(sentence)) limits.add(sentence);
		else collectRequests(sentence);
	}
	if (limits.size && nextAction) {
		for (const step of nextAction.split(/(?<=[.!?])\s+/)) collectRequests(step);
	}
	const suffix = [...limits].join(" ");
	for (const action of requested) if (suffix.toLowerCase().includes(action)) return;
	return suffix;
}

// A later paragraph can restrict the task, but only a complete, standalone
// prohibition may travel with it. Decline conflicting requests and overflow.
function withGitLimits(objective, statements, nextAction) {
	const task = taskLine(objective);
	const limits = task && gitLimits(statements, nextAction);
	return limits ? taskLine(`${task} ${limits}`) : limits === "" ? task : undefined;
}

// Quoted words, code and pasted blocks can be somebody else's. Hide them before splitting,
// so a sentence inside one never reads as an instruction. The mark becomes an ellipsis.
const QUOTED = "\uE000";
const QUOTED_STOP = "\uE001";
// A mark followed by a letter opens another quotation, except a plural like `test`s.
const SPANS =
	/"(?:[^"\n]|\n(?!\s*\n))+"(?!\w)|(?<!\w)"(?=\S)[^"]+"(?!\w)|“[^”]+”|`(?:[^`\n]|\n(?!\s*\n))+`(?!\w(?<!s\b))|(?<!\w)`(?=\S)[^`]+`(?!\w(?<!s\b))|(?<!\w)'(?:[^'\n]|(?<=\w)'(?=\w)|\n(?!\s*\n))+'(?!\w)|(?<!\w)‘(?:[^’]|(?<=\w)’(?=\w))+’(?!\w)/g;

// Pasted text can hold tags that nest, overlap or never close, so don't pair them. Hide
// everything from the first opening tag through the last closing one. Then hide everything after
// a tag that starts or ends its line, or has attributes. Any other tag is a mention, like
// "The <Header> looks off", and spoils only that sentence. A quotation that never closes hides
// the rest of its paragraph. A Git limit in hidden text stays, because it may be the person's
// own. A message with a fenced code block never gets here.
function hidePasted(text) {
	const quotes = [...text.matchAll(SPANS)].map(({ 0: quote, index }) => [
		index,
		index + quote.length,
	]);
	const unquoted = text.replace(SPANS, (quote) => " ".repeat(quote.length));
	const ranges = [...unquoted.matchAll(/(?<!\w)["“‘`](?=\S)/g)].map(({ index }) => {
		const end = text.slice(index).search(/\n\s*\n/);
		return [index, end < 0 ? text.length : index + end];
	});
	let rest = text;
	const first = text.search(/<[a-z]/i);
	const last = [...text.matchAll(/<\/[a-z][^>]*>?/gi)].at(-1);
	if (last) {
		// With nothing opening it, the paste lost its top, so its start is unknown.
		const start = first >= 0 && first < last.index ? first : 0;
		const end = last.index + last[0].length;
		ranges.push([start, end]);
		rest = text.slice(0, start) + "x".repeat(end - start) + text.slice(end);
	}
	const paste = rest.search(/^[ \t]*<[a-z][^>]*>|<[a-z][^>]*>[ \t]*$|<[a-z][\w-]*\s[^>]*>/im);
	if (paste >= 0) ranges.push([paste, text.length]);

	// Hiding part of a quotation would leave the rest looking like the person's words.
	const merged = [];
	for (const [from, to] of [
		...ranges,
		...quotes.filter(([from, to]) => ranges.some(([start, end]) => from < end && to > start)),
	].sort((left, right) => left[0] - right[0])) {
		const before = merged.at(-1);
		if (before && from <= before[1]) before[1] = Math.max(before[1], to);
		else merged.push([from, to]);
	}
	const limits = new Set();
	let shown = "";
	let at = 0;
	for (const [start, end] of merged) {
		const block = text.slice(start, end);
		for (const part of block.split(/(?<=[.!?>])\s+|\n|(?=<)/))
			if (GIT_LIMIT.test(part.trim())) limits.add(part.trim());
		shown += text.slice(at, start) + (block.includes("\n") ? `<${QUOTED}\n> \n` : `<${QUOTED}`);
		at = end;
	}
	return [shown + text.slice(at), ...limits].join("\n");
}

const hideQuotes = (text) =>
	hidePasted(text).replace(
		SPANS,
		(quote) =>
			quote[0] +
			quote
				.slice(1, -1)
				.replace(/[.!?]$/, QUOTED_STOP)
				.replace(/[^\n\uE001]/g, QUOTED) +
			quote.at(-1),
	);
const showGaps = (text) => text.replace(/[\uE000\uE001](?:[\s\uE000]*[\uE000\uE001])?/g, "…");

const ENDED = /[.!?:,]["”)]?$/;
const SENTENCE_END = /(?<!\b(?:e\.g|i\.e|etc|vs))[.!?]["'”’)]?$/i;
const endSentence = (text) => (ENDED.test(text) ? text : `${text}.`);

// The person's sentences in order, without the labelled next step. A soft wrap stays in
// its sentence. A bullet, a blank line, a capital or a full stop starts a new one, so two
// points never run together and a Git limit always stands alone.
function requestSentences(raw, lines, label) {
	const sentences = [];
	let previous;
	for (const { index, line, clauses } of lines) {
		const apart = index !== previous + 1 || /^\s*[-*]\s/.test(raw[index]);
		for (const [position, clause] of clauses.entries()) {
			const text = (clause === label?.clause ? label.prefix : clause.text)
				.replace(/\s+/g, " ")
				.trim();
			if (!text) continue;
			const last = sentences.at(-1);
			const starts =
				(apart && !position) ||
				/^\p{Lu}/u.test(text) ||
				GIT_LIMIT.test(text) ||
				GIT_LIMIT.test(last?.text) ||
				SENTENCE_END.test(last?.text) ||
				(!position && last?.text.at(-2) === QUOTED_STOP);
			if (last && !starts) last.text += ` ${text}`;
			else {
				if (last) last.text = endSentence(last.text);
				sentences.push({ text, first: line.startsWith(clause.text) && !position });
			}
		}
		previous = index;
	}
	return sentences;
}

// Try the whole request first. If something must go, the sentence that asks for the
// change, every Git limit and the caution stay. Later sentences fill the space before
// earlier background does.
function fitRequest(sentences, omitted, opening = 0) {
	const whole = sentences.join(" ");
	if (!omitted && whole.length <= REQUEST_LIMIT) return whole;
	const order = [...sentences.keys()];
	const kept = new Set(
		order.filter((index) => index === opening || GIT_LIMIT.test(sentences[index])),
	);
	// Leave room for the caution, the space before it and a closing full stop.
	let left = REQUEST_LIMIT - REQUEST_CAUTION.length - 1;
	for (const index of kept) left -= sentences[index].length + 1;
	if (left < 0) return;
	for (const index of [...order.slice(opening), ...order.slice(0, opening)]) {
		if (kept.has(index) || sentences[index].length + 1 > left) continue;
		kept.add(index);
		left -= sentences[index].length + 1;
	}
	const text = sentences.filter((_, index) => kept.has(index)).join(" ");
	return `${endSentence(text)} ${REQUEST_CAUTION}`;
}

const storable = (text) => safeRecap(text) && !SECRET.test(text) && !CODE.test(text);

// Read a message's own sentences once, and note whether anything was left out.
function readSentences(prompt) {
	let omitted = false;
	const raw = hideQuotes(prompt).split(/\r?\n/);
	const lines = [
		...instructions(raw, () => {
			omitted = true;
		}),
	];
	const label = nextStep(lines);
	return { sentences: requestSentences(raw, lines, label ?? undefined), label, omitted };
}

// Everything the person said about the task, in their words and order. The caller admitted
// the request. A soft wrap can hide its first line inside a longer sentence. The first line
// stands in when that sentence can't be kept whole.
function wholeRequest(prompt, nextAction, firstLine) {
	const { sentences, label, omitted } = readSentences(prompt);
	const texts = sentences.map(({ text, first }) => (first ? text.replace(TASK_LABEL, "") : text));
	// The admitted line can end inside a quotation. Its words before that are the person's.
	const line = hideQuotes(firstLine);
	const [own] = line.split(/(?<=[.!?])\s+|\s*["“`‘\uE000]|\s+'/);
	const found = own ? texts.findIndex((text) => text.includes(own)) : -1;
	let opening = texts.findIndex(requestsEdit);
	if (opening < 0) opening = found;
	if (opening < 0) return;
	const step = nextAction && hideQuotes(nextAction);
	if (!label && step && endSentence(step) === endSentence(texts[opening + 1] ?? ""))
		texts.splice(opening + 1, 1);
	const kept = texts.filter(storable);
	const partial =
		omitted || kept.length < texts.length || /[\uE000\uE001]/.test([...kept, step].join(""));
	const at = kept.indexOf(texts[opening]);
	let task = at < 0 ? undefined : fitRequest(kept.map(showGaps), partial, at);
	// A first line that isn't among the sentences was all quoted, so it isn't this person's.
	if (!task && found >= 0)
		task = fitRequest(
			[
				endSentence(showGaps(texts[found].includes(line) ? line : own)),
				...kept.filter((text) => GIT_LIMIT.test(text)),
			],
			true,
		);
	return task && { task, ...(step && { nextAction: showGaps(step) }) };
}

const splitSaved = (task) => task.split(/(?<=[.!?]["”)]?)\s+/);

/**
 * Add a message's words to a saved task without losing a limit it already carries.
 * The whole message is checked against those limits, including words too long to keep.
 */
export function extendRequest(saved, added, nextAction, prompt) {
	const all = [saved, added].map((text) => ({
		cut: text.endsWith(REQUEST_CAUTION),
		sentences: splitSaved(text.replace(REQUEST_CAUTION, "").trim()).filter(Boolean),
	}));
	const [before, after] = all;
	const known = new Set(before.sentences.map(endSentence));
	const sentences = [
		...before.sentences.map((text, index, { length }) =>
			index === length - 1 && after.sentences.length ? endSentence(text) : text,
		),
		...after.sentences.filter((text) => !known.has(endSentence(text))),
	];
	const lines = [...instructions(prompt.split(/\r?\n/))];
	const later = [...requirements(lines, nextStep(lines))];
	const limits = gitLimits([...before.sentences, ...later], nextAction)?.toLowerCase();
	if (limits === undefined) return;
	if (isHandoffContinuation(prompt))
		for (const text of later)
			if (!GIT_LIMIT.test(text))
				for (const [, action] of text.replace(NOT_GIT_ACTION, "").matchAll(GIT_ACTION))
					if (limits.includes(action.toLowerCase())) return;
	return fitRequest(
		sentences,
		before.cut || after.cut,
		Math.max(0, sentences.findIndex(requestsEdit)),
	);
}

/** What a "Continue" message adds to its task, or nothing when it only says to go on. */
export function continuationRequest(prompt) {
	const { sentences, label, omitted } = readSentences(prompt);
	const added = sentences.map(({ text }) => text).filter((text) => !BARE_CONTINUE.test(text));
	const kept = added.filter(storable);
	const partial =
		omitted ||
		label !== undefined ||
		kept.length < added.length ||
		/[\uE000\uE001]/.test(kept.join(""));
	const text = [...kept.map(showGaps).map(endSentence), ...(partial ? [REQUEST_CAUTION] : [])];
	return text.join(" ") || undefined;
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
		const sentences = taskSentences(text.replace(TASK_LABEL, ""));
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

/**
 * An objective, a reason alone for blocked edits, or silence for unrelated turns.
 * A child task keeps the one-sentence objective its command was given. `names` accepts one code
 * name in backticks, which a command for a new child task never does.
 */
export function screenHandoffPrompt(
	prompt,
	original = prompt,
	{ child = false, names = !child } = {},
) {
	const screened = screenRequest(prompt, original, child);
	if (!names || screened?.reason !== "unsafe_prompt") return screened;
	const [name, plain] = withoutBackticks(prompt);
	const [, plainOriginal] = withoutBackticks(original);
	if (!plain || !plainOriginal) return screened;
	const named = screenRequest(plain, plainOriginal, child);
	return named?.task?.includes(name) && !named.nextAction?.includes(name) ? named : screened;
}

// "Fix `parseCount`" names code and quotes nothing. One such name reads as if it were typed plain.
function withoutBackticks(text) {
	const [before, name, after, ...more] = text.split("`");
	const found = !more.length && after !== undefined && CODE_NAME.test(name);
	return found ? [name, before + name + after] : [];
}

function screenRequest(prompt, original, child) {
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
	const saved = child
		? { task: limited, ...(nextAction && { nextAction }) }
		: wholeRequest(prompt, nextAction, task);
	// The request sat inside quoted or pasted text. Ask for it again instead of staying silent.
	if (!saved) return { reason: "unsafe_prompt" };
	return { ...saved, goalRef: goalReference(raw, label) };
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
				const latest = readRuntimeJSON(path, MAX_BYTES);
				if (!latest) return true;
				if (revoked || !(latest.expiresAt > Date.now() - EXPIRED_MS)) unlinkSync(path);
				else if (latest.sealed) {
					// Drop the request. What stays tells the turn's next edit that saving has ended.
					const { binding, group, ref, expiresAt } = latest;
					writeRuntimeJSON(directory, name, { binding, group, ref, expiresAt }, MAX_BYTES);
				}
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

/** Whether this call was already settled, so its receipt is gone for a reason. */
export function handoffCallSettled({ completed, archived }, call) {
	return completed.includes(call) || Boolean(archived?.includes(callFingerprint(call)));
}

function atRevision(state, { taskId, pin }) {
	const expected = { taskId, pin, writerRef: state.expected?.writerRef };
	return { ...state, expected, edits: state.edits.map((edit) => ({ ...edit, expected })) };
}

/** A locator lets us reconstruct the usual draft binding, never authorize a save. */
export function pendingHandoffLocator(home, installation, sessionRef, epoch) {
	try {
		const directory = memoryClientRoot(home);
		privatePath(dirname(directory), true);
		privatePath(directory, true);
		const ref = handoffDraftRef(sessionRef, epoch);
		const envelope = readRuntimeJSON(
			join(directory, handoffDraftFile(sessionRef, epoch)),
			MAX_BYTES,
		);
		if (envelope?.ref === ref) return handoffDraftLocator(installation, envelope, home);
	} catch {
		// Unreadable or expired drafts take ordinary admission.
	}
}

function draftHeader(home, sessionRef, epoch) {
	const directory = memoryClientRoot(home);
	const file = handoffDraftFile(sessionRef, epoch);
	privatePath(dirname(directory), true);
	privatePath(directory, true);
	const path = join(directory, file);
	const value = readRuntimeJSON(path, MAX_BYTES);
	if (value?.ref === handoffDraftRef(sessionRef, epoch) && Number.isSafeInteger(value.expiresAt))
		return { directory, file, path, expiresAt: value.expiresAt };
}

/** Whether this turn's message was to be saved, and still can be. Opens nothing. */
export function handoffTurnOpen(home, sessionRef, epoch) {
	try {
		return draftHeader(home, sessionRef, epoch)?.expiresAt > Date.now();
	} catch {
		return false;
	}
}

/** True once, when this turn's message was to be saved and its time has run out. */
export function claimExpiredHandoffTurn(home, sessionRef, epoch) {
	try {
		const draft = draftHeader(home, sessionRef, epoch);
		if (!draft || draft.expiresAt > Date.now()) return false;
		return (
			draftLock(draft.directory, draft.file, () => {
				if (!(draftHeader(home, sessionRef, epoch)?.expiresAt <= Date.now())) return false;
				unlinkSync(draft.path);
				return true;
			}) === true
		);
	} catch {
		return false;
	}
}

function fresh(state) {
	return state?.source && state.authored?.task && !state.authored.parentTaskId && !state.expected;
}

// Budget for the current callback, a bounded tool transcript and advancement of all
// siblings. Each acknowledged local receipt replaces a larger reservation.
function fits(state) {
	const size = Buffer.byteLength(JSON.stringify(state));
	const growth = state.edits.reduce(
		(bytes, edit) =>
			bytes +
			(edit.expected ? 0 : 180) +
			(edit.input && !edit.after
				? Buffer.byteLength(JSON.stringify(edit.before)) + edit.before.length * 66 + 800
				: 0),
		0,
	);
	return 512 + Math.ceil(((size + growth + 28) * 4) / 3) <= MAX_BYTES;
}

function withoutCredit(state) {
	return { ...state, locator: undefined, credit: undefined, creditHead: undefined };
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
	source,
	head,
	checkSource,
}) {
	if (!SESSION.test(sessionRef)) throw new Error("Invalid Handoff draft session.");
	const directory = memoryClientRoot(home);
	const file = handoffDraftFile(sessionRef, epoch);
	const path = join(directory, file);
	const identity = {
		binding: createHash("sha256")
			.update(JSON.stringify([scope, sessionRef, epoch, nativeTurn, consentGeneration]))
			.digest("hex"),
		group: draftGroup(scope.localInstallation, scope.checkout),
		ref: handoffDraftRef(sessionRef, epoch),
	};
	// Recheck under the draft lock. A funded pair on a new commit can replace
	// the locator between the caller's probe and the synchronous catalog update.
	const qualified = (draft) =>
		draft?.locator && draft.credit === 2 && head && draft.creditHead === head;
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
			const cipher = handoffDraftCipher(scope, { home });
			const draft = cipher?.open(header, value.sealed);
			if (
				draft?.source &&
				checkSource &&
				(draft.source !== source || cipher.scopeDigest !== value.scope)
			)
				return;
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
				if (Buffer.byteLength(JSON.stringify(envelope)) > MAX_BYTES)
					return draft.locator || draft.credit ? write(withoutCredit(record)) : false;
				writeRuntimeJSON(directory, file, envelope, MAX_BYTES);
				return true;
			};
			return apply(previous, write);
		});
	};
	return {
		start(authored, expected, origin, authorize) {
			return update((previous, write) => {
				if (
					checkSource &&
					!previous &&
					readRuntimeJSON(path, MAX_BYTES)?.binding === identity.binding
				)
					return false;
				if (previous)
					return previous.origin === origin && sameExpected(previous.expected, expected);
				return catalogLock(directory, () => {
					if (pruneDrafts(home, scope.localInstallation, undefined, file) >= MAX_DRAFTS)
						return false;
					const install = (parentTaskId) =>
						write({
							expiresAt,
							source: authored?.task && !expected && !parentTaskId ? source : undefined,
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
		observe(call, before, { tool, patchDigest, input, local } = {}, reserve) {
			return update((previous, write) => {
				if (local && (!fresh(previous) || !qualified(previous) || !input)) return;
				const existing = previous?.edits.find((item) => item.call === call);
				if (existing) {
					if (
						existing.conflicted ||
						(existing.input && existing.input !== input) ||
						(local && !existing.local) ||
						existing.tool !== tool ||
						existing.patchDigest !== patchDigest ||
						JSON.stringify(existing.before) !== JSON.stringify(before)
					)
						return false;
					if (!reserve) return true;
					const result = reserve(previous);
					return result?.status === "managed" ? result : result?.status === "admitted";
				}
				if (
					!previous ||
					previous.edits.length >= MAX_IN_FLIGHT ||
					handoffCallSettled(previous, call)
				)
					return;
				const receipt = { call, before, tool, patchDigest, expected: previous.expected };
				if (input && fresh(previous)) Object.assign(receipt, { input, local, head });
				let next = { ...previous, edits: [...previous.edits, receipt] };
				if (receipt.input && !fits(next)) {
					if (local) return;
					next = withoutCredit(next);
					if (!fits(next)) {
						receipt.input = undefined;
						receipt.head = undefined;
					}
				}
				if (local) {
					let installed = false;
					const result = reserve(previous, () => {
						installed = write(next) === true;
						return installed;
					});
					if (result?.status === "admitted") return installed;
					if (installed) write(previous);
					return result;
				}
				const stored = write(next);
				if (!stored || !reserve) return stored;
				const admission = reserve(previous);
				if (admission?.status === "admitted") return true;
				write(previous);
				return admission?.status === "completed" || admission;
			});
		},
		settle(call, input, locator, settle) {
			return update((previous, write) => {
				const receipt = previous?.edits.find((edit) => edit.call === call);
				if (
					!fresh(previous) ||
					!receipt ||
					receipt.conflicted ||
					receipt.after ||
					!input ||
					receipt.input !== input ||
					receipt.head !== head ||
					(receipt.local && !qualified(previous))
				)
					return;
				const result = settle(receipt, previous);
				if (result?.status !== "settled") return result;
				let next = finish(previous, call);
				if (!receipt.local && locator) {
					// Both proofs must have been earned on the same commit. Preserve
					// outstanding siblings even when the new HEAD has no credit yet.
					next.creditHead = head;
					next.credit = previous.creditHead === head && previous.credit ? 2 : 1;
					next.locator = next.credit === 2 ? locator : undefined;
					if (!fits(next)) next = withoutCredit(next);
				}
				write(next);
				return true;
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
		promote(call, expected, after, save, markedId) {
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
				if (result?.status === "saved" || result?.status === "unchanged") {
					const next = { ...atRevision(finish(previous, call), result), authored: undefined };
					if (edit.local) {
						// The catalog is durable even if the sealed acknowledgment fails. Keep
						// the latch for repair and let the caller mirror only the first commit.
						if (!markedId || !SESSION.test(markedId)) return;
						next.proofs = [...(previous.proofs ?? []), markedId];
						try {
							return {
								...result,
								acknowledged:
									next.proofs.length <= MAX_IN_FLIGHT && write(withoutCredit(next)) === true,
							};
						} catch {
							return { ...result, acknowledged: false };
						}
					}
					write(next);
				} else if (result?.status === "reverted" && edit.local) write(conflict(previous, call));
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
