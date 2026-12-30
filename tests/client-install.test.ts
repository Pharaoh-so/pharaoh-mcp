/** Installation fixtures use private homes and fake CLIs, never the operator's settings. */
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { worktreeRoots } from "../project-memory/install-scope.mjs";
import { deriveFeedCohortKey, readFeedSignInGeneration } from "../runtime/feed-identity.mjs";
import { feedRoot, writeFeedJSON } from "../runtime/feed-io.mjs";
import { createFeedStore } from "../runtime/feed-store.mjs";
import * as launcher from "../runtime/launcher-v1.mjs";
import { repairLocalWorktreeHooks, syncLocalWorktreeHooks } from "../runtime/runtime-hooks.mjs";
import {
	cleanupManagedClients,
	configureClients,
	desktopRestartable,
	discoverClients,
	freshRuntimeClients,
	legacyMigrations,
	moveToLauncher,
	preflightInstallScope,
	recordedLocalRoots,
	recoverClaudeDiscovery,
	resolveClaudeDispatch,
	restartDesktop,
	scopeInstallTargets,
	verifiedCodingClients,
} from "../src/client-install.js";
import { acquireCredentialsLock, saveAuthorizedCredentials } from "../src/credentials.js";
import { DEFAULT_MCP_URL } from "../src/helpers.js";
import type { ClientInstallOptions, ClientTarget, LaunchConfig } from "../src/install-types.js";
import { reconcileClaudeStartup, repairClaudeSession } from "../src/local-host.js";
import { claudeRecoveryCommand } from "../src/update.js";
import { fixtureCredentials, fixtureProof, server } from "./native-feed-test-support.js";

vi.mock("node:fs", async (load) => ({ ...(await load<object>()) }));

let home: string;
let launch: LaunchConfig;
let options: ClientInstallOptions;
const codingClients = ["claude-code", "codex"];
const bothConfigured = ["configured", "configured"];

