/** Breaks when: native Windows stays silent, or vague, about what is off and why. */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleLocalWorktreeHook, runHook } from "../runtime/local-worktree-hook.mjs";
import {
	privatePath,
	setWindowsPrivatePathHelper,
	WINDOWS_UNAVAILABLE,
} from "../runtime/runtime-storage.mjs";
import { safeDesignError } from "../src/design-cli.js";
import { handoffGuidance } from "../src/helpers.js";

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
});
