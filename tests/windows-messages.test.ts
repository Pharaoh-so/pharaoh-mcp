/** Breaks when: native Windows stays silent, or vague, about what is off and why. */
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	nativeFeedDependencyMode,
	setNativeFeedEnabled,
	setNativeFeedPreviewEnabled,
	syncNativeFeedHooks,
} from "../runtime/feed-hooks.mjs";
import {
	handleLocalWorktreeHook,
	readFirstPromptOutcome,
	runHook,
} from "../runtime/local-worktree-hook.mjs";
import { writeHookSettings } from "../runtime/runtime-hook-settings.mjs";
import { syncLocalWorktreeHooks } from "../runtime/runtime-hooks.mjs";
import {
	privatePath,
	readRuntimeJSON,
	setWindowsPrivatePathHelper,
	WINDOWS_UNAVAILABLE,
	writeRuntimeJSON,
} from "../runtime/runtime-storage.mjs";
import { safeDesignError } from "../src/design-cli.js";
import { visualRequest } from "../src/design-first-prompt.js";
import { handoffGuidance } from "../src/helpers.js";

/** Runs between a file's check and its open, where another process could swap it. */
const swap = vi.hoisted(() => ({ beforeOpen: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	const openSync: typeof fs.openSync = (path, ...rest) => {
		if (String(path).endsWith(".runtime.tmp")) swap.beforeOpen?.(String(path));
		return fs.openSync(path, ...rest);
	};
	return { ...fs, openSync };
});

// The fake reader is a shell script, so these run where the platform is only pretended.
describe.skipIf(process.platform === "win32")("on native Windows", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const helpers = mkdtempSync(join(tmpdir(), "pharaoh-reader-"));
	const helper = join(helpers, "reader");
	let home: string;
	let folder: string;
	/** Answer every private-path check with one exit code of the real reader. */
	const reader = (body: string) => {
		writeFileSync(`${helper}.answer`, `${body}\n`);
		setWindowsPrivatePathHelper(helper);
	};
	const refusal = () =>
		`Saved-file answers are off because Pharaoh couldn't confirm that ${folder} is private to your Windows account.`;
	const failure = () => {
		try {
			privatePath(folder, true);
		} catch (error) {
			return error;
		}
	};

	beforeAll(() => {
		// A busy Mac can spend longer vetting a new program than one check is allowed to take.
		writeFileSync(helper, '#!/bin/sh\n. "$0.answer"\n');
		chmodSync(helper, 0o755);
		writeFileSync(`${helper}.answer`, "exit 0\n");
		execFileSync(helper);
	});
	afterAll(() => rmSync(helpers, { recursive: true, force: true }));
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "pharaoh-windows-"));
		folder = join(home, ".pharaoh");
		mkdirSync(folder);
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	});
	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
		vi.restoreAllMocks();
		swap.beforeOpen = undefined;
		rmSync(home, { recursive: true, force: true });
	});

	it("names the refused folder, and only when the reader refused it", () => {
		reader("exit 1");
		expect(safeDesignError(failure())).toMatchObject({ code: 2, message: refusal() });
		// Absent, crashed and killed checks say nothing about who can open the folder.
		for (const body of ["exit 2", "exit 3", "kill -9 $$"]) {
			reader(body);
			expect(failure()).toBeInstanceOf(Error);
			expect(safeDesignError(failure()).message).toContain("Could not complete design analysis");
		}
	});

	it.each(["claude-code", "codex"] as const)("tells a %s session once", (client) => {
		const on = (hook_event_name: string, extra = {}) =>
			handleLocalWorktreeHook(
				{ hook_event_name, session_id: "one", prompt_id: "p", turn_id: "p", cwd: home, ...extra },
				{ client, home, resolveCheckout: () => undefined },
			);
		const quiet = { hookEventName: "SessionStart", additionalContext: "" };
		reader("exit 1");
		expect(on("SessionStart", { source: "startup" })).toEqual({
			hookSpecificOutput: quiet,
			systemMessage: refusal(),
		});
		expect(on("SessionStart", { source: "compact" })).toEqual({ hookSpecificOutput: quiet });
		expect(on("UserPromptSubmit", { prompt: "hello" })).not.toHaveProperty("systemMessage");
		const local = { tool_name: "mcp__pharaoh__get_blast_radius", tool_input: { scope: "local" } };
		expect(on("PreToolUse", local)?.hookSpecificOutput.permissionDecisionReason).toBe(refusal());
		reader("exit 2");
		expect(on("SessionStart", { source: "startup" })).toEqual({ hookSpecificOutput: quiet });
	});

	it("refuses an item that keeps being swapped, and reports the one it checked", () => {
		const file = join(home, "saved.json");
		writeFileSync(file, "old");
		reader('echo longer > "$3"');
		expect(privatePath(file).size).toBe(7);
		reader('echo new > "$3.new" && mv "$3.new" "$3"');
		expect(() => privatePath(file)).toThrow("changed");
	});

	it.each([
		["before", 1, "new"],
		// The old record was complete and private when it was read.
		["after", 2, "old"],
	])("reads and writes a record another chat replaces just %s the read", (_, call, read) => {
		const file = join(folder, "saved.json");
		const replaceAt = () => {
			writeFileSync(`${helper}.calls`, "");
			writeFileSync(`${file}.new`, '{"v":"new"}');
			reader(
				`[ -f "$3" ] || exit 0; echo >> "$0.calls"; [ $(wc -l < "$0.calls") -eq ${call} ] && mv "$3.new" "$3"; exit 0`,
			);
		};
		writeFileSync(file, '{"v":"old"}');
		replaceAt();
		expect(readRuntimeJSON(file)).toEqual({ v: read });
		replaceAt();
		writeRuntimeJSON(folder, "saved.json", { v: "mine" });
		reader("exit 0");
		expect(readRuntimeJSON(file)).toEqual({ v: "mine" });
	});

	it.each([
		["a link", symlinkSync],
		["a second name", linkSync],
	])("writes no settings through %s swapped in after the check", (_, place) => {
		const settings = join(home, "settings.json");
		const victim = join(home, "victim");
		writeFileSync(victim, "untouched");
		reader('[ "$2" = create-file ] && : > "$3"; exit 0');
		swap.beforeOpen = (path) => {
			rmSync(path);
			place(victim, path);
		};
		expect(() => writeHookSettings(settings, {}, { a: 2 }, true, null, true)).toThrow(
			"changed before it was written",
		);
		expect(readFileSync(victim, "utf8")).toBe("untouched");
		expect(readdirSync(home).sort()).toEqual([".pharaoh", "victim"]);
	});

	it("writes no settings through a link the settings folder already held", () => {
		const settings = join(home, "settings.json");
		const victim = join(home, "victim");
		writeFileSync(victim, "untouched");
		for (const command of ["ln -s", "ln"]) {
			reader(`[ "$2" = create-file ] && ${command} "${victim}" "$3"; exit 0`);
			expect(() => writeHookSettings(settings, {}, { a: 2 }, true, null, true)).toThrow();
			expect(readFileSync(victim, "utf8")).toBe("untouched");
		}
	});

	it("has the reader create the settings file, and keeps the old one when it can't", () => {
		const settings = join(home, "settings.json");
		const write = () => {
			const identity = readIdentity(settings);
			writeHookSettings(settings, { a: 1 }, { a: 2 }, true, identity, true);
		};
		const readIdentity = (path: string) => {
			const stat = lstatSync(path);
			return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
		};
		writeFileSync(settings, '{"a":1}');
		// A refused file, one the reader left behind, and a reader that stopped working.
		for (const body of ["exit 1", '[ "$2" = create-file ] && : > "$3"; exit 1', "exit 3"]) {
			reader(body);
			expect(write).toThrow(body === "exit 3" ? "unavailable" : "Saved-file answers are off");
			expect(readFileSync(settings, "utf8")).toBe('{"a":1}');
		}
		reader('[ "$2" = create-file ] && { [ ! -e "$3" ] && : > "$3"; exit; }; [ -f "$3" ]');
		write();
		expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ a: 2 });
		// An older analyzer answers 1 to create-file and still checks the file.
		writeFileSync(settings, '{"a":1}');
		reader('[ "$2" = file ] && [ -f "$3" ]');
		write();
		expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ a: 2 });
		expect(readdirSync(home).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	});

	it("answers a typed Handoff command, and swaps the macOS and Linux note for one line", async () => {
		reader("exit 0");
		const handoffAuthority = vi.fn();
		const output = await runHook(
			"claude-code",
			async () => ({
				visualRequest: () => false,
				resolveLocalCheckout: () => ({ kind: "unavailable" }),
				verifiedCodingClients: () => ["claude-code"],
				installedLocalAnalyzer: () => ({ reader: helper }),
				handoffAuthority,
			}),
			{
				readInput: async () => ({
					hook_event_name: "UserPromptSubmit",
					session_id: "one",
					prompt_id: "p",
					cwd: home,
					prompt: "Pharaoh handoff setup",
				}),
				argv: [],
				home,
			},
		);
		expect(JSON.parse(output?.hookSpecificOutput?.additionalContext ?? "")).toEqual({
			status: "unavailable",
			message: WINDOWS_UNAVAILABLE,
		});
		expect(handoffAuthority).not.toHaveBeenCalled();
		expect(handoffGuidance("doctor")).toEqual([WINDOWS_UNAVAILABLE]);
		expect(handoffGuidance()).toEqual([]);
	});

	const prompt = async (client: "claude-code" | "codex", text = "Restyle the pricing card") => {
		mkdirSync(join(home, ".git"), { recursive: true });
		const signIn = { refresh_token: "made-up", sse_url: "https://example.test/sse" };
		writeFileSync(join(folder, "credentials.json"), JSON.stringify(signIn));
		// A hook's clock starts with its process, so the design read keeps its default time limit.
		vi.spyOn(performance, "now").mockReturnValue(500);
		const read = vi.fn(async (..._args: unknown[]) => ({ text: "Reuse ui/Card.tsx." }));
		const checkout = { root: home, repoSlug: "example/work", worktreeId: "a".repeat(64) };
		const output = await runHook(
			client,
			async () => ({
				visualRequest,
				readFirstPromptDesign: read,
				resolveLocalCheckout: () => ({ kind: "checkout", checkout }),
				verifiedCodingClients: () => [client],
				installedLocalAnalyzer: () => ({ reader: helper }),
			}),
			{
				readInput: async () => ({
					hook_event_name: "UserPromptSubmit",
					session_id: "one",
					...(client === "codex" ? { turn_id: "p" } : { prompt_id: "p" }),
					cwd: home,
					prompt: text,
				}),
				argv: [],
				home,
			},
		);
		return { read, text: output?.hookSpecificOutput?.additionalContext ?? "" };
	};
	/** Codex's prompt hook as installed, with the limit it has now or one an older version wrote. */
	const codexHooks = (promptSeconds = 20) => {
		mkdirSync(join(home, ".codex"), { recursive: true });
		const settings = join(home, ".codex", "hooks.json");
		const script = fileURLToPath(new URL("../runtime/local-worktree-hook.mjs", import.meta.url));
		syncLocalWorktreeHooks("codex", null, { home });
		syncLocalWorktreeHooks("codex", script, { home });
		const config = JSON.parse(readFileSync(settings, "utf8"));
		expect(config.hooks.UserPromptSubmit[0].hooks[0].timeout).toBe(20);
		config.hooks.UserPromptSubmit[0].hooks[0].timeout = promptSeconds;
		writeFileSync(settings, JSON.stringify(config));
	};
	const works =
		'[ "$2" = ensure-directory ] && mkdir -p "$3"; [ "$2" = create-file ] && : > "$3"; [ -e "$3" ] || exit 2; exit 0';

	it.each([
		"claude-code",
		"codex",
	] as const)("shows %s design references by default, and never after a saved off", async (client) => {
		reader(works);
		if (client === "codex") codexHooks();
		const shown = await prompt(client);
		expect(shown.text).toContain('challenge: "');
		expect(shown.text).toContain("Reuse ui/Card.tsx.");
		// Neither hosted project history nor Git history is read here yet.
		expect(shown.read.mock.calls[0].slice(3, 6)).toEqual([4000, undefined, undefined]);
		expect(readFirstPromptOutcome(home)).toMatchObject({ client, shown: true });
		expect((await prompt(client, "Rename the parser")).read).not.toHaveBeenCalled();

		setNativeFeedEnabled(client, false, { home });
		syncNativeFeedHooks(client, null, { home });
		const off = await prompt(client);
		expect(off.text).toContain('challenge: "');
		expect(off.read).not.toHaveBeenCalled();
		setNativeFeedEnabled(client, true, { home });
		expect((await prompt(client)).text).toContain("Reuse ui/Card.tsx.");
		// The other notices this switch covers elsewhere stay off on Windows.
		expect(nativeFeedDependencyMode("claude-code", { home })).toBeNull();
		expect(() => setNativeFeedPreviewEnabled(client, true, { home })).toThrow("unavailable");
		expect(() => syncNativeFeedHooks(client, helper, { home })).toThrow("unavailable");
	});

	it("looks for no references while Codex keeps an older install's three seconds", async () => {
		reader(works);
		for (const seconds of [3, 19, 20]) {
			codexHooks(seconds);
			const { read, text } = await prompt("codex");
			expect(text).toContain('challenge: "');
			expect(read).toHaveBeenCalledTimes(seconds === 20 ? 1 : 0);
		}
		// Settings that can't be read don't say how long the hook has.
		rmSync(join(home, ".codex"), { recursive: true });
		expect((await prompt("codex")).read).not.toHaveBeenCalled();
	});

	it("shows no references in a conversation it can't mark local, and keeps the rest", async () => {
		reader(`case "$3" in *conversation-v1*) exit 1;; esac; ${works}`);
		const { read, text } = await prompt("claude-code");
		expect(read).toHaveBeenCalled();
		expect(text).toContain('challenge: "');
		expect(text).not.toContain("Reuse");
	});
});
