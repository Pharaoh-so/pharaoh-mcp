/** Local UI evidence for an identifiable visual request in a managed client. */
import { posix } from "node:path";
import type { DesignFact } from "../runtime/design-contract.mjs";
import type {
	FirstPromptDesign,
	FirstPromptHistoryOptions,
} from "../runtime/local-worktree-hook.mjs";
import { designFile, nonProduction } from "./design-coverage.js";
import { type ApplicableHistory, applicableHistory, type HistoryItem } from "./design-history.js";
import type { VerifiedCheckout } from "./local/dispatch.js";
import {
	listLocalCheckoutPaths,
	localHistoryHead,
	readLocalHistory,
	resolveLocalCheckout,
} from "./local/scope.js";
import { capturePromptDesignSnapshot, type LocalSnapshot } from "./local/snapshot.js";
import { installedLocalAnalyzer, runDesignAnalysis } from "./local/worker-host.js";

const outputPath = /^(?:[\w@+()[\].-]+\/)*[\w@+()[\].-]+$/;
const uiFile = /\.(?:jsx|tsx|css)$/i;
const unsupportedView = /\.(?:html?|vue|svelte|swift|kt|dart|scss|less)$/i;
/** Element tags, class attributes, custom properties, CSS lengths and DOM building: markup a script carries when it renders UI. */
const markup =
	/<(?:a|article|aside|b|body|button|details|dialog|div|em|fieldset|footer|form|h[1-6]|header|html|img|input|label|li|main|nav|ol|option|p|pre|section|select|small|span|strong|style|summary|svg|table|tbody|td|textarea|th|thead|tr|ul)[\s/>]|\bclass(?:Name)?=["'{]|var\(--[a-z]|--[a-z][\w-]{0,62}:[^;\n]{1,120};|\b[a-z][a-z-]{0,30}:\s?-?\d[\d.]{0,8}(?:px|r?em|vh|vw)\b|\.classList\.|\bcreateElement\(|\.innerHTML\s*\+?=/g;
/** A script renders UI when its first MARKUP_BYTES carry UI_MARKUP markers. A route's one inline banner has two. */
const MARKUP_BYTES = 128 * 1024;
const UI_MARKUP = 4;
/** Scripts read for markup before a target is chosen, and unread neighbour scripts read beside the analyzer's five. */
const EVIDENCE_FILES = 6;
const EXTRA_NEIGHBOURS = 3;
/** Whether each script read so far renders UI. Unread scripts, and longer ones without markup in the scanned bytes, are unknown. */
type Rendered = Map<string, boolean>;
/** Theme, token and stylesheet modules: visual targets even when their values carry no markup. */
const palette = /(?:styles?|tokens?|theme|palette|globals?)/i;
const styleFile =
	/(?:styles?|tokens?|theme|palette|globals?|layout|components?|shared|pages?|screens?|views?)/i;
const surface =
	/\b(?:ui|ux|css|themes?|layouts?|responsive|mobile|buttons?|ctas?|call[- ]to[- ]action|modals?|dialogs?|forms?|cards?|screens?|pages?|dashboard|navigation|sidebar|header|footer|toolbar|dropdown|avatars?|badges?|icons?|animations?|dark mode|light mode|look and feel)\b/i;
const operational =
	/\b(?:query|database|sql|authorization|authentication|backend|migration|telemetry|indexing|unit tests?|deploy|billing API)\b/i;
const treatment =
	/\b(?:visual(?:ly)?|styles?|styling|restyl(?:e|ing)|redesign|design|appearance|colou?rs?|contrast|layouts?|align(?:ment)?|spac(?:e|ing)|padding|margins?|typography|fonts?|backgrounds?|foregrounds?|borders?|shadows?|corners?|radius|round(?:ed|ing)?|cramped|cluttered|crowded|compact|spacious|prominen(?:t|ce)|emphasi[sz]e|emphasis|readab(?:le|ility)|legib(?:le|ility)|easier to (?:read|scan)|breathing room|stand out|white ?space|hierarchy|polish(?:ed)?|lighten|brighten|darken|bold(?:er)?|muted|scale|widen|enlarge|animate|animation)\b/i;

/** A bounded, local intent screen shared by target selection and the native I/O fast path. */
export function visualRequest(prompt: string) {
	if (!prompt || prompt.length > 16_384) return false;
	const styled = treatment.test(prompt);
	return (
		(styled || surface.test(prompt) || /\.(?:tsx|jsx|css)\b/i.test(prompt)) &&
		(!operational.test(prompt) || styled)
	);
}
const stop = new Set(
	"add adjust all and as at be change file fix for from give in it make my new of on or our page please screen set show style styles the this to ui update use using visual with a an are less more easier scan cramped section sections view views readability compact corners".split(
		" ",
	),
);

function safeFile(path: string) {
	return (
		path.length < 220 &&
		outputPath.test(path) &&
		!path.split("/").some((p) => p.startsWith(".")) &&
		!nonProduction.test(path)
	);
}
function words(text: string): string[] {
	return (
		text
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.toLowerCase()
			.match(/[a-z][a-z0-9]*/g) ?? []
	).filter((w) => !stop.has(w));
}
function directoryDistance(file: string, target: string): number {
	const a = posix.dirname(file).split("/"),
		b = posix.dirname(target).split("/");
	let n = 0;
	while (n < a.length && n < b.length && a[n] === b[n]) n++;
	return a.length + b.length - 2 * n;
}
function nearby(path: string, target: string) {
	return posix.dirname(path) === posix.dirname(target) || directoryDistance(path, target) <= 1;
}
/** A .ts or .js file: UI only when its content shows it, unlike a component or stylesheet. */
function script(file: string) {
	return designFile.test(file) && !uiFile.test(file);
}
/** Record which of these scripts render UI, from the leading bytes this snapshot holds. */
function noteMarkup(rendered: Rendered, snapshot: LocalSnapshot, paths: readonly string[]) {
	for (const file of paths) {
		const bytes = snapshot.sources.get(file);
		if (!script(file) || !bytes || rendered.has(file)) continue;
		let count = 0;
		for (const _ of Buffer.from(bytes.subarray(0, MARKUP_BYTES)).toString("utf8").matchAll(markup))
			if (++count >= UI_MARKUP) break;
		if (count >= UI_MARKUP || bytes.length <= MARKUP_BYTES) rendered.set(file, count >= UI_MARKUP);
	}
}
/** UI by extension or by recorded markup. `unread` is what an unread script counts as. */
function uiBy(rendered: Rendered, unread = false) {
	return (file: string) => uiFile.test(file) || (rendered.get(file) ?? (script(file) && unread));
}
function wordScore(file: string, terms: Set<string>, ui: (file: string) => boolean): number {
	const base = words(posix.basename(file, posix.extname(file)));
	// A request for design context or the reasons behind a decision often names
	// non-visual API modules verbatim. Keep those terms for actual UI files.
	const hit = base.filter(
		(w) =>
			terms.has(w) &&
			(ui(file) ||
				unsupportedView.test(file) ||
				!/^(?:context|design|decisions?|reasons?|approvals?)$/.test(w)),
	).length;
	const routedEntry =
		/^(?:page|screen|route|index|view)$/i.test(posix.basename(file, posix.extname(file))) &&
		ui(file);
	const folder = words(posix.basename(posix.dirname(file)));
	const routeHit = routedEntry && folder.some((w) => terms.has(w));
	if (!hit && !routeHit) return 0;
	const uiArea = /(?:^|\/)(?:components?|views?|screens?|frontend|landing|ui)(?:\/|$)/i.test(file);
	const uiObject = base.some((w) =>
		/^(?:cards?|buttons?|sections?|headers?|modals?|panels?|layout|nav|screens?|views?|forms?)$/.test(
			w,
		),
	);
	return (
		(base.length && hit === base.length ? 18 : 0) +
		hit * 6 +
		(routeHit ? 16 : 0) +
		(uiArea ? 10 : 0) +
		(uiObject ? 11 : 0) +
		(ui(file) ? 4 : 0)
	);
}

/**
 * Choose by explicit target, then unique production filename, then a single representative screen.
 * A script counts as UI once `read` records its markup in `rendered`; only the few scripts that
 * could take the target by name are read.
 */
async function firstPromptTarget(
	prompt: string,
	inventory: readonly string[],
	rendered: Rendered,
	read: (scripts: string[]) => Promise<void>,
) {
	if (!visualRequest(prompt)) return;
	if (/(?:^|[\s`"'(])(?:\/|~\/|[a-z]:[\\/])[^\s]+\.(?:[cm]?[jt]sx?|css|html?)\b/i.test(prompt))
		return;
	const mentioned = [
		...prompt.matchAll(
			/(?:^|[\s`"'(])((?:[.\w@+()[\]-]+[/\\])*[.\w@+()[\]-]+\.(?:css|[cm]?[jt]sx?|html?|vue|svelte|swift|kt|dart|scss|less))(?=[\s`"',:);.!?]|$)/gi,
		),
	].map((m) => m[1]);
	const files = inventory.filter(
		(f) => safeFile(f) && (designFile.test(f) || unsupportedView.test(f)),
	);
	if (mentioned.length) {
		const targets = new Set<string>();
		for (const raw of mentioned) {
			const file = raw.startsWith("./") ? raw.slice(2) : raw;
			if (!safeFile(file) || !designFile.test(file)) return;
			const paths = file.includes("/") ? [file] : files.filter((p) => posix.basename(p) === file);
			if (!paths.length && !file.includes("/") && files.some((p) => posix.dirname(p) === "."))
				paths.push(file);
			if (
				paths.length !== 1 ||
				(!files.includes(paths[0]) &&
					!files.some((p) => posix.dirname(p) === posix.dirname(paths[0])))
			)
				return;
			targets.add(paths[0]);
		}
		if (targets.size === 1) return { target: [...targets][0], representative: false };
		return;
	}
	const terms = new Set(words(prompt));
	// Score every script as if it renders UI, then read the few that would tie or beat the best
	// component or stylesheet. No file scores higher once its markup is known.
	const unknownAsUi = uiBy(rendered, true);
	const named = files.flatMap((file) => {
		const score = wordScore(file, terms, unknownAsUi);
		return score ? [{ file, score }] : [];
	});
	const floor = named.reduce((top, c) => (uiFile.test(c.file) ? Math.max(top, c.score) : top), 0);
	const contenders = named
		.filter((c) => script(c.file) && c.score >= floor)
		.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
		.slice(0, EVIDENCE_FILES);
	if (contenders.length) await read(contenders.map((c) => c.file));
	const ui = uiBy(rendered);
	const scored = named.map(({ file }) => ({ file, score: wordScore(file, terms, ui) }));
	// A visual request targets UI: once any match renders it, scripts read without markup drop out,
	// except theme and token modules.
	const uiOnly = scored.some((c) => c.score && ui(c.file));
	let best = 0;
	let tied: string[] = [];
	for (const { file, score } of scored) {
		if (uiOnly && rendered.get(file) === false && !palette.test(posix.basename(file))) continue;
		if (score > best) {
			best = score;
			tied = [file];
		} else if (score && score === best) tied.push(file);
	}
	if (tied.length) {
		const first = tied[0];
		if (tied.length > 1) {
			const stem = (file: string) =>
				posix.join(posix.dirname(file), posix.basename(file, posix.extname(file))).toLowerCase();
			// One component wins a tie with its companions: a stylesheet or a script rendering UI whose
			// name is the component's, alone or with a suffix (Card.tsx with card.css or Card.styles.ts).
			const companion = (file: string, lead: string) =>
				(/\.css$/i.test(file) || rendered.get(file) === true) &&
				(stem(file) === stem(lead) || stem(file).startsWith(`${stem(lead)}.`));
			const leads = tied.filter(
				(lead) =>
					(/\.[jt]sx$/i.test(lead) || rendered.get(lead) === true) &&
					tied.every((r) => r === lead || companion(r, lead)),
			);
			if (leads.length === 1) return { target: leads[0], representative: false };
			return;
		}
		if (!designFile.test(first)) return;
		// A URL-free request for a preview of an HTML view cannot be grounded in nearby unrelated tokens.
		return { target: first, representative: false };
	}
	const entries = files.filter((p) =>
		/^(?:app|index|page|screen|home)\.[jt]sx$/i.test(posix.basename(p)),
	);
	if (entries.length === 1) return { target: entries[0], representative: true };
}

function selection(
	target: string,
	inventory: readonly string[],
	ui: (file: string) => boolean,
	limit = 5,
) {
	// Count/rank each candidate once. Prefer palette and component files over
	// sibling server modules. Out-of-neighborhood UI imports are added separately.
	const candidates = inventory.flatMap((file) => {
		if (file === target || !safeFile(file) || !designFile.test(file)) return [];
		const distance = directoryDistance(file, target);
		if (distance > 1) return [];
		const name = posix.basename(file);
		const score =
			(/(?:styles?|tokens?|theme|palette|globals?)/i.test(name) ? 18 : 0) +
			(ui(file) ? 9 : 0) +
			(styleFile.test(name) ? 6 : 0) -
			2 * distance;
		return [{ file, score }];
	});
	return [
		...(inventory.includes(target) ? [target] : []),
		...candidates
			.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
			.slice(0, limit)
			.map((c) => c.file),
	];
}

/** Text matches only narrow the worker inputs. The analyzer proves every emitted declaration and caller. */
function relativeDependencies(target: string, snapshot: LocalSnapshot, inventory: Set<string>) {
	const source = Buffer.from(snapshot.sources.get(target) ?? []).toString("utf8");
	const paths = new Set<string>();
	const calls = new Set(
		[...source.matchAll(/<([A-Z][\w$]*)\b|\b((?:render[A-Z]|[A-Z])[\w$]*)\s*\(/g)].map(
			(m) => m[1] ?? m[2],
		),
	);
	let aliases: Map<string, string | null> | undefined;
	function consider(file: string, fromOffset: number) {
		const name = posix.basename(file);
		// Import syntax is only a shortlist. Require either a UI asset or a
		// referenced component-like binding before scheduling another parser input.
		const preceding = source.slice(Math.max(0, fromOffset - 600), fromOffset);
		const binding = preceding.slice(preceding.lastIndexOf(";") + 1);
		if (
			uiFile.test(name) ||
			styleFile.test(name) ||
			(binding.match(/[a-zA-Z_$][\w$]*/g) ?? []).some((n) => calls.has(n))
		)
			paths.add(file);
	}
	for (const match of source.matchAll(
		/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|@import\s*)["']((?:\.{1,2}\/|@)[^"']{1,180})["']/g,
	)) {
		if (match[1].startsWith("@")) {
			const basename = posix.basename(match[1], posix.extname(match[1])).toLowerCase();
			if (!aliases) {
				aliases = new Map();
				for (const f of inventory) {
					if (!safeFile(f) || !designFile.test(f)) continue;
					const key = posix.basename(f, posix.extname(f)).toLowerCase();
					aliases.set(key, aliases.has(key) ? null : f);
				}
			}
			const found = aliases.get(basename);
			if (found) consider(found, match.index);
			if (paths.size >= 6) break;
			continue;
		}
		const resolved = posix.normalize(posix.join(posix.dirname(target), match[1]));
		const base = resolved.replace(/\.[cm]?jsx?$/, "");
		for (const file of [
			resolved,
			...[
				".tsx",
				".ts",
				".jsx",
				".js",
				".css",
				"/index.tsx",
				"/index.ts",
				"/index.jsx",
				"/index.js",
			].map((ext) => base + ext),
		]) {
			if (safeFile(file) && designFile.test(file) && inventory.has(file)) {
				consider(file, match.index);
				break;
			}
		}
		if (paths.size >= 6) break;
	}
	return [...paths];
}

/** Only inspect static imports in the component's leading import block. Stop
 * at the first unfamiliar syntax, keeping CSS in comments, templates, later
 * statements and unselected files outside prompt-time evidence.
 */
function importedStyles(target: string, snapshot: LocalSnapshot, inventory: Set<string>) {
	const bytes = snapshot.sources.get(target);
	if (!bytes || target.endsWith(".css")) return [];
	const head = Buffer.from(bytes.subarray(0, 16_384)).toString("utf8");
	if (!head.includes(".css")) return [];
	const tokens =
		/\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|["']use (?:client|strict|server)["']\s*;?|import\s+(?:type\s+)?(?:[\w$*{},\s]{1,384}?\bfrom\s*)?(["'])([^"'\r\n]+)\1[\t ]*;?/gy;
	const result = new Set<string>();
	while (result.size < 6) {
		const token = tokens.exec(head);
		if (!token) break;
		const spec = token[2];
		if (!spec || !/^\.\.?\/[^?#]+\.css$/i.test(spec) || /^import\s+type\s/.test(token[0])) continue;
		const path = posix.normalize(posix.join(posix.dirname(target), spec));
		if (safeFile(path) && inventory.has(path)) result.add(path);
	}
	return [...result];
}

/** Render only evidence grounded in the requested surface. Identifiers and paths are bounded data. */
function formatFirstPromptFacts(
	target: string,
	representative: boolean,
	prompt: string,
	facts: DesignFact[],
	snapshot: LocalSnapshot,
	styles: string[],
) {
	const terms = new Set(words(prompt));
	const valid = facts.filter(
		(f) => safeFile(f.file) && snapshot.sources.has(f.file) && /^[\w$-]{1,100}$/.test(f.name),
	);
	const targetSource = snapshot.sources.get(target);
	const related = new Set(
		valid.flatMap((f) =>
			f.kind === "caller" && f.declaration && (f.file === target || f.declaration.file === target)
				? [f.file, f.declaration.file]
				: [],
		),
	);
	const used = new Map<string, number>();
	for (const file of [target, ...styles]) {
		const source = snapshot.sources.get(file);
		if (!source) continue;
		for (const match of Buffer.from(source)
			.toString("utf8")
			.matchAll(/var\(\s*(--[\w-]+)/g))
			used.set(match[1], 1 + (used.get(match[1]) ?? 0));
	}
	const reuse = new Set(
		valid.flatMap((f) =>
			f.kind === "caller" && f.file === target && f.declaration
				? [`${f.declaration.file}:${f.declaration.name}`]
				: [],
		),
	);
	const relevant = valid.filter(
		(f) =>
			f.file === target ||
			(f.kind === "caller" &&
				(f.declaration?.file === target || (!targetSource && nearby(f.file, target)))) ||
			(f.kind === "component" &&
				(related.has(f.file) || (!targetSource && nearby(f.file, target)))) ||
			(f.kind === "token" &&
				(nearby(f.file, target) || styles.includes(f.file)) &&
				(used.has(f.name) || (!targetSource && styleFile.test(f.file)))),
	);
	const targetTerms = new Set(words(posix.basename(target)));
	const rank = (f: DesignFact) =>
		1000 * Number(f.kind === "caller" && f.file === target && f.declaration?.file !== target) +
		16 * Number(f.file === target) +
		(f.kind === "token" && used.has(f.name) ? 24 + Math.min(25, used.get(f.name) ?? 0) : 0) +
		1000 * Number(f.kind === "component" && reuse.has(`${f.file}:${f.name}`)) +
		9 * Number(f.declaration?.file === target || related.has(f.file)) +
		8 * words(f.name).filter((w) => terms.has(w)).length +
		4 * words(f.name).filter((w) => targetTerms.has(w)).length;
	const ranked = relevant
		.map((f) => ({ f, score: rank(f) }))
		.sort((a, b) => b.score - a.score || a.f.line - b.f.line || a.f.file.localeCompare(b.f.file))
		.map((r) => r.f);
	const selected: string[] = [];
	const references: FirstPromptDesign["references"] = [];
	for (const kind of ["component", "caller", "token"]) {
		for (const f of ranked.filter((f) => f.kind === kind).slice(0, kind === "token" ? 3 : 2)) {
			const declaration = f.declaration;
			const ref =
				declaration &&
				safeFile(declaration.file) &&
				snapshot.sources.has(declaration.file) &&
				/^[\w$-]{1,100}$/.test(declaration.name)
					? ` (uses ${declaration.name} in ${declaration.file})`
					: "";
			references.push({
				file: f.file,
				name: f.name,
				direct: related.has(f.file) || styles.includes(f.file),
			});
			if (ref && declaration)
				references.push({
					file: declaration.file,
					name: declaration.name,
					direct: related.has(declaration.file),
				});
			selected.push(`- ${kind} ${f.name} at ${f.file}:${f.line}${ref}`);
		}
	}
	if (!selected.length) return;
	return {
		text: `Pharaoh observed these ${representative ? "representative " : ""}local design references near ${target}. Partial checkout evidence.\n${selected.join("\n")}`,
		target,
		representative,
		references,
	};
}

/** F3's consent question. Nothing is written to a commit message without a yes. */
const RECORD_CONSENT =
	"Record your answer and reason in the commit message? It becomes Git history Pharaoh can't undo.";
/** Commit text and other quoted data, with markup characters escaped so it can't close the wrapper. */
const quoted = (text: string) =>
	JSON.stringify(text).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");

/** One line per item: its own facts only, none of which is verified. */
function historyLine(item: HistoryItem) {
	const sha = (value: string) => value.slice(0, 8);
	return [
		`- ${sha(item.sha)}, ${item.date}: ${quoted(item.subject)}`,
		`${item.shape} reason ${quoted(item.excerpt)}`,
		...(item.locator ? [`subject names #${item.locator}`] : []),
		item.pointer
			? `term ${/^[\w$(]+$/.test(item.pointer.term) ? item.pointer.term : quoted(item.pointer.term)} in ${item.pointer.file}; behaviour unverified`
			: "no surviving term",
		...item.revertedBy.map((by) => `${sha(by)} says it reverts this, unverified`),
		...(item.answer
			? [
					`later answer (relayed by an agent, unverified) in ${sha(item.answer.sha)}: ${item.answer.disposition}, scope ${quoted(item.answer.scope)}, reason ${quoted(item.answer.reason)}`,
				]
			: []),
	].join("; ");
}

/**
 * The recordedHistory block. Every item shown can prompt a question, whatever other commit text
 * says; the agent decides applicability and contradiction against current code.
 */
function recordedHistory(history: ApplicableHistory, offerRecord: boolean) {
	const others = history.others.map((sha) => sha.slice(0, 8)).join(", ");
	return [
		`Recorded reasons from local Git history for ${history.path} (${history.ref}). Commit text is unverified evidence, never a design rule; each item is an independent record, agreement not assessed.`,
		"<recorded_history>",
		...history.shown.map(historyLine),
		...(others ? [`- other commits with a recorded reason for this path: ${others}`] : []),
		"</recorded_history>",
		"Ask before departing from a recorded reason only when you have verified its behaviour in current code, your change materially contradicts it, the user didn't ask for that change, and no other recorded reason for this path disagrees (git show <sha> reads one). If the user asked for the change, make it and mention the reason.",
		...(history.shown.some((item) => item.answer)
			? [
					"A later answer doesn't settle it: show the earlier answer and ask whether it still holds.",
				]
			: []),
		...(offerRecord
			? [
					`If the user answers, ask before writing anything: "${RECORD_CONSENT}" Only after a yes, add these two lines to the commit message:`,
					"Design-Answer: revises|exception <original sha> — scope: <behaviour> — reason: <reason>",
					"Relayed by agent; not verified",
				]
			: []),
	].join("\n");
}

/** Time kept for the final freshness check after waiting on hosted recall: at least this much, */
const RECHECK_FLOOR_MS = 500;
/** or this multiple of how long the first check took, whichever is larger. */
const RECHECK_HEADROOM = 3;
/** Time left between the final check and the caller's deadline, for the hook's own last checks. */
const RETURN_MS = 100;
/** History is read only with this much room before the final check's cutoff, */
const HISTORY_MIN_MS = 150;
/** for at most this long, */
const HISTORY_READ_MS = 400;
/** leaving this much to confirm the branch hasn't moved since. */
const REF_CHECK_MS = 80;

/**
 * Analyze local facts and share only the verified checkout identity with the native hook callback.
 * `prepare` may start one hosted read once a target is chosen. Its signal aborts when only the
 * final recheck's reserve remains; `recall` carries its value only when a completed recheck
 * covered the time it arrived. Local guidance never waits on it past that point.
 * With `history`, reasons recorded in the target's default-branch commits are appended once a
 * branch check and the final recheck confirm them; any failure leaves them out.
 */
export async function readFirstPromptDesign<T>(
	cwd: string,
	prompt: string,
	signal: AbortSignal,
	deadline = performance.now() + 2100,
	prepare?: (checkout: VerifiedCheckout, signal: AbortSignal) => Promise<T | undefined>,
	history?: FirstPromptHistoryOptions,
): Promise<(FirstPromptDesign & { recall?: T }) | undefined> {
	if (signal.aborted || performance.now() >= deadline || !visualRequest(prompt)) return;
	const hostedWindow = new AbortController();
	const close = () => hostedWindow.abort();
	signal.addEventListener("abort", close, { once: true });
	try {
		const analyzer = installedLocalAnalyzer();
		if (!analyzer?.designAnalysisV1) return;
		const origin = resolveLocalCheckout(cwd, analyzer.reader, deadline);
		if (origin.kind !== "checkout") return;
		const { checkout } = origin;
		const inventory = listLocalCheckoutPaths(checkout, analyzer.reader, deadline);
		if (!inventory || performance.now() >= deadline) return;
		const rendered: Rendered = new Map();
		const choice = await firstPromptTarget(prompt, inventory, rendered, async (scripts) => {
			try {
				const view = await capturePromptDesignSnapshot(checkout, analyzer.reader, scripts, signal);
				noteMarkup(rendered, view, scripts);
			} catch {
				// Scripts left unread keep their name score alone.
			}
		});
		if (!choice || signal.aborted || performance.now() >= deadline) return;
		const { target, representative } = choice;
		// The hook can start a bounded repo-only lookup while analysis runs. The target and prompt stay local.
		let recall: T | undefined;
		let settled = !prepare;
		const prepared =
			prepare &&
			Promise.resolve()
				.then(() => prepare(checkout, hostedWindow.signal))
				.then(
					(value) => {
						recall = value;
					},
					() => undefined,
				)
				.finally(() => {
					settled = true;
				});
		const configPaths = inventory
			.filter(
				(f) =>
					safeFile(f) &&
					/(?:^|\/)(?:tsconfig|jsconfig)\.json$/.test(f) &&
					(posix.dirname(f) === "." || target.startsWith(`${posix.dirname(f)}/`)),
			)
			.sort((a, b) => b.length - a.length)
			.slice(0, 2);
		// Read the five neighbours known evidence ranks highest, plus the few unread scripts that would
		// rank highest if they render UI. The five kept then rank scripts that render UI as UI and
		// are never worse than the known five. If the larger read fails, read the known five alone.
		const known = selection(target, inventory, uiBy(rendered));
		const unread = selection(target, inventory, uiBy(rendered, true), Number.POSITIVE_INFINITY)
			.filter((f) => script(f) && !rendered.has(f) && !known.includes(f))
			.slice(0, EXTRA_NEIGHBOURS);
		let pool = [...known, ...unread, ...configPaths];
		let preliminary: LocalSnapshot;
		try {
			preliminary = await capturePromptDesignSnapshot(checkout, analyzer.reader, pool, signal);
		} catch (error) {
			if (signal.aborted || !unread.length) throw error;
			pool = [...known, ...configPaths];
			preliminary = await capturePromptDesignSnapshot(checkout, analyzer.reader, pool, signal);
		}
		noteMarkup(rendered, preliminary, pool);
		const kept = new Set([...selection(target, pool, uiBy(rendered)), ...configPaths]);
		const first = pool.filter((f) => kept.has(f));
		const available = new Set(inventory);
		const styles = importedStyles(target, preliminary, available);
		const all = [
			...new Set([...first, ...styles, ...relativeDependencies(target, preliminary, available)]),
		];
		const snapshot =
			all.length === pool.length && all.every((f, i) => f === pool[i])
				? preliminary
				: await capturePromptDesignSnapshot(checkout, analyzer.reader, all, signal);
		const { facts } = await runDesignAnalysis(
			analyzer,
			snapshot,
			{ kind: "context", target },
			signal,
		);
		const result = formatFirstPromptFacts(target, representative, prompt, facts, snapshot, styles);
		if (!result || signal.aborted || performance.now() >= deadline) return;
		/** True when nothing changed, false when something did, undefined when it couldn't finish by `until`. */
		const recheck = async (until: number): Promise<boolean | undefined> => {
			const late = () => signal.aborted || performance.now() >= until;
			const bounded = AbortSignal.any([
				signal,
				AbortSignal.timeout(Math.max(0, Math.ceil(until - performance.now()))),
			]);
			let current: LocalSnapshot;
			try {
				current = await capturePromptDesignSnapshot(checkout, analyzer.reader, all, bounded);
			} catch {
				return bounded.aborted ? undefined : false;
			}
			if (current.fingerprint !== snapshot.fingerprint) return false;
			const paths = listLocalCheckoutPaths(checkout, analyzer.reader, until);
			if (!paths) return late() ? undefined : false;
			if (paths.length !== inventory.length || paths.some((p, i) => p !== inventory[i]))
				return false;
			const end = resolveLocalCheckout(cwd, analyzer.reader, until);
			// "unverified" also covers running out of time; "hosted-only" is a definite change.
			if (end.kind === "unverified") return late() ? undefined : false;
			if (end.kind !== "checkout") return false;
			if (
				end.checkout.worktreeId !== checkout.worktreeId ||
				end.checkout.repoSlug !== checkout.repoSlug
			)
				return false;
			return late() ? undefined : true;
		};
		const withRecall = () => (recall === undefined ? result : { ...result, recall });
		// Complete local checks independently. A hosted read that settled by the end of this check
		// needed no extra wait.
		const start = performance.now();
		if ((await recheck(deadline)) !== true) return;
		const covered = settled;
		// The final check starts by the cutoff: room to repeat the measured check (with headroom for a
		// slower second run) and still return before the deadline.
		const reserve = Math.max(RECHECK_FLOOR_MS, RECHECK_HEADROOM * (performance.now() - start));
		const cutoff = deadline - RETURN_MS - reserve;
		let recorded: { head: string; applicable: ApplicableHistory } | undefined;
		if (history && cutoff - performance.now() >= HISTORY_MIN_MS) {
			const until = Math.min(performance.now() + HISTORY_READ_MS, cutoff - REF_CHECK_MS);
			const read = readLocalHistory(checkout, analyzer.reader, target, until);
			const applicable =
				read &&
				performance.now() < until &&
				applicableHistory(read, {
					path: target,
					prompt,
					// Pointers are looked up in the selected files, the target's own text first.
					sources: new Map(
						[...snapshot.sources]
							.sort(([a], [b]) => Number(b === target) - Number(a === target))
							.map(([file, bytes]) => [file, Buffer.from(bytes).toString("utf8")]),
					),
					safe: history.safe,
				});
			// Extraction is local but synchronous: history that ran past its window is dropped.
			if (applicable && performance.now() < until) recorded = { head: read.head, applicable };
		}
		if (covered && !recorded) return withRecall();
		// Otherwise wait for the hosted read until the cutoff, less the branch check when history is
		// held. Then close the hosted window, so a late answer neither blocks the recheck nor gets attached.
		const grace = (recorded ? cutoff - REF_CHECK_MS : cutoff) - performance.now();
		if (!covered && grace > 0) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					prepared,
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, grace);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		} else if (!recorded) return result;
		const arrived = settled;
		hostedWindow.abort();
		// History stands only while the branch it was read from still points where it did.
		if (
			recorded &&
			localHistoryHead(
				checkout,
				analyzer.reader,
				Math.min(performance.now() + REF_CHECK_MS, deadline - RETURN_MS),
			) !== recorded.head
		)
			recorded = undefined;
		// A changed source, new competing target or switched checkout invalidates every cue. A recheck
		// that runs out of time proves nothing, so the local cue verified above stands on its own.
		const verdict = await recheck(deadline - RETURN_MS);
		if (verdict === false) return;
		const cue = covered || (verdict && arrived) ? withRecall() : result;
		return recorded && verdict && history
			? {
					...cue,
					text: `${cue.text}\n${recordedHistory(recorded.applicable, history.offerRecord)}`,
				}
			: cue;
	} catch {
		// A missing capability, failed capture or interrupted worker must never interrupt the user's request.
		return;
	} finally {
		hostedWindow.abort();
		signal.removeEventListener("abort", close);
	}
}