function write(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

type Settings = Parameters<typeof configureClients>[2];
/** Default fixtures keep each case focused on the launch or settings it changes. */
function configure(targets: ClientTarget[], settings: Settings = options, runtime = launch) {
	return configureClients(targets, runtime, settings);
}
const writeJson = (path: string, value: unknown) => write(path, JSON.stringify(value));
const recordPath = () => join(home, ".pharaoh", "client-installations.json");
const snapshot = (...paths: string[]) => paths.map((path) => readFileSync(path, "utf8"));
const serverConfig = (pharaoh: unknown) => ({ mcpServers: { pharaoh } });
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const readToml = (path: string) => parseToml(readFileSync(path, "utf8"));
const packageRoot = () => join(home, "local", "Packages", WINDOWS_CLAUDE_PACKAGE.PackageFamilyName);
const packageConfig = () =>
	join(packageRoot(), "LocalCache", "Roaming", "Claude", "claude_desktop_config.json");

function expectNewCodex(targets: ClientTarget[], settings = options) {
	expect(targets).toEqual([codex()]);
	expect(configure(targets, settings)[0].status).toBe("configured");
	expect(readToml(codex().path)).toMatchObject({ mcp_servers: { pharaoh: launch } });
}

function unavailable(): never {
	throw new Error("CLI unavailable");
}

/** pgrep's answer when no process matches: it ran and exited 1. */
function noMatch(): never {
	throw Object.assign(new Error("no match"), { status: 1 });
}

function code(): ClientTarget {
	return { client: "claude-code", path: join(home, ".claude.json") };
}

function codex(): ClientTarget {
	return { client: "codex", path: join(home, ".codex", "config.toml") };
}

const localCodex = (version = "0.166.0") => ({ ...codex(), cli: "codex", version });

function chat(): ClientTarget {
	return {
		client: "claude-desktop",
		path: join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
	};
}

function cursor(): ClientTarget {
	return { client: "cursor", path: join(home, ".cursor", "mcp.json") };
}

/** Install's runtimes folder: the stable launcher, or one exact version's entry. */
function managed(version?: string, base = home): string {
	const root = join(base, ".pharaoh", "runtimes", "mcp");
	return version
		? join(root, version, "node_modules", "@pharaoh-so", "mcp", "dist", "index.js")
		: join(root, "launcher-v1.mjs");
}

const managedRuntime = (version?: string) => ({
	command: launch.command,
	args: [managed(version)],
});

/** The fixed Windows query is faked; no PowerShell or customer application is launched. */
function windowsOptions(
	packages: unknown,
	onQuery?: (args: readonly string[]) => void,
	codexPackages: unknown[] = [],
): ClientInstallOptions {
	const local = join(home, "local");
	const systemRoot = join(home, "Windows");
	mkdirSync(local, { recursive: true });
	const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	write(powershell, "fixture");
	return {
		...options,
		platform: "win32",
		env: { APPDATA: join(home, "roaming"), LOCALAPPDATA: local, SystemRoot: systemRoot },
		execute: (command, args) => {
			if (!command.endsWith("powershell.exe")) return unavailable();
			expect(command).toBe(powershell);
			if (args[4]?.includes("Get-AppxPackage -Name OpenAI.Codex -PackageTypeFilter Main"))
				return JSON.stringify(codexPackages);
			onQuery?.(args);
			return JSON.stringify(packages);
		},
	};
}

const WINDOWS_CLAUDE_PACKAGE = {
	Name: "Claude",
	PackageFamilyName: "Claude_pzs8sxrjxfjjc",
	Virtualization: "default",
};

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-client-install-")));
	launch = { command: join(home, "node"), args: [join(home, "runtime", "dist", "index.js")] };
	options = { home, platform: "darwin", env: { PATH: "" }, execute: unavailable };
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("independent client discovery", () => {
	it("finds both CLIs without memory credentials or a feature grant", () => {
		const execute = (command: string) => (command === "claude" ? "2.1.304" : "codex-cli 0.166.0");
		const targets = discoverClients({ ...options, execute });
		expect(targets.map(({ client }) => client)).toEqual(codingClients);
	});

	it("preserves version suffixes when identifying an exact CLI build", () => {
		const targets = discoverClients({
			...options,
			execute: (command) =>
				command === "claude" ? "2.1.328 (Claude Code)" : "codex-cli 0.166.0-rc.1+preview",
		});
		expect(targets.map(({ version }) => version)).toEqual(["2.1.328", "0.166.0-rc.1+preview"]);
	});

	it("finds desktop-only installations without requiring a CLI", () => {
		mkdirSync(join(home, "Applications", "Claude.app"), { recursive: true });
		mkdirSync(join(home, "Applications", "Codex.app"), { recursive: true });
		const targets = discoverClients(options);
		expect(targets.map(({ client }) => client)).toEqual(["claude-desktop", "claude-code", "codex"]);
		expect(targets.every(({ cli }) => cli === undefined)).toBe(true);
		expect(configure(targets).every(({ status }) => status === "configured")).toBe(true);
	});

	it("configures a fresh Codex installation bundled with ChatGPT Desktop", () => {
		const chatgpt = join(home, "Applications", "ChatGPT.app");
		mkdirSync(chatgpt, { recursive: true });
		expect(discoverClients(options)).toEqual([]);
		write(
			join(chatgpt, "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
			"bundled client fixture",
		);

		expectNewCodex(discoverClients(options));
	});

	it("does not create configurations for absent clients", () => {
		expect(discoverClients(options)).toEqual([]);
	});

	it("offers automatic runtime enrollment only before a first guarded registration", () => {
		const target = code();
		expect(freshRuntimeClients([target], options)).toEqual(["claude-code"]);
		expect(freshRuntimeClients([target], { ...options, platform: "win32" })).toEqual([]);
		write(target.path, '{"disabledMcpServers":["pharaoh"]}');
		expect(freshRuntimeClients([target], options)).toEqual([]);
		write(target.path, '{"projects":{"/repo":{"mcpServers":{"pharaoh":{"url":"custom"}}}}}');
		expect(freshRuntimeClients([target], options)).toEqual([]);
		write(target.path, "{}");
		expect(configure([target])[0]).toMatchObject({
			status: "configured",
			created: true,
		});
		expect(freshRuntimeClients([target], options)).toEqual([]);
		write(target.path, "{}");
		expect(freshRuntimeClients([target], options)).toEqual([]);
	});

	it("discovers Linux Desktop Chat and Code from the documented config directory", () => {
		const path = join(home, ".config", "Claude", "claude_desktop_config.json");
		write(path, '{"theme":"dark"}');
		const targets = discoverClients({ ...options, platform: "linux" });
		expect(targets.map(({ client }) => client)).toEqual(["claude-desktop", "claude-code"]);
		expect(targets[0].path).toBe(path);
		expect(configure(targets).map(({ status }) => status)).toEqual(bothConfigured);
		expect(readJson(path).theme).toBe("dark");
	});

	it("honors Linux XDG_CONFIG_HOME without reading a relative override", () => {
		const root = join(home, "xdg-config");
		mkdirSync(join(root, "Claude"), { recursive: true });
		const targets = discoverClients({
			...options,
			platform: "linux",
			env: { XDG_CONFIG_HOME: root },
		});
		expect(targets[0].path).toBe(join(root, "Claude", "claude_desktop_config.json"));
		expect(
			discoverClients({ ...options, platform: "linux", env: { XDG_CONFIG_HOME: "relative" } }),
		).toEqual([]);
	});

	it("honors explicit configuration roots", () => {
		const claudeRoot = join(home, "code profile");
		const codexRoot = join(home, "codex profile");
		mkdirSync(claudeRoot);
		mkdirSync(codexRoot);
		const targets = discoverClients({
			...options,
			env: { CLAUDE_CONFIG_DIR: claudeRoot, CODEX_HOME: codexRoot },
		});
		expect(targets.map(({ path }) => path)).toEqual([
			join(claudeRoot, ".claude.json"),
			join(codexRoot, "config.toml"),
		]);
	});

	it("reports a Windows packaged-app configuration as ambiguous", () => {
		const local = join(home, "local");
		mkdirSync(join(local, "Packages", "Anthropic.Claude_example"), { recursive: true });
		const targets = discoverClients({
			...options,
			platform: "win32",
			env: { APPDATA: join(home, "roaming"), LOCALAPPDATA: local },
		});
		expect(
			targets.find(({ client }) => client === "claude-desktop")?.ambiguousReason,
		).toBeDefined();
		expect(configure(targets)[0].status).toBe("ambiguous");
	});

	it("a relative override does not prevent discovery of another client", () => {
		mkdirSync(join(home, ".codex"));
		const targets = discoverClients({ ...options, env: { CLAUDE_CONFIG_DIR: "relative" } });
		expect(targets.map(({ client }) => client)).toEqual(codingClients);
		expect(targets[0].ambiguousReason).toBeDefined();
	});
});

describe("Windows Desktop package configuration", () => {
	it("configures the registered ChatGPT Store app before Codex creates its home", () => {
		const app = {
			Name: "OpenAI.Codex",
			PackageFamilyName: "OpenAI.Codex_2p2nqsd0c76g0",
			SignatureKind: "Developer",
		};
		const config = windowsOptions([], undefined, [app]);
		expect(configure(discoverClients(config), config)[0].status).toBe("ambiguous");
		app.SignatureKind = "Store";
		expectNewCodex(discoverClients(config), config);
	});

	it("uses a fixed trusted PowerShell query and the registered package's private config", () => {
		const config = windowsOptions([WINDOWS_CLAUDE_PACKAGE], (args) => {
			expect(args.slice(0, 4)).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
			expect(args[4]).toContain("Get-AppxPackage -Name Claude -PackageTypeFilter Main");
			expect(args[4]).toContain("Get-AppxPackageManifest");
			expect(args[4]).toContain("FileSystemWriteVirtualization");
			expect(args[4]).toContain("unvirtualizedResources");
			expect(args[4]).not.toContain(home);
		});
		const privatePath = packageConfig();
		const fallback = join(home, "roaming", "Claude", "claude_desktop_config.json");
		write(privatePath, '{"theme":"private"}');
		write(fallback, '{"theme":"real-appdata"}');
		const targets = discoverClients(config);
		expect(targets.map(({ client }) => client)).toEqual(["claude-desktop", "claude-code"]);
		expect(targets[0]).toMatchObject({ path: privatePath });
		expect(targets[0].ambiguousReason).toBeUndefined();
		expect(targets[1].shadowPath).toBe(privatePath);
		expect(configure(targets, config).map(({ status }) => status)).toEqual(bothConfigured);
		expect(readJson(privatePath).theme).toBe("private");
		expect(readFileSync(fallback, "utf8")).toBe('{"theme":"real-appdata"}');
	});

	it("ignores stale package folders when the current-user package query finds no install", () => {
		const config = windowsOptions([]);
		mkdirSync(packageRoot(), { recursive: true });
		expect(discoverClients(config)).toEqual([]);
	});

	it.each([
		"default",
		"disabled",
	])("uses APPDATA with %s virtualization and no usable private file", (virtualization) => {
		const config = windowsOptions([{ ...WINDOWS_CLAUDE_PACKAGE, Virtualization: virtualization }]);
		const privatePath = packageConfig();
		if (virtualization === "disabled") write(privatePath, '{"theme":"obsolete-private"}');
		const targets = discoverClients(config);
		expect(targets[0].path).toBe(join(home, "roaming", "Claude", "claude_desktop_config.json"));
		expect(targets[0].ambiguousReason).toBeUndefined();
		expect(configure(targets, config)[0].status).toBe("configured");
		if (virtualization === "disabled")
			expect(readFileSync(privatePath, "utf8")).toBe('{"theme":"obsolete-private"}');
	});

	it.each([
		[WINDOWS_CLAUDE_PACKAGE, WINDOWS_CLAUDE_PACKAGE],
		[{ ...WINDOWS_CLAUDE_PACKAGE, Virtualization: "unknown" }],
		[{ ...WINDOWS_CLAUDE_PACKAGE, PackageFamilyName: "../untrusted" }],
	])("keeps duplicate identities and unknown mappings ambiguous: %j", (...packages) => {
		const config = windowsOptions(packages);
		const targets = discoverClients(config);
		expect(targets[0].ambiguousReason).toBeDefined();
		expect(configure(targets, config)[0].status).toBe("ambiguous");
	});

	it("does not echo query secrets or guess from a stale package folder on failure", () => {
		const config = windowsOptions([], () => {
			throw Object.assign(new Error("private-query-canary"), { stderr: "private-query-canary" });
		});
		mkdirSync(packageRoot(), { recursive: true });
		const targets = discoverClients(config);
		expect(targets[0].ambiguousReason).toBeDefined();
		const outcomes = configure(targets, config);
		expect(outcomes[0].status).toBe("ambiguous");
		expect(JSON.stringify({ targets, outcomes })).not.toContain("private-query-canary");
	});
});

describe("registration ownership", () => {
	it("preserves custom and disabled JSON configurations byte for byte", () => {
		const first =
			'{"mcpServers":{"pharaoh":{"url":"https://custom.example/mcp"}},"theme":"dark"}\n';
		write(code().path, first);
		expect(configure([code()])[0].status).toBe("preserved-custom");
		expect(readFileSync(code().path, "utf8")).toBe(first);
		const second =
			'{"mcpServers":{"pharaoh":{"command":"npx","args":["@pharaoh-so/mcp@0.3.50"],"enabled":false}}}\n';
		write(code().path, second);
		expect(configure([code()], { ...options, migrateLegacy: true })[0].status).toBe(
			"preserved-disabled",
		);
		expect(readFileSync(code().path, "utf8")).toBe(second);
	});

	it("requires explicit migration of ambiguous exact-version NPX pins", () => {
		const old = { command: "npx", args: ["@pharaoh-so/mcp@0.3.50"] };
		writeJson(code().path, serverConfig(old));
		expect(legacyMigrations([code()], options)).toEqual([{ ...code(), launch: old }]);
		expect(configure([code()])[0]).toMatchObject({
			status: "preserved-custom",
			recovery: expect.stringContaining("--migrate-legacy"),
		});
		expect(configure([code()], { ...options, migrateLegacy: true })[0].status).toBe("configured");
		expect(configure([code()])[0].status).toBe("already-configured");
		const upgraded = { ...launch, args: [join(home, "runtime-next", "dist", "index.js")] };
		expect(configure([code()], options, upgraded)[0].status).toBe("configured");
		expect(readJson(code().path).mcpServers.pharaoh).toEqual(upgraded);
		// `claude mcp add` writes an empty env; an env with variables in it stays the person's.
		const added = { type: "stdio", ...old, env: {} };
		writeJson(code().path, serverConfig(added));
		expect(legacyMigrations([code()], options)).toEqual([{ ...code(), launch: old }]);
		writeJson(code().path, serverConfig({ ...added, env: { PHARAOH_X: "1" } }));
		expect(legacyMigrations([code()], options)).toEqual([]);
	});

	it("keeps project registrations and disabled choices while adding user scope", () => {
		const projects = {
			"/project": {
				disabledMcpServers: ["pharaoh"],
				mcpServers: { pharaoh: { url: "https://project.example/mcp" } },
			},
		};
		writeJson(code().path, {
			projects,
			mcpServers: { other: { command: "other" } },
			theme: "dark",
		});
		expect(configure([code()])[0].status).toBe("configured");
		expect(readJson(code().path)).toEqual({
			projects,
			theme: "dark",
			mcpServers: { other: { command: "other" }, pharaoh: launch },
		});
	});

	it.each([
		["custom", { url: "https://custom.example/mcp" }, "uses its retained custom"],
		["disabled", { disabled: true }, "keeps its disabled"],
	])("configures user scope while preserving %s Desktop registration", (_, fields, detail) => {
		const pharaoh = "url" in fields ? fields : { ...launch, ...fields };
		const desktop = JSON.stringify(serverConfig(pharaoh));
		write(chat().path, desktop);
		const target = { ...code(), shadowPath: chat().path };
		const notice = expect.stringContaining(`Desktop Code ${detail} Desktop registration`);
		expect(configure([target])[0]).toMatchObject({
			status: "configured",
			detail: notice,
			notices: [{ kind: "action", text: notice }],
		});
		expect(readJson(code().path).mcpServers.pharaoh).toEqual(launch);
		expect(readFileSync(chat().path, "utf8")).toBe(desktop);
	});

	it("records the exact server arguments, including a custom server", () => {
		const custom = { ...launch, args: [...launch.args, "--server", "https://self-hosted.example"] };
		expect(configure([chat()], options, custom)[0].status).toBe("configured");
		expect(configure([chat()], options, custom)[0].status).toBe("already-configured");
	});

	it("does not treat an unrecorded persistent launcher as installer-owned", () => {
		writeJson(code().path, serverConfig(launch));
		expect(configure([code()])[0].status).toBe("preserved-custom");
	});

	it("moves an unrecorded exact-version runtime pin to the launcher, keeping other entries", () => {
		const launcher = managedRuntime();
		const pinned = managedRuntime("0.3.69");
		const other = { command: "other", args: ["--flag"] };
		writeJson(chat().path, { mcpServers: { other, pharaoh: pinned }, preferences: {} });
		expect(configure([chat()], options, launcher)[0].status).toBe("configured");
		expect(readJson(chat().path)).toEqual({
			mcpServers: { other, pharaoh: launcher },
			preferences: {},
		});
		// Node that moved still migrates, here to an exact-version launch (Windows has no launcher).
		const exact = { command: join(home, "nvm", "node"), args: [managed("0.3.85")] };
		writeJson(code().path, serverConfig(pinned));
		expect(configure([code()], options, exact)[0].status).toBe("configured");
		// A wrapper, an added setting, another server or another runtimes folder stays the user's.
		for (const pharaoh of [
			{ ...pinned, command: join(home, "corp-wrapper") },
			{ ...pinned, env: { DEBUG: "1" } },
			{ ...pinned, args: [...pinned.args, "--server", "https://self-hosted.example"] },
			{ ...pinned, args: [pinned.args[0].replace(".pharaoh", "elsewhere")] },
		]) {
			const text = JSON.stringify(serverConfig(pharaoh));
			write(code().path, text);
			expect(configure([code()], options, launcher)[0].status).toBe("preserved-custom");
			expect(readFileSync(code().path, "utf8")).toBe(text);
		}
	});

	it("tells the person to quit an open Claude Desktop, which saves its loaded settings back", () => {
		expect(configure([chat()])[0]).toEqual({
			client: "claude-desktop",
			path: chat().path,
			status: "configured",
			created: true,
		});
		const execute: NonNullable<ClientInstallOptions["execute"]> = (command, args) => {
			expect([command, ...args]).toEqual(["/usr/bin/pgrep", "-a", "-x", "Claude"]);
			return "813\n";
		};
		const upgraded = { ...launch, args: [join(home, "runtime-next", "dist", "index.js")] };
		expect(configure([chat()], { ...options, execute }, upgraded)[0]).toMatchObject({
			status: "configured",
			detail: expect.stringContaining("Stays on an older Pharaoh until you quit it"),
			desktopOpen: true,
		});
		// A first registration: Desktop has no Pharaoh at all until it restarts on it.
		rmSync(chat().path);
		expect(configure([chat()], { ...options, execute })[0].detail).toMatch(
			/^No Pharaoh until you quit it/,
		);
	});

	it("restarts an open Claude Desktop only from outside it, registering while it's closed", async () => {
		const calls: string[] = [];
		let open = true;
		const desktop = (ps: string, quits = true, reopens = true): ClientInstallOptions => ({
			...options,
			execute: (command, args) => {
				calls.push([command, ...args].join(" "));
				if (command === "/usr/bin/pgrep") return open ? "813\n" : noMatch();
				if (command === "/bin/ps") return ps;
				if (command === "/usr/bin/osascript") open = !quits;
				return (command === "/usr/bin/open" ? reopens : quits) ? "" : unavailable();
			},
		});
		// Inside Desktop's own terminal, quitting Desktop would end this install too.
		expect(desktopRestartable(desktop(`${process.pid} 900\n900 813\n813 1\n`))).toBe(false);
		expect(desktopRestartable(desktop(`${process.pid} 900\n900 1\n`))).toBe(true);
		// macOS denied the quit request.
		expect(await restartDesktop(chat(), launch, desktop("", false))).toBeNull();
		// Desktop took the request, then the person said no to its confirmation: it stays open
		// exactly as while it asks, so only their Enter (the signal) ends the 30-second wait.
		let polls = 0;
		const declined: ClientInstallOptions = {
			...options,
			execute: (command) => {
				if (command !== "/usr/bin/pgrep") return "";
				polls++;
				return "813\n";
			},
		};
		const skip = new AbortController();
		setTimeout(() => skip.abort(), 0);
		expect(await restartDesktop(chat(), launch, { ...declined, signal: skip.signal })).toBeNull();
		// One look before the first pause, one after the Enter: not the 120 a full wait takes.
		expect(polls).toBe(2);
		// pgrep failed (timed out, say) rather than finding no Desktop. It may still be open, so
		// nothing registers or reopens until it's seen closed, and no restart is offered.
		const blind: ClientInstallOptions = {
			...options,
			execute: (command) => (command === "/usr/bin/pgrep" ? unavailable() : ""),
		};
		const skipBlind = new AbortController();
		setTimeout(() => skipBlind.abort(), 0);
		expect(await restartDesktop(chat(), launch, { ...blind, signal: skipBlind.signal })).toBeNull();
		expect(desktopRestartable(blind)).toBe(false);
		calls.length = 0;
		expect(await restartDesktop(chat(), launch, desktop(""))).toMatchObject({
			status: "configured",
		});
		expect(readJson(chat().path).mcpServers.pharaoh).toEqual(launch);
		expect(calls.filter((call) => !call.startsWith("/usr/bin/pgrep"))).toEqual([
			'/usr/bin/osascript -e tell application id "com.anthropic.claudefordesktop" to quit',
			"/usr/bin/open -b com.anthropic.claudefordesktop",
		]);
		// Registered, but Desktop didn't open again: the summary says to open it.
		open = true;
		expect((await restartDesktop(chat(), launch, desktop("", true, false)))?.detail).toContain(
			"Open Claude Desktop",
		);
	});

	it("moves only registrations pinned to one version onto the launcher, adding none", () => {
		const exact = managedRuntime("0.3.82");
		expect(configure([code()], options, exact)[0].status).toBe("configured");
		const custom = JSON.stringify({ mcpServers: { pharaoh: { ...exact, env: { DEBUG: "1" } } } });
		write(chat().path, custom);
		expect(
			moveToLauncher(managed(), options).map(({ client, status }) => [client, status]),
		).toEqual([
			["claude-desktop", "preserved-custom"],
			["claude-code", "configured"],
		]);
		expect(readJson(code().path).mcpServers.pharaoh).toEqual(managedRuntime());
		expect(readFileSync(chat().path, "utf8")).toBe(custom);
		expect(moveToLauncher(managed(), options)).toHaveLength(1);
		// With no receipt, an entry run through a wrapper or another server stays the user's.
		for (const pharaoh of [
			{ ...exact, command: join(home, "corp-wrapper") },
			{ ...exact, args: [...exact.args, "--server", "https://self-hosted.example"] },
		]) {
			const text = JSON.stringify(serverConfig(pharaoh));
			write(chat().path, text);
			expect(moveToLauncher(managed(), options)[0].status).toBe("preserved-custom");
			expect(readFileSync(chat().path, "utf8")).toBe(text);
		}
	});
});

describe("memory refresh for a preserved Claude registration", () => {
	const serverArgs = () => [managed(), "--server", "https://fixture.example"];
	function registration(target = code(), runtime = managedRuntime(), settings = options) {
		const refresh = vi.fn<(recheck: () => void) => void>();
		const install = () =>
			configure([target], { ...settings, onPreservedClaudeMemory: refresh }, runtime)[0];
		const initial = install();
		expect(initial.status).toBe("configured");
		expect(install().status).toBe("already-configured");
		expect(refresh).not.toHaveBeenCalled();
		const profile = readJson(target.path);
		const servers = (target.scope?.kind === "local" ? profile.projects[target.scope.root] : profile)
			.mcpServers;
		const { command, args } = servers.pharaoh;
		servers.pharaoh = { args, command };
		writeJson(target.path, profile);
		return { initial, install, refresh, profile, servers };
	}

	it.each([
		false,
		true,
	])("rechecks writer arguments without claiming ownership (native feed %s)", (nativeFeed) => {
		const root = join(home, "active");
		const target = { ...code(), path: join(root, ".claude.json") };
		const runtime = { args: serverArgs(), command: launch.command };
		const settings = {
			...options,
			nativeFeed,
			scope: { kind: "global" as const },
			env: { CLAUDE_CONFIG_DIR: root },
		};
		const { initial, install, refresh, servers } = registration(target, runtime, settings);
		if (nativeFeed && process.platform !== "win32")
			expect(servers.pharaoh.args).toEqual([
				...runtime.args,
				"--feed-client",
				"claude-code",
				"--feed-registration",
				initial.nativeFeed?.registration,
			]);
		const bytes = () => snapshot(target.path, recordPath());
		const before = bytes();
		for (let i = 0; i < 2; i++) {
			const result = install();
			expect(result.status).toBe("preserved-custom");
			expect(result.nativeFeed).toBeUndefined();
			expect(refresh).toHaveBeenCalledTimes(i + 1);
			refresh.mock.calls[i][0]();
		}
		expect(verifiedCodingClients(settings)).toEqual([]);
		expect(freshRuntimeClients([target], settings)).toEqual([]);
		expect(moveToLauncher(managed(), settings)).toEqual([]);
		expect(cleanupManagedClients(settings)[0].status).toBe("preserved-custom");
		expect(bytes()).toEqual(before);
	});

	it("declines historical profiles, Desktop, Local and copied launchers even with matching receipts", () => {
		const root = join(home, "project");
		mkdirSync(root);
		const local = { ...code(), cli: "claude", scope: { kind: "local" as const, root } };
		for (const [target, entry] of [
			[{ ...code(), path: join(home, "inactive", ".claude.json") }, managed()],
			[chat(), managed()],
			[local, managed()],
			[code(), managed(undefined, join(home, "other"))],
		] as const) {
			const { install, refresh } = registration(target, { ...launch, args: [entry] });
			expect(install().status).toBe(target === local ? "already-configured" : "preserved-custom");
			expect(refresh).not.toHaveBeenCalled();
		}
	});

	it("retains existing outcomes for disabled, malformed, edited and missing registrations", () => {
		const runtime = { ...launch, args: serverArgs() };
		const { install, refresh, servers, profile } = registration(code(), runtime);
		for (const change of [
			{ env: {} },
			{ type: "stdio" },
			{ command: join(home, "other", "node") },
			{ args: [managed()] },
			{ args: [managed(), ...runtime.args.slice(1).reverse()] },
			{ args: [] },
			{ args: [managed(), null] },
			{ args: null },
			{ enabled: false },
			{ disabled: true },
		]) {
			const text = JSON.stringify(serverConfig({ ...servers.pharaoh, ...change }));
			write(code().path, text);
			expect(install().status).toBe(
				change.enabled === false || change.disabled ? "preserved-disabled" : "preserved-custom",
			);
			expect(readFileSync(code().path, "utf8")).toBe(text);
		}
		writeJson(code().path, { ...profile, disabledMcpServers: ["pharaoh"] });
		expect(install().status).toBe("preserved-disabled");
		write(code().path, "{");
		expect(install().status).toBe("failed");
		writeJson(code().path, {});
		expect(install()).toMatchObject({ status: "configured", created: true });
		expect(refresh).not.toHaveBeenCalled();
	});

	it("requires the exact Global receipt without any scope field", () => {
		const { install, refresh } = registration();
		const receipts = recordPath();
		const data = readJson(receipts);
		const [key] = Object.keys(data.registrations);
		const receipt = data.registrations[key];
		for (const change of [
			{ entry: "{}" },
			{ client: "claude-desktop" },
			{ path: chat().path },
			{ scope: { kind: "local", root: home } },
			{ scope: { kind: "global" } },
			{ scope: null },
		]) {
			writeJson(receipts, { ...data, registrations: { [key]: { ...receipt, ...change } } });
			expect(install().status).toBe("preserved-custom");
		}
		writeJson(receipts, { ...data, registrations: { wrong: receipt } });
		expect(install().status).toBe("preserved-custom");
		write(receipts, "{}");
		expect(install().status).toBe("failed");
		rmSync(receipts);
		expect(install().status).toBe("preserved-custom");
		expect(refresh).not.toHaveBeenCalled();
	});

	it("revokes the refresh if the registration, disabled state or provenance changes", () => {
		const { install, refresh, profile } = registration();
		expect(install().status).toBe("preserved-custom");
		expect(refresh).toHaveBeenCalledTimes(1);
		const [[recheck]] = refresh.mock.calls;
		recheck();
		writeJson(code().path, { ...profile, disabledMcpServers: ["Pharaoh"] });
		expect(recheck).toThrow();
		writeJson(code().path, serverConfig(launch));
		expect(recheck).toThrow();
		writeJson(code().path, profile);
		recheck();
		rmSync(recordPath());
		expect(recheck).toThrow();
	});
});

describe("desktop-only Codex TOML", () => {
	it("appends and upgrades one generated block without rewriting comments", () => {
		const original =
			'# My profile\nmodel = "example-model"\n\n[profiles.work]\napproval_policy = "never"\n';
		write(codex().path, original);
		expect(configure([codex()])[0].status).toBe("configured");
		const first = readFileSync(codex().path, "utf8");
		expect(first.startsWith(original)).toBe(true);
		const upgraded = { ...launch, args: [join(home, "next", "index.js")] };
		expect(configure([codex()], options, upgraded)[0].status).toBe("configured");
		const next = readFileSync(codex().path, "utf8");
		expect(next.startsWith(original)).toBe(true);
		expect((parseToml(next).mcp_servers as Record<string, unknown>).pharaoh).toEqual(upgraded);
	});

	it("preserves edited generated blocks and existing custom tables", () => {
		expect(configure([codex()])[0].status).toBe("configured");
		const text = readFileSync(codex().path, "utf8").replace("command =", "command  =");
		write(codex().path, text);
		const upgraded = { ...launch, args: [join(home, "next", "index.js")] };
		expect(configure([codex()], options, upgraded)[0].status).toBe("preserved-custom");
		expect(readFileSync(codex().path, "utf8")).toBe(text);
	});

	it("leaves inline parent tables untouched when appending would be invalid", () => {
		const text = 'mcp_servers = { other = { command = "other" } }\n';
		write(codex().path, text);
		expect(configure([codex()])[0].status).toBe("failed");
		expect(readFileSync(codex().path, "utf8")).toBe(text);
	});
});

function codexTable({ command, args }: LaunchConfig) {
	return `[mcp_servers.pharaoh]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`;
}

function missingCodexServer(): never {
	throw Object.assign(new Error("missing"), { stderr: "No MCP server named 'pharaoh' found." });
}

function configureCodex(execute: NonNullable<ClientInstallOptions["execute"]>, runtime = launch) {
	return configure([{ ...codex(), cli: "codex" }], { ...options, execute }, runtime)[0].status;
}

/** A fake Codex CLI: `get` reports the registration, `add` rewrites its table after `rest`. */
function codexCli(start: LaunchConfig | null, rest = "") {
	const calls: string[][] = [];
	let registered = start;
	const save = () => write(codex().path, rest + (registered ? codexTable(registered) : ""));
	if (registered || rest) save();
	const execute: NonNullable<ClientInstallOptions["execute"]> = (_command, args, context) => {
		calls.push([...args]);
		if (args[0] === "--version") return "codex-cli 0.166.0";
		if (args[1] === "get") {
			if (!registered) return missingCodexServer();
			return JSON.stringify({ enabled: true, transport: { type: "stdio", ...registered } });
		}
		if (args[1] === "remove") {
			expect(context.env.CODEX_HOME).toBe(dirname(codex().path));
			registered = null;
		} else registered = { command: args[4], args: args.slice(5) };
		save();
		return "";
	};
	return { calls, execute };
}

describe("CLI-backed Codex", () => {
	it("uses the verified CLI and reads back the enabled launch", () => {
		const { calls, execute } = codexCli(null);
		expect(configureCodex(execute)).toBe("configured");
		expect(calls).toEqual([
			["mcp", "get", "pharaoh", "--json"],
			["mcp", "add", "pharaoh", "--", launch.command, ...launch.args],
			["mcp", "get", "pharaoh", "--json"],
		]);
	});

	it("moves an unrecorded exact-version runtime pin to the launcher", () => {
		const launcher = managedRuntime();
		const { execute } = codexCli(
			managedRuntime("0.3.82"),
			'[mcp_servers.other]\ncommand = "other"\n\n',
		);
		expect(configureCodex(execute, launcher)).toBe("configured");
		expect(readToml(codex().path).mcp_servers).toEqual({
			other: { command: "other" },
			pharaoh: launcher,
		});
	});

	it("records its registration once it reads back, even when a later check fails", () => {
		const { execute } = codexCli(null);
		// Codex saved an unrelated setting while `add` ran, so install can't vouch for the rest.
		const changing: typeof execute = (command, args, flags) => {
			const out = execute(command, args, flags);
			if (args[1] === "add")
				write(codex().path, `model = "changed"\n${readFileSync(codex().path, "utf8")}`);
			return out;
		};
		expect(configureCodex(changing)).toBe("failed");
		expect(configureCodex(execute)).toBe("already-configured");
	});

	it.each(["project override", "concurrent edit"])("does not invoke add after %s", (reason) => {
		const concurrent = '# Another process saved this profile\nmodel = "new-model"\n';
		const execute: NonNullable<ClientInstallOptions["execute"]> = (_command, args) => {
			expect(args[1]).toBe("get");
			if (reason === "project override")
				return JSON.stringify({
					enabled: true,
					transport: { type: "stdio", command: "custom", args: [] },
				});
			write(codex().path, concurrent);
			return missingCodexServer();
		};
		const status = reason === "project override" ? "preserved-custom" : "failed";
		expect(configureCodex(execute)).toBe(status);
		if (reason === "concurrent edit") expect(readFileSync(codex().path, "utf8")).toBe(concurrent);
	});
});

describe("verified coding clients for automatic startup assets", () => {
	const running = (runningLaunch: LaunchConfig) =>
		verifiedCodingClients({ ...options, runningLaunch });

	it("requires current enabled provenance and never probes CLIs or changes files", () => {
		expect(configure([code(), codex(), chat()])).toHaveLength(3);
		const files = () => snapshot(code().path, codex().path, chat().path, recordPath());
		const before = files();
		const execute = vi.fn(unavailable);
		expect(verifiedCodingClients({ ...options, execute })).toEqual(codingClients);
		expect(execute).not.toHaveBeenCalled();
		expect(files()).toEqual(before);
	});

	it("does not infer coding eligibility from Desktop Chat or a copied unverified launch", () => {
		configure([chat()]);
		writeJson(code().path, serverConfig(launch));
		write(codex().path, codexTable(launch));
		expect(verifiedCodingClients(options)).toEqual([]);
	});

	it("preserves disabled and modified registrations even when historical receipts exist", () => {
		configure([code(), codex()]);
		writeJson(code().path, serverConfig({ ...launch, enabled: false }));
		write(codex().path, '[mcp_servers.pharaoh]\nurl = "https://custom.example/mcp"\n');
		const before = snapshot(code().path, codex().path);
		expect(verifiedCodingClients(options)).toEqual([]);
		expect(snapshot(code().path, codex().path)).toEqual(before);
	});

	it("uses only the active configured homes rather than historical default registrations", () => {
		configure([code(), codex()]);
		const claudeRoot = join(home, "code-profile");
		const codexRoot = join(home, "codex-profile");
		const targets: ClientTarget[] = [
			{ client: "claude-code", path: join(claudeRoot, ".claude.json") },
			{ client: "codex", path: join(codexRoot, "config.toml") },
		];
		const active = { ...options, env: { CLAUDE_CONFIG_DIR: claudeRoot, CODEX_HOME: codexRoot } };
		expect(verifiedCodingClients(active)).toEqual([]);
		configure(targets, active);
		expect(verifiedCodingClients(active)).toEqual(codingClients);
		write(targets[0].path, '{"disabledMcpServers":["pharaoh"]}');
		write(targets[1].path, "[mcp_servers.pharaoh]\nenabled = false\n");
		expect(verifiedCodingClients(active)).toEqual([]);
		expect(verifiedCodingClients(options)).toEqual(codingClients);
	});

	it("excludes malformed configurations independently and fails closed on malformed provenance", () => {
		configure([code(), codex()]);
		write(code().path, '{"secret":"private-startup-canary", broken');
		expect(verifiedCodingClients(options)).toEqual(["codex"]);
		const receipt = recordPath();
		write(receipt, '{"secret":"private-startup-canary", broken');
		expect(verifiedCodingClients(options)).toEqual([]);
		expect(readFileSync(receipt, "utf8")).toContain("private-startup-canary");
	});

	it("matches the running version and Node executable without comparing custom server flags", () => {
		write(launch.command, "fixture-node");
		const configured = {
			...launch,
			args: [...launch.args, "--server", "https://self-hosted.example"],
		};
		configure([code(), codex()], options, configured);
		expect(running(launch)).toEqual(codingClients);
		const next = {
			...configured,
			args: [join(home, "next-version", "index.js"), ...configured.args.slice(1)],
		};
		configure([code(), codex()], options, next);
		expect(running(launch)).toEqual([]);
		expect(running(next)).toEqual(codingClients);
		const otherNode = join(home, "other-node");
		write(otherNode, "another-fixture-node");
		expect(running({ ...next, command: otherNode })).toEqual([]);
	});

	it("only suppresses Global repair for an override covering the current checkout", () => {
		write(launch.command, "fixture-node");
		configure([code()]);
		const current = join(home, "current");
		const sibling = join(home, "sibling");
		mkdirSync(current);
		mkdirSync(sibling);
		const document = readJson(code().path);
		document.projects = { [sibling]: { disabledMcpServers: ["pharaoh"] } };
		writeJson(code().path, document);
		const repair = { ...options, runningLaunch: launch, rejectProjectOverrides: true };
		expect(verifiedCodingClients({ ...repair, projectRoot: current })).toEqual(["claude-code"]);
		expect(verifiedCodingClients({ ...repair, projectRoot: sibling })).toEqual([]);
		const nested = join(sibling, "src");
		mkdirSync(nested);
		expect(verifiedCodingClients({ ...repair, projectRoot: nested })).toEqual([]);
	});

	it("requires the managed proxy release and server to support runtime receipts", () => {
		const server = "https://self-hosted.example";
		const managedLaunch = (version: string) => {
			const pkg = dirname(dirname(managed(version, realpathSync(home))));
			const entry = join(pkg, "dist", "index.js");
			write(entry, "fixture entry");
			writeJson(join(pkg, "package.json"), { name: "@pharaoh-so/mcp", version });
			return { pkg, config: { command: launch.command, args: [entry, "--server", server] } };
		};
		configure([code()], options, managedLaunch("0.3.69").config);
		const compatible = (origin = server) =>
			verifiedCodingClients({
				...options,
				requiredProxy: { minimumVersion: "0.3.70", server: origin },
			});
		expect(compatible()).toEqual([]);
		const next = managedLaunch("0.3.70");
		configure([code()], options, next.config);
		expect(compatible()).toEqual([]);
		write(join(next.pkg, "runtime", "runtime-client.mjs"), "fixture capability");
		expect(compatible()).toEqual(["claude-code"]);
		expect(compatible("https://other.example")).toEqual([]);
		// Through the stable launcher, the version current.json names is the one checked.
		const runtimes = dirname(managed());
		const release = { package: "@pharaoh-so/mcp", version: "0.3.70" };
		writeJson(join(runtimes, release.version, ".pharaoh-runtime.json"), release);
		const launcher = { ...launch, args: [managed(), "--server", server] };
		configure([code()], options, launcher);
		write(join(runtimes, "current.json"), '{"version":"0.3.69"}');
		expect(compatible()).toEqual([]);
		write(join(runtimes, "current.json"), '{"version":"0.3.70"}');
		expect(compatible()).toEqual(["claude-code"]);
		// The proxy and its saved-worktree hook check themselves as the launcher that started them
		// (runningEntry): as their own versioned entry they would never count as managed.
		write(launch.command, "fixture-node");
		expect(running(managedRuntime())).toEqual(["claude-code"]);
		expect(running(managedRuntime("0.3.70"))).toEqual([]);
	});

	it.skipIf(process.platform === "win32")(
		"accepts a persistent Node alias and rejects a symlinked client file",
		() => {
			write(launch.command, "fixture-node");
			const alias = join(home, "node-alias");
			symlinkSync(launch.command, alias);
			configure([code(), codex()], options, { ...launch, command: alias });
			expect(running(launch)).toEqual(codingClients);
			const original = readFileSync(code().path, "utf8");
			rmSync(code().path);
			const outside = join(home, "outside.json");
			write(outside, original);
			symlinkSync(outside, code().path);
			expect(running(launch)).toEqual(["codex"]);
			expect(readFileSync(outside, "utf8")).toBe(original);
		},
	);
});

describe("checkout-scoped installation", () => {
	const localOptions = (root: string) => ({ ...options, scope: { kind: "local" as const, root } });
	const localArgs = (root: string) => ["--install-scope", "local", "--install-root", root];
	const standalone = () => ({ command: process.execPath, args: [managed()] });
	function local(root = join(home, "project")) {
		mkdirSync(root, { recursive: true });
		execFileSync("git", ["init", "--quiet", root]);
		return localOptions(root);
	}
	function localCode(): ClientTarget {
		return { ...code(), cli: "claude" };
	}

	it("keeps a plain Claude project receipt for cleanup without enrolling a checkout", () => {
		const root = join(home, "project");
		mkdirSync(root);
		const scoped = localOptions(root);
		expect(configure([localCode()], scoped, standalone())[0].status).toBe("configured");
		expect(readJson(code().path).projects[root].mcpServers.pharaoh).toEqual(standalone());
		expect(recordedLocalRoots(options)).toEqual([root]);
		expect(readJson(recordPath()).claude).toBeUndefined();
		expect(verifiedCodingClients(scoped)).toEqual([]);
		expect(cleanupManagedClients(scoped)[0].status).toBe("configured");
		expect(readJson(code().path).projects[root].mcpServers.pharaoh).toBeUndefined();
		expect(configure([localCode()], scoped, standalone())[0].status).toBe("configured");
		expect(verifiedCodingClients(local(root))).toEqual([]);
	});

	it("never falls back to a plain registration for missing, malformed or nested Git paths", () => {
		const root = join(home, "project");
		const setup = (path: string) =>
			configure([localCode()], localOptions(path), standalone())[0].status;
		expect(setup(root)).toBe("failed");
		write(join(root, ".git"), "gitdir: missing\n");
		expect(setup(root)).toBe("failed");
		const nested = join(root, "nested");
		mkdirSync(nested);
		expect(setup(nested)).toBe("failed");
		const repo = join(home, "repo");
		local(repo);
		mkdirSync(join(repo, "nested"));
		expect(setup(join(repo, "nested"))).toBe("failed");
		expect(recordedLocalRoots(options)).toEqual([]);
	});

	function family(bare = false) {
		let main = join(home, "main");
		local(main);
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
		const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
		git(...author, "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture");
		if (bare) {
			const parent = join(home, "repo.git");
			git("clone", "--bare", "-q", main, parent);
			main = parent;
		}
		const a = join(home, "link one"),
			b = join(home, "link two");
		for (const root of [a, b]) git("worktree", "add", "-q", "--detach", root);
		const scoped = localOptions;
		const runtime = (root: string) => {
			const server = root === a ? "https://a.example" : "https://b.example";
			const args = [managed(), "--server", server, ...localArgs(root)];
			return { command: process.execPath, args };
		};
		const verified = (root: string, runningLaunch = runtime(root)) =>
			verifiedCodingClients({ ...scoped(root), runningLaunch, requireExactArgs: true });
		const setup = (root: string, nativeFeed = false) =>
			configure([localCode()], { ...scoped(root), nativeFeed }, runtime(root))[0];
		const project = (root: string) => readJson(code().path).projects[root]?.mcpServers?.pharaoh;
		const dispatch = (cwd: string, args = project(main).args.slice(1)) =>
			resolveClaudeDispatch(args, managed(), cwd, options);
		const cleanup = (root: string) =>
			cleanupManagedClients({ ...scoped(root), client: "claude-code" })[0];
		return { main, a, b, git, scoped, runtime, setup, project, dispatch, cleanup, verified };
	}

	function legacyRecord() {
		const data = readJson(recordPath());
		delete data.claude;
		for (const key of Object.keys(data.registrations)) delete data.registrations[key].checkoutId;
		writeJson(recordPath(), data);
		return data;
	}

	it("normalizes Git for Windows porcelain before matching main and linked roots", () => {
		const raw = "worktree C:/repo\0HEAD abc\0\0worktree C:/link one\0detached\0\0";
		expect(worktreeRoots(raw, win32).roots).toEqual(["C:\\repo", "C:\\link one"]);
		expect(() => worktreeRoots(raw.replace("link one", "other/../link one"), win32)).toThrow();
	});

	it("uses a bare parent for discovery only and preserves a prior linked registration", () => {
		const { main, a, b, setup, project, dispatch, scoped, runtime, cleanup } = family(true);
		expect(setup(a).status).toBe("configured");
		legacyRecord();
		const doc = readJson(code().path);
		doc.projects[main] = { allowedTools: ["Read"] };
		writeJson(code().path, doc);
		expect(setup(b).status).toBe("configured");
		expect(project(a)).toEqual(runtime(a));
		expect(dispatch(a)).toBeUndefined();
		expect(setup(a).status).toBe("configured");
		for (const root of [a, b]) {
			expect(dispatch(root)).toEqual(runtime(root).args.slice(1));
			expect(verifiedCodingClients(scoped(root))).toEqual(["claude-code"]);
		}
		expect(setup(main).status).toBe("failed");
		expect(dispatch(main)).toBeUndefined();
		expect(verifiedCodingClients(scoped(main))).toEqual([]);
		expect(recordedLocalRoots(options)).not.toContain(main);
		cleanup(a);
		expect(dispatch(b)).toBeDefined();
		cleanup(b);
		expect(project(main)).toBeUndefined();
		expect(readJson(code().path).projects[main].allowedTools).toEqual(["Read"]);
	});

	it("discovers linked Claude from a nested alias without enrolling main or a Codex-only sibling", () => {
		const { main, a, b, setup, project, scoped, dispatch, cleanup, runtime } = family();
		expect(setup(a, true).nativeFeed).toBeDefined();
		const args = project(main).args.slice(1);
		expect(args).toEqual(["claude-worktree", "--pharaoh-claude-generation", expect.any(String)]);
		const nested = join(a, "nested");
		mkdirSync(nested);
		const alias = join(home, "alias");
		symlinkSync(nested, alias, "junction");
		expect(dispatch(alias)).toEqual(project(a).args.slice(1));
		expect(dispatch(a)).toContain("--feed-registration");
		expect(dispatch(main)).toBeUndefined();
		expect(freshRuntimeClients([localCode()], scoped(main))).toEqual(["claude-code"]);
		expect(verifiedCodingClients(scoped(main))).toEqual([]);
		expect(configure([localCodex()], scoped(b), runtime(b))[0].status).toBe("configured");
		expect(dispatch(b)).toBeUndefined();
		expect(setup(b).status).toBe("configured");
		expect(dispatch(b)).toEqual(runtime(b).args.slice(1));
		expect(dispatch(b)).not.toContain("--feed-registration");
		expect(preflightInstallScope([code()], options)[0].recovery).toContain(a);
		expect(cleanup(a).status).toBe("configured");
		expect(dispatch(a)).toBeUndefined();
		expect(dispatch(b)).toContain("https://b.example");
		expect(cleanup(b).status).toBe("configured");
		expect(project(main)).toBeUndefined();
		expect(setup(a).status).toBe("configured");
		expect(dispatch(a, args)).toBeUndefined();
	});

	function setDisabled(main: string, disabledMcpServers: string[]) {
		const doc = readJson(code().path);
		doc.projects[main].disabledMcpServers = disabledMcpServers;
		writeJson(code().path, doc);
	}

	it.each([
		[true, false],
		[false, false],
		[true, true],
		[false, true],
	])("restores exactly the selected main launch after the last link (main first %s, disabled %s)", (mainFirst, disabled) => {
		const { main, a, b, setup, project, scoped, dispatch, cleanup, runtime, verified } = family();
		writeJson(code().path, { projects: { [main]: { allowedTools: ["Read"] } } });
		for (const root of mainFirst ? [main, a, b] : [a, b, main])
			expect(setup(root).status).toBe("configured");
		expect(setup(main).status).toBe("already-configured");
		for (const root of [main, a, b]) {
			expect(dispatch(root)).toEqual(runtime(root).args.slice(1));
			expect(verified(root)).toEqual(["claude-code"]);
		}
		cleanup(b);
		expect(dispatch(main)).toBeDefined();
		if (disabled) {
			setDisabled(main, ["other", "pharaoh"]);
			expect(verifiedCodingClients(scoped(main))).toEqual([]);
		}
		expect(cleanup(a).status).toBe("configured");
		expect(project(main)).toEqual(runtime(main));
		expect(readJson(code().path).projects[main].allowedTools).toEqual(["Read"]);
		if (disabled) {
			const doc = readJson(code().path);
			expect(doc.projects[main].disabledMcpServers).toEqual(["other", "pharaoh"]);
			expect(verifiedCodingClients(scoped(main))).toEqual([]);
			setDisabled(main, ["other"]);
		}
		expect(verifiedCodingClients(scoped(main))).toEqual(["claude-code"]);
		setup(a);
		cleanup(main);
		expect(dispatch(main)).toBeUndefined();
		expect(dispatch(a)).toBeDefined();
		cleanup(a);
		expect(project(main)).toBeUndefined();
	});

	it.each([
		false,
		true,
	])("revokes a removed linked checkout during logout (missing disabled main %s)", (missing) => {
		const { main, a, git, setup, scoped, project, runtime } = family();
		setup(main);
		setup(a);
		if (missing) setDisabled(main, ["pharaoh"]);
		git("worktree", "remove", a);
		if (missing) rmSync(main, { recursive: true });
		expect(recordedLocalRoots(options)).toContain(a);
		expect(cleanupManagedClients(scoped(a))[0].status).toBe("configured");
		expect(project(a)).toBeUndefined();
		expect(project(main)).toEqual(missing ? undefined : runtime(main));
		if (missing) {
			expect(readJson(code().path).projects[main].disabledMcpServers).toEqual(["pharaoh"]);
			const data = readJson(recordPath());
			const [group] = Object.keys(data.claude);
			expect(Object.keys(data.claude[group].members)).toEqual([main]);
			expect(data.pending).toEqual({});
		} else expect(verifiedCodingClients(scoped(main))).toEqual(["claude-code"]);
	});

	it("requires explicit main setup for a path-only receipt, even at the same replaced path", () => {
		const { main, a, setup, scoped, project, dispatch } = family();
		setup(main);
		const legacy = legacyRecord();
		renameSync(main, `${main}-old`);
		mkdirSync(main);
		renameSync(join(`${main}-old`, ".git"), join(main, ".git"));
		const before = readFileSync(code().path, "utf8");
		expect(preflightInstallScope([localCode()], scoped(a))[0].recovery).toContain(main);
		expect(freshRuntimeClients([localCode()], scoped(a))).toEqual([]);
		expect(setup(a).status).toBe("ambiguous");
		expect(readFileSync(code().path, "utf8")).toBe(before);
		expect(readJson(recordPath())).toEqual(legacy);
		expect(project(a)).toBeUndefined();
		setup(main);
		setup(a);
		expect(dispatch(main)).toBeDefined();
		expect(dispatch(a)).toBeDefined();
	});

	it("denies edited, disabled, copied or deleted Claude discovery and changed member receipts", () => {
		const { main, a, b, setup, scoped, project, dispatch, cleanup } = family();
		setup(a);
		const saved = readJson(code().path);
		const args = project(main).args.slice(1);
		for (const key of [a, main]) {
			const doc = structuredClone(saved);
			doc.projects[key].disabledMcpServers = ["pharaoh"];
			writeJson(code().path, doc);
			expect(dispatch(a, args)).toBeUndefined();
			expect(verifiedCodingClients(scoped(a))).toEqual([]);
			if (key === main)
				expect(preflightInstallScope([localCode()], scoped(b))[0].detail).toContain("disabled");
			delete doc.projects[key].disabledMcpServers;
			doc.projects[key].mcpServers.pharaoh = { command: "custom" };
			writeJson(code().path, doc);
			expect(dispatch(a, args)).toBeUndefined();
			expect(setup(a).status).toMatch(/ambiguous|preserved-custom/);
			expect(readJson(code().path)).toEqual(doc);
			delete doc.projects[key].mcpServers.pharaoh;
			writeJson(code().path, doc);
			expect(dispatch(a, args)).toBeUndefined();
		}
		const profile = join(home, "other-profile");
		writeJson(join(profile, ".claude.json"), saved);
		expect(
			resolveClaudeDispatch(args, managed(), a, { home, env: { CLAUDE_CONFIG_DIR: profile } }),
		).toBeUndefined();
		writeJson(code().path, saved);
		expect(resolveClaudeDispatch(args, managed("1.0.0"), a, options)).toBeUndefined();
		expect(dispatch(a)).toBeDefined();
		const file = recordPath();
		const data = readJson(file);
		const receipt = Object.keys(data.registrations)[0];
		delete data.registrations[receipt];
		writeJson(file, data);
		expect(dispatch(a)).toBeUndefined();
		expect(verifiedCodingClients(scoped(a))).toEqual([]);
		cleanup(a);
		expect(project(main)).toBeUndefined();
	});

	it("rejects replacement of a selected link and keeps separate Git directories ordinary", () => {
		const { a, git, setup, dispatch, project, runtime } = family();
		setup(a);
		git("worktree", "move", a, `${a}-old`);
		git("worktree", "add", "-q", "--detach", a);
		expect(dispatch(a)).toBeUndefined();
		expect(dispatch(`${a}-old`)).toBeUndefined();
		const root = join(home, "separate");
		git("init", "--quiet", "--separate-git-dir", join(home, "metadata"), root);
		expect(setup(root).status).toBe("configured");
		expect(project(root)).toEqual(runtime(root));
	});

	it("denies direct proxy verification when a link becomes an ordinary repository", () => {
		const { a, git, setup, project, runtime, verified } = family();
		setup(a);
		expect(verified(a)).toEqual(["claude-code"]);
		git("worktree", "move", a, `${a}-old`);
		local(a);
		expect(project(a)).toEqual(runtime(a));
		expect(verified(a)).toEqual([]);
	});

	it.each([
		false,
		true,
	])("removes an exact deleted main registration on logout (legacy %s)", (legacy) => {
		const { main, setup, project, cleanup } = family();
		setup(main);
		if (legacy) legacyRecord();
		rmSync(main, { recursive: true });
		expect(cleanup(main).status).toBe("configured");
		expect(project(main)).toBeUndefined();
		expect(preflightInstallScope([code()], options)).toEqual([]);
	});

	function legacyClaude(explicit = false) {
		const fixture = family();
		const { main, a, scoped, runtime } = fixture;
		const { scope } = scoped(a);
		const running = runtime(a);
		const serverArgv = explicit ? ["--server", server] : [];
		running.args.splice(1, 2, ...serverArgv);
		const { nativeFeed } = configure([localCode()], { ...scoped(a), nativeFeed: true }, running)[0];
		const signIn = readFeedSignInGeneration({ home });
		if (!nativeFeed || !signIn) throw new Error("Missing fixture feed");
		const cohort = deriveFeedCohortKey({
			checkout: a,
			signIn,
			client: "claude-code",
			registration: nativeFeed.registration,
			server,
			serverArgv,
		});
		if (!cohort) throw new Error("Missing fixture cohort");
		// Recreate the path-only record and linked project entry left by .124.
		legacyRecord();
		const old = readJson(code().path);
		delete old.projects[main];
		writeJson(code().path, old);
		const version = "0.3.127",
			entry = managed(version),
			root = dirname(managed());
		write(managed(), "fixture launcher");
		writeJson(join(root, "current.json"), { version });
		write(entry, "fixture entry");
		vi.stubGlobal(Symbol.for("pharaoh.launcher"), { version, root, path: managed() });
		vi.spyOn(launcher, "selectVersion").mockReturnValue({ entry, version });
		const signed = vi.spyOn(launcher, "stagedReleaseVerified").mockReturnValue(true);
		// Exercise the same host adapter the native SessionStart hook loads from the build.
		const start = () => repairClaudeSession(entry, scope, running);
		const store = createFeedStore({ home });
		const confirm = vi.fn(async (_root: string): Promise<boolean | undefined> => true);
		const recover = () => recoverClaudeDiscovery(entry, a, confirm);
		const prove = (target = cohort, epoch = 1) =>
			expect(
				store.putAccessProof({
					cohort: target,
					proof: fixtureProof(signIn, a, Date.now(), { repo: "owner/repo", epoch, owner: 1 }),
				}),
			).toBe(true);
		return { ...fixture, old, signed, start, recover, prove, confirm, cohort, store, signIn };
	}

	describe("legacy Claude recovery", () => {
		const credentialsPath = () => join(home, ".pharaoh", "credentials.json");
		beforeEach(async () => {
			vi.stubEnv("HOME", home);
			vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
			await saveAuthorizedCredentials(fixtureCredentials(), credentialsPath());
		});
		afterEach(() => {
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
		});
		it("gives one recovery command for disconnected src/lib, never an unrelated checkout", () => {
			const { a, main } = legacyClaude();
			const cwd = join(a, "src/lib");
			mkdirSync(cwd, { recursive: true });
			const version = "0.3.127";
			expect(claudeRecoveryCommand(version, cwd)).toBe(
				`npx @pharaoh-so/mcp@${version} recover-claude '${a}'`,
			);
			expect(claudeRecoveryCommand(version, main)).toBeUndefined();
		});
		it("reports a partial recovery and retries only the missing subfolder setup", async () => {
			const { a, scoped, confirm, recover, project, main } = legacyClaude();
			const profile = join(home, ".claude", "settings.json");
			const local = join(a, ".claude", "settings.local.json");
			syncLocalWorktreeHooks("claude-code", managed(), {
				...scoped(a),
				viaLauncher: true,
				settingsPath: local,
			});
			const original = fs.renameSync;
			const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (to === profile) throw new Error("interrupted");
				original(from, to);
			});
			expect(await recover()).toBe("failed");
			rename.mockRestore();
			const committed = project(main);
			expect(committed).toBeDefined();
			expect(fs.existsSync(profile)).toBe(false);
			expect(await recover()).toBe("ready");
			expect(readJson(profile).hooks.SessionStart).toHaveLength(1);
			expect(project(main)).toEqual(committed);
			writeJson(profile, { disableAllHooks: true });
			expect(await recover()).toBe("disabled");
			expect(readJson(profile)).toEqual({ disableAllHooks: true });
			expect(confirm).toHaveBeenCalledOnce();
		});
		it("enrolls the exact authenticated Claude startup and device sign-in only", () => {
			const { a, main, scoped, runtime } = family();
			const profile = join(home, ".claude", "settings.json");
			vi.stubGlobal(Symbol.for("pharaoh.launcher"), { path: managed() });
			const alias = join(home, "node-stable");
			symlinkSync(process.execPath, alias);
			const cwd = vi.spyOn(process, "cwd");
			for (const root of [main, a]) {
				const run = runtime(root);
				run.command = alias;
				run.args.splice(1, 2);
				expect(configure([localCode()], scoped(root), run)[0].status).toBe("configured");
				const settings = scoped(root);
				const local = join(root, ".claude", "settings.local.json");
				syncLocalWorktreeHooks("claude-code", managed(), {
					...settings,
					viaLauncher: true,
					settingsPath: local,
					node: alias,
				});
				cwd.mockReturnValue(root);
				const args = run.args.slice(1);
				const start = (client: string, creds = fixtureCredentials(), origin = server) =>
					reconcileClaudeStartup(client, settings.scope, origin, creds, args);
				start("codex");
				reconcileClaudeStartup("claude-code", settings.scope, server, null, args);
				start("claude-code", fixtureCredentials(), "https://other.example");
				start("claude-code", fixtureCredentials("owner/repo", "different"));
				expect(fs.existsSync(profile)).toBe(false);
				start("claude-code");
				expect(fs.existsSync(profile)).toBe(root === a);
			}
		});
		it.each([
			"neither",
			"Codex",
			"Claude",
			"both",
			"trailing slash",
			"global slash",
			"wrong spelling",
			"edited settings",
		])("isolates active Codex proof from Claude recovery in the same checkout (%s)", async (mode) => {
			vi.stubEnv("CODEX_HOME", undefined);
			const { a, main, project, dispatch, signIn, start, prove, scoped, runtime } = legacyClaude(
				mode === "Claude" || mode === "both",
			);
			const global = mode === "global slash";
			const slash = mode.endsWith("slash") || mode === "wrong spelling";
			const serverArgv = slash
				? ["--server", server + "/"]
				: mode === "Codex" || mode === "both"
					? ["--server", server]
					: [];
			const adapter = global ? codex() : localCodex();
			const args = [managed(), ...serverArgv, ...(global ? [] : runtime(a).args.slice(3))];
			const { nativeFeed } = configure(
				[adapter],
				{ ...(global ? options : scoped(a)), nativeFeed: true },
				{ command: process.execPath, args },
			)[0];
			if (!nativeFeed) throw new Error("Missing installed Codex feed");
			const sibling = deriveFeedCohortKey({
				checkout: a,
				signIn,
				client: "codex",
				registration: nativeFeed.registration,
				server,
				serverArgv: mode === "wrong spelling" ? [] : serverArgv,
			});
			if (!sibling) throw new Error("Missing Codex fixture cohort");
			prove(sibling);
			await start();
			expect(project(main)).toBeUndefined();
			if (mode === "edited settings") {
				const path = join(a, ".codex/config.toml");
				write(path, readFileSync(path, "utf8").replace(managed(), managed("0.3.124")));
			}
			prove();
			await start();
			if (mode === "wrong spelling" || mode === "edited settings") {
				expect(project(main)).toBeUndefined();
				expect(claudeRecoveryCommand("0.3.127", a)).toBeUndefined();
			} else expect(dispatch(a)).toEqual(project(a).args.slice(1));
		});
		it("repairs once on native start with signed release, live proof and a busy credential lock", async () => {
			const { a, main, project, dispatch, old, signed, start, prove } = legacyClaude();
			await start();
			expect(project(main)).toBeUndefined();
			prove();
			signed.mockReturnValue(false);
			await start();
			expect(project(main)).toBeUndefined();
			signed.mockReturnValue(true);
			const unlock = await acquireCredentialsLock(credentialsPath());
			setTimeout(unlock, 40);
			await start();
			expect(fs.existsSync(join(home, ".pharaoh", "credentials.json.lock"))).toBe(false);
			expect(dispatch(a)).toEqual(project(a).args.slice(1));
			writeJson(code().path, old);
			await start();
			expect(project(main)).toBeUndefined();
		});
		it("accepts a revision-only state once across competing terminals and owner exit", async () => {
			const { store, cohort, confirm, recover, dispatch, a, project } = legacyClaude();
			expect(store.readScopeRevision({ cohort })).toBeTruthy();
			confirm.mockResolvedValueOnce(undefined);
			await recover();
			expect(dispatch(a, [])).toBeUndefined();
			confirm.mockClear();
			await Promise.all([recover(), recover()]);
			expect(confirm).toHaveBeenCalledExactlyOnceWith(a);
			expect(dispatch(a)).toEqual(project(a).args.slice(1));
		});
		it("reclaims an unanswered dead prompt owner", async () => {
			const { a, confirm, recover } = legacyClaude();
			confirm.mockImplementationOnce(async () => {
				const dir = feedRoot({ home });
				const file = fs
					.readdirSync(dir)
					.find((name) => name.startsWith("claude-recovery-") && name.endsWith(".json"));
				if (!file) throw new Error("missing prompt claim");
				writeFeedJSON(dir, file, { pid: 2147483647 });
				return undefined;
			});
			await recover();
			confirm.mockClear();
			await recover();
			expect(confirm).toHaveBeenCalledExactlyOnceWith(a);
		});
		it.each([
			"sign-out",
			"changed proof",
			"resume",
		])("revalidates %s after staging before replacing registration", async (cause) => {
			const { confirm, recover, prove, cohort, project, main } = legacyClaude();
			if (cause === "changed proof") prove();
			const original = fs.renameSync;
			let writes = 0,
				staged = false;
			const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if (to === code().path) {
					if (cause === "resume" && !staged) throw new Error("interrupted");
					writes++;
				}
				original(from, to);
				if (to !== recordPath()) return;
				if (cause === "resume" && !staged) return;
				if (cause === "changed proof") rmSync(join(feedRoot({ home }), "proofs", cohort + ".json"));
				else rmSync(credentialsPath());
			});
			await recover();
			if (cause === "resume") {
				staged = true;
				await recover();
			}
			rename.mockRestore();
			expect(writes).toBe(0);
			expect(project(main)).toBeUndefined();
			expect(confirm).toHaveBeenCalledTimes(cause === "changed proof" ? 0 : 1);
		});
		it("does not treat an expired or dormant proof as empty history", async () => {
			const { recover, confirm, cohort, prove, main, project } = legacyClaude();
			prove();
			const dir = feedRoot({ home }),
				name = cohort + ".json";
			const proof = readJson(join(dir, "proofs", name));
			writeFeedJSON(join(dir, "proofs"), name, { ...proof, expiresAt: Date.now() - 1 });
			await recover();
			rmSync(join(dir, "proofs", name));
			writeFeedJSON(join(dir, "state"), name, {
				...readJson(join(dir, "state", name)),
				dormantHostedProof: proof,
			});
			await recover();
			expect(confirm).not.toHaveBeenCalled();
			expect(project(main)).toBeUndefined();
		});
		it("keeps a decline even when fresh proof arrives", async () => {
			const { confirm, recover, prove, start, project, main } = legacyClaude();
			confirm.mockResolvedValueOnce(false);
			await recover();
			prove();
			await start();
			await recover();
			expect(confirm).toHaveBeenCalledOnce();
			expect(project(main)).toBeUndefined();
		});
		it.each([
			"before",
			"after",
			"refresh before",
			"refresh after",
			"first proof before",
			"first proof after",
			"new epoch before",
			"new epoch after",
		])("rechecks an interrupted repair without a second prompt (%s replacement)", async (mode) => {
			const { recover, confirm, dispatch, a, project, prove } = legacyClaude();
			const before = mode.endsWith("before"),
				changed = mode.startsWith("new epoch"),
				refresh = mode.startsWith("refresh");
			if (refresh || changed) prove();
			const original = fs.renameSync;
			let replaced = false;
			const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
				if ((before && to === code().path) || (!before && replaced && to === recordPath()))
					throw new Error("interrupted");
				original(from, to);
				if (to === code().path) replaced = true;
			});
			await recover();
			rename.mockRestore();
			expect(replaced).toBe(!before);
			expect(Object.keys(readJson(recordPath()).pending)).toHaveLength(1);
			if (changed) {
				prove(undefined, 2);
				expect(claudeRecoveryCommand("0.3.127", a)).toBeUndefined();
				expect(await recover()).toBe(false);
				expect(confirm).not.toHaveBeenCalled();
				return;
			}
			if (refresh || mode.startsWith("first proof")) prove();
			expect(claudeRecoveryCommand("0.3.127", a)).toBeDefined();
			await recover();
			expect(confirm).toHaveBeenCalledTimes(refresh ? 0 : 1);
			expect(readJson(recordPath()).pending).toEqual({});
			expect(dispatch(a)).toEqual(project(a).args.slice(1));
		});
		it("blocks a replaced checkout even with a retained earlier sign-in proof", async () => {
			const { a, recover, confirm, prove, project, main } = legacyClaude();
			prove();
			await saveAuthorizedCredentials(fixtureCredentials(), credentialsPath());
			renameSync(a, a + "-old");
			execFileSync("git", ["-C", main, "worktree", "add", "--force", "-q", "--detach", a]);
			await recover();
			expect(confirm).not.toHaveBeenCalled();
			expect(project(main)).toBeUndefined();
		});
		it("blocks malformed empty history and rechecks evidence after the answer", async () => {
			const { recover, confirm, project, main, store, cohort } = legacyClaude();
			store.readScopeRevision({ cohort });
			const dir = join(feedRoot({ home }), "state");
			const state = readJson(join(dir, cohort + ".json"));
			const invalidate = () => writeFeedJSON(dir, cohort + ".json", { ...state, revision: "bad" });
			invalidate();
			await recover();
			expect(confirm).not.toHaveBeenCalled();
			writeFeedJSON(dir, cohort + ".json", state);
			confirm.mockImplementationOnce(async () => {
				invalidate();
				return true;
			});
			await recover();
			expect(confirm).toHaveBeenCalledOnce();
			expect(project(main)).toBeUndefined();
		});
	});

	function interrupt(action: () => { status: string }, beforeProfile = false) {
		const original = fs.renameSync;
		const rename = vi.spyOn(fs, "renameSync");
		let writes = 0;
		rename.mockImplementation((from, to) => {
			if (beforeProfile ? to === code().path : to === recordPath() && ++writes === 2)
				throw new Error("interrupted");
			original(from, to);
		});
		try {
			expect(action().status).toBe("failed");
		} finally {
			rename.mockRestore();
		}
	}

	it.each([
		true,
		false,
	])("keeps unrelated Claude edits on install retry (before profile %s)", (before) => {
		const { main, a, b, setup, dispatch } = family();
		writeJson(code().path, { projects: { [main]: {} } });
		interrupt(() => setup(a), before);
		const doc = readJson(code().path);
		doc.projects[main].allowedTools = ["Read"];
		writeJson(code().path, { ...doc, theme: "dark" });
		if (!before) expect(dispatch(a)).toBeUndefined();
		expect(setup(a).status).toBe("configured");
		expect(setup(b).status).toBe("configured");
		expect(dispatch(a)).toBeDefined();
		expect(readJson(code().path)).toMatchObject({
			theme: "dark",
			projects: { [main]: { allowedTools: ["Read"] } },
		});
	});

	it.each([true, false])("finishes deleted link cleanup on retry (before profile %s)", (before) => {
		const { main, a, b, git, setup, cleanup, project, runtime, dispatch } = family();
		setup(main);
		setup(a);
		git("worktree", "remove", a);
		interrupt(() => cleanup(a), before);
		writeJson(code().path, { ...readJson(code().path), theme: "dark" });
		expect(cleanup(a).status).toBe("configured");
		expect(readJson(recordPath()).pending).toEqual({});
		expect(project(main)).toEqual(runtime(main));
		expect(project(a)).toBeUndefined();
		expect(readJson(code().path).theme).toBe("dark");
		expect(setup(b).status).toBe("configured");
		expect(dispatch(b)).toBeDefined();
	});

	it("finishes a written registration when a sibling retries after an unrelated edit", () => {
		const { a, b, setup, dispatch } = family();
		interrupt(() => setup(a));
		writeJson(code().path, { ...readJson(code().path), theme: "light" });
		expect(setup(b).status).toBe("configured");
		expect(dispatch(a)).toBeDefined();
		expect(dispatch(b)).toBeDefined();
		expect(readJson(recordPath()).pending).toEqual({});
	});

	it("refuses to restore a replaced main during deleted link cleanup retry", () => {
		const { main, a, git, setup, cleanup, project } = family();
		setup(main);
		setup(a);
		git("worktree", "remove", a);
		interrupt(() => cleanup(a), true);
		renameSync(main, `${main}-old`);
		local(main);
		expect(cleanup(a).status).toBe("failed");
		expect(project(main).args[1]).toBe("claude-worktree");
	});

	it.each([
		"explicit migration",
		"post-write recovery",
	])("gives each Claude checkout its own Git timeout during %s", (phase) => {
		const { main, a, b, setup, scoped, runtime, project } = family();
		for (const root of [main, a, b]) expect(setup(root).status).toBe("configured");
		const next = runtime(a);
		next.args[0] = managed("1.0.1");
		const reinstall = () => configure([localCode()], scoped(a), next)[0];
		if (phase === "post-write recovery") {
			interrupt(reinstall);
			expect(project(main).args[0]).toBe(next.args[0]);
		}
		// The real helper checks the clock twice for main and three times for a link.
		// At 450 ms per check even the two members rechecked on retry take 2,250 ms.
		let elapsed = 0;
		vi.stubGlobal("performance", { now: () => (elapsed += 450) });
		try {
			const outcome = reinstall();
			expect(outcome.status, outcome.detail).toBe("configured");
		} finally {
			vi.unstubAllGlobals();
		}
		expect(readJson(recordPath()).pending).toEqual({});
		const args = project(main).args.slice(1);
		expect(resolveClaudeDispatch(args, next.args[0], b, options)).toEqual(runtime(b).args.slice(1));
	});

	it.each([
		"Node",
		"pinned entry",
	])("migrates the shared %s without changing member servers, scopes or feeds", (changed) => {
		const { main, a, b, scoped, runtime, project, cleanup, verified } = family();
		const oldNode = join(home, "previous", "node");
		const command = changed === "Node" ? oldNode : process.execPath;
		write(oldNode, "old executable");
		for (const root of [main, a, b]) {
			const old = { command, args: [managed("1.0.0"), ...runtime(root).args.slice(1)] };
			expect(
				configure([localCode()], { ...scoped(root), nativeFeed: root === b }, old)[0].status,
			).toBe("configured");
		}
		const previous = project(main).args.slice(1);
		const bArgs = project(b).args.slice(1);
		const entry = managed(changed === "Node" ? "1.0.0" : "1.0.1");
		const next = (root: string) => ({
			command: process.execPath,
			args: [entry, ...(root === b ? bArgs : runtime(root).args.slice(1))],
		});
		rmSync(oldNode);
		const reinstall = () => configure([localCode()], scoped(a), next(a))[0];
		const disabled = readJson(code().path);
		disabled.projects[b].disabledMcpServers = ["pharaoh"];
		writeJson(code().path, disabled);
		expect(reinstall().status).toBe("failed");
		expect(readJson(code().path)).toEqual(disabled);
		delete disabled.projects[b].disabledMcpServers;
		writeJson(code().path, disabled);
		interrupt(reinstall);
		const doc = readJson(code().path);
		doc.projects[b].mcpServers.pharaoh.args[2] = "https://custom.example";
		writeJson(code().path, doc);
		expect(reinstall().status).toBe("failed");
		expect(readJson(code().path)).toEqual(doc);
		doc.projects[b].mcpServers.pharaoh = next(b);
		writeJson(code().path, { ...doc, theme: "light" });
		expect(reinstall().status).toBe("configured");
		const args = project(main).args.slice(1);
		expect(args).not.toEqual(previous);
		for (const root of [main, a, b]) {
			expect(resolveClaudeDispatch(args, entry, root, options)).toEqual(next(root).args.slice(1));
			expect(verified(root, next(root))).toEqual(["claude-code"]);
		}
		cleanup(a);
		cleanup(b);
		expect(project(main)).toEqual(next(main));
	});

	it("serializes simultaneous linked installs sharing Claude and provenance", async () => {
		const { a, b, dispatch, scoped, runtime } = family();
		const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
		const source = pathToFileURL(join(__dirname, "../src/client-install.ts")).href;
		const writer = join(home, "configure.mts");
		write(
			writer,
			`import {configureClients} from ${JSON.stringify(source)};process.stdout.write(configureClients(...JSON.parse(process.argv[2]))[0].status)`,
		);
		await Promise.all(
			[a, b].map((root) => {
				const params = [[localCode()], runtime(root), scoped(root)];
				return promisify(execFile)(
					process.execPath,
					["--import", tsx, writer, JSON.stringify(params)],
					{
						timeout: 15_000,
					},
				).then(({ stdout }) => expect(stdout).toBe("configured"));
			}),
		);
		expect(dispatch(a)).toEqual(runtime(a).args.slice(1));
		expect(dispatch(b)).toEqual(runtime(b).args.slice(1));
	}, 20_000);

	it("writes only the selected Claude project and preserves unrelated user and project fields", () => {
		const root = join(home, "Mixed Case Project");
		const scoped = local(root);
		const selected = { allowedTools: ["Read"] };
		const other = { mcpServers: { custom: { url: "https://custom.example" } } };
		const profile = { theme: "dark", projects: { [root]: selected, "/other": other } };
		writeJson(code().path, profile);
		expect(configure([localCode()], scoped)[0].status).toBe("configured");
		expect(readJson(code().path)).toEqual({
			...profile,
			projects: { ...profile.projects, [root]: { ...selected, ...serverConfig(launch) } },
		});
		expect(verifiedCodingClients(scoped)).toEqual(["claude-code"]);
		expect(verifiedCodingClients(options)).toEqual([]);
	});

	it("keeps two Local ownership records separate and cleans only the selected checkout", () => {
		const a = local(join(home, "a"));
		const b = local(join(home, "b"));
		configure([localCode()], a);
		configure([localCode()], b);
		expect(recordedLocalRoots(options).sort()).toEqual([a.scope.root, b.scope.root]);
		expect(cleanupManagedClients(a)[0].status).toBe("configured");
		expect(verifiedCodingClients(a)).toEqual([]);
		expect(verifiedCodingClients(b)).toEqual(["claude-code"]);
	});

	it("requires explicit cleanup before switching either direction", () => {
		const scoped = local();
		configure([code()]);
		const targets = scopeInstallTargets([localCode()], scoped.scope);
		expect(preflightInstallScope(targets, scoped)[0]).toMatchObject({
			status: "ambiguous",
			recovery: expect.stringContaining("--scope global"),
		});
		cleanupManagedClients(options);
		expect(preflightInstallScope(targets, scoped)).toEqual([]);
		configure([localCode()], scoped);
		expect(preflightInstallScope([code()], options)[0]).toMatchObject({
			status: "ambiguous",
			recovery: expect.stringContaining("--scope local"),
		});
	});

	it.skipIf(process.platform === "win32")(
		"quotes a Local cleanup path without shell expansion",
		() => {
			const root = join(realpathSync(home), "project $(printf expanded) 'quote'");
			const scoped = local(root);
			configure([localCode()], scoped);
			const recovery = preflightInstallScope([code()], options)[0].recovery!;
			const argument = recovery.split(" --path ")[1];
			expect(execFileSync("sh", ["-c", `printf '%s' ${argument}`], { encoding: "utf8" })).toBe(
				root,
			);
		},
	);

	it.each([
		"missing",
		"not-a-checkout",
	])("gives manual recovery for an owned Local registration whose root is %s", (state) => {
		const root = join(home, "project");
		const scoped = local(root);
		configure([localCode()], scoped);
		if (state === "missing") rmSync(root, { recursive: true });
		else rmSync(join(root, ".git"), { recursive: true });
		const before = readFileSync(code().path, "utf8");
		const recovery = preflightInstallScope([code()], options)[0].recovery!;
		expect(recovery).toContain("missing or no longer a Git root");
		expect(recovery).toContain(code().path);
		expect(recovery).toContain(`project key ${JSON.stringify(root)}`);
		expect(recovery).not.toContain("cleanup --");
		expect(readFileSync(code().path, "utf8")).toBe(before);
	});

	it("adopts Liam's equivalent local stable launcher only on explicit Local setup", () => {
		const root = join(home, "project");
		const scoped = local(root);
		const original = managedRuntime();
		writeJson(code().path, { projects: { [root]: { mcpServers: { pharaoh: original } } } });
		const selected = { ...original, args: [...original.args, ...localArgs(root)] };
		expect(configure([localCode()], scoped, selected)[0].status).toBe("configured");
		expect(verifiedCodingClients(scoped)).toEqual(["claude-code"]);
		expect(readJson(code().path).mcpServers).toBeUndefined();
	});

	it("preserves custom and disabled project registrations", () => {
		const root = join(home, "project");
		const scoped = local(root);
		for (const project of [
			{ mcpServers: { pharaoh: { url: "https://custom.example" } } },
			{ disabledMcpServers: ["pharaoh"] },
		]) {
			const before = JSON.stringify({ projects: { [root]: project } });
			write(code().path, before);
			expect(configure([localCode()], scoped)[0].status).toMatch(/^preserved-/);
			expect(readFileSync(code().path, "utf8")).toBe(before);
		}
	});

	it("writes Codex Local TOML without invoking its global registration command", () => {
		const root = join(home, "project");
		const scoped = local(root);
		write(codex().path, 'model = "keep-global"\n');
		expect(configure([localCodex()], scoped)[0].status).toBe("configured");
		expect(readFileSync(codex().path, "utf8")).toBe('model = "keep-global"\n');
		expect(readToml(join(root, ".codex", "config.toml"))).toMatchObject({
			mcp_servers: { pharaoh: launch },
		});
		expect(verifiedCodingClients(scoped)).toEqual(["codex"]);
	});

	it("checks both Codex hook flags in the checkout and inherited profile, independently of MCP", () => {
		const root = join(home, "project");
		const env = { CODEX_HOME: join(home, "profile") };
		const scoped = { ...local(root), env };
		const user = join(env.CODEX_HOME, "config.toml");
		const project = join(root, ".codex", "config.toml");
		const path = join(root, ".codex", "hooks.json");
		const hook = managed();
		configure([localCodex()], scoped);
		const original = readFileSync(project, "utf8");
		const registration = { home, env, scope: scoped.scope, viaLauncher: true };
		syncLocalWorktreeHooks("codex", hook, registration);
		const installed = readJson(path);
		syncLocalWorktreeHooks("codex", null, registration);
		installed.hooks.Stop.unshift({ hooks: [{ type: "command", command: "user-before" }] });
		installed.hooks.PostToolUse.push({ hooks: [{ type: "command", command: "user-after" }] });
		const legacy = JSON.parse(
			JSON.stringify(installed, (key, value) => (key === "timeout" ? 3 : value)),
		);
		delete legacy.hooks.PreCompact;
		delete legacy.hooks.PostCompact;
		writeJson(path, legacy);
		const before = readFileSync(path, "utf8");
		const verify = () => verifiedCodingClients({ ...scoped, requireWorktreeHooks: true });
		for (const config of [user, project]) {
			for (const flag of ["hooks", "codex_hooks"]) {
				write(config, `${config === user ? "" : original}\n[features]\n${flag} = false\n`);
				expect(verifiedCodingClients(scoped)).toEqual(["codex"]);
				for (const client of verify()) repairLocalWorktreeHooks(client, hook, registration);
				expect(readFileSync(path, "utf8")).toBe(before);
			}
			write(config, config === user ? "" : original);
		}
		for (let start = 0; start < 2; start++) {
			for (const client of verify()) repairLocalWorktreeHooks(client, hook, registration);
			expect(readJson(path)).toEqual({
				...legacy,
				hooks: {
					...legacy.hooks,
					PreCompact: installed.hooks.PreCompact,
					PostCompact: installed.hooks.PostCompact,
				},
			});
		}
		syncLocalWorktreeHooks("codex", hook, registration);
		expect(readJson(path)).toEqual(installed);
	});

	it("reports an unverified Codex project-hook version without creating global fallback", () => {
		expect(configure([localCodex("0.100.0")], local())[0]).toMatchObject({ status: "unavailable" });
		expect(preflightInstallScope([code()], options)).toEqual([]);
	});

	it("preserves tracked Codex project settings before creating a local activation", () => {
		const root = join(home, "tracked-project");
		const scoped = local(root);
		const path = join(root, ".codex", "config.toml");
		write(path, 'model = "shared-team-model"\n');
		execFileSync("git", ["-C", root, "add", ".codex/config.toml"]);
		const targets = scopeInstallTargets([localCodex()], scoped.scope);
		expect(preflightInstallScope(targets, scoped)[0].status).toBe("ambiguous");
		expect(configure(targets, scoped)[0].status).toBe("preserved-custom");
		expect(readFileSync(path, "utf8")).toBe('model = "shared-team-model"\n');
	});
});

