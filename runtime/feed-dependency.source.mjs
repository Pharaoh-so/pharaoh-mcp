/**
 * Recipient-only dependency notices, bundled into the native hook only.
 *
 * An agent (a helper, or the lead that started them) that verifiably read a file in this
 * checkout learns, at a later boundary of its own, that the file changed on disk. Nobody else
 * is told. The writer is never asserted. A change the agent may have made itself stays quiet,
 * unless the file is exactly what a sibling's verified save left there.
 * See docs/parallel-agent-feed/PROGRESS.md for the design and its evidence gates.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveFeedCheckout } from "./feed-identity.mjs";
import {
	ensureFeedDirectory,
	ensureFeedRoot,
	feedHash,
	feedRoot,
	privateFeedPath,
	readFeedJSON,
	removeFeedFile,
	retryFeedLock,
	writeFeedJSON,
} from "./feed-io.mjs";
import { FEED_COUNT_MAX, FEED_WORKERS_MAX } from "./runtime-contract.mjs";
import { runtimeTargetId } from "./runtime-scope.mjs";
import { queueRuntimeFeedCounts, runtimeFeedCountsTarget } from "./runtime-storage.mjs";

/** The lead's reserved recipient: no agent id can hold an "@". */
export const LEAD = "@lead";
const DIRECTORY = "dependency-v1";
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const TTL = 30 * 60_000;
// A worker seen this recently in the same root and checkout counts as a live sibling.
const LIVE_MS = 10 * 60_000;
// A worker's own background shell can write at any time; its windows stay ambiguous.
const BACKGROUND_MS = 10 * 60_000;
// A claim older than this outlived its hook: its handoff is unknown and never replayed.
const CLAIM_STALE_MS = 2_000;
const FILE_BYTES = 65_536;
const STATE_BYTES = 24_576;
const MAX_BASELINES = 32;
const MAX_PENDING = 8;
const MAX_DELIVERED = 16;
const MAX_BLOCKED = 4;
const MAX_MARKS = 64;
// One unconsumed mark already makes the next window ambiguous; more only bound a race.
const MARKS_PER_RECIPIENT = 8;
const MAX_SEEN = 32;
// An agent's own latest verified saves, and how many siblings' are read to recognise one.
const MAX_SAVES = 8;
const MAX_SAVERS = 8;
const MAX_NOTICE_BYTES = 200;
// File reads per boundary: two ordinary checks, more to pin down an ambiguous window.
const CHECKS = 2;
const AMBIGUOUS_CHECKS = 4;
// Expired roots reported per prune; the rest wait for a later prune, so a hook stays fast.
const MAX_REPORTS = 2;
const COUNTERS = Object.freeze([
	"boundaries",
	"ambiguousBoundaries",
	"gapMarks",
	"backgroundShells",
	"reads",
	"readsUncorroborated",
	"readsIneligible",
	"ownWrites",
	"ownWritesQuarantined",
	"fileChecks",
	"deltas",
	"deltasBeforeEdit",
	"blocked",
	"quarantined",
	"reverted",
	"cancelledByReread",
	"noSibling",
	"budgetMissed",
	"claims",
	"released",
	"handoffs",
	"handoffsUnknown",
	"shadowHandoffs",
	"delayBoundaries",
	"delayMs",
	"followupReads",
	"followupEdits",
	"shadowFollowupReads",
	"shadowFollowupEdits",
]);

/**
 * On by default for Claude Code (Dan, 2026-12-04), once its hooks are registered (the hook
 * command sets PHARAOH_DEPENDENCY_HOOKS=1): an install whose hooks predate them would miss
 * failed calls and report a worker's own failed write as someone else's change. A saved
 * choice (dependency-<client>.json: "deliver", "shadow" or "off") wins over the default; the
 * PHARAOH_NATIVE_DEPENDENCY_FEED variable ("1", "shadow" or "0") wins over both, per session.
 * Codex stays off unless chosen: none of its reads qualify yet.
 */
export function dependencyFeedMode(client, options = {}) {
	if (process.platform === "win32" || (client !== "codex" && client !== "claude-code")) return null;
	const value = options.dependencyFeed ?? process.env.PHARAOH_NATIVE_DEPENDENCY_FEED;
	if (value === "1") return "deliver";
	if (value === "shadow") return "shadow";
	if (value !== undefined && value !== null) return null;
	const path = join(feedRoot({ home: options.home }), `dependency-${client}.json`);
	const choice = readFeedJSON(path, 256);
	if (choice?.version === 1 && ["deliver", "shadow", "off"].includes(choice.mode))
		return choice.mode === "off" ? null : choice.mode;
	if (choice !== null) return null;
	try {
		lstatSync(path);
		return null; // present but unreadable or malformed: off
	} catch (error) {
		if (error.code !== "ENOENT") return null;
	}
	// Rollback lever for default-on: return null here. Keep the hook command and its parsing.
	return client === "claude-code" && options.dependencyHooks === true ? "deliver" : null;
}

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const failed = (response) =>
	record(response) &&
	(response.isError === true || response.is_error === true || response.success === false);
