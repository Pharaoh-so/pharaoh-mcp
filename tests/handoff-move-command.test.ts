import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { writeHookPreferences } from "../project-memory/preferences.mjs";
import * as move from "../runtime/handoff-move.mjs";
import {
	createHandoffMoveAccess,
	runHandoffMoveCommand,
} from "../runtime/handoff-move-command.mjs";
import { worktreeHookAnalysis } from "../src/local-host.js";

it("describes reviewed transfers without a separate enrollment step", async () => {
	const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	try {
		expect(
			await runHandoffMoveCommand(["--help"], {
				analysis: worktreeHookAnalysis,
				entry: "/made-up/pharaoh",
			}),
		).toBe(0);
		expect(output.mock.calls[0]?.[0]).toContain("private folder");
		expect(output.mock.calls[0]?.[0]).not.toContain("enabled Handoff");
	} finally {
		output.mockRestore();
	}
});

it.each([
	`-${"A".repeat(31)}`,
	`--${"A".repeat(30)}`,
])("passes a dash-leading pin through the documented export command", async (pin) => {
	const run = vi.spyOn(move, "runHandoffMove").mockResolvedValue({ status: "exported" });
	const operator = vi
		.spyOn(move, "createMoveOperator")
		.mockReturnValue({ available: false, notice: vi.fn() });
	try {
		const path = "/made-up/private/handoff.json";
		const exit = await runHandoffMoveCommand(["export", pin, path, "--client", "codex"], {
			analysis: worktreeHookAnalysis,
			entry: "/made-up/pharaoh",
		});
		expect(exit).toBe(0);
		expect(run).toHaveBeenCalledWith(expect.objectContaining({ operation: "export", pin, path }));
	} finally {
		run.mockRestore();
		operator.mockRestore();
	}
});

it("requires a verified checkout before requesting Handoff authority", async () => {
	const fetcher = vi.fn();
	const access = createHandoffMoveAccess({
		analysis: { ...worktreeHookAnalysis, installedLocalAnalyzer: () => undefined },
		cwd: "/made-up/checkout",
		entry: "/made-up/pharaoh",
		fetcher,
	});
	await expect(access()).rejects.toThrow(/Premium.*checkout/);
	expect(fetcher).not.toHaveBeenCalled();
});

it("resolves the active installed launcher and requires a choice for mixed preferences", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-move-setup-")));
	try {
		const root = join(home, ".pharaoh", "runtimes", "mcp");
		const version = "1.0.0";
		const pkg = join(root, version, "node_modules", "@pharaoh-so", "mcp");
		const launcher = join(root, "launcher-v1.mjs");
		mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
		mkdirSync(join(pkg, "dist"), { recursive: true });
		mkdirSync(join(pkg, "runtime"));
		writeFileSync(
			join(root, version, ".pharaoh-runtime.json"),
			JSON.stringify({ package: "@pharaoh-so/mcp", version }),
		);
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@pharaoh-so/mcp", version }));
		writeFileSync(join(pkg, "dist", "index.js"), "");
		writeFileSync(join(pkg, "runtime", "handoff-move-command.mjs"), "");
		writeHookPreferences({ codex: { capture: false }, "claude-code": { capture: true } }, home);
		const fetcher = vi.fn();
		const access = createHandoffMoveAccess({
			home,
			version,
			cwd: home,
			entry: join(home, "made-up-npx-entry"),
			fetcher,
			analysis: {
				...worktreeHookAnalysis,
				installedLocalAnalyzer: () => ({ reader: "made-up-reader" }),
				resolveLocalCheckout: () => ({
					kind: "checkout",
					checkout: {
						root: home,
						repoSlug: "fixture/project",
						worktreeId: "fixture",
						device: "1",
						inode: "2",
					},
				}),
				verifiedCodingClients: ({ runningLaunch }) =>
					runningLaunch.args[0] === launcher ? ["codex", "claude-code"] : [],
			},
		});
		await expect(access()).rejects.toThrow("Premium");
		writeFileSync(join(root, "current.json"), JSON.stringify({ version }));
		await expect(access()).rejects.toMatchObject({ code: "choose-client" });
		expect(fetcher).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});