describe("failures and cleanup", () => {
	it("retains a successful client when another configuration is malformed", () => {
		write(code().path, '{"token":"private-canary", broken');
		const outcomes = configure([code(), codex()]);
		expect(outcomes.map(({ status }) => status)).toEqual(["failed", "configured"]);
		expect(JSON.stringify(outcomes)).not.toContain("private-canary");
	});

	it.skipIf(process.platform === "win32")("refuses a symlinked configuration", () => {
		const external = join(home, "external.json");
		write(external, "{}\n");
		symlinkSync(external, code().path);
		expect(configure([code()])[0].status).toBe("failed");
		expect(readFileSync(external, "utf8")).toBe("{}\n");
	});

	it("removes managed registrations and preserves a later user edit", () => {
		expect(configure([code(), codex()]).map(({ status }) => status)).toEqual(bothConfigured);
		write(code().path, '{"mcpServers":{"pharaoh":{"url":"https://custom.example"}}}\n');
		const outcomes = cleanupManagedClients(options);
		expect(outcomes.find(({ client }) => client === "claude-code")?.status).toBe(
			"preserved-custom",
		);
		expect(outcomes.find(({ client }) => client === "codex")?.status).toBe("configured");
		expect(readToml(codex().path).mcp_servers).toBeUndefined();
	});

	it("reports unowned active registrations and treats an already removed registration as a successful retry", () => {
		const selected = { ...options, client: "claude-code" as const };
		write(code().path, '{"mcpServers":{"pharaoh":{"url":"https://custom.example"}}}');
		expect(cleanupManagedClients(selected)[0].status).toBe("preserved-custom");
		write(code().path, "{}");
		configure([code()]);
		expect(cleanupManagedClients(selected)[0].status).toBe("configured");
		expect(cleanupManagedClients(selected)[0].status).toBe("already-configured");
	});

	it("targets the recorded Codex profile when cleaning a CLI-created registration", () => {
		const retained = 'model = "retained"\n';
		const { execute } = codexCli(null, retained);
		expect(configureCodex(execute)).toBe("configured");
		const outcomes = cleanupManagedClients({
			...options,
			execute,
			env: { CODEX_HOME: join(home, "different-profile") },
		});
		expect(outcomes[0].status).toBe("configured");
		expect(readFileSync(codex().path, "utf8")).toBe(retained);
	});
});