const safePath = (path) =>
	typeof path === "string" &&
	path.length > 0 &&
	path.length <= 240 &&
	!/[\p{Cc}\p{Bidi_Control}\u2028\u2029"`\\]/u.test(path) &&
	path.split("/").every((part) => part && part !== "." && part !== ".." && part !== ".git");

/**
 * A canonical absolute path in this checkout, as a checkout-relative reference. A file in
 * a nested repository or worktree belongs to that checkout, not this one.
 */
function checkoutFile(checkout, absolute) {
	if (typeof absolute !== "string" || !isAbsolute(absolute) || absolute.length > 4096) return null;
	const candidate = relative(checkout, absolute);
	if (!candidate || isAbsolute(candidate)) return null;
	const path = candidate.split(sep).join("/");
	if (!safePath(path)) return null;
	try {
		return realpathSync(absolute) === absolute &&
			lstatSync(absolute).isFile() &&
			resolveFeedCheckout(dirname(absolute)) === checkout
			? path
			: null;
	} catch {
		return null;
	}
}

// Claude Code tools the feed hook sees (its PostToolUse matcher) that never write files.
// TaskStop is heard but stays ambiguous: a stopped background process can write as it exits.
const QUIET_TOOLS = new Set(["Grep", "Glob", "ToolSearch", "SendMessage"]);
// Pharaoh tools that write files (setup and update install hooks and skills).
const PHARAOH_WRITERS = new Set(["mcp__pharaoh__pharaoh_setup", "mcp__pharaoh__pharaoh_update"]);
const READ_COMMANDS = new Set([
	"basename",
	"cat",
	"cd",
	"cmp",
	"column",
	"comm",
	"cut",
	"date",
	"df",
	"diff",
	"dirname",
	"du",
	"echo",
	"egrep",
	"false",
	"fgrep",
	"find",
	"git",
	"grep",
	"head",
	"jq",
	"ls",
	"nl",
	"printf",
	"pwd",
	"readlink",
	"realpath",
	"rg",
	"sed",
	"sort",
	"stat",
	"tail",
	"test",
	"tr",
	"tree",
	"true",
	"wc",
	"which",
]);
// Git subcommands that never touch working-tree files.
const GIT_READS = new Set([
	"blame",
	"branch",
	"cat-file",
	"describe",
	"diff",
	"fetch",
	"grep",
	"log",
	"ls-files",
	"ls-tree",
	"merge-base",
	"reflog",
	"remote",
	"rev-parse",
	"shortlog",
	"show",
	"status",
	"tag",
]);
const NULL_SINKS = new Set(["/dev/null", "&1", "&2"]);

/**
 * Split a shell command into simple commands, refusing anything that could write a file:
 * output redirection other than to /dev/null, substitution, background jobs or heredocs.
 * Returns null when the command is not plainly composed of quoted words and operators.
 * A command that reads the previous one's output through a single pipe carries `piped: true`.
 */
export function shellCommands(command) {
	if (typeof command !== "string" || command.length > 4000) return null;
	const commands = [[]];
	let word = null;
	let quote = null;
	const finish = () => {
		if (word !== null) commands[commands.length - 1].push(word);
		word = null;
	};
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (quote === "'") {
			if (char === "'") quote = null;
			else word += char;
			continue;
		}
		if (char === "`" || (char === "$" && command[index + 1] === "(")) return null;
		if (quote === '"') {
			if (char === '"') quote = null;
			else if (char === "\\" && index + 1 < command.length) word += command[++index];
			else word += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			word ??= "";
			continue;
		}
		if (char === "\\") {
			if (command[index + 1] === "\n") index++;
			else if (index + 1 < command.length) word = (word ?? "") + command[++index];
			continue;
		}
		if (char === "#" && word === null) {
			while (index + 1 < command.length && command[index + 1] !== "\n") index++;
			continue;
		}
		if (char === " " || char === "\t") {
			finish();
			continue;
		}
		if (char === "\n" || char === ";" || char === "|" || char === "&") {
			finish();
			if (char === "&" && command[index + 1] === ">") {
				const target = /^&>\s*([^\s;&|<>()]+)/.exec(command.slice(index));
				if (!target || target[1] !== "/dev/null") return null;
				index += target[0].length - 1;
				continue;
			}
			if (char === "&" && command[index + 1] !== "&" && command[index - 1] !== ">") return null;
			const piped = char === "|" && command[index + 1] !== "|";
			if ((char === "|" || char === "&") && command[index + 1] === char) index++;
			commands.push(piped ? Object.assign([], { piped: true }) : []);
			continue;
		}
		if (char === ">" || char === "<") {
			if (command[index + 1] === "(") return null;
			if (char === "<") {
				if (command[index + 1] === "<") return null;
				finish();
				const target = /^<\s*([^\s;&|<>()]+)/.exec(command.slice(index));
				if (!target) return null;
				index += target[0].length - 1;
				continue;
			}
			// A file-descriptor digit directly before ">" belongs to the redirection.
			if (word !== null && /^\d$/.test(word)) word = null;
			else finish();
			const target = /^>>?\s*(&[12]|[^\s;&|<>()]+)/.exec(command.slice(index));
			if (!target || !NULL_SINKS.has(target[1])) return null;
			index += target[0].length - 1;
			continue;
		}
		word = (word ?? "") + char;
	}
	if (quote) return null;
	finish();
	return commands.filter((words) => words.length);
}

function readOnlyCommand(words) {
	const [name, ...args] = words;
	if (!READ_COMMANDS.has(name)) return false;
	const has = (pattern) => args.some((arg) => pattern.test(arg));
	switch (name) {
		case "git": {
			const at = args.findIndex((arg, index) => !arg.startsWith("-") && args[index - 1] !== "-C");
			return (
				at >= 0 &&
				GIT_READS.has(args[at]) &&
				!has(/^(?:-c|--config-env|--exec-path|--output|-O|--open-files-in-pager|--ext-diff)/)
			);
		}
		case "sed":
			return (
				args.includes("-n") &&
				!has(/^(?:-i|-I|--in-place|-e|-f|--expression|--file)/) &&
				args.filter((arg) => !arg.startsWith("-")).length >= 1 &&
				/^(?:\d+|\$)(?:,(?:\d+|\$))?p$/.test(args.find((arg) => !arg.startsWith("-")))
			);
		case "find":
			return !has(/^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/);
		// Short flags combine ("-ro"), so any cluster holding "o" names an output file.
		case "sort":
		case "tree":
			return !has(/^(?:-[A-Za-z]*o|--output)/);
		case "rg":
			return !has(/^--pre/);
		default:
			return true;
	}
}

/** Whether a shell command is plainly read-only for the working tree. Unknown means ambiguous. */
export function readOnlyShell(command) {
	const commands = shellCommands(command);
	return Boolean(commands?.length) && commands.every(readOnlyCommand);
}

const SHELL_READERS = /^(?:cat|head|sed)$/;
/** A plain single-file shell read: its file argument and the first line it prints. */
function shellReadTarget(words) {
	const [name, ...args] = words;
	if (!SHELL_READERS.test(name ?? "")) return null;
	if (name === "cat")
		return args.length === 1 || (args.length === 2 && args[0] === "-n")
			? { file: args.at(-1), start: 1 }
			: null;
	if (name === "head") {
		const file = args.at(-1);
		const flags = args.slice(0, -1).join(" ");
		return /^(?:|-n \d+|-n\d+|-\d+)$/.test(flags) ? { file, start: 1 } : null;
	}
	const range = args.length === 3 && args[0] === "-n" && /^(\d+)(?:,(?:\d+|\$))?p$/.exec(args[1]);
	return range ? { file: args[2], start: Number(range[1]) } : null;
}

/** A Claude shell read (`cat`, `head`, `sed -n`) of one checkout file, with its printed text. */
function shellRead(payload, checkout) {
	const response = payload.tool_response;
	if (!record(response) || typeof response.stdout !== "string" || response.interrupted !== false)
		return null;
	const commands = shellCommands(payload.tool_input?.command);
	if (!commands?.length || commands.length > 2) return null;
	const cd = commands.length === 2 ? commands[0] : null;
	// Only `cd DIR && read` runs the read in DIR; `||`, `;` or `|` may not.
	const chained = /^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|"']+)\s*&&[^;&|]*$/;
	if (cd && (cd[0] !== "cd" || cd.length !== 2 || !chained.test(payload.tool_input.command)))
		return null;
	const target = shellReadTarget(commands.at(-1));
	if (!target?.file || target.file.startsWith("-") || typeof payload.cwd !== "string") return null;
	const directory = cd ? resolve(payload.cwd, cd[1]) : payload.cwd;
	const path = checkoutFile(checkout, resolve(directory, target.file));
	return path ? { kind: "read", path, content: response.stdout, startLine: target.start } : null;
}

