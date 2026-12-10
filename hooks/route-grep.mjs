// @ts-check
/**
 * PreToolUse hook shipped in Pharaoh's Claude Code plugin: a Grep, or a shell
 * `grep -r` / `rg` / `git grep`, that is really a structural question about a
 * code symbol ("where is resolveWidget defined, what calls it") is refused once
 * per session with the Pharaoh tool that answers it. A repeat of the same
 * search runs, so an agent is never stuck when the repo isn't mapped or the
 * code changed since the last push.
 *
 * Text searches (strings, config, comments, non-code files) always run, and so
 * does any shell command the parser doesn't fully understand. The
 * plugin runs this file as is (no build step), with its shared preference
 * reader copied alongside it. It is plain JavaScript typed with JSDoc. Any error lets the
 * search run: a hook must never break Grep.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Credentials file under the home directory, as credentials.ts writes it (a test holds them equal). */
export const CREDENTIALS_FILE = /** @type {const} */ ([".pharaoh", "credentials.json"]);

/**
 * The fields of Claude Code's PreToolUse payload this hook reads.
 * @typedef {object} GrepHookInput
 * @property {string} [session_id] Claude Code session; redirects are remembered per session.
 * @property {string} [tool_name] Tool about to run; Grep and Bash are routed.
 * @property {string} [cwd] Directory the tool runs in; a Bash search's paths resolve against it.
 * @property {{ pattern?: string, path?: string, glob?: string, type?: string, command?: string }} [tool_input]
 *   Grep's arguments: the regex, the file or directory searched, a glob ("*.ts") or a ripgrep
 *   type ("py"); or Bash's command line.
 */

/** File extensions of the languages Pharaoh maps. */
const MAPPED_EXTENSIONS = new Set(["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py"]);
/** ripgrep `--type` names of the languages Pharaoh maps. */
const MAPPED_TYPES = new Set(["ts", "typescript", "js", "javascript", "py", "python"]);

const IDENTIFIER = "[A-Za-z_$][\\w$]*";
const DEFINITION = new RegExp(
	`^(?:export )?(?:default )?(?:async )?(?:function|class|def|interface|type|enum|const|let|var) (${IDENTIFIER})$`,
);
const BARE_IDENTIFIER = new RegExp(`^${IDENTIFIER}$`);

/**
 * The code symbol a Grep pattern searches for, or null when it's a text search.
 * Matches a bare camelCase, PascalCase or snake_case name, a definition
 * (`function foo`, `class Foo`, `def foo`) or a call (`foo(`). Plain words,
 * ALL_CAPS constants and regexes are text.
 *
 * @param {string} pattern Grep's pattern argument.
 * @returns {string | null}
 */
export function symbolSearched(pattern) {
	const normalized = pattern
		.replace(/\\b/g, "")
		.replace(/\\s[+*]?/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\s*\\?\($/, "");
	const definition = normalized.match(DEFINITION);
	if (definition) return definition[1];
	if (!BARE_IDENTIFIER.test(normalized) || normalized.length < 4) return null;
	const camel = /[a-z][A-Z]/.test(normalized);
	const snake = /^[a-z][a-z0-9]*_[a-z0-9_]*[a-z0-9]$/.test(normalized);
	return camel || snake ? normalized : null;
}

/**
 * Whether a Grep searches files of a language Pharaoh maps (or doesn't narrow by file at all).
 * @param {NonNullable<GrepHookInput["tool_input"]>} input
 * @returns {boolean}
 */
function searchesMappedCode(input) {
	if (input.type) return MAPPED_TYPES.has(input.type.toLowerCase());
	if (input.glob) {
		const braces = input.glob.match(/\.\{([^}]+)\}$/);
		const single = input.glob.match(/\.([A-Za-z0-9]+)$/);
		const extensions = braces ? braces[1].split(",") : single ? [single[1]] : [];
		return extensions.length === 0 || extensions.some((ext) => MAPPED_EXTENSIONS.has(ext.trim()));
	}
	const extension = input.path?.match(/\.([A-Za-z0-9]+)$/)?.[1];
	return extension === undefined || MAPPED_EXTENSIONS.has(extension.toLowerCase());
}

