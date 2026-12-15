/** Native feed installation and credential lifecycle use real isolated files, without native clients. */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	lastNativeClientBuild,
	nativeFeedDependencyMode,
	nativeFeedDependencyState,
	nativeFeedHookNode,
	nativeFeedHooksReady,
	nativeFeedRegistration,
	recordNativeClientBuild,
	refreshNativeFeedHooks,
	setNativeFeedDependencyMode,
	setNativeFeedEnabled,
	syncNativeFeedHooks,
} from "../runtime/feed-hooks.mjs";
import * as feedSignIn from "../runtime/feed-signin.mjs";
import {
	beginFeedSignIn,
	feedRootForCredentials,
	readFeedSignIn,
} from "../runtime/feed-signin.mjs";
import {
	deadPharaohHooks,
	ownAbsolutePharaohHooks,
	writePortableHookShim,
} from "../runtime/runtime-hooks.mjs";
import { revokeSignIn } from "../src/auth.js";
import { configureClients } from "../src/client-install.js";
import {
	bootstrapLegacyFeedSignIn,
	type Credentials,
	readCredentials,
	saveAuthorizedCredentials,
	takeCredentialsForLogout,
	writeCredentials,
} from "../src/credentials.js";
import { DEFAULT_SERVER, parseArgs } from "../src/helpers.js";
import { runInstall } from "../src/install.js";
import type { ClientOutcome } from "../src/install-types.js";

let home: string;
let credentialsPath: string;
const credentials: Credentials = {
	version: 2,
	access_token: "fixture-access",
	refresh_token: "fixture-refresh",
	expires_at: "2999-01-01T00:00:00Z",
	refresh_expires_at: "2999-02-01T00:00:00Z",
	expires_in: 604800,
	sse_url: "https://mcp.pharaoh.so/sse/fixture",
	github_login: "fixture",
	tenant_name: "fixture",
	repos: ["fixture/repo"],
};

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pharaoh-feed-install-"));
	mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
	credentialsPath = join(home, ".pharaoh", "credentials.json");
});
afterEach(() => {
	vi.restoreAllMocks();
	rmSync(home, { recursive: true, force: true });
});