const INTEREST_READERS = new Set(["cat", "head", "tail", "sed", "nl"]);
/**
 * Checkout files a plainly read-only Claude shell command prints (cat, head, tail, sed -n,
 * nl), so share notes and save notices about them reach this worker as after a typed Read.
 * Looser than shellRead (several files and commands, no output check) because it only routes
 * notes and never becomes a dependency baseline. A `cd` leaves the files' directory unknown.
 * @param {unknown} command - The Bash tool's command
 * @param {unknown} cwd - The boundary's working directory
 * @param {string} checkout - The canonical checkout root
 * @returns {string[]} Up to 20 checkout-relative paths
 */
export function shellReadPaths(command, cwd, checkout) {
	const commands = shellCommands(command);
	if (
		!commands?.length ||
		typeof cwd !== "string" ||
		!isAbsolute(cwd) ||
		!commands.every(readOnlyCommand) ||
		commands.some(([name]) => name === "cd")
	)
		return [];
	const paths = new Set();
	for (const [name, ...args] of commands) {
		if (!INTEREST_READERS.has(name)) continue;
		const operands = [];
		for (let index = 0; index < args.length; index++) {
			// head and tail take a count after -n or -c; sed's first operand is its script.
			if (/^-[nc]$/.test(args[index]) && name !== "sed" && name !== "cat") index++;
			else if (!args[index].startsWith("-")) operands.push(args[index]);
		}
		for (const operand of name === "sed" ? operands.slice(1) : operands) {
			const path = paths.size < 20 && checkoutFile(checkout, resolve(cwd, operand));
			if (path) paths.add(path);
		}
	}
	return [...paths];
}

/** Claude's verified own Write or Edit: path, preimage and expected postimage. */
function ownWrite(payload, checkout) {
	const response = payload.tool_response;
	const input = payload.tool_input;
	if (
		!record(response) ||
		!record(input) ||
		failed(response) ||
		response.userModified !== false ||
		!Array.isArray(response.structuredPatch) ||
		input.file_path !== response.filePath
	)
		return null;
	let pre;
	let post;
	if (payload.tool_name === "Write") {
		if (typeof input.content !== "string" || input.content !== response.content) return null;
		if (response.type === "create" && response.originalFile === null) pre = null;
		else if (response.type === "update" && typeof response.originalFile === "string")
			pre = response.originalFile;
		else return null;
		post = input.content;
	} else {
		const { originalFile, oldString, newString, replaceAll } = response;
		if (
			typeof originalFile !== "string" ||
			typeof oldString !== "string" ||
			!oldString ||
			typeof newString !== "string" ||
			input.old_string !== oldString ||
			input.new_string !== newString ||
			typeof replaceAll !== "boolean" ||
			(input.replace_all ?? false) !== replaceAll
		)
			return null;
		pre = originalFile;
		const at = originalFile.indexOf(oldString);
		post =
			at < 0
				? null
				: replaceAll
					? originalFile.split(oldString).join(newString)
					: originalFile.slice(0, at) + newString + originalFile.slice(at + oldString.length);
	}
	const path = checkoutFile(checkout, response.filePath);
	return path ? { kind: "write", path, pre, post } : null;
}

/**
 * Classify one native boundary from its payload alone, with no feed state.
 * read: a corroborable Claude Read; write: a verified own Write/Edit; quiet: cannot
 * write files; ambiguous: may have written anything (shell, unknown or unverified tools).
 */
export function dependencyCandidate(payload, client, checkout) {
	const candidate = classifyBoundary(payload, client, checkout);
	const id = payload?.tool_use_id;
	if (candidate && typeof id === "string" && /^[\w.:-]{1,128}$/.test(id)) candidate.toolUseId = id;
	return candidate;
}
function classifyBoundary(payload, client, checkout) {
	if (!record(payload)) return null;
	if (payload.hook_event_name === "SubagentStart") return { kind: "quiet" };
	if (payload.hook_event_name !== "PostToolUse" || typeof payload.tool_name !== "string")
		return null;
	const tool = payload.tool_name;
	const input = record(payload.tool_input) ? payload.tool_input : {};
	if (tool === "Bash" || tool === "exec_command") {
		const background = input.run_in_background === true;
		const read = client === "claude-code" && !background && shellRead(payload, checkout);
		if (read) return read;
		return !background && readOnlyShell(input.command)
			? { kind: "quiet" }
			: { kind: "ambiguous", ...(background && { background }) };
	}
	if (client === "claude-code" && tool === "Read") {
		const file = payload.tool_response?.file;
		if (
			failed(payload.tool_response) ||
			payload.tool_response?.type !== "text" ||
			!record(file) ||
			typeof file.content !== "string" ||
			input.file_path !== file.filePath
		)
			return { kind: "quiet" };
		const path = checkoutFile(checkout, file.filePath);
		return path
			? {
					kind: "read",
					path,
					content: file.content,
					startLine: file.startLine,
					numLines: file.numLines,
				}
			: { kind: "quiet" };
	}
	if (client === "claude-code" && (tool === "Write" || tool === "Edit"))
		return ownWrite(payload, checkout) ?? { kind: "ambiguous" };
	if (QUIET_TOOLS.has(tool)) return { kind: "quiet" };
	if (tool.startsWith("mcp__pharaoh__") && !PHARAOH_WRITERS.has(tool)) return { kind: "quiet" };
	// Codex patches have no executor identity; MultiEdit and unknown tools are unverified.
	return { kind: "ambiguous" };
}

/**
 * A failed call (Claude's PostToolUseFailure) never delivers context. Typed file tools
 * write nothing when they fail; a shell command or unknown tool may have, so it marks.
 */
export function dependencyFailureCandidate(payload) {
	const tool = payload?.tool_name;
	if (typeof tool !== "string") return null;
	const input = record(payload.tool_input) ? payload.tool_input : {};
	if (tool === "Bash" || tool === "exec_command")
		return input.run_in_background !== true && readOnlyShell(input.command)
			? null
			: { kind: "ambiguous" };
	if (QUIET_TOOLS.has(tool) || ["Read", "Edit", "Write", "MultiEdit"].includes(tool)) return null;
	if (tool.startsWith("mcp__pharaoh__") && !PHARAOH_WRITERS.has(tool)) return null;
	return { kind: "ambiguous" };
}

function lines(text) {
	if (text === "") return [];
	const parts = text.split("\n");
	if (parts[parts.length - 1] === "") parts.pop();
	return parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}
const fingerprint = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 32);
const digest = (list) => createHash("sha256").update(list.join("\n")).digest("hex").slice(0, 32);
const identity = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
// Sentinels for a path that is gone or no longer a regular file.
const MISSING = "missing";
const REPLACED = "replaced";

function absoluteFile(checkout, path) {
	return join(checkout, ...path.split("/"));
}

/** Cheap metadata, or a sentinel. Undefined when the file system answer is inconclusive. */
function statFile(checkout, path) {
	try {
		const stat = lstatSync(absoluteFile(checkout, path), { bigint: true });
		return stat.isFile() ? { id: identity(stat), size: stat.size } : { sentinel: REPLACED };
	} catch (error) {
		return error?.code === "ENOENT" ? { sentinel: MISSING } : undefined;
	}
}

