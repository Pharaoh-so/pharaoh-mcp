/**
 * Pure helper functions for the mcp-proxy CLI — no side effects on import.
 * Separated from index.ts so tests can import without triggering main().
 */

import { createHash, randomUUID } from "node:crypto";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { stripVTControlCharacters } from "node:util";
import { WINDOWS_UNAVAILABLE } from "../runtime/runtime-storage.mjs";
import type { TokenResponse } from "./auth.js";
import type { Credentials, MemoryCatalog, MemoryRow } from "./credentials.js";
import { isExpired } from "./credentials.js";

export const DEFAULT_SERVER = "https://mcp.pharaoh.so";

/**
 * Build the remote MCP URL for a hosted server origin (or pass through an already-suffixed /mcp URL).
 * @param server - `--server` value or {@link DEFAULT_SERVER}
 */
export function remoteMcpUrl(server = DEFAULT_SERVER): string {
	const base = server.replace(/\/+$/, "");
	return base.endsWith("/mcp") ? base : `${base}/mcp`;
}

/** Hosted Streamable HTTP MCP URL Cursor and other remote clients use (VISION.md § Setup ends). */
export const DEFAULT_MCP_URL = remoteMcpUrl();

/** The npx command users run to set up Pharaoh. Single source of truth for all output. */
export const NPX_COMMAND = "npx @pharaoh-so/mcp";

/** Explicit setup works in a terminal or a script; tool commands keep the base NPX command. */
export const INSTALL_COMMAND = "npx @pharaoh-so/mcp@latest install";

/** Explain Handoff without inspecting a checkout or claiming its hooks are running. */
export function handoffGuidance(surface: "installer" | "doctor" = "installer"): string[] {
	// Install prints the Windows line itself, with the hooks it covers.
	if (process.platform === "win32") return surface === "doctor" ? [WINDOWS_UNAVAILABLE] : [];
	const command = `${NPX_COMMAND}@latest handoff`;
	const doctor = surface === "doctor";
	return [
		"Handoff can save eligible tasks locally after a verified edit.",
		"It's on by default starting in 0.3.115. Use a mapped repo on a supported",
		"version of macOS or Linux.",
		doctor
			? "Handoff needs a signed-in client with trusted project memory hooks"
			: "Your client needs trusted project memory hooks",
		'and automatic capture. Handoff stays off after "Pharaoh handoff off",',
		"--disable-memory-hooks or --disable-memory-capture.",
		...(doctor
			? [
					"If your client still uses 0.3.112 to 0.3.114, send this once per checkout",
					"in Claude Code or Codex.",
					"Pharaoh handoff setup",
				]
			: []),
		"Free saves tasks and shows the count. You need the free trial or Pro to",
		"resume or move a task.",
		"In the same checkout and branch, open a fresh Claude Code or Codex chat and send",
		"Pharaoh handoff resume",
		"For help moving a task, run these commands in your terminal.",
		`${command} export --help`,
		`${command} import --help`,
		"https://pharaoh.so/docs/use-pharaoh/handoff",
	];
}

/** The fallback when this computer has no client the installer can connect. */
export const OTHER_WAYS_TO_CONNECT = "Other ways to connect: https://pharaoh.so/docs";

/** Write one or more lines to stderr, above the progress line if one is showing. */
export function printLines(...lines: string[]): void {
	writeStderr(`${lines.join("\n")}\n`);
}

/** Write text to stderr as given, above the progress line if one is showing. */
export function writeStderr(text: string): void {
	const resume = pauseProgress();
	process.stderr.write(text);
	resume();
}

const PROGRESS_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const PROGRESS_FRAME_MS = 80;
const ERASE_LINE = "\r\x1b[2K";

/** A transient status line: the current step and the seconds since the line appeared. */
export interface Progress {
	/** Whether the line draws at all: not on a piped, CI or dumb terminal, where step and stop do nothing. */
	readonly visible: boolean;
	/** Show `label` as the current step; the first call starts drawing. */
	step(label: string): void;
	/** Stop and erase the line (safe to call twice). */
	stop(): void;
}

/** The progress line on screen, so printed lines and questions can step around it. */
let activeProgress: { pause(): void; resume(): void } | undefined;

/** Erase the progress line until the returned function redraws it. */
function pauseProgress(): () => void {
	const progress = activeProgress;
	progress?.pause();
	return () => progress?.resume();
}

