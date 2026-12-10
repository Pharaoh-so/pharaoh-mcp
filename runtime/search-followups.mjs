/**
 * Searches after a Pharaoh answer, counted on the device for the mission metric "code
 * searches per Pharaoh answer". Each question-tool answer opens a window for that agent; the
 * window closes at its fifth later tool call, after ten minutes, at the next user prompt or
 * at the next Pharaoh answer. Every search or read inside it is sorted into a fixed class.
 * Only the class counts, per tool, are kept, and only while runtime analytics is enrolled:
 * patterns, commands, paths and results are read here and never stored or sent. When the
 * session's state expires its counts go to the runtime spool as `search_followups` events.
 * See docs/grep-followups/PLAN.md.
 */
import { lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { shellCommands } from "./feed-dependency.source.mjs";
import {
	ensureFeedDirectory,
	ensureFeedRoot,
	feedHash,
	feedRoot,
	readFeedJSON,
	removeFeedFile,
	retryFeedLock,
	writeFeedJSON,
} from "./feed-io.mjs";
import { FEED_COUNT_MAX, RUNTIME_TOOL_NAMES, SEARCH_FOLLOWUP_FIELDS } from "./runtime-contract.mjs";
import { queueRuntimeSearchFollowups, runtimeFeedCountsTarget } from "./runtime-storage.mjs";

const DIRECTORY = "followups-v1";
/** Tool calls after an answer that still count as following it. */
const FOLLOWUP_CALLS = 5;
/** How long after an answer a search still counts as following it (the harness miss window). */
const FOLLOWUP_WINDOW_MS = 600_000;
const FIRST_SEARCH_MS = 60_000;
/** A session whose state saw no boundary for this long is over, and its counts are sent. */
const TTL_MS = 30 * 60_000;
const STATE_BYTES = 8_192;
const MAX_AGENTS = 32;
const MAX_REPORTS = 2;
const HEADLINE = new Set(["testSearch", "callerSearch", "literalSearch", "bodyRead"]);
const SEARCHERS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack"]);
const PRINTERS = new Set(["cat", "head", "tail", "nl", "sed"]);
// Code files a printer can show a body of; configs and docs are text, not code.
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py|c|cc|cpp|cxx|h|hpp|go|rs|java|kt|rb|php|swift|cs|scala)$/i;
const TEST_SCOPE = /(?:^|[/._*-])(?:tests?|specs?|__tests__|__mocks__|e2e|fixtures?)(?:[/._*-]|$)/i;
const TEST_PATTERN = /\b(?:describe|it|test)\s*\\?\(|\.(?:test|spec)\b/;
const IDENTIFIER = "[A-Za-z_$][\\w$]*";
const DEFINITION = new RegExp(
	`^(?:export )?(?:default )?(?:async )?(?:function|class|def|interface|type|enum|const|let|var) (${IDENTIFIER})$`,
);
const SYMBOL = new RegExp(`^(?:${IDENTIFIER}\\.)?(${IDENTIFIER})$`);
const ID = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * The Pharaoh question tool a native tool name calls, or null. Pharaoh's own server
 * (`mcp__pharaoh__`), a plugin's (`mcp__plugin_pharaoh_pharaoh__`) and a claude.ai
 * connector's (`mcp__<id>__`) all end in the tool's own name.
 * @param {unknown} name The native tool name.
 * @returns {string | null}
 */
function pharaohQuestionTool(name) {
	if (typeof name !== "string" || !name.startsWith("mcp__") || name.length > 200) return null;
	const tool = name.slice(name.lastIndexOf("__") + 2);
	return RUNTIME_TOOL_NAMES.includes(tool) ? tool : null;
}

/** Whether a search pattern names a code symbol: a definition, a call or a bare identifier. */
function codeSymbol(pattern) {
	const normalized = String(pattern)
		.replace(/\\b|\\</g, "")
		.replace(/\\s[+*]?/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\s*\\?\($/, "")
		.replace(/\\\./g, ".");
	if (DEFINITION.test(normalized)) return true;
	const symbol = normalized.match(SYMBOL)?.[1];
	if (!symbol || symbol.length < 4 || symbol.length > 80) return false;
	// camelCase, PascalCase or snake_case; plain words and ALL_CAPS constants are text.
	return /[a-z][A-Z]/.test(symbol) || /^[a-z][a-z0-9]*_[a-z0-9_]*[a-z0-9]$/.test(symbol);
}

/** The class of one code search from its pattern, scope and context width. */
function searchClass(pattern, scope, context) {
	if (scope.some((value) => TEST_SCOPE.test(value)) || TEST_PATTERN.test(pattern))
		return "testSearch";
	if (context >= 5) return "bodyRead";
	return codeSymbol(pattern) ? "callerSearch" : "literalSearch";
}

/** Read one grep-family command: its pattern, the paths and globs it covers, its context. */
function shellSearch(words) {
	const name = basename(words[0]);
	const args = name === "git" ? words.slice(2) : words.slice(1);
	const scope = [];
	const operands = [];
	let pattern = null;
	let context = 0;
	let recursive = name !== "grep" && name !== "egrep" && name !== "fgrep";
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--") {
			operands.push(...args.slice(index + 1));
			break;
		}
		const valued =
			/^(?:-e|--regexp|-g|--glob|--include|-t|--type|-A|-B|-C|--context|-m|--max-count|-f)$/;
		if (valued.test(arg)) {
			const value = args[++index] ?? "";
			if (arg === "-e" || arg === "--regexp") pattern ??= value;
			else if (/^(?:-[ABC]|--context)$/.test(arg)) context = Math.max(context, Number(value) || 0);
			else if (!/^(?:-m|--max-count|-f)$/.test(arg)) scope.push(value);
			continue;
		}
		const joined = /^(?:-[ABC](\d+)|--context=(\d+)|--(?:include|glob|type)=(.+))$/.exec(arg);
		if (joined) {
			if (joined[3] !== undefined) scope.push(joined[3]);
			else context = Math.max(context, Number(joined[1] ?? joined[2]));
			continue;
		}
		if (arg.startsWith("-")) {
			if (/^-[a-zA-Z]*[rR]|^--recursive$/.test(arg)) recursive = true;
			continue;
		}
		operands.push(arg);
	}
	if (pattern === null) pattern = operands.shift() ?? "";
	return { pattern, scope: [...scope, ...operands], operands, recursive, context };
}

