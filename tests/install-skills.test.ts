/**
 * Tests for --install-skills: the Claude Code plugin (a local marketplace
 * installed through `claude plugin`), removal of the skills and slash commands
 * earlier versions installed, detection, OpenClaw config merging, and backward
 * compat of parseArgs.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeHookPreferences } from "../project-memory/preferences.mjs";
import { configureClients, verifiedCodingClients } from "../src/client-install.js";
import { askYesNo, parseArgs, pickOption, unknownTopLevelFlag } from "../src/helpers.js";
import {
	allowReadTools,
	claudePluginState,
	cleanupInstallExtras,
	describeAgentInstructionOutcome,
	describeClaudeMdOutcome,
	instructionStates,
	mergeOpenClawConfig,
	offerAgentInstructionLines,
	offerClaudeMdLine,
	PHARAOH_ALLOW_RULES,
	PHARAOH_COMMAND_MARKER,
	runInstallSkills,
	uninstallClaudePlugin,
} from "../src/install-skills.js";
import type { ClientInstallOptions, ClientTarget, LaunchConfig } from "../src/install-types.js";

// All filesystem operations remain real; fault injection targets the receipt commit only.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

/** Read the package version from package.json (mirrors internal getPackageVersion). */
function readPackageVersion(): string {
	const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")) as {
		version?: string;
	};
	return pkg.version ?? "0.0.0";
}

/** SC-2: every registration the installer writes runs the version that wrote it. */
const PINNED_SPEC = `@pharaoh-so/mcp@${readPackageVersion()}`;

/** Create a fresh temp directory for each test. */
function makeTempHome(): string {
	return mkdtempSync(join(tmpdir(), "pharaoh-install-skills-"));
}

/** Every test that doesn't check registration runs without a `claude` CLI. */
const NO_CLI = { claude: () => false };

/** A stand-in for the `claude` CLI that records the commands it was asked to run. */
function recordingClaude(succeeds = true): { calls: string[]; run: (args: string[]) => boolean } {
	const calls: string[] = [];
	return {
		calls,
		run: (args) => {
			calls.push(args.join(" "));
			return succeeds;
		},
	};
}

/** Where the installer keeps Pharaoh's local Claude Code marketplace, and the plugin in it. */
const marketplaceDir = (home: string) => join(home, ".pharaoh", "claude-marketplace");
const pluginDir = (home: string) => join(marketplaceDir(home), "pharaoh");

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** What an earlier installer left: a marked command file and its digest in the receipt. */
function ownedCommand(path: string, receipt: string): void {
	const text = `---\ndescription: Pharaoh\n${PHARAOH_COMMAND_MARKER}\n---\nbody\n`;
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 });
	const owned = existsSync(receipt)
		? JSON.parse(readFileSync(receipt, "utf8"))
		: { version: 1, commands: {}, allowRules: [] };
	owned.commands[basename(path)] = sha256(text);
	writeFileSync(receipt, JSON.stringify(owned), { mode: 0o600 });
}

/** What an earlier installer left: a skill and the marker whose hash proves it unchanged. */
function managedSkill(directory: string, source: string): void {
	const text = `---\nname: ${basename(directory)}\n---\nbody\n`;
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "SKILL.md"), text);
	const marker = { version: 1, source, hash: sha256(text) };
	writeFileSync(join(directory, ".pharaoh-managed-skill.json"), JSON.stringify(marker));
}

// ── Claude Code plugin (tested through runInstallSkills) ────────────
//
// Breaks when: the plugin stops being a marketplace Claude Code can install
// (manifests and the Grep routing hook), registration stops going through
// `claude plugin`, an enabled or user-disabled plugin is registered again, an
// upgrade leaves an earlier plugin's skills behind, or the old install that
// Claude Code never loaded is left in place. The SC-6/SC-7/SC-8 cases are the
// 2026-10-17 security review's PoCs: each asserts the secure behaviour.

describe("runInstallSkills — Claude Code plugin", () => {
	let home: string;

	beforeEach(() => {
		home = makeTempHome();
		mkdirSync(join(home, ".claude"), { recursive: true });
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("writes a one-plugin local marketplace: manifests and the Grep routing hook, no skills", () => {
		runInstallSkills(home, NO_CLI);

		const marketplace = JSON.parse(
			readFileSync(join(marketplaceDir(home), ".claude-plugin", "marketplace.json"), "utf-8"),
		);
		const plugin = JSON.parse(
			readFileSync(join(pluginDir(home), ".claude-plugin", "plugin.json"), "utf-8"),
		);
		const hooks = JSON.parse(readFileSync(join(pluginDir(home), "hooks", "hooks.json"), "utf-8"));
		expect(marketplace.name).toBe("pharaoh");
		expect(marketplace.plugins).toEqual([
			expect.objectContaining({
				name: "pharaoh",
				source: "./pharaoh",
				version: readPackageVersion(),
			}),
		]);
		expect(plugin).toEqual(
			expect.objectContaining({ name: "pharaoh", version: readPackageVersion() }),
		);
		expect(existsSync(join(pluginDir(home), "skills"))).toBe(false);
		expect(hooks.hooks.PreToolUse[0].matcher).toBe("Grep|Bash");
		// Breaks when the hook runs a bare `node`, which misses a Node unpacked into the home folder
		// outside a shell's PATH: it names the Node Pharaoh runs on, quoted.
		const command: string = hooks.hooks.PreToolUse[0].hooks[0].command;
		const pinned = /^'([^']+)' "\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/route-grep\.mjs"$/.exec(command);
		expect(pinned).not.toBeNull();
		expect(realpathSync(pinned?.[1] ?? "")).toBe(realpathSync(process.execPath));
		expect(existsSync(join(pluginDir(home), "hooks", "route-grep.mjs"))).toBe(true);
		// The MCP server is registered with `claude mcp add`; a plugin copy would start a second one.
		expect(existsSync(join(pluginDir(home), ".mcp.json"))).toBe(false);
	});

	/** Breaks when: a proxy that isn't the current version (an older one starting late) writes the
	 * plugin behind the launcher, or a write ignores the lock that version switches take. */
	it("writes the plugin behind the launcher only as the current version, and never while a switch holds the lock", () => {
		const runtimes = join(home, ".pharaoh", "runtimes", "mcp");
		mkdirSync(runtimes, { recursive: true });
		writeFileSync(join(runtimes, "current.json"), '{"version":"0.0.1"}');
		runInstallSkills(home, NO_CLI);
		expect(existsSync(pluginDir(home))).toBe(false);
		writeFileSync(
			join(runtimes, "current.json"),
			JSON.stringify({ version: readPackageVersion() }),
		);
		mkdirSync(join(runtimes, ".activate-lock"));
		writeFileSync(
			join(runtimes, ".activate-lock", "owner.json"),
			JSON.stringify({ pid: process.pid, token: "switching" }),
		);
		runInstallSkills(home, NO_CLI);
		expect(existsSync(pluginDir(home))).toBe(false);
		rmSync(join(runtimes, ".activate-lock"), { recursive: true });
		runInstallSkills(home, NO_CLI);
		expect(existsSync(join(pluginDir(home), "hooks", "hooks.json"))).toBe(true);
		expect(existsSync(`${pluginDir(home)}.prev`)).toBe(false);
	});

	it("installs the plugin through the claude CLI", () => {
		const claude = recordingClaude();

		runInstallSkills(home, { claude: claude.run });

		expect(claude.calls).toEqual([
			`plugin marketplace add ${marketplaceDir(home)}`,
			"plugin install pharaoh@pharaoh",
		]);
	});

	it("leaves an enabled plugin alone, and never re-enables one the user disabled", () => {
		const claude = recordingClaude();
		const settings = join(home, ".claude", "settings.json");

		writeFileSync(settings, JSON.stringify({ enabledPlugins: { "pharaoh@pharaoh": true } }));
		runInstallSkills(home, { claude: claude.run });
		writeFileSync(settings, JSON.stringify({ enabledPlugins: { "pharaoh@pharaoh": false } }));
		runInstallSkills(home, { claude: claude.run });

		expect(claude.calls).toEqual([]);
	});

	// The proxy reports this state to Pharaoh. Breaks when a disabled plugin reads
	// as enabled, or a settings file that doesn't list it (or none) reads as anything but absent.
	it("reads the plugin's state from settings.json", () => {
		const settings = join(home, ".claude", "settings.json");
		const states = [claudePluginState(home)];
		writeFileSync(settings, JSON.stringify({ permissions: { allow: [] } }));
		states.push(claudePluginState(home));
		writeFileSync(settings, JSON.stringify({ enabledPlugins: { "pharaoh@pharaoh": false } }));
		states.push(claudePluginState(home));
		writeFileSync(settings, JSON.stringify({ enabledPlugins: { "pharaoh@pharaoh": true } }));
		states.push(claudePluginState(home));

		expect(states).toEqual(["absent", "absent", "disabled", "enabled"]);
	});

	it("still writes the plugin when the claude CLI can't install it, and says its hooks are off", () => {
		const result = runInstallSkills(home, { claude: recordingClaude(false).run });

		expect(existsSync(join(pluginDir(home), "hooks", "route-grep.mjs"))).toBe(true);
		expect(result.warnings.join(" ")).toContain("plugin hooks are inactive");
	});

	it("rewrites an earlier plugin, at another version or this one, without its skills", () => {
		runInstallSkills(home, NO_CLI);
		const skill = join(pluginDir(home), "skills", "plan", "SKILL.md");
		const manifest = join(pluginDir(home), ".claude-plugin", "plugin.json");
		for (const version of [readPackageVersion(), "0.0.1"]) {
			mkdirSync(dirname(skill), { recursive: true });
			writeFileSync(skill, "---\nname: plan\n---\n");
			writeFileSync(manifest, JSON.stringify({ name: "pharaoh", version }));

			runInstallSkills(home, NO_CLI);

			expect(existsSync(join(pluginDir(home), "skills")), version).toBe(false);
			expect(JSON.parse(readFileSync(manifest, "utf-8")).version).toBe(readPackageVersion());
		}
	});

	it("removes the old install, which Claude Code never loaded", () => {
		const legacy = join(home, ".claude", "plugins", "data", "pharaoh");
		mkdirSync(join(legacy, ".claude-plugin"), { recursive: true });
		writeFileSync(join(legacy, ".claude-plugin", "plugin.json"), "{}");
		const registry = join(home, ".claude", "plugins", "installed_plugins.json");
		writeFileSync(
			registry,
			JSON.stringify({ version: 2, plugins: { "pharaoh@pharaoh-so": [{}], "other@market": [{}] } }),
		);

		runInstallSkills(home, NO_CLI);

		expect(existsSync(legacy)).toBe(false);
		expect(Object.keys(JSON.parse(readFileSync(registry, "utf-8")).plugins)).toEqual([
			"other@market",
		]);
	});

	it("retires and removes owned extras through a user-selected Claude directory symlink", () => {
		const claudeRoot = join(home, ".claude");
		rmSync(claudeRoot, { recursive: true, force: true });
		const dotfiles = join(home, "dotfiles-claude");
		mkdirSync(dotfiles);
		symlinkSync(dotfiles, claudeRoot, "dir");
		const settings = join(dotfiles, "settings.json");
		writeFileSync(settings, JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }));
		ownedCommand(
			join(dotfiles, "commands", "review.md"),
			join(home, ".pharaoh", "claude-extras-v1.json"),
		);
		const result = runInstallSkills(home, { clients: ["claude-code"], claude: () => true });
		expect(result.errors).toEqual([]);
		expect(existsSync(join(dotfiles, "commands", "review.md"))).toBe(false);
		expect(allowReadTools(home)).toBe("added");
		writeFileSync(join(dotfiles, "commands", "mine.md"), "Personal command");
		uninstallClaudePlugin(home, () => true);
		expect(readFileSync(join(dotfiles, "commands", "mine.md"), "utf8")).toBe("Personal command");
		expect(JSON.parse(readFileSync(settings, "utf8")).permissions.allow).toEqual(["Bash(ls:*)"]);
		expect(statSync(claudeRoot).isDirectory()).toBe(true);
	});

	it("the installed hook honors a saved No after repeated setup without disabling memory", () => {
		writeHookPreferences({ "claude-code": { memory: true, graph: false } }, home);
		writeFileSync(join(home, ".pharaoh", "credentials.json"), "{}");
		for (let attempt = 0; attempt < 2; attempt++) {
			runInstallSkills(home, NO_CLI);
			const output = execFileSync(
				process.execPath,
				[join(pluginDir(home), "hooks", "route-grep.mjs")],
				{
					input: JSON.stringify({
						session_id: "declined",
						tool_name: "Grep",
						tool_input: { pattern: "resolveWidget" },
					}),
					encoding: "utf8",
					env: {
						...process.env,
						HOME: home,
						PHARAOH_ROUTE_GREP_STATE_DIR: join(home, "route-state"),
					},
				},
			);
			expect(output).toBe("");
		}
		expect(existsSync(join(home, "route-state"))).toBe(false);
		expect(
			JSON.parse(
				readFileSync(
					join(home, ".pharaoh", "project-memory-client", "hook-preferences-v1.json"),
					"utf8",
				),
			).clients["claude-code"],
		).toEqual({ memory: true, graph: false });
	});

	it("SC-7: preserves unverified retired commands and symlinks", () => {
		const commandsDir = join(home, ".claude", "commands");
		const sessions = join(commandsDir, "sessions.md");
		mkdirSync(commandsDir, { recursive: true });
		writeFileSync(sessions, `---\ndescription: old\n${PHARAOH_COMMAND_MARKER}\n---\nbody\n`);

		runInstallSkills(home, NO_CLI);
		expect(existsSync(sessions)).toBe(true);

		writeFileSync(sessions, "# my own /sessions\nUSER CONTENT\n");
		runInstallSkills(home, NO_CLI);
		expect(readFileSync(sessions, "utf-8")).toContain("USER CONTENT");

		rmSync(sessions);
		const target = join(home, "elsewhere.md");
		writeFileSync(target, `${PHARAOH_COMMAND_MARKER}\nLINK TARGET\n`);
		symlinkSync(target, sessions);
		runInstallSkills(home, NO_CLI);
		expect(readFileSync(sessions, "utf-8")).toContain("LINK TARGET");
	});

	it("SC-8: creates ~/.pharaoh with mode 0700 and repairs a looser mode on the next run", () => {
		expect(existsSync(join(home, ".pharaoh"))).toBe(false);

		runInstallSkills(home, NO_CLI);
		expect((statSync(join(home, ".pharaoh")).mode & 0o777).toString(8)).toBe("700");

		chmodSync(join(home, ".pharaoh"), 0o755);
		runInstallSkills(home, NO_CLI);
		expect((statSync(join(home, ".pharaoh")).mode & 0o777).toString(8)).toBe("700");
	});
});

