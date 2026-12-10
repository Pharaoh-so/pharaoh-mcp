/**
 * The Claude Code plugin's Grep hook: a structural search for a code symbol, by
 * the Grep tool or a shell grep -r / rg / git grep, is sent to Pharaoh once per
 * session, and text searches always run.
 *
 * Breaks when:
 * - a symbol-shaped Grep over code isn't redirected while Pharaoh is signed in
 * - a recursive shell search for a symbol over code isn't redirected
 * - a text, config or non-code search, or a shell command that isn't a
 *   recursive code search (a pipeline grep, a log file, --help), is redirected
 * - the same symbol is refused twice in one session (agents get stuck on
 *   unmapped repos and unpushed code)
 * - the script stops being runnable on its own, or its reply stops being a
 *   PreToolUse deny Claude Code understands
 */
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CREDENTIALS_FILE,
	type GrepHookInput,
	routeGrep,
	shellSymbolSearch,
	symbolSearched,
} from "../hooks/route-grep.mjs";
import { CREDENTIALS_PATH } from "../src/credentials.js";

/** The hook as hooks/hooks.json runs it: plain `node`, no loader. */
const HOOK_SCRIPT = join(__dirname, "..", "hooks", "route-grep.mjs");
/** This package: a checkout with src/, hooks/ and tests/ for shell searches to resolve against. */
const PACKAGE_ROOT = join(__dirname, "..");

describe("symbolSearched", () => {
	it.each([
		["resolveWidget", "resolveWidget"],
		["\\bresolveWidget\\b", "resolveWidget"],
		["function resolveWidget", "resolveWidget"],
		["export async function\\s+resolveWidget", "resolveWidget"],
		["class\\s+TenantStore", "TenantStore"],
		["def load_config", "load_config"],
		["resolveWidget\\(", "resolveWidget"],
		["get_blast_radius", "get_blast_radius"],
		["ResolveResult", "ResolveResult"],
	])("finds the symbol in %s", (pattern, symbol) => {
		expect(symbolSearched(pattern)).toBe(symbol);
	});

	it.each([
		"TODO",
		"API_KEY",
		"error",
		"Error",
		"session expired",
		"Pharaoh authentication required",
		"foo.*bar",
		"^import .* from",
		"[A-Z]+_TOKEN",
		"abc",
	])("treats %s as text", (pattern) => {
		expect(symbolSearched(pattern)).toBeNull();
	});
});

describe("routeGrep", () => {
	const grep = (tool_input: GrepHookInput["tool_input"], session_id = "s1"): GrepHookInput => ({
		session_id,
		tool_name: "Grep",
		tool_input,
	});

	it("redirects a symbol search over code to Pharaoh, naming the symbol and the tools", () => {
		const reason = routeGrep(grep({ pattern: "resolveWidget" }), true, new Set());

		expect(reason).toContain("`resolveWidget`");
		expect(reason).toContain("search_functions");
		expect(reason).toContain("get_blast_radius");
		// A rename needs every text reference, which Pharaoh's call graph doesn't hold:
		// the agent is told to repeat the Grep (benchmark: rename plans ran slower with Pharaoh).
		expect(reason).toMatch(/renam[^.]*run this Grep again/i);
	});

	it("lets the repeat through: once per symbol per session", () => {
		const seen = new Set<string>();
		routeGrep(grep({ pattern: "resolveWidget" }), true, seen);

		expect(routeGrep(grep({ pattern: "function resolveWidget" }), true, seen)).toBeNull();
		expect(routeGrep(grep({ pattern: "loadConfig" }), true, seen)).not.toBeNull();
	});

	it("doesn't redirect when Pharaoh isn't signed in", () => {
		expect(routeGrep(grep({ pattern: "resolveWidget" }), false, new Set())).toBeNull();
	});

	it.each([
		{ pattern: "resolveWidget", glob: "*.md" },
		{ pattern: "resolveWidget", glob: "**/*.{json,yaml}" },
		{ pattern: "resolveWidget", type: "md" },
		{ pattern: "resolveWidget", path: "docs/guide.md" },
		{ pattern: "resolveWidget", path: "package.json" },
	])("doesn't redirect searches of non-code files (%o)", (input) => {
		expect(routeGrep(grep(input), true, new Set())).toBeNull();
	});

	it.each([
		{ pattern: "resolveWidget", glob: "*.ts" },
		{ pattern: "resolveWidget", type: "py" },
		{ pattern: "resolveWidget", path: "src/widgets.tsx" },
		{ pattern: "resolveWidget", path: "src" },
	])("redirects searches of code (%o)", (input) => {
		expect(routeGrep(grep(input), true, new Set())).not.toBeNull();
	});

	it("routes a shell search, sharing the once-per-session rule with Grep", () => {
		const seen = new Set<string>();
		const bash: GrepHookInput = {
			session_id: "s1",
			tool_name: "Bash",
			cwd: PACKAGE_ROOT,
			tool_input: { command: 'rg -n "resolveFromToken" src' },
		};

		expect(routeGrep(bash, true, seen)).toMatch(/run this command again/);
		expect(routeGrep(bash, true, seen)).toBeNull();
		expect(routeGrep(grep({ pattern: "resolveFromToken" }), true, seen)).toBeNull();
	});

	it("ignores other tools", () => {
		const input = { ...grep({ pattern: "resolveWidget" }), tool_name: "Glob" };

		expect(routeGrep(input, true, new Set())).toBeNull();
	});
});