/** Commands a search may pipe into: they only trim or count its output. */
const OUTPUT_FILTERS = new Set(["head", "tail", "wc", "sort", "uniq", "cut"]);
/** Directories whose files Pharaoh doesn't map, or that hold prose and data rather than code. */
const UNMAPPED_DIRECTORY =
	/(?:^|\/)(?:node_modules|dist|build|coverage|\.git|docs|documentation|fixtures|snapshots|config|settings)(?:\/|$)/i;
/** A file glob naming only extensions: `*.ts`, `**\/*.py`, `*.{ts,tsx}`. */
const EXTENSION_GLOB = /^(?:\*\*\/)?\*\.(?:\{([A-Za-z0-9]+(?:,[A-Za-z0-9]+)*)\}|([A-Za-z0-9]+))$/;

/**
 * Options each search command takes: flags that are alone, flags that take a value,
 * and which flags make grep recursive. Anything else makes the command pass through.
 */
const SEARCH_OPTIONS = {
	grep: {
		short: "nrRliwHhsIFcoEP",
		shortValue: "eABCm",
		long: [
			"line-number",
			"recursive",
			"dereference-recursive",
			"files-with-matches",
			"ignore-case",
			"word-regexp",
			"with-filename",
			"no-filename",
			"no-messages",
			"count",
			"only-matching",
			"extended-regexp",
			"fixed-strings",
			"perl-regexp",
			"color",
		],
		longValue: ["regexp", "include", "exclude", "exclude-dir", "max-count", "color"],
	},
	rg: {
		short: "niwlSsFHcoP",
		shortValue: "eABCmgtT",
		long: [
			"line-number",
			"no-heading",
			"ignore-case",
			"word-regexp",
			"files-with-matches",
			"smart-case",
			"case-sensitive",
			"fixed-strings",
			"hidden",
			"count",
			"only-matching",
			"color",
		],
		longValue: ["regexp", "glob", "type", "type-not", "max-count", "color"],
	},
	git: {
		short: "niwlIFEPch",
		shortValue: "eABCm",
		long: [
			"line-number",
			"ignore-case",
			"word-regexp",
			"files-with-matches",
			"name-only",
			"extended-regexp",
			"fixed-strings",
			"perl-regexp",
			"count",
			"untracked",
		],
		longValue: ["max-count"],
	},
};

/** Marks an operator among shellTokens' words; a command holding it is never parsed. */
const OP = "\0";

/**
 * Split a command line into words and operators, or null on shell syntax this
 * hook doesn't read (expansions, substitutions, heredocs, newlines). Quotes are
 * removed as the shell would; `2>/dev/null` is dropped. Unquoted braces (brace
 * expansion) make the command unreadable.
 *
 * @param {string} command
 * @returns {string[] | null} Words, with each operator as `OP` + the operator ("|", "&&", ";", ...).
 */