/**
 * Show what the installer is doing on a terminal, as one line it rewrites:
 * `⠋ Installing Pharaoh 0.3.83 · 4s`. Piped, CI and dumb terminals get nothing, so their
 * output keeps only the summary lines. printLines and questions erase it first and redraw
 * it after, so it never sits on top of either.
 * @param stream - Where to draw it; stderr, like every other installer line.
 * @param now - Clock in milliseconds, for fixtures.
 */
export function showProgress(
	stream: Pick<NodeJS.WriteStream, "isTTY" | "write"> & { columns?: number } = process.stderr,
	now: () => number = Date.now,
): Progress {
	if (!stream.isTTY || process.env.TERM === "dumb") return { visible: false, step() {}, stop() {} };
	let label: string | undefined;
	let started = 0;
	let frame = 0;
	let timer: NodeJS.Timeout | undefined;
	const draw = () => {
		const seconds = Math.floor((now() - started) / 1000);
		stream.write(
			`${ERASE_LINE}${PROGRESS_FRAMES[frame++ % PROGRESS_FRAMES.length]} ${label?.slice(0, Math.max(0, (stream.columns || 80) - 12))} · ${seconds}s`,
		);
	};
	const pause = () => {
		if (!timer) return;
		clearInterval(timer);
		timer = undefined;
		stream.write(ERASE_LINE);
	};
	const resume = () => {
		if (timer || label === undefined) return;
		draw();
		timer = setInterval(draw, PROGRESS_FRAME_MS);
		timer.unref();
	};
	const handle = { pause, resume };
	return {
		visible: true,
		step(next) {
			if (label === undefined) started = now();
			label = next;
			activeProgress = handle;
			if (timer) draw();
			else resume();
		},
		stop() {
			pause();
			label = undefined;
			if (activeProgress === handle) activeProgress = undefined;
		},
	};
}

/** How long to read and drop input that was typed before a question showed. */
const TYPE_AHEAD_MS = 50;

/**
 * Ask a yes/no question. Enter uses the default; `y` or `yes` is yes; `n`
 * or `no` is no; anything else asks again. Ctrl-C exits (130). On a terminal,
 * keys pressed before the question showed (an Enter while sign-in waited) are
 * dropped, so only a key pressed after reading it answers.
 *
 * @param question - The prompt, ending in something like `[Y/n] `.
 * @param input - Where the answer is read (defaults to stdin).
 * @param output - Where the prompt is written (defaults to stderr, like every other line).
 * @param defaultAnswer - The answer for Enter (defaults to yes).
 * @returns The answer, or null when input ended before one.
 */
export function askYesNo(
	question: string,
	input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
	output: NodeJS.WritableStream = process.stderr,
	defaultAnswer = true,
): Promise<boolean | null> {
	return askLine(question, input, output, (answer) => {
		if (answer === "") return defaultAnswer;
		if (answer === "y" || answer === "yes") return true;
		if (answer === "n" || answer === "no") return false;
		return undefined;
	});
}

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

/**
 * Let the person pick one of `options` from a menu: ↑/↓ (or k/j) move, Enter picks, a
 * number picks that option at once, and n, q or Esc picks nothing. Ctrl-C exits (130).
 * Keys typed before the menu showed are dropped, as in askYesNo. The menu erases itself
 * once a choice is made, so the caller prints the one line that stays.
 *
 * @param title - The line above the options.
 * @param options - The labels, in order; the first starts highlighted.
 * @param input - Where keys are read (defaults to stdin).
 * @param output - Where the menu is drawn (defaults to stderr).
 * @returns The chosen option's 0-based index, -1 for no choice, or null when input ended first.
 */
export async function pickOption(
	title: string,
	options: readonly string[],
	input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
	output: NodeJS.WritableStream = process.stderr,
	details?: readonly string[],
	plain = false,
): Promise<number | null> {
	const resumeProgress = pauseProgress();
	try {
		if (plain) {
			const menu = [title, ...options.map((label, index) => `${index + 1}. ${label}`), ""].join(
				"\n",
			);
			output.write(menu);
			return await askOnce(
				"Choice: ",
				input,
				output,
				(answer) => {
					if (answer === "d" && details) {
						output.write(details.join("\n") + "\n" + menu);
						return undefined;
					}
					if (["q", "n", "\x1b"].includes(answer)) return -1;
					if (!answer) return 0;
					if (/^[1-9]$/.test(answer) && Number(answer) <= options.length) return Number(answer) - 1;
					return undefined;
				},
				true,
			);
		}
		if (input.isTTY) await dropTypedAhead(input);
		return await readPick(title, options, input, output, details);
	} finally {
		resumeProgress();
	}
}

