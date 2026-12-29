/**
 * Automatic project-memory capture. Native tool hooks keep a short per-turn log of code
 * edits and check commands on this machine. When a turn edited code and a check then
 * passed, the Stop hook asks the agent once for the decision or fix and its reason, and a
 * detached sender saves it with a procedure built only from what the hooks observed.
 * See VISION.md § Memory saves what a turn proved, without asking.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { memoryClientRoot, projectMemoryUndoSession } from "./client-settings.mjs";
import { citeRefs, safeRecap } from "./execute-turn.mjs";
import { editedPaths, madeBeforeOff, memoryOff } from "./graph-cues.mjs";
import {
	atomicWrite,
	DIAGNOSTIC_SHELL_TOOLS,
	git,
	gitRaw,
	memoryEgressDecision,
	sessionKey,
	updateLocalState,
} from "./local.mjs";
import { PilotError, requestMemory } from "./memory-api.mjs";
import {
	boundCaptureReceipt,
	captureMarker,
	captureReceipt,
	clearCaptureState,
	confirmedPair,
	keepCaptureMarker,
	PENDING,
	pendingReceipt,
	readCaptureFile,
	readHookPreferences,
	rememberCapture,
	sameCapture,
	withCaptureLocks,
} from "./preferences.mjs";
import {
	captureGuard,
	projectMemoryCaptureSession,
	readPrivateMemoryCredentials,
} from "./user-target.mjs";

// Only the local change-review runtime can add this property to a native JSON event.
export const RECOVERED_CAPTURE_START = Symbol("recovered capture start");

const TURN_TTL = 12 * 60 * 60 * 1000;
const MAX_EVENTS = 24;
const MAX_PATHS = 6;
/** Source files: an edit to one of these is a code edit. Docs, config and lockfiles are not. */
const CODE_FILE =
	/\.(?:[cm]?[jt]s|[jt]sx|py|go|rs|java|kt|kts|scala|rb|php|cs|swift|c|cc|cpp|cxx|h|hh|hpp|m|mm|ex|exs|vue|svelte|dart|lua|sh)$/i;
/** Commands that check code: test runners, type checkers, linters and builds. */
const CHECK =
	/^(?:(?:npm|pnpm|yarn|bun)(?: run)? (?:test|lint|check|typecheck|type-check|tsc|build|verify)(?::[\w:-]+)?|(?:npx|pnpm exec|pnpm dlx|yarn dlx|bunx) (?:vitest|jest|tsc|biome|eslint|mocha|playwright test)|vitest|jest|mocha|tsc|eslint|biome (?:check|lint|ci)|node node_modules\/vitest\/vitest\.mjs|node --test|deno (?:test|check|lint)|bun test|pytest|python3? -m (?:pytest|unittest|mypy)|mypy|ruff check|go (?:test|vet|build)|cargo (?:test|check|clippy|build)|make (?:test|check|lint)|mvn (?:test|verify)|(?:\.\/)?gradlew? (?:test|check)|dotnet test|(?:bundle exec )?rspec|phpunit|mix test)(?:\s|$)/;
/** Any of those by name. A command without one is left before it is parsed. */
const CHECK_WORD =
	/\b(?:test|lint|check|typecheck|type-check|tsc|build|verify|vitest|jest|mocha|biome|eslint|playwright|pytest|unittest|mypy|ruff|clippy|vet|rspec|phpunit)\b/;
const LOCAL_BIN = /^(?:\.\/)?node_modules\/\.bin\//;
const ASSIGNMENTS = /^(?:[A-Za-z_]\w*=\S*\s+)+/;
/** Credential-shaped text: known token prefixes, or a secret-named option or variable with a value. */
const SECRET_SHAPED =
	/\b(?:gh[pousr]_|github_pat_|sk-|xox[abprs]-|AKIA|ASIA|glpat-|npm_)|(?:token|secret|passw(?:or)?d|api[_-]?key|auth|credential)\w*\s*[=:]/i;

/**
 * A saved procedure leaves the machine, so it carries no secret: inline environment
 * (`FOO=bar npm test`) is dropped, and a command with a credential-shaped string or a
 * long opaque word of letters and digits is not kept.
 */