/** Read a canonical checkout file once with stable identity across the read, or a sentinel. */
function sampleFile(checkout, path) {
	const absolute = absoluteFile(checkout, path);
	let fd;
	try {
		const before = lstatSync(absolute, { bigint: true });
		if (!before.isFile()) return { sentinel: REPLACED };
		if (realpathSync(absolute) !== absolute) return { sentinel: REPLACED };
		if (before.size > BigInt(FILE_BYTES)) return { large: true, id: identity(before) };
		fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isFile() || identity(opened) !== identity(before)) return undefined;
		const bytes = Buffer.alloc(Number(opened.size) + 1);
		let length = 0;
		while (length < bytes.length) {
			const count = readSync(fd, bytes, length, bytes.length - length, length);
			if (!count) break;
			length += count;
		}
		const after = fstatSync(fd, { bigint: true });
		const again = lstatSync(absolute, { bigint: true });
		if (
			length !== Number(opened.size) ||
			identity(after) !== identity(opened) ||
			identity(again) !== identity(opened)
		)
			return undefined;
		const content = bytes.subarray(0, length);
		return {
			id: identity(opened),
			raw: fingerprint(content),
			lines: lines(content.toString("utf8")),
		};
	} catch (error) {
		if (error?.code === "ENOENT") return { sentinel: MISSING };
		return error?.code === "ELOOP" ? { sentinel: REPLACED } : undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** The part of a file a baseline covers: all of it, or the exact line range read. */
function view(baseline, fileLines) {
	return baseline.w
		? fileLines
		: fileLines.slice(baseline.r[0] - 1, baseline.r[0] - 1 + baseline.r[1]);
}

const equalLines = (left, right) =>
	left.length === right.length && left.every((line, index) => line === right[index]);

/** Lines without a `cat -n` prefix, only when every line carries the expected number. */
function unnumbered(returned, start) {
	const stripped = [];
	for (const [index, line] of returned.entries()) {
		const match = /^ *(\d+)\t/.exec(line);
		if (!match || Number(match[1]) !== start + index) return null;
		stripped.push(line.slice(match[0].length));
	}
	return stripped;
}

/** A read baseline only when the returned text equals the same range on disk now. */
function corroboratedRead(candidate, fileLines) {
	let returned = lines(candidate.content);
	const start =
		Number.isSafeInteger(candidate.startLine) && candidate.startLine >= 1 ? candidate.startLine : 1;
	// Claude Code 2.1.334 keeps a whole file's final newline in `content` and counts the empty
	// segment after it in `numLines` (recorded live); other results count text lines.
	if (
		Number.isSafeInteger(candidate.numLines) &&
		candidate.numLines !== returned.length &&
		candidate.numLines !== candidate.content.split("\n").length
	)
		return null;
	// An empty slice of a non-empty file says nothing about what this worker saw.
	if (!returned.length && fileLines.length) return null;
	const range = fileLines.slice(start - 1, start - 1 + returned.length);
	if (!equalLines(range, returned)) returned = unnumbered(returned, start);
	if (!returned || !equalLines(range, returned)) return null;
	const whole = start === 1 && returned.length === fileLines.length;
	return {
		w: whole,
		r: [start, returned.length],
		h: digest(whole ? fileLines : range),
		n: fileLines.length,
	};
}

function counters(value) {
	const result = {};
	for (const name of COUNTERS)
		result[name] = Number.isSafeInteger(value?.[name]) && value[name] >= 0 ? value[name] : 0;
	return result;
}

function validBaseline(entry) {
	return (
		record(entry) &&
		safePath(entry.p) &&
		typeof entry.w === "boolean" &&
		Array.isArray(entry.r) &&
		entry.r.length === 2 &&
		entry.r.every((value) => Number.isSafeInteger(value) && value >= 0) &&
		typeof entry.h === "string" &&
		entry.h.length <= 64 &&
		Number.isSafeInteger(entry.n) &&
		Array.isArray(entry.b) &&
		entry.b.length <= MAX_BLOCKED &&
		typeof entry.q === "boolean"
	);
}

function validPending(entry) {
	return (
		record(entry) &&
		UUID.test(entry.id ?? "") &&
		safePath(entry.p) &&
		["read", "edit", "own"].includes(entry.kind) &&
		Number.isSafeInteger(entry.at) &&
		Number.isSafeInteger(entry.seq)
	);
}

function validSave(entry) {
	return (
		record(entry) &&
		safePath(entry.p) &&
		/^[a-f0-9]{32}$/.test(entry.h ?? "") &&
		typeof entry.id === "string" &&
		entry.id.length <= 128 &&
		Number.isSafeInteger(entry.at)
	);
}

function blankState(authorization, now) {
	return {
		version: 1,
		auth: authorization,
		seq: 0,
		firstSeen: now,
		lastSeen: now,
		backgroundUntil: 0,
		baselines: [],
		pending: [],
		claim: null,
		delivered: [],
		seen: [],
		saves: [],
		modes: [],
		counts: counters(),
	};
}

function loadState(file, authorization, now) {
	const value = readFeedJSON(file, STATE_BYTES);
	if (
		!record(value) ||
		value.version !== 1 ||
		value.auth !== authorization ||
		!Number.isSafeInteger(value.seq) ||
		!Number.isSafeInteger(value.lastSeen) ||
		value.lastSeen <= now - TTL ||
		!Array.isArray(value.baselines) ||
		!Array.isArray(value.pending) ||
		!Array.isArray(value.delivered)
	)
		return blankState(authorization, now);
	return {
		...value,
		backgroundUntil: Number.isSafeInteger(value.backgroundUntil) ? value.backgroundUntil : 0,
		baselines: value.baselines.filter(validBaseline).slice(-MAX_BASELINES),
		pending: value.pending.filter(validPending).slice(-MAX_PENDING),
		claim:
			record(value.claim) &&
			UUID.test(value.claim.id ?? "") &&
			Array.isArray(value.claim.items) &&
			Number.isSafeInteger(value.claim.at)
				? value.claim
				: null,
		delivered: value.delivered
			.filter((entry) => record(entry) && safePath(entry.p) && entry.at > now - TTL)
			.slice(-MAX_DELIVERED),
		seen: Array.isArray(value.seen)
			? value.seen.filter((id) => typeof id === "string" && id.length <= 128).slice(-MAX_SEEN)
			: [],
		saves: Array.isArray(value.saves)
			? value.saves.filter((entry) => validSave(entry) && entry.at > now - TTL).slice(-MAX_SAVES)
			: [],
		// State from before modes were recorded can't say what it ran under, so it is never counted.
		modes: Array.isArray(value.modes) ? value.modes.slice(0, 3) : ["legacy"],
		counts: counters(value.counts),
	};
}

function saveState(directory, name, state) {
	while (Buffer.byteLength(JSON.stringify(state)) > STATE_BYTES) {
		if (state.delivered.length) state.delivered.shift();
		else if (state.baselines.length) state.baselines.shift();
		else if (state.pending.length) state.pending.shift();
		else return false;
	}
	writeFeedJSON(directory, name, state, STATE_BYTES);
	return true;
}

/** Private directories for one native root; the recipient key is opaque. */
function scopeDirectories(options, cohort, rootId, checkoutIdentity, create) {
	if (!HEX.test(cohort ?? "") || !HEX.test(checkoutIdentity ?? "") || typeof rootId !== "string")
		return null;
	const rootKey = feedHash(JSON.stringify([DIRECTORY, cohort, rootId, checkoutIdentity]));
	const base = join(create ? ensureFeedRoot(options) : feedRoot(options), DIRECTORY);
	const cohortDir = join(base, cohort);
	const rootDir = join(cohortDir, rootKey);
	if (create) for (const path of [base, cohortDir, rootDir]) ensureFeedDirectory(path);
	return { base, cohortDir, rootDir, rootKey };
}
const recipientName = (rootKey, agentId) => feedHash(JSON.stringify([rootKey, agentId]));

function boundedEntries(directory, limit = 256) {
	try {
		privateFeedPath(directory, true);
		return readdirSync(directory).slice(0, limit);
	} catch {
		return [];
	}
}

/**
 * Before any other work at a possibly-writing child boundary, leave a mark. If the hook
 * stops early, the recipient's next completed boundary treats this window as ambiguous.
 */
export function markDependencyIntent({ options, cohort, rootId, agentId, checkoutIdentity, now }) {
	try {
		const dirs = scopeDirectories(options, cohort, rootId, checkoutIdentity, true);
		if (!dirs) return null;
		const name = recipientName(dirs.rootKey, agentId);
		const pending = boundedEntries(dirs.rootDir, 512).filter(
			(entry) => entry.startsWith(`${name}.`) && entry.endsWith(".mark"),
		);
		if (pending.length >= MARKS_PER_RECIPIENT) return null;
		const mark = `${name}.${randomUUID()}.mark`;
		writeFeedJSON(dirs.rootDir, mark, { version: 1, at: now() }, 256);
		return mark;
	} catch {
		return null;
	}
}

function removeOwned(path) {
	try {
		privateFeedPath(path, true);
		rmSync(path, { recursive: true, force: true });
	} catch {
		/* Unsafe or vanished state is skipped. */
	}
}

/** Expire dependency state while the feed is off: nothing new is written, old state goes. */
export function pruneDependencyFeed(options, now) {
	try {
		const base = join(feedRoot(options), DIRECTORY);
		lstatSync(base);
		prune({ base, cohortDir: null, rootKey: null }, now);
		if (!boundedEntries(base, 1).length) removeOwned(base);
	} catch {
		/* Absent or unsafe state is left alone. */
	}
}

/**
 * Bounded expiry of other native roots, including roots of replaced sign-ins and scopes.
 * With a reporter, an expired root is first offered as one feed_counts event. The reporter
 * reads a root's state only within this call's budget: a root past it, or one a busy spool
 * could not take, waits for a later prune; any other outcome expires it.
 */
function prune(dirs, now, report, late = () => false) {
	let reports = 0;
	const summarize = (rootDir) => () => {
		if (reports >= MAX_REPORTS) return null;
		reports++;
		return rootSummary(rootDir, FEED_WORKERS_MAX + 1);
	};
	for (const cohort of boundedEntries(dirs.base, 32)) {
		if (!HEX.test(cohort)) continue;
		const cohortDir = join(dirs.base, cohort);
		for (const root of boundedEntries(cohortDir, 32)) {
			if (!HEX.test(root) || root === dirs.rootKey) continue;
			const rootDir = join(cohortDir, root);
			try {
				if (lstatSync(rootDir).mtimeMs > now - TTL) continue;
				if (report) {
					if (late()) continue;
					const outcome = report(summarize(rootDir), now);
					if (outcome === "busy" || outcome === "later") continue;
				}
				removeOwned(rootDir);
			} catch {
				/* Already removed. */
			}
		}
		if (cohortDir !== dirs.cohortDir && !boundedEntries(cohortDir, 1).length)
			removeOwned(cohortDir);
	}
}

function recordBaseline(state, entry) {
	state.baselines = [...state.baselines.filter((item) => item.p !== entry.p), entry].slice(
		-MAX_BASELINES,
	);
}

function dropPending(state, path) {
	const before = state.pending.length;
	state.pending = state.pending.filter((item) => item.p !== path);
	return before - state.pending.length;
}

function noteFollowup(state, path, kind) {
	const index = state.delivered.findIndex((entry) => entry.p === path);
	if (index < 0) return;
	const [entry] = state.delivered.splice(index, 1);
	const prefix = entry.s ? "shadowFollowup" : "followup";
	state.counts[`${prefix}${kind}`]++;
}

function addPending(state, baseline, change, kind, now) {
	if (state.pending.length >= MAX_PENDING) {
		baseline.q = true;
		state.counts.quarantined++;
		return;
	}
	state.pending.push({
		id: randomUUID(),
		p: baseline.p,
		kind,
		from: baseline.h,
		to: change.h,
		n0: baseline.n,
		n1: change.n,
		at: now,
		seq: state.seq,
	});
	state.counts.deltas++;
	if (kind === "edit") state.counts.deltasBeforeEdit++;
}

/** Decide one observed change against a baseline; the window says whether it may be our own. */
function evaluate(state, baseline, change, ambiguous, now) {
	if (change.id) baseline.id = change.id;
	baseline.t = now;
	if (change.h === baseline.h) {
		const reverted = dropPending(state, baseline.p);
		state.counts.reverted += reverted;
		return;
	}
	if (baseline.b.includes(change.h)) return;
	if (ambiguous) {
		baseline.b = [...baseline.b, change.h].slice(-MAX_BLOCKED);
		state.counts.blocked++;
		return;
	}
	if (baseline.d) return;
	const pending = state.pending.find((item) => item.p === baseline.p);
	if (pending) {
		pending.to = change.h;
		pending.n1 = change.n;
		return;
	}
	addPending(state, baseline, change, baseline.o ? "own" : "read", now);
}

/** A sample as a comparable change for one baseline, or null when inconclusive. */
function changeFor(baseline, sample) {
	if (!sample) return null;
	if (sample.sentinel) return { h: sample.sentinel, n: null };
	if (sample.large) return { h: `large:${sample.id}`, n: null, id: sample.id };
	return { h: digest(view(baseline, sample.lines)), n: sample.lines.length, id: sample.id };
}

function covers(next, prior) {
	if (next.w) return true;
	if (prior.w) return false;
	return next.r[0] <= prior.r[0] && next.r[0] + next.r[1] >= prior.r[0] + prior.r[1];
}

function applyRead(state, candidate, checkout, budget, now) {
	budget.reads--;
	const sample = sampleFile(checkout, candidate.path);
	if (!sample?.lines) {
		state.counts.readsIneligible++;
		return false;
	}
	const baseline = corroboratedRead(candidate, sample.lines);
	if (!baseline) {
		// A stale callback or an incomparable result. Ordering is unknown, so abstain.
		state.counts.readsUncorroborated++;
		return false;
	}
	noteFollowup(state, candidate.path, "Reads");
	// A narrower read than one the worker already made cannot stand in for it: the rest of
	// what it saw may have changed. Keep the wider baseline and its pending notice.
	const prior = state.baselines.find((entry) => entry.p === candidate.path);
	if (prior && !prior.q && !covers(baseline, prior)) return false;
	state.counts.cancelledByReread += dropPending(state, candidate.path);
	recordBaseline(state, {
		p: candidate.path,
		...baseline,
		id: sample.id,
		t: now,
		b: [],
		q: false,
		d: null,
	});
	state.counts.reads++;
	return true;
}

function applyWrite(state, candidate, checkout, budget, ambiguous, now) {
	const prior = state.baselines.find((entry) => entry.p === candidate.path);
	if (prior && !prior.q && !prior.d && typeof candidate.pre === "string") {
		const before = lines(candidate.pre);
		const change = { h: digest(view(prior, before)), n: before.length };
		const known =
			change.h === prior.h ||
			prior.b.includes(change.h) ||
			state.pending.some((item) => item.p === prior.p);
		// The file differed from what this worker read before its own edit: an earlier change.
		if (!known && ambiguous) state.counts.blocked++;
		else if (!known) addPending(state, prior, change, "edit", now);
	}
	noteFollowup(state, candidate.path, "Edits");
	state.counts.ownWrites++;
	budget.reads--;
	const sample = candidate.post === null ? null : sampleFile(checkout, candidate.path);
	const expected = candidate.post === null ? null : lines(candidate.post);
	if (!sample?.lines || !expected || digest(sample.lines) !== digest(expected)) {
		// Disk does not show exactly what this worker wrote: wait for a verified reread.
		if (prior) prior.q = true;
		state.counts.ownWritesQuarantined++;
		return Boolean(prior);
	}
	// Only the exact bytes the receipt names: line endings and a final newline count here.
	if (sample.raw === fingerprint(candidate.post))
		state.saves = [
			...state.saves.filter((entry) => entry.p !== candidate.path),
			{ p: candidate.path, h: sample.raw, id: sample.id, at: now },
		].slice(-MAX_SAVES);
	// An earlier change still pending keeps its own notice against the old baseline.
	recordBaseline(state, {
		p: candidate.path,
		w: true,
		r: [1, expected.length],
		h: digest(expected),
		n: expected.length,
		id: sample.id,
		t: now,
		b: [],
		q: false,
		d: null,
		o: true,
	});
	return true;
}

/**
 * Whether a sibling's verified save left exactly this file: same path, bytes and file identity.
 * It proves what is on disk, not who wrote last. The siblings are read at most once a boundary.
 */
function siblingSaves({ rootDir, name }, authorization, now) {
	let saves;
	return (path, sample) => {
		saves ??= boundedEntries(rootDir, 256)
			.filter((file) => /^[a-f0-9]{64}\.json$/.test(file) && file !== `${name}.json`)
			.slice(0, MAX_SAVERS)
			.map((file) => readFeedJSON(join(rootDir, file), STATE_BYTES))
			.filter((sibling) => sibling?.version === 1 && sibling.auth === authorization)
			.flatMap((sibling) => (Array.isArray(sibling.saves) ? sibling.saves : []))
			.filter((save) => validSave(save) && save.at > now - TTL);
		return saves.some((save) => save.p === path && save.h === sample.raw && save.id === sample.id);
	};
}

/**
 * Every changed baseline in an ambiguous window: block that exact delta, or quarantine. A
 * sibling's known save is the exception: that change is announced as usual.
 */
function pinAmbiguous(state, checkout, budget, late, now, skip, savedBySibling) {
	for (const baseline of state.baselines) {
		if (baseline.q || baseline.p === skip) continue;
		const stat = statFile(checkout, baseline.p);
		if (stat?.id === baseline.id) continue;
		if (stat?.sentinel) {
			evaluate(state, baseline, { h: stat.sentinel, n: null }, true, now);
			continue;
		}
		let change = null;
		let sample;
		if (stat && budget.reads > 0 && !late()) {
			budget.reads--;
			state.counts.fileChecks++;
			sample = sampleFile(checkout, baseline.p);
			change = changeFor(baseline, sample);
		}
		if (change) {
			const saved =
				Boolean(sample.raw) && change.h !== baseline.h && savedBySibling(baseline.p, sample);
			evaluate(state, baseline, change, !saved, now);
		} else {
			// The change cannot be pinned to exact bytes: stay quiet until a verified reread.
			baseline.q = true;
			state.counts.quarantined++;
		}
	}
}

/** Ordinary window: stat every baseline, hash changed ones first, then one in rotation. */
function checkBaselines(state, checkout, budget, late, now, skip) {
	const changed = [];
	let rotation = null;
	for (const baseline of state.baselines) {
		if (baseline.q || baseline.p === skip) continue;
		const stat = statFile(checkout, baseline.p);
		if (!stat) continue;
		if (stat.sentinel) evaluate(state, baseline, { h: stat.sentinel, n: null }, false, now);
		else if (stat.id !== baseline.id) changed.push(baseline);
		else if (!rotation || (baseline.t ?? 0) < (rotation.t ?? 0)) rotation = baseline;
	}
	if (rotation) changed.push(rotation);
	for (const baseline of changed) {
		if (budget.reads <= 0 || late()) break;
		budget.reads--;
		const change = changeFor(baseline, sampleFile(checkout, baseline.p));
		state.counts.fileChecks++;
		if (change) evaluate(state, baseline, change, false, now);
	}
}

// Quiet until this worker rereads the file: a notice says it changed, not how often.
// A notice about the preimage of an own edit leaves the newer own baseline alone.
function quietUntilReread(state, item) {
	const baseline = state.baselines.find((entry) => entry.p === item.p);
	if (baseline && baseline.h === item.from) baseline.d = item.to;
}

function settleStaleClaim(state, now) {
	if (!state.claim || now - state.claim.at <= CLAIM_STALE_MS) return;
	// The hook that claimed these never confirmed stdout: the handoff is unknown, never replayed.
	const items = new Set(state.claim.items);
	for (const item of state.pending.filter((entry) => items.has(entry.id))) {
		quietUntilReread(state, item);
		state.counts.handoffsUnknown++;
	}
	state.pending = state.pending.filter((entry) => !items.has(entry.id));
	state.claim = null;
}

function handOff(state, items, now, shadow) {
	const ids = new Set(items);
	for (const item of state.pending.filter((entry) => ids.has(entry.id))) {
		quietUntilReread(state, item);
		state.counts[shadow ? "shadowHandoffs" : "handoffs"]++;
		state.counts.delayBoundaries += Math.max(0, state.seq - item.seq);
		state.counts.delayMs += Math.max(0, now - item.at);
		state.delivered = [
			...state.delivered.filter((entry) => entry.p !== item.p),
			{ p: item.p, at: now, ...(shadow && { s: true }) },
		].slice(-MAX_DELIVERED);
	}
	state.pending = state.pending.filter((entry) => !ids.has(entry.id));
}

function encodedPath(path) {
	return /^[\w./@+-]+$/.test(path) ? path : JSON.stringify(path);
}

/** Metadata-only notice text within the notice cap; a long path keeps its tail. */
function formatDependencyNotice(item) {
	const tail = item.p.split("/");
	let text = noticeText(item, encodedPath(item.p));
	while (Buffer.byteLength(text) > MAX_NOTICE_BYTES && tail.length > 1) {
		tail.shift();
		text = noticeText(item, encodedPath(`.../${tail.join("/")}`));
	}
	return text;
}

function noticeText(item, path) {
	if (item.to === MISSING)
		return `Pharaoh: ${path} was deleted after you read it (writer unknown).`;
	if (item.to === REPLACED)
		return `Pharaoh: ${path} was replaced after you read it (writer unknown).`;
	const size = (n) => `${n} line${n === 1 ? "" : "s"}`;
	const counts =
		Number.isSafeInteger(item.n0) && Number.isSafeInteger(item.n1)
			? `${item.n0 === item.n1 ? "" : `${item.n0}→`}${size(item.n1)}, `
			: "";
	if (item.kind === "edit")
		return `Pharaoh: ${path} had changed on disk before your edit (${counts}writer unknown).`;
	const since = item.kind === "own" ? "your last edit" : "you read it";
	return `Pharaoh: ${path} changed on disk after ${since} (${counts}writer unknown).`;
}

function liveSibling(rootDir, own, authorization, now) {
	for (const name of boundedEntries(rootDir, 256)) {
		if (!/^[a-f0-9]{64}\.json$/.test(name) || name === `${own}.json`) continue;
		const sibling = readFeedJSON(join(rootDir, name), STATE_BYTES);
		if (sibling?.auth === authorization && sibling.lastSeen > now - LIVE_MS) return true;
		// Unknown versions belong to another runtime; only expire what this version wrote.
		if (sibling?.version === 1 && sibling.lastSeen <= now - TTL)
			removeFeedFile(join(rootDir, name));
	}
	return false;
}

/**
 * A lead working alone hears nothing, now or later: what it finds then is most often the user's
 * own edit, old news by the time a helper starts. Only that exact version is blocked, so a
 * helper's next save is still announced against what the lead read.
 */
function dropLoneChanges(state) {
	for (const item of state.pending) {
		const baseline = state.baselines.find((entry) => entry.p === item.p && entry.h === item.from);
		if (baseline) baseline.b = [...baseline.b, item.to].slice(-MAX_BLOCKED);
		state.counts.noSibling++;
	}
	state.pending = [];
}

function deliver(state, context, now) {
	if (!state.pending.length || state.claim) return [];
	if (!liveSibling(context.rootDir, context.name, state.auth, now)) {
		if (state.role === "lead") {
			dropLoneChanges(state);
			return [];
		}
		for (const item of state.pending)
			if (!item.ns) {
				item.ns = true;
				state.counts.noSibling++;
			}
		return [];
	}
	const fragments = [];
	const items = [];
	let used = 0;
	for (const item of state.pending) {
		const text = formatDependencyNotice(item);
		const bytes = Buffer.byteLength(text) + (fragments.length ? 1 : 0);
		if (Buffer.byteLength(text) > MAX_NOTICE_BYTES || used + bytes > context.maxBytes) {
			if (!item.m) {
				// The first eligible boundary had no room: a missed first opportunity.
				item.m = true;
				state.counts.budgetMissed++;
			}
			continue;
		}
		fragments.push(text);
		items.push(item.id);
		used += bytes;
	}
	if (!items.length) return [];
	if (context.mode === "shadow") {
		handOff(state, items, now, true);
		return [];
	}
	state.claim = { id: randomUUID(), items, at: now };
	state.counts.claims++;
	return fragments;
}

/**
 * Apply one boundary for one recipient and claim the notices that fit. Called only after the
 * hook validated proof and branch, and a helper's capability.
 * @returns fragments to append and a claim to recheck and settle, or null when skipped.
 */
export function advanceDependencyFeed(input) {
	const { options, cohort, rootId, agentId, checkout, checkoutIdentity, authorization } = input;
	const { candidate, mode, maxBytes, late, now } = input;
	if (!mode || !candidate || !HEX.test(authorization ?? "") || late()) return null;
	try {
		const dirs = scopeDirectories(options, cohort, rootId, checkoutIdentity, true);
		if (!dirs) return null;
		const name = recipientName(dirs.rootKey, agentId);
		let pruneDue = false;
		// Parallel tool calls share a recipient, so its lock retries briefly.
		const result = retryFeedLock(
			dirs.rootDir,
			() => {
				// The lock may have been waited for: file checks never start past the cutoff.
				if (late()) return null;
				const time = now();
				const state = loadState(join(dirs.rootDir, `${name}.json`), authorization, time);
				if (agentId === LEAD) state.role = "lead";
				if (!state.modes.includes(mode)) state.modes.push(mode);
				// What this root's feed_counts event needs locally: the client and profile whose runtime
				// enrollment must cover it, and the native session its envelope references. The
				// profile is a target hash, never a path; none of these is sent as text.
				state.client = options.client;
				state.session = rootId;
				state.target = profileTarget(options);
				const marks = boundedEntries(dirs.rootDir, 512)
					.filter((entry) => entry.startsWith(`${name}.`) && entry.endsWith(".mark"))
					.slice(0, MAX_MARKS);
				state.seq++;
				state.lastSeen = time;
				state.counts.boundaries++;
				settleStaleClaim(state, time);
				// A mark this boundary left for itself is not a gap; any other one is.
				const gaps = marks.filter((mark) => mark !== input.mark);
				state.counts.gapMarks += gaps.length;
				if (candidate.background) {
					state.backgroundUntil = time + BACKGROUND_MS;
					state.counts.backgroundShells++;
				}
				const ambiguous =
					candidate.kind === "ambiguous" || gaps.length > 0 || state.backgroundUntil > time;
				if (ambiguous) state.counts.ambiguousBoundaries++;
				const budget = { reads: ambiguous ? AMBIGUOUS_CHECKS : CHECKS };
				// A replayed read or edit callback carries nothing new; applying it again could
				// queue a false "before your edit" notice.
				const replay = candidate.toolUseId && state.seen.includes(candidate.toolUseId);
				if (candidate.toolUseId && !replay)
					state.seen = [...state.seen, candidate.toolUseId].slice(-MAX_SEEN);
				let applied = false;
				if (candidate.kind === "read" && !replay)
					applied = applyRead(state, candidate, checkout, budget, time);
				if (candidate.kind === "write" && !replay)
					applied = applyWrite(state, candidate, checkout, budget, ambiguous, time);
				// Only a path this boundary just settled skips the check below.
				const skip = applied ? candidate.path : undefined;
				const own = { rootDir: dirs.rootDir, name };
				if (ambiguous)
					pinAmbiguous(
						state,
						checkout,
						budget,
						late,
						time,
						skip,
						siblingSaves(own, authorization, time),
					);
				else checkBaselines(state, checkout, budget, late, time, skip);
				const fragments = deliver(state, { ...own, mode, maxBytes: Math.max(0, maxBytes) }, time);
				if (!saveState(dirs.rootDir, `${name}.json`, state)) return false;
				for (const mark of marks) removeFeedFile(join(dirs.rootDir, mark));
				pruneDue = state.seq % 32 === 1;
				return {
					fragments,
					claim:
						state.claim && fragments.length
							? {
									options,
									rootDir: dirs.rootDir,
									name,
									id: state.claim.id,
									authorization,
									now,
								}
							: null,
				};
			},
			`${name}.lock`,
			now,
			late,
		);
		// Outside the recipient lock: a report reads sibling state and writes the runtime spool.
		// A late hook reports nothing and keeps the expired roots for a later prune.
		if (pruneDue) prune(dirs, now(), feedCountsReporter(options), late);
		return result;
	} catch {
		return null;
	}
}

function claimMutation(claim, operation) {
	if (!claim || !UUID.test(claim.id ?? "")) return false;
	try {
		return (
			retryFeedLock(
				claim.rootDir,
				() => {
					const file = join(claim.rootDir, `${claim.name}.json`);
					const time = claim.now();
					const state = loadState(file, claim.authorization, time);
					if (state.claim?.id !== claim.id) return false;
					const result = operation(state, time);
					if (result === "read") return true;
					return result && saveState(claim.rootDir, `${claim.name}.json`, state);
				},
				`${claim.name}.lock`,
				claim.now,
			) ?? false
		);
	} catch {
		return false;
	}
}

/** Recheck a claim just before stdout: same scope, and every claimed notice still pending. */
export function isDependencyClaimCurrent(claim) {
	return claimMutation(claim, (state) => {
		const pending = new Set(state.pending.map((item) => item.id));
		return state.claim.items.every((id) => pending.has(id)) ? "read" : false;
	});
}

/** Settle a claim: emitted after the stdout callback, or released when provably unwritten. */
export function settleDependencyClaim(claim, emitted) {
	return claimMutation(claim, (state, time) => {
		if (emitted) handOff(state, state.claim.items, time, false);
		else state.counts.released++;
		state.claim = null;
		return true;
	});
}

/** The runtime target (a hash of client and native profile) this hook process runs under. */
function profileTarget(options) {
	try {
		return runtimeTargetId(options.client, { home: options.home, env: options.env });
	} catch {
		return null;
	}
}

/**
 * One root's recipients: helper count, summed counters (the lead's included), its client, native
 * session and profile target (null unless every recipient agrees), and when its feed state began.
 * `countable` is a job this summary covers whole: a lead and a helper, each only ever delivering.
 */
function rootSummary(directory, limit) {
	const total = counters();
	const targets = new Set();
	let read = 0;
	let whole = true;
	let lead = false;
	let workers = 0;
	let consumers = 0;
	let client = null;
	let session = null;
	let firstSeen = null;
	const entries = boundedEntries(directory, 257);
	if (entries.length > 256) whole = false;
	for (const name of entries.slice(0, 256)) {
		if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
		if (read >= limit) {
			whole = false;
			break;
		}
		read++;
		const state = readFeedJSON(join(directory, name), STATE_BYTES);
		if (!record(state) || state.version !== 1) {
			whole = false;
			continue;
		}
		if (state.modes?.length !== 1 || state.modes[0] !== "deliver") whole = false;
		if (state.role === "lead") lead = true;
		else {
			workers++;
			if (Array.isArray(state.baselines) && state.baselines.length) consumers++;
		}
		const counts = counters(state.counts);
		for (const key of COUNTERS) total[key] += counts[key];
		if (state.client === "claude-code" || state.client === "codex") client ??= state.client;
		if (typeof state.session === "string") session ??= state.session;
		targets.add(typeof state.target === "string" ? state.target : null);
		if (Number.isSafeInteger(state.firstSeen))
			firstSeen = firstSeen === null ? state.firstSeen : Math.min(firstSeen, state.firstSeen);
	}
	const target = targets.size === 1 ? [...targets][0] : null;
	const countable = whole && lead && workers > 0;
	return { workers, consumers, counts: total, client, session, target, firstSeen, countable };
}

const capped = (value, max = FEED_COUNT_MAX) => Math.min(value, max);

/** One expired root's feed_counts fields: bounded integers only. */
function feedCounts({ workers, counts }) {
	return {
		workers: capped(workers, FEED_WORKERS_MAX),
		reads: capped(counts.reads),
		deltas: capped(counts.deltas),
		blocked: capped(counts.blocked),
		budgetMissed: capped(counts.budgetMissed),
		noSibling: capped(counts.noSibling),
		notices: capped(counts.handoffs),
		followupReads: capped(counts.followupReads),
		followupEdits: capped(counts.followupEdits),
	};
}

/**
 * Offer an expired root to the runtime spool once a lead and a helper both used the feed there,
 * told of a change or not: a job with nothing to tell is what notices are measured against.
 * Solo and shadow sessions, and any state that can't be read whole, send nothing. A helper that
 * never finished one check left no state and isn't counted. Only a root that ran under
 * this process's enrolled client and profile is offered; another profile's or client's root
 * expires unreported, and so does every root when this process is enrolled for neither client.
 * The spool then checks that the enrollment was active when the session began.
 */
function feedCountsReporter(options) {
	const runtime = {
		home: options.home,
		env: options.env,
		readOAuthCredentials: options.readOAuthCredentials,
	};
	let enrolled;
	return (summarize, now) => {
		enrolled ??= {
			"claude-code": runtimeFeedCountsTarget("claude-code", { ...runtime, now }),
			codex: runtimeFeedCountsTarget("codex", { ...runtime, now }),
		};
		if (!enrolled["claude-code"] && !enrolled.codex) return "off";
		const summary = summarize();
		if (!summary) return "later";
		if (
			!summary.countable ||
			!summary.session ||
			!summary.target ||
			summary.target !== enrolled[summary.client]
		)
			return "off";
		return queueRuntimeFeedCounts(summary.client, summary.session, feedCounts(summary), {
			...runtime,
			now,
			target: summary.target,
			since: summary.firstSeen,
		});
	};
}

/**
 * Local, content-free counts for evaluation. Never includes paths or file contents.
 * @returns one entry per native root with its worker count and summed counters.
 */
export function summarizeDependencyFeed(options = {}) {
	const base = join(feedRoot(options), DIRECTORY);
	const roots = [];
	for (const cohort of boundedEntries(base, 64)) {
		if (!HEX.test(cohort)) continue;
		for (const root of boundedEntries(join(base, cohort), 64)) {
			if (!HEX.test(root)) continue;
			const { workers, consumers, counts } = rootSummary(join(base, cohort, root), 256);
			roots.push({ workers, consumers, counts });
		}
	}
	return { version: 1, roots };
}