/**
 * Keep a line together whenever it fits on an empty page. Longer entries can break
 * at a page boundary, preferably between words so a URL starts on the next page
 * instead of being cut in two. Only an unbroken token bigger than a page needs
 * a hard break. Keep the original whitespace and never split a surrogate pair.
 */
function* pageFragments(line: string, capacity: number): Generator<string> {
	const chars = Array.from(line);
	let start = 0;
	while (chars.length - start > capacity) {
		const limit = start + capacity;
		let end = limit;
		while (end > start && !/\s/.test(chars[end - 1])) end--;
		if (end === start) end = limit;
		yield chars.slice(start, end).join("");
		start = end;
	}
	yield chars.slice(start).join("");
}

/** Count soft-wrapped terminal rows without inserting newlines inside links. */
function detailPages(details: readonly string[], columns: number, height: number): string[][] {
	const pages: string[][] = [[]];
	let page = pages[0];
	let used = 0;
	for (const line of details.flatMap((entry) => entry.split("\n"))) {
		for (const part of pageFragments(line, columns * height)) {
			const cells = Array.from(stripVTControlCharacters(part)).length;
			const rows = Math.max(1, Math.ceil(cells / columns));
			if (used + rows > height) {
				page = [];
				pages.push(page);
				used = 0;
			}
			page.push(part);
			used += rows;
		}
	}
	return pages;
}

/** Draw the menu, redraw it in place on each move, and erase it when a key settles it. */
function readPick(
	title: string,
	options: readonly string[],
	input: NodeJS.ReadableStream,
	output: NodeJS.WritableStream,
	details?: readonly string[],
): Promise<number | null> {
	const raw = input as Partial<NodeJS.ReadStream>;
	let selected = 0;
	const menu = () =>
		[title, ...options.map((label, i) => `${i === selected ? "❯" : " "} ${label}`)].join("\n");
	// From the last option back to the title's first column, then clear everything below.
	const terminal = output as Partial<NodeJS.WriteStream>;
	const width = () => terminal.columns || 80;
	const erase = () => {
		const rows = stripVTControlCharacters(menu())
			.split("\n")
			.reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / width())), 0);
		return `\x1b[${rows - 1}A\r\x1b[0J`;
	};
	// The alternate screen keeps long details from scrolling away the install or the shell.
	let page = -1;
	const back = () => {
		if (page >= 0) {
			output.write("\x1b[?1049l");
			page = -1;
		}
	};
	const draw = () => {
		if (page < 0) {
			output.write(erase() + menu());
			return;
		}
		const height = Math.max(1, (terminal.rows || 24) - 2);
		const pages = detailPages(details ?? [], width(), height);
		const last = pages.length - 1;
		page = Math.min(last, page);
		const hint = last ? `↑↓ ${page + 1}/${last + 1} · d back` : "d back";
		output.write("\x1b[H\x1b[0J" + [...pages[page], "", hint].join("\n"));
	};
	output.on("resize", draw);
	output.write(`${HIDE_CURSOR}${menu()}`);
	return new Promise((resolve) => {
		const finish = (choice: number | null) => {
			output.off("resize", draw);
			back();
			input.off("keypress", onKey);
			input.off("end", onEnd);
			raw.setRawMode?.(false);
			input.pause();
			output.write(`${erase()}${SHOW_CURSOR}`);
			resolve(choice);
		};
		const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean } = {}) => {
			if (key.ctrl && key.name === "c") {
				finish(null);
				process.exit(130);
			}
			if (page >= 0) {
				if (text === "d" || key.name === "escape" || key.name === "return" || text === "q") back();
				else {
					if (key.name === "down" || text === "j") page++;
					if (key.name === "up" || text === "k") page = Math.max(0, page - 1);
					draw();
				}
				return;
			}
			if (text === "d" && details?.length) {
				page = 0;
				output.write("\x1b[?1049h");
				draw();
				return;
			}
			if (key.name === "up" || text === "k" || key.name === "down" || text === "j") {
				const step = key.name === "up" || text === "k" ? -1 : 1;
				selected = (selected + step + options.length) % options.length;
				draw();
			} else if (key.name === "return" || key.name === "enter") finish(selected);
			else if (key.name === "escape" || text === "n" || text === "q") finish(-1);
			else if (text && /^[1-9]$/.test(text) && Number(text) <= options.length)
				finish(Number(text) - 1);
		};
		const onEnd = () => finish(null);
		emitKeypressEvents(input);
		raw.setRawMode?.(true);
		input.on("keypress", onKey);
		input.on("end", onEnd);
		input.resume();
	});
}