function shellTokens(command) {
	if (command.includes(OP)) return null;
	const token =
		/[ \t]*(?:(2>\/dev\/null)(?=[ \t]|$)|(&&|\|\||[|;&<>()])|((?:'[^']*'|"(?:[^"$`\\]|\\[^"$`\\])*"|\\[^\s]|[^\s'"`$;&|<>(){}\\])+))[ \t]*/y;
	const out = [];
	while (token.lastIndex < command.length) {
		const match = token.exec(command);
		if (!match) return null;
		if (match[2]) out.push(OP + match[2]);
		else if (match[3])
			out.push(
				match[3].replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g, (_, single, double, escaped) =>
					single !== undefined ? single : double !== undefined ? double : escaped,
				),
			);
	}
	return out;
}

/**
 * Read one search command's arguments: its pattern, the paths searched and the
 * globs or ripgrep types narrowing it. Null when an option isn't one this hook
 * knows, the search isn't recursive, or it inverts or lists non-matches.
 *
 * @param {string[]} words The search command's words, starting with grep, rg or git grep.
 * @returns {{ pattern: string, paths: string[], globs: string[], types: string[] } | null}
 */
function searchArguments(words) {
	const tool = words[0] === "git" ? (words[1] === "grep" ? "git" : null) : words[0];
	if (tool !== "grep" && tool !== "rg" && tool !== "git") return null;
	const options = SEARCH_OPTIONS[tool];
	const args = words.slice(tool === "git" ? 2 : 1);
	/** @type {string[]} */
	const patterns = [];
	/** @type {string[]} */
	const positionals = [];
	/** @type {string[]} */
	const globs = [];
	/** @type {string[]} */
	const types = [];
	let recursive = tool !== "grep";
	let excludes = false;
	/** @param {string} flag @param {string} value */
	const take = (flag, value) => {
		if (flag === "e" || flag === "regexp") patterns.push(value);
		else if (flag === "include" || ((flag === "g" || flag === "glob") && !value.startsWith("!")))
			globs.push(value);
		else if (flag === "t" || flag === "type") types.push(value);
		// A search that leaves out code types or globs may search only what Pharaoh doesn't map.
		else if (flag === "T" || flag === "type-not" || flag === "g" || flag === "glob")
			excludes = true;
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") {
			positionals.push(...args.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const [name, value] = arg.slice(2).split(/=(.*)/s);
			if (value === undefined && options.long.includes(name)) {
				if (name === "recursive" || name === "dereference-recursive") recursive = true;
			} else if (options.longValue.includes(name)) {
				const given = value ?? args[++i];
				if (given === undefined) return null;
				take(name, given);
			} else return null;
		} else if (arg.startsWith("-") && arg.length > 1) {
			for (let j = 1; j < arg.length; j++) {
				const flag = arg[j];
				if (options.shortValue.includes(flag)) {
					const given = arg.slice(j + 1) || args[++i];
					if (given === undefined) return null;
					take(flag, given);
					break;
				}
				if (!options.short.includes(flag)) return null;
				if (flag === "r" || flag === "R") recursive = true;
			}
		} else positionals.push(arg);
	}
	if (patterns.length === 0 && positionals.length > 0)
		patterns.push(/** @type {string} */ (positionals.shift()));
	if (!recursive || excludes || patterns.length !== 1) return null;
	return { pattern: patterns[0], paths: positionals, globs, types };
}

/**
 * Whether a directory is inside a git checkout: a search from a home folder or
 * any other directory that isn't a repo can't be one Pharaoh mapped.
 * @param {string} directory Absolute path.
 * @returns {boolean}
 */
function insideCheckout(directory) {
	for (let dir = directory; ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) return true;
		if (dirname(dir) === dir) return false;
	}
}

/**
 * The code symbol a shell command searches the repo for, or null when the
 * command is anything else. Reads `[cd DIR &&] grep -r|rg|git grep ... [| head ...]`:
 * one recursive search whose output may only be trimmed or counted, over
 * directories or TS/JS/Python files that exist under the directory it starts
 * from, which must be in a git checkout and outside dependencies, builds and docs.
 * Every other shape runs untouched: precision over recall, since a wrong
 * refusal costs the agent a turn.
 *
 * @param {unknown} command Bash's command line.
 * @param {string | undefined} cwd Directory the command runs in.
 * @returns {string | null}
 */