/** The class of one simple shell command, or null when it neither searches nor prints code. */
function commandClass(words) {
	let at = 0;
	while (at < words.length && /^[A-Za-z_]\w*=/.test(words[at])) at++;
	const command = words.slice(at);
	if (!command.length) return null;
	const name = basename(command[0]);
	if (SEARCHERS.has(name) || (name === "git" && command[1] === "grep")) {
		const search = shellSearch(command);
		// Without a file operand after a pipe, grep filters another command's output.
		if (words.piped && !search.operands.length) return "notSearch";
		if (!search.recursive && !search.operands.length) return "notSearch";
		return searchClass(search.pattern, search.scope, search.context);
	}
	if (PRINTERS.has(name) && !words.piped) {
		if (name === "sed" && !command.includes("-n")) return null;
		return command.slice(1).some((arg) => !arg.startsWith("-") && CODE_FILE.test(arg))
			? "bodyRead"
			: null;
	}
	return null;
}

// When one command line holds several searches, the call counts once, as its most specific.
const PRIORITY = ["testSearch", "callerSearch", "bodyRead", "literalSearch", "notSearch"];

/**
 * Classify one native tool call that followed a Pharaoh answer. Reads the call's input only,
 * never its result, and returns a fixed class name: nothing it reads is kept.
 * @param {unknown} tool The native tool name.
 * @param {unknown} input The tool's input.
 * @returns {string | null} A search_followups class, or null for a call that is not a search.
 */
