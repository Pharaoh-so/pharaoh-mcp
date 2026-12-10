/** Local extras stay in their checkout and retain user-owned files and choices. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	syncLocalWorktreeHooks,
	syncRuntimeHooks,
	syncUpdateNoticeHook,
} from "../runtime/runtime-hooks.mjs";
import { configureClients } from "../src/client-install.js";
import {
	allowReadTools,
	cleanupInstallExtras,
	PHARAOH_ALLOW_RULES,
	PHARAOH_COMMAND_MARKER,
	preflightInstallExtras,
	runInstallSkills,
} from "../src/install-skills.js";
import type { InstallScope } from "../src/install-types.js";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A Local command an earlier installer wrote, recorded in the checkout's private receipt. */
function ownedCommand(home: string, root: string, name: string): string {
	const path = join(root, ".claude", "commands", name);
	const receipt = join(home, ".pharaoh", "local-extras", sha256(root), "claude-extras-v1.json");
	const text = `---\n${PHARAOH_COMMAND_MARKER}\n---\nbody\n`;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 });
	const owned = existsSync(receipt)
		? JSON.parse(readFileSync(receipt, "utf8"))
		: { version: 1, commands: {}, allowRules: [] };
	owned.commands[name] = sha256(text);
	writeFileSync(receipt, JSON.stringify(owned), { mode: 0o600 });
	return path;
}

/** A Local skill an earlier installer wrote, with the marker that proves it unchanged. */
function managedSkill(directory: string, source: string): void {
	const text = `---\nname: ${basename(directory)}\n---\n`;
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "SKILL.md"), text);
	const marker = JSON.stringify({ version: 1, source, hash: sha256(text) });
	writeFileSync(join(directory, ".pharaoh-managed-skill.json"), marker);
}

