/**
 * Reasons recorded in a checkout's own commits, for the first visual prompt. Commit text is
 * unverified evidence: a PR locator, a revert line or a relayed answer is shown as a fact on its
 * item and never changes its rank, its eligibility to prompt a question, or any rule or approval.
 */
import { posix } from "node:path";
import type { LocalHistory } from "./local/scope.js";

/** Which reason shape an excerpt matched: a Why section, an attributed line, or a causal sentence. */
type ReasonShape = "section" | "attributed" | "prose" | "list item";

/** One commit's recorded reason, quoted as committed after joining wrapped lines. */
interface Rationale {
	shape: ReasonShape;
	excerpt: string;
}

/** A relayed answer recorded in a later commit, as F3's block format writes it. */
interface RelayedAnswer {
	/** The later commit carrying the block. */
	sha: string;
	disposition: "revises" | "exception";
	scope: string;
	reason: string;
}

/** One commit's reason and the facts that come with it. None of them is verified. */
export interface HistoryItem {
	sha: string;
	date: string;
	/** The commit subject: the change the reason belongs to. */
	subject: string;
	shape: ReasonShape;
	excerpt: string;
	/** The PR number the subject names, a hint only: the author writes the subject. */
	locator?: number;
	/** The first commit-named term found as a whole token in a selected file. */
	pointer?: { term: string; file: string };
	/** Later commits whose text says they revert this one. */
	revertedBy: string[];
	/** The latest recognised relayed answer that cites this commit. */
	answer?: RelayedAnswer;
}

/** The items for one path: up to two shown, and every other commit that recorded a reason for it. */
export interface ApplicableHistory {
	ref: string;
	path: string;
	shown: HistoryItem[];
	others: string[];
}

const SHOWN = 2;
/** Commit text reaches the agent capped: an excerpt, a subject, and up to three reverting commits. */
const EXCERPT_LIMIT = 300;
const SUBJECT_LIMIT = 200;
const REVERTS_SHOWN = 3;
/** A pointer comes from the subject and the body's first 4 KiB: at most 16 distinct terms. */
const POINTER_TEXT = 4_096;
const POINTER_TERMS = 16;
const TRAILER =
	/^(?:co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|reported-by|suggested-by|helped-by|change-id|cc):/i;
/** F3's relayed answer: one line, then the relay line. Anything else is ordinary text. */
const ANSWER =
	/^Design-Answer: (revises|exception) ([0-9a-f]{7,64}) — scope: (\S.{0,199}?) — reason: (\S.{0,299})$/;