function classifyFollowup(tool, input) {
	const value = input !== null && typeof input === "object" ? input : {};
	if (tool === "Read") return "fileReads";
	if (tool === "Grep") {
		const scope = [value.path, value.glob, value.type].filter((item) => typeof item === "string");
		const context = Math.max(
			...["-A", "-B", "-C", "context"].map((key) => (Number.isFinite(value[key]) ? value[key] : 0)),
		);
		return searchClass(typeof value.pattern === "string" ? value.pattern : "", scope, context);
	}
	if (tool === "Glob")
		return typeof value.pattern === "string" && TEST_SCOPE.test(value.pattern)
			? "testSearch"
			: "notSearch";
	if (tool !== "Bash" && tool !== "exec_command") return null;
	const command = Array.isArray(value.command) ? value.command.join(" ") : value.command;
	if (typeof command !== "string" || command.length > 4000) return null;
	const commands = shellCommands(command);
	// A heredoc, script or substitution: a grep inside it is part of a program, not a search.
	if (!commands) return /\b(?:rg|grep)\b/.test(command) ? "notSearch" : null;
	const classes = commands.map(commandClass).filter(Boolean);
	return PRIORITY.find((name) => classes.includes(name)) ?? null;
}

function blankCounts() {
	return Object.fromEntries(SEARCH_FOLLOWUP_FIELDS.map((field) => [field, 0]));
}

function validCounts(value) {
	return (
		value !== null &&
		typeof value === "object" &&
		SEARCH_FOLLOWUP_FIELDS.every((field) => Number.isSafeInteger(value[field]) && value[field] >= 0)
	);
}

function loadState(path) {
	const value = readFeedJSON(path, STATE_BYTES);
	if (
		value?.version !== 1 ||
		typeof value.target !== "string" ||
		!Number.isSafeInteger(value.since) ||
		value.windows === null ||
		typeof value.windows !== "object" ||
		value.totals === null ||
		typeof value.totals !== "object" ||
		!Object.entries(value.totals).every(
			([tool, counts]) => RUNTIME_TOOL_NAMES.includes(tool) && validCounts(counts),
		)
	)
		return null;
	return value;
}

const bump = (counts, field) => {
	counts[field] = Math.min(counts[field] + 1, FEED_COUNT_MAX);
};

/** Apply one boundary to a session's state. Pure apart from the clock it is given. */
function advance(state, payload, at) {
	const event = payload.hook_event_name;
	if (event === "UserPromptSubmit") {
		state.windows = {};
		return;
	}
	if (event !== "PostToolUse" && event !== "PostToolUseFailure") return;
	const agent =
		typeof payload.agent_id === "string" && ID.test(payload.agent_id) ? payload.agent_id : "root";
	const answered = pharaohQuestionTool(payload.tool_name);
	if (answered) {
		delete state.windows[agent];
		if (event !== "PostToolUse") return;
		state.totals[answered] ??= blankCounts();
		bump(state.totals[answered], "answers");
		const agents = Object.keys(state.windows);
		if (agents.length >= MAX_AGENTS) delete state.windows[agents[0]];
		state.windows[agent] = { tool: answered, at, calls: 0, searched: false };
		return;
	}
	const window = state.windows[agent];
	if (!window || !RUNTIME_TOOL_NAMES.includes(window.tool)) return;
	if (at - window.at > FOLLOWUP_WINDOW_MS) {
		delete state.windows[agent];
		return;
	}
	window.calls++;
	state.totals[window.tool] ??= blankCounts();
	const counts = state.totals[window.tool];
	const found = classifyFollowup(payload.tool_name, payload.tool_input);
	if (found) bump(counts, found);
	if (found && HEADLINE.has(found) && !window.searched) {
		window.searched = true;
		if (at - window.at <= FIRST_SEARCH_MS) bump(counts, "firstWithin60s");
	}
	if (window.calls >= FOLLOWUP_CALLS) delete state.windows[agent];
}

/** The runtime client's options from the hook's: the same home, profile and sign-in reader. */
function runtimeOptions(options, now) {
	return {
		home: options.home,
		env: options.env,
		readOAuthCredentials: options.readOAuthCredentials,
		now,
	};
}