describe("checkout-local skills and extras", () => {
	let home: string;
	let root: string;
	let scope: InstallScope;
	const clients = ["claude-code", "codex"] as const;

	function git(...args: string[]) {
		const env = { ...process.env };
		delete env.GIT_DIR;
		delete env.GIT_WORK_TREE;
		delete env.GIT_INDEX_FILE;
		return execFileSync("git", ["-C", root, ...args], {
			env,
			encoding: "utf8",
			stdio: "pipe",
			timeout: 5_000,
		});
	}

	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-local-extras-")));
		root = join(home, "Project With Spaces");
		mkdirSync(root);
		// The machine's global Git config and ignore file (Claude Code adds
		// `**/.claude/settings.local.json` to it) would decide what Local install excludes.
		vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
		vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
		git("init", "--quiet");
		scope = { kind: "local", root };
		vi.stubEnv("CODEX_HOME", undefined);
		vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	it("removes the checkout's retired skills without touching global plugin or settings", () => {
		mkdirSync(join(home, ".claude"));
		mkdirSync(join(home, ".codex"));
		const globalSettings = '{"theme":"dark","enabledPlugins":{"other@example":true}}';
		writeFileSync(join(home, ".claude", "settings.json"), globalSettings);
		writeFileSync(join(home, ".codex", "hooks.json"), '{"hooks":{}}');
		for (const directory of [".claude", ".agents"])
			managedSkill(join(root, directory, "skills", "pharaoh-plan"), "plan");
		const claude = vi.fn(() => true);

		const result = runInstallSkills(home, { scope, clients, claude, silent: true });

		expect(result.errors).toEqual([]);
		expect(claude).not.toHaveBeenCalled();
		for (const directory of [".claude", ".agents"])
			expect(existsSync(join(root, directory, "skills", "pharaoh-plan"))).toBe(false);
		expect(readFileSync(join(home, ".claude", "settings.json"), "utf8")).toBe(globalSettings);
		expect(readFileSync(join(home, ".codex", "hooks.json"), "utf8")).toBe('{"hooks":{}}');
		expect(existsSync(join(home, ".agents", "skills"))).toBe(false);
		expect(existsSync(join(home, ".pharaoh", "claude-marketplace"))).toBe(false);
		expect(result.warnings.join(" ")).toContain("Grep-routing plugin is not installed");
	});

	it("keeps generated configuration out of Git staging without ignoring neighboring user files", () => {
		expect(runInstallSkills(home, { scope, clients, silent: true }).errors).toEqual([]);
		expect(allowReadTools(home, { scope })).toBe("added");
		const launch = { command: process.execPath, args: [join(home, "launcher-v1.mjs")] };
		expect(
			configureClients(
				[
					{
						client: "codex",
						path: join(home, ".codex", "config.toml"),
						cli: "codex",
						version: "0.166.0",
					},
				],
				launch,
				{ home, env: {}, scope },
			)[0].status,
		).toBe("configured");
		for (const client of clients) {
			const options = { home, env: {}, scope, generation: "11111111-1111-4111-8111-111111111111" };
			syncRuntimeHooks(client, join(home, "runtime-hook.mjs"), options);
			syncLocalWorktreeHooks(client, join(home, "local-worktree-hook.mjs"), options);
			syncUpdateNoticeHook(client, join(home, "update-notice.mjs"), options);
		}
		const neighbor = join(root, ".claude", "skills", "mine", "SKILL.md");
		mkdirSync(join(root, ".claude", "skills", "mine"), { recursive: true });
		writeFileSync(neighbor, "My shared skill");
		git("add", ".");
		expect(git("diff", "--cached", "--name-only").trim()).toBe(".claude/skills/mine/SKILL.md");
		expect(existsSync(join(root, ".gitignore"))).toBe(false);
		expect(readFileSync(join(root, ".codex", "config.toml"), "utf8")).toContain("launcher-v1.mjs");
	});

	it("retires owned commands and skills, keeping tracked and edited ones", () => {
		const plan = ownedCommand(home, root, "plan.md");
		const review = ownedCommand(home, root, "review.md");
		const sessions = ownedCommand(home, root, "sessions.md");
		appendFileSync(sessions, "My rule.\n");
		git("add", "--force", ".claude/commands/plan.md");
		const skill = join(root, ".agents", "skills", "pharaoh-plan");
		managedSkill(skill, "plan");
		git("add", "--force", ".agents/skills/pharaoh-plan/.pharaoh-managed-skill.json");
		vi.stubEnv("GIT_DIR", join(home, "wrong-repository"));
		vi.stubEnv("GIT_WORK_TREE", home);

		const result = runInstallSkills(home, { scope, clients, silent: true });

		expect(result.errors).toEqual([]);
		expect(existsSync(review)).toBe(false);
		expect(result.keptCommands).toEqual([plan, sessions]);
		expect(readFileSync(sessions, "utf8")).toContain("My rule.");
		expect(existsSync(join(skill, "SKILL.md"))).toBe(true);
		expect(result.warnings.join(" ")).toContain(skill);
	});

	it("refuses unsafe private exclusions and linked settings", () => {
		const outside = join(home, "exclude");
		writeFileSync(outside, "keep\n");
		const exclude = join(root, ".git", "info", "exclude");
		for (const link of [symlinkSync, linkSync]) {
			rmSync(exclude);
			link(outside, exclude);
			expect(allowReadTools(home, { scope })).toBe("error");
			expect(readFileSync(outside, "utf8")).toBe("keep\n");
		}
		rmSync(exclude);
		writeFileSync(exclude, "");
		const sharedSettings = join(home, "shared-settings.json");
		writeFileSync(sharedSettings, "{}");
		mkdirSync(join(root, ".claude"), { recursive: true });
		linkSync(sharedSettings, join(root, ".claude", "settings.local.json"));
		expect(allowReadTools(home, { scope })).toBe("error");
		expect(() =>
			syncLocalWorktreeHooks("claude-code", join(home, "hook.mjs"), { home, env: {}, scope }),
		).toThrow();
		expect(readFileSync(sharedSettings, "utf8")).toBe("{}");
	});

	/** Breaks when: a global ignore of settings.local.json (Claude Code adds one) fails Local permissions, or Pharaoh writes through a linked exclude file it doesn't need. */
	it("relies on a global ignore of settings.local.json and leaves a linked exclude file alone", () => {
		mkdirSync(join(home, "xdg", "git"), { recursive: true });
		writeFileSync(join(home, "xdg", "git", "ignore"), "**/.claude/settings.local.json\n");
		const outside = join(home, "exclude");
		writeFileSync(outside, "keep\n");
		const exclude = join(root, ".git", "info", "exclude");
		rmSync(exclude, { force: true });
		symlinkSync(outside, exclude);
		expect(allowReadTools(home, { scope })).toBe("added");
		expect(readFileSync(outside, "utf8")).toBe("keep\n");
		const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
		expect(settings.permissions.allow).toContain(PHARAOH_ALLOW_RULES[0]);
	});

	it("scopes permission receipts and cleanup to one checkout", () => {
		mkdirSync(join(root, ".claude"));
		const settings = join(root, ".claude", "settings.local.json");
		writeFileSync(
			settings,
			JSON.stringify({ permissions: { allow: [PHARAOH_ALLOW_RULES[0], "Read"] }, theme: "dark" }),
		);
		expect(allowReadTools(home, { scope })).toBe("added");
		const sibling = join(home, "Another Checkout");
		mkdirSync(sibling);
		execFileSync("git", ["-C", sibling, "init", "--quiet"], { stdio: "pipe" });
		const other: InstallScope = { kind: "local", root: sibling };
		expect(allowReadTools(home, { scope: other })).toBe("added");
		const siblingSettings = readFileSync(join(sibling, ".claude", "settings.local.json"), "utf8");
		expect(cleanupInstallExtras(scope, ["claude-code"], home)).toEqual([]);
		expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({
			permissions: { allow: [PHARAOH_ALLOW_RULES[0], "Read"] },
			theme: "dark",
		});
		expect(readFileSync(join(sibling, ".claude", "settings.local.json"), "utf8")).toBe(
			siblingSettings,
		);
		expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
	});

	it("preserves an installed Local command after the user tracks it", () => {
		writeFileSync(join(root, ".gitignore"), ".claude/commands/*\n");
		const command = ownedCommand(home, root, "review.md");
		const before = readFileSync(command, "utf8");
		git("add", "--force", ".claude/commands/review.md");
		cleanupInstallExtras(scope, ["claude-code"], home);
		expect(readFileSync(command, "utf8")).toBe(before);
		// Retain ownership so a later untrack and explicit cleanup can remove it.
		git("rm", "--cached", "--force", ".claude/commands/review.md");
		cleanupInstallExtras(scope, ["claude-code"], home);
		expect(existsSync(command)).toBe(false);
	});

	it("removes only the selected linked worktree's skills", () => {
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--quiet",
			"--allow-empty",
			"-m",
			"fixture",
		);
		const sibling = join(home, "Linked");
		git("worktree", "add", "--quiet", "--detach", sibling);
		const mainSkill = join(root, ".agents", "skills", "pharaoh");
		const otherSkill = join(sibling, ".agents", "skills", "pharaoh");
		for (const skill of [mainSkill, otherSkill]) managedSkill(skill, "pharaoh");
		cleanupInstallExtras({ kind: "local", root: sibling }, ["codex"], home);
		expect(existsSync(otherSkill)).toBe(false);
		expect(existsSync(mainSkill)).toBe(true);
	});

	it("detects residual active hooks and plugins in both directions without counting disabled choices", () => {
		mkdirSync(join(home, ".claude"));
		const settings = join(home, ".claude", "settings.json");
		const hook = { command: "node hook.mjs # pharaoh-project-memory:user-v1" };
		writeFileSync(settings, JSON.stringify({ hooks: { Stop: [{ hooks: [hook] }] } }));
		expect(preflightInstallExtras(scope, ["claude-code"], home).join(" ")).toContain(settings);
		writeFileSync(
			settings,
			JSON.stringify({
				enabledPlugins: { "pharaoh@pharaoh": false },
				hooks: { Stop: [{ hooks: [{ ...hook, enabled: false }] }] },
				permissions: { allow: PHARAOH_ALLOW_RULES },
			}),
		);
		expect(preflightInstallExtras(scope, ["claude-code"], home)).toEqual([]);
		writeFileSync(
			settings,
			JSON.stringify({ disableAllHooks: true, hooks: { Stop: [{ hooks: [hook] }] } }),
		);
		expect(preflightInstallExtras(scope, ["claude-code"], home)).toEqual([]);
		writeFileSync(
			settings,
			JSON.stringify({
				disableAllHooks: true,
				enabledPlugins: { "pharaoh@pharaoh": true },
				hooks: { Stop: [{ hooks: [hook] }] },
			}),
		);
		expect(preflightInstallExtras(scope, ["claude-code"], home).join(" ")).toContain(settings);
		mkdirSync(join(root, ".codex"));
		writeFileSync(
			join(root, ".codex", "config.toml"),
			'[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ncommand = "node runtime --pharaoh-runtime-v1"\n',
		);
		expect(preflightInstallExtras({ kind: "global" }, ["codex"], home, [root]).join(" ")).toContain(
			join(root, ".codex", "config.toml"),
		);
	});

	it("rejects a linked project settings directory before creating skills or permissions", () => {
		const outside = join(home, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(root, ".claude"), "dir");
		expect(
			runInstallSkills(home, { scope, clients: ["claude-code"], silent: true }).errors,
		).toHaveLength(1);
		expect(allowReadTools(home, { scope })).toBe("error");
		expect(existsSync(join(outside, "skills"))).toBe(false);
		expect(existsSync(join(outside, "settings.local.json"))).toBe(false);
	});

	it("preflights tracked native settings in a repo with no remote before any Local writes", () => {
		mkdirSync(join(root, ".claude"));
		mkdirSync(join(root, ".codex"));
		writeFileSync(join(root, ".claude", "settings.local.json"), "{}");
		writeFileSync(join(root, ".codex", "hooks.json"), "{}");
		git("add", ".claude/settings.local.json", ".codex/hooks.json");
		const problems = preflightInstallExtras(scope, clients, home);
		expect(problems).toHaveLength(2);
		expect(problems.join(" ")).toContain("settings.local.json");
		expect(problems.join(" ")).toContain("hooks.json");
		expect(existsSync(join(home, ".pharaoh"))).toBe(false);
		expect(existsSync(join(root, ".agents"))).toBe(false);
	});
});