/** Prompt until `parse` accepts a trimmed, lowercased line; null when input ends first. */
async function askLine<T>(
	question: string,
	input: NodeJS.ReadableStream & { isTTY?: boolean },
	output: NodeJS.WritableStream,
	parse: (answer: string) => T | undefined,
): Promise<T | null> {
	const resumeProgress = pauseProgress();
	try {
		return await askOnce(
			question,
			input,
			output,
			parse,
			Boolean(process.env.CI || process.env.NO_COLOR || process.env.TERM === "dumb"),
		);
	} finally {
		resumeProgress();
	}
}

async function askOnce<T>(
	question: string,
	input: NodeJS.ReadableStream & { isTTY?: boolean },
	output: NodeJS.WritableStream,
	parse: (answer: string) => T | undefined,
	plain = false,
): Promise<T | null> {
	if (input.isTTY) {
		await dropTypedAhead(input);
		if (plain) (input as Partial<NodeJS.ReadStream>).setRawMode?.(false);
	}
	const rl = createInterface({ input, output, ...(plain && { terminal: false }) });
	rl.on("SIGINT", () => {
		output.write("\n");
		process.exit(130);
	});
	rl.setPrompt(question);
	rl.prompt();
	try {
		// The iterator ends on EOF; rl.question never settles then.
		for await (const reply of rl) {
			const answer = parse(reply.trim().toLowerCase());
			if (answer !== undefined) return answer;
			rl.prompt();
		}
		return null;
	} finally {
		rl.close();
	}
}

/** Optional installer choices require a terminal on both sides of the prompt. */
export function askYesNoInTerminal(
	question: string,
	defaultAnswer: boolean,
	input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
	output: NodeJS.WritableStream & { isTTY?: boolean } = process.stderr,
): Promise<boolean | null> {
	return input.isTTY && output.isTTY
		? askYesNo(question, input, output, defaultAnswer)
		: Promise.resolve(null);
}

/**
 * Abort the returned signal when the person presses Enter, until `stop`: for a wait only
 * they can see the end of. Enter counts from `afterMs` on, so a key meant for the question
 * before (a double-tapped Enter) can't end the wait it started. Keys typed until then are
 * dropped, as in askYesNo, on a timer of their own, so a blocking call in between can't
 * let them through. Ctrl-C exits (130). Off a terminal it never listens.
 *
 * @param afterMs - When Enter starts to count.
 * @param onListen - Called once Enter counts, to say so.
 * @param input - Where keys are read (defaults to stdin).
 * @returns The signal, and `stop`, which stops reading keys (safe to call twice).
 */
export function abortOnEnter(
	afterMs: number,
	onListen: () => void,
	input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
): { signal: AbortSignal; stop(): void } {
	const controller = new AbortController();
	if (!input.isTTY) return { signal: controller.signal, stop() {} };
	const raw = input as Partial<NodeJS.ReadStream>;
	let stopped = false;
	const onData = (chunk: string | Buffer) => {
		const keys = String(chunk);
		if (keys.includes("\x03")) {
			raw.setRawMode?.(false);
			// Off the progress line, as askYesNo leaves it, so the shell prompt starts clean.
			process.stderr.write("\n");
			process.exit(130);
		}
		if (/[\r\n]/.test(keys)) controller.abort();
	};
	const listen = setTimeout(async () => {
		// Leaves raw mode on, so Enter arrives alone and nothing typed echoes into the progress line.
		await dropTypedAhead(input);
		if (stopped) return;
		input.on("data", onData);
		input.resume();
		onListen();
	}, afterMs);
	return {
		signal: controller.signal,
		stop() {
			stopped = true;
			clearTimeout(listen);
			input.off("data", onData);
			raw.setRawMode?.(false);
			input.pause();
		},
	};
}