describe("Cursor remote MCP registration", () => {
	const hosted = serverConfig({ url: DEFAULT_MCP_URL });
	it.each([
		["discovers Cursor from ~/.cursor and writes the hosted MCP URL", ".cursor"],
		[
			"discovers Cursor.app before ~/.cursor exists and creates mcp.json",
			"Applications/Cursor.app",
		],
	])("%s", (_, directory) => {
		mkdirSync(join(home, directory), { recursive: true });
		const targets = discoverClients(options);
		expect(targets).toEqual([cursor()]);
		expect(configure(targets)[0].status).toBe("configured");
		expect(readJson(cursor().path)).toEqual(hosted);
	});

	it("does not offer legacy NPX migration for a Cursor pin", () => {
		writeJson(cursor().path, serverConfig({ command: "npx", args: ["@pharaoh-so/mcp@0.3.80"] }));
		expect(legacyMigrations([cursor()], options)).toEqual([]);
		expect(configure([cursor()], { ...options, migrateLegacy: true })[0].status).toBe(
			"preserved-custom",
		);
	});

	it("keeps an existing matching remote URL as already configured", () => {
		const config = {
			mcpServers: { Pharaoh: { url: DEFAULT_MCP_URL }, other: { command: "keep" } },
		};
		writeJson(cursor().path, config);
		expect(configure([cursor()])[0].status).toBe("already-configured");
		expect(readJson(cursor().path)).toEqual(config);
	});

	it("preserves a custom Cursor Pharaoh entry", () => {
		const custom = { command: "npx", args: ["@pharaoh-so/mcp"] };
		writeJson(cursor().path, serverConfig(custom));
		expect(configure([cursor()])[0].status).toBe("preserved-custom");
		expect(readJson(cursor().path).mcpServers.pharaoh).toEqual(custom);
	});

	it("preserves a disabled Cursor registration", () => {
		writeJson(cursor().path, serverConfig({ url: DEFAULT_MCP_URL, disabled: true }));
		expect(configure([cursor()])[0].status).toBe("preserved-disabled");
	});

	it("marks Cursor unavailable for checkout-local installation", () => {
		mkdirSync(join(home, ".cursor"), { recursive: true });
		const [target] = scopeInstallTargets(discoverClients(options), {
			kind: "local",
			root: join(home, "repo"),
		});
		expect(target.client).toBe("cursor");
		expect(target.unavailableReason).toMatch(/checkout-local/);
		expect(configure([target])[0].status).toBe("unavailable");
	});

	it("configures Cursor alone without a stdio launch", () => {
		mkdirSync(join(home, ".cursor"), { recursive: true });
		const [outcome] = configureClients([cursor()], { command: "relative", args: [] }, options);
		expect(outcome.status).toBe("configured");
		expect(readJson(cursor().path)).toEqual(hosted);
	});

	it("removes a managed Cursor registration on cleanup", () => {
		mkdirSync(join(home, ".cursor"), { recursive: true });
		expect(configure([cursor()])[0].status).toBe("configured");
		expect(cleanupManagedClients({ ...options, client: "cursor" })[0].status).toBe("configured");
		expect(readJson(cursor().path).mcpServers?.pharaoh).toBeUndefined();
	});
});