const RELAYED = "Relayed by agent; not verified";
const LIST = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+/;
const LABEL = /^(?:#{1,6}\s+\S.*|[A-Z][\w ]{0,30}:)$/;
/** "Why", "## Rationale" or "Reason: ..." opens a section; "Why this works" doesn't. */
const SECTION = /^(?:#{1,6}\s+)?(?:why|rationale|reasons?|decisions?)(?::\s*(\S.*)?|\s*)$/i;
const ATTRIBUTED =
	/(\p{Lu}[\p{L}'’.-]{0,40}(?: \p{Lu}[\p{L}'’.-]{0,40}){0,2}) \((\d{4}-\d{2}-\d{2})\):\s+(\S.*)/u;
const CAUSAL = /\b(?:because|so|instead of|rather than|to avoid)\b/i;
const LOCATOR = /\(#(\d{1,7})\)\s*$/;
const REVERTS = /\bThis reverts commit ([0-9a-f]{7,64})\b/g;
const STOP = new Set(
	"all also and any are but can each every for from has have into its just make more less new not now one only our over some such than that the their them then there these this those two was were what when which while will with you your add change fix set show update use using".split(
		" ",
	),
);
/** Stronger decision evidence first, as F1 orders the shapes. */
const SHAPES: ReasonShape[] = ["section", "attributed", "prose", "list item"];

/** Lowercase words of three letters or more, camelCase split, a plural `s` dropped, common words left out. */
function historyTerms(text: string): Set<string> {
	const terms = new Set<string>();
	for (const word of text
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.match(/[a-z][a-z0-9]{2,}/g) ?? []) {
		const term =
			word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
		if (!STOP.has(term)) terms.add(term);
	}
	return terms;
}

const overlap = (text: string, terms: Set<string>) =>
	[...historyTerms(text)].filter((term) => terms.has(term)).length;

/** Split at `.`, `?` or `!` followed by whitespace, so "100.0" and "0.9 x" stay whole. */
const sentences = (text: string) => text.split(/(?<=[.?!])\s+/).filter(Boolean);

interface Block {
	list: boolean;
	section: boolean;
	text: string;
}

/**
 * Paragraphs and list items with wrapped lines joined. Trailers and relayed answers are not
 * reasons. A section runs from its heading to the first blank line after its content.
 */
function blocks(body: string): Block[] {
	const out: Block[] = [];
	let lines: string[] = [];
	let list = false;
	let section = false;
	let opened = 0;
	const flush = () => {
		const text = lines.join(" ").replace(/\s+/g, " ").trim();
		if (text) out.push({ list, section, text });
		lines = [];
		list = false;
	};
	for (const raw of body.split(/\r?\n/)) {
		const line = raw.trim();
		if (
			!line ||
			/^-{3,}$/.test(line) ||
			TRAILER.test(line) ||
			ANSWER.test(line) ||
			line === RELAYED
		) {
			flush();
			if (out.length > opened) section = false;
			continue;
		}
		const heading = SECTION.exec(line);
		if (heading || LABEL.test(line)) {
			flush();
			section = Boolean(heading);
			opened = out.length;
			if (heading?.[1]) lines.push(heading[1]);
			continue;
		}
		if (LIST.test(raw)) {
			flush();
			list = true;
			lines.push(raw.replace(LIST, ""));
		} else lines.push(line);
	}
	flush();
	return out;
}

/**
 * Pick one commit's reason. The first shape with a match wins: a Why, Rationale, Reason or
 * Decision section; the first sentence after `Name (YYYY-MM-DD):`, prefix kept; a prose sentence
 * with because, so, instead of, rather than or to avoid (list items only when no prose sentence
 * has one). Within a shape, the unit sharing most terms with `terms` wins; ties go to the earliest.
 * @param body - The message after the subject; the subject describes the change, never the reason
 * @param terms - The prompt's and the path's terms
 * @returns The reason, or undefined when the body records none
 */
export function extractRationale(body: string, terms: Set<string>): Rationale | undefined {
	const parsed = blocks(body);
	const best = (units: string[]) => {
		let winner: string | undefined;
		let top = -1;
		for (const unit of units) {
			const score = overlap(unit, terms);
			if (score > top) {
				top = score;
				winner = unit;
			}
		}
		return winner;
	};
	const pick = (shape: ReasonShape, units: string[]) => {
		const excerpt = best(units);
		return excerpt ? { shape, excerpt } : undefined;
	};
	const attributed = parsed.flatMap(({ text }) => {
		const match = ATTRIBUTED.exec(text);
		const first = match && sentences(match[3])[0];
		return first ? [`${match[1]} (${match[2]}): ${first}`] : [];
	});
	const causal = (list: boolean) =>
		parsed
			.filter((block) => block.list === list && !block.section)
			.flatMap((block) => sentences(block.text))
			.filter((sentence) => CAUSAL.test(sentence));
	return (
		pick(
			"section",
			parsed.filter((block) => block.section).flatMap((block) => sentences(block.text)),
		) ??
		pick("attributed", attributed) ??
		pick("prose", causal(false)) ??
		pick("list item", causal(true))
	);
}

/** Subject is the first paragraph, as Git's %s joins it; the body is the rest. */
function split(message: string) {
	const [subject = "", ...rest] = message.replace(/\r\n/g, "\n").split(/\n\s*\n/);
	return { subject: subject.replace(/\s+/g, " ").trim(), body: rest.join("\n\n") };
}

/** Commit-named terms in order: backticked, then quoted (never a bare number), then code-shaped. */
function pointerTerms(text: string): string[] {
	const quoted = [...text.matchAll(/`([^`\n]{2,60})`|["“]([^"”\n]{2,60})["”]/g)]
		.map((m) => ({ term: m[1] ?? m[2], backticked: m[1] !== undefined }))
		.filter(({ term }) => /\p{L}/u.test(term) && /^[\w$.()/ :#-]+$/.test(term));
	const code = [...text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]{2,63})(\(\))?/g)]
		.filter((m) => m[2] || /[a-z][A-Z]/.test(m[1]) || (m[1].includes("_") && /[a-z]/i.test(m[1])))
		.map((m) => (m[2] ? `${m[1]}(` : m[1]));
	return [
		...quoted.filter((q) => q.backticked).map((q) => q.term),
		...quoted.filter((q) => !q.backticked).map((q) => q.term),
		...code,
	];
}

/** A whole-token match: no identifier character on either side of a word-character edge. */
function containsToken(source: string, term: string) {
	for (let at = source.indexOf(term); at >= 0; at = source.indexOf(term, at + 1)) {
		const before = source[at - 1] ?? " ";
		const after = source[at + term.length] ?? " ";
		if (
			(!/[\w$]/.test(term[0]) || !/[\w$]/.test(before)) &&
			(!/[\w$]/.test(term.at(-1) ?? "") || !/[\w$]/.test(after))
		)
			return true;
	}
	return false;
}

/**
 * Turn a path's history into ranked items. Rank comes from the subject and excerpt alone, so a
 * locator, revert line or relayed answer elsewhere can't move an item, hide it, or stop a question.
 * @param history - The default branch's commits for `path`, newest first
 * @param options.path - The target path the history was read for
 * @param options.prompt - The user's prompt, for choosing among units and ranking items
 * @param options.sources - Selected files' text, target first, searched for each item's pointer
 * @param options.safe - The capture pattern filter every quoted text must pass
 * @returns Up to two items shown and the other items' commits, or undefined with none
 */
export function applicableHistory(
	history: LocalHistory,
	options: {
		path: string;
		prompt: string;
		sources: ReadonlyMap<string, string>;
		safe: (text: string) => boolean;
	},
): ApplicableHistory | undefined {
	const { path, prompt, sources, safe } = options;
	const own = historyTerms(posix.basename(path, posix.extname(path)));
	// A unit is chosen by the prompt's and the path's terms. Items rank by the prompt's other terms:
	// every commit here touched this path, so its name says nothing about which reason applies.
	const asked = new Set([...historyTerms(prompt)].filter((term) => !own.has(term)));
	const terms = new Set([...asked, ...own]);
	const window = history.commits.map((commit) => ({ ...commit, ...split(commit.message) }));
	const cited = (prefix: string) => {
		const matches = window.filter((commit) => commit.sha.startsWith(prefix));
		return matches.length === 1 ? matches[0].sha : undefined;
	};
	const answers = new Map<string, RelayedAnswer>();
	const reverts = new Map<string, string[]>();
	// Oldest first, so the newest answer for a commit is the one kept.
	for (const commit of [...window].reverse()) {
		for (const match of commit.message.matchAll(REVERTS)) {
			const original = cited(match[1]);
			const prior = original ? (reverts.get(original) ?? []) : [];
			if (original && original !== commit.sha && !prior.includes(commit.sha))
				reverts.set(original, [commit.sha, ...prior].slice(0, REVERTS_SHOWN));
		}
		// A block counts only in a commit whose subject names a PR and only for a commit in this window.
		if (!LOCATOR.test(commit.subject)) continue;
		const lines = commit.body.split(/\r?\n/).map((line) => line.trim());
		for (const [index, line] of lines.entries()) {
			const match = ANSWER.exec(line);
			const original = match && cited(match[2]);
			if (!match || !original || original === commit.sha || lines[index + 1] !== RELAYED) continue;
			if (!safe(match[3]) || !safe(match[4])) continue;
			answers.set(original, {
				sha: commit.sha,
				disposition: match[1] as RelayedAnswer["disposition"],
				scope: match[3],
				reason: match[4],
			});
		}
	}
	const items: Array<HistoryItem & { score: number; body: string }> = [];
	for (const commit of window) {
		const reason = extractRationale(commit.body, terms);
		if (!reason || !commit.subject || !safe(commit.subject) || !safe(reason.excerpt)) continue;
		const excerpt = capped(reason.excerpt, EXCERPT_LIMIT);
		const subject = capped(commit.subject, SUBJECT_LIMIT);
		const locator = LOCATOR.exec(commit.subject)?.[1];
		items.push({
			sha: commit.sha,
			date: commit.date,
			subject,
			shape: reason.shape,
			excerpt,
			...(locator ? { locator: Number(locator) } : {}),
			revertedBy: reverts.get(commit.sha) ?? [],
			...(answers.has(commit.sha) ? { answer: answers.get(commit.sha) } : {}),
			score: overlap(`${subject} ${excerpt}`, asked),
			body: commit.body,
		});
	}
	if (!items.length) return;
	// Resolve pointers before ranking so a multi-file fixture Why with no term in the selected
	// sources ranks below (and is dropped when) anything that still points at code (#2119).
	const ranked = items
		.map(({ score, body, ...item }) => {
			const candidates = [
				...new Set([...pointerTerms(item.subject), ...pointerTerms(body.slice(0, POINTER_TEXT))]),
			].slice(0, POINTER_TERMS);
			const pointer = surviving(candidates, sources);
			return pointer ? { ...item, pointer, score } : { ...item, score };
		})
		.sort(
			(a, b) =>
				Number(b.score > 0) - Number(a.score > 0) ||
				SHAPES.indexOf(a.shape) - SHAPES.indexOf(b.shape) ||
				b.score - a.score ||
				Number(Boolean(b.pointer)) - Number(Boolean(a.pointer)),
		);
	// Keep items that still name code or overlap the prompt. A generic Why on a sprawling add
	// commit (no surviving term, no prompt overlap) is dropped instead of prompting on every file.
	const usable = ranked.filter((item) => item.pointer || item.score > 0);
	if (!usable.length) return;
	return {
		ref: history.ref,
		path,
		shown: usable.slice(0, SHOWN).map(({ score: _score, ...item }) => item),
		others: usable.slice(SHOWN).map((item) => item.sha),
	};
}

const capped = (text: string, limit: number) =>
	text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

/** The first term found as a whole token in a selected file, files in the order given. */
function surviving(candidates: string[], sources: ReadonlyMap<string, string>) {
	for (const term of candidates)
		for (const [file, source] of sources) if (containsToken(source, term)) return { term, file };
}
