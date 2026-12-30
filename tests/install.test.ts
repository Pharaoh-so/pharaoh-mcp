/** Installer orchestration against real isolated client configurations. */
import { execFile, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { packagedMemoryBundle } from "../project-memory/bundle.mjs";
import { readActiveMemoryClients } from "../project-memory/client-settings.mjs";
import { writeHookPreferences } from "../project-memory/preferences.mjs";
import { configureChangeReview, syncMemoryHooks } from "../project-memory/setup.mjs";
import { setNativeFeedEnabled, syncNativeFeedHooks } from "../runtime/feed-hooks.mjs";
import { readFeedRegistration } from "../runtime/feed-identity.mjs";
import * as releases from "../runtime/launcher-v1.mjs";
import type { RuntimeDeviceApproval, RuntimeEnrollmentIntent } from "../runtime/runtime-client.mjs";
import {
	deadPharaohHooks,
	guardedPharaohHooks,
	refusedHookSettings,
	syncUpdateNoticeHook,
	updateRuntimeHooks,
} from "../runtime/runtime-hooks.mjs";
import { setWindowsPrivatePathHelper } from "../runtime/runtime-storage.mjs";
import {
	copyUpdateNoticeHook,
	readUpdateState,
	updateNotice,
	writeUpdateState,
} from "../runtime/update-notice.mjs";
import {
	activationBox,
	DeviceCodeExpiredError,
	pollOnce,
	printAuthSuccess,
	privacyLine,
	requestDeviceCode,
} from "../src/auth.js";
import { restartDesktop } from "../src/client-install.js";
import type { Credentials } from "../src/credentials.js";
import { diagnoseLocalSetup, renderLocalSetupDiagnosis } from "../src/doctor.js";
import { abortOnEnter, askYesNo, printLines, showProgress } from "../src/helpers.js";
import {
	type AgentLaunch,
	canStartAgent,
	codexHookUntrusted,
	type InstallOptions,
	installUpdateNotice,
	runInstall,
	startAgent,
	validateInstallArguments,
} from "../src/install.js";
import { gitWorktreeRoot, resolveInstallScope } from "../src/install-scope.js";
import { allowReadTools, installReadTools } from "../src/install-skills.js";
import type { ClientTarget, InstallScope, LaunchConfig } from "../src/install-types.js";
import * as runtime from "../src/runtime.js";
import {
	configureClients,
	discoverClients,
	freshRuntimeClients,
	legacyMigrations,
	preflightInstallScope,
	verifiedCodingClients,
} from "../src/setup.js";
import { SETUP_TOOL_PROMPT } from "../src/setup-prompt.generated.js";
import { getPackageVersion, PACKAGE_NAME } from "../src/version.js";
import { memoryRelease, runtimePackage } from "./fixtures/memory-release.js";
import { releaseSigner } from "./fixtures/release-signer.js";
import { claudeReleases } from "./native-feed-test-support.js";

// These tests answer for Pharaoh with a stubbed global fetch: send its transport there.
vi.mock("../runtime/pharaoh-tls.mjs", async (load) => ({
	...(await load<object>()),
	pharaohFetch: (...request: Parameters<typeof fetch>) => fetch(...request),
}));

const CREDENTIALS: Credentials = {
	version: 2,
	access_token: "fixture-access",
	refresh_token: "fixture-refresh",
	expires_at: "2999-01-01T00:00:00Z",
	refresh_expires_at: "2999-02-01T00:00:00Z",
	expires_in: 604800,
	sse_url: "https://mcp.pharaoh.so/sse/fixture",
	github_login: "fixture",
	tenant_name: "fixture",
	repos: ["example"],
};

const CLAUDE_INTENT: RuntimeEnrollmentIntent = {
	client: "claude-code",
	installationId: "df37cf55-c42c-457f-9cf9-07e42b9ffbdc",
	generation: "1802b973-d42b-41ef-a6aa-f99c864d1ccd",
	policyVersion: "runtime-v1",
};
const CODEX_INTENT: RuntimeEnrollmentIntent = {
	...CLAUDE_INTENT,
	client: "codex",
	installationId: "f7074bf4-c53a-4b84-a158-9b049bb8f0e2",
	generation: "0f0f5f85-9f58-403d-8f3f-619964bf54c4",
};
const APPROVAL: RuntimeDeviceApproval = {
	...CLAUDE_INTENT,
	approvalId: "a".repeat(64),
	expiresAt: "2999-01-01T00:00:00Z",
};
const RUNTIME_SESSION = "011e2c33-3e78-4d7a-8363-d1b99c095c38";

/** Replay the installer terminal, including autowrap and in-place progress/menu redraws. */
function visibleRows(transcript: string, width: number) {
	const rows = [""];
	let x = 0,
		y = 0;
	const next = () => {
		x = 0;
		y++;
		rows[y] ??= "";
		if (y === 24) {
			rows.shift();
			y--;
		}
	};
	for (const token of transcript.replaceAll("\x1b", "␛").match(/␛\[[?\d;]*[A-Za-z]|[\s\S]/gu) ??
		[]) {
		if (token.startsWith("␛")) {
			if (token.endsWith("A")) y = Math.max(0, y - Number(token.slice(2, -1)));
			if (token.endsWith("K")) rows[y] = "";
			if (token.endsWith("J")) {
				rows.length = y + 1;
				rows[y] = rows[y].slice(0, x);
			}
		} else if (token === "\r") x = 0;
		else if (token === "\n") next();
		else {
			if (x === width) next();
			rows[y] = rows[y].slice(0, x) + token + rows[y].slice(x + 1);
			x++;
		}
	}
	return rows.map((row) => row.trimEnd()).join("\n");
}

function contents(...paths: string[]) {
	return paths.map((path) => readFileSync(path, "utf8"));
}

function readJson(path: string) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: unknown) {
	writeFileSync(path, JSON.stringify(value));
}

describe("NPX developer install", () => {
	let home: string;
	let output: string[];
	const launch = { command: process.execPath, args: ["/fixture/pharaoh.js"] };

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "pharaoh-install-"));
		output = [];
		mkdirSync(join(home, ".claude"));
		mkdirSync(join(home, ".codex"));
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});

	/** `clis` answer `--version`, so discovery sees them start; nothing else runs. */
	function options(overrides: Partial<InstallOptions> = {}, clis: string[] = []): InstallOptions {
		const clientOptions = {
			home,
			env: { PATH: "" },
			platform: "darwin" as const,
			execute: (command: string, args: readonly string[]) => {
				if (clis.includes(command) && args[0] === "--version") return `${command} 2.1.0`;
				throw new Error("No client CLI is installed in this fixture");
			},
		};
		return {
			server: "https://mcp.pharaoh.so",
			interactive: false,
			scope: "global",
			...overrides,
			dependencies: {
				discover: () => discoverClients(clientOptions),
				migrations: (targets) => legacyMigrations(targets, clientOptions),
				preflightScope: (targets, scope) =>
					preflightInstallScope(targets, { ...clientOptions, scope }),
				authenticate: async () => ({ credentials: CREDENTIALS }),
				freshRuntimeClients: (targets) => freshRuntimeClients(targets, clientOptions),
				verifiedRuntimeClients: (flags) => verifiedCodingClients({ ...clientOptions, ...flags }),
				runtimeIntent: () => null,
				attachRuntime: async () => false,
				runtime: async () => launch,
				// Registration writes the files; a CLI only marks an agent the installer can start.
				configure: (targets, config, flags) =>
					configureClients(
						targets.map(({ cli: _cli, ...target }) => target),
						config,
						{ ...clientOptions, ...flags },
					),
				ask: async () => false,
				choose: async () => 0,
				startAgent: rejected("No agent starts in this fixture"),
				write: (...lines) => output.push(...lines),
				latest: async () => null,
				updateNotice: (clients, node, flags) =>
					installUpdateNotice(clients, node, { ...flags, home, env: {} }),
				// The fixture runtime has no hook files, so every hook it writes would read as dead.
				deadHooks: () => [],
				foreignHooks: () => 0,
				// Starting a real Node per install would make the slow-Node note depend on load.
				probeHookNode: () => null,
				savedCredentials: () => null,
				...overrides.dependencies,
			},
		};
	}

	function desktopConfig() {
		const dir = join(home, "Library", "Application Support", "Claude");
		mkdirSync(dir, { recursive: true });
		return join(dir, "claude_desktop_config.json");
	}
	function progressStream(chunks: string[], columns = 80, isTTY = true) {
		return {
			isTTY,
			columns,
			write: (chunk: string | Uint8Array) => chunks.push(String(chunk)) > 0,
		};
	}
	function runFixture(overrides: Partial<InstallOptions> = {}, clis: string[] = []) {
		return runInstall(options(overrides, clis));
	}

	function installWith(dependencies: InstallOptions["dependencies"], clis?: string[]) {
		return runFixture({ dependencies }, clis);
	}

	function rejected(message: string) {
		return async () => {
			throw new Error(message);
		};
	}

	const codexLaunch = { client: "codex", command: "codex", args: [SETUP_TOOL_PROMPT] };
	const activation = {
		user_code: "TEST-0000",
		verification_uri: "https://example.test/activate",
		verification_uri_complete: "https://example.test/activate?code=TEST-0000",
		expires_in: 300,
	};
	const device = activationBox(activation);

	/** Use the shipping scope, progress, consent and launch controls against isolated client files. */
	function terminal(mode = "color") {
		vi.stubEnv("HOME", home);
		vi.stubEnv("TERM", mode === "TERM" ? "dumb" : "xterm-256color");
		vi.stubEnv("NO_COLOR", mode === "NO_COLOR" ? "1" : undefined);
		vi.stubEnv("CI", mode === "CI" ? "1" : undefined);
		const input = Object.assign(new PassThrough(), { isTTY: true });
		const screen = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 24 });
		const stdin = vi
			.spyOn(process, "stdin", "get")
			.mockReturnValue(input as unknown as typeof process.stdin);
		const stderr = vi
			.spyOn(process, "stderr", "get")
			.mockReturnValue(screen as unknown as typeof process.stderr);
		onTestFinished(() => {
			stdin.mockRestore();
			stderr.mockRestore();
		});
		const startAgent = vi.fn(async () => true);
		const log = { text: "" };
		screen.on("data", (chunk) => {
			log.text += String(chunk);
		});
		const replies = (keys: string) => setImmediate(() => input.write(keys));
		async function run(
			deps: InstallOptions["dependencies"],
			afterConfigure?: InstallOptions["afterConfigure"],
		) {
			log.text = "$ install\n";
			const dependencies = { startAgent, canRestartDesktop: () => false, ...deps };
			const fixture = options({ branded: true, dependencies, afterConfigure }, ["claude", "codex"]);
			delete fixture.scope;
			delete fixture.interactive;
			delete fixture.dependencies?.write;
			delete fixture.dependencies?.choose;
			delete fixture.dependencies?.ask;
			expect(await runInstall(fixture)).toBe(0);
		}
		return { screen, log, startAgent, replies, run };
	}

	it("shows the entire fresh and returning install above the launch choice on 80×24", async () => {
		mkdirSync(join(home, ".cursor"));
		desktopConfig();
		const { screen, log, replies, startAgent, run } = terminal();
		const visible = () => visibleRows(log.text, screen.columns);
		let scope = "",
			launch = "",
			beforeDetails = "",
			waiting = "";
		screen.on("data", (chunk) => {
			const text = String(chunk);
			if (text.includes("Where should Pharaoh run?")) {
				scope = visible();
				replies("\r");
			} else if (text.includes("❯ Claude Code")) {
				launch = visible();
				beforeDetails = log.text;
				replies("jd");
			} else if (text.includes("d back")) replies(text.includes("1/2") ? "j" : "d\r");
		});
		async function capture(reused: boolean) {
			const credentials = { ...CREDENTIALS, repo_count: 7 };
			const allow = reused ? ["mcp__pharaoh"] : [];
			writeJson(join(home, ".claude", "settings.json"), { permissions: { allow } });
			await run(
				{
					latest: async () => "99.99.99",
					authenticate: async (_server, _intents, ui) => {
						if (reused) return { credentials, reused: true };
						ui.activation(device);
						waiting = visible().replaceAll("\n", "");
						return { credentials };
					},
				},
				async (_credentials, _clients, note, scope) =>
					installReadTools(scope, note, note.detail ?? note, home),
			);
			expect(scope).toContain("Where should Pharaoh run?\n❯ Global (recommended)\n  Local");
			expect(scope).not.toContain("details");
			if (!reused) {
				expect(waiting).toMatch(/Compare this code in your browser[ │]*TEST-0000/);
				expect(waiting).toContain("https://example.test/activate?code=TEST-0000");
				expect(waiting).toContain("Keep this running until sign-in is approved");
			}
			const details = log.text.slice(beforeDetails.length);
			expect(details).toContain("https://pharaoh.so/docs/use-pharaoh/handoff");
			for (const line of [
				reused ? "now allows" : "read-only Pharaoh",
				"Handoff",
				"Other MCP clients:",
				"99.99.99",
				"Desktop Code may use its previous Desktop registration",
			]) {
				expect(beforeDetails).not.toContain(line);
				expect(details.replaceAll("\n", "")).toContain(line);
			}
			expect(beforeDetails).not.toContain("read-only Pharaoh");
			expect(beforeDetails).toContain("\x1b[2m[d] details\x1b[0m");
			expect(details).toContain("Claude Desktop:");
			expect(startAgent).toHaveBeenLastCalledWith(codexLaunch);
			return launch;
		}
		const fresh = await capture(false);
		expect(fresh).toMatchInlineSnapshot(`
   "$ install

   █▀▀▀▄ █   █ ▄▀▀▀▄ █▀▀▀▄ ▄▀▀▀▄ ▄▀▀▀▄ █   █
   █▄▄▄▀ █▄▄▄█ █   █ █▄▄▄▀ █   █ █   █ █▄▄▄█
   █     █   █ █▀▀▀█ █  █  █▀▀▀█ █   █ █   █
   █     █   █ █   █ █   █ █   █ ▀▄▄▄▀ █   █

   ✓ Signed in as fixture · 7 mapped repos

   ╭────────────────────────────────────────────╮
   │ Structure only, never your code or prompts │
   │ pharaoh.so/docs/use-pharaoh/security       │
   ╰────────────────────────────────────────────╯

   ✓ Connected to Claude Desktop, Claude Code, Codex and Cursor
   ! Review Pharaoh in Claude Desktop.
   ! Codex: trust the Pharaoh hook in /hooks

   Try Pharaoh in:  [d] details
   ❯ Claude Code
     Codex
     Skip"
 `);
		// Both paths must match the same complete set of rows, including blank lines.
		expect(await capture(true)).toBe(fresh);
		for (const columns of [40, 38]) {
			screen.columns = columns;
			const narrow = await capture(false);
			expect(narrow).toContain("$ install\nPHARAOH");
			expect(narrow).not.toContain("╭");
			expect(narrow.replaceAll("\n", "")).toContain("pharaoh.so/docs/use-pharaoh/security");
			expect(narrow.match(/❯/g)).toHaveLength(1);
			expect(narrow).toContain("! Review Pharaoh in Claude Desktop.");
			expect(narrow).toContain("  Skip");
		}
	});

	it.each([
		false,
		true,
	])("keeps the disclosure through device approval (queued diagnostic: %s)", async (queued) => {
		const { log, run, screen, replies } = terminal();
		let waiting = "";
		screen.on("data", (chunk) => {
			if (/❯ Global|❯ Claude Code/.test(String(chunk))) replies("\r");
		});
		await run({
			runtime: async (_install, diagnostic) => {
				if (queued) diagnostic("Fixture warning");
				return launch;
			},
			runtimeIntent: claudeIntent,
			authenticate: async (_server, intents, ui) => {
				ui.activation(device);
				waiting = visibleRows(log.text, screen.columns);
				return {
					credentials: CREDENTIALS,
					runtimeApprovals: intents.map((intent) => ({ ...APPROVAL, ...intent })),
				};
			},
		});
		expect(waiting).toContain(
			"Eligible new managed clients send runtime usage metadata by default.",
		);
		expect(waiting).toContain("--skip-runtime");
		expect(waiting).toContain("TEST-0000");
		if (queued) expect(waiting).toContain("Fixture warning");
		expect(waiting).toContain("#optional-runtime-analytics");
	});

	it("keeps the second agent through details and resize, then starts it in the Local checkout", async () => {
		const root = fixtureCheckout("Sample checkout");
		const { screen, log, run, replies, startAgent } = terminal();
		screen.columns = 40;
		const menus: string[] = [];
		screen.on("data", (chunk) => {
			const text = String(chunk);
			if (text.includes("❯ Global") || text.includes("❯ Claude Code")) {
				screen.columns = 80;
				replies("j");
			} else if (text.includes("❯ Local") || text.includes("❯ Codex")) {
				if (screen.columns === 80) {
					screen.columns = 40;
					screen.emit("resize");
					return;
				}
				menus.push(visibleRows(log.text, 40));
				replies(menus.length === 1 ? "\r" : "d");
			} else if (text.includes("d back")) {
				if (screen.columns === 40) {
					screen.columns = 80;
					screen.emit("resize");
				} else replies("d\r");
			}
		});
		await run({
			resolveRoot: () => root,
			configure: (targets) => targets.map(({ client }) => ({ client, status: "configured" })),
		});
		expect(menus).toHaveLength(2);
		expect(menus[0]).toContain("❯ Local");
		expect(menus[0]).not.toContain("details");
		expect(menus[1]).toContain("❯ Codex");
		for (const menu of menus) {
			expect(menu.match(/❯/g)).toHaveLength(1);
			expect(menu.startsWith("$ install\n")).toBe(true);
		}
		expect(startAgent).toHaveBeenCalledExactlyOnceWith({ ...codexLaunch, cwd: root });
	});

	it.each(["NO_COLOR", "CI", "TERM"])("keeps scope and consent plain under %s", async (mode) => {
		const { screen, log, replies, startAgent, run } = terminal(mode);
		const answers = ["1", "n", "d", "2"];
		screen.on("data", (chunk) => {
			if (/Choice: |Report basic usage/.test(String(chunk))) replies(answers.shift() + "\n");
		});
		const disableRuntime = vi.fn(async () => "disabled" as const);
		await run({
			disableRuntime,
			freshRuntimeClients: () => [],
			runtimeIntent: claudeIntent,
			verifiedRuntimeClients: () => ["claude-code"],
		});
		expect(log.text).not.toContain("\x1b");
		expect(log.text).toContain("1. Global (recommended)");
		expect(log.text).toContain("Report basic usage");
		expect(disableRuntime).toHaveBeenCalledWith("claude-code");
		expect(log.text.match(/Other MCP clients:/g)).toHaveLength(1);
		if (mode === "TERM") {
			expect(log.text).toContain("2. Codex");
			expect(startAgent).toHaveBeenCalledWith(codexLaunch);
		} else {
			expect(log.text).not.toContain("[d] details");
			expect(log.text).toContain("Start: codex");
			expect(startAgent).not.toHaveBeenCalled();
		}
	});

	// Breaks when a sign-in without repos yet prints a count or a link: people pick repos in the
	// browser right after, so either line would be out of date.
	it("says nothing about repos before any are picked, and shows warnings once on a pipe", async () => {
		vi.stubEnv("HOME", home);
		const status = await runFixture(
			{
				branded: true,
				afterConfigure: async (_credentials, _clients, note) => {
					note("Fixture warning");
					note.detail?.("Fixture migration");
				},
				dependencies: {
					authenticate: async () => ({ credentials: { ...CREDENTIALS, repos: [] } }),
				},
			},
			["claude"],
		);
		expect(status).toBe(0);
		expect(output).toContain("✓ Signed in as fixture");
		expect(output.join("\n")).not.toMatch(/0 mapped|GitHub App/);
		expect(output).toContain("Fixture warning");
		expect(output.filter((line) => line === "Fixture migration")).toHaveLength(1);
		expect(output.join("\n")).not.toContain("\x1b");
		expect(output).toContain(`Start: claude "${SETUP_TOOL_PROMPT}"`);
	});
	const legacyPin = { command: "npx", args: ["@pharaoh-so/mcp@0.3.50"] };
	function writeClaudeRegistration(pharaoh: object) {
		writeJson(join(home, ".claude.json"), { mcpServers: { pharaoh } });
	}
	function claudeRegistration() {
		return readJson(join(home, ".claude.json")).mcpServers.pharaoh;
	}
	function expectedClaudeRegistration(root?: string) {
		const scope = root ? ["--install-scope", "local", "--install-root", root] : [];
		const feed = ["--feed-client", "claude-code", "--feed-registration", expect.any(String)];
		return { command: launch.command, args: [...launch.args, ...scope, ...feed] };
	}

	function claudeTarget() {
		return { client: "claude-code" as const, path: join(home, ".claude.json") };
	}
	function localClaude(root: string, ...others: ClientTarget[]): InstallOptions["dependencies"] {
		return {
			discover: () => [{ ...claudeTarget(), cli: "claude" }, ...others],
			resolveRoot: () => root,
			configure: (targets, config, flags) => configureClients(targets, config, { home, ...flags }),
			updateNotice: async () => {},
		};
	}

	const claudeIntent = (client: string) => (client === "claude-code" ? CLAUDE_INTENT : null);

	async function approvedSignIn() {
		const credentials = { ...CREDENTIALS, runtime_session: RUNTIME_SESSION };
		return { credentials, runtimeApprovals: [APPROVAL] };
	}

	function expectCli(result: ReturnType<typeof runCli>, status: number, message: string) {
		expect(result.status, result.stderr).toBe(status);
		expect(result.stderr).toContain(message);
	}

	function runCli(...args: string[]) {
		return runCliWith({}, ...args);
	}

	function fixtureCheckout(name: string) {
		const root = join(home, name);
		expect(spawnSync("git", ["init", "--quiet", root]).status).toBe(0);
		return realpathSync(root);
	}

	it("accepts claude-worktree as a question query, install path and scoped cleanup path", () => {
		const checkout = "claude-worktree";
		const query = runCli("search_functions", "--repo", "fixture", "--query", checkout);
		expectCli(query, 3, "not signed in");
		const local = ["--scope", "local"];
		const install = ["install", ...local, "--path"];
		expectCli(runCli(...install, checkout, "--help"), 0, "pharaoh-mcp install");
		const missing = runCliWith({ cwd: home }, ...install, checkout);
		expectCli(missing, 1, "installation could not finish");
		const invalid = runCli(...install, "--pharaoh-claude-generation");
		expectCli(invalid, 2, "--path needs a repository directory");
		fixtureCheckout(checkout);
		const env = { cwd: home, PATH: process.env.PATH ?? "" };
		const args = ["cleanup", ...local, "--client", "claude-code", "--path", checkout];
		expectCli(runCliWith(env, ...args), 0, "selected installation removed");
	}, 20_000);

	it("rejects piped Claude dispatch before credentials, network or MCP even on refused Node", () => {
		const command = "claude-worktree";
		const flag = "--pharaoh-claude-generation";
		const id = "10000000-0000-4000-8000-000000000001";
		const trace = `import fs from "node:fs";import net from "node:net";import {syncBuiltinESMExports} from "node:module";
			for(const method of ["readFileSync","openSync","lstatSync"]) {
				const read=fs[method];fs[method]=(path,...args)=>{
					if(String(path).endsWith("/credentials.json"))process.stderr.write("READ_CREDENTIALS");
					return read(path,...args)
				}
			}
			const connect=net.Socket.prototype.connect;
			net.Socket.prototype.connect=function(...args){
				if(JSON.stringify(args[0]).includes('"port"')) {process.stderr.write("NETWORK");process.exit(9)}
				return connect.apply(this,args)
			};
			syncBuiltinESMExports();`;
		for (const args of [
			[command],
			[flag, id],
			[command, flag, id],
			[command, flag, id, flag, id],
			[command, flag, "bad", "--logout"],
		]) {
			const old =
				args.length === 5
					? 'Object.defineProperty(process.versions,"openssl",{value:"3.0.15"});'
					: "";
			const run = runCliWith(
				{
					input: '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n',
					NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(trace + old)}`,
				},
				...args,
			);
			expectCli(run, 1, "not active for this Claude checkout");
			expect(run.stderr).not.toMatch(/READ_CREDENTIALS|NETWORK/);
			expect(run.stdout).toBe("");
		}
	}, 30_000);

	function runCliWith({ input, cwd, ...env }: Record<string, string>, ...args: string[]) {
		const tsx = createRequire(import.meta.url).resolve("tsx/cli");
		return spawnSync(process.execPath, [tsx, join(__dirname, "../src/index.ts"), ...args], {
			encoding: "utf8",
			cwd,
			timeout: 20_000,
			input,
			env: {
				HOME: home,
				PATH: dirname(process.execPath),
				PHARAOH_MCP_DISABLE_BROWSER: "1",
				...env,
			},
		});
	}

	it("migrates exact Codex handlers on reinstall and preserves disabled, customized and removed slots", async () => {
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("CODEX_HOME", join(home, ".codex"));
		const config = join(home, ".codex", "config.toml");
		const path = join(home, ".codex", "hooks.json");
		const install = () =>
			installWith({
				discover: () => [{ client: "codex", path: config }],
				localAnalyzer: () => ({ root: home, entry: "fixture", reader: "fixture" }),
				updateNotice: async () => {},
				nativeFeedHooks: () => {},
			});
		expect(await install()).toBe(0);
		const { hooks } = readJson(path);
		hooks.UserPromptSubmit[0].hooks[0].timeout = 5;
		hooks.PreToolUse[1].hooks[0].enabled = false;
		delete hooks.PostToolUse;
		hooks.Stop[0].hooks[0].timeout = 3;
		hooks.Stop.push({ hooks: [{ type: "command", command: "user-hook" }] });
		writeJson(path, { hooks });
		const before = readFileSync(path, "utf8");
		const registered = readFileSync(config, "utf8");
		for (const flag of ["hooks", "codex_hooks"]) {
			writeFileSync(config, `${registered}\n[features]\n${flag} = false\n`);
			expect(await install()).toBe(0);
			expect(readFileSync(path, "utf8")).toBe(before);
		}
		writeFileSync(config, registered);
		expect(await install()).toBe(0);
		hooks.Stop[0].hooks[0].timeout = 9;
		expect(readJson(path)).toEqual({ hooks });
	});

	// The fake reader is a shell script, so this runs where the platform is only pretended.
	it.skipIf(process.platform === "win32")(
		"names the settings Windows refused and what to change, then adds the hooks once they pass",
		async () => {
			const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
			const windows = () =>
				Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) vi.stubEnv(name, undefined);
			vi.stubEnv("HOME", home);
			const reader = join(home, "reader");
			writeFileSync(reader, '#!/bin/sh\n. "$0.answer"\n', { mode: 0o755 });
			// A busy Mac can spend longer vetting a new program than one check is allowed to take.
			spawnSync(reader);
			const codex = join(home, ".codex", "hooks.json");
			const claude = join(home, ".claude", "settings.json");
			for (const path of [codex, claude]) writeFileSync(path, "{}");
			const advice = (label: string, paths: string) =>
				`${label} hooks are off: ${paths} may be open to other Windows accounts. In Properties > Security > Advanced, make yourself the owner. Keep yourself, SYSTEM and Administrators, remove anyone else, then run npx @pharaoh-so/mcp@latest install.`;
			// The reader's answer, the installer's line, the client the doctor can't count, the files hooked.
			const steps: Array<[string, string[], string[], string[]]> = [
				// Codex first ran as administrator: its folder and file are named together.
				[
					"*/.codex*) exit 1",
					[advice("Codex", `${dirname(codex)} and ${codex}`)],
					["codex"],
					[claude],
				],
				// Only a file was replaced as administrator.
				["*/hooks.json) exit 1", [advice("Codex", codex)], ["codex"], [claude]],
				// A check that couldn't run says nothing about the owner.
				[
					"*/.codex) exit 3",
					[
						"Codex: saved-worktree hooks could not be configured. Hosted queries remain available. Run npx @pharaoh-so/mcp@latest install to try again.",
					],
					[],
					[claude],
				],
				["none) ", [], [], [codex, claude]],
			];
			for (const [rule, lines, uncounted, hooked] of steps) {
				writeFileSync(
					`${reader}.answer`,
					`case "$3" in ${rule};; esac\n[ "$2" = create-file ] && : > "$3"\n[ -e "$3" ] || exit 2\nexit 0\n`,
				);
				output.length = 0;
				try {
					const status = await installWith({
						discover: () => [
							{ client: "codex", path: join(home, ".codex", "config.toml") },
							claudeTarget(),
						],
						verifiedRuntimeClients: () => ["codex", "claude-code"],
						updateNotice: async () => {},
						nativeFeedHooks: () => {},
						// The first step that needs the reader; registration before it stays on this platform.
						localAnalyzer: () => {
							windows();
							setWindowsPrivatePathHelper(reader);
							return { root: home, entry: "fixture", reader };
						},
					});
					expect(status).toBe(0);
					// A relative profile path names no settings: doctor still reports, for the other client too.
					for (const [env, reported] of [
						[{}, uncounted],
						[{ CLAUDE_CONFIG_DIR: "claude" }, uncounted],
						[{ CODEX_HOME: "./codex" }, []],
					] as const) {
						const doctor = renderLocalSetupDiagnosis(diagnoseLocalSetup({ home, env }));
						const unknown = [...doctor.matchAll(/can't run \((.+)\): unknown\./g)];
						expect(unknown.map((match) => match[1])).toEqual(reported);
						expect(doctor).not.toContain(home);
					}
					const local = { scope: { kind: "local", root: "repo" } } as const;
					expect(refusedHookSettings("codex", local)).toEqual([]);
				} finally {
					Object.defineProperty(process, "platform", platform);
				}
				expect(output.filter((line) => /hooks (?:are off|could not)/.test(line))).toEqual(lines);
				expect(
					[codex, claude].filter((path) => readFileSync(path, "utf8").includes("local-worktree")),
				).toEqual(hooked);
			}
		},
		30_000,
	);

	it("requires an explicit Global install for the delegation pilot", () => {
		expect(validateInstallArguments(["--native-delegation"])).toContain("--scope global");
		expect(validateInstallArguments(["--scope", "local", "--native-delegation"])).toContain(
			"--scope global",
		);
		expect(validateInstallArguments(["--scope", "global", "--native-delegation"])).toBeNull();
	});

	it.skipIf(typeof process.getuid !== "function")(
		"offers delegation only for enabled managed hooks on a qualified or later-patch CLI build",
		async () => {
			const offer = vi.fn<NonNullable<InstallOptions["offerNativeDelegation"]>>(async () => null);
			const hooks = vi.fn(syncNativeFeedHooks);
			const codexConfig = join(home, ".codex", "config.toml");
			const targets: ClientTarget[] = [
				{ client: "codex", path: codexConfig, cli: "codex", version: "0.166.0" },
				{ ...claudeTarget(), cli: "claude", version: "2.1.329" },
			];
			const install = options({
				offerNativeDelegation: offer,
				dependencies: {
					discover: () => targets,
					verifiedRuntimeClients: () => ["codex", "claude-code"],
					nativeFeedHooks: hooks,
				},
			});
			expect(await runInstall(install)).toBe(0);
			expect(hooks).toHaveBeenCalled();
			expect(offer.mock.calls).toEqual([["codex", "0.166.0", expect.any(Function)]]);
			const eligible = offer.mock.calls[0][2];
			expect(eligible()).toBe(true);
			writeFileSync(codexConfig, "\n[features]\nhooks = false\n", { flag: "a" });
			expect(eligible()).toBe(false);
			offer.mockClear();
			expect(await runInstall(install)).toBe(0);
			expect(offer).not.toHaveBeenCalled();

			writeFileSync(
				codexConfig,
				readFileSync(codexConfig, "utf8").replace("hooks = false", "hooks = true"),
			);
			setNativeFeedEnabled("codex", false, { home });
			offer.mockClear();
			expect(await runInstall(install)).toBe(0);
			expect(offer).not.toHaveBeenCalled();

			// 2.1.329 is an older build nobody qualified; a later patch of the newest qualified
			// line is offered, as untested-version, through the same classifier the feed uses.
			const { untested } = claudeReleases();
			targets[1].version = untested;
			expect(await runInstall(install)).toBe(0);
			expect(offer.mock.calls).toEqual([["claude-code", untested, expect.any(Function)]]);
		},
	);

	async function configuredClients(overrides: Partial<InstallOptions> = {}) {
		let active: string[] | undefined;
		const afterConfigure: InstallOptions["afterConfigure"] = async (_, clients) => {
			active = clients;
		};
		expect(await runFixture({ ...overrides, afterConfigure })).toBe(0);
		return active;
	}

	it("configures both desktop-only coding clients for a non-pilot account", async () => {
		writeFileSync(join(home, ".claude.json"), '{"theme":"dark"}');
		writeFileSync(join(home, ".codex", "config.toml"), 'model = "fixture-model"\n');
		const active = await configuredClients();
		expect(readJson(join(home, ".claude.json"))).toEqual({
			theme: "dark",
			mcpServers: { pharaoh: expectedClaudeRegistration() },
		});
		const codex = readFileSync(join(home, ".codex", "config.toml"), "utf8");
		expect(codex).toContain('model = "fixture-model"');
		expect(codex).toContain("[mcp_servers.pharaoh]");
		expect(codex).toContain("/fixture/pharaoh.js");
		expect(active).toEqual(["claude-code", "codex"]);
		// The user receives the complete investigation request, not only a setup command.
		expect(output.join("\n")).toContain(SETUP_TOOL_PROMPT);
	});

	it("cancels the scope picker before authentication, runtime preparation or writes", async () => {
		const authenticate = vi.fn(async () => ({ credentials: CREDENTIALS }));
		const runtime = vi.fn(async () => launch);
		const configured = vi.fn(() => []);
		const dependencies = { choose: async () => null, authenticate, runtime, configure: configured };
		expect(await runFixture({ scope: undefined, interactive: true, dependencies })).toBe(0);
		expect(authenticate).not.toHaveBeenCalled();
		expect(runtime).not.toHaveBeenCalled();
		expect(configured).not.toHaveBeenCalled();
		expect(existsSync(join(home, ".claude.json"))).toBe(false);
	});

	it("passes the resolved Local scope into registration, extras and runtime enrollment", async () => {
		const root = fixtureCheckout("Mixed Case Project");
		let extraScope: unknown;
		const intent = vi.fn(() => CLAUDE_INTENT);
		const enabled = vi.fn(async () => true);
		const status = await runFixture({
			scope: "local",
			cwd: join(root, "src"),
			afterConfigure: async (_credentials, _clients, _note, scope) => {
				extraScope = scope;
			},
			dependencies: {
				...localClaude(root),
				runtimeIntent: intent,
				enableRuntime: enabled,
				authenticate: approvedSignIn,
				verifiedRuntimeClients: () => ["claude-code"],
			},
		});
		expect(status).toBe(0);
		const scope = { kind: "local", root };
		expect(extraScope).toEqual(scope);
		expect(intent).toHaveBeenCalledWith("claude-code", { scope });
		expect(enabled).toHaveBeenCalledWith(
			"https://mcp.pharaoh.so",
			APPROVAL,
			RUNTIME_SESSION,
			expect.any(Function),
			{ scope },
		);
		const data = readJson(join(home, ".claude.json"));
		expect(data.mcpServers).toBeUndefined();
		expect(data.projects[root].mcpServers.pharaoh.args).toEqual(
			expectedClaudeRegistration(root).args,
		);
	});

	it("keeps unavailable clients out of both Local preflights without changing their settings", async () => {
		const root = fixtureCheckout("local-repo");
		const desktopPath = join(home, "claude_desktop_config.json");
		const desktop = JSON.stringify({ mcpServers: { pharaoh: launch } });
		const codexPath = join(home, ".codex", "config.toml");
		const codex = "malformed = [";
		writeFileSync(desktopPath, desktop);
		writeFileSync(codexPath, codex);
		const preflight = vi.fn((targets: readonly ClientTarget[], scope: InstallScope) =>
			preflightInstallScope(targets, { home, scope }),
		);
		const extras = vi.fn(async (_scope: InstallScope, targets: readonly ClientTarget[]) => {
			expect(targets.map((target) => target.client)).toEqual(["claude-code"]);
			return [];
		});
		const status = await runFixture({
			scope: "local",
			cwd: root,
			preflightScope: extras,
			dependencies: {
				...localClaude(
					root,
					{ client: "claude-desktop", path: desktopPath },
					{ client: "codex", path: codexPath },
				),
				preflightScope: preflight,
			},
		});
		expect(status).toBe(0);
		expect(preflight).toHaveBeenCalledTimes(2);
		for (const [targets] of preflight.mock.calls)
			expect(targets.map((target) => target.client)).toEqual(["claude-code"]);
		expect(extras).toHaveBeenCalledTimes(2);
		expect(readFileSync(desktopPath, "utf8")).toBe(desktop);
		expect(readFileSync(codexPath, "utf8")).toBe(codex);
		const entry = readJson(join(home, ".claude.json")).projects[root].mcpServers.pharaoh;
		expect(entry.args).toEqual(expectedClaudeRegistration(root).args);
	});

	it("preserves path case and spaces, and repeats invalid Local path input", async () => {
		const responses = ["not a repository", "/Work/Mixed Case Repo"];
		const result = await resolveInstallScope({
			interactive: true,
			kind: "local",
			cwd: "/outside",
			choose: async () => 0,
			askPath: async () => responses.shift() ?? null,
			resolveRoot: (value) => (value === "/Work/Mixed Case Repo" ? value : null),
			write: (...lines) => output.push(...lines),
		});
		expect(result).toEqual({ kind: "local", root: "/Work/Mixed Case Repo" });
		expect(output).toContain("That path is not inside a Git checkout.");
	});

	it("resolves nested checkout paths without accepting an inherited GIT_DIR", () => {
		const root = join(home, "Mixed Case Repo");
		const nested = join(root, "src");
		mkdirSync(nested, { recursive: true });
		const initialized = spawnSync("git", ["init", "--quiet", root], { encoding: "utf8" });
		expect(initialized.status).toBe(0);
		vi.stubEnv("GIT_DIR", join(home, "not-the-project"));
		expect(gitWorktreeRoot(nested)).toBe(realpathSync(root));
	});

	// With no Codex executable its connected registration must stay out of the picker.
	it.each([
		false,
		true,
	])("starts only the picked CLI, including Skip, n and EOF (Codex CLI: %s)", async (hasCodex) => {
		const startAgent = vi.fn(async (_agent: AgentLaunch) => true);
		const choose = vi.fn<(title: string, choices: readonly string[]) => Promise<number | null>>();
		const clis = hasCodex ? ["claude", "codex"] : ["claude"];
		const labels = hasCodex ? ["Claude Code", "Codex", "Skip"] : ["Claude Code", "Skip"];
		const install = options({ interactive: true, dependencies: { choose, startAgent } }, clis);
		const choices = hasCodex ? [1, -1, null] : [0, 1];
		for (const choice of choices) {
			choose.mockResolvedValueOnce(choice);
			expect(await runInstall(install)).toBe(0);
			expect(choose).toHaveBeenLastCalledWith("Try Pharaoh in:", labels);
		}
		expect(choose).toHaveBeenCalledTimes(choices.length);
		expect(output).toContain(`Starting ${labels[Number(hasCodex)]}…`);
		const claude = { client: "claude-code", command: "claude", args: [SETUP_TOOL_PROMPT] };
		expect(startAgent).toHaveBeenCalledExactlyOnceWith(hasCodex ? codexLaunch : claude);
	});

	it("asks and starts nothing without a terminal, or without an agent CLI", async () => {
		const ask = vi.fn(async () => true);
		const choose = vi.fn(async () => 1);
		const startAgent = vi.fn(async () => true);
		const dependencies = { ask, choose, startAgent };
		const clients = ["claude", "codex"];
		expect(await installWith(dependencies, clients)).toBe(0);
		// Summary: connected, Codex hook trust, other-client URL, then one command per agent.
		expect(output).toEqual([
			"✓ Connected to Claude Code and Codex",
			"! Codex: trust the Pharaoh hook in /hooks",
			"Other MCP clients: https://mcp.pharaoh.so/mcp",
			`Start: claude "${SETUP_TOOL_PROMPT}"`,
			`Start: codex "${SETUP_TOOL_PROMPT}"`,
		]);
		// An agent updating an existing sign-in is told to restart, not to start another agent.
		output.length = 0;
		const authenticate = async () => ({ credentials: CREDENTIALS, reused: true as const });
		const returning = { ...dependencies, authenticate };
		expect(await installWith(returning, clients)).toBe(0);
		expect(output.at(-1)).toBe(
			`Restart Claude Code and Codex to use Pharaoh ${getPackageVersion()}.`,
		);
		expect(output.filter((line) => line.startsWith("Start:"))).toEqual([]);
		expect(await runFixture({ interactive: true, dependencies })).toBe(0);
		expect([ask, choose, startAgent].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0]);
		const tty = { isTTY: true };
		expect(canStartAgent({}, tty, tty)).toBe(true);
		expect(canStartAgent({ CI: "true" }, tty, tty)).toBe(false);
		expect(canStartAgent({ NO_COLOR: "1" }, tty, tty)).toBe(false);
		expect(canStartAgent({}, {}, tty)).toBe(false);
	});

	it("gives Claude Desktop, which has no CLI, the request to send: alone, or beside a CLI", async () => {
		desktopConfig();
		rmSync(join(home, ".claude"), { recursive: true });
		rmSync(join(home, ".codex"), { recursive: true });
		// Skip in the menu, so nothing starts.
		const choose = vi.fn(async () => -1);
		const dependencies = { choose, startAgent: vi.fn(async () => true) };
		const desktopLines = () =>
			output.filter((line) => line.includes("Claude Desktop") && line.includes(SETUP_TOOL_PROMPT));
		expect(await runFixture({ interactive: true, dependencies })).toBe(0);
		expect(choose).not.toHaveBeenCalled();
		expect(desktopLines()).toHaveLength(1);
		output.length = 0;
		expect(await runFixture({ interactive: true, dependencies }, ["claude"])).toBe(0);
		expect(choose).toHaveBeenCalledTimes(1);
		expect(desktopLines()).toHaveLength(1);
	});

	it("restarts an open Claude Desktop onto the new registration, keeping the migration consent", async () => {
		const config = desktopConfig();
		const legacy = JSON.stringify({ mcpServers: { pharaoh: legacyPin } });
		writeFileSync(config, legacy);
		rmSync(join(home, ".claude"), { recursive: true });
		rmSync(join(home, ".codex"), { recursive: true });
		// An open Desktop, which writes the legacy pin it loaded back as it quits.
		let open = true;
		const desktop = {
			home,
			env: { PATH: "" },
			platform: "darwin" as const,
			execute: (command: string) => {
				if (command === "/usr/bin/pgrep") {
					if (open) return "813\n";
					// pgrep's exit 1: no process matched, so Desktop is closed.
					throw Object.assign(new Error("no match"), { status: 1 });
				}
				if (command === "/usr/bin/osascript") {
					open = false;
					writeFileSync(config, legacy);
				}
				if (command === "/usr/bin/osascript" || command === "/usr/bin/open") return "";
				throw new Error("Not running, and no client CLI in this fixture");
			},
		};
		const ask = vi.fn(async () => true);
		const dependencies = {
			ask,
			choose: vi.fn(async () => -1),
			canRestartDesktop: () => true,
			configure: ((targets, config, flags) =>
				configureClients(targets, config, { ...desktop, ...flags })) as typeof configureClients,
			restartDesktop: (target: ClientTarget, config: LaunchConfig, flags: object) =>
				restartDesktop(target, config, { ...desktop, ...flags }),
		};
		expect(await runFixture({ interactive: true, dependencies })).toBe(0);
		expect(ask).toHaveBeenLastCalledWith(expect.stringContaining("Restart it now?"));
		expect(readJson(config).mcpServers.pharaoh).toEqual(launch);
		expect(output.join("\n")).toContain("Claude Desktop: open it and ask");
		// Inside Desktop's own terminal it can't restart: no question, and the summary says what to do.
		open = true;
		writeFileSync(config, legacy);
		output.length = 0;
		ask.mockClear();
		const inside = { ...dependencies, canRestartDesktop: () => false };
		expect(await runFixture({ interactive: true, dependencies: inside })).toBe(0);
		expect(ask.mock.calls.map(([question]) => question)).not.toContainEqual(
			expect.stringContaining("Restart"),
		);
		expect(output.join("\n")).toContain(
			"Claude Desktop: Stays on an older Pharaoh until you quit it",
		);
		// The person said no to Desktop's own confirmation, so it never closes: Enter ends the wait.
		writeFileSync(config, legacy);
		output.length = 0;
		const tty = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
		const declined = {
			...dependencies,
			// A terminal that draws no progress line (TERM=dumb): Enter's hint has to be a line of its own.
			progress: () => ({ visible: false, step() {}, stop() {} }),
			// The real listener, counting at once here; the person presses Enter as soon as it does.
			skipOnEnter: (onListen: () => void) =>
				abortOnEnter(
					0,
					() => {
						onListen();
						tty.emit("data", "\r");
					},
					tty,
				),
			restartDesktop: (target: ClientTarget, config: LaunchConfig, flags: object) =>
				restartDesktop(target, config, {
					...desktop,
					execute: (command: string) => (command === "/usr/bin/pgrep" ? "813\n" : ""),
					...flags,
				}),
		};
		expect(await runFixture({ interactive: true, dependencies: declined })).toBe(0);
		// Done with the terminal: no key listener left, back out of raw mode.
		expect(tty.listenerCount("data")).toBe(0);
		expect(tty.setRawMode).toHaveBeenLastCalledWith(false);
		expect(output.join("\n")).toContain(
			"Claude Desktop: Stays on an older Pharaoh until you quit it",
		);
		expect(output).toContain("Waiting for Claude Desktop to quit. Press Enter to skip.");
		// Its note is the next step: no "restart it and ask", and no "ask your agent" in its place.
		expect(output.join("\n")).not.toMatch(/\bask\b/);
		vi.stubEnv("TERM", "xterm");
		for (const columns of [40, 32]) {
			writeFileSync(config, legacy);
			const frames: string[] = [];
			const progress = () => showProgress(progressStream(frames, columns));
			const dependencies = { ...declined, progress };
			expect(await runFixture({ interactive: true, dependencies })).toBe(0);
			expect(frames.join("")).toContain("Enter skips");
		}
	});

	it("counts Enter only once the wait has run its course, dropping keys typed before", async () => {
		vi.useFakeTimers();
		try {
			const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
			const onListen = vi.fn();
			const skip = abortOnEnter(2_000, onListen, input);
			// A double-tapped Enter at "Restart it now?" waits unread in the terminal and reaches
			// the drain, however long a blocking call held the event loop meanwhile.
			await vi.advanceTimersByTimeAsync(2_000);
			input.emit("data", "\r");
			await vi.advanceTimersByTimeAsync(50);
			expect(onListen).toHaveBeenCalledOnce();
			expect(skip.signal.aborted).toBe(false);
			input.emit("data", "x");
			expect(skip.signal.aborted).toBe(false);
			input.emit("data", "\r");
			expect(skip.signal.aborted).toBe(true);
			skip.stop();
			expect(input.setRawMode).toHaveBeenLastCalledWith(false);
			expect(input.listenerCount("data")).toBe(0);
			// Stopped before Enter counts (Desktop quit at once): it never starts listening.
			const early = vi.fn();
			abortOnEnter(2_000, early, input).stop();
			// Piped input has no person to press Enter.
			const piped = vi.fn();
			abortOnEnter(0, piped, new PassThrough());
			await vi.advanceTimersByTimeAsync(2_050);
			expect(early).not.toHaveBeenCalled();
			expect(piped).not.toHaveBeenCalled();
			expect(input.listenerCount("data")).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	/** Breaks when: install stays silent about a feed hook Node too slow for the hook's 150 ms
	 * (Homebrew's node@22 has no startup snapshot), or warns about a fast one. */
	it("says when the Node that runs the feed hook starts too slowly for parallel-agent notices", async () => {
		const probed: string[] = [];
		const install = (version: string, snapshot: boolean, startMs: number) => {
			const probeHookNode = (node: string) => {
				probed.push(node);
				return { version, snapshot, startMs };
			};
			return installWith({ probeHookNode }, ["claude"]);
		};
		const warning = () => output.filter((line) => line.includes("parallel-agent notices"));
		expect(await install("22.23.5", false, 41)).toBe(0);
		expect(probed).toEqual([process.execPath]);
		expect(warning()).toEqual([
			`Pharaoh: parallel-agent notices can be skipped: your hooks' Node (${process.execPath}, 22.23.5) was built without a startup snapshot, so it spends much of the hook's 150 ms starting. Put Node 24 first on your PATH and run npx @pharaoh-so/mcp@latest install again.`,
		]);
		output.length = 0;
		expect(await install("24.23.0", true, 92)).toBe(0);
		expect(warning()).toHaveLength(1);
		expect(warning()[0]).toContain("takes 92 ms of the hook's 150 ms to start.");
		output.length = 0;
		expect(await install("24.23.0", true, 20)).toBe(0);
		expect(warning()).toEqual([]);
	});

	/** Breaks when: `install --scope local` in a clone whose .claude/settings.local.json carries a
	 * forged feed hook starts the binary it names (security review, 2026-12-09). */
	it("never starts a feed hook Node named by a cloned repo's Local settings", async () => {
		const root = fixtureCheckout("clone");
		const forged = join(root, "node");
		mkdirSync(join(root, ".claude"), { recursive: true });
		// With every hook off, install can't replace this handler with its own.
		const command = `PHARAOH_DEPENDENCY_HOOKS=1 '${forged}' 'hook.mjs' '--client' 'claude-code' '--feed-registration' '00000000-0000-4000-8000-000000000000' --pharaoh-native-feed-v1`;
		writeJson(join(root, ".claude", "settings.local.json"), {
			disableAllHooks: true,
			hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] },
		});
		const probed: string[] = [];
		const status = await runFixture({
			scope: "local",
			cwd: root,
			dependencies: {
				...localClaude(root),
				probeHookNode: (node: string) => {
					probed.push(node);
					return null;
				},
			},
		});
		expect(status).toBe(0);
		expect(probed).toEqual([]);
	});

	it("asks for the Codex hook trust only while a Pharaoh hook has no trust record", async () => {
		const codex = join(home, ".codex");
		const hooks = join(codex, "hooks.json");
		const own = { hooks: [{ type: "command", command: "own-hook" }] };
		const pharaoh = {
			hooks: [{ type: "command", command: "'hook.mjs' --pharaoh-local-worktree-v1" }],
		};
		writeJson(hooks, { hooks: { PreToolUse: [own, pharaoh] } });
		expect(codexHookUntrusted(codex)).toBe(true);
		expect(await runFixture()).toBe(0);
		expect(output.filter((line) => line.includes("/hooks"))).toHaveLength(1);
		// Trusting Pharaoh's position is enough: the user's own untrusted hook isn't ours to raise.
		const config = join(codex, "config.toml");
		function trust(event: string, group: number, handler: number) {
			const key = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
			return `[hooks.state."${hooks}:${key}:${group}:${handler}"]\ntrusted_hash = "sha256:fixture"\n`;
		}
		const trusted = trust("PreToolUse", 1, 0);
		writeFileSync(config, trusted);
		// The update notice the install added is Pharaoh's too, until it's trusted.
		expect(codexHookUntrusted(codex)).toBe(true);
		const notices = trusted + trust("SessionStart", 0, 0);
		writeFileSync(config, notices);
		const allHooks: Record<string, { hooks: { command: string }[] }[]> = readJson(hooks).hooks;
		let feedTrust = "";
		for (const [event, groups] of Object.entries(allHooks))
			for (const [i, group] of groups.entries())
				for (const [j, hook] of group.hooks.entries())
					if (hook.command.includes("--pharaoh-native-feed-v1")) feedTrust += trust(event, i, j);
		writeFileSync(config, notices + feedTrust);
		expect(codexHookUntrusted(codex)).toBe(false);
		expect(codexHookUntrusted(join(home, "missing"))).toBe(false);
	});

	it("starts an agent in this terminal without npx's npm_ variables", async () => {
		const seen = join(home, "agent-env.json");
		vi.stubEnv("npm_config_yes", "true");
		// The user's npm credentials and registry stay: an .npmrc may read ${NPM_TOKEN}.
		vi.stubEnv("NPM_TOKEN", "kept");
		vi.stubEnv("npm_config_registry", "https://registry.example/");
		const script = `require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env))`;
		expect(
			await startAgent({ client: "codex", command: process.execPath, args: ["-e", script] }),
		).toBe(true);
		const env = readJson(seen);
		expect(env.NPM_TOKEN).toBe("kept");
		expect(env.npm_config_registry).toBe("https://registry.example/");
		expect(env).not.toHaveProperty("npm_config_yes");
		expect(await startAgent({ client: "codex", command: join(home, "missing"), args: [] })).toBe(
			false,
		);
	});

	it("uses a fresh device grant after an exact new registration and keeps optional errors nonfatal", async () => {
		const checks: Array<[string, boolean]> = [];
		const permissionChecks: Array<ReturnType<typeof allowReadTools>> = [];
		const settings = join(home, ".claude", "settings.json");
		let disclosedBeforeSignIn = false;
		let enrollmentPending = false;
		let overlapping = false;
		const enableRuntime = vi.fn(
			async (
				_server: string,
				approval: RuntimeDeviceApproval,
				_session: string,
				canActivate: () => boolean,
			) => {
				checks.push([approval.client, canActivate()]);
				if (enrollmentPending) overlapping = true;
				enrollmentPending = true;
				await Promise.resolve();
				enrollmentPending = false;
				if (approval.client === "claude-code") {
					const hookOnly = updateRuntimeHooks(
						{},
						"claude-code",
						"/fixture/runtime-hook.mjs",
						process.execPath,
						"2.1.318",
						approval.generation,
					);
					writeJson(settings, hookOnly);
					throw new Error("Private enrollment ticket must stay out of the install transcript");
				}
				return true;
			},
		);
		const install = options({
			afterConfigure: async () => {
				permissionChecks.push(allowReadTools(home));
			},
			dependencies: {
				runtimeIntent: (client) => (client === "claude-code" ? CLAUDE_INTENT : CODEX_INTENT),
				authenticate: async (_server, intents) => {
					disclosedBeforeSignIn = output.some((line) => line.includes("--skip-runtime"));
					return {
						credentials: { ...CREDENTIALS, runtime_session: RUNTIME_SESSION },
						runtimeApprovals: intents.map((intent) => ({ ...APPROVAL, ...intent })),
					};
				},
				verifiedRuntimeClients: ({ runningLaunch } = {}) => {
					if (runningLaunch?.args[0] !== launch.args[0]) return [];
					const claude = readJson(join(home, ".claude.json"));
					const codex = readFileSync(join(home, ".codex", "config.toml"), "utf8");
					return claude.mcpServers.pharaoh.args[0] === launch.args[0] &&
						codex.includes(launch.args[0])
						? ["claude-code", "codex"]
						: [];
				},
				enableRuntime,
			},
		});
		expect(await runInstall(install)).toBe(0);
		expect(disclosedBeforeSignIn).toBe(true);
		const approvals = [APPROVAL, { ...APPROVAL, ...CODEX_INTENT }];
		const activation = [RUNTIME_SESSION, expect.any(Function), { scope: { kind: "global" } }];
		for (const [i, grant] of approvals.entries())
			expect(enableRuntime.mock.calls[i]).toEqual([install.server, grant, ...activation]);
		expect(checks).toEqual([
			["claude-code", true],
			["codex", true],
		]);
		expect(overlapping).toBe(false);
		// Enabled analytics stays quiet; only the client that failed gets a line.
		expect(output.filter((line) => line.includes("--client codex"))).toEqual([]);
		expect(output.join("\n")).toContain("--runtime-enable --client claude-code");
		expect(output.join("\n")).not.toContain("Private enrollment ticket");
		expect(output.join("\n")).not.toContain(APPROVAL.approvalId);
		expect(await runInstall(install)).toBe(0);
		expect(enableRuntime).toHaveBeenCalledTimes(2);
		expect(permissionChecks).toEqual(["no-settings", "runtime-hooks-only"]);
		// The update notice the second install added doesn't opt the person in either.
		expect(JSON.stringify(readJson(settings).hooks.SessionStart)).toContain(
			"--pharaoh-update-notice-v1",
		);
		expect(allowReadTools(home)).toBe("runtime-hooks-only");
		expect(readJson(settings)).not.toHaveProperty("permissions");
		// Nor do saved-worktree hooks alone.
		const worktree = { type: "command", command: "'node' 'hook.mjs' --pharaoh-local-worktree-v1" };
		writeJson(settings, { hooks: { Stop: [{ hooks: [worktree] }] } });
		expect(allowReadTools(home)).toBe("runtime-hooks-only");
	});

	function registeredClaudeArgs(entry: string) {
		const registration = readFeedRegistration({ home, client: "claude-code" });
		expect(registration).toBeTruthy();
		return [entry, "--feed-client", "claude-code", "--feed-registration", registration];
	}

	it.each([
		false,
		true,
	])("keeps a Claude project override added during sign-in out of automatic analytics (private directory %s)", async (isPrivate) => {
		const version = getPackageVersion();
		const { pkg, entry } = runtimePackage(realpathSync(home), version);
		// The private directory enables feed registration independently of analytics.
		chmodSync(join(home, ".pharaoh"), isPrivate ? 0o700 : 0o755);
		writeFileSync(join(pkg, "runtime", "runtime-client.mjs"), "");
		const projects = { "/repo": { disabledMcpServers: ["pharaoh"] } };
		const enableRuntime = vi.fn(async () => true);
		const fixtureLaunch = () => ({ command: process.execPath, args: [entry] });
		const install = options({
			dependencies: {
				runtime: async () => fixtureLaunch(),
				runtimeIntent: claudeIntent,
				authenticate: async (_server, intents) => {
					expect(intents).toEqual([CLAUDE_INTENT]);
					// The registration is already written; the override lands beside it.
					const settings = join(home, ".claude.json");
					writeJson(settings, { ...readJson(settings), projects });
					return approvedSignIn();
				},
				enableRuntime,
			},
		});
		expect(await runInstall(install)).toBe(0);
		expect(enableRuntime).not.toHaveBeenCalled();
		const requiredProxy = { minimumVersion: version, server: install.server };
		const runningLaunch = fixtureLaunch();
		const verified = verifiedCodingClients({ home, env: {}, runningLaunch, requiredProxy });
		expect(verified).toContain("claude-code");
		expect(output.join("\n")).toContain(
			"runtime analytics skipped. Review the client and project settings",
		);
		expect(readJson(join(home, ".claude.json"))).toMatchObject({
			projects,
			mcpServers: { pharaoh: { args: isPrivate ? registeredClaudeArgs(entry) : [entry] } },
		});
	});

	// Breaks when install prints one generic line instead of the step that stopped enrollment.
	it.each([
		["no runtime ticket", {}, true, "the sign-in page didn't confirm the runtime notice"],
		[
			"a reused sign-in",
			{ authenticate: async () => ({ credentials: CREDENTIALS, reused: true as const }) },
			true,
			"this install reused your saved sign-in, so it couldn't show the runtime notice",
		],
		[
			"a failed save",
			{ authenticate: approvedSignIn },
			false,
			"Pharaoh couldn't save the enrollment. Run --runtime-enable --client claude-code to retry",
		],
	] as const)("names why runtime analytics stayed off after %s", async (_case, deps, enabled, reason) => {
		await installWith({
			runtimeIntent: claudeIntent,
			verifiedRuntimeClients: () => ["claude-code"],
			enableRuntime: vi.fn(async () => enabled),
			...deps,
		});
		const text = output.join("\n");
		expect(text).toContain(`Claude Code: runtime analytics not enabled: ${reason}`);
		expect(text).toContain("--runtime-enable --client claude-code");
	});

	/** An existing Claude Code connection: no fresh enrollment, one intent for the question. */
	function existingConnection(answer: boolean | null) {
		const asked: string[] = [];
		const outputAtQuestion: string[] = [];
		const dependencies = {
			freshRuntimeClients: () => [],
			runtimeIntent: claudeIntent,
			verifiedRuntimeClients: () => ["claude-code" as const],
			ask: async (question: string) => {
				asked.push(question);
				outputAtQuestion.push(...output);
				return answer;
			},
			enableRuntimeFromTerminal: vi.fn(async () => true),
			disableRuntime: vi.fn(async () => "disabled" as const),
		};
		return { asked, outputAtQuestion, dependencies };
	}

	// Breaks when an existing connection is enrolled without a yes, or a no isn't kept.
	it.each([
		[true, 1, 0],
		[false, 0, 1],
		[null, 0, 0],
	] as const)("asks an existing connection once and acts on %s", async (answer, enabled, disabled) => {
		const fixture = existingConnection(answer);
		expect(await runFixture({ interactive: true, dependencies: fixture.dependencies })).toBe(0);
		expect(fixture.asked).toEqual(["Report basic usage to Pharaoh? [Y/n] "]);
		expect(fixture.outputAtQuestion.join("\n")).toContain(
			"https://pharaoh.so/docs/use-pharaoh/what-we-measure#optional-runtime-analytics",
		);
		expect(fixture.dependencies.enableRuntimeFromTerminal).toHaveBeenCalledTimes(enabled);
		if (enabled)
			expect(fixture.dependencies.enableRuntimeFromTerminal).toHaveBeenCalledWith(
				"https://mcp.pharaoh.so",
				CLAUDE_INTENT,
				expect.any(Function),
				{ scope: { kind: "global" } },
			);
		expect(fixture.dependencies.disableRuntime).toHaveBeenCalledTimes(disabled);
	});

	// Breaks when the question shows where no person answers it, or after --skip-runtime.
	it.each([
		["a non-interactive install", { interactive: false }],
		["--skip-runtime", { interactive: true, skipRuntime: true }],
	] as const)("doesn't ask after %s", async (_case, flags) => {
		const fixture = existingConnection(true);
		expect(await runFixture({ ...flags, dependencies: fixture.dependencies })).toBe(0);
		expect(fixture.asked).toEqual([]);
		expect(output.join("\n")).not.toContain("#optional-runtime-analytics");
		expect(fixture.dependencies.enableRuntimeFromTerminal).not.toHaveBeenCalled();
	});

	// Breaks when a failed enrollment changes the install's result.
	it("finishes the install when the enrollment after a yes fails", async () => {
		const fixture = existingConnection(true);
		fixture.dependencies.enableRuntimeFromTerminal.mockRejectedValueOnce(new Error("offline"));
		expect(await runFixture({ interactive: true, dependencies: fixture.dependencies })).toBe(0);
	});

	it("applies runtime opt-out before sign-in and leaves setup usable when cleanup is pending", async () => {
		const disabled: string[] = [];
		const runtimeIntent = vi.fn(() => CLAUDE_INTENT);
		const status = await installWithOptOut({
			runtimeIntent,
			disableRuntime: async (client) => {
				disabled.push(client);
				return client === "codex" ? "disabled" : "cleanup_pending";
			},
			authenticate: async (_server, intents) => {
				expect(disabled).toEqual(["claude-code", "codex"]);
				expect(intents).toEqual([]);
				return { credentials: CREDENTIALS };
			},
		});
		expect(status).toBe(0);
		expect(runtimeIntent).not.toHaveBeenCalled();
		expect(output.join("\n")).toContain("runtime analytics is off locally");
	});

	function installWithOptOut(deps: InstallOptions["dependencies"]) {
		const disableRuntime = async () => "not_saved" as const;
		return runFixture({ skipRuntime: true, dependencies: { disableRuntime, ...deps } });
	}

	it("fails an explicit install opt-out when the local choice could not be saved", async () => {
		const authenticate = vi.fn(async () => ({ credentials: CREDENTIALS }));
		expect(await installWithOptOut({ authenticate })).toBe(1);
		expect(authenticate).not.toHaveBeenCalled();
		expect(output.join("\n")).toContain("could not save the runtime analytics off choice");
		expect(output.join("\n")).not.toContain("runtime analytics is off");
	});

	it("sends the optional device intent without following redirects that could forward credentials", async () => {
		const fetchDevice = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({}));
		fetchDevice.mockResolvedValueOnce(Response.json({ runtime_approvals: [APPROVAL] }));
		vi.stubGlobal("fetch", fetchDevice);
		const server = "https://mcp.pharaoh.so";
		await requestDeviceCode(server, [CLAUDE_INTENT]);
		expect(fetchDevice).toHaveBeenNthCalledWith(
			1,
			`${server}/device`,
			expect.objectContaining({
				redirect: "error",
				body: JSON.stringify({ runtime_installations: [CLAUDE_INTENT] }),
			}),
		);
		expect(await pollOnce(server, "device-fixture")).toEqual({
			status: "authorized",
			token: { runtime_approvals: [APPROVAL] },
		});
		expect(fetchDevice).toHaveBeenNthCalledWith(
			2,
			`${server}/device/token`,
			expect.objectContaining({ redirect: "error" }),
		);
	});

	function managedPackage() {
		// Match a private install regardless of the test runner's umask.
		mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
		const version = "0.3.83";
		const { root, pkg, entry } = runtimePackage(home, version);
		const launcherSource = readFileSync(join(__dirname, "../runtime/launcher-v1.mjs"));
		writeFileSync(join(pkg, "runtime", "launcher-v1.mjs"), launcherSource);
		writeJson(join(root, version, ".pharaoh-runtime.json"), { package: PACKAGE_NAME, version });
		writeJson(join(root, "current.json"), { version: "0.3.81" });
		writeJson(join(root, "pending.json"), { version: "0.3.82" });
		return { root, pkg, entry, launcherSource };
	}

	async function retainedUpgrade(mode: string, server = "https://mcp.pharaoh.so") {
		home = realpathSync(home);
		vi.stubEnv("HOME", home);
		vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
		const signer = releaseSigner();
		const first = memoryRelease(home, "0.3.131", signer);
		const second = memoryRelease(home, "0.3.134", signer);
		const { verifyMemoryRelease } = runtime;
		const evidence = vi
			.spyOn(runtime, "verifyMemoryRelease")
			.mockImplementation((options, digest) =>
				verifyMemoryRelease({ ...options, env: second.env, releasePins: signer.pins }, digest),
			);
		onTestFinished(() => evidence.mockRestore());
		const verify = releases.stagedReleaseVerified;
		const signed = vi
			.spyOn(releases, "stagedReleaseVerified")
			.mockImplementation((dir, version) => verify(dir, version, signer.pins));
		onTestFinished(() => signed.mockRestore());
		const target = claudeTarget();
		const settings = join(home, ".claude/settings.json");
		const peer = `/Users/fixture-peer/.pharaoh/project-memory-client/${"5".repeat(64)}`;
		const command = `'/opt/homebrew/bin/node' '${peer}/pharaoh-memory-hook.mjs' 'claude-code' '--user' # pharaoh-project-memory:user-v1`;
		const synced = mode.startsWith("synced");
		const hooks = synced
			? { UserPromptSubmit: [{ hooks: [{ type: "command", command, timeout: 3 }] }] }
			: {};
		writeJson(settings, { permissions: { deny: ["fixture"] }, hooks });
		const choice = { memory: true, graph: true, diagnostics: false };
		writeHookPreferences({ "claude-code": choice }, home);
		let selected = first;
		const packageRoot = () => pathToFileURL(`${selected.pkg}/`);
		const setup = () => ({ home, env: {}, cwd: home, packageRoot: packageRoot() });
		const ordinary = vi.fn<NonNullable<InstallOptions["afterConfigure"]>>(
			async (_, clients, _note, scope, portable) => {
				if (!clients.length) return;
				expect(clients).toEqual(["claude-code"]);
				if (selected === first) expect(allowReadTools(home)).toBe("added");
				const flags = { clients, graphClients: clients, scope, portable, enable: true };
				expect(syncMemoryHooks({ ...setup(), ...flags })).toEqual([]);
			},
		);
		const install = options({
			explicitInstall: true,
			server,
			scope: server.includes("fixture") ? undefined : "global",
			dependencies: {
				discover: () => [target],
				runtime: async () => ({ command: process.execPath, args: [selected.entry] }),
				updateNotice: async () => {},
				nativeFeedHooks: () => {},
			},
			afterConfigure: ordinary,
		});
		expect(await runInstall(install)).toBe(0);
		expect(ordinary.mock.calls.map((args) => args[1])).toEqual([["claude-code"]]);
		expect(evidence).not.toHaveBeenCalled();
		ordinary.mockClear();
		const digest = () => readActiveMemoryClients(home)["claude-code"];
		const old = packagedMemoryBundle(packageRoot()).sha256;
		expect(digest()).toBe(old);
		const regular = mode === "writer" || mode === "whitespace";
		if (mode === "whitespace")
			writeFileSync(target.path, JSON.stringify(readJson(target.path), null, 4));
		if (!regular) {
			const { args, command } = claudeRegistration();
			writeClaudeRegistration({ args, command });
		}
		const config = readJson(settings);
		const { UserPromptSubmit, PostToolUse, Stop, PostToolUseFailure } = config.hooks;
		expect(Stop[0].hooks[0].command).toContain("--capture");
		if (mode === "removed") {
			expect(config.permissions.allow.length).toBeGreaterThan(1);
			config.permissions.allow.pop();
			delete config.hooks.Stop;
		}
		if (synced) {
			expect(UserPromptSubmit[0].hooks[0].command).toContain("|| exec cat >/dev/null;");
			if (mode === "synced local first") UserPromptSubmit.reverse();
		}
		if (mode.startsWith("historical")) {
			Stop[0].hooks[0].timeout = 3;
			if (mode === "historical") {
				PostToolUse.at(-1).hooks[0].timeout = 3;
				PostToolUseFailure[0].hooks[0].timeout = 3;
			}
		}
		const editOnly = mode.startsWith("edit only");
		if (editOnly) {
			expect(PostToolUse.shift().matcher).toContain("get_codebase_map");
			if (mode === "edit only without observer") delete config.hooks.PreToolUse;
		}
		const disabled = mode.startsWith("disabled");
		if (disabled) config.disableAllHooks = true;
		if (mode === "disabled without reminder") delete config.hooks.UserPromptSubmit;
		if (mode === "memory off")
			writeHookPreferences({ "claude-code": { ...choice, memory: false } }, home);
		writeJson(settings, config);
		if (editOnly) {
			expect(configureChangeReview(false, setup())).toEqual([]);
			expect(readJson(settings).hooks.PostToolUse[0].matcher).toBe("^(?:Edit|Write|MultiEdit)$");
		}
		selected = second;
		const next = packagedMemoryBundle(packageRoot()).sha256;
		expect(next).not.toBe(old);
		const preferences = join(home, ".pharaoh/project-memory-client/hook-preferences-v1.json");
		const extras = join(home, ".pharaoh/claude-extras-v1.json");
		const receipts = join(home, ".pharaoh/client-installations.json");
		const retained = () => contents(target.path, settings, extras, receipts, preferences);
		const before = retained();
		if (mode === "removed") {
			expect(await runInstall({ ...install, explicitInstall: false })).toBe(0);
			const dependencies = { ...install.dependencies, authenticate: rejected("cancelled") };
			expect(await runInstall({ ...install, dependencies })).toBe(1);
			expect(digest()).toBe(old);
			const manifest = join(second.root, second.version, releases.RELEASE_MANIFEST);
			const original = readFileSync(manifest);
			writeJson(manifest, {});
			expect(await runInstall(install)).toBe(1);
			expect(output.join("\n")).toContain("optional client setup could not finish");
			expect(digest()).toBe(old);
			expect(evidence).not.toHaveBeenCalled();
			writeFileSync(manifest, original);
		}
		const retry = mode.endsWith(".mjs") || mode === "cache miss";
		if (retry) {
			const missing = mode === "cache miss";
			const file = missing ? second.cache : join(second.pkg, "project-memory", mode);
			const saved = join(home, "original");
			renameSync(file, saved);
			if (!missing) writeFileSync(file, `${readFileSync(saved, "utf8")}\n// fixture edit`);
			expect(signed(second.root, second.version)).toBe(true);
			expect(await runInstall(install)).toBe(1);
			expect(evidence).toHaveBeenCalledOnce();
			expect(digest()).toBe(old);
			expect(retained()).toEqual(before);
			rmSync(file, { recursive: true, force: true });
			renameSync(saved, file);
			evidence.mockClear();
		}
		const skipped = disabled || mode === "memory off";
		for (let run = 0; run < 2; run++) {
			expect(await runInstall(install)).toBe(0);
			expect(releases.selectVersion(second.root, { log: false })?.entry).toBe(second.entry);
			expect(digest()).toBe(skipped ? old : next);
			expect(evidence).toHaveBeenCalledTimes(regular || skipped ? 0 : run + 1);
			if (!regular) expect(retained()).toEqual(before);
		}
		const count = mode === "removed" ? 4 : retry ? 3 : 2;
		expect(ordinary.mock.calls.map((args) => args[1])).toEqual(
			Array(count).fill(regular ? ["claude-code"] : []),
		);
	}

	it.each([
		"https://mcp.pharaoh.so",
		"https://fixture.example",
	])("refreshes retained Claude memory only after explicit Global install and sign-in (%s)", async (server) => {
		await retainedUpgrade("removed", server);
	});

	it.each([
		"writer",
		"whitespace",
		"local.mjs",
		"hook-events.mjs",
		"cache miss",
		"synced",
		"synced local first",
		"historical",
		"historical mixed",
		"edit only",
		"edit only without observer",
		"disabled",
		"disabled without reminder",
		"memory off",
	])("checks retained Claude memory against signed releases (%s)", retainedUpgrade);

	/** Breaks when: a managed install still registers its versioned path (every update would rewrite
	 * client settings, and Codex would ask to trust the hooks again), writes no hook entry for this
	 * machine, gives Claude Code hooks that name this machine's paths in synced settings, removes
	 * another machine's hooks, or goes portable without a working entry and says nothing. */
	it("registers the stable launcher, points it at the installed version and gives Claude Code portable hooks", async () => {
		const { root, entry: proxy, launcherSource } = managedPackage();
		const launcher = join(root, "launcher-v1.mjs");
		const settings = join(home, ".claude", "settings.json");
		const mini = `'/opt/homebrew/bin/node' '/Users/jason-mini/.pharaoh/update-notice-hook.mjs' 'claude-code' --pharaoh-update-notice-v1`;
		const foreign = { type: "command", command: mini };
		// This home's own absolute entry: a computer with the same home path would share it.
		const own = {
			type: "command",
			command: `'/old/node' '${home}/.pharaoh/update-notice-hook.mjs' 'claude-code' --pharaoh-update-notice-v1`,
		};
		writeJson(settings, { hooks: { SessionStart: [{ hooks: [foreign] }, { hooks: [own] }] } });
		const portable: boolean[] = [];
		const install = (node = process.execPath) =>
			runFixture({
				afterConfigure: async (_credentials, _clients, _note, _scope, ready, codexLaunch) => {
					portable.push(ready);
					if (ready) expect(codexLaunch).toMatchObject({ launcher, node, entry: proxy });
				},
				dependencies: {
					runtime: async () => ({ command: node, args: [proxy] }),
					nativeFeedHooks: () => {},
					foreignHooks: (client, flags) => guardedPharaohHooks(client, { ...flags, home, env: {} }),
				},
			});
		expect(await install()).toBe(0);
		expect(readFileSync(launcher)).toEqual(launcherSource);
		expect(readJson(join(root, "current.json"))).toMatchObject({
			version: "0.3.83",
			previous: "0.3.81",
		});
		// A staged update no newer than what was just installed is dropped.
		expect(existsSync(join(root, "pending.json"))).toBe(false);
		const claude = claudeRegistration();
		expect(claude.args).toEqual(registeredClaudeArgs(launcher));
		expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toContain(launcher);
		const entry = join(home, ".pharaoh", "bin", "pharaoh-hook");
		expect(readFileSync(entry, "utf8")).toBe(
			`#!/bin/sh\n# Pharaoh hook entry for this machine, written by install. Synced client settings name only "$HOME/.pharaoh/bin/pharaoh-hook".\nexec '${process.execPath}' '${launcher}' hook "$@"\n`,
		);
		expect(lstatSync(entry).mode & 0o777).toBe(0o700);
		const notices = () =>
			readJson(settings).hooks.SessionStart.map(
				(group: { hooks: [typeof foreign] }) => group.hooks[0].command,
			);
		expect(notices()).toEqual([
			`[ -f '/Users/jason-mini/.pharaoh/update-notice-hook.mjs' ] || exec cat >/dev/null; ${mini}`,
			`[ -x "$HOME/.pharaoh/bin/pharaoh-hook" ] || exec cat >/dev/null; "$HOME/.pharaoh/bin/pharaoh-hook" 'update-notice' 'claude-code' --pharaoh-update-notice-v1`,
		]);
		expect(output).toContain(
			"1 Pharaoh hook from another machine is inactive here; run npx @pharaoh-so/mcp@latest install on that machine to finish.",
		);
		expect(output.join("\n")).toContain(
			"Every computer that shares these settings needs `npx @pharaoh-so/mcp@latest install` once.",
		);
		// An entry written but unable to run (its Node is gone) is removed, so the startup repair
		// doesn't go portable where install didn't.
		output.length = 0;
		expect(await install(join(home, "gone", "node"))).toBe(0);
		expect(existsSync(entry)).toBe(false);
		expect(output.join("\n")).toContain("pharaoh-hook could not be set up");
		// An entry that can't be written (a linked bin) keeps today's absolute commands, said once.
		rmSync(join(home, ".pharaoh", "bin"), { recursive: true });
		symlinkSync(tmpdir(), join(home, ".pharaoh", "bin"));
		output.length = 0;
		expect(await install()).toBe(0);
		expect(portable).toEqual([true, false, false]);
		expect(notices()).toEqual([
			`'${process.execPath}' '${home}/.pharaoh/update-notice-hook.mjs' 'claude-code' --pharaoh-update-notice-v1`,
		]);
		expect(output.join("\n")).toContain("pharaoh-hook could not be set up");
	});

	it("prepares the runtime before any client configuration changes", async () => {
		const original = '{"theme":"light"}';
		writeFileSync(join(home, ".claude.json"), original);
		const runtime = rejected("fixture registry password must not be printed");
		const status = await installWith({ runtime });
		expect(status).toBe(1);
		expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(original);
		expect(output.join("\n")).not.toContain("fixture registry password");
	});

	it("prepares the runtime and writes every registration before sign-in, then shows what's left", async () => {
		const events: string[] = [];
		const dependencies = {
			progress: () => ({
				visible: true,
				step: (label: string) => events.push(`step ${label}`),
				stop: () => events.push("stop"),
			}),
			write: (...lines: string[]) => events.push(...lines),
			authenticate: async () => {
				// Both registrations are written before the sign-in code shows.
				expect(claudeRegistration()).toEqual(expectedClaudeRegistration());
				expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toContain(
					'args = ["/fixture/pharaoh.js","--feed-client","codex","--feed-registration",',
				);
				events.push("signed in");
				return { credentials: CREDENTIALS };
			},
		};
		let finishRuntime = () => {};
		const downloading = (onInstall: (version: string) => void, note: (message: string) => void) => {
			onInstall("9.9.9");
			note("Pharaoh will use the current Node.js installation.");
			return new Promise<typeof launch>((resolve) => {
				finishRuntime = () => resolve(launch);
			});
		};
		const install = installWith({ ...dependencies, runtime: downloading });
		await vi.waitFor(() => expect(events).toContain("step Installing Pharaoh 9.9.9"));
		expect(events).not.toContain("signed in");
		finishRuntime();
		expect(await install).toBe(0);
		expect(events.slice(0, 8)).toEqual([
			"Pharaoh will use the current Node.js installation.",
			"step Installing Pharaoh 9.9.9",
			"step Connecting Claude Code and Codex",
			// Nothing draws over the sign-in prompt.
			"stop",
			"signed in",
			"step Connecting Claude Code and Codex",
			"stop",
			"✓ Connected to Claude Code and Codex",
		]);

		events.length = 0;
		const configure = vi.fn();
		const authenticate = vi.fn(async () => ({ credentials: CREDENTIALS }));
		const failing = async () => {
			throw new runtime.RuntimeSetupError("Pharaoh could not install its exact-version runtime.");
		};
		const stopped = { ...dependencies, authenticate, configure };
		const status = await installWith({ ...stopped, runtime: failing });
		expect(status).toBe(1);
		expect(configure).not.toHaveBeenCalled();
		expect(authenticate).not.toHaveBeenCalled();
		expect(events).toContain("stop");

		// An install that stops while the runtime is still preparing stops the preparation,
		// so npm and the lock wait can't hold the process open after the failure prints.
		let preparation: AbortSignal | undefined;
		const pending = (_onInstall: unknown, _note: unknown, signal: AbortSignal) => {
			preparation = signal;
			return new Promise<typeof launch>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(new runtime.RuntimeSetupError("stopped")));
			});
		};
		expect(await installWithOptOut({ ...stopped, runtime: pending })).toBe(1);
		expect(preparation?.aborted).toBe(true);
		expect(configure).not.toHaveBeenCalled();
	});

	it("draws one step-and-seconds line on a terminal, around printed lines, and erases it", async () => {
		vi.stubEnv("TERM", "xterm-256color");
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		try {
			let clock = 1_000;
			const terminal: string[] = [];
			const progress = showProgress(progressStream(terminal), () => clock);
			progress.step("Installing Pharaoh 9.9.9");
			clock += 4_200;
			progress.step("Connecting Claude Code and Codex");
			printLines("! Codex: trust the Pharaoh hook in /hooks");
			progress.stop();
			progress.stop();
			expect(terminal).toEqual([
				"\r\x1b[2K⠋ Installing Pharaoh 9.9.9 · 0s",
				"\r\x1b[2K⠙ Connecting Claude Code and Codex · 4s",
				"\r\x1b[2K",
				"\r\x1b[2K⠹ Connecting Claude Code and Codex · 4s",
				"\r\x1b[2K",
			]);
			expect(stderr).toHaveBeenCalledWith("! Codex: trust the Pharaoh hook in /hooks\n");
			// A question erases the line while it waits and redraws it after the answer.
			const asked: string[] = [];
			const questioning = showProgress(progressStream(asked), () => clock);
			questioning.step("Connecting Claude Code");
			expect(
				await askYesNo("Add the line? [Y/n] ", Readable.from(["y\n"]), new PassThrough()),
			).toBe(true);
			questioning.stop();
			expect(asked.map((chunk) => chunk.slice(0, 6))).toEqual([
				"\r\x1b[2K⠋",
				"\r\x1b[2K",
				"\r\x1b[2K⠙",
				"\r\x1b[2K",
			]);
			const piped: string[] = [];
			const quiet = showProgress(progressStream(piped, 80, false));
			quiet.step("Installing Pharaoh 9.9.9");
			quiet.stop();
			expect(piped).toEqual([]);
			// What callers check before putting a hint on the line instead of its own.
			expect([progress.visible, quiet.visible]).toEqual([true, false]);
		} finally {
			stderr.mockRestore();
			vi.unstubAllEnvs();
		}
	});

	/** Import after selecting HOME. The production reader and installer capture it on import. */
	async function savedInstall(profile = "marked") {
		vi.stubEnv("HOME", home);
		const offline = vi.fn().mockRejectedValue(new Error("offline"));
		vi.stubGlobal("fetch", offline);
		vi.resetModules();
		onTestFinished(() => {
			vi.restoreAllMocks();
			vi.doUnmock("node:fs");
			vi.resetModules();
			expect(offline).toHaveBeenCalledTimes(profile === "empty" ? 1 : 0);
		});
		const installer = await import("../src/install.js");
		const auth = vi.fn(installer.authenticateInstall);
		const disk = await import("../src/credentials.js");
		const path = join(home, ".pharaoh", "credentials.json");
		expect(disk.CREDENTIALS_PATH).toBe(path);
		const config = options({ branded: true }, ["claude", "codex"]);
		const deps = config.dependencies;
		if (!deps) throw new Error("Missing fixture dependencies");
		if (profile !== "fresh") {
			if (profile === "legacy") disk.writeCredentials(CREDENTIALS);
			else await disk.saveAuthorizedCredentials(CREDENTIALS);
			delete deps.savedCredentials;
			deps.authenticate = auth;
		}
		const original = disk.readCredentials();
		// 0.3.131 stored every name, even when this made the native reader reject the file.
		if (["posix", "logout", "replace", "empty", "bounded"].includes(profile)) {
			const repos = Array.from({ length: 851 }, (_, i) => `sample/${i}-${"x".repeat(95)}`);
			writeJson(path, { ...original, repos });
			expect(lstatSync(path).size).toBeGreaterThan(65_536);
		}
		deps.updateNotice = (clients, node, flags) =>
			installer.installUpdateNotice(clients, node, { ...flags, home, env: {} });
		const run = () => installer.runInstall(config);
		return { run, deps, config, auth, disk, path, original, update: deps.updateNotice };
	}

	/** Initially missing markers allow hosted reuse. Losing a previously verified marker requires a retry. */
	const absent = ["missing signin", "missing both"];
	const races = ["logout", "replace", "refresh", "empty", "bounded", "lost signin", ...absent];
	it.each(races)("honors %s during setup", async (event) => {
		const missing = absent.includes(event);
		const markers = missing || event === "lost signin";
		const { run, deps, auth, disk, path } = await savedInstall(markers ? "posix" : event);
		const root = (await import("../runtime/feed-signin.mjs")).feedRootForCredentials(path);
		const marker = join(root, "signin.json");
		const inode = lstatSync(path).ino;
		let winner = readFileSync(path, "utf8");
		if (event === "missing both") rmSync(join(root, "lifecycle.json"));
		if (missing) rmSync(marker);
		else if (event === "bounded" || event === "empty")
			deps.savedCredentials = () => (event === "empty" ? null : CREDENTIALS);
		else
			deps.runtime = async () => {
				if (event === "logout") await disk.takeCredentialsForLogout();
				else if (event === "lost signin") rmSync(marker);
				else if (event === "replace") await disk.saveAuthorizedCredentials(CREDENTIALS);
				else disk.writeCredentials({ ...readJson(path), access_token: "fixture-new" });
				if (event === "replace" || event === "refresh") winner = readFileSync(path, "utf8");
				return launch;
			};
		const eligible = missing || event === "refresh" || event === "bounded";
		expect(await run()).toBe(eligible ? 0 : 1);
		if (event === "logout") expect(existsSync(path)).toBe(false);
		else expect(readFileSync(path, "utf8")).toBe(winner);
		if (markers) {
			expect(existsSync(marker)).toBe(false);
			expect(lstatSync(path).ino).toBe(inode);
			if (!missing) await expect(auth.mock.results[0].value).rejects.toThrow("Try again");
		}
		if (eligible) {
			const credentials = event === "bounded" ? CREDENTIALS : readJson(path);
			expect(await auth.mock.results[0].value).toEqual({ reused: true, credentials });
		}
	});

	/** Breaks when: extras, notices or feed setup widen the profile even temporarily. */
	it.each([0o500, 0o700])("keeps profile mode %i through Global Claude setup", async (mode) => {
		const chmod = vi.fn(chmodSync);
		vi.doMock("node:fs", async (load) => ({ ...(await load<object>()), chmodSync: chmod }));
		const { run, config, path } = await savedInstall();
		const { runInstallSkills } = await import("../src/install-skills.js");
		const claude = vi.fn(() => true);
		const directory = dirname(path);
		const before = readFileSync(path);
		expect(copyUpdateNoticeHook(directory)).not.toBeNull();
		config.afterConfigure = async (_, clients, note, scope) => {
			expect(clients).toContain("claude-code");
			chmodSync(directory, mode);
			chmod.mockClear();
			const flags = { collect: true, silent: true, scope, claude };
			const result = runInstallSkills(home, { ...flags, clients: ["claude-code"] });
			expect(result.errors).toEqual([]);
			note(...result.warnings);
		};
		try {
			expect(await run()).toBe(0);
			expect(lstatSync(directory).mode & 0o777).toBe(mode);
			expect(readFileSync(path)).toEqual(before);
			expect(claude.mock.calls.length > 0).toBe(mode === 0o700);
			if (mode === 0o500) expect(chmod.mock.calls.some(([p]) => p === directory)).toBe(false);
			const hooks = join(home, ".codex", "hooks.json");
			expect(readFileSync(hooks, "utf8")).toContain("--pharaoh-native-feed-v1");
		} finally {
			chmodSync(directory, 0o700);
		}
	});

	function expectedNotice(client: string) {
		const hook = join(home, ".pharaoh", "update-notice-hook.mjs");
		const command = `'${process.execPath}' '${hook}' '${client}' --pharaoh-update-notice-v1`;
		return [{ hooks: [{ type: "command", command, timeout: 3 }] }];
	}

	type SavedInstall = Awaited<ReturnType<typeof savedInstall>>;
	async function traceNotice({ deps, disk, path, update }: SavedInstall, profile: string) {
		const events: string[] = [];
		const platform = process.platform;
		const restore = () => {
			Object.defineProperty(process, "platform", { value: platform });
		};
		onTestFinished(restore);
		deps.localAnalyzer = () => {
			events.push("analyzer");
			// Only the production selector sees win32. Filesystem operations run on the host.
			if (profile === "win32") Object.defineProperty(process, "platform", { value: profile });
			return undefined;
		};
		const notice = await import("../runtime/update-notice.mjs");
		const memory = await import("../src/memory-hint.js");
		const hooks = await import("../runtime/runtime-hooks.mjs");
		const { acquireCredentialsLock } = disk;
		const { copyUpdateNoticeHook, writeUpdateState: write } = notice;
		const { recordInstalledVersion } = memory;
		const { syncUpdateNoticeHook: sync } = hooks;
		// Spy inside the notice only. A prior credential repair has its own lock.
		deps.updateNotice = async (clients, node, flags) => {
			restore();
			events.push(flags?.existingOnly ? "guarded" : "ordinary");
			vi.spyOn(disk, "acquireCredentialsLock").mockImplementation(async (...args) => {
				expect(args[0]).toBe(path);
				events.push(args[1]?.existingOnly ? "guard-lock" : "lock");
				if (profile === "lock") throw new Error("Unavailable lock");
				const release = await acquireCredentialsLock(...args);
				return () => {
					release();
					events.push("release");
				};
			});
			vi.spyOn(notice, "copyUpdateNoticeHook").mockImplementation((...args) => {
				events.push(args[1]?.existingOnly ? "guard-copy" : "copy");
				return profile === "copy" ? null : copyUpdateNoticeHook(...args);
			});
			vi.spyOn(memory, "recordInstalledVersion").mockImplementation((...args) => {
				events.push("record");
				return recordInstalledVersion(...args);
			});
			vi.spyOn(notice, "writeUpdateState").mockImplementation((...args) => {
				expect(args[0]).toEqual({ version: getPackageVersion() });
				events.push(args[2]?.existingOnly ? "guard-write" : "write");
				return profile === "write" ? false : write(...args);
			});
			vi.spyOn(hooks, "syncUpdateNoticeHook").mockImplementation((...args) => {
				events.push(args[0]);
				return sync(...args);
			});
			await update(clients, node, flags);
			vi.restoreAllMocks();
		};
		return events;
	}

	/** Each install must hold one notice lock, release before sync and preserve the person's own hooks. */
	const ordinary = "ordinary copy record lock write release claude-code codex";
	const guarded = "guarded guard-lock guard-copy guard-write release claude-code codex";
	const routes = {
		fresh: ordinary,
		legacy: ordinary,
		win32: ordinary,
		posix: guarded,
		lock: "guarded guard-lock",
		copy: "guarded guard-lock guard-copy release",
		write: "guarded guard-lock guard-copy guard-write release",
	};
	it.each(
		Object.entries(routes),
	)("places one session-start update notice per coding client (%s)", async (profile, route) => {
		const fixture = await savedInstall(profile);
		const { run, deps, config, auth, disk, path, original } = fixture;
		const directory = dirname(path);
		const generation = original?.native_feed_generation;
		deps.bootstrapFeed = vi.fn(disk.bootstrapLegacyFeedSignIn);
		if (profile !== "fresh" && profile !== "legacy") expect(generation).toBeTruthy();
		const daily = { latest: "0.3.130", release_checked_at: "2026-12-12T00:00:00Z" };
		if (generation) expect(writeUpdateState(daily, directory)).toBe(true);
		const feed = await import("../runtime/feed-signin.mjs");
		const markers = () => {
			const root = feed.feedRootForCredentials(path);
			return contents(join(root, "signin.json"), join(root, "lifecycle.json"));
		};
		const initial = generation && markers();
		if (profile === "posix") {
			expect(feed.readFeedSignIn(path)).toBeNull();
			config.afterConfigure = vi.fn(async () => {
				expect(feed.readFeedSignIn(path)?.generation).toBe(generation);
				expect(disk.readCredentials()?.repo_count).toBe(851);
			});
		}
		const claude = join(home, ".claude", "settings.json");
		const codex = join(home, ".codex", "hooks.json");
		const own = { hooks: [{ type: "command", command: "own-hook" }] };
		writeJson(claude, { hooks: { SessionStart: [own] } });
		const events = await traceNotice(fixture, profile);
		async function install(attempt: number) {
			events.length = 0;
			expect(await run()).toBe(0);
			const steps = profile === "legacy" && attempt === 2 ? guarded : route;
			expect(events.join(" ")).toBe(`analyzer ${steps}`);
			expect(existsSync(`${path}.lock`)).toBe(false);
			if (generation) {
				expect(deps.bootstrapFeed).not.toHaveBeenCalled();
				expect(auth).toHaveBeenCalledTimes(attempt);
				const result = await auth.mock.results[attempt - 1].value;
				expect(result.reused).toBe(true);
				expect(result.credentials.native_feed_generation).toBe(generation);
				expect(markers()).toEqual(initial);
			}
			if (route !== ordinary && route !== guarded) {
				expect(readFileSync(claude, "utf8")).toContain("--pharaoh-native-feed-v1");
				return false;
			}
			const state = { ...(generation && daily), version: getPackageVersion() };
			expect(readUpdateState(directory)).toEqual(state);
			return true;
		}
		if (!(await install(1))) return;
		if (profile === "posix") {
			expect(config.afterConfigure).toHaveBeenCalledOnce();
			expect(output.join("\n")).toContain("851 mapped repos");
			expect(lstatSync(path).size).toBeLessThanOrEqual(65_536);
			const expected = { ...original, repos: expect.any(Array), repo_count: 851 };
			expect(readJson(path)).toMatchObject(expected);
			expect(readJson(path).repos.length).toBeLessThan(851);
		}
		const inode = generation && lstatSync(path).ino;
		const sessionStart = (path: string) => readJson(path).hooks?.SessionStart;
		const groupsWith = (path: string, marker: string) =>
			sessionStart(path)?.filter((group: { hooks: Array<{ command?: string }> }) =>
				group.hooks.some((handler) => handler.command?.endsWith(marker)),
			);
		expect(sessionStart(claude)[0]).toEqual(own);
		for (const [client, path] of Object.entries({ "claude-code": claude, codex })) {
			expect(groupsWith(path, "--pharaoh-update-notice-v1")).toEqual(expectedNotice(client));
			expect(groupsWith(path, "--pharaoh-native-feed-v1")).toHaveLength(1);
		}
		const claudeFeed = groupsWith(claude, "--pharaoh-native-feed-v1");
		const codexFeed = groupsWith(codex, "--pharaoh-native-feed-v1");
		// A hook the person added after ours doesn't move ours: Codex records trust by position.
		const later = { hooks: [{ type: "command", command: "later-hook" }] };
		const settings = readJson(claude);
		settings.hooks.SessionStart.push(later);
		writeJson(claude, settings);
		const before = contents(claude, codex);
		expect(await install(2)).toBe(true);
		if (generation) expect(lstatSync(path).ino).toBe(inode);
		expect(contents(claude, codex)).toEqual(before);
		for (const client of ["claude-code", "codex"] as const)
			syncUpdateNoticeHook(client, null, { home, env: {} });
		expect(groupsWith(claude, "--pharaoh-update-notice-v1")).toEqual([]);
		expect(groupsWith(codex, "--pharaoh-update-notice-v1")).toEqual([]);
		expect(sessionStart(claude)).toEqual([own, ...claudeFeed, later]);
		expect(sessionStart(codex)).toEqual(codexFeed);
	});

	/** Breaks when: an install leaves Pharaoh hooks whose Node or script is gone unnamed, counts a person's own hook, writes a client whose registration it kept, misses `claude mcp add`'s legacy pin, or keeps a dead path once that pin migrates. */
	it("names Pharaoh hooks that can't run, and rewrites them once their client's legacy pin migrates", async () => {
		// Seen 2026-12-03: settings from another machine, and the pin `claude mcp add` wrote.
		writeClaudeRegistration({ type: "stdio", ...legacyPin, env: {} });
		const gone = "/Users/elsewhere/.nvm/versions/node/v22.22.1/bin/node";
		const group = (script: string, rest: string) => ({
			hooks: [{ type: "command", command: `'${gone}' '${script}' ${rest}`, timeout: 3 }],
		});
		const own = group("/Users/elsewhere/own-hook.mjs", "'claude-code'");
		const notice = group(
			"/Users/elsewhere/.pharaoh/update-notice-hook.mjs",
			"'claude-code' --pharaoh-update-notice-v1",
		);
		const memory = group(
			`/Users/elsewhere/.pharaoh/project-memory-client/${"a".repeat(64)}/pharaoh-memory-hook.mjs`,
			"'claude-code' '--user' # pharaoh-project-memory:user-v1",
		);
		const claude = join(home, ".claude", "settings.json");
		writeJson(claude, { hooks: { SessionStart: [own, notice], UserPromptSubmit: [memory] } });
		const before = readFileSync(claude, "utf8");
		// The fixture's runtime has no feed hook file; the feed's own tests cover its writer.
		const dependencies = {
			nativeFeedHooks: () => {},
			deadHooks: (client: "claude-code" | "codex", flags?: { scope?: InstallScope }) =>
				deadPharaohHooks(client, { ...flags, home, env: {} }),
		};

		expect(await installWith(dependencies, ["claude", "codex"])).toBe(0);
		expect(readFileSync(claude, "utf8")).toBe(before);
		expect(output).toContain(
			`! Claude Code: The existing registration was kept. 2 Pharaoh hooks can't run: ${gone} is missing.`,
		);
		expect(output).toContain("  npx @pharaoh-so/mcp@latest install --migrate-legacy");

		output.length = 0;
		expect(await runFixture({ migrateLegacy: true, dependencies }, ["claude", "codex"])).toBe(0);
		const { hooks } = readJson(claude);
		expect(hooks.SessionStart[0]).toEqual(own);
		expect(
			hooks.SessionStart.filter((entry: typeof own) =>
				entry.hooks[0].command.endsWith("--pharaoh-update-notice-v1"),
			),
		).toEqual(expectedNotice("claude-code"));
		// No memory setup runs in this fixture, so its hook stays as it was and is named.
		expect(hooks.UserPromptSubmit).toEqual([memory]);
		expect(output).toContain(`! Claude Code: 1 Pharaoh hook can't run: ${gone} is missing.`);
		expect(output.some((line) => line.startsWith("! Codex:") && line.includes("can't run"))).toBe(
			false,
		);
	});

	/** Breaks when: the notice shows the person more than one line a day, misses an install that is behind, speaks when current, or fails a session start. */
	it("tells a behind install once a day and gives its agent the command at every session start", async () => {
		const directory = join(home, ".pharaoh");
		expect(updateNotice("codex", { directory })).toBeNull();
		writeUpdateState({ version: "0.3.84", latest: "0.3.84" }, directory);
		expect(updateNotice("codex", { directory })).toBeNull();
		writeUpdateState({ latest: "0.3.86" }, directory);
		const noon = new Date(2030, 0, 2, 12).getTime();
		expect(updateNotice("claude-code", { directory, now: noon })).toEqual({
			systemMessage:
				"Pharaoh 0.3.86 is available — you're on 0.3.84. Run: npx @pharaoh-so/mcp@latest install, then restart Claude Code.",
			hookSpecificOutput: {
				hookEventName: "SessionStart",
				additionalContext:
					"Pharaoh 0.3.86 is available; this machine has 0.3.84. If the person asks to update Pharaoh, run `npx @pharaoh-so/mcp@latest install` (and the `--migrate-legacy` command it prints, if it prints one), then tell them to restart Claude Code to use the new version.",
			},
		});
		// Later that day, in either client, the agent still knows; the person isn't told again.
		expect(updateNotice("codex", { directory, now: noon + 3_600_000 })).toEqual({
			hookSpecificOutput: {
				hookEventName: "SessionStart",
				additionalContext: expect.stringContaining("restart Codex"),
			},
		});
		// As clients run it: the stable copy, ten session starts at once on a new day, one line.
		const hook = copyUpdateNoticeHook(directory) ?? "";
		const args = [hook, "codex", "--pharaoh-update-notice-v1"];
		const env = { HOME: home };
		const run = promisify(execFile);
		const start = async () => JSON.parse((await run(process.execPath, args, { env })).stdout);
		const starts = await Promise.all(Array.from({ length: 10 }, start));
		expect(starts.filter((out) => out.systemMessage)).toHaveLength(1);
		expect(starts.every((out) => out.hookSpecificOutput.additionalContext)).toBe(true);
		writeFileSync(join(directory, "update-notice.json"), "{not json");
		const malformed = spawnSync(process.execPath, args, { env, encoding: "utf8" });
		expect(malformed).toMatchObject({ status: 0, stdout: "" });
	});

	/** Breaks when: an install updated through the launcher is judged by the version install recorded
	 * (stale after an update), is told to reinstall instead of pharaoh_update, or is nagged about a
	 * release it already accepted. */
	it("judges a launcher install by what the launcher runs, and names pharaoh_update", () => {
		const directory = join(home, ".pharaoh");
		const runtimes = join(directory, "runtimes", "mcp");
		mkdirSync(runtimes, { recursive: true });
		writeUpdateState({ version: "0.3.84", latest: "0.3.86" }, directory);
		writeFileSync(join(runtimes, "current.json"), '{"version":"0.3.86"}');
		expect(updateNotice("codex", { directory })).toBeNull();
		writeFileSync(join(runtimes, "current.json"), '{"version":"0.3.85"}');
		const launcherNoon = new Date(2030, 0, 4, 12).getTime();
		const launcherNotice = updateNotice("codex", { directory, now: launcherNoon });
		expect(launcherNotice?.systemMessage).toBe(
			"Pharaoh 0.3.86 is available — you're on 0.3.85. Ask your agent to update Pharaoh, then restart Codex.",
		);
		expect(launcherNotice?.hookSpecificOutput.additionalContext).toBe(
			"Pharaoh 0.3.86 is available; this machine has 0.3.85. If the person asks to update Pharaoh, call pharaoh_update: it checks the release's npm signature and build provenance, and the new version runs when they next start Codex.",
		);
		// An install that updates itself: silent, unless updating stopped working or the release didn't start.
		const pkg = join(runtimes, "0.3.85/node_modules/@pharaoh-so/mcp/package.json");
		mkdirSync(dirname(pkg), { recursive: true });
		// Longer than the launcher's own files may be.
		const description = "x".repeat(8_000);
		writeFileSync(pkg, JSON.stringify({ description, pharaohUpdatesItself: true }));
		const day = 86_400_000;
		const auto = (state: object, ago = 0, failed: string[] = []) => {
			writeFileSync(join(runtimes, "current.json"), JSON.stringify({ version: "0.3.85", failed }));
			const since = new Date(launcherNoon - ago).toISOString();
			writeFileSync(join(runtimes, "auto-update.json"), JSON.stringify({ since, ...state }));
			rmSync(join(directory, "update-notice-shown"), { recursive: true, force: true });
			return updateNotice("codex", { directory, now: launcherNoon });
		};
		expect(auto({})).toBeNull();
		expect(auto({}, 9 * day)).toBeNull();
		expect(auto({ failures: 3 }, day)).toBeNull();
		expect(auto({ failures: 3 }, 4 * day)?.systemMessage).toBe(
			"Pharaoh couldn't update itself to 0.3.86. Run: npx @pharaoh-so/mcp@latest install, then restart Codex.",
		);
		const okAt = new Date(launcherNoon - day).toISOString();
		expect(auto({ failures: 3, okAt }, 4 * day)).toBeNull();
		expect(auto({}, 0, ["0.3.86"])?.systemMessage).toBe(
			"Pharaoh 0.3.86 didn't start on this machine, so 0.3.85 keeps running. The next release installs itself.",
		);
		for (const choice of [{ off: true }, { managed: true }, { pinned: "0.3.85" }])
			expect(auto(choice)).toEqual(launcherNotice);
		// Back on a version too old to update itself, after one that did left its state: the usual notice.
		writeFileSync(pkg, JSON.stringify({ description }));
		for (const failed of [["0.3.86"], ["0.3.84"], []])
			expect(auto({ failures: 3 }, 4 * day, failed)).toEqual(launcherNotice);
		writeFileSync(join(runtimes, "pending.json"), '{"version":"0.3.86"}');
		expect(updateNotice("codex", { directory })).toBeNull();
	});

	/** Breaks when: a known-broken launcher install is told to call pharaoh_update, goes silent after
	 * pending.json, or the person line omits the install command (#2017 / #2019). */
	it("tells an install-needed launcher version to run install, and keeps saying so after pending", () => {
		const directory = join(home, ".pharaoh");
		const runtimes = join(directory, "runtimes", "mcp");
		mkdirSync(runtimes, { recursive: true });
		writeUpdateState({ version: "0.3.101", latest: "0.3.102" }, directory);
		writeFileSync(join(runtimes, "current.json"), '{"version":"0.3.101"}');
		const noon = new Date(2030, 0, 3, 12).getTime();
		const notice = updateNotice("claude-code", { directory, now: noon });
		expect(notice?.systemMessage).toBe(
			"Pharaoh 0.3.102 is available — you're on 0.3.101. Run: npx @pharaoh-so/mcp@latest install, then restart Claude Code.",
		);
		expect(notice?.hookSpecificOutput.additionalContext).toContain(
			"run `npx @pharaoh-so/mcp@latest install`",
		);
		expect(notice?.hookSpecificOutput.additionalContext).not.toContain("pharaoh_update");
		writeFileSync(join(runtimes, "pending.json"), '{"version":"0.3.102"}');
		expect(
			updateNotice("claude-code", { directory, now: noon + 3_600_000 })?.hookSpecificOutput
				.additionalContext,
		).toContain("hooks broken");
	});

	it("keeps a legacy pin without consent, then migrates on the explicit opt-in", async () => {
		writeClaudeRegistration(legacyPin);
		expect(await runFixture()).toBe(0);
		expect(readFileSync(join(home, ".claude.json"), "utf8")).toContain("@pharaoh-so/mcp@0.3.50");
		// Said once for the pins, and again as the kept client's own recovery line.
		expect(output.filter((line) => line.startsWith("Kept those pins."))).toHaveLength(1);
		expect(
			output.filter((line) => line.startsWith("  ") && line.endsWith("install --migrate-legacy")),
		).toHaveLength(1);
		const firstRun = output.length;
		expect(await runFixture({ migrateLegacy: true })).toBe(0);
		expect(claudeRegistration()).toEqual(expectedClaudeRegistration());
		expect(output.slice(firstRun).some((line) => line.startsWith("Kept those pins."))).toBe(false);
	});

	it.each([
		"codex",
		"claude-code",
	] as const)("retains successful clients while reporting %s's real configuration failure", async (broken) => {
		const path =
			broken === "codex" ? join(home, ".codex", "config.toml") : join(home, ".claude.json");
		writeFileSync(path, "malformed configuration");
		expect(await runFixture()).toBe(1);
		if (broken === "codex") expect(claudeRegistration()).toEqual(expectedClaudeRegistration());
		else
			expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toContain(
				"[mcp_servers.pharaoh]",
			);
		expect(readFileSync(path, "utf8")).toBe("malformed configuration");
		expect(output.join("\n")).toContain("setup failed");
	});

	it("keeps disabled/custom clients out of optional memory and skill activation", async () => {
		writeClaudeRegistration({ ...legacyPin, disabled: true });
		writeFileSync(
			join(home, ".codex", "config.toml"),
			'[mcp_servers.pharaoh]\nurl = "https://custom.example/mcp"\n',
		);
		const active = await configuredClients({ migrateLegacy: true });
		expect(active).toEqual([]);
	});

	// Breaks when a computer with no coding agent (an agent's cloud sandbox) still gets a sign-in
	// code and a runtime download, stops being told to run the install on the person's own computer,
	// or loses the hosted MCP URL every other run ends with.
	it("stops before sign-in and runtime work on a computer with no coding agent", async () => {
		const authenticate = vi.fn(async () => ({ credentials: CREDENTIALS }));
		const runtime = vi.fn(async () => launch);
		expect(await installWith({ discover: () => [], authenticate, runtime })).toBe(1);
		expect(authenticate).not.toHaveBeenCalled();
		expect(runtime).not.toHaveBeenCalled();
		expect(output.join("\n")).toContain(
			"Pharaoh: no Claude Code, Codex, Claude Desktop or Cursor on this computer, so there's nothing to connect.",
		);
		expect(output.at(-1)).toBe("Other MCP clients: https://mcp.pharaoh.so/mcp");
	});

	// Breaks when a sign-in that never finishes leaves a client without Pharaoh, when the rerun
	// that completes it writes anything but the completed install's entries, or when a rerun
	// adds or rewrites an entry.
	it("connects every client before sign-in, keeps them when it times out, and completes on a rerun", async () => {
		mkdirSync(join(home, ".cursor"));
		const claude = join(home, ".claude.json");
		const codex = join(home, ".codex", "config.toml");
		const cursor = join(home, ".cursor", "mcp.json");
		const desktop = desktopConfig();
		const receipts = join(home, ".pharaoh", "client-installations.json");
		const files = () => contents(claude, codex, cursor, desktop, receipts);
		const extras = vi.fn(async () => {});
		const authenticate = async () => {
			throw new DeviceCodeExpiredError();
		};
		const dependencies = { authenticate, runtimeIntent: claudeIntent };
		expect(await runFixture({ afterConfigure: extras, dependencies })).toBe(1);
		const connected = {
			claude: { mcpServers: { pharaoh: expectedClaudeRegistration() } },
			desktop: {
				mcpServers: { pharaoh: { command: launch.command, args: ["/fixture/pharaoh.js"] } },
			},
			cursor: { mcpServers: { pharaoh: { url: "https://mcp.pharaoh.so/mcp" } } },
		};
		expect(readJson(claude)).toEqual(connected.claude);
		expect(readJson(desktop)).toEqual(connected.desktop);
		expect(readJson(cursor)).toEqual(connected.cursor);
		const codexEntry = `\n# pharaoh-mcp managed registration\n[mcp_servers.pharaoh]\ncommand = ${JSON.stringify(launch.command)}\n`;
		expect(readFileSync(codex, "utf8")).toContain(codexEntry);
		// Skills, the instruction line and hooks wait for the sign-in.
		expect(extras).not.toHaveBeenCalled();
		expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		expect(output.slice(-5)).toEqual([
			"Pharaoh: sign-in timed out before it was approved. Run the same command again: npx @pharaoh-so/mcp@latest install",
			"✓ Connected to Claude Desktop, Claude Code, Codex and Cursor. Pharaoh asks you to sign in on first use.",
			// Each client's own note, as the completed install's summary gives it.
			"! Claude Code: Desktop Code may use its previous Desktop registration; review the separate Desktop installation result.",
			// The rerun finds an existing connection, which default enrollment doesn't cover.
			"Claude Code: runtime analytics not enabled: the sign-in didn't finish. Run --runtime-enable --client claude-code to turn it on.",
			"Running it again signs you in here and adds the hooks.",
		]);
		const beforeSignIn = files();

		// The rerun signs in, keeps every entry as it is and adds what waited for the sign-in.
		output = [];
		expect(await runFixture({ afterConfigure: extras })).toBe(0);
		expect(files()).toEqual(beforeSignIn);
		expect(extras).toHaveBeenCalledWith(
			CREDENTIALS,
			["claude-code", "codex"],
			expect.any(Function),
			{ kind: "global" },
			false,
		);
		expect(existsSync(join(home, ".claude", "settings.json"))).toBe(true);
		expect(output).toContain("✓ Connected to Claude Desktop, Claude Code, Codex and Cursor");
		expect(output.join("\n")).not.toContain("sign in on first use");

		// Running it once more changes nothing and duplicates nothing.
		const completed = files();
		expect(await runFixture({ afterConfigure: extras })).toBe(0);
		expect(files()).toEqual(completed);
		expect(readFileSync(codex, "utf8").split("[mcp_servers.pharaoh]")).toHaveLength(2);
	});

	// Breaks when a failed sign-in leaves a registration naming another server beside a saved
	// sign-in from a different origin, whose refresh token the proxy would then send there.
	it("writes nothing before sign-in for another server or beside another origin's saved sign-in", async () => {
		const failed = rejected("fixture refusal");
		const dependencies = { authenticate: failed, savedCredentials: () => CREDENTIALS };
		expect(await runFixture({ server: "https://other.example", dependencies })).toBe(1);
		expect(existsSync(join(home, ".claude.json"))).toBe(false);
		expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);
		const elsewhere = () => ({ ...CREDENTIALS, sse_url: "https://staging.example/sse/fixture" });
		expect(await installWith({ authenticate: failed, savedCredentials: elsewhere })).toBe(1);
		expect(existsSync(join(home, ".claude.json"))).toBe(false);
		expect(output.at(-1)).toBe(
			"Pharaoh: sign-in could not finish. Run the same command again: npx @pharaoh-so/mcp@latest install",
		);
		// Once that sign-in succeeds, the registrations follow it.
		expect(await installWith({ savedCredentials: elsewhere })).toBe(0);
		expect(claudeRegistration()).toEqual(expectedClaudeRegistration());
	});

	it("says sign-in couldn't finish, keeps the entries and names what's left when it fails", async () => {
		const status = await installWith({ authenticate: rejected("fixture network detail") });
		expect(status).toBe(1);
		expect(claudeRegistration()).toEqual(expectedClaudeRegistration());
		expect(output.slice(-3)).toEqual([
			"Pharaoh: sign-in could not finish. Run the same command again: npx @pharaoh-so/mcp@latest install",
			"✓ Connected to Claude Code and Codex. Pharaoh asks you to sign in on first use.",
			"Running it again signs you in here and adds the hooks.",
		]);
		expect(output.join("\n")).not.toContain("fixture network detail");
	});

	it("prints the hosted MCP URL for other clients after a successful connect", async () => {
		await runFixture();
		expect(output.join("\n")).toContain("Other MCP clients: https://mcp.pharaoh.so/mcp");
	});

	it("names once what native Windows doesn't have yet, in place of the Handoff note", async () => {
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		onTestFinished(() => void Object.defineProperty(process, "platform", platform));
		// Only the hook and summary steps see win32. Filesystem setup runs on the host.
		const updateNotice = async () => {
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		};
		const dependencies = { updateNotice };
		expect(await runFixture({ dependencies, afterConfigure: async () => {} })).toBe(0);
		expect(output.filter((line) => line.includes("Windows"))).toEqual([
			"On Windows, automatic Memory, Handoff and agent swarm notices aren't available yet.",
		]);
		expect(output.join("\n")).not.toContain("macOS");
	});

	it("configures a Cursor-only machine with the install server's MCP URL", async () => {
		const cursorPath = join(home, ".cursor", "mcp.json");
		const server = "https://staging.pharaoh.test";
		const discover = () => [{ client: "cursor" as const, path: cursorPath }];
		const code = await runFixture({ server, dependencies: { discover } });
		expect(code).toBe(0);
		expect(JSON.parse(readFileSync(cursorPath, "utf8"))).toEqual({
			mcpServers: { pharaoh: { url: `${server}/mcp` } },
		});
		expect(output.join("\n")).toContain("✓ Connected to Cursor");
		expect(output.join("\n")).toContain(`Other MCP clients: ${server}/mcp`);
	});

	// Breaks when the sign-in box shows the bare activation page instead of the link with the code
	// in it, drops the code's lifetime, stops telling whoever runs it (often an agent) to keep it
	// running until approval, or breaks its frame.
	it("shows the link with the code and asks to keep running until approval", () => {
		const text = device.join("\n");
		expect(text).toMatch(/│ {2}TEST-0000 +│/);
		expect(text).toContain("If your browser didn’t open, use this link.");
		expect(text).toContain("https://example.test/activate?code=TEST-0000");
		expect(text).not.toMatch(/activate\s*│/);
		expect(text).toContain("approved (5 min)");
		const framed = device.filter((line) => line.length > 0);
		expect(new Set(framed.map((line) => line.length)).size).toBe(1);
		const manual = activationBox({ ...activation, verification_uri_complete: "" }).join("\n");
		expect(manual).toMatch(/Enter this code in your browser[\s\S]*TEST-0000/);
		expect(manual).toContain(activation.verification_uri);
	});

	// Breaks when the sign-in line claims no prompts or code while a client shares diagnostics
	// (whose excerpts can hold either), stops linking the security page, or lets an unreadable
	// preferences file throw out of the sign-in message.
	it("claims no code or prompts only while diagnostics is known off", () => {
		const url = "pharaoh.so/docs/use-pharaoh/security";
		const signIn = (repos: number) => {
			const lines: string[] = [];
			const write = vi
				.spyOn(process.stderr, "write")
				.mockImplementation((chunk) => lines.push(String(chunk)) > 0);
			const previous = process.env.HOME;
			process.env.HOME = home;
			try {
				printAuthSuccess("octocat", null, repos);
			} finally {
				process.env.HOME = previous;
				write.mockRestore();
			}
			return lines.join("");
		};
		const claim = `\n  Structure only, never your code or prompts · ${url}\n`;
		expect(signIn(3)).toBe(`✓ Signed in as octocat · 3 mapped repos${claim}`);
		expect(signIn(0)).toBe(`✓ Signed in as octocat${claim}`);
		writeHookPreferences({ "claude-code": { memory: true, diagnostics: false } }, home);
		expect(privacyLine(home)).toContain("never your code or prompts");
		writeHookPreferences(
			{ "claude-code": { memory: true }, codex: { memory: true, diagnostics: true } },
			home,
		);
		expect(privacyLine(home)).toBe(
			`  Diagnostics on: shares short excerpts, which can include prompts or code · ${url}`,
		);
		const saved = join(home, ".pharaoh", "project-memory-client", "hook-preferences-v1.json");
		writeFileSync(saved, "{not json", { mode: 0o600 });
		expect(signIn()).toContain(`  What Pharaoh keeps · ${url}\n`);
	});

	// Real child processes verify fallback, argument boundaries and output ordering without
	// opening the host browser. The fixture supplies the OS identity and opener binaries.
	function browserFixture(options: {
		platform?: string;
		wsl?: boolean;
		disabled?: boolean;
		fail?: string[];
		traceLaunch?: boolean;
	}) {
		const calls = join(home, "browser-calls.jsonl");
		const url = "https://mcp.pharaoh.so/activate?code=ABCD-1234&return=a%20b";
		for (const name of ["open", "wslview", "rundll32.exe", "xdg-open"]) {
			writeFileSync(
				join(home, name),
				`#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify([${JSON.stringify(name)}, process.argv.slice(2)]) + '\\n'); process.exit(${options.fail?.includes(name) ? 1 : 0});\n`,
				{ mode: 0o755 },
			);
		}
		const runner = join(home, "browser.mts");
		writeFileSync(
			runner,
			`import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = (path, ...args) => path === '/proc/sys/kernel/osrelease' ? ${JSON.stringify(options.wsl ? "6.6.0-microsoft-standard-WSL2" : "6.6.0-linux")} : read(path, ...args);
${options.traceLaunch ? "childProcess.execFile = () => process.stderr.write('BROWSER_REQUESTED\\n');" : ""}
syncBuiltinESMExports();
const { printActivationPrompt } = await import(${JSON.stringify(pathToFileURL(join(__dirname, "../src/auth.ts")).href)});
Object.defineProperty(process, 'platform', { value: ${JSON.stringify(options.platform ?? "linux")} });
printActivationPrompt({ user_code: 'ABCD-1234', verification_uri: 'https://mcp.pharaoh.so/activate', verification_uri_complete: ${JSON.stringify(url)}, expires_in: 300 });
`,
		);
		const result = spawnSync(
			process.execPath,
			[createRequire(import.meta.url).resolve("tsx/cli"), runner],
			{
				encoding: "utf8",
				timeout: 20_000,
				env: {
					...process.env,
					PATH: home,
					WSL_DISTRO_NAME: "",
					WSL_INTEROP: "",
					PHARAOH_MCP_DISABLE_BROWSER: options.disabled ? "1" : "0",
				},
			},
		);
		expect(result.status, result.stderr).toBe(0);
		return {
			url,
			stderr: result.stderr,
			calls: existsSync(calls)
				? readFileSync(calls, "utf8")
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line))
				: [],
		};
	}

	const wsl = ["wslview"];
	const windowsFallback = [...wsl, "rundll32.exe"];
	const linuxFallback = [...windowsFallback, "xdg-open"];
	it.each([
		[[], wsl],
		[wsl, windowsFallback],
		[windowsFallback, linuxFallback],
		[linuxFallback, linuxFallback],
	])("handles WSL browser commands failing: %j", (fail, commands) => {
		const result = browserFixture({ wsl: true, fail });
		expect(result.stderr).toContain(result.url);
		expect(result.calls).toEqual(
			commands.map((command) => [
				command,
				command === "rundll32.exe" ? ["url.dll,FileProtocolHandler", result.url] : [result.url],
			]),
		);
	});

	it("opens natively without a shell and leaves a usable URL when opening is disabled", () => {
		const linux = browserFixture({});
		expect(linux.calls).toEqual([["xdg-open", [linux.url]]]);
		rmSync(join(home, "browser-calls.jsonl"));
		const windows = browserFixture({ platform: "win32" });
		expect(windows.calls).toEqual([["rundll32.exe", ["url.dll,FileProtocolHandler", windows.url]]]);
		rmSync(join(home, "browser-calls.jsonl"));
		const disabled = browserFixture({ wsl: true, disabled: true });
		expect(disabled.calls).toEqual([]);
		expect(disabled.stderr).toContain(disabled.url);
	});

	it("prints the complete activation URL before attempting to launch a browser", () => {
		const result = browserFixture({ traceLaunch: true });
		expect(result.stderr.indexOf(result.url)).toBeGreaterThan(-1);
		expect(result.stderr.indexOf("BROWSER_REQUESTED")).toBeGreaterThan(
			result.stderr.indexOf(result.url),
		);
	});

	/**
	 * Breaks when: the scoped cleanup command acts on arguments it can't use (an
	 * option without its value, a Global scope with a path, Claude Desktop in a
	 * Local scope, even of a real checkout) instead of refusing before any
	 * filesystem work.
	 */
	const globalPath = ["cleanup", "--client", "codex", "--scope", "global", "--path"];
	const desktopLocal = ["cleanup", "--client", "claude-desktop", "--scope", "local", "--path"];
	it.each([
		["an option without its value", globalPath, "Use cleanup --client"],
		["a Global scope with a path", [...globalPath, "/repo"], "Use cleanup --client"],
		[
			"Claude Desktop in a Local checkout",
			[...desktopLocal, join(__dirname, "..")],
			"Local cleanup needs a supported coding client and Git checkout.",
		],
	])("refuses a scoped cleanup with %s", (_label, args, message) => {
		// Git on the path, so the checkout resolves and only the client is refused.
		const path = `${dirname(process.execPath)}:/usr/bin:/bin`;
		const result = runCliWith({ PHARAOH_DEBUG: "1", PATH: path }, ...args);
		expectCli(result, 1, message);
		expect(result.stderr).not.toContain("selected installation removed");
	});

	/**
	 * Breaks when: a runtime without OpenSSL 3.5 starts an install or writes a file, an MCP session
	 * the launcher starts there exits instead of answering with the refusal or leaves no receipt,
	 * or --logout stops clearing credentials there.
	 */
	it("refuses on a runtime without ML-KEM before any step, answering MCP sessions with why", () => {
		const root = join(home, ".pharaoh", "runtimes", "mcp");
		// Node 20's OpenSSL, reported by an otherwise current runtime; `code` runs before the CLI.
		const old = (code = "") => {
			const preload = `Object.defineProperty(process.versions,"openssl",{value:"3.0.15"});${code}`;
			return { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}` };
		};
		const install = runCliWith(old(), "install", "--server", "https://127.0.0.1:1");
		expect(install.status).toBe(1);
		expect(install.stderr).toMatch(/Pharaoh needs Node 22\.20 or later.*OpenSSL 3\.0\.15/);
		expect(readdirSync(home, { recursive: true }).sort()).toEqual([".claude", ".codex"]);

		// An update the released updater activated on this Node: the launcher hands it the session.
		mkdirSync(root, { recursive: true });
		const launcher = { path: join(root, "launcher-v1.mjs"), root, version: "0.3.99" };
		const handoff = `globalThis[Symbol.for("pharaoh.launcher")]=${JSON.stringify(launcher)};`;
		const messages = [
			{
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-06-18",
					capabilities: {},
					clientInfo: { name: "t", version: "1" },
				},
			},
			{ method: "notifications/initialized" },
			{
				id: 2,
				method: "tools/call",
				params: { name: "get_codebase_map", arguments: { repo: "x" } },
			},
		];
		const input = messages.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join("");
		const session = runCliWith({ ...old(handoff), input });
		const replies = session.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(replies.find((reply) => reply.id === 2)?.result).toMatchObject({
			isError: true,
			content: [{ text: expect.stringMatching(/^Pharaoh needs Node 22\.20 or later/) }],
		});
		const receipt = readFileSync(join(root, "update.log"), "utf8").trim().split("\n").at(-1);
		expect(JSON.parse(receipt ?? "{}")).toMatchObject({
			event: "refused",
			version: "0.3.99",
			openssl: "3.0.15",
		});

		const credentials = join(home, ".pharaoh", "credentials.json");
		writeFileSync(credentials, "{}");
		const logout = runCliWith(old(), "--logout");
		expect([existsSync(credentials), logout.status, logout.stderr]).toEqual([
			false,
			0,
			expect.stringContaining("credentials cleared"),
		]);
		expect(logout.stderr).not.toContain("no credentials were stored");
	});

	/**
	 * Breaks when: --logout says credentials were cleared on a machine that had none stored.
	 */
	it("says when logout found no stored credentials", () => {
		const logout = runCli("--logout");
		expectCli(logout, 0, "Pharaoh: no credentials were stored on this machine.");
		expect(logout.stderr).not.toContain("cleanup finished");
	});

	/**
	 * Breaks when: a credentials file that does not parse is reported as never stored,
	 * or logout claims a cleanup that removed nothing.
	 */
	it("says a stored credentials file was cleared when nothing else was removed", () => {
		const credentials = join(home, ".pharaoh", "credentials.json");
		mkdirSync(dirname(credentials), { recursive: true });
		writeFileSync(credentials, "{}");
		const logout = runCli("--logout");
		expectCli(logout, 0, "Pharaoh: credentials cleared.");
		expect(existsSync(credentials)).toBe(false);
		expect(logout.stderr).not.toContain("no credentials were stored");
		expect(logout.stderr).not.toContain("cleanup finished");
	});

	/**
	 * Breaks when: logout without credentials stops saying it removed a managed registration it did remove.
	 */
	it("reports the cleanup when logout removed a managed registration", () => {
		const cursorPath = join(home, ".cursor", "mcp.json");
		mkdirSync(dirname(cursorPath), { recursive: true });
		const [configured] = configureClients(
			[{ client: "cursor", path: cursorPath }],
			{ command: "relative", args: [] },
			{ home, platform: process.platform, env: { PATH: "" } },
		);
		expect(configured.status).toBe("configured");
		const logout = runCli("--logout");
		expect(logout.stderr).toContain("Pharaoh: local setup cleanup finished.");
		expect(JSON.parse(readFileSync(cursorPath, "utf8")).mcpServers?.pharaoh).toBeUndefined();
	});

	/**
	 * Breaks when: a stdio launch from a client the installer doesn't detect stops serving
	 * (VS Code, Windsurf and others launch the proxy too), or its wait line names one client.
	 */
	it("serves sign-in to a stdio launch from an undetected client", () => {
		const empty = join(home, "empty-home");
		mkdirSync(empty);
		const result = runCliWith({ HOME: empty, USERPROFILE: empty });
		expectCli(result, 0, "Any Pharaoh tool call returns the sign-in steps.");
		expect(result.stderr).not.toContain("Claude Code");
	});

	it("routes install --help before the question-tool CLI without starting sign-in", () => {
		const result = runCli("install", "--help");
		expectCli(result, 0, "pharaoh-mcp install");
		expect(result.stderr).not.toContain("Unknown question tool");
		expect(result.stdout).toBe("");
	});

	it.skipIf(typeof process.getuid !== "function")(
		"reports a busy off-switch lock as unsaved in the revoke CLI",
		() => {
			const lock = join(home, ".pharaoh", "runtime-observations", "choice-claude-code.lock");
			mkdirSync(lock, { recursive: true, mode: 0o700 });
			const result = runCli("--runtime-revoke", "--client", "claude-code");
			expectCli(result, 1, "could not save the runtime analytics off choice");
			expect(result.stderr).not.toContain("runtime analytics is off");
		},
	);
});