// ── Retired skills and slash commands ───────────────────────────────
//
// Breaks when an install leaves a skill or command an earlier version provably
// wrote (on any platform), or deletes one the user owns: their own file, an
// edited copy, or a marked copy the receipt can't vouch for.

describe("runInstallSkills — retiring skills and slash commands", () => {
	let home: string;

	beforeEach(() => {
		home = makeTempHome();
		vi.stubEnv("CODEX_HOME", undefined);
		vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	it("removes every unchanged copy an earlier install left and keeps the user's files", () => {
		const commands = join(home, ".claude", "commands");
		const receipt = join(home, ".pharaoh", "claude-extras-v1.json");
		ownedCommand(join(commands, "review.md"), receipt);
		writeFileSync(join(commands, "plan.md"), "# my own /plan\nUSER CONTENT\n");
		writeFileSync(join(commands, "sessions.md"), `---\n${PHARAOH_COMMAND_MARKER}\n---\nold\n`);
		const codex = join(home, ".agents", "skills");
		const personal = join(home, ".claude", "skills");
		for (const skills of [codex, personal]) managedSkill(join(skills, "pharaoh-review"), "review");
		managedSkill(join(codex, "pharaoh-plan"), "plan");
		appendFileSync(join(codex, "pharaoh-plan", "SKILL.md"), "My addition.\n");
		mkdirSync(join(codex, "pharaoh-debug"));
		writeFileSync(join(codex, "pharaoh-debug", "SKILL.md"), "the user's own skill");
		const openclaw = join(home, ".openclaw", "skills");
		for (const name of ["pharaoh", "pharaoh-tdd", "plan", "pharaoh-debug"]) {
			mkdirSync(join(openclaw, name), { recursive: true });
			writeFileSync(join(openclaw, name, "SKILL.md"), name);
		}
		writeFileSync(join(openclaw, "pharaoh-debug", "notes.md"), "the user's notes");
		symlinkSync(join(openclaw, "plan"), join(openclaw, "pharaoh-verify"));
		const manifest = {
			version: 1,
			installedAt: "2026-12-01T00:00:00.000Z",
			skills: ["pharaoh", "plan", "tdd", "debug", "verify"],
		};
		writeFileSync(join(openclaw, ".pharaoh-manifest.json"), JSON.stringify(manifest));
		mkdirSync(join(home, ".codex"));

		const result = runInstallSkills(home, NO_CLI);

		for (const gone of [
			join(commands, "review.md"),
			join(codex, "pharaoh-review"),
			join(personal, "pharaoh-review"),
			join(openclaw, "pharaoh"),
			join(openclaw, "pharaoh-tdd"),
		])
			expect(existsSync(gone), gone).toBe(false);
		expect(readFileSync(join(commands, "plan.md"), "utf8")).toBe("# my own /plan\nUSER CONTENT\n");
		expect(readFileSync(join(openclaw, "plan", "SKILL.md"), "utf8")).toBe("plan");
		// A folder the user added to, and a symlink, stay and are named; so does the manifest.
		expect(readFileSync(join(openclaw, "pharaoh-debug", "notes.md"), "utf8")).toBe(
			"the user's notes",
		);
		expect(lstatSync(join(openclaw, "pharaoh-verify")).isSymbolicLink()).toBe(true);
		expect(existsSync(join(openclaw, ".pharaoh-manifest.json"))).toBe(true);
		expect(result.warnings.join("\n")).toContain(join(openclaw, "pharaoh-debug"));
		expect(readFileSync(join(codex, "pharaoh-debug", "SKILL.md"), "utf8")).toBe(
			"the user's own skill",
		);
		expect(readFileSync(join(codex, "pharaoh-plan", "SKILL.md"), "utf8")).toContain("My addition.");
		expect(result.keptCommands).toEqual([join(commands, "sessions.md")]);
		expect(result.warnings.join(" ")).toContain(join(codex, "pharaoh-plan"));
		expect(JSON.parse(readFileSync(receipt, "utf8")).commands).toEqual({});
		expect(existsSync(join(pluginDir(home), "skills"))).toBe(false);
	});
});

// Breaks when Codex cleanup misses a skill Pharaoh wrote, removes one the user owns
// in the shared ~/.agents/skills directory, or lets an error escape.
describe("runInstallSkills — Codex", () => {
	let home: string;

	beforeEach(() => {
		home = makeTempHome();
		mkdirSync(join(home, ".codex"));
		for (const own of ["review", "plan"]) {
			mkdirSync(join(home, ".agents", "skills", own), { recursive: true });
			writeFileSync(join(home, ".agents", "skills", own, "SKILL.md"), "the user's own skill");
		}
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("cleanup removes unmodified owned skills and preserves custom or edited skills", () => {
		const skills = join(home, ".agents", "skills");
		for (const name of ["review", "plan"]) managedSkill(join(skills, `pharaoh-${name}`), name);
		const edited = join(skills, "pharaoh-plan", "SKILL.md");
		appendFileSync(edited, "\nMy addition.\n");
		const before = readFileSync(edited, "utf-8");
		uninstallClaudePlugin(home, NO_CLI.claude);
		expect(existsSync(join(skills, "pharaoh-review"))).toBe(false);
		expect(readFileSync(edited, "utf-8")).toBe(before);
		expect(readFileSync(join(skills, "plan", "SKILL.md"), "utf-8")).toBe("the user's own skill");
	});

	it("detects CODEX_HOME while cleaning personal skills in ~/.agents/skills", () => {
		const configured = join(home, "codex-profile");
		mkdirSync(configured);
		rmSync(join(home, ".codex"), { recursive: true });
		managedSkill(join(home, ".agents", "skills", "pharaoh"), "pharaoh");
		vi.stubEnv("CODEX_HOME", configured);
		try {
			runInstallSkills(home, NO_CLI);
			expect(existsSync(join(home, ".agents", "skills", "pharaoh"))).toBe(false);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("continues Codex cleanup when optional Claude Code setup fails", () => {
		mkdirSync(join(home, ".claude"));
		writeFileSync(join(home, ".claude", "commands"), "not a directory");
		managedSkill(join(home, ".agents", "skills", "pharaoh-plan"), "plan");
		const result = runInstallSkills(home, {
			...NO_CLI,
			silent: true,
			clients: ["claude-code", "codex"],
		});
		expect(result.errors).toHaveLength(1);
		expect(existsSync(join(home, ".agents", "skills", "pharaoh-plan"))).toBe(false);
	});

	it("limits interactive setup to the verified enabled clients", () => {
		mkdirSync(join(home, ".claude"));
		runInstallSkills(home, { ...NO_CLI, clients: ["codex"] });
		expect(existsSync(marketplaceDir(home))).toBe(false);
	});

	// Breaks when a Codex error escapes: interactive setup would stop before
	// it replaces the blanket mcp__pharaoh permission rule (SC-6).
	it("reports a Codex install error instead of throwing", () => {
		rmSync(join(home, ".agents"), { recursive: true, force: true });
		writeFileSync(join(home, ".agents"), "not a directory");

		expect(() => runInstallSkills(home, { ...NO_CLI, silent: true })).not.toThrow();
	});
});

describe("automatic skill setup for verified coding clients", () => {
	let home: string;
	let launch: LaunchConfig;
	let options: ClientInstallOptions;
	let targets: ClientTarget[];
	beforeEach(() => {
		home = makeTempHome();
		vi.stubEnv("CODEX_HOME", undefined);
		vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
		mkdirSync(join(home, ".claude"));
		mkdirSync(join(home, ".codex"));
		mkdirSync(join(home, "runtime", "dist"), { recursive: true });
		const entry = join(home, "runtime", "dist", "index.js");
		writeFileSync(entry, "// installed runtime fixture\n");
		launch = { command: process.execPath, args: [entry] };
		options = {
			home,
			env: { PATH: "" },
			platform: "linux",
			execute: () => {
				throw new Error("CLI unavailable");
			},
		};
		targets = [
			{ client: "claude-code", path: join(home, ".claude.json") },
			{ client: "codex", path: join(home, ".codex", "config.toml") },
		];
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	it("directory presence and custom or disabled registrations never authorize startup writes", () => {
		writeFileSync(
			targets[0].path,
			JSON.stringify({ mcpServers: { pharaoh: { url: "https://custom.example/mcp" } } }),
		);
		writeFileSync(targets[1].path, '[mcp_servers.pharaoh]\ncommand = "custom"\nenabled = false\n');
		const clients = verifiedCodingClients({ ...options, runningLaunch: launch });
		expect(clients).toEqual([]);
		runInstallSkills(home, { ...NO_CLI, silent: true, clients });
		expect(existsSync(marketplaceDir(home))).toBe(false);
		expect(existsSync(join(home, ".agents"))).toBe(false);
	});

	it("removes owned Codex skills while preserving an excluded Claude configuration", () => {
		managedSkill(join(home, ".agents", "skills", "pharaoh-review"), "review");
		expect(configureClients(targets, launch, options).map(({ status }) => status)).toEqual([
			"configured",
			"configured",
		]);
		const claude = JSON.stringify({
			mcpServers: { pharaoh: { url: "https://custom.example/mcp" } },
			disabledMcpServers: ["pharaoh"],
		});
		writeFileSync(targets[0].path, claude);
		const clients = verifiedCodingClients({ ...options, runningLaunch: launch });
		expect(clients).toEqual(["codex"]);
		runInstallSkills(home, { ...NO_CLI, silent: true, clients });
		expect(existsSync(join(home, ".agents", "skills", "pharaoh-review"))).toBe(false);
		expect(readFileSync(targets[0].path, "utf-8")).toBe(claude);
		expect(existsSync(marketplaceDir(home))).toBe(false);
	});

	it("skips even owned registrations when the running runtime does not match", () => {
		configureClients(targets, launch, options);
		const other = { ...launch, args: [join(home, "other-runtime", "index.js")] };
		const clients = verifiedCodingClients({ ...options, runningLaunch: other });
		expect(clients).toEqual([]);
		runInstallSkills(home, { ...NO_CLI, silent: true, clients });
		expect(existsSync(join(home, ".agents"))).toBe(false);
		expect(existsSync(marketplaceDir(home))).toBe(false);
	});
});

describe("runInstallSkills — no platform", () => {
	let home: string;

	beforeEach(() => {
		home = makeTempHome();
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("does not create any directories when no platform detected", () => {
		expect(() => runInstallSkills(home, NO_CLI)).not.toThrow();

		expect(existsSync(join(home, ".claude"))).toBe(false);
		expect(existsSync(join(home, ".openclaw"))).toBe(false);
		expect(existsSync(join(home, ".agents"))).toBe(false);
		expect(existsSync(join(home, ".pharaoh"))).toBe(false);
	});
});

describe("uninstallClaudePlugin", () => {
	let home: string;

	beforeEach(() => {
		home = makeTempHome();
		mkdirSync(join(home, ".claude"), { recursive: true });
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("uninstalls through the claude CLI and removes the local marketplace", () => {
		runInstallSkills(home, NO_CLI);
		const claude = recordingClaude();

		uninstallClaudePlugin(home, claude.run);

		expect(claude.calls).toEqual([
			"plugin uninstall pharaoh@pharaoh",
			"plugin marketplace remove pharaoh",
		]);
		expect(existsSync(marketplaceDir(home))).toBe(false);
	});
	it("removes unchanged owned extras but preserves custom commands and pre-existing permissions", () => {
		const settingsPath = join(home, ".claude", "settings.json");
		writeFileSync(
			settingsPath,
			JSON.stringify({
				permissions: { allow: [PHARAOH_ALLOW_RULES[0], "Bash(ls:*)"], deny: ["Bash(rm:*)"] },
			}),
		);
		runInstallSkills(home, NO_CLI);
		expect(allowReadTools(home)).toBe("added");
		expect(allowReadTools(home)).toBe("current");
		const commands = join(home, ".claude", "commands");
		const receipt = join(home, ".pharaoh", "claude-extras-v1.json");
		for (const name of ["plan.md", "review.md"]) ownedCommand(join(commands, name), receipt);
		appendFileSync(join(commands, "plan.md"), "\nMy local instructions.\n");
		writeFileSync(join(commands, "personal.md"), "Mine");
		const before = readFileSync(join(commands, "plan.md"), "utf8");
		for (let attempt = 0; attempt < 2; attempt++) uninstallClaudePlugin(home, NO_CLI.claude);
		expect(readFileSync(join(commands, "plan.md"), "utf8")).toBe(before);
		expect(existsSync(join(commands, "review.md"))).toBe(false);
		expect(readFileSync(join(commands, "personal.md"), "utf8")).toBe("Mine");
		expect(JSON.parse(readFileSync(settingsPath, "utf8")).permissions).toEqual({
			allow: [PHARAOH_ALLOW_RULES[0], "Bash(ls:*)"],
			deny: ["Bash(rm:*)"],
		});
	});

	it("preserves legacy permissions without an ownership record", () => {
		const settingsPath = join(home, ".claude", "settings.json");
		const original = JSON.stringify({ permissions: { allow: [...PHARAOH_ALLOW_RULES] } });
		writeFileSync(settingsPath, original);
		uninstallClaudePlugin(home, NO_CLI.claude);
		expect(readFileSync(settingsPath, "utf8")).toBe(original);
	});
	it("preserves ownership through a dangling Claude root symlink until its target returns", () => {
		const root = join(home, ".claude");
		const target = join(home, "dotfiles-claude");
		const unavailable = join(home, "dotfiles-away");
		renameSync(root, target);
		symlinkSync(target, root, "dir");
		const receipt = join(home, ".pharaoh", "claude-extras-v1.json");
		ownedCommand(join(target, "commands", "review.md"), receipt);
		const before = readFileSync(receipt, "utf8");
		renameSync(target, unavailable);
		uninstallClaudePlugin(home, () => true);
		expect(readFileSync(receipt, "utf8")).toBe(before);
		renameSync(unavailable, target);
		uninstallClaudePlugin(home, () => true);
		expect(existsSync(join(target, "commands", "review.md"))).toBe(false);
		expect(existsSync(receipt)).toBe(false);
	});

	it.each(["directory", "receipt"])("does not trust a non-private ownership %s", (target) => {
		if (typeof process.getuid !== "function") return;
		const settingsPath = join(home, ".claude", "settings.json");
		writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }));
		runInstallSkills(home, NO_CLI);
		allowReadTools(home);
		const receipt = join(home, ".pharaoh", "claude-extras-v1.json");
		ownedCommand(join(home, ".claude", "commands", "review.md"), receipt);
		chmodSync(target === "directory" ? join(home, ".pharaoh") : receipt, 0o755);
		const before = readFileSync(settingsPath, "utf8");
		uninstallClaudePlugin(home, NO_CLI.claude);
		expect(readFileSync(settingsPath, "utf8")).toBe(before);
		expect(existsSync(join(home, ".claude", "commands", "review.md"))).toBe(true);
	});
});

// ── OpenClaw config merge ───────────────────────────────────────────

describe("mergeOpenClawConfig", () => {
	let home: string;

	beforeEach(() => {
		home = makeTempHome();
		mkdirSync(join(home, ".openclaw"));
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("creates openclaw.json with pharaoh entry when file does not exist", () => {
		const configPath = join(home, ".openclaw", "openclaw.json");
		expect(existsSync(configPath)).toBe(false);

		const updated = mergeOpenClawConfig(home);
		expect(updated).toBe(true);
		expect(existsSync(configPath)).toBe(true);

		const config = JSON.parse(readFileSync(configPath, "utf-8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(config.mcpServers).toBeDefined();
		expect(config.mcpServers.pharaoh).toEqual({ command: "npx", args: [PINNED_SPEC] });
	});

	it("merges pharaoh entry into existing config without overwriting other keys", () => {
		const configPath = join(home, ".openclaw", "openclaw.json");
		const existing = {
			theme: "dark",
			mcpServers: {
				other: { command: "node", args: ["other.js"] },
			},
		};
		writeFileSync(configPath, JSON.stringify(existing));

		const updated = mergeOpenClawConfig(home);
		expect(updated).toBe(true);

		const config = JSON.parse(readFileSync(configPath, "utf-8")) as {
			theme: string;
			mcpServers: Record<string, unknown>;
		};

		expect(config.theme).toBe("dark");
		expect(config.mcpServers.other).toEqual({ command: "node", args: ["other.js"] });
		expect(config.mcpServers.pharaoh).toEqual({ command: "npx", args: [PINNED_SPEC] });
	});

	it("SC-2: re-pins an entry an earlier version wrote, so an upgrade moves OpenClaw with it", () => {
		const configPath = join(home, ".openclaw", "openclaw.json");
		writeFileSync(
			configPath,
			JSON.stringify({ mcpServers: { pharaoh: { command: "npx", args: ["@pharaoh-so/mcp"] } } }),
		);

		expect(mergeOpenClawConfig(home)).toBe(true);

		const config = JSON.parse(readFileSync(configPath, "utf-8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(config.mcpServers.pharaoh).toEqual({ command: "npx", args: [PINNED_SPEC] });
	});

	it("does not overwrite existing pharaoh entry and returns false", () => {
		const configPath = join(home, ".openclaw", "openclaw.json");
		const existing = {
			mcpServers: {
				pharaoh: { command: "node", args: ["custom.js"] },
			},
		};
		writeFileSync(configPath, JSON.stringify(existing));

		const updated = mergeOpenClawConfig(home);
		expect(updated).toBe(false);

		const config = JSON.parse(readFileSync(configPath, "utf-8")) as {
			mcpServers: Record<string, unknown>;
		};
		expect(config.mcpServers.pharaoh).toEqual({ command: "node", args: ["custom.js"] });
	});

	it("refuses to overwrite corrupted openclaw.json and returns false", () => {
		const configPath = join(home, ".openclaw", "openclaw.json");
		writeFileSync(configPath, "not valid json {{{");

		const updated = mergeOpenClawConfig(home);
		expect(updated).toBe(false);

		expect(readFileSync(configPath, "utf-8")).toBe("not valid json {{{");
	});
});

// ── parseArgs backward compat ───────────────────────────────────────

describe("parseArgs backward compat — --install-skills is not a parseArgs concern", () => {
	it("parseArgs still ignores managed launch flags without throwing", () => {
		expect(() => parseArgs(["--server", "https://mcp.pharaoh.so"])).not.toThrow();
		expect(() =>
			parseArgs(["--install-scope", "local", "--install-root", "/tmp/repo"]),
		).not.toThrow();
	});

	it("parseArgs returns defaults when called with no args", () => {
		const result = parseArgs([]);
		expect(result.logout).toBe(false);
		expect(result.server).toBe("https://mcp.pharaoh.so");
	});

	it("parseArgs still handles --logout correctly", () => {
		const result = parseArgs(["--logout"]);
		expect(result.logout).toBe(true);
	});

	it("parseArgs still handles --server correctly", () => {
		const result = parseArgs(["--server", "https://custom.example.com"]);
		expect(result.server).toBe("https://custom.example.com");
	});

	/** Breaks when: --bogus falls through to the proxy (#1992), or managed launch flags are rejected. */
	it("unknownTopLevelFlag rejects typos and keeps managed launch flags", () => {
		expect(unknownTopLevelFlag(["--bogus"])).toBe("--bogus");
		expect(
			unknownTopLevelFlag([
				"--install-scope",
				"local",
				"--install-root",
				"/tmp/repo",
				"--feed-client",
				"claude-code",
				"--feed-registration",
				"00000000-0000-4000-8000-000000000001",
			]),
		).toBeNull();
		expect(unknownTopLevelFlag(["--migrate-legacy", "--scope", "global"])).toBeNull();
	});
});

// ── Claude Code permissions (SC-6) ──────────────────────────────────
//
// Breaks when: a proxy start touches permissions.allow again, the installer
// creates settings.json, a blanket `mcp__pharaoh` rule (which also covers
// account deletion and admin tools) is written or left in place, or the
// explicit list drifts from the bundled catalog.

describe("SC-6: runInstallSkills never edits Claude Code permissions", () => {
	let home: string;

	beforeEach(() => {
		home = makeTempHome();
		mkdirSync(join(home, ".claude"), { recursive: true });
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("leaves permissions.allow alone (a destructive tool must still prompt)", () => {
		const settingsPath = join(home, ".claude", "settings.json");
		writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }));

		runInstallSkills(home, NO_CLI);

		const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as {
			permissions?: { allow?: string[] };
		};
		expect(settings.permissions?.allow).toEqual(["Bash(ls:*)"]);
	});

	it("does not create ~/.claude/settings.json just to add an allow rule", () => {
		runInstallSkills(home, NO_CLI);

		expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
	});
});

describe("SC-6: allowReadTools (interactive setup only)", () => {
	let home: string;
	let settingsPath: string;

	beforeEach(() => {
		home = makeTempHome();
		mkdirSync(join(home, ".claude"), { recursive: true });
		settingsPath = join(home, ".claude", "settings.json");
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	const readAllow = () =>
		(JSON.parse(readFileSync(settingsPath, "utf-8")) as { permissions: { allow: string[] } })
			.permissions.allow;

	it("allow-lists the read-only tools by full name, never a prefix or a tool that changes something", () => {
		writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }));

		expect(allowReadTools(home)).toBe("added");

		expect(readAllow()).toEqual(["Bash(ls:*)", ...PHARAOH_ALLOW_RULES]);
		expect(PHARAOH_ALLOW_RULES).toEqual([
			"mcp__pharaoh__get_codebase_map",
			"mcp__pharaoh__get_module_context",
			"mcp__pharaoh__search_functions",
			"mcp__pharaoh__get_blast_radius",
			"mcp__pharaoh__get_unused_code",
			"mcp__pharaoh__get_issue",
			"mcp__pharaoh__pharaoh_recon",
			"mcp__pharaoh__pharaoh_account",
			"mcp__pharaoh__pharaoh_setup",
		]);
	});

	// Breaks when a tool that changes something (pharaoh_manage_repo) is
	// allow-listed, or a read-only tool is left out and prompts for nothing.
	it("allow-lists exactly the bundled catalog's read-only tools", () => {
		const catalog = JSON.parse(
			readFileSync(join(__dirname, "..", "inspect-tools.json"), "utf-8"),
		) as { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] };
		const readOnly = catalog.tools
			.filter((t) => t.annotations?.readOnlyHint === true)
			.map((t) => `mcp__pharaoh__${t.name}`);
		expect([...PHARAOH_ALLOW_RULES].sort()).toEqual(readOnly.sort());
		expect(catalog.tools.map((t) => t.name)).toContain("pharaoh_manage_repo");
	});

	it("does not create settings.json when the user has none", () => {
		expect(allowReadTools(home)).toBe("no-settings");
		expect(existsSync(settingsPath)).toBe(false);
	});

	it("replaces the blanket mcp__pharaoh rule an earlier version wrote", () => {
		writeFileSync(
			settingsPath,
			JSON.stringify({ permissions: { allow: ["Bash(ls:*)", "mcp__pharaoh", "mcp__pencil"] } }),
		);

		expect(allowReadTools(home)).toBe("migrated");

		expect(readAllow()).toEqual(["Bash(ls:*)", "mcp__pencil", ...PHARAOH_ALLOW_RULES]);
	});

	it("is idempotent and preserves every other setting", () => {
		const existing = {
			hooks: { PreToolUse: [{ matcher: "Grep", hooks: [] }] },
			permissions: { allow: ["mcp__pencil"], deny: ["Bash(rm -rf)"] },
			enabledPlugins: { "some-plugin": true },
			effortLevel: "high",
		};
		writeFileSync(settingsPath, JSON.stringify(existing));

		expect(allowReadTools(home)).toBe("added");
		expect(allowReadTools(home)).toBe("current");

		const settings = JSON.parse(readFileSync(settingsPath, "utf-8")) as typeof existing;
		expect(settings.hooks).toEqual(existing.hooks);
		expect(settings.permissions.allow).toEqual(["mcp__pencil", ...PHARAOH_ALLOW_RULES]);
		expect(settings.permissions.deny).toEqual(["Bash(rm -rf)"]);
		expect(settings.enabledPlugins).toEqual({ "some-plugin": true });
		expect(settings.effortLevel).toBe("high");
	});

	it("leaves a corrupted settings.json alone", () => {
		writeFileSync(settingsPath, "not valid json {{{");

		expect(allowReadTools(home)).toBe("error");
		expect(readFileSync(settingsPath, "utf-8")).toBe("not valid json {{{");
	});
	it("rolls back newly allowed rules if committing their ownership receipt fails", () => {
		const original = JSON.stringify({
			permissions: { allow: [PHARAOH_ALLOW_RULES[0], "Bash(ls:*)"] },
		});
		writeFileSync(settingsPath, original);
		expect(allowReadTools(home)).toBe("added");
		const receipt = join(home, ".pharaoh", "claude-extras-v1.json");
		const before = readFileSync(receipt, "utf8");
		writeFileSync(settingsPath, original);
		vi.mocked(renameSync).mockImplementationOnce(() => {
			throw new Error("receipt disk failure");
		});
		expect(allowReadTools(home)).toBe("error");
		expect(readFileSync(settingsPath, "utf8")).toBe(original);
		expect(readFileSync(receipt, "utf8")).toBe(before);
		expect(allowReadTools(home)).toBe("added");
		uninstallClaudePlugin(home, NO_CLI.claude);
		expect(readAllow()).toEqual([PHARAOH_ALLOW_RULES[0], "Bash(ls:*)"]);
	});
});

describe("the shared coding-agent instruction consent", () => {
	const line =
		"In repos Pharaoh has mapped, before searching or reading files, ask Pharaoh where the relevant code is, what calls it, and whether what you need already exists.";
	let home: string;
	beforeEach(() => {
		home = makeTempHome();
		vi.stubEnv("CODEX_HOME", undefined);
		vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	it("adds the line for both verified clients without asking and preserves their instructions", async () => {
		mkdirSync(join(home, ".claude"));
		mkdirSync(join(home, ".codex"));
		const claude = join(home, ".claude", "CLAUDE.md");
		const codex = join(home, ".codex", "AGENTS.md");
		writeFileSync(claude, "My Claude rules.\n");
		writeFileSync(codex, "My Codex rules.");
		const ask = vi.fn(async () => true);
		const results = await offerAgentInstructionLines(["claude-code", "codex"], ask, true, home);
		expect(ask).not.toHaveBeenCalled();
		expect(results.map((result) => result.outcome)).toEqual(["added", "added"]);
		expect(readFileSync(claude, "utf-8")).toContain(`My Claude rules.\n<!-- pharaoh-mcp:start`);
		expect(readFileSync(codex, "utf-8")).toContain(`My Codex rules.\n<!-- pharaoh-mcp:start+nl`);
		expect(readFileSync(codex, "utf-8")).toContain(line);
		ask.mockClear();
		expect(
			(await offerAgentInstructionLines(["claude-code", "codex"], ask, true, home)).map(
				(result) => result.outcome,
			),
		).toEqual(["current", "current"]);
		expect(ask).not.toHaveBeenCalled();
		uninstallClaudePlugin(home, NO_CLI.claude);
		expect(readFileSync(claude, "utf-8")).toBe("My Claude rules.\n");
		expect(readFileSync(codex, "utf-8")).toBe("My Codex rules.");
	});

	it("honors CODEX_HOME and only touches requested clients", async () => {
		const configured = join(home, "codex-config");
		vi.stubEnv("CODEX_HOME", configured);
		const result = await offerAgentInstructionLines(["codex"], async () => true, true, home);
		expect(result[0]).toMatchObject({
			client: "codex",
			path: join(configured, "AGENTS.md"),
			outcome: "added",
		});
		expect(readFileSync(join(configured, "AGENTS.md"), "utf-8")).toContain(line);
		expect(existsSync(join(home, ".codex"))).toBe(false);
		expect(existsSync(join(home, ".claude"))).toBe(false);
	});

	it("writes to a nonempty Codex global override without changing AGENTS.md", async () => {
		mkdirSync(join(home, ".codex"));
		const agents = join(home, ".codex", "AGENTS.md");
		const override = join(home, ".codex", "AGENTS.override.md");
		writeFileSync(agents, "Regular rules.\n");
		writeFileSync(override, "Override rules.\n");
		const ask = vi.fn(async (_question: string) => true);
		const result = await offerAgentInstructionLines(["codex"], ask, true, home);
		expect(result[0]).toMatchObject({ path: override, outcome: "added" });
		expect(readFileSync(override, "utf-8")).toContain(line);
		expect(readFileSync(agents, "utf-8")).toBe("Regular rules.\n");
	});

	it.each(["", " \n\t"])("falls back to AGENTS.md for an empty override %j", async (contents) => {
		mkdirSync(join(home, ".codex"));
		const override = join(home, ".codex", "AGENTS.override.md");
		writeFileSync(override, contents);
		const result = await offerAgentInstructionLines(["codex"], async () => true, true, home);
		expect(result[0]).toMatchObject({ path: join(home, ".codex", "AGENTS.md"), outcome: "added" });
		expect(readFileSync(override, "utf-8")).toBe(contents);
	});

	it("preserves an unsafe override and reports attention instead of trusting AGENTS.md", async () => {
		mkdirSync(join(home, ".codex"));
		const agents = join(home, ".codex", "AGENTS.md");
		const override = join(home, ".codex", "AGENTS.override.md");
		const target = join(home, "override.md");
		writeFileSync(agents, line + "\n");
		writeFileSync(target, "Private override rules.\n");
		symlinkSync(target, override);
		const ask = vi.fn(async () => true);
		const result = await offerAgentInstructionLines(["codex"], ask, true, home);
		expect(result[0]).toMatchObject({ path: override, outcome: "kept" });
		expect(describeAgentInstructionOutcome(result[0])).toContain("need attention");
		expect(ask).not.toHaveBeenCalled();
		expect(readFileSync(agents, "utf-8")).toBe(line + "\n");
		expect(readFileSync(target, "utf-8")).toBe("Private override rules.\n");
	});

	it.skipIf(process.getuid?.() === 0)(
		"preserves an unreadable higher-priority override",
		async () => {
			mkdirSync(join(home, ".codex"));
			const override = join(home, ".codex", "AGENTS.override.md");
			writeFileSync(override, "Private override rules.\n");
			chmodSync(override, 0o000);
			try {
				const ask = vi.fn(async () => true);
				expect((await offerAgentInstructionLines(["codex"], ask, true, home))[0]).toMatchObject({
					path: override,
					outcome: "kept",
				});
				expect(ask).not.toHaveBeenCalled();
				expect(existsSync(join(home, ".codex", "AGENTS.md"))).toBe(false);
			} finally {
				chmodSync(override, 0o600);
			}
			expect(readFileSync(override, "utf-8")).toBe("Private override rules.\n");
		},
	);

	it("cleans unchanged managed blocks from both global filenames when selection changes", async () => {
		mkdirSync(join(home, ".codex"));
		const agents = join(home, ".codex", "AGENTS.md");
		const override = join(home, ".codex", "AGENTS.override.md");
		writeFileSync(agents, "Regular rules.\n");
		await offerAgentInstructionLines(["codex"], async () => true, true, home);
		writeFileSync(override, "Override rules.\n");
		const ask = vi.fn(async () => true);
		expect((await offerAgentInstructionLines(["codex"], ask, true, home))[0]).toMatchObject({
			path: override,
			outcome: "added",
		});
		expect(ask).not.toHaveBeenCalled();
		uninstallClaudePlugin(home, NO_CLI.claude);
		expect(readFileSync(agents, "utf-8")).toBe("Regular rules.\n");
		expect(readFileSync(override, "utf-8")).toBe("Override rules.\n");
	});

	it("adds the line without a terminal", async () => {
		const ask = vi.fn(async () => false);
		expect((await offerAgentInstructionLines(["claude-code"], ask, false, home))[0].outcome).toBe(
			"added",
		);
		expect(readFileSync(join(home, ".claude", "CLAUDE.md"), "utf-8")).toContain(line);
		expect(ask).not.toHaveBeenCalled();
	});

	// Breaks when: a saved no (plain or Codex JSON) no longer stops the write, --clean or
	// --logout forgets a no, or a line removed by hand after a yes is added back.
	it.each([
		["claude-code", "claude-md-answer", "no\n"],
		["codex", "codex-agents-answer", "no\n"],
		["codex", "codex-agents-answer", '{"answer":"no","path":"/elsewhere/AGENTS.md"}\n'],
	] as const)("a saved %s no %j stands, through cleanup too", async (client, file, saved) => {
		const answer = join(home, ".pharaoh", file);
		mkdirSync(join(home, ".pharaoh"), { recursive: true });
		writeFileSync(answer, saved);
		for (let run = 0; run < 2; run++) {
			expect(
				(await offerAgentInstructionLines([client], async () => true, true, home))[0],
			).toMatchObject({
				outcome: "answered",
			});
			uninstallClaudePlugin(home, NO_CLI.claude);
			expect(readFileSync(answer, "utf-8")).toBe(saved);
		}
		expect(existsSync(join(home, ".claude", "CLAUDE.md"))).toBe(false);
		expect(existsSync(join(home, ".codex", "AGENTS.md"))).toBe(false);
	});

	it("never adds back a line removed by hand, and cleanup forgets only the yes", async () => {
		const clients = ["claude-code", "codex"] as const;
		const files = [join(home, ".claude", "CLAUDE.md"), join(home, ".codex", "AGENTS.md")];
		await offerAgentInstructionLines(clients, async () => true, true, home);
		for (const file of files) writeFileSync(file, "My own rules.\n");
		expect(
			(await offerAgentInstructionLines(clients, async () => true, true, home)).map(
				(result) => result.outcome,
			),
		).toEqual(["answered", "answered"]);
		for (const file of files) expect(readFileSync(file, "utf-8")).toBe("My own rules.\n");
		uninstallClaudePlugin(home, NO_CLI.claude);
		expect(existsSync(join(home, ".pharaoh", "claude-md-answer"))).toBe(false);
		expect(existsSync(join(home, ".pharaoh", "codex-agents-answer"))).toBe(false);
		expect(
			(await offerAgentInstructionLines(clients, async () => true, true, home)).map(
				(result) => result.outcome,
			),
		).toEqual(["added", "added"]);
	});

	it.skipIf(typeof process.getuid !== "function")(
		"offers pilot delegation separately per client and preserves declines and manual removal",
		async () => {
			const clients = ["claude-code", "codex"] as const;
			mkdirSync(join(home, ".claude"));
			mkdirSync(join(home, ".codex"));
			const claude = join(home, ".claude", "CLAUDE.md");
			const codex = join(home, ".codex", "AGENTS.md");
			writeFileSync(claude, "Claude policy.");
			writeFileSync(codex, "Codex policy.");
			await offerAgentInstructionLines(clients, async () => true, true, home);
			const originalClaude = readFileSync(claude, "utf-8");
			const originalCodex = readFileSync(codex, "utf-8");
			const pilot = (ask: (question: string) => Promise<boolean>, terminal = true) =>
				offerAgentInstructionLines(clients, ask, terminal, home, "pharaoh-native-delegation-v1");
			const ask = vi.fn(async (question: string) => question.includes(claude));

			expect((await pilot(ask, false)).map((result) => result.outcome)).toEqual([
				"no-terminal",
				"no-terminal",
			]);
			expect(ask).not.toHaveBeenCalled();
			expect((await pilot(ask)).map((result) => result.outcome)).toEqual(["added", "declined"]);
			expect(ask).toHaveBeenCalledTimes(2);
			expect(ask.mock.calls[0][0]).toContain("[y/N]");
			expect(ask.mock.calls[0][0]).not.toContain(codex);
			expect(ask.mock.calls[1][0]).not.toContain(claude);
			expect(readFileSync(claude, "utf-8")).toContain("clear independent outcome");
			expect(readFileSync(codex, "utf-8")).toBe(originalCodex);
			ask.mockClear();
			expect((await pilot(ask)).map((result) => result.outcome)).toEqual(["current", "answered"]);
			writeFileSync(claude, originalClaude);
			expect((await pilot(ask)).map((result) => result.outcome)).toEqual(["answered", "answered"]);
			expect(ask).not.toHaveBeenCalled();
			expect(readFileSync(claude, "utf-8")).toBe(originalClaude);
		},
	);

	it.skipIf(typeof process.getuid !== "function")(
		"cleans untouched pilot and lookup blocks and allows managed guidance to be reapplied",
		async () => {
			const clients = ["claude-code", "codex"] as const;
			mkdirSync(join(home, ".claude"));
			mkdirSync(join(home, ".codex"));
			const claude = join(home, ".claude", "CLAUDE.md");
			const codex = join(home, ".codex", "AGENTS.md");
			writeFileSync(claude, "Claude policy.");
			writeFileSync(codex, "Codex policy.");
			await offerAgentInstructionLines(clients, async () => true, true, home);
			await offerAgentInstructionLines(
				clients,
				async () => true,
				true,
				home,
				"pharaoh-native-delegation-v1",
			);
			const edited = readFileSync(codex, "utf-8").replace(
				"clear independent outcome",
				"reviewed outcome",
			);
			writeFileSync(codex, edited);

			uninstallClaudePlugin(home, NO_CLI.claude);
			expect(readFileSync(claude, "utf-8")).toBe("Claude policy.");
			expect(readFileSync(codex, "utf-8")).toContain("reviewed outcome");
			expect(readFileSync(codex, "utf-8")).not.toContain(line);
			const ask = vi.fn(async () => true);
			const [result] = await offerAgentInstructionLines(
				["claude-code"],
				ask,
				true,
				home,
				"pharaoh-native-delegation-v1",
			);
			expect(result.outcome).toBe("added");
			expect(ask).toHaveBeenCalledTimes(1);
		},
	);

	it.skipIf(typeof process.getuid !== "function")(
		"can retry an affirmative answer after an instruction write fails",
		async () => {
			mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
			mkdirSync(join(home, ".codex"));
			const path = join(home, ".codex", "AGENTS.md");
			const original = "a".repeat(64 * 1024);
			writeFileSync(path, original);
			const ask = vi.fn(async () => true);
			const offer = () =>
				offerAgentInstructionLines(["codex"], ask, true, home, "pharaoh-native-delegation-v1");
			expect((await offer())[0].outcome).toBe("failed");
			expect(readFileSync(path, "utf8")).toBe(original);
			writeFileSync(path, "Code policy.\n");
			expect((await offer())[0].outcome).toBe("added");
			expect(ask).toHaveBeenCalledTimes(2);
		},
	);

	it.skipIf(typeof process.getuid !== "function")(
		"ignores pilot-only guidance in the legacy instruction classifier",
		async () => {
			mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
			const results = await offerAgentInstructionLines(
				["claude-code"],
				async () => true,
				true,
				home,
				"pharaoh-native-delegation-v1",
			);
			expect(results[0].outcome).toBe("added");
			expect(instructionStates("claude-code", home, home, {})).toEqual({
				user: "none",
				managed: "absent",
				project: "unknown",
			});
		},
	);

	it.skipIf(typeof process.getuid !== "function")(
		"honors a new Codex override during pilot consent",
		async () => {
			mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
			mkdirSync(join(home, ".codex"));
			const codex = join(home, ".codex", "AGENTS.md");
			const override = join(home, ".codex", "AGENTS.override.md");
			writeFileSync(codex, "Codex policy.");
			const [result] = await offerAgentInstructionLines(
				["codex"],
				async () => {
					writeFileSync(override, "Keep the task in one agent.");
					return true;
				},
				true,
				home,
				"pharaoh-native-delegation-v1",
			);
			expect(result.outcome).toBe("kept");
			expect(readFileSync(codex, "utf-8")).toBe("Codex policy.");
			expect(readFileSync(override, "utf-8")).toBe("Keep the task in one agent.");
		},
	);

	it.skipIf(typeof process.getuid !== "function")(
		"removes only the selected Global client's pilot guidance on scoped cleanup",
		async () => {
			const clients = ["claude-code", "codex"] as const;
			await offerAgentInstructionLines(clients, async () => true, true, home);
			await offerAgentInstructionLines(
				clients,
				async () => true,
				true,
				home,
				"pharaoh-native-delegation-v1",
			);
			const codex = join(home, ".codex", "AGENTS.md");
			const claude = join(home, ".claude", "CLAUDE.md");
			const before = readFileSync(claude, "utf-8");
			expect(cleanupInstallExtras({ kind: "global" }, ["codex"], home)).toEqual([]);
			expect(readFileSync(codex, "utf-8")).toContain(line);
			expect(readFileSync(codex, "utf-8")).not.toContain("pharaoh-native-delegation-v1:start");
			expect(readFileSync(claude, "utf-8")).toBe(before);
		},
	);

	it.skipIf(typeof process.getuid !== "function")(
		"cleans the recorded pilot profile and keeps removing managed skills if guidance is unsafe",
		async () => {
			mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
			const first = join(home, "first-codex");
			const second = join(home, "second-codex");
			mkdirSync(first);
			mkdirSync(second);
			const firstPath = join(first, "AGENTS.md");
			const secondPath = join(second, "AGENTS.md");
			writeFileSync(firstPath, "First profile.");
			writeFileSync(secondPath, "Second profile.");
			const offer = () =>
				offerAgentInstructionLines(
					["codex"],
					async () => true,
					true,
					home,
					"pharaoh-native-delegation-v1",
				);
			vi.stubEnv("CODEX_HOME", first);
			expect((await offer())[0].outcome).toBe("added");
			vi.stubEnv("CODEX_HOME", second);
			expect(cleanupInstallExtras({ kind: "global" }, ["codex"], home)).toEqual([]);
			expect(readFileSync(firstPath, "utf8")).toBe("First profile.");
			expect(readFileSync(secondPath, "utf8")).toBe("Second profile.");

			expect((await offer())[0].outcome).toBe("added");
			const edited = readFileSync(secondPath, "utf8").replace(
				"clear independent outcome",
				"reviewed outcome",
			);
			writeFileSync(secondPath, edited);
			managedSkill(join(home, ".agents", "skills", "pharaoh-plan"), "plan");
			const skill = join(home, ".agents", "skills", "pharaoh-plan", "SKILL.md");
			expect(cleanupInstallExtras({ kind: "global" }, ["codex"], home)).toEqual([
				expect.stringContaining("could not safely remove codex pilot"),
			]);
			expect(readFileSync(secondPath, "utf8")).toBe(edited);
			expect(existsSync(skill)).toBe(false);
		},
	);

	it("preserves symlinks, invalid UTF-8 and broken managed blocks", async () => {
		mkdirSync(join(home, ".codex"));
		const agents = join(home, ".codex", "AGENTS.md");
		const target = join(home, "mine.md");
		writeFileSync(target, "mine\n");
		symlinkSync(target, agents);
		const ask = vi.fn(async () => true);
		expect((await offerAgentInstructionLines(["codex"], ask, true, home))[0].outcome).toBe("kept");
		expect(readFileSync(target, "utf-8")).toBe("mine\n");
		rmSync(agents);
		for (const content of [
			Buffer.from([0xff, 0xfe]),
			Buffer.from("<!-- pharaoh-mcp:start -->\nMissing end.\n"),
		]) {
			writeFileSync(agents, content);
			expect((await offerAgentInstructionLines(["codex"], ask, true, home))[0].outcome).toBe(
				"kept",
			);
			expect(readFileSync(agents)).toEqual(content);
		}
		expect(ask).not.toHaveBeenCalled();
	});

	it("cleanup preserves a changed Codex managed block and the user's lines around it", async () => {
		await offerAgentInstructionLines(["codex"], async () => true, true, home);
		const agents = join(home, ".codex", "AGENTS.md");
		const changed = `My rules.\n${readFileSync(agents, "utf-8").replace(line, "My own Pharaoh instruction.")}Below.\n`;
		writeFileSync(agents, changed);
		uninstallClaudePlugin(home, NO_CLI.claude);
		expect(readFileSync(agents, "utf-8")).toBe(changed);
	});
});

// ── The Pharaoh-first line in ~/.claude/CLAUDE.md ───────────────────
//
// Breaks when: the line is written without a yes, on a proxy start or without
// a terminal; a re-run asks again, duplicates the block or ignores a no; the
// user's text around the block changes; a symlink is written through; or
// --clean/--logout (uninstallClaudePlugin) leaves the file other than it was.

describe("the Pharaoh-first line in ~/.claude/CLAUDE.md (interactive setup only)", () => {
	const LINE =
		"In repos Pharaoh has mapped, before searching or reading files, ask Pharaoh where the relevant code is, what calls it, and whether what you need already exists.";
	const START =
		"<!-- pharaoh-mcp:start (managed by npx @pharaoh-so/mcp; --clean or --logout removes it) -->";
	const BLOCK = `${START}\n${LINE}\n<!-- pharaoh-mcp:end -->\n`;
	let home: string;
	let claudeMd: string;
	let answer: string;

	beforeEach(() => {
		home = makeTempHome();
		mkdirSync(join(home, ".claude"), { recursive: true });
		claudeMd = join(home, ".claude", "CLAUDE.md");
		answer = join(home, ".pharaoh", "claude-md-answer");
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	/** A prompt stand-in that gives `reply` and counts how often it was asked. */
	const prompt = (reply: boolean | null) => {
		const asked = { count: 0 };
		const ask = async () => {
			asked.count++;
			return reply;
		};
		return { asked, ask };
	};
	const offer = (reply: boolean | null, terminal = true) => {
		const p = prompt(reply);
		return offerClaudeMdLine(p.ask, terminal, home).then((outcome) => ({ outcome, ...p.asked }));
	};
	const clean = () => uninstallClaudePlugin(home, NO_CLI.claude);

	it("asks once and writes the block; a re-run asks nothing and changes nothing", async () => {
		expect(await offer(true)).toEqual({ outcome: "added", count: 1 });
		expect(readFileSync(claudeMd, "utf-8")).toBe(BLOCK);
		expect((statSync(answer).mode & 0o777).toString(8)).toBe("600");

		expect(await offer(true)).toEqual({ outcome: "current", count: 0 });
		expect(readFileSync(claudeMd, "utf-8")).toBe(BLOCK);
	});

	it.each([
		["ending in a newline", "# Mine\n\nKeep this.\n", `# Mine\n\nKeep this.\n${BLOCK}`],
		[
			"with no final newline",
			"Keep this.",
			`Keep this.\n${START.replace("start", "start+nl")}\n${LINE}\n<!-- pharaoh-mcp:end -->\n`,
		],
		["that is empty", "", BLOCK],
	])("keeps the user's file %s, and --clean/--logout restore it byte for byte", async (_, mine, withBlock) => {
		writeFileSync(claudeMd, mine);

		expect((await offer(true)).outcome).toBe("added");
		expect(readFileSync(claudeMd, "utf-8")).toBe(withBlock);

		clean();
		expect(readFileSync(claudeMd, "utf-8")).toBe(mine);
		expect(existsSync(answer)).toBe(false);
	});

	it("replaces a stale block in place without asking, and its removal leaves the text around it", async () => {
		writeFileSync(
			claudeMd,
			"above\n<!-- pharaoh-mcp:start (old) -->\nOld line.\n<!-- pharaoh-mcp:end -->\nbelow\n",
		);

		expect(await offer(false)).toEqual({ outcome: "updated", count: 0 });
		expect(readFileSync(claudeMd, "utf-8")).toBe(
			`above\n<!-- pharaoh-mcp:start (old) -->\n${LINE}\n<!-- pharaoh-mcp:end -->\nbelow\n`,
		);

		clean();
		expect(readFileSync(claudeMd, "utf-8")).toBe("above\nbelow\n");
	});

	it("keeps the user's lines apart when they wrote below a block that added a newline", async () => {
		writeFileSync(claudeMd, "Keep this.");
		await offer(true);
		appendFileSync(claudeMd, "Mine below.\n");

		clean();
		expect(readFileSync(claudeMd, "utf-8")).toBe("Keep this.\nMine below.\n");
	});

	it("reads the file again after the answer: an edit made meanwhile stays, a symlink swapped in is refused", async () => {
		writeFileSync(claudeMd, "before\n");
		const editWhileAsking = async () => {
			appendFileSync(claudeMd, "meanwhile\n");
			return true;
		};
		expect(await offerClaudeMdLine(editWhileAsking, true, home)).toBe("added");
		expect(readFileSync(claudeMd, "utf-8")).toBe(`before\nmeanwhile\n${BLOCK}`);

		clean();
		const target = join(home, "elsewhere.md");
		writeFileSync(target, "target\n");
		const swapWhileAsking = async () => {
			rmSync(claudeMd);
			symlinkSync(target, claudeMd);
			return true;
		};
		writeFileSync(claudeMd, "");
		expect(await offerClaudeMdLine(swapWhileAsking, true, home)).toBe("kept");
		expect(readFileSync(target, "utf-8")).toBe("target\n");
	});

	it.skipIf(process.getuid?.() === 0)(
		"a write error never stops setup, --clean or --logout, and saves no answer",
		async () => {
			chmodSync(join(home, ".claude"), 0o555);
			expect(await offer(true)).toEqual({ outcome: "failed", count: 1 });
			expect(existsSync(answer)).toBe(false);
			expect(describeClaudeMdOutcome("failed")).toContain(LINE);
			chmodSync(join(home, ".claude"), 0o755);

			expect(await offer(true)).toEqual({ outcome: "added", count: 1 });
			chmodSync(claudeMd, 0o444);
			expect(() => clean()).not.toThrow();
			expect(readFileSync(claudeMd, "utf-8")).toBe(BLOCK);
		},
	);

	it("says nothing when the user's own text already has the line", async () => {
		writeFileSync(claudeMd, `My rules.\n${LINE}\n`);

		expect(await offer(true)).toEqual({ outcome: "current", count: 0 });
		clean();
		expect(readFileSync(claudeMd, "utf-8")).toBe(`My rules.\n${LINE}\n`);
	});

	it("SC-7: never writes through a symlink, and leaves a broken block alone", async () => {
		const target = join(home, "dotfiles.md");
		writeFileSync(target, `mine\n${BLOCK}`);
		symlinkSync(target, claudeMd);
		expect(await offer(true)).toEqual({ outcome: "kept", count: 0 });
		expect(describeClaudeMdOutcome("kept")).toContain(LINE);
		clean();
		expect(readFileSync(target, "utf-8")).toBe(`mine\n${BLOCK}`);

		rmSync(claudeMd);
		const END = "<!-- pharaoh-mcp:end -->\n";
		for (const broken of [`${START}\nno end\n`, `${END}x\n${START}\n`, `${BLOCK}${BLOCK}`]) {
			writeFileSync(claudeMd, broken);
			expect(await offer(true)).toEqual({ outcome: "kept", count: 0 });
			clean();
			expect(readFileSync(claudeMd, "utf-8")).toBe(broken);
		}

		const dotfiles = join(home, "dotfiles-claude");
		rmSync(join(home, ".claude"), { recursive: true });
		mkdirSync(dotfiles);
		symlinkSync(dotfiles, join(home, ".claude"));
		expect(await offer(true)).toEqual({ outcome: "kept", count: 0 });
		expect(existsSync(join(dotfiles, "CLAUDE.md"))).toBe(false);
	});

	it("writes nothing on a no, and never asks or suggests the line again", async () => {
		expect(await offer(false)).toEqual({ outcome: "declined", count: 1 });
		expect(existsSync(claudeMd)).toBe(false);

		expect(await offer(true)).toEqual({ outcome: "answered", count: 0 });
		expect(existsSync(claudeMd)).toBe(false);

		symlinkSync(join(home, "elsewhere.md"), claudeMd);
		expect(await offer(true)).toEqual({ outcome: "answered", count: 0 });
	});

	it("asks nothing and writes nothing without a terminal, on EOF, without ~/.claude, or on a proxy start", async () => {
		expect(await offer(true, false)).toEqual({ outcome: "no-terminal", count: 0 });
		expect(await offer(null)).toEqual({ outcome: "cancelled", count: 1 });
		expect(existsSync(claudeMd) || existsSync(answer)).toBe(false);

		runInstallSkills(home, NO_CLI);
		expect(existsSync(claudeMd)).toBe(false);

		rmSync(join(home, ".claude"), { recursive: true });
		expect(await offer(true)).toEqual({ outcome: "no-claude", count: 0 });
		expect(existsSync(join(home, ".claude"))).toBe(false);
	});

	it("askYesNo: Enter is yes, n is no, anything else asks again, EOF is no answer", async () => {
		const reply = async (input: string, end = false, defaultAnswer = true) => {
			const stdin = new PassThrough();
			const answer = askYesNo("Add it? ", stdin, new PassThrough(), defaultAnswer);
			stdin.write(input);
			if (end) stdin.end();
			return answer;
		};
		expect(await reply("\n")).toBe(true);
		expect(await reply("\n", false, false)).toBe(false);
		expect(await reply("N\n")).toBe(false);
		expect(await reply("maybe\n", true)).toBe(null);
	});

	it.each([
		40, 35,
	])("keeps every row of long details and a copyable link on %i×5 terminals", async (columns) => {
		const input = new PassThrough();
		const screen = Object.assign(new PassThrough(), { columns, rows: 5 });
		const url = "https://pharaoh.so/docs/use-pharaoh/handoff";
		const prose = "Complete setup. ".repeat(7) + "Continue.";
		const details = columns === 40 ? [prose, url] : [prose.slice(0, 96) + url];
		const choice = pickOption("Start", ["Agent", "Skip"], input, screen, details);
		input.write("djd\r");
		expect(await choice).toBe(0);
		const pages = screen
			.read()
			.toString()
			.split("\x1b[H\x1b[0J")
			.slice(1)
			.map((page: string) => page.split("\n\n")[0]);
		expect(pages).toHaveLength(2);
		for (const page of pages) {
			const rows = page
				.split("\n")
				.reduce((n: number, line: string) => n + Math.ceil(line.length / columns), 0);
			expect(rows).toBeLessThanOrEqual(3);
		}
		expect(pages.join("").replaceAll("\n", "")).toBe(details.join(""));
		expect(pages[1]).toContain(url);
	});

	it("pickOption: arrows and Enter pick, a number picks at once, n skips, and the menu erases itself", async () => {
		const options = ["Claude Code", "Codex", "Skip"];
		const pick = async (keys: string) => {
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			const answer = pickOption("Try Pharaoh in:", options, stdin, stdout, ["Details"]);
			if (keys === "escape") stdin.emit("keypress", undefined, { name: "escape" });
			else if (keys === "interrupt") {
				stdin.write("d");
				const exit = vi.spyOn(process, "exit").mockImplementation(() => {
					throw new Error("exit fixture");
				});
				try {
					expect(() => stdin.emit("keypress", undefined, { ctrl: true, name: "c" })).toThrow(
						"exit fixture",
					);
					expect(exit).toHaveBeenCalledWith(130);
				} finally {
					exit.mockRestore();
				}
			} else stdin.write(keys);
			stdin.end();
			const result = await answer;
			const drawn = stdout.read().toString();
			expect(stdout.listenerCount("resize")).toBe(0);
			expect(drawn.endsWith("\x1b[3A\r\x1b[0J\x1b[?25h")).toBe(true);
			return { answer: result, drawn };
		};
		const interrupt = await pick("interrupt");
		expect(interrupt.answer).toBeNull();
		expect(interrupt.drawn).toContain("\x1b[?1049l");
		expect((await pick("3")).answer).toBe(2);
		expect((await pick("escape")).answer).toBe(-1);
		expect((await pick("")).answer).toBeNull();
		expect((await pick("\r")).answer).toBe(0);
		expect((await pick("\x1b[B\r")).answer).toBe(1);
		// Up from the first option wraps to the last.
		expect((await pick("\x1b[A\r")).answer).toBe(2);
		expect((await pick("jj\r")).answer).toBe(2);
		expect((await pick("2")).answer).toBe(1);
		expect((await pick("n")).answer).toBe(-1);
		// A number past the list and stray keys pick nothing; ended input is no answer.
		expect((await pick("9x")).answer).toBe(null);
		expect((await pick("\x1b[B\r")).drawn).toContain("❯ Codex");
	});

	it("askYesNo on a terminal drops an Enter pressed before the question showed", async () => {
		const tty = Object.assign(new PassThrough(), { isTTY: true });
		tty.write("\n");
		const answer = askYesNo("Add it? [Y/n] ", tty, new PassThrough());
		setTimeout(() => tty.write("n\n"), 150);
		expect(await answer).toBe(false);
	});
});

// ── Instruction state reported to Pharaoh ───────────────────────────
//
// Breaks when: file text leaves in the report, a stale block counts as the
// exact line, a big file or a FIFO stalls initialize instead of reading
// "unknown", a symlinked CLAUDE.md is skipped, or project files are read for a
// client not known to start the proxy in the project folder.

const SUGGESTED_LINE =
	"In repos Pharaoh has mapped, before searching or reading files, ask Pharaoh where the relevant code is, what calls it, and whether what you need already exists.";

describe("instruction state", () => {
	let home: string;
	const claudeMd = () => join(home, ".claude", "CLAUDE.md");
	/** The user-level part of the report; no client reads project files. */
	const user = () => {
		const { user, managed } = instructionStates(undefined, home, home);
		return { user, managed };
	};

	beforeEach(() => {
		home = makeTempHome();
		mkdirSync(join(home, ".claude"));
	});
	afterEach(() => rmSync(home, { recursive: true, force: true }));

	it.each([
		["no file", null, { user: "missing", managed: "absent" }],
		[
			"setup's block",
			`# mine\n<!-- pharaoh-mcp:start (managed) -->\n${SUGGESTED_LINE}\n<!-- pharaoh-mcp:end -->\n`,
			{ user: "exact", managed: "current" },
		],
		[
			"a stale block",
			"<!-- pharaoh-mcp:start (managed) -->\nAsk Pharaoh first.\n<!-- pharaoh-mcp:end -->\n",
			{ user: "mention", managed: "stale" },
		],
		[
			"the user's own routing",
			"## Code navigation: Pharaoh, then Grep\n",
			{ user: "mention", managed: "absent" },
		],
		["no mention", "Use pnpm.\n", { user: "none", managed: "absent" }],
		["text that reads like a state", "missing", { user: "none", managed: "absent" }],
		[
			"an oversized file",
			`pharaoh ${"x".repeat(64 * 1024)}`,
			{ user: "unknown", managed: "unknown" },
		],
	])("reads %s", (_name, text, expected) => {
		if (text !== null) writeFileSync(claudeMd(), text);
		expect(user()).toEqual(expected);
	});

	it("follows a symlink and never blocks on a FIFO", () => {
		const target = join(home, "shared-claude.md");
		writeFileSync(target, `${SUGGESTED_LINE}\n`);
		symlinkSync(target, claudeMd());
		expect(user().user).toBe("exact");
		rmSync(claudeMd());
		execFileSync("mkfifo", [claudeMd()]);
		expect(user()).toEqual({ user: "unknown", managed: "unknown" });
	});

	it("reads project files only at a git root, for a client known to start there, never sending text", () => {
		const project = join(home, "repo");
		const state = () => instructionStates("claude-code", project, home).project;
		mkdirSync(project);
		writeFileSync(join(project, "CLAUDE.md"), "Use pnpm.\n");
		expect(state()).toBe("unknown");
		mkdirSync(join(project, ".git"));
		expect(state()).toBe("none");
		writeFileSync(join(project, "AGENTS.md"), "Check Pharaoh before grepping. SENTINEL\n");
		writeFileSync(claudeMd(), "SENTINEL\n");
		const report = instructionStates("claude-code", project, home);
		expect(report).toEqual({ user: "none", managed: "absent", project: "mention" });
		expect(JSON.stringify(report)).not.toContain("SENTINEL");
		expect(instructionStates("cursor", project, home).project).toBe("unknown");
		expect(instructionStates("claude-code", home, home).project).toBe("unknown");
		// A folder where a file should be can't be read, even by root.
		rmSync(join(project, "AGENTS.md"));
		mkdirSync(join(project, "AGENTS.md"));
		writeFileSync(join(project, "CLAUDE.local.md"), `${SUGGESTED_LINE}\n`);
		expect(state()).toBe("exact");
		rmSync(join(project, "CLAUDE.local.md"));
		expect(state()).toBe("unknown");
		rmSync(join(project, "AGENTS.md"), { recursive: true });
		rmSync(join(project, "CLAUDE.md"));
		expect(state()).toBe("missing");
	});

	it("observes the configured Claude directory and keeps unreadable settings distinct from absence", () => {
		const configured = join(home, "configured-claude");
		mkdirSync(configured);
		writeFileSync(claudeMd(), `${SUGGESTED_LINE}\n`);
		writeFileSync(join(configured, "CLAUDE.md"), "PRIVATE-SENTINEL: Use pnpm.\n");
		const env = { CLAUDE_CONFIG_DIR: configured };
		expect(instructionStates(undefined, home, home, env)).toEqual({
			user: "none",
			managed: "absent",
			project: "unknown",
		});
		expect(claudePluginState(home, env)).toBe("absent");
		for (const settings of [
			"PRIVATE-SENTINEL",
			'{"enabledPlugins":{"pharaoh@pharaoh":"yes"}}',
			"x".repeat(65_537),
		]) {
			writeFileSync(join(configured, "settings.json"), settings);
			expect(claudePluginState(home, env)).toBe("unknown");
		}
		writeFileSync(join(configured, "settings.json"), '{"enabledPlugins":{"pharaoh@pharaoh":true}}');
		expect(claudePluginState(home, env)).toBe("enabled");
		expect(instructionStates(undefined, home, home, { CLAUDE_CONFIG_DIR: "relative" }).user).toBe(
			"unknown",
		);
		expect(claudePluginState(home, { CLAUDE_CONFIG_DIR: "relative" })).toBe("unknown");
	});
});