function withoutSecrets(text) {
	const bare = text.replace(ASSIGNMENTS, "");
	const opaque = bare
		.split(/[\s=:'",/]+/)
		.some((word) => word.length >= 24 && /\d/.test(word) && /[A-Za-z]/.test(word));
	return SECRET_SHAPED.test(bare) || opaque ? undefined : bare;
}

/** Steps that may run before the check in an `&&` chain: programs that cannot end the shell. */
const BEFORE_CHECK =
	/^(?:(?:npm|pnpm|yarn|bun|npx|node|git|sed|grep|rg|wc|ls|mkdir|cat|cp|touch)(?:\s|$)|echo(?: [A-Za-z=:. -]*)?$)/;
/** Steps that print no text of their own choosing, so no total can come from them. */
const QUIET =
	/^(?:(?:mkdir|cp|touch|ls|wc|sed -i|git (?:-C \S+ )?(?:add|status|fetch|switch|checkout|diff --(?:check|stat))|(?:npm|pnpm|yarn|bun) (?:ci|i|install))(?:\s[^|]*)?|echo[A-Za-z=:. -]*)$/;
/** An absolute path at the start of a word, or after `=`, a quote or a one-letter option. */
const ABSOLUTE_PATH = /(?:^|[^\w.-]|(?:^|[\s"'])-\w)\//;
/** Argument text a procedure may keep: no expansion, substitution, chaining or absolute paths. */
const SAFE_ARGS = /^[\w@.:=+,%/ "'-]*$/;
// A runner's own summary. Failures win over passes; an unknown summary proves nothing.
const RUNNER_FAILED =
	/^(?:#|ℹ) fail [1-9]|^not ok\b|\b[1-9]\d* (?:failed|failing|fail|failures?)\b|^(?:FAIL|FAILED)\b|^Failed!|\bFailures: [1-9]|test result: FAILED/m;
/** A total with at least one passing test: `0 passed; 0 failed` ran nothing. */
const RUNNER_TOTAL =
	/^(?:#|ℹ) pass [1-9]|\b[1-9]\d* (?:passed|passing|pass)\b|^Ran [1-9]\d* tests?\b[^\n]{0,80}\n\n?OK\b|^OK \([1-9]\d* tests?\b/m;
const NOTHING_RAN =
	/^(?:#|ℹ) pass 0\s*$|\b0 (?:passed|passing|pass)\b|^Ran 0 tests\b|\bno tests? (?:files? )?(?:found|ran|to run)\b/im;
/** A zero-failure total: filtering can drop lines but cannot print this one. */
const ZERO_FAILED = /^(?:#|ℹ) fail 0\s*$|\b0 (?:failed|failing|failures?|fail)\b/m;
/** A per-package line, not a total: behind `tail` an earlier FAIL can be cut off. */
const GO_PACKAGE_OK = /^ok[ \t]+\S+[ \t]+(?:\(cached\)|[\d.]+s)[ \t]*$/gm;
/**
 * Each runner's total. `whole` rules out a failure however the output was filtered: the
 * failure count is on that same line, or right beside it. `loose` prints a failure on another
 * line, so it needs the whole output. `repeats` prints one per package from a single run.
 */
const RUNNER_TOTALS = [
	{ name: /\bvitest\b/, whole: /^[ \t]*Test Files[ \t]+[1-9]\d* passed\b/gm },
	{ name: /\bjest\b/, whole: /^[ \t]*Test Suites:[ \t]+(?:\d+ skipped, )?[1-9]\d* passed\b/gm },
	{ name: /^node --test/, whole: /^(?:#|ℹ) pass [1-9]\d*[ \t]*\n(?:#|ℹ) fail 0[ \t]*$/gm },
	{ name: /\bpytest\b/, whole: /\b[1-9]\d* passed\b[^\n]{0,200} in [\d.]+s\b/g },
	{ name: /^deno test/, whole: /^ok \| [1-9]\d* passed\b[^\n]{0,200}\| 0 failed\b/gm },
	{ name: /\bunittest\b/, whole: /^Ran [1-9]\d* tests?\b[^\n]{0,80}\n\n?OK[ \t]*$/gm },
	{ name: /^phpunit/, whole: /^OK \([1-9]\d* tests?\b/gm },
	{ name: /\brspec\b/, whole: /^[ \t]*[1-9]\d* examples?, 0 failures[ \t]*$/gm },
	{ name: /\bmocha\b/, loose: /^[ \t]*[1-9]\d* passing \(/gm },
	{ name: /\bplaywright\b/, loose: /^[ \t]*[1-9]\d* passed \([\d.]+m?s\)/gm },
	{
		name: /^cargo test/,
		whole: /^test result: ok\. [1-9]\d* passed; 0 failed\b/gm,
		repeats: true,
	},
	{
		name: /^dotnet test/,
		whole: /^Passed![ \t]+- Failed:[ \t]+0, Passed:[ \t]+[1-9]/gm,
		repeats: true,
	},
	{ name: /^go test/, loose: GO_PACKAGE_OK, repeats: true },
	// Bun, whose `bun test` can also be a script, and Maven.
	{
		whole: /^[ \t]*[1-9]\d* pass[ \t]*\n(?:[ \t]*\d+ (?:skip|todo)[ \t]*\n)*[ \t]*0 fail[ \t]*$/gm,
	},
	{ whole: /\bTests run: [1-9]\d*, Failures: 0, Errors: 0, Skipped: 0[ \t]*$/gm },
];

/**
 * Whether every test run printed its own total. A named runner needs one of its own kind,
 * so another runner's can't stand in for it. A script such as `npm test` can use any total
 * left over, but two scripts can't be told apart, and nor can two runs that print several.
 */
function allReported(text, runs, filtered) {
	const scripts = runs.filter((run) => !RUNNER_TOTALS.some(({ name }) => name?.test(run))).length;
	let spare = 0;
	for (const { name, whole, loose, repeats } of RUNNER_TOTALS) {
		const pattern = whole ?? (filtered ? undefined : loose);
		const printed = (pattern && text.match(pattern)?.length) || 0;
		const named = name ? runs.filter((run) => name.test(run)).length : 0;
		if (printed < named || (repeats && named > 1)) return false;
		if (!repeats || !named) spare += printed - named;
	}
	return runs.length > 0 && (scripts === 0 || (scripts === 1 && spare > 0));
}
/** What another failed step in the same command prints. Its exit status is not reported. */
const STEP_FAILED =
	/\berror TS\d+:|\b[1-9]\d* errors?\b|\bErrors: [1-9]|ELIFECYCLE|^npm (?:ERR!|error)|command not found|\b(?:exit(?:ed)?(?: with)?(?: code| status)?|rc)[ \t]*[:=]?[ \t]*[1-9]\d*\b/im;
const NOTE = /^[ \t>*_]*Pharaoh memory[*_]*:[*_]*[ \t]*(.*)$/im;
const WHY = /^[ \t>*_]*Why[*_]*:[*_]*[ \t]*/im;
const DECISION = /^[*_]*Decision[*_]*:[*_]*\s*/i;

export function captureDirectory(root) {
	return join(root, "capture");
}

/** A folder inside this checkout, relative to it. Another checkout nested in it is not. */
function insideCheckout(root, directory) {
	try {
		const base = realpathSync(root);
		const path = relative(base, realpathSync(directory)).split("\\").join("/");
		if (path === ".." || path.startsWith("../") || isAbsolute(path)) return;
		for (let at = path; at && at !== "."; at = dirname(at))
			if (existsSync(join(base, at, ".git"))) return;
		return path;
	} catch {
		// Missing or unreadable: nothing shows where the check ran.
	}
}

/**
 * Where `cd` leads, when that is inside this checkout. A client can report the folder a
 * command ended in as the one it started in, so a move already made is not made twice.
 */
function enter(root, prefix, path) {
	const inside = insideCheckout(root, resolve(root, prefix, path));
	if (inside !== undefined || isAbsolute(path)) return inside;
	return `/${prefix}`.endsWith(`/${path}`)
		? insideCheckout(root, resolve(root, prefix))
		: undefined;
}

/**
 * The check a shell command ran, safe to keep, or undefined. In an `&&` chain a later
 * step runs only after the check exits 0, so the chain's status is the check's; `;`,
 * `||` and background jobs break that and are refused. So is a step before the check that
 * could end the shell or comment the check out. `others` says that another step could have
 * printed a total too: other test runs (`runs`), or something that can't be told apart.
 */
export function checkCommand(command, prefix = "", root = undefined) {
	if (typeof command !== "string" || command.length > 400) return;
	const chain = command.trim().replace(/\s*\d?>&\d/g, "");
	if (/[\r\n;`$]|\|\||(?<!&)&(?!&)/.test(chain)) return;
	const literal = (text) =>
		SAFE_ARGS.test(text) && [`"`, "'"].every((quote) => text.split(quote).length % 2);
	let directory = prefix;
	let found;
	let unknown = false;
	let runs = 0;
	let unclear = false;
	for (const step of chain.split(/\s*&&\s*/)) {
		const cd = /^cd (["']?)(\/?[\w@.+-]+(?:\/[\w@.+-]+)*)\/?\1$/.exec(step);
		if (cd && !cd[2].split("/").includes("..")) {
			const absolute = cd[2].startsWith("/");
			if (absolute && !root) return;
			if (root) directory = enter(root, directory, cd[2]);
			else directory = directory ? `${directory}/${cd[2]}` : cd[2];
			if (directory === undefined) return;
			continue;
		}
		if (/^cd\b/.test(step)) return;
		// A pipe hides the check's exit status, so only the runner's own summary can prove a
		// pass. `tail` and `cat` keep the end whole; `head` and `grep` can drop the failures,
		// so behind them only a visible zero-failure total counts. `grep -v` proves nothing.
		const pipe = /^([^|]+?)\s*\|\s*(tail|cat|head|grep|egrep)\b(?!.*\s-v\b).*$/.exec(step);
		const raw = pipe ? pipe[1] : step;
		const text = withoutSecrets(raw);
		const name = CHECK.exec((text ?? raw.replace(ASSIGNMENTS, "")).replace(LOCAL_BIN, ""))?.[0];
		if (!name) {
			unknown ||= !text || !literal(text) || !BEFORE_CHECK.test(text);
			unclear ||= !QUIET.test(step);
			continue;
		}
		const kept = text && (directory ? `cd ${directory} && ${text}` : text);
		if (
			!text ||
			unknown ||
			!literal(text) ||
			text.split(/\s+/).some((word) => RUNS_NOTHING.test(word)) ||
			ABSOLUTE_PATH.test(text) ||
			text.length > 120 ||
			!withoutSecrets(kept)
		)
			return;
		const total = !NO_TOTAL.test(name);
		if (total) runs++;
		// The last check in the chain ran last.
		found = {
			total,
			command: kept,
			piped: Boolean(pipe),
			...(pipe && !["tail", "cat"].includes(pipe[2]) && { narrowed: true }),
		};
	}
	if (!found) return;
	const { total, ...check } = found;
	if (unclear || (!total && runs)) return { ...check, others: "unclear" };
	return runs > 1 ? { ...check, others: "runs" } : check;
}

/**
 * The commands a shell would start, in order, `$(…)` and subshells included. Comments,
 * quoted text and heredoc bodies are not commands. This only reads: it never runs, expands
 * or keeps anything. Undefined when the text does not parse.
 */
function shellCommands(source) {
	const commands = [];
	const heredocs = [];
	let scopes = 0;
	let at = 0;
	let background = false;
	let defines = false;

	function until(end) {
		const close = source.indexOf(end, at);
		if (close < 0) throw new Error("Unterminated shell text.");
		const text = source.slice(at, close);
		at = close + end.length;
		return text;
	}
	/** After `$`: a nested command, arithmetic, or a variable kept by name. */
	function dollar(before, scope) {
		if (source.startsWith("((", at)) {
			until("))");
			return "$";
		}
		if (source[at] === "(") {
			at++;
			read(")", before, scope);
			return "$";
		}
		if (source[at] !== "{") return "$";
		at++;
		const name = until("}");
		return /^\w+$/.test(name) ? `\${${name}}` : "$";
	}
	function doubleQuoted(before, scope) {
		let text = "";
		for (;;) {
			const char = source[at++];
			if (char === undefined) throw new Error("Unterminated shell text.");
			if (char === '"') return text;
			if (char === "\\") text += source[at++] ?? "";
			else if (char === "$") text += dollar(before, scope);
			else if (char === "`") read("`", before, scope);
			else text += char;
		}
	}
	function skipHeredocs() {
		for (const { end, tabs } of heredocs.splice(0)) {
			for (;;) {
				if (at >= source.length) throw new Error("Unterminated shell text.");
				const next = source.indexOf("\n", at);
				const line = source.slice(at, next < 0 ? source.length : next);
				at = next < 0 ? source.length : next + 1;
				if ((tabs ? line.replace(/^\t+/, "") : line) === end) break;
			}
		}
	}
	function read(close, joined, outer = []) {
		// A subshell can change folder without moving the shell around it.
		const scope = [scopes++, ...outer];
		let before = joined;
		let words = [];
		let writes = [];
		let word;
		let redirect;
		const endWord = () => {
			if (word === undefined) return;
			if (redirect === ">") writes.push(word);
			else if (redirect?.startsWith("<<")) heredocs.push({ end: word, tabs: redirect === "<<-" });
			else if (!redirect) words.push(word);
			word = redirect = undefined;
		};
		const endCommand = (separator) => {
			endWord();
			if (words.length || writes.length) commands.push({ words, writes, before, scope });
			words = [];
			writes = [];
			// Everything nested after `||` may not run.
			before = close && joined === "||" ? joined : separator;
		};
		while (at < source.length) {
			const char = source[at++];
			if (char === close) {
				endCommand(";");
				return;
			}
			if (char === "\\") {
				const next = source[at++];
				if (next !== "\n") word = (word ?? "") + (next ?? "");
			} else if (char === "'") word = (word ?? "") + until("'");
			else if (char === '"') word = (word ?? "") + doubleQuoted(before, scope);
			else if (char === "$") word = (word ?? "") + dollar(before, scope);
			else if (char === "`") {
				word ??= "";
				read("`", before, scope);
			} else if (char === " " || char === "\t" || char === "\r") endWord();
			else if (char === "#" && word === undefined) {
				const next = source.indexOf("\n", at);
				at = next < 0 ? source.length : next;
			} else if (char === "\n") {
				endCommand(";");
				skipHeredocs();
			} else if (char === "<" || char === ">") {
				if (/^\d+$/.test(word ?? "")) word = undefined;
				endWord();
				if (source[at] === "(") {
					at++;
					read(")", before, scope);
					words.push("$");
				} else {
					const kind = /^(?:<<|<-?|[>|&])?/.exec(source.slice(at))[0];
					at += kind.length;
					redirect = char === ">" ? ">" : kind === "<" || kind === "<-" ? `<${kind}` : "<";
				}
			} else if (char === "&") {
				if (source[at] === ">") {
					endWord();
					at += source[at + 1] === ">" ? 2 : 1;
					redirect = ">";
				} else if (source[at] === "&") {
					at++;
					endCommand("&&");
				} else {
					background = true;
					endCommand(";");
				}
			} else if (char === "|") {
				const either = source[at] === "|";
				if (either || source[at] === "&") at++;
				endCommand(either ? "||" : "|");
			} else if (char === ";") endCommand(";");
			else if (char === "(") {
				if (word?.endsWith("=")) until(")");
				else {
					if (word !== undefined || words.length) defines = true;
					read(")", before, scope);
				}
			} else if (char === ")") endCommand(";");
			else word = (word ?? "") + char;
		}
		if (close) throw new Error("Unterminated shell text.");
		endCommand(";");
	}
	try {
		read(undefined, ";");
	} catch {
		return;
	}
	return heredocs.length ? undefined : { commands, background, defines };
}

const KEYWORD = /^(?:if|then|elif|else|fi|while|until|do|done|time|[!{}])$/;
const WRAPPER = /^(?:g?timeout|nice|nohup|env|command|exec|caffeinate|stdbuf)$/;
const SCRIPT = /^(?:test|lint|check|typecheck|type-check|build|verify)(?::[\w:-]+)?$/;
/** Checks that print no test total, so a total beside one came from something else. */
const NO_TOTAL = /\b(?:lint|tsc|type-?check|build|vet|mypy|eslint|biome|clippy|ruff)\b/;
/** Runner options that only list or explain. */
const RUNS_NOTHING = /^(?:--version|--help|-h|--collect-only|--listTests|--list)$/;
const REWRITES = /^(?:--(?:write|fix|update)\b.*|-u)$/;
/** Commands that leave source files alone, so what the runner tested is still what is there. */
const READS_ONLY =
	/^(?:echo|printf|tail|head|cat|e?grep|rg|wc|sort|uniq|cut|tr|awk|sed|jq|ls|pwd|date|sleep|wait|true|false|exit|cd|test|\[\[?|diff|kill|for|set|export|mkdir|rm|tee|git (?:status|diff|log|show|rev-parse|branch|add|commit|push|fetch))(?:\s|$)/;
/** Text that could pass for a runner's total once printed. */
const PRINTS_TOTAL = /^(?=.*[\d%]).*(?:\bpass|\bok\b|\bexamples?\b|\btests? run\b)/is;
const FILTER = /^(?:tail|head|e?grep|rg|sed|awk|cut)$/;

/** The check one command starts, under its wrappers, package manager and path. */
function startedCheck(words) {
	let rest = [...words];
	while (rest.length && (KEYWORD.test(rest[0]) || /^[A-Za-z_]\w*\+?=/.test(rest[0]))) rest.shift();
	const first = rest[0] ?? "";
	while (WRAPPER.test(rest[0] ?? "")) {
		if (rest.shift() === "command" && /^-[vV]/.test(rest[0] ?? "")) return { first };
		while (/^(?:-|[\d.]+[smhd]?$|[A-Za-z_]\w*=)/.test(rest[0] ?? "")) rest.shift();
	}
	if (/^(?:uv|poetry|pipenv) run$/.test(rest.slice(0, 2).join(" "))) rest = rest.slice(2);
	if (rest.length) rest[0] = rest[0].replace(/^.*\/\.?bin\/|^\$\{?\w*\}?\//, "");
	const options = [];
	const folderOption = /^(?:-C|--dir|--prefix|--root|--rootDir|--cwd)(?:=(.*))?$/;
	for (const [index, word] of rest.entries()) {
		const option = folderOption.exec(word);
		if (option) options.push(option[1] ?? rest[index + 1] ?? "$");
	}
	if (/^(?:npm|pnpm|yarn|bun|npx|bunx|pnpx)$/.test(rest[0] ?? "")) {
		const manager = rest.shift();
		while (/^(?:-|(?:run|exec|dlx|x)$)/.test(rest[0] ?? "")) {
			const option = rest.shift();
			const takesValue = /^(?:-C|--dir|--prefix|--filter|-F|--workspace|-w)$/.test(option);
			if (takesValue && !SCRIPT.test(rest[0] ?? "")) rest.shift();
		}
		if (!manager.endsWith("x") && SCRIPT.test(rest[0] ?? "")) rest.unshift(manager);
	} else if (/^(?:node|tsx)$/.test(rest[0] ?? "")) {
		const script = rest.findIndex((word) => /\bnode_modules\/(?:vitest|jest|mocha)\//.test(word));
		if (rest.includes("--test")) rest = ["node", "--test", ...rest.slice(1)];
		else if (script > 0)
			rest = [/node_modules\/(\w+)/.exec(rest[script])[1], ...rest.slice(script + 1)];
	}
	const text = rest.join(" ");
	const check = (CHECK.exec(text) ?? CHECK.exec(`npx ${text}`))?.[0].trim();
	const idle = rest[1] === "list" || rest.some((word) => RUNS_NOTHING.test(word));
	return { first, check, options, idle, text: words.slice(words.indexOf(first)).join(" ") };
}

/**
 * Whether a command too free-form to save still started a known check where the shell would
 * run it: the test runs its output must account for (none: it can only show a failure),
 * and whether that output was filtered. Nothing here is saved.
 */
export function observedRunner(command, prefix = "", root = undefined) {
	if (typeof command !== "string" || !CHECK_WORD.test(command)) return;
	const shell = shellCommands(command);
	if (!shell) return { tests: [], filtered: true };
	const known = new Map();
	const expand = (word) =>
		word.replace(
			/\$(?:\{(\w+)\}|(\w+))/g,
			(text, braced, bare) => known.get(braced ?? bare) ?? text,
		);
	const literal = (path) => !/[$~]/.test(path);
	const folders = new Map([[0, prefix]]);
	let folder;
	const here = (path) =>
		!root || (folder !== undefined && literal(path) && enter(root, folder, path) !== undefined);
	let checked = false;
	const tests = [];
	let filtered = false;
	let provable = !shell.background && !shell.defines;
	let changedAfter = false;
	let ended = false;
	let skipped = false;
	const blocks = [];
	for (const { words: raw, writes, before, scope } of shell.commands) {
		folder = folders.get(scope.find((id) => folders.has(id)));
		const words = raw.map(expand);
		const assigned = words.length === 1 && /^(\w+)=([^$]*)$/.exec(words[0]);
		if (assigned) known.set(assigned[1], assigned[2]);
		const { first, check, options, idle, text } = startedCheck(words);
		const condition = words[0] === "if" && !blocks.some(Boolean);
		for (const word of words) {
			if (/^(?:if|for|while|until|case|select)$/.test(word)) blocks.push(true);
			else if (word === "{") blocks.push(before === "||");
			else if (/^(?:fi|done|esac|\})$/.test(word)) blocks.pop();
			else if (!KEYWORD.test(word)) break;
		}
		// A branch may not run, and a loop may run once per item: one total can't account for it.
		const uncertain = blocks.some(Boolean) && !condition;
		skipped &&= before === "&&";
		if (check) {
			checked = true;
			if (words.some((word) => REWRITES.test(word))) changedAfter = true;
			else if (!NO_TOTAL.test(check) && !idle) {
				tests.push(check);
				changedAfter = false;
				if (ended || skipped || uncertain || before === "||") provable = false;
				if (!here(".") || !options.every(here)) provable = false;
			}
		} else if (/^(?:bash|sh|zsh|eval|xargs)$/.test(first) && CHECK_WORD.test(text)) {
			checked = true;
			provable = false;
		} else if (first === "cd" || first === "pushd") {
			// Where the shell went decides which code the runner saw.
			const path = words[words.indexOf(first) + 1] ?? "~";
			if (!literal(path) || (folder === undefined && !isAbsolute(path))) folder = undefined;
			else if (root) folder = enter(root, folder ?? "", path);
			folders.set(scope[0], folder);
		} else if (first) {
			const source = words.some((word) => CODE_FILE.test(word));
			const inPlace = words.some((word) => /^(?:-[a-zA-Z]*i|--in-place)/.test(word));
			const deletesFolder =
				first === "rm" &&
				words.some((word) => /^(?:-[a-zA-Z]*[rR]|--recursive$)/.test(word)) &&
				words
					.slice(words.indexOf(first) + 1)
					.some((word) => !/^(?:-|(?:\/private)?\/tmp\/)/.test(word));
			if (
				!READS_ONLY.test(text) ||
				(first === "sed" && inPlace) ||
				deletesFolder ||
				(/^(?:rm|tee)$/.test(first) && source)
			)
				changedAfter = true;
			if (FILTER.test(first)) filtered = true;
			if (/^(?:echo|printf)$/.test(first) && PRINTS_TOTAL.test(text)) provable = false;
		}
		if (writes.some((path) => CODE_FILE.test(expand(path)))) changedAfter = true;
		// Nothing after these runs: at the top level at all, elsewhere in the same `&&` chain.
		if (/^(?:exit|return|false)$/.test(first) || (first === "exec" && text !== "exec")) {
			skipped = true;
			if (first !== "false" && scope.length === 1 && before === ";" && first === words[0])
				ended = true;
		}
	}
	if (!checked) return;
	return { tests: provable && !changedAfter ? tests : [], filtered };
}

function outputText(response) {
	const text =
		typeof response === "string"
			? response
			: response && typeof response === "object"
				? [response.stdout, response.stderr, response.output]
						.filter((part) => typeof part === "string")
						.join("\n")
				: "";
	return stripVTControlCharacters(text);
}

/** What the event itself settles, before any output is read. */
function eventStatus(input) {
	if (input.hook_event_name === "PostToolUseFailure") return { status: "fail" };
	const response = input.tool_response;
	// A background command reports before it has finished.
	if (input.tool_input?.run_in_background === true || response?.backgroundTaskId)
		return { status: "unknown" };
	if (response?.interrupted === true || response?.isError === true) return { status: "fail" };
}

/**
 * Pass, fail or unknown for one observed check. Claude Code runs PostToolUse only when a
 * command exits 0 and PostToolUseFailure otherwise; Codex reports neither, so there and
 * behind a pipe only the runner's own summary counts.
 */
export function checkStatus(input, client, piped, narrowed = false) {
	const settled = eventStatus(input);
	if (settled) return settled;
	const text = outputText(input.tool_response).slice(-8192);
	if (RUNNER_FAILED.test(text)) return { status: "fail" };
	const total = RUNNER_TOTAL.test(text);
	const packages = text.match(GO_PACKAGE_OK) !== null;
	if (!total && !packages && NOTHING_RAN.test(text)) return { status: "unknown" };
	if (client === "claude-code" && !piped) return { status: "pass", evidence: "exit" };
	if (narrowed)
		return total && ZERO_FAILED.test(text)
			? { status: "pass", evidence: "summary" }
			: { status: "unknown" };
	if (total || (!piped && packages)) return { status: "pass", evidence: "summary" };
	return { status: "unknown" };
}

/**
 * The same for a command that cannot be read as one check. Its exit status proves nothing,
 * so every test run it started must show a total that rules out a failure.
 */
function runnerStatus(input, runner) {
	if (!runner) return { status: "unknown" };
	const settled = eventStatus(input);
	if (settled) return settled;
	const text = outputText(input.tool_response);
	if (RUNNER_FAILED.test(text) || STEP_FAILED.test(text)) return { status: "fail" };
	return allReported(text, runner.tests, runner.filtered)
		? { status: "pass", evidence: "summary" }
		: { status: "unknown" };
}

/** The check a command ran, when it is safe to save, and what its result was. */
function commandResult(input, client, command, prefix, root) {
	const check = checkCommand(command, prefix, root);
	if (!check) return runnerStatus(input, observedRunner(command, prefix, root));
	const exitHidden = check.piped || client !== "claude-code";
	// Without an exit status, a total proves this check only if no other step could print it.
	const { status, evidence } =
		exitHidden && check.others
			? runnerStatus(
					input,
					check.others === "runs" ? observedRunner(command, prefix, root) : { tests: [] },
				)
			: checkStatus(input, client, check.piped, check.narrowed);
	return { check: check.command, status, evidence };
}

function turnId(input) {
	const id = input.turn_id ?? input.prompt_id;
	return typeof id === "string" && id.length <= 256 ? id : undefined;
}

function sameOwner(state, { target, memorySession, installRoot }) {
	return (
		memorySession &&
		state?.memorySession === memorySession &&
		Number.isFinite(state.expires) &&
		state.root === target.root &&
		state.repo === target.repo &&
		state.installRoot === installRoot
	);
}

// A cold Claude bind can commit its review baseline and then lose its reply. Keep
// one separate, expiring entry per conversation, swept with the other turn files.
function bindName(input, { client, installRoot, target }) {
	return stateName(JSON.stringify(["bind", client, installRoot, target.root, target.repo]), input);
}

const NONCE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function reserveCapture(input, options) {
	const { directory, target, memorySession, installRoot } = options;
	const { completion_turn_id: native, retry_token: retry } = input;
	const name = bindName(input, options);
	if (
		!name ||
		!memorySession ||
		input.previous_review_turn !== null ||
		![native, retry].every((id) => typeof id === "string" && NONCE.test(id))
	)
		return;
	const startedAt = Date.now();
	updateLocalState(directory, name, (prior) => {
		if (prior?.retry === retry) return;
		return {
			state: {
				root: target.root,
				repo: target.repo,
				memorySession,
				installRoot,
				native,
				retry,
				startedAt,
				expires: startedAt + TURN_TTL,
			},
		};
	});
}

function recoveredStart(input, options, now) {
	const start = options.bound ? now : input[RECOVERED_CAPTURE_START];
	if (input.turn_id || !Number.isFinite(start) || start > now || now - start >= TURN_TTL) return;
	return updateLocalState(
		options.directory,
		bindName(input, options),
		(marker) => {
			if (
				!sameOwner(marker, options) ||
				!Number.isFinite(marker.startedAt) ||
				marker.expires !== marker.startedAt + TURN_TTL ||
				marker.startedAt > now ||
				marker.expires <= now ||
				!NONCE.test(marker.native) ||
				!NONCE.test(marker.retry)
			)
				return;
			const matched = options.bound
				? marker.native === input.completion_turn_id && marker.retry === input.retry_token
				: options.rebind(marker.native, marker.retry)?.reviewTurn === input.prompt_id;
			return {
				state: { retry: marker.retry, expires: marker.expires },
				context: matched ? Math.max(start, marker.startedAt) : undefined,
			};
		},
		now,
	);
}

/**
 * Source files the worktree changed after `since` by any means, including a shell edit
 * (sed, a script) no edit hook sees. Git decides what changed; the modification time
 * decides whether this turn changed it.
 */
function worktreeEdits(root, since, until) {
	let status;
	try {
		status = gitRaw(root, 262_144, "status", "--porcelain=v1", "-z", "--untracked-files=all");
	} catch {
		return null;
	}
	const paths = [];
	for (const entry of status.split("\0")) {
		if (!/^[ MADRCU?]{2} /.test(entry) || paths.length >= MAX_PATHS) continue;
		const path = entry.slice(3);
		if (!CODE_FILE.test(path)) continue;
		try {
			const { mtimeMs } = statSync(join(root, path));
			if (mtimeMs > since && mtimeMs <= until) paths.push(path);
		} catch {
			// Deleted since: nothing to cite.
		}
	}
	return paths;
}

/** The events since the last scan, with any edit the worktree shows that no hook reported. */
function withWorktreeEdits(state, entry, now) {
	const paths = worktreeEdits(state.root, state.scannedAt ?? state.startedAt ?? now, now);
	// Unreadable at Stop, the worktree may hold an edit after the last check: unproven.
	// At a check it only hides which files changed.
	const seen = paths ?? (entry ? [] : null);
	const events =
		seen === null
			? [...state.events, { edit: [] }]
			: seen.length
				? [...state.events, { edit: seen }]
				: state.events;
	return { events: entry ? [...events, entry] : events, scannedAt: now };
}

function freshState({ target, memorySession, installRoot }, turn, startedAt) {
	return {
		turn,
		memorySession,
		installRoot,
		repo: target.repo,
		root: target.root,
		events: [],
		startedAt,
		scannedAt: startedAt,
		expires: startedAt + TURN_TTL,
	};
}

/** At a prompt, open the turn's log so a later check can see what the turn changed. */
export function beginTurn(input, options) {
	const { client, directory, memorySession, now = Date.now() } = options;
	const name = stateName(client, input);
	const turn = turnId(input);
	if (!name || !turn || !memorySession) return;
	updateLocalState(
		directory,
		name,
		(previous) => {
			if (previous?.turn === turn && previous.expires > now) return;
			const start = options.rebind || options.bound ? recoveredStart(input, options, now) : now;
			if (start !== undefined) return { state: freshState(options, turn, start) };
		},
		now,
	);
}

function stateName(client, input) {
	const key = sessionKey(client, input.session_id);
	return key && `turn-${key}.json`;
}

/**
 * Log one code edit or check command for the turn. The first check that proves the turn
 * returns the ask as agent context; Stop asks only if the ask missed the final reply.
 */
export function recordToolEvent(input, options) {
	const { client, target, directory, memorySession, binding, now = Date.now() } = options;
	const name = stateName(client, input);
	const turn = turnId(input);
	if (!name || !turn || !memorySession) return;
	let entry;
	let canAsk = false;
	if (DIAGNOSTIC_SHELL_TOOLS.has(input.tool_name)) {
		let prefix = "";
		try {
			prefix = relative(target.root, realpathSync(input.cwd ?? target.root))
				.split("\\")
				.join("/");
		} catch {
			return;
		}
		if (prefix.startsWith("..") || isAbsolute(prefix)) return;
		const command = input.tool_input?.command ?? input.tool_input?.cmd;
		const { check, status, evidence } = commandResult(input, client, command, prefix, target.root);
		// An unread command that settles nothing leaves the earlier result standing.
		if (!check && status === "unknown") return;
		entry = {
			type: "check",
			...(check && { check }),
			status,
			...(evidence && { evidence }),
		};
		// Ask only where the answer could be saved: a sign-in, outside a fenced conversation.
		canAsk =
			status === "pass" &&
			memoryEgressDecision(binding, "capture", { home: options.home }) === "normal";
	} else {
		const paths = editedPaths(input, client, target.root, true)
			.map((path) => path.split("\\").join("/"))
			.filter((path) => CODE_FILE.test(path));
		if (!paths.length) return;
		entry = { edit: paths.slice(0, MAX_PATHS) };
	}
	return updateLocalState(
		directory,
		name,
		(previous) => {
			const fresh =
				!previous ||
				previous.turn !== turn ||
				previous.expires <= now ||
				!Object.hasOwn(previous, "memorySession");
			// A turn ID alone cannot prove which sign-in saw earlier shell edits.
			const state = fresh ? freshState(options, turn, now) : previous;
			if (!sameOwner(state, options)) return;
			// A check also looks at the worktree, for edits made without an edit tool.
			const scanned = isCheck(entry) ? withWorktreeEdits(state, entry, now) : null;
			const events = (scanned?.events ?? [...state.events, entry]).slice(-MAX_EVENTS);
			const proof = canAsk && !state.cued && !state.asked && turnProof(events);
			return {
				state: {
					...state,
					events,
					...(scanned && { scannedAt: scanned.scannedAt }),
					...(proof && { cued: true }),
				},
				...(proof && { context: askAgent(proof, target.repo, false) }),
			};
		},
		now,
	);
}

/** Logs written before check events had a type always name their command. */
const isCheck = (event) => event.type === "check" || Boolean(event.check);

/**
 * The proof a turn needs: code edits, then a check that passed after the last of them. Its
 * command is there only when one of the passes since the last failure is safe to save.
 */
export function turnProof(events) {
	const lastEdit = events.findLastIndex((event) => event.edit);
	if (lastEdit < 0) return;
	const checks = events.slice(lastEdit + 1).filter(isCheck);
	if (checks.at(-1)?.status !== "pass") return;
	const passes = checks.slice(checks.findLastIndex((event) => event.status !== "pass") + 1);
	const final = passes.findLast((event) => event.check) ?? passes.at(-1);
	const paths = [...new Set(events.flatMap((event) => event.edit ?? []))].slice(0, MAX_PATHS);
	return { paths, check: final.check, evidence: final.evidence };
}

/** Defer the optional memory summary until review finishes; it must never add a second Stop block. */
export function deferCaptureForReview(input, options) {
	const { client, target, directory, memorySession, binding, now = Date.now() } = options;
	if (
		!memorySession ||
		memoryEgressDecision(binding, "capture", { home: options.home }) !== "normal"
	)
		return;
	const name = stateName(client, input);
	const turn = turnId(input);
	if (!name || !turn) return;
	const needsPrompt = updateLocalState(
		directory,
		name,
		(state) => {
			if (!sameOwner(state, options) || state.turn !== turn || state.expires <= now) return;
			return {
				state: { ...state, asked: true, deferred: true },
				context: !state.cued && !state.asked,
			};
		},
		now,
	);
	if (!needsPrompt) return;
	return `After review and all tools finish, include the optional memory summary for ${target.repo}. ${memoryNoteInstruction()}`;
}

function memoryNoteInstruction() {
	return [
		'Pharaoh memory: <the decision or fix, naming the function or file, in one sentence; start a decision with "Decision:">',
		"Why: <its reason: the root cause or constraint behind it, specific enough to act on later; not just that a test failed>",
		'If nothing here is worth remembering, write "Pharaoh memory: none". No code, secrets or personal details.',
	].join("\n");
}

function askAgent(proof, repo, atStop) {
	return [
		`Pharaoh project memory: this turn changed ${proof.paths.join(", ")} and ${proof.check ? `\`${proof.check}\`` : "a test run"} then passed. ${atStop ? "End your reply" : "When you finish, end your final reply"} with these two lines so later work in ${repo} remembers it:`,
		memoryNoteInstruction(),
		"Run no tools for this.",
	].join("\n");
}

function clip(text, limit) {
	const flat = text.replace(/\s+/g, " ").trim();
	if (flat.length <= limit) return flat;
	const cut = flat.slice(0, limit - 1);
	return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit / 2))}…`;
}

/** The agent's note from its final message: kind, summary and reason, or nothing. */
export function parseNote(message) {
	if (typeof message !== "string") return;
	const note = NOTE.exec(message);
	if (!note) return;
	const rest = message.slice(note.index + note[0].length);
	const why = WHY.exec(rest);
	if (!why) return;
	const rawSummary = note[1].replace(/[*_]+$/, "");
	const rawDetail = rest.slice(why.index + why[0].length).split(/\n\s*\n/)[0];
	// The safety rules read line starts (code, transcript lines), so they see the text as
	// written, before it is flattened onto one line.
	if (!safeRecap(rawSummary) || !safeRecap(rawDetail)) return;
	const decision = DECISION.exec(rawSummary);
	const summary = clip(rawSummary.slice(decision?.[0].length), 500);
	const detail = clip(rawDetail, 1000);
	if (!summary || !detail || /^none\b/i.test(summary)) return;
	return { summary, detail, kind: decision ? "decision" : "lesson" };
}

/** What a proven turn saves: the agent's note and, when its command is safe to keep, the procedure. */
export function captureRecords(note, proof, client, now = Date.now()) {
	const day = new Date(now).toISOString().slice(0, 10);
	const evidence =
		proof.evidence === "exit" ? "exited 0" : "reported passing tests and no failures";
	const refs = proof.paths.map((path) => ({ path }));
	const files = proof.paths.map((path) => basename(path)).join(", ");
	return [
		{
			kind: note.kind,
			provenance: "agent_reported",
			summary: note.summary,
			detail: note.detail,
			verification: clip(
				`${proof.check ? `\`${proof.check}\`` : "The test runner"} ${evidence} after the change (${day}).`,
				300,
			),
			refs,
		},
		proof.check && {
			kind: "observation",
			summary: clip(`To check a change to ${files}, run \`${proof.check}\`.`, 500),
			detail: clip(
				`Observed by the Pharaoh hook in ${client === "codex" ? "Codex" : "Claude Code"} on ${day}: after editing ${proof.paths.join(", ")}, \`${proof.check}\` ${evidence}.`,
				1000,
			),
			verification: clip(`The hook saw \`${proof.check}\` ${evidence}.`, 300),
			recallWhen: ["verifying a change", "which check to run"],
			refs,
		},
	].filter(
		(record) =>
			record &&
			Object.values(record).every((value) => typeof value !== "string" || safeRecap(value)),
	);
}

function launchSender(path) {
	spawn(
		process.execPath,
		[join(dirname(fileURLToPath(import.meta.url)), "diagnostics-sender.mjs"), "--capture", path],
		{ detached: true, stdio: "ignore" },
	).unref();
}

export const UNDO_COMMAND = "npx @pharaoh-so/mcp --undo-memory";
export const OFF_COMMAND = "npx @pharaoh-so/mcp --disable-memory-capture";

function captureHome(directory) {
	return dirname(dirname(dirname(directory)));
}

/**
 * At Stop: ask once when the turn proved a change, then save the agent's answer. Returns
 * the hook output, or nothing. Never blocks twice for one turn.
 */
export function stopDecision(input, options) {
	const home = captureHome(options.directory);
	if (captureDirectory(memoryClientRoot(home)) !== options.directory) return;
	const { client, memorySession, binding } = options;
	return withCaptureLocks(
		home,
		() => {
			const active = readPrivateMemoryCredentials(home);
			// Like turning automatic saving off here: what wasn't sent yet is deleted.
			if (memoryOff(active, home)) return clearCaptureState(home, false);
			const choice = readHookPreferences(home)[client];
			if (
				choice?.capture === false ||
				choice?.memory === false ||
				memoryEgressDecision(binding, "capture", { home }) !== "normal" ||
				projectMemoryCaptureSession(active) !== memorySession
			)
				return;
			return finishTurn(input, options);
		},
		150,
	); // The foreground hook cannot wait out a full credential renewal.
}

function finishTurn(input, options) {
	const {
		client,
		target,
		directory,
		memorySession,
		binding,
		now = Date.now(),
		launch = launchSender,
		verifiedCheck,
	} = options;
	const name = stateName(client, input);
	const turn = turnId(input);
	if (!name || !turn || !memorySession) return;
	let save;
	const output = updateLocalState(
		directory,
		name,
		(state) => {
			if (!sameOwner(state, options) || state.turn !== turn || state.expires <= now) return;
			// An edit after the last check, by any means, leaves the turn unproven.
			let events = withWorktreeEdits(state, null, now).events;
			// Only the local review verifier can supply this after revalidating the final tree.
			if (
				verifiedCheck &&
				state.deferred === true &&
				Array.isArray(verifiedCheck.paths) &&
				verifiedCheck.paths.length &&
				verifiedCheck.paths.length <= MAX_PATHS &&
				verifiedCheck.paths.every((path) => typeof path === "string") &&
				typeof verifiedCheck.check === "string" &&
				typeof verifiedCheck.evidence === "string"
			) {
				events = [
					...events,
					{ edit: verifiedCheck.paths },
					{
						type: "check",
						check: verifiedCheck.check,
						status: "pass",
						evidence: verifiedCheck.evidence,
					},
				];
			}
			const proof = turnProof(events);
			if (!proof) return { state: { ...state, events: [] } };
			const message = input.last_assistant_message;
			const note = parseNote(message);
			if (!note) {
				// Ask at Stop only when the reply has no note at all, and only once.
				const answered = typeof message === "string" && NOTE.test(message);
				if (answered || state.asked || input.stop_hook_active === true)
					return { state: { ...state, events: [], asked: true } };
				return {
					state: { ...state, asked: true },
					context: { decision: "block", reason: askAgent(proof, target.repo, true) },
				};
			}
			save = {
				client,
				repo: target.repo,
				root: target.root,
				binding,
				memorySession,
				createdAt: now,
				records: captureRecords(note, proof, client, now).map((record) => ({
					...record,
					operationId: randomUUID(),
				})),
			};
			return {
				state: { ...state, events: [], asked: true, deferred: false },
				context: {
					systemMessage: `Pharaoh is saving this to project memory for ${target.repo}: ${note.summary} Undo: ${UNDO_COMMAND}. Stop automatic saving: ${OFF_COMMAND}.`,
				},
			};
		},
		now,
	);
	if (save?.records.length) {
		const path = join(directory, `pending-${randomUUID()}.json`);
		atomicWrite(path, JSON.stringify(save));
		launch(path);
	}
	retryPendingCaptures(directory, { now, launch });
	return output;
}

/** Refusals that can pass later: a stale sign-in and the rate limit. */
const RETRYABLE = [401, 429];
const TURN_FILE = /^turn-[a-f0-9]{64}\.json$/;
const PENDING_TTL = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const CLAIM_MS = 60_000;

/** Start the sender again for saves a throttled or interrupted send left behind. */
export function retryPendingCaptures(directory, { now = Date.now(), launch = launchSender } = {}) {
	let names = [];
	try {
		names = readdirSync(directory);
	} catch {
		return;
	}
	// A turn log lives at most 12 hours.
	for (const name of names.filter((entry) => TURN_FILE.test(entry)).slice(0, 20)) {
		if (!(readCaptureFile(join(directory, name))?.expires > now))
			rmSync(join(directory, name), { force: true });
	}
	for (const name of names
		.filter((name) => name.startsWith("marker-") && PENDING.test(name.slice(7)))
		.slice(0, 20)) {
		if (!captureMarker(directory, name.slice(7))) rmSync(join(directory, name), { force: true });
	}
	names = names.filter((name) => PENDING.test(name));
	const undo = captureReceipt(directory, "undo.json");
	for (const name of names.slice(0, 3)) {
		try {
			const pending = readCaptureFile(join(directory, name));
			if (!pending || (undo && sameCapture(undo, pendingReceipt(name, pending)))) continue;
			// A fresh save is still with its first sender; retry after the backoff.
			const due = pending.retryAt ?? (pending.createdAt ?? 0) + 30_000;
			if (due <= now && !busy(pending, now)) launch(join(directory, name));
		} catch {
			// Another sender may have finished it.
		}
	}
}

const terminal = (error) => error?.rejected && !RETRYABLE.includes(error.status);

function busy(data, now) {
	return data.claimedUntil > now || (data.inFlight && data.confirmUntil > now);
}

// Selection is durable even if Undo exited before unlinking the queue. Under both locks,
// retire only the exact save it selected. A matching marker can still receive a late answer.
function retireSelected(directory, name, data, undo = captureReceipt(directory, "undo.json")) {
	if (!undo || !sameCapture(undo, pendingReceipt(name, data))) return false;
	rmSync(join(directory, name), { force: true });
	return true;
}

// A terminal refusal stores just the operation ID. Older releases also wrote successes
// without a version: replay those pinned operations to obtain the missing Undo pair.
function settled(done, operationId) {
	const entry = done?.find((item) => item.operationId === operationId);
	return entry && (!Object.hasOwn(entry, "id") || confirmedPair(entry));
}

/** Claim first, prepare references without locks, then persist the exact replay before dispatch. */
export async function sendCapture(path, { request = requestMemory, credentials, now } = {}) {
	const directory = dirname(path);
	const name = basename(path);
	const home = captureHome(directory);
	if (!PENDING.test(name) || captureDirectory(memoryClientRoot(home)) !== directory) return;
	const clock = () => now ?? Date.now();
	const locked = (work) => withCaptureLocks(home, work);
	const current = () => readPrivateMemoryCredentials(home);
	const retired = (data, active) =>
		projectMemoryCaptureSession(active) !== data.memorySession ||
		madeBeforeOff(data.createdAt, home);
	const claim = randomUUID();
	// A successor, changed pin, or cancellation invalidates this sender after any await.
	let snapshot;
	const checkpoint = (data) => {
		const next = JSON.stringify(data);
		atomicWrite(path, next);
		snapshot = next;
	};
	const pending = locked(() => {
		const data = readCaptureFile(path);
		const time = clock();
		if (!data || retireSelected(directory, name, data) || busy(data, time) || data.retryAt > time)
			return;
		const active = current();
		const ownerSession = projectMemoryUndoSession(active);
		if (
			!data.memorySession ||
			!ownerSession ||
			(data.ownerSession && data.ownerSession !== ownerSession) ||
			!pendingReceipt(name, data) ||
			time - data.createdAt > PENDING_TTL ||
			data.attempts >= MAX_ATTEMPTS
		)
			return rmSync(path, { force: true });
		if (retired(data, active)) {
			if (data.ownerSession === ownerSession)
				rememberCapture(directory, pendingReceipt(name, data));
			return rmSync(path, { force: true });
		}
		const claimed = {
			...data,
			ownerSession,
			claim,
			claimedUntil: time + CLAIM_MS,
			inFlight: undefined,
			confirmUntil: undefined,
		};
		checkpoint(claimed);
		return claimed;
	});
	if (!pending) return;
	const { memorySession, ownerSession, repo, client, root, binding } = pending;
	const owned = (confirming) => {
		const data = readCaptureFile(path);
		if (!data || JSON.stringify(data) !== snapshot || retireSelected(directory, name, data)) return;
		const until =
			confirming && data.inFlight === confirming ? data.confirmUntil : data.claimedUntil;
		if (!(until > clock())) return;
		const active = current();
		if (projectMemoryUndoSession(active) !== ownerSession || clock() - data.createdAt > PENDING_TTL)
			return rmSync(path, { force: true });
		if (!confirming && retired(data, active)) {
			rememberCapture(directory, pendingReceipt(name, data));
			return rmSync(path, { force: true });
		}
		return data;
	};
	const complete = (data) => {
		rememberCapture(directory, pendingReceipt(name, data));
		rmSync(path, { force: true });
	};
	if (!pending.gitRev) {
		const gitRev = git(root, "rev-parse", "HEAD");
		if (!/^[a-f0-9]{40}$/i.test(gitRev))
			return locked(() => {
				const data = owned();
				if (data) complete(data);
			});
		const records = [];
		for (const { refs, ...record } of pending.records)
			records.push({
				...record,
				refs: refs?.length ? await citeRefs(root, gitRev, refs) : undefined,
			});
		if (
			!locked(() => {
				if (!owned()) return false;
				Object.assign(pending, { gitRev, records });
				checkpoint(pending);
				return true;
			})
		)
			return;
	}
	const guard = captureGuard({ root, repo, client, memorySession, home, automatic: true });
	for (const record of pending.records) {
		const { operationId } = record;
		if (settled(pending.done, operationId)) continue;
		const dispatch = (creds) => {
			const data = owned();
			if (!data || (data.inFlight && data.inFlight !== operationId))
				throw new PilotError("This sender no longer owns the save.", true);
			guard(creds);
			if (memoryEgressDecision(binding, "capture", { home }) !== "normal")
				throw new PilotError("Project memory capture is paused.", true);
			// The 12s request and any lock wait can outlast the original claim.
			// This separate window permits acknowledgement of this operation only.
			if (!data.inFlight)
				checkpoint({ ...data, inFlight: operationId, confirmUntil: clock() + CLAIM_MS });
		};
		let pair;
		let refused = false;
		try {
			// An injected transport may not implement requestMemory's pre-dispatch callback.
			if (request !== requestMemory) locked(() => dispatch(readPrivateMemoryCredentials(home)));
			const result = await request(
				"capture",
				{ repo, ...record, gitRev: pending.gitRev, client },
				{ ...(credentials && { credentials }), client, binding, home, guard: dispatch },
			);
			pair = confirmedPair(result?.record);
		} catch (error) {
			refused = terminal(error);
		}
		const more = locked(() => {
			const data = owned(operationId);
			if (!data) {
				// Off and direct Undo discard content. The original claim may still confirm its one save.
				const marker = captureMarker(directory, name);
				if (marker?.claim !== claim || marker.inFlight !== operationId) return;
				if (
					pair &&
					projectMemoryUndoSession(current()) === ownerSession &&
					marker.ownerSession === ownerSession &&
					sameCapture(marker, pendingReceipt(name, pending))
				)
					rememberCapture(directory, { ...pendingReceipt(name, pending), records: [pair] });
				rmSync(join(directory, `marker-${name}`), { force: true });
				return;
			}
			delete data.inFlight;
			delete data.confirmUntil;
			if (!pair && !refused) {
				const attempts = (data.attempts ?? 0) + 1;
				if (attempts >= MAX_ATTEMPTS) return complete(data);
				checkpoint({ ...data, attempts, retryAt: clock() + 30_000 * attempts, claimedUntil: 0 });
				return;
			}
			data.done ??= [];
			const previous = data.done.findIndex((item) => item.operationId === operationId);
			data.done[previous < 0 ? data.done.length : previous] = { operationId, ...pair };
			if (data.records.every((item) => settled(data.done, item.operationId))) return complete(data);
			checkpoint(data);
			return data.claimedUntil > clock();
		});
		if (!more) return;
	}
	locked(() => {
		const data = owned();
		if (data) complete(data);
	});
}

/** Select once before any request. A retry belongs to this sign-in, independently of newer saves. */
function selectUndo(directory, credentials) {
	const ownerSession = projectMemoryUndoSession(credentials);
	if (!ownerSession) return;
	const session = projectMemoryCaptureSession(credentials);
	const retry = captureReceipt(directory, "undo.json");
	if (retry && retry.ownerSession === ownerSession) {
		retireSelected(
			directory,
			retry.pending,
			readCaptureFile(join(directory, retry.pending)),
			retry,
		);
		if (sameCapture(retry, captureMarker(directory, retry.pending)))
			throw new PilotError("This save is still in flight. Retry undo.");
		if (!retry.records.length) {
			rmSync(join(directory, "undo.json"), { force: true });
			return;
		}
		return { receipt: retry, undone: 0 };
	}

	const last = boundCaptureReceipt(directory, credentials);
	let latest = last;
	let queued;
	for (const name of existsSync(directory) ? readdirSync(directory) : []) {
		const pending = PENDING.test(name);
		if (!pending && !(name.startsWith("marker-") && PENDING.test(name.slice(7)))) continue;
		const data = pending && readCaptureFile(join(directory, name));
		const receipt = pending
			? pendingReceipt(
					name,
					data,
					data?.ownerSession ??
						(session && data?.memorySession === session ? ownerSession : undefined),
				)
			: captureMarker(directory, name.slice(7));
		if (receipt?.ownerSession !== ownerSession || (latest && latest.at >= receipt.at)) continue;
		latest = receipt;
		queued = data;
	}
	if (!latest) return;
	const { repo, at } = latest;
	const receipt = {
		repo,
		at,
		records: latest.records ?? [],
		pending: latest.pending,
		memorySession: latest.memorySession,
		ownerSession,
	};
	const marker = queued
		? keepCaptureMarker(directory, receipt, queued)
		: captureMarker(directory, receipt.pending);
	const waiting = sameCapture(marker, receipt);
	if (waiting || receipt.records.length) {
		const retryPath = join(directory, "undo.json");
		if (latest === last) {
			renameSync(join(directory, "last.json"), retryPath);
		} else atomicWrite(retryPath, JSON.stringify(receipt));
	}
	if (queued) rmSync(join(directory, receipt.pending), { force: true });
	if (waiting) throw new PilotError("This save is still in flight. Retry undo.");
	return { receipt, undone: queued ? queued.records.length - (queued.done?.length ?? 0) : 0 };
}

export async function undoLastCapture({ request = requestMemory, home = homedir(), helper } = {}) {
	const directory = captureDirectory(memoryClientRoot(home));
	const locked = (work) => withCaptureLocks(home, work);
	const selected = locked(() => selectUndo(directory, readPrivateMemoryCredentials(home)));
	if (!selected) return { undone: 0, repo: undefined };
	const { receipt } = selected;
	let { undone } = selected;
	const { repo, records } = receipt;
	const path = join(directory, "undo.json");
	const guard = () => {
		const saved = captureReceipt(directory, "undo.json");
		if (
			projectMemoryUndoSession(readPrivateMemoryCredentials(home)) !== receipt.ownerSession ||
			saved?.ownerSession !== receipt.ownerSession ||
			!sameCapture(saved, receipt) ||
			JSON.stringify(saved.records) !== JSON.stringify(records)
		)
			throw new PilotError("The sign-in or selected save changed. Retry undo.");
	};
	while (records.length) {
		try {
			if (request !== requestMemory) locked(guard);
			const result = await request(
				"forget",
				{ repo, ...records[0] },
				{ binding: null, home, helper, guard },
			);
			if (result?.forgotten) undone += 1;
		} catch (error) {
			// A terminal refusal means the record is already gone or no longer ours to undo.
			if (!terminal(error)) throw error;
		}
		locked(() => {
			guard();
			records.shift();
			if (records.length) atomicWrite(path, JSON.stringify(receipt));
			else rmSync(path, { force: true });
		});
	}
	return { undone, repo };
}