function sessionName(client, session) {
	return feedHash(JSON.stringify([DIRECTORY, client, session]));
}

/** Offer expired sessions' counts to the runtime spool; a busy spool keeps them for later. */
function report(base, own, options, now) {
	let reports = 0;
	let names;
	try {
		names = readdirSync(base).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
	} catch {
		return;
	}
	for (const name of names.slice(0, 64)) {
		if (reports >= MAX_REPORTS) return;
		if (name === `${own}.json`) continue;
		const path = join(base, name);
		try {
			if (lstatSync(path).mtimeMs > now - TTL_MS) continue;
			reports++;
			const state = loadState(path);
			let busy = false;
			if (state && typeof state.session === "string" && typeof state.client === "string")
				for (const [tool, counts] of Object.entries(state.totals)) {
					if (!counts.answers) continue;
					const outcome = queueRuntimeSearchFollowups(
						state.client,
						state.session,
						{ tool, ...counts },
						{ ...runtimeOptions(options, now), target: state.target, since: state.since },
					);
					if (outcome === "busy") busy = true;
					else delete state.totals[tool];
				}
			if (busy && state) writeFeedJSON(base, name, state, STATE_BYTES);
			else removeFeedFile(path);
		} catch {
			/* Removed by a sibling, or unsafe: left for a later boundary. */
		}
	}
}

/**
 * Count one native boundary toward the searches after Pharaoh answers. Keeps no state, and
 * does nothing, unless this client's runtime analytics enrollment may collect. Never throws.
 * @param {Record<string, unknown>} payload The native hook payload.
 * @param {{ client: string, home?: string, env?: NodeJS.ProcessEnv }} options The hook's client.
 * @param {number} now The current time in ms.
 * @param {() => boolean} [late] True once the hook has no time left to wait for a lock.
 */
export function recordSearchFollowup(payload, options, now, late = () => false) {
	try {
		const session = payload?.session_id;
		if (typeof session !== "string" || !ID.test(session)) return;
		const opens =
			payload.hook_event_name === "PostToolUse" && pharaohQuestionTool(payload.tool_name);
		const reports =
			payload.hook_event_name === "SessionStart" || payload.hook_event_name === "UserPromptSubmit";
		const name = sessionName(options.client, session);
		const base = join(feedRoot(options), DIRECTORY);
		// Most boundaries follow no answer: leave on a missing file before reading enrollment.
		if (!opens && !reports && !lstatSync(join(base, `${name}.json`), { throwIfNoEntry: false }))
			return;
		const target = runtimeFeedCountsTarget(options.client, runtimeOptions(options, now));
		if (!target) return;
		ensureFeedRoot(options);
		ensureFeedDirectory(base);
		if (reports) report(base, name, options, now);
		retryFeedLock(
			base,
			() => {
				const path = join(base, `${name}.json`);
				const state = loadState(path);
				if (!state && !opens) return;
				const current =
					state && state.target === target
						? state
						: {
								version: 1,
								client: options.client,
								session,
								target,
								since: now,
								windows: {},
								totals: {},
							};
				advance(current, payload, now);
				writeFeedJSON(base, `${name}.json`, current, STATE_BYTES);
			},
			`${name}.lock`,
			() => now,
			late,
		);
	} catch {
		/* Optional measurement never delays or breaks a tool call. */
	}
}

/**
 * The fields of an oversized payload that counting needs, read from its first bytes: the
 * session, event, tool and agent precede the tool's result in native payloads. Large Pharaoh
 * answers (a codebase map) still open their window this way. Input is not read: a large
 * call counts toward the window without a class.
 * @param {string} prefix The payload's first bytes, decoded.
 * @returns {Record<string, string>}
 */
export function boundaryPrefix(prefix) {
	const fields = {};
	for (const key of ["session_id", "hook_event_name", "tool_name", "agent_id"]) {
		const match = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]{1,200})"`).exec(prefix);
		if (match) fields[key] = match[1];
	}
	return fields;
}