export function shellSymbolSearch(command, cwd) {
	if (typeof command !== "string" || command.length > 1024 || !cwd || !isAbsolute(cwd)) return null;
	const tokens = shellTokens(command.trim());
	if (!tokens) return null;
	let base = cwd;
	if (tokens[0] === "cd") {
		const [, dir, and] = tokens.splice(0, 3);
		if (!dir || and !== `${OP}&&` || dir.startsWith("~") || dir.startsWith(OP)) return null;
		base = resolve(cwd, dir);
	}
	if (UNMAPPED_DIRECTORY.test(base) || !insideCheckout(base)) return null;
	/** @type {string[][]} */
	const stages = [[]];
	for (const token of tokens) {
		if (token === `${OP}|`) stages.push([]);
		else if (token.startsWith(OP)) return null;
		else stages[stages.length - 1].push(token);
	}
	const [search, ...filters] = stages;
	if (
		filters.some(
			([name, ...rest]) =>
				!OUTPUT_FILTERS.has(name) &&
				!(name === "grep" && rest.length > 0 && /^-[a-zA-Z]*v[a-zA-Z]*$/.test(rest[0])),
		)
	)
		return null;
	const parsed = search.length > 0 ? searchArguments(search) : null;
	if (!parsed) return null;
	const { pattern, globs, types } = parsed;
	const paths = parsed.paths.length > 0 ? parsed.paths : ["."];
	const mappedGlob = (/** @type {string} */ glob) => {
		const match = glob.match(EXTENSION_GLOB);
		return (
			!!match &&
			(match[1] ?? match[2])
				.toLowerCase()
				.split(",")
				.every((extension) => MAPPED_EXTENSIONS.has(extension))
		);
	};
	if (!globs.every(mappedGlob) || !types.every((type) => searchesMappedCode({ type }))) return null;
	for (const path of paths) {
		// git grep reads a quoted `*.ts` pathspec itself; other shells' globs never reach here unexpanded.
		if (/[*?[]/.test(path)) {
			if (search[0] !== "git" || !mappedGlob(path)) return null;
			continue;
		}
		const absolute = resolve(base, path);
		const inside = relative(base, absolute);
		if (
			inside.startsWith("..") ||
			isAbsolute(inside) ||
			UNMAPPED_DIRECTORY.test(inside) ||
			!existsSync(absolute) ||
			!searchesMappedCode({ path: absolute })
		)
			return null;
	}
	const symbol = symbolSearched(pattern);
	return symbol && symbol.length <= 80 ? symbol : null;
}

/**
 * Decide one Grep or Bash search: the reason to send the agent to Pharaoh, or
 * null to let it run. A symbol is redirected once per session, whichever tool
 * searched for it; `redirected` records it.
 *
 * @param {GrepHookInput} input Claude Code's PreToolUse payload.
 * @param {boolean} signedIn Whether the Pharaoh proxy has credentials on this machine.
 * @param {Set<string>} redirected Symbols already redirected this session (updated in place).
 * @returns {string | null}
 */
export function routeGrep(input, signedIn, redirected) {
	if (!signedIn || !input.tool_input) return null;
	let symbol = null;
	if (input.tool_name === "Grep") {
		symbol = searchesMappedCode(input.tool_input)
			? symbolSearched(input.tool_input.pattern ?? "")
			: null;
	} else if (input.tool_name === "Bash") {
		symbol = shellSymbolSearch(input.tool_input.command, input.cwd);
	}
	if (!symbol || redirected.has(symbol)) return null;
	redirected.add(symbol);
	const again = input.tool_name === "Bash" ? "this command" : "this Grep";
	return [
		`\`${symbol}\` looks like a code symbol, and Pharaoh answers that from the code graph in one call:`,
		"search_functions finds where it's defined and whether something similar exists;",
		"get_blast_radius lists what calls it and what breaks if it changes;",
		"get_unused_code says whether it's used.",
		`If you're renaming it or need every text reference (tests, mocks), or Pharaoh can't answer (repo not mapped, or the code changed since the last push), run ${again} again and it will go through.`,
	].join(" ");
}

/**
 * Match one plain Bash rg invocation with an explicit declaration or call pattern.
 * @param {unknown} command
 * @returns {{ symbol: string, tool: "search_functions" | "get_blast_radius" } | undefined}
 */
export function classifyBashGrep(command) {
	if (typeof command !== "string" || command.length > 1024 || /[\r\n]/.test(command)) return;
	const source = command.trim();
	// Only the quoting and flags needed by a simple rg search. Unrecognized
	// shell syntax falls through, including expansions, redirects and pipelines.
	const word = /(?:'([^']*)'|"([^"$`\\]*)"|([A-Za-z0-9_./:-]+))(?:[ \t]+|$)/gy;
	const args = [];
	while (word.lastIndex < source.length) {
		const match = word.exec(source);
		if (!match) return;
		args.push(match[1] ?? match[2] ?? match[3]);
	}
	if (args.shift() !== "rg") return;

	const scope = {};
	while (args[0]?.startsWith("-")) {
		const option = args.shift();
		if (option === "--") break;
		if (["-n", "--line-number", "--no-heading", "-S", "--smart-case"].includes(option ?? ""))
			continue;
		const value = args.shift();
		if (!value) return;
		if ((option === "-g" || option === "--glob") && scope.glob === undefined) scope.glob = value;
		else if ((option === "-t" || option === "--type") && scope.type === undefined)
			scope.type = value;
		else return;
	}
	const [pattern, path] = args;
	const globExtensions = scope.glob?.match(/^\*\.(?:\{([a-z]+(?:,[a-z]+)*)\}|([a-z]+))$/i);
	if (
		!pattern ||
		args.length > 2 ||
		(path &&
			(!/^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/.test(path) ||
				path.startsWith("/") ||
				path.split("/").includes(".."))) ||
		[scope.glob, path].some((value) =>
			/(?:^|[/.\-_])(?:config|settings|env|docs|documentation|fixtures|snapshots)(?:[/.\-_]|$)/i.test(
				value ?? "",
			),
		) ||
		(scope.glob &&
			(!globExtensions ||
				!(globExtensions[1] ?? globExtensions[2])
					.toLowerCase()
					.split(",")
					.every((extension) => MAPPED_EXTENSIONS.has(extension)))) ||
		!searchesMappedCode({ type: scope.type }) ||
		!searchesMappedCode({ path })
	)
		return;
	const symbol = symbolSearched(pattern);
	if (!symbol || symbol.length > 80) return;
	if (/\\?\($/.test(pattern)) return { symbol, tool: "get_blast_radius" };
	if (/^(?:(?:export|default|async) +)*(?:function|class|def|interface|type|enum)\b/.test(pattern))
		return { symbol, tool: "search_functions" };
}

/** Hook entry point: read the payload from stdin, reply with a PreToolUse deny or nothing. */
async function main() {
	try {
		/** @type {GrepHookInput} */
		const input = JSON.parse(readFileSync(0, "utf-8"));
		// Without a session there's nowhere to remember the redirect: never refuse twice.
		if (!input.session_id) return;
		// Most Bash commands aren't searches: leave before reading preferences or state.
		if (input.tool_name === "Bash" && !/\b(?:rg|grep)\b/.test(input.tool_input?.command ?? ""))
			return;
		// Only the executable hook needs preferences. The memory bundle imports
		// this file's classifier from its flat bundle and never runs this entry point.
		const { readHookPreferences } = await import("../project-memory/client-settings.mjs");
		if (readHookPreferences()["claude-code"]?.graph === false) return;
		const signedIn = existsSync(join(homedir(), ...CREDENTIALS_FILE));
		const stateDir =
			process.env.PHARAOH_ROUTE_GREP_STATE_DIR ?? join(tmpdir(), "pharaoh-route-grep");
		// One empty file per redirected symbol, created exclusively: when parallel tool calls
		// search for the same symbol, only the hook that creates the file refuses.
		const sessionDir = join(stateDir, input.session_id.replace(/[^\w-]/g, "_"));
		/** @type {Set<string>} */
		const redirected = new Set(existsSync(sessionDir) ? readdirSync(sessionDir) : []);
		const before = new Set(redirected);
		const reason = routeGrep(input, signedIn, redirected);
		const symbol = [...redirected].find((name) => !before.has(name));
		if (!reason || !symbol) return;
		mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
		writeFileSync(join(sessionDir, symbol), "", { flag: "wx", mode: 0o600 });
		process.stdout.write(
			JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				},
			}),
		);
	} catch {
		// ALLOWED-CATCH: a hook must never break Grep or Bash — on any error the command runs
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