describe("shellSymbolSearch", () => {
	// Command shapes from agent transcripts on the dev machine (2026-12), with
	// paths and symbols swapped for ones that exist in this package.
	it.each([
		['grep -rn "withJobDir(" src | head', "withJobDir"],
		['grep -rn "readHookPreferences" src --include=*.ts | head -30', "readHookPreferences"],
		[
			'grep -rn "readHookPreferences" --include=*.ts . | grep -v node_modules | head -30',
			"readHookPreferences",
		],
		['rg -n "resolveFromToken" src', "resolveFromToken"],
		['rg "function symbolSearched" hooks', "symbolSearched"],
		['git grep -n "routeGrep" -- src tests', "routeGrep"],
		[`cd ${PACKAGE_ROOT} && grep -rn "classifyBashGrep" hooks project-memory`, "classifyBashGrep"],
		['grep -rln "evictTenantSessions" src tests 2>/dev/null', "evictTenantSessions"],
		["git grep -n 'shellSymbolSearch\\(' -- '*.mjs'", "shellSymbolSearch"],
		["rg -g '*.{ts,tsx}' -n \"TenantStore\" src | wc -l", "TenantStore"],
		["rg -n -t py load_config", "load_config"],
		["grep -rnw resolveWidget src/auth.ts", "resolveWidget"],
	])("routes %s", (command, symbol) => {
		expect(shellSymbolSearch(command, PACKAGE_ROOT)).toBe(symbol);
	});

	it.each([
		// Searches of command output, files that aren't code, or text
		'pnpm test 2>&1 | grep -E "Tests |Test Files"',
		"git log --oneline | grep resolveWidget",
		"grep resolveWidget server.log",
		// One file read with plain grep, not a search of the repo
		'grep -n "resolveFromToken" src/auth.ts',
		'grep -rn "resolveWidget" README.md',
		'grep -rn "pharaoh_local" --include=*.ts --include=*.yml . | head -40',
		'grep -rn "DELETE FROM oauth_clients" src',
		'rg -n "resolveWidget" docs',
		'rg -n "resolveWidget" node_modules/pharaoh-parser',
		'grep -rn "resolveWidget" /etc',
		'grep -rn "resolveWidget" ~/.claude',
		// A revision, not a path: the graph holds the default branch only
		'git grep -n -A6 "raw_content_failed" origin/main -- src',
		// Several commands, output kept or acted on, shell expansion, help
		'grep -rn "withJobDir(" src | head; grep -rn "path.join(jobDir" src | head',
		'grep -rn "resolveWidget" src > matches.txt',
		'rg -l "sendEmail" src | xargs sed -i "" s/a/b/',
		'grep -rn "$SYMBOL" src',
		'grep -rvn "resolveWidget" src',
		// Leaves code out, or starts outside a repo or inside dependencies
		"rg -n -T ts -T js -T py resolveWidget src",
		"rg -n -g '!*.{ts,tsx,js,mjs,py}' resolveWidget src",
		"cd ../../node_modules/vitest && rg -n startVitest .",
		"cd / && grep -rn resolveWidget tmp",
		// Unquoted braces: the shell expands them into a different search
		"rg -g *.{ts,tsx} -n TenantStore src",
		"rg --help",
		"grep --help",
	])("lets %s run", (command) => {
		expect(shellSymbolSearch(command, PACKAGE_ROOT)).toBeNull();
	});

	it("never routes without a working directory to resolve paths against", () => {
		expect(shellSymbolSearch('rg -n "resolveFromToken" src', undefined)).toBeNull();
	});
});