/** Read and drop the input already waiting, in raw mode so a half-typed line goes too. */
async function dropTypedAhead(input: NodeJS.ReadableStream): Promise<void> {
	(input as Partial<NodeJS.ReadStream>).setRawMode?.(true);
	const drop = () => {};
	input.on("data", drop);
	await new Promise((resolve) => setTimeout(resolve, TYPE_AHEAD_MS));
	input.off("data", drop);
	input.pause();
}

/** Top-level flags that take a following value on the install/proxy fallthrough path. */
const TOP_LEVEL_FLAGS_WITH_VALUE = new Set([
	"--server",
	"--feed-client",
	"--feed-registration",
	"--scope",
	"--path",
	"--install-scope",
	"--install-root",
	"--client",
]);

/** Top-level flags allowed when falling through to install or the proxy (after FLAG_COMMANDS). */
const TOP_LEVEL_FLAGS = new Set([
	...TOP_LEVEL_FLAGS_WITH_VALUE,
	"--logout",
	"--migrate-legacy",
	"--memory-hooks",
	"--skip-runtime",
	"--native-delegation",
]);

/**
 * The first unknown `--flag` on the install/proxy fallthrough path, or null.
 * Does not throw from `parseArgs` (managed launch flags must stay ignored there).
 *
 * @param argv - Remaining argv after subcommands and flag-commands
 */
export function unknownTopLevelFlag(argv: readonly string[]): string | null {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("-")) continue;
		if (TOP_LEVEL_FLAGS_WITH_VALUE.has(arg)) {
			i++;
			continue;
		}
		if (TOP_LEVEL_FLAGS.has(arg)) continue;
		return arg;
	}
	return null;
}

/** Parse CLI arguments. */
export function parseArgs(argv: string[] = process.argv.slice(2)): {
	server: string;
	serverArgv: string[];
	feedClient?: "claude-code" | "codex";
	feedRegistration?: string;
	logout: boolean;
} {
	let server = DEFAULT_SERVER;
	let logout = false;
	let serverArgv: string[] = [];
	let feedClient: "claude-code" | "codex" | undefined;
	let feedRegistration: string | undefined;
	const seen = new Set<string>();
	const invalid = () => {
		printLines("Pharaoh: invalid or duplicate managed proxy option.");
		process.exit(1);
	};

	for (let i = 0; i < argv.length; i++) {
		if (["--server", "--feed-client", "--feed-registration"].includes(argv[i])) {
			const key = argv[i];
			const value = argv[i + 1];
			if (seen.has(key) || !value || value.startsWith("--")) invalid();
			seen.add(key);
			if (key === "--server") {
				server = value;
				serverArgv = [key, value];
			} else if (key === "--feed-client") {
				if (value !== "claude-code" && value !== "codex") invalid();
				feedClient = value as "claude-code" | "codex";
			} else {
				if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value))
					invalid();
				feedRegistration = value;
			}
			i++;
		} else if (argv[i] === "--logout") {
			logout = true;
		}
	}

	if (Boolean(feedClient) !== Boolean(feedRegistration)) invalid();
	// Strip trailing slash
	server = server.replace(/\/+$/, "");

	// Reject non-HTTPS servers (allow loopback addresses for local dev)
	try {
		const parsed = new URL(server);
		const isLoopback =
			parsed.hostname === "localhost" ||
			parsed.hostname === "127.0.0.1" ||
			parsed.hostname === "[::1]";
		if (parsed.protocol !== "https:" && !isLoopback) {
			printLines(
				`Pharaoh: --server must use HTTPS (got ${parsed.protocol}//…). Use https:// or http://localhost for local dev.`,
			);
			process.exit(1);
		}
		if (parsed.protocol !== "https:" && isLoopback) {
			printLines("⚠ Warning: using insecure HTTP over loopback — do not use in production.");
		}
	} catch {
		printLines(`Pharaoh: --server is not a valid URL: ${server}`);
		process.exit(1);
	}

	return { server, serverArgv, ...(feedClient && { feedClient, feedRegistration }), logout };
}