describe("feed sign-in lifecycle", () => {
	it("rotates only on explicit authorization, preserving ordinary credential writers", async () => {
		await saveAuthorizedCredentials(credentials, credentialsPath);
		const initial = readFeedSignIn(credentialsPath);
		expect(initial?.server).toBe("https://mcp.pharaoh.so");
		expect(initial?.generation).toMatch(/^[0-9a-f-]{36}$/);
		const signedIn = readCredentials(credentialsPath)!;
		writeCredentials(
			{ ...signedIn, access_token: "refreshed", refresh_token: "rotated" },
			credentialsPath,
		);
		writeCredentials(
			{ ...signedIn, project_memory: [], project_memory_checked_at: "2026-11-19T00:00:00Z" },
			credentialsPath,
		);
		writeCredentials(
			{ ...signedIn, runtime_session: "553bdcce-2440-4207-9d7f-9c1f95d834cb" },
			credentialsPath,
		);
		expect(readFeedSignIn(credentialsPath)?.generation).toBe(initial?.generation);
		await saveAuthorizedCredentials(
			{ ...credentials, access_token: "new-person" },
			credentialsPath,
		);
		expect(readFeedSignIn(credentialsPath)?.generation).not.toBe(initial?.generation);
		const marker = readFileSync(
			join(feedRootForCredentials(credentialsPath), "signin.json"),
			"utf8",
		);
		expect(marker).not.toContain("fixture-access");
		expect(marker).not.toContain("fixture-refresh");
	});

	it("bootstraps a validated legacy sign-in once and refuses changed credentials", async () => {
		writeCredentials(credentials, credentialsPath);
		expect(
			await bootstrapLegacyFeedSignIn(
				{ ...credentials, access_token: "stale" },
				"https://mcp.pharaoh.so",
				credentialsPath,
			),
		).toBeNull();
		expect(readFeedSignIn(credentialsPath)).toBeNull();
		const generation = await bootstrapLegacyFeedSignIn(
			credentials,
			"https://mcp.pharaoh.so",
			credentialsPath,
		);
		expect(generation).toMatch(/^[0-9a-f-]{36}$/);
		expect(
			await bootstrapLegacyFeedSignIn(credentials, "https://mcp.pharaoh.so", credentialsPath),
		).toBe(generation);
	});

	it("logout asks the signed-in origin to revoke the session by its refresh token", async () => {
		const sent: { url: string; body: string }[] = [];
		const send = (async (url: string, init: RequestInit) => {
			sent.push({ url, body: String(init.body) });
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		expect(await revokeSignIn(credentials, send)).toBe(true);
		expect(sent).toEqual([
			{
				url: `${new URL(credentials.sse_url).origin}/revoke`,
				body: JSON.stringify({
					token: credentials.refresh_token,
					token_type_hint: "refresh_token",
				}),
			},
		]);
		const down = (async () => {
			throw new Error("offline");
		}) as typeof fetch;
		expect(await revokeSignIn(credentials, down)).toBe(false);
		expect(await revokeSignIn(null, down)).toBe(true);
	});

	it("logout leaves a withdrawal fence even after its credentials file was removed", async () => {
		await saveAuthorizedCredentials(credentials, credentialsPath);
		rmSync(credentialsPath);
		expect(await takeCredentialsForLogout(credentialsPath)).toEqual({
			credentials: null,
			stored: false,
		});
		expect(readFeedSignIn(credentialsPath)).toBeNull();
		writeCredentials(credentials, credentialsPath);
		expect(
			await bootstrapLegacyFeedSignIn(credentials, "https://mcp.pharaoh.so", credentialsPath),
		).toBeNull();
		await saveAuthorizedCredentials(credentials, credentialsPath);
		expect(readFeedSignIn(credentialsPath)?.generation).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("interrupted replacement cannot be reinterpreted as legacy state", async () => {
		await saveAuthorizedCredentials(credentials, credentialsPath);
		const pending = beginFeedSignIn("https://mcp.pharaoh.so", credentialsPath);
		writeCredentials(
			{ ...credentials, access_token: "replacement", native_feed_generation: pending.generation },
			credentialsPath,
		);
		expect(readFeedSignIn(credentialsPath)).toBeNull();
		expect(
			await bootstrapLegacyFeedSignIn(
				{ ...credentials, access_token: "replacement" },
				"https://mcp.pharaoh.so",
				credentialsPath,
			),
		).toBeNull();
	});

	it.each([
		"beginFeedSignIn",
		"commitFeedSignIn",
	] as const)("keeps OAuth usable and fences old context when %s fails", async (phase) => {
		await saveAuthorizedCredentials(credentials, credentialsPath);
		const before = readFeedSignIn(credentialsPath)!.generation;
		vi.spyOn(feedSignIn, phase).mockImplementationOnce(() => {
			throw new Error("optional feed storage failed");
		});
		await expect(
			saveAuthorizedCredentials({ ...credentials, access_token: "replacement" }, credentialsPath),
		).resolves.toBeUndefined();
		const current = readCredentials(credentialsPath)!;
		expect(current.access_token).toBe("replacement");
		expect(current.native_feed_generation).toMatch(/^[0-9a-f-]{36}$/);
		expect(current.native_feed_generation).not.toBe(before);
		expect(readFeedSignIn(credentialsPath)).toBeNull();
		expect(
			await bootstrapLegacyFeedSignIn(current, "https://mcp.pharaoh.so", credentialsPath),
		).toBeNull();
	});

	it("does not bootstrap a credential generation whose optional marker publication never began", async () => {
		writeCredentials(
			{ ...credentials, native_feed_generation: "dab0a26e-4b6c-4a9f-a010-f5c5877eea33" },
			credentialsPath,
		);
		expect(
			await bootstrapLegacyFeedSignIn(
				readCredentials(credentialsPath)!,
				"https://mcp.pharaoh.so",
				credentialsPath,
			),
		).toBeNull();
		expect(readFeedSignIn(credentialsPath)).toBeNull();
	});

	it("keeps alternative credential files separate in the same directory", async () => {
		await saveAuthorizedCredentials(credentials, credentialsPath);
		const original = readFeedSignIn(credentialsPath)?.generation;
		const alternate = join(dirname(credentialsPath), "other.json");
		await saveAuthorizedCredentials(credentials, alternate);
		expect(feedRootForCredentials(alternate)).not.toBe(feedRootForCredentials(credentialsPath));
		await takeCredentialsForLogout(alternate);
		expect(readFeedSignIn(credentialsPath)?.generation).toBe(original);
	});
});

describe("Handoff in the install summary", () => {
	async function summary(outcomes: ClientOutcome[], partial = false) {
		const lines: string[] = [];
		const status = await runInstall({
			server: DEFAULT_SERVER,
			scope: "global",
			interactive: false,
			afterConfigure: async () => {
				if (partial) throw new Error("PRIVATE-SETUP-SENTINEL");
			},
			dependencies: {
				discover: () => outcomes.map(({ client }) => ({ client, path: join(home, client) })),
				preflightScope: () => [],
				migrations: () => [],
				savedCredentials: () => null,
				authenticate: async () => ({ credentials }),
				latest: async () => null,
				runtime: async () => ({ command: process.execPath, args: [join(home, "index.js")] }),
				launcher: async () => null,
				configure: () => outcomes,
				localAnalyzer: () => undefined,
				freshRuntimeClients: () => [],
				verifiedRuntimeClients: () => [],
				attachRuntime: async () => false,
				updateNotice: async () => {},
				deadHooks: () => [],
				foreignHooks: () => 0,
				write: (...messages) => lines.push(...messages),
			},
		});
		return { status, text: lines.join("\n") };
	}

	function expectInstallerGuidance(text: string) {
		expect(text).not.toContain("Finish setup and sign in");
		expect(text).not.toMatch(
			/0\.3\.112|0\.3\.114|send this once per checkout|Pharaoh handoff setup/,
		);
		expect(text).toContain("on by default starting in 0.3.115");
		expect(text).toContain(
			"Your client needs trusted project memory hooks\nand automatic capture.",
		);
		expect(text).toContain("Pharaoh handoff off");
		expect(text).toContain("--disable-memory-hooks");
		expect(text).toContain("--disable-memory-capture");
		expect(text).toContain("Pharaoh handoff resume");
		expect(text).toContain("https://pharaoh.so/docs/use-pharaoh/handoff");
		expect(text).not.toMatch(/SENTINEL|Handoff is (?:ready|enabled|active)/);
	}

	it.each([
		"claude-code",
		"codex",
	] as const)("teaches recovery on fresh and repeat %s installs", async (client) => {
		for (const status of ["configured", "already-configured"] as const) {
			const result = await summary([{ client, status }]);
			expect(result.status).toBe(0);
			expectInstallerGuidance(result.text);
			expect(result.text).not.toContain(home);
			expect(result.text).not.toContain(credentials.repos[0]);
		}
	});

	it("keeps partial setup visible and qualifies the default even with two coding clients", async () => {
		const result = await summary(
			[
				{ client: "claude-code", status: "configured" },
				{ client: "codex", status: "already-configured" },
			],
			true,
		);
		expect(result.status).toBe(1);
		expect(result.text).toContain("optional client setup could not finish");
		expect(result.text.match(/Pharaoh handoff resume/g)).toHaveLength(1);
		expectInstallerGuidance(result.text);
	});

	it("skips Handoff when no coding client received managed setup", async () => {
		const result = await summary([
			{ client: "cursor", status: "configured" },
			{ client: "claude-desktop", status: "already-configured" },
			{ client: "codex", status: "preserved-custom" },
			{ client: "claude-code", status: "preserved-disabled" },
		]);
		expect(result.status).toBe(0);
		expect(result.text).not.toContain("Handoff");
	});
});

describe("managed native feed registration", () => {
	it.each([
		{ serverArgv: [] },
		{ serverArgv: ["--server", "https://mcp.pharaoh.so"] },
		{ serverArgv: ["--server", "https://example.test/custom/"] },
	])("round-trips literal server arguments $serverArgv", ({ serverArgv }) => {
		const target = { client: "codex" as const, path: join(home, ".codex", "config.toml") };
		const launch = { command: process.execPath, args: [join(home, "index.js"), ...serverArgv] };
		const options = { home, env: {}, nativeFeed: true };
		const first = configureClients([target], launch, options)[0];
		expect(first.status).toBe("configured");
		const feed = first.nativeFeed!;
		expect(feed.serverArgv).toEqual(serverArgv);
		const config = parseToml(readFileSync(target.path, "utf8")) as {
			mcp_servers: { pharaoh: { args: string[] } };
		};
		const args = config.mcp_servers.pharaoh.args;
		expect(args.slice(1, 1 + serverArgv.length)).toEqual(serverArgv);
		expect(parseArgs(args.slice(1)).feedRegistration).toBe(feed.registration);
		syncNativeFeedHooks("codex", join(home, "hook.mjs"), { ...feed, node: process.execPath });
		const hooks = JSON.parse(readFileSync(feed.settingsPath, "utf8")).hooks;
		const command = hooks.SubagentStart[0].hooks[0].command;
		for (const argument of serverArgv) expect(command).toContain(`'${argument}'`);
		if (!serverArgv.length) expect(command).not.toContain("--server");
		expect(configureClients([target], launch, options)[0].nativeFeed?.registration).toBe(
			feed.registration,
		);
		expect(nativeFeedRegistration("codex", { home })).toBe(feed.registration);
	});

	it("keeps Local activation arguments and hooks scoped to the selected checkout", () => {
		const directory = join(home, "local-checkout");
		mkdirSync(directory);
		execFileSync("git", ["init", "-q", directory]);
		const root = realpathSync(directory);
		const scope = { kind: "local" as const, root };
		const launch = {
			command: process.execPath,
			args: [join(home, "index.js"), "--install-scope", "local", "--install-root", root],
		};
		const targets = [
			{
				client: "claude-code" as const,
				path: join(home, ".claude.json"),
				cli: "claude",
				version: "2.1.328",
			},
			{
				client: "codex" as const,
				path: join(home, ".codex", "config.toml"),
				cli: "codex",
				version: "0.166.0",
			},
		];
		const results = configureClients(targets, launch, { home, env: {}, scope, nativeFeed: true });
		for (const outcome of results) {
			expect(outcome.status, outcome.detail).toBe("configured");
			const feed = outcome.nativeFeed!;
			expect(feed.settingsPath).toBe(
				join(
					root,
					outcome.client === "codex" ? ".codex/hooks.json" : ".claude/settings.local.json",
				),
			);
			if (outcome.client === "claude-desktop") throw new Error("Unexpected Desktop result");
			syncNativeFeedHooks(outcome.client, join(home, "hook.mjs"), {
				...feed,
				scope,
				node: process.execPath,
			});
			expect(existsSync(feed.settingsPath)).toBe(true);
			const config =
				outcome.client === "codex"
					? (parseToml(readFileSync(join(root, ".codex", "config.toml"), "utf8")) as {
							mcp_servers: { pharaoh: { args: string[] } };
						})
					: JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).projects[root];
			const actual =
				outcome.client === "codex"
					? config.mcp_servers.pharaoh.args
					: config.mcpServers.pharaoh.args;
			expect(actual).toEqual([
				...launch.args,
				"--feed-client",
				outcome.client,
				"--feed-registration",
				feed.registration,
			]);
		}
		expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		expect(existsSync(join(home, ".codex", "hooks.json"))).toBe(false);
	});

	// QA of 0.3.100 (2026-12-04): --doctor printed the same thing whether the feed was on or off.
	it.skipIf(process.platform === "win32")(
		"reports why parallel agents are on or off, with the hook's precedence",
		() => {
			const settingsPath = join(home, "settings.json");
			const state = () => nativeFeedDependencyState("claude-code", { home, settingsPath });
			expect(state()).toBe("not-installed");
			const registration = nativeFeedRegistration("claude-code", { home });
			syncNativeFeedHooks("claude-code", join(home, "hook.mjs"), {
				home,
				settingsPath,
				registration,
			});
			expect(state()).toBe("on");
			// Hooks registered before default-on (an update since then) lack the env signal.
			const current = readFileSync(settingsPath, "utf8");
			writeFileSync(settingsPath, current.replaceAll("PHARAOH_DEPENDENCY_HOOKS=1 ", ""));
			expect(state()).toBe("off-hooks");
			setNativeFeedDependencyMode("claude-code", "deliver", { home });
			expect(state()).toBe("on");
			setNativeFeedDependencyMode("claude-code", "shadow", { home });
			expect(state()).toBe("shadow");
			setNativeFeedDependencyMode("claude-code", "off", { home });
			expect(state()).toBe("off-choice");
			setNativeFeedEnabled("claude-code", false, { home });
			expect(state()).toBe("off-native");
			expect(nativeFeedDependencyState("codex", { home })).toBe("unsupported");
			recordNativeClientBuild("claude-code", { name: "claude-code", version: "2.1.337" }, { home });
			recordNativeClientBuild("claude-code", { name: "claude-code", version: "../x" }, { home });
			expect(lastNativeClientBuild("claude-code", { home })).toMatchObject({
				name: "claude-code",
				version: "2.1.337",
			});
		},
	);

	it("keeps unrelated hooks and explicit hook opt-outs", () => {
		const path = join(home, "settings.json");
		const registration = nativeFeedRegistration("claude-code", { home });
		writeFileSync(
			path,
			JSON.stringify({
				hooks: {
					PostToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "user-hook" }] }],
				},
			}),
		);
		syncNativeFeedHooks("claude-code", join(home, "hook.mjs"), {
			home,
			settingsPath: path,
			registration,
		});
		syncNativeFeedHooks("claude-code", null, { home, settingsPath: path });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
			hooks: {
				PostToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "user-hook" }] }],
			},
		});
		setNativeFeedEnabled("claude-code", false, { home });
		syncNativeFeedHooks("claude-code", join(home, "hook.mjs"), {
			home,
			settingsPath: path,
			registration,
		});
		expect(JSON.parse(readFileSync(path, "utf8")).hooks.SubagentStart).toBeUndefined();
		setNativeFeedEnabled("claude-code", true, { home });
		// The dependency feed is on by default for Claude Code: its hooks add failed calls, the
		// file tools that may write and the calls workers make between reads, and tell the hook
		// in its environment (PHARAOH_DEPENDENCY_HOOKS=1). "off" removes them; Codex stays off.
		const options = { home, settingsPath: path, registration };
		for (const [mode, expected, on] of [
			["shadow", "shadow", true],
			[null, "deliver", true],
			["off", null, false],
		] as const) {
			setNativeFeedDependencyMode("claude-code", mode, { home });
			expect(nativeFeedDependencyMode("claude-code", { home })).toBe(expected);
			syncNativeFeedHooks("claude-code", join(home, "hook.mjs"), options);
			expect(nativeFeedHooksReady("claude-code", join(home, "hook.mjs"), options)).toBe(true);
			const { hooks } = JSON.parse(readFileSync(path, "utf8"));
			expect(Boolean(hooks.PostToolUseFailure)).toBe(on);
			const handler = hooks.PostToolUse.at(-1);
			expect(handler.hooks[0].command.startsWith("PHARAOH_DEPENDENCY_HOOKS=1 ")).toBe(on);
			const matcher = new RegExp(handler.matcher);
			for (const tool of ["NotebookEdit", "ToolSearch", "SendMessage", "TaskStop"])
				expect(matcher.test(tool)).toBe(on);
		}
		expect(nativeFeedDependencyMode("codex", { home })).toBeNull();
		writeFileSync(join(home, ".pharaoh", "private", "feed", "dependency-claude-code.json"), "{");
		expect(nativeFeedDependencyMode("claude-code", { home })).toBeNull();
		writeFileSync(path, JSON.stringify({ disableAllHooks: true }));
		expect(() =>
			syncNativeFeedHooks("claude-code", join(home, "hook.mjs"), {
				home,
				settingsPath: path,
				registration,
			}),
		).toThrow("disabled");
	});

	it("refreshes only Pharaoh's own feed handlers, and only from another shape install writes", () => {
		const path = join(home, "settings.json");
		const registration = nativeFeedRegistration("claude-code", { home });
		const user = { matcher: "Read", hooks: [{ type: "command", command: "user-hook" }] };
		writeFileSync(path, JSON.stringify({ hooks: { PostToolUse: [user] } }));
		// What install wrote before the dependency feed was on by default (#1948): no
		// PHARAOH_DEPENDENCY_HOOKS=1, the narrow matcher, no PostToolUseFailure.
		const hookPath = join(home, "launcher-v1.mjs");
		const installed = {
			home,
			settingsPath: path,
			registration,
			node: "/usr/local/bin/node",
			viaLauncher: true,
			serverArgv: ["--server", "https://pharaoh.example.test/it's"],
		};
		setNativeFeedDependencyMode("claude-code", "off", { home });
		syncNativeFeedHooks("claude-code", hookPath, installed);
		const legacy = readFileSync(path, "utf8");
		const refresh = (options = {}) =>
			refreshNativeFeedHooks("claude-code", { home, settingsPath: path, registration, ...options });

		// A saved off choice is what install writes, so the handlers stay.
		expect(refresh()).toBe(false);
		setNativeFeedDependencyMode("claude-code", null, { home });
		setNativeFeedEnabled("claude-code", false, { home });
		expect(refresh()).toBe(false);
		setNativeFeedEnabled("claude-code", true, { home });
		expect(refresh({ registration: randomUUID() })).toBe(false);
		expect(refresh({ canWrite: () => false })).toBe(false);
		expect(refreshNativeFeedHooks("codex", { home, settingsPath: path, registration })).toBe(false);
		expect(readFileSync(path, "utf8")).toBe(legacy);
		// A handler or group the user changed is theirs.
		for (const edit of [
			(hooks: Record<string, { matcher?: string }[]>) => {
				hooks.PostToolUse[1].matcher = "^(?:Read)$";
			},
			(hooks: Record<string, { disabled?: boolean }[]>) => {
				hooks.SessionStart[0].disabled = true;
			},
		]) {
			const config = JSON.parse(legacy);
			edit(config.hooks);
			writeFileSync(path, JSON.stringify(config));
			expect(refresh()).toBe(false);
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(config);
		}

		writeFileSync(path, legacy);
		expect(refresh()).toBe(true);
		expect(nativeFeedHooksReady("claude-code", hookPath, installed)).toBe(true);
		const { hooks } = JSON.parse(readFileSync(path, "utf8"));
		expect(hooks.PostToolUse[0]).toEqual(user);
		expect(hooks.PostToolUseFailure).toHaveLength(1);
		expect(hooks.SessionStart[0].hooks[0].command).toMatch(
			/^PHARAOH_DEPENDENCY_HOOKS=1 '\/usr\/local\/bin\/node' /,
		);
		expect(refresh()).toBe(false);
		// Saving off afterwards brings back exactly what install writes for it.
		setNativeFeedDependencyMode("claude-code", "off", { home });
		expect(refresh()).toBe(true);
		expect(readFileSync(path, "utf8")).toBe(legacy);
	});

	// Mac mini, 2026-12-08: a ~/.claude/settings.json synced from a laptop named the laptop's Node
	// and launcher in every feed hook, which failed on each tool call. With the hook entry in
	// place, install names only "$HOME/.pharaoh/bin/pharaoh-hook" and no registration.
	it.skipIf(process.platform === "win32")(
		"writes Claude Code's Global feed hooks through this machine's hook entry, replacing absolute ones",
		() => {
			const path = join(home, "settings.json");
			const registration = nativeFeedRegistration("claude-code", { home });
			const user = { matcher: "Read", hooks: [{ type: "command", command: "user-hook" }] };
			writeFileSync(path, JSON.stringify({ hooks: { PostToolUse: [user] } }));
			const hookPath = join(home, ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs");
			const absolute = {
				home,
				settingsPath: path,
				registration,
				viaLauncher: true,
				scope: { kind: "global" as const },
				node: "/Users/elsewhere/.nvm/versions/node/v24.15.0/bin/node",
			};
			// An earlier install here wrote absolute commands: install counts them for its note.
			syncNativeFeedHooks("claude-code", hookPath, absolute);
			expect(ownAbsolutePharaohHooks("claude-code", { home, settingsPath: path })).toBe(5);
			expect(nativeFeedHookNode("claude-code", { home, settingsPath: path })).toBe(absolute.node);
			// What another machine's install wrote into the synced file: none of it runs here.
			syncNativeFeedHooks(
				"claude-code",
				"/Users/elsewhere/.pharaoh/runtimes/mcp/launcher-v1.mjs",
				absolute,
			);
			expect(deadPharaohHooks("claude-code", { home, settingsPath: path })).toHaveLength(5);
			const installed = { ...absolute, node: process.execPath, portable: true };
			syncNativeFeedHooks("claude-code", hookPath, installed);
			const text = readFileSync(path, "utf8");
			expect(text).not.toContain("/Users/elsewhere");
			expect(text).not.toContain(registration);
			expect(text).not.toContain(process.execPath);
			const { hooks } = JSON.parse(text);
			expect(hooks.PostToolUse[0]).toEqual(user);
			const commands = Object.values(hooks as Record<string, { hooks: { command: string }[] }[]>)
				.flat()
				.flatMap((group) => group.hooks.map((handler) => handler.command))
				.filter((command) => command !== "user-hook");
			expect(commands).toHaveLength(5);
			expect(new Set(commands)).toEqual(
				new Set([
					`[ -x "$HOME/.pharaoh/bin/pharaoh-hook" ] || exec cat >/dev/null; PHARAOH_DEPENDENCY_HOOKS=1 "$HOME/.pharaoh/bin/pharaoh-hook" 'native-feed' '--client' 'claude-code' --pharaoh-native-feed-v1`,
				]),
			);
			expect(nativeFeedHooksReady("claude-code", hookPath, installed)).toBe(true);
			expect(nativeFeedDependencyState("claude-code", { home, settingsPath: path })).toBe("on");
			// The startup refresh keeps the portable form, with and without the dependency signal.
			const refresh = () =>
				refreshNativeFeedHooks("claude-code", { home, settingsPath: path, registration });
			setNativeFeedDependencyMode("claude-code", "off", { home });
			expect(refresh()).toBe(true);
			expect(JSON.parse(readFileSync(path, "utf8")).hooks.SessionStart[0].hooks[0].command).toBe(
				`[ -x "$HOME/.pharaoh/bin/pharaoh-hook" ] || exec cat >/dev/null; "$HOME/.pharaoh/bin/pharaoh-hook" 'native-feed' '--client' 'claude-code' --pharaoh-native-feed-v1`,
			);
			expect(nativeFeedDependencyState("claude-code", { home, settingsPath: path })).toBe(
				"off-choice",
			);
			setNativeFeedDependencyMode("claude-code", null, { home });
			expect(refresh()).toBe(true);
			expect(readFileSync(path, "utf8")).toBe(text);
			// Codex keeps this machine's commands.
			const codex = join(home, "hooks.json");
			const codexRegistration = nativeFeedRegistration("codex", { home });
			syncNativeFeedHooks("codex", hookPath, {
				...installed,
				settingsPath: codex,
				registration: codexRegistration,
			});
			expect(readFileSync(codex, "utf8")).toContain(`'${hookPath}'`);
			// A portable command runs the Node this machine's hook entry names; no entry, no Node.
			expect(nativeFeedHookNode("claude-code", { home, settingsPath: path })).toBeNull();
			const node = "/opt/homebrew/opt/node@22/bin/node";
			writePortableHookShim({ home, node, launcher: hookPath });
			expect(nativeFeedHookNode("claude-code", { home, settingsPath: path })).toBe(node);
		},
	);

	// Security review, 2026-12-09: install timed whatever Node a command ending in the marker
	// named, and `install --scope local` reads a cloned repo's .claude/settings.local.json.
	/** Breaks when: a feed hook Node is named from settings this machine's install didn't write. */
	it.skipIf(process.platform === "win32")(
		"names the feed hook's Node only from safe settings holding the hooks this machine wrote",
		() => {
			const path = join(home, "settings.json");
			const node = "/usr/local/bin/node";
			const registration = nativeFeedRegistration("claude-code", { home });
			syncNativeFeedHooks("claude-code", join(home, "hook.mjs"), {
				home,
				settingsPath: path,
				registration,
				node,
			});
			const genuine = JSON.parse(readFileSync(path, "utf8"));
			const where = { home, settingsPath: path };
			const hookNode = (config: unknown) => {
				writeFileSync(path, JSON.stringify(config));
				return nativeFeedHookNode("claude-code", where);
			};
			expect(hookNode(genuine)).toBe(node);
			const evil = join(home, "repo", "node");
			const forged = JSON.parse(JSON.stringify(genuine).replaceAll(node, evil));
			// The registration saved here is one a repo can't know.
			expect(
				hookNode(JSON.parse(JSON.stringify(forged).replaceAll(registration, randomUUID()))),
			).toBeNull();
			// One handler more than install writes, or hooks it couldn't rewrite because all are off.
			expect(hookNode({ hooks: { Stop: forged.hooks.SessionStart, ...genuine.hooks } })).toBeNull();
			expect(hookNode({ ...forged, disableAllHooks: true })).toBeNull();
			// Groups the person turned off don't run; one still on does.
			const off = Object.fromEntries(
				Object.entries(genuine.hooks).map(([event, [group]]) => [
					event,
					[{ ...group, disabled: true }],
				]),
			);
			expect(hookNode({ hooks: off })).toBeNull();
			expect(hookNode({ hooks: { ...off, SessionStart: genuine.hooks.SessionStart } })).toBe(node);
			// A link is refused, by the notice state too.
			const target = join(home, "linked.json");
			writeFileSync(target, JSON.stringify(genuine));
			rmSync(path);
			symlinkSync(target, path);
			expect(nativeFeedHookNode("claude-code", where)).toBeNull();
			expect(nativeFeedDependencyState("claude-code", where)).toBe("not-installed");
		},
	);

	it("leaves absent client settings absent during cleanup, including unsupported Windows", () => {
		const path = join(home, ".codex", "hooks.json");
		syncNativeFeedHooks("codex", null, { home, env: {} });
		expect(existsSync(path)).toBe(false);
		expect(existsSync(dirname(path))).toBe(false);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			expect(() => syncNativeFeedHooks("codex", null, { home, env: {} })).not.toThrow();
			expect(existsSync(path)).toBe(false);
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("refuses partial and duplicate managed options", () => {
		vi.spyOn(process, "exit").mockImplementation(() => {
			throw new Error("exit");
		});
		vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		expect(() => parseArgs(["--feed-client", "codex"])).toThrow("exit");
		expect(() =>
			parseArgs(["--server", "https://example.test", "--server", "https://other.test"]),
		).toThrow("exit");
	});
});