describe("route-grep-hook as Claude Code runs it", () => {
	let stateDir: string;
	let home: string;
	beforeEach(() => {
		stateDir = mkdtempSync(join(tmpdir(), "route-grep-state-"));
		home = mkdtempSync(join(tmpdir(), "route-grep-home-"));
	});
	afterEach(() => {
		rmSync(stateDir, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	});

	/** Run the hook script with a PreToolUse payload on stdin; returns its stdout. */
	function runHook(input: GrepHookInput, signedIn: boolean): string {
		if (signedIn) {
			mkdirSync(join(home, ".pharaoh"), { recursive: true });
			writeFileSync(join(home, ".pharaoh", "credentials.json"), "{}");
		}
		const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
			input: JSON.stringify(input),
			encoding: "utf-8",
			env: { ...process.env, HOME: home, PHARAOH_ROUTE_GREP_STATE_DIR: stateDir },
		});
		expect(res.status).toBe(0);
		return res.stdout;
	}

	it("denies the first symbol search with a reason, then allows the retry", () => {
		const input: GrepHookInput = {
			session_id: "abc-123",
			tool_name: "Grep",
			tool_input: { pattern: "resolveWidget" },
		};

		const first = JSON.parse(runHook(input, true));
		const second = runHook(input, true);

		expect(first.hookSpecificOutput.hookEventName).toBe("PreToolUse");
		expect(first.hookSpecificOutput.permissionDecision).toBe("deny");
		expect(first.hookSpecificOutput.permissionDecisionReason).toContain("`resolveWidget`");
		expect(second).toBe("");
	});

	it("denies a shell symbol search once and records it in the session's state file", () => {
		const input: GrepHookInput = {
			session_id: "bash-1",
			tool_name: "Bash",
			cwd: PACKAGE_ROOT,
			tool_input: { command: 'grep -rn "resolveFromToken" src | head' },
		};

		const first = JSON.parse(runHook(input, true));
		const second = runHook(input, true);

		expect(first.hookSpecificOutput.permissionDecision).toBe("deny");
		expect(first.hookSpecificOutput.permissionDecisionReason).toContain("`resolveFromToken`");
		expect(second).toBe("");
		expect(readdirSync(join(stateDir, "bash-1"))).toEqual(["resolveFromToken"]);
	});

	it("allows everything when signed out, and on input it can't read", () => {
		const input: GrepHookInput = {
			session_id: "abc-123",
			tool_name: "Grep",
			tool_input: { pattern: "resolveWidget" },
		};
		const garbage = spawnSync(process.execPath, [HOOK_SCRIPT], {
			input: "not json",
			encoding: "utf-8",
			env: { ...process.env, HOME: home },
		});

		expect(runHook(input, false)).toBe("");
		expect(garbage.status).toBe(0);
		expect(garbage.stdout).toBe("");
	});

	it.each([
		"invalid JSON",
		JSON.stringify({ version: 1, clients: { "claude-code": { graph: "false" } } }),
	])("allows Grep when preferences are invalid: %s", (text) => {
		const root = join(home, ".pharaoh", "project-memory-client");
		mkdirSync(root, { recursive: true, mode: 0o700 });
		writeFileSync(join(root, "hook-preferences-v1.json"), text, { mode: 0o600 });
		expect(
			runHook(
				{ session_id: "invalid", tool_name: "Grep", tool_input: { pattern: "resolveWidget" } },
				true,
			),
		).toBe("");
	});

	it("allows Grep when the preferences are not private", () => {
		const root = join(home, ".pharaoh", "project-memory-client");
		mkdirSync(root, { recursive: true, mode: 0o700 });
		writeFileSync(
			join(root, "hook-preferences-v1.json"),
			JSON.stringify({ version: 1, clients: {} }),
			{ mode: 0o600 },
		);
		chmodSync(root, 0o755);
		expect(
			runHook(
				{ session_id: "unsafe", tool_name: "Grep", tool_input: { pattern: "resolveWidget" } },
				true,
			),
		).toBe("");
	});

	it("checks the same credentials file the proxy writes", () => {
		expect(CREDENTIALS_FILE.join("/")).toBe(".pharaoh/credentials.json");
		expect(CREDENTIALS_PATH.endsWith(join(...CREDENTIALS_FILE))).toBe(true);
	});

	it("keeps the classifier importable without loading the preference reader", () => {
		const source = readFileSync(HOOK_SCRIPT, "utf-8");
		const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);

		expect(imports.length).toBeGreaterThan(0);
		expect(imports.filter((spec) => !spec.startsWith("node:"))).toEqual([]);
	});
});