export function printUsage(): void {
	printLines(
		"Usage: pharaoh-mcp [options]",
		"       pharaoh-mcp design [context|login|lint|propose|bootstrap|upgrade|uninstall|logout] --help",
		"       pharaoh-mcp handoff tasks --help",
		"       pharaoh-mcp handoff manager --help",
		"       pharaoh-mcp handoff export|import --help",
		"       pharaoh-mcp install [--scope global|local] [--path <repository>] [options]",
		"       pharaoh-mcp cleanup --client <name> --scope global|local [--path <repository>]",
		"       pharaoh-mcp update   Verify the newest release and stage it for your next session",
		"       pharaoh-mcp update --off | --on   Turn automatic updates off or on",
		"       pharaoh-mcp <tool> --repo <name> [flags] [--json] (use <tool> --help)",
		"",
		"Options:",
		"  --server <url>    Pharaoh server URL (default: https://mcp.pharaoh.so)",
		"  --logout          Clear credentials, MCP config, the Claude Code plugin and the CLAUDE.md line, then exit",
		"  --clean           Remove global Pharaoh setup, preserving managed Local installations",
		"  --memory-hooks    Re-enable eligible memory reminders and worktree cues, and offer diagnostics",
		"  --disable-memory-hooks  Remove Pharaoh's memory hooks and remember the choice",
		"  --disable-memory-capture  Stop saving fixes to project memory automatically",
		"  --enable-change-review   Check completed Claude Code changes and show verified catches",
		"  --disable-change-review  Stop automatic change review for this installation",
		"  --undo-memory     Remove the last automatic project memory save",
		"  --install-skills  Reinstall the Claude Code plugin and OpenClaw's MCP entry",
		"  --migrate-legacy  Move plain pinned NPX connections to the managed runtime during install",
		"  --scope <scope>   Install globally (recommended) or in one local Git checkout",
		"  --path <path>     Select the checkout for --scope local (default: current checkout)",
		"  --skip-runtime    Turn off runtime analytics during install and remember the choice",
		"  install --scope global --native-delegation  Offer optional pilot guidance for eligible native CLIs",
		"  --native-context-status  Inspect local delivery counts and observed session activity",
		"  --disable-native-context [--client <name>]  Stop automatic design guidance and native subagent context updates",
		"  --enable-native-context [--client <name>]   Enable native context updates on the next install",
		"  --enable-native-context-preview [--client <name>]   Opt into new native context notices",
		"  --disable-native-context-preview [--client <name>]  Leave the native context preview",
		"  --doctor          Report bounded local setup markers offline; changes nothing",
		"  --client <name>   With --doctor, select claude-code to inspect project markers",
		"  --inspect         Print the bundled tool catalog as JSON and exit",
		"  --runtime-enable --client <name>  Opt in to native runtime observations (claude-code or codex)",
		"  --runtime-revoke [--client <name>]  Turn off collection and revoke consent",
		"  --runtime-status [--client <name>] [--json]  Read local runtime status",
		"  --runtime-profile <id> --client <name> [--json]  Choose a profile for the next episode",
		"  --runtime-profile-receipt <id> --client <name> [--json]  Read a consumed profile selection",
		"  --version, -v     Print the version",
		"  --help, -h        Show this help",
		"",
		"Get started:",
		`  ${INSTALL_COMMAND}`,
		"",
	);
}

/**
 * Validate that a server-supplied SSE URL shares the same origin as the configured server.
 * Prevents a compromised auth response from redirecting the Bearer token to an attacker's host.
 * Falls back to `${server}/sse` if the URL is missing, malformed, or cross-origin.
 */
export function resolveSseUrl(tokenSseUrl: string | undefined, server: string): string {
	const fallback = `${server}/sse`;
	if (!tokenSseUrl) return fallback;
	try {
		const sseOrigin = new URL(tokenSseUrl).origin;
		const serverOrigin = new URL(server).origin;
		if (sseOrigin !== serverOrigin) {
			printLines(`Pharaoh: ignoring cross-origin sse_url (${sseOrigin} ≠ ${serverOrigin})`);
			return fallback;
		}
		return tokenSseUrl;
	} catch {
		return fallback;
	}
}

/**
 * Convert a token response to storable credentials.
 *
 * @throws if the server response omits refresh_token — this is a breaking
 * contract, not a graceful degradation: without a refresh token the proxy
 * will eventually hit the same silent-expiry cliff we're trying to eliminate.
 * Fail loud so the server regression surfaces instead of being absorbed.
 */
export function tokenToCredentials(
	token: TokenResponse,
	sseUrl: string,
	server?: string,
): Credentials {
	if (!token.refresh_token || !token.refresh_token_expires_in) {
		throw new Error(
			"Pharaoh server response missing refresh_token — server is older than this client. " +
				"Update the server to a version that issues refresh tokens, or downgrade the client.",
		);
	}
	const now = Date.now();
	const production = server === DEFAULT_SERVER && new URL(sseUrl).origin === DEFAULT_SERVER;
	const memory = production ? validMemoryHint(token.project_memory) : [];
	const catalog =
		production && !token.project_memory_status && memoryCatalog(token.project_memory_index);
	return {
		version: 2,
		access_token: token.access_token,
		refresh_token: token.refresh_token,
		expires_at: new Date(now + token.expires_in * 1000).toISOString(),
		refresh_expires_at: new Date(now + token.refresh_token_expires_in * 1000).toISOString(),
		expires_in: token.expires_in,
		sse_url: sseUrl,
		github_login: token.github_login ?? null,
		tenant_name: token.tenant_name ?? null,
		repos: token.repos ?? [],
		...(typeof token.repo_count === "number" &&
		Number.isSafeInteger(token.repo_count) &&
		token.repo_count > (token.repos?.length ?? 0)
			? { repo_count: token.repo_count }
			: {}),
		...(memory.length ? { project_memory: memory, project_memory_session: randomUUID() } : {}),
		...(catalog &&
		memory.length === (token.project_memory?.length ?? 0) &&
		memory.length <= 200 &&
		new Set(memory.map((row) => row.repo.toLowerCase())).size === memory.length &&
		catalog.total >= memory.length &&
		(catalog.total > memory.length || memoryDigest(memory) === catalog.digest)
			? { project_memory_catalog: catalog }
			: {}),
		...(production && token.project_memory_status === "unavailable"
			? { project_memory_status: "unavailable" }
			: {}),
		...(production && token.project_memory_off === true ? { project_memory_off: true } : {}),
	};
}

/** Match the server's ordered repo and revision pairs, independent of JSON field order. */
export function memoryDigest(rows: MemoryRow[]): string {
	return createHash("sha256")
		.update(JSON.stringify(rows.map(({ repo, revision }) => [repo, revision])))
		.digest("hex");
}

/** Copy only the negotiated fields. Never accept a local file reference over the wire. */
export function memoryCatalog(raw: unknown): MemoryCatalog | undefined {
	const item = raw as Partial<MemoryCatalog> | undefined;
	if (
		item?.version !== 1 ||
		typeof item.total !== "number" ||
		!Number.isSafeInteger(item.total) ||
		item.total < 0 ||
		typeof item.digest !== "string" ||
		!/^[0-9a-f]{64}$/.test(item.digest)
	)
		return;
	return { version: 1, total: item.total, digest: item.digest };
}

/** The well-formed entries of a server memory hint: `owner/repo` and a 40-hex revision or null. */
export function validMemoryHint(
	entries: unknown,
): Array<{ repo: string; revision: string | null }> {
	return Array.isArray(entries)
		? entries.filter(
				(entry) =>
					typeof entry?.repo === "string" &&
					/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(entry.repo) &&
					(entry.revision === null ||
						(typeof entry.revision === "string" &&
							/^(?!0{40}$)[a-f0-9]{40}$/.test(entry.revision))),
			)
		: [];
}

/** Format remaining TTL as human-readable string (e.g. "5d 12h"). */
export function formatTtl(expiresAt: string): string {
	const remainingMs = new Date(expiresAt).getTime() - Date.now();
	if (remainingMs <= 0) return "expired";
	const hours = Math.floor(remainingMs / 3_600_000);
	const days = Math.floor(hours / 24);
	const remHours = hours % 24;
	if (days > 0) return `${days}d ${remHours}h`;
	if (hours > 0) return `${hours}h`;
	return `${Math.floor(remainingMs / 60_000)}m`;
}

/** Format a credential identity string (e.g. "alice (my-org)"). */
export function formatIdentity(creds: Credentials): string {
	return [creds.github_login ?? "unknown", creds.tenant_name ? `(${creds.tenant_name})` : null]
		.filter(Boolean)
		.join(" ");
}

/**
 * Determine if credentials are valid for proxy use.
 * Returns a diagnostic message if not, null if valid.
 */
export function validateCredentials(creds: Credentials | null): string | null {
	if (!creds || isExpired(creds)) {
		return [
			"Pharaoh: no valid credentials — cannot start proxy.",
			"Run this command first to authenticate:",
			"  npx @pharaoh-so/mcp",
			"",
		].join("\n");
	}
	return null;
}
