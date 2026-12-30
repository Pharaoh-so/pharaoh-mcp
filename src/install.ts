/** One-command developer setup. Registration is separate from an answered tool call. */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseToml } from "smol-toml";
import { type CodexMemoryLaunch, refreshInstalledClaudeMemory } from "../project-memory/setup.mjs";
import {
	nativeFeedDependencyState,
	nativeFeedHookNode,
	nativeFeedHooksReady,
	syncNativeFeedHooks,
} from "../runtime/feed-hooks.mjs";
import { classifyFeedProfile } from "../runtime/feed-profiles.mjs";
import { LAUNCHER_NAME, selectVersion, stagedReleaseVerified } from "../runtime/launcher-v1.mjs";
import {
	automaticRuntimeIntent,
	disableRuntime,
	type RuntimeDeviceApproval,
	type RuntimeEnrollmentIntent,
} from "../runtime/runtime-client.mjs";
import {
	deadPharaohHooks,
	guardedPharaohHooks,
	ownAbsolutePharaohHooks,
	refusedHookSettings,
	syncLocalWorktreeHooks,
	syncUpdateNoticeHook,
	writePortableHookShim,
} from "../runtime/runtime-hooks.mjs";
import { RUNTIME_CLIENTS } from "../runtime/runtime-native.mjs";
import { WINDOWS_UNAVAILABLE } from "../runtime/runtime-storage.mjs";
import { copyUpdateNoticeHook, writeUpdateState } from "../runtime/update-notice.mjs";
import {
	authIdentity,
	DeviceCodeExpiredError,
	pollForToken,
	printActivationPrompt,
	privacyLine,
	requestDeviceCode,
} from "./auth.js";
import { heldVersionNote } from "./auto-update.js";
import {
	CLIENT_LABELS,
	codexHooksAllowed,
	desktopRestartable,
	listClients,
	restartDesktop,
} from "./client-install.js";
import {
	acquireCredentialsLock,
	bootstrapLegacyFeedSignIn,
	type Credentials,
	mappedRepoCount,
	publishAuthorizedCredentials,
	readCredentialSnapshot,
} from "./credentials.js";
import {
	abortOnEnter,
	askYesNo,
	DEFAULT_SERVER,
	handoffGuidance,
	INSTALL_COMMAND,
	NPX_COMMAND,
	type Progress,
	pickOption,
	printLines,
	remoteMcpUrl,
	resolveSseUrl,
	showProgress,
	tokenToCredentials,
} from "./helpers.js";
import { probeHookNode, slowHookNodeNote } from "./hook-node.js";
import { askInstallPath, gitWorktreeRoot, resolveInstallScope } from "./install-scope.js";
import type { ClientId, ClientOutcome, InstallScope, LaunchConfig } from "./install-types.js";
import { installedLocalAnalyzer } from "./local/worker-host.js";
import { recordInstalledVersion } from "./memory-hint.js";
import {
	adoptLauncher,
	type CachedSignIn,
	type CredentialReader,
	ensureRuntime,
	loadStartupSignIn,
	markedProfileDirectory,
	observeSignIn,
	RuntimeSetupError,
	registryKey,
	upgradeCandidate,
	verifyMemoryRelease,
	withProtectedProfile,
	writableCredentialProfile,
} from "./runtime.js";
import {
	attachInstalledRuntime,
	describeRuntimeDisable,
	enableInstalledRuntime,
	enableRuntimeFromTerminal,
} from "./runtime-command.js";
import {
	type ClientTarget,
	configureClients,
	discoverClients,
	freshRuntimeClients,
	legacyMigrations,
	preflightInstallScope,
	scopeInstallTargets,
	verifiedCodingClients,
} from "./setup.js";
import { SETUP_TOOL_PROMPT } from "./setup-prompt.generated.js";
import {
	fetchLatestVersion,
	getPackageVersion,
	isNewerVersion,
	UPGRADE_COMMAND,
} from "./version.js";

/** Statuses the summary reports on their own line; the rest fold into "Connected to …". */
const PROBLEMS: Partial<Record<ClientOutcome["status"], string>> = {
	unavailable: "not available",
	ambiguous: "needs attention",
	failed: "setup failed",
};

/** Statuses whose client has an enabled `pharaoh` entry the setup prompt can reach. */
const CONNECTED: ReadonlySet<ClientOutcome["status"]> = new Set([
	"configured",
	"already-configured",
	"preserved-custom",
]);

const BANNER = [
	"",
	"█▀▀▀▄ █   █ ▄▀▀▀▄ █▀▀▀▄ ▄▀▀▀▄ ▄▀▀▀▄ █   █",
	"█▄▄▄▀ █▄▄▄█ █   █ █▄▄▄▀ █   █ █   █ █▄▄▄█",
	"█     █   █ █▀▀▀█ █  █  █▀▀▀█ █   █ █   █",
	"█     █   █ █   █ █   █ █   █ ▀▄▄▄▀ █   █",
	"",
].join("\n");

type Write = (...lines: string[]) => void;
interface InstallUi {
	progress: Progress;
	asked: boolean;
	installing?: string;
	runtimeReady: boolean;
	held: string[];
	details: string[];
	activation(lines: string[]): void;
	notice: Write;
	ask(question: string, preface: readonly string[]): Promise<boolean | null>;
	action(message: string): void;
	signedIn(credentials: Credentials): void;
	detail: Write;
	flush(): void;
	question(text: string): string;
	launchTitle(text: string): string;
}

/** Drawing requires cursor control. Scope and consent are independent choices. */
function canDrawInstall() {
	return Boolean(
		process.stderr.isTTY &&
			process.stdin.isTTY &&
			!process.env.CI &&
			!process.env.NO_COLOR &&
			process.env.TERM !== "dumb",
	);
}

/** Own progress, replaceable notices and deferred details for one installer run. */
function createInstallUi(
	branded: boolean,
	{ write, ask }: { write: Write; ask: (question: string) => Promise<boolean | null> },
): InstallUi {
	const terminal = process.stderr;
	const draw = branded && canDrawInstall();
	const width = () => terminal.columns || 80;
	const gold = (text: string) => (draw ? `\x1b[1;38;5;220m${text}\x1b[0m` : text);
	const details: string[] = [];
	// The runtime disclosure and device prompt form one block. Retire both only after approval.
	let pending: string[] = [];
	const clearNotice = () => {
		if (draw && pending.length) {
			const count = pending.reduce(
				(rows, line) => rows + Math.max(1, Math.ceil(line.length / width())),
				0,
			);
			terminal.write(`\x1b[${Math.min(count, (terminal.rows || 24) - 1)}A\r\x1b[0J`);
		}
		pending = [];
	};
	const notice = (...lines: string[]) => {
		pending.push(...lines);
		write(...lines);
	};
	if (branded) write(gold(draw && width() >= 60 ? BANNER : "PHARAOH"));
	return {
		progress: { visible: false, step() {}, stop() {} },
		asked: false,
		runtimeReady: false,
		held: [],
		details,
		question: gold,
		launchTitle: (text) => gold(text) + "  " + (draw ? "\x1b[2m[d] details\x1b[0m" : "[d] details"),
		notice,
		async ask(question, preface) {
			// Long consent text belongs with its question. Restore the same install on every exit.
			const restore = () => {
				terminal.write("\x1b[?1049l");
			};
			if (draw) {
				terminal.write("\x1b[?1049h");
				process.once("exit", restore);
			}
			try {
				if (preface.length) write(...preface);
				return await ask(question);
			} finally {
				if (draw) {
					process.off("exit", restore);
					restore();
				}
			}
		},
		action(message) {
			if (!draw) {
				write(message);
				return;
			}
			const lines: string[] = [];
			let line = "";
			for (const word of message.split(" ")) {
				if (line && line.length + word.length + 1 > width()) {
					lines.push(line);
					line = "  " + word;
				} else line += (line ? " " : "") + word;
			}
			write(...lines, line);
		},
		activation(lines) {
			if (!draw) return notice(...lines);
			// Leave room for the disclosure, even with a queued setup warning above it.
			const compact = lines.some((line) => line.length > width());
			const prompt = compact
				? lines.filter((line) => line.startsWith("│")).map((line) => line.slice(3, -1).trimEnd())
				: lines.slice(1, -1);
			notice(...prompt);
		},
		signedIn(credentials) {
			clearNotice();
			const identity = authIdentity(
				credentials.github_login,
				credentials.tenant_name,
				mappedRepoCount(credentials),
			);
			const privacy = privacyLine();
			if (!draw || width() < 76) {
				write(identity, privacy);
				return;
			}
			const [claim, url] = privacy.trim().split(" · ");
			const size = Math.max(claim.length, url.length) + 2;
			const edge = "─".repeat(size);
			const frame = (text: string) => `\x1b[38;5;178m${text}\x1b[0m`;
			write(
				identity,
				"",
				frame(`╭${edge}╮`),
				...[claim, url].map((line) => `${frame("│")} ${line.padEnd(size - 1)}${frame("│")}`),
				frame(`╰${edge}╯`),
				"",
			);
		},
		detail(...lines) {
			if (branded) details.push(...lines);
			else write(...lines);
		},
		flush() {
			if (details.length) write(...details.splice(0));
		},
	};
}

/** An agent CLI the installer can start with the setup prompt. */
export interface AgentLaunch {
	/** The client whose registration the agent reads. */
	client: ClientId;
	/** The executable `discoverClients` saw start (`claude`, `codex`). */
	command: string;
	/** The setup prompt, as the agent's first message. */
	args: string[];
	/** Explicit Local installs start the agent inside the selected checkout. */
	cwd?: string;
}

/**
 * Whether the installer may ask a question and start an agent here: a terminal
 * on both sides, and not CI or a NO_COLOR environment.
 */
export function canStartAgent(
	env: NodeJS.ProcessEnv = process.env,
	input: { isTTY?: boolean } = process.stdin,
	output: { isTTY?: boolean } = process.stderr,
): boolean {
	return Boolean(input.isTTY && output.isTTY && !env.CI && !env.NO_COLOR);
}

/**
 * A variable npx set for this process: its lowercase `npm_*` run-script values
 * and INIT_CWD. Registry and credential settings stay, as in runtime.ts: a user
 * may export them, and an `.npmrc` may read `NPM_TOKEN`.
 */
function npxVariable(key: string): boolean {
	if (key === "INIT_CWD") return true;
	if (!key.startsWith("npm_")) return false;
	return !(key.startsWith("npm_config_") && registryKey(key.slice("npm_config_".length)));
}

/**
 * Run an agent CLI in this terminal with inherited stdio and wait for it to exit.
 * npx's own variables are dropped: `npm_config_yes` would let every `npx` the
 * agent runs install without asking.
 * @returns false when the agent could not be started.
 */
export function startAgent(agent: AgentLaunch): Promise<boolean> {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !npxVariable(key)));
	return new Promise((resolve) => {
		// The agent owns Ctrl-C now; this process only waits for it.
		const ignore = () => {};
		process.on("SIGINT", ignore);
		const done = (started: boolean) => {
			process.off("SIGINT", ignore);
			resolve(started);
		};
		spawn(agent.command, agent.args, {
			stdio: "inherit",
			env,
			...(agent.cwd ? { cwd: agent.cwd } : {}),
		})
			.once("error", () => done(false))
			.once("exit", () => done(true));
	});
}

/** The command a person can paste to start an agent with the setup prompt. */
function agentCommand(agent: AgentLaunch): string {
	const command = `${agent.command} ${agent.args.map((arg) => JSON.stringify(arg)).join(" ")}`;
	return agent.cwd ? `cd -- '${agent.cwd.replaceAll("'", "'\\''")}' && ${command}` : command;
}

/**
 * What a computer with no supported client hears, instead of a sign-in it couldn't use. It ends
 * like every other run, with the hosted MCP URL an editor the installer doesn't set up can use.
 */
function noAgentHere(server: string | undefined): string[] {
	return [
		"Pharaoh: no Claude Code, Codex, Claude Desktop or Cursor on this computer, so there's nothing to connect.",
		"Running this for someone else? Run it on their computer instead.",
		`Other MCP clients: ${remoteMcpUrl(server)}`,
	];
}

/** The menu title for the first run; each connected agent CLI is an option, then Skip. */
const TRY_TITLE = "Try Pharaoh in:";

/** When Enter starts to skip the wait for Desktop to quit: a quit it doesn't question is done by then. */
const DESKTOP_SKIP_AFTER_MS = 2_000;

/**
 * The next step, as the summary's last line. In a terminal it offers a menu of the connected
 * agent CLIs (one or several) plus Skip; the one picked starts with the setup prompt, and
 * the menu collapses to a "Starting …" line. Without a terminal it prints each agent's
 * command. Claude Desktop has no command to start, so it gets the request to send, as does
 * a person with no agent CLI, who sees no menu at all.
 * @param desktop - What to do in a connected Claude Desktop: open it, restart it after a new
 *   registration, or nothing yet when it stayed open ("rerun"): its note says to quit it and
 *   run the install again, and that install gives the request.
 * @returns The agent the person chose to start, or null.
 */
async function chooseAgent(
	agents: AgentLaunch[],
	desktop: "open" | "restart" | "rerun" | null,
	interactive: boolean,
	{ choose, write }: Pick<InstallDependencies, "choose" | "write">,
	ui: InstallUi,
): Promise<AgentLaunch | null> {
	const request = JSON.stringify(SETUP_TOOL_PROMPT);
	if (desktop === "open" || desktop === "restart")
		(interactive && agents.length ? ui.detail : write)(
			`Claude Desktop: ${desktop} it and ask ${request}`,
		);
	else if (!desktop && !agents.length) write(`Next: ask your agent ${request}`);
	if (!agents.length) return null;
	if (!interactive) {
		write(...agents.map((agent) => `Start: ${agentCommand(agent)}`));
		return null;
	}
	const labels = agents.map((agent) => CLIENT_LABELS[agent.client]);
	if (ui.details.length) write("");
	const choices = [...labels, "Skip"];
	const picked = ui.details.length
		? await choose(ui.launchTitle(TRY_TITLE), choices, ui.details.splice(0))
		: await choose(TRY_TITLE, choices);
	// Skip, n/Esc (-1) and an ended input (null) all start nothing.
	if (picked === null || picked < 0 || picked >= agents.length) return null;
	write(`Starting ${labels[picked]}…`);
	return agents[picked];
}

/** The part of Codex's hooks.json the trust check reads: event → groups → handlers. */
type CodexHooks = Record<string, Array<{ hooks?: Array<{ command?: unknown; args?: unknown }> }>>;

/** Pharaoh's hook commands: project memory, saved-worktree, runtime and update-notice hooks. */
const PHARAOH_HOOK =
	/pharaoh-project-memory:|--pharaoh-(?:local-worktree|runtime|update-notice|native-feed)-v1/;

/**
 * Whether Codex has a Pharaoh hook it hasn't trusted yet: a hooks.json entry with
 * no `trusted_hash` at its position (`<hooks.json>:<event>:<group>:<hook>`) in
 * config.toml's `[hooks.state]`. A hook that changed at a trusted position isn't
 * caught here; Codex asks for that review itself.
 * @param root - Codex's configuration directory (CODEX_HOME or ~/.codex).
 */
export function codexHookUntrusted(root: string): boolean {
	const hooksPath = join(root, "hooks.json");
	const configPath = join(root, "config.toml");
	try {
		if (!existsSync(hooksPath)) return false;
		const hooks: CodexHooks = JSON.parse(readFileSync(hooksPath, "utf8")).hooks ?? {};
		const config = existsSync(configPath) ? parseToml(readFileSync(configPath, "utf8")) : {};
		const state =
			(config.hooks as { state?: Record<string, { trusted_hash?: unknown }> } | undefined)?.state ??
			{};
		return Object.entries(hooks).some(([event, groups]) => {
			const name = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
			return groups.some((group, i) =>
				(group.hooks ?? []).some(
					(hook, j) =>
						PHARAOH_HOOK.test(
							`${hook.command ?? ""} ${Array.isArray(hook.args) ? hook.args.join(" ") : ""}`,
						) && typeof state[`${hooksPath}:${name}:${i}:${j}`]?.trusted_hash !== "string",
				),
			);
		});
	} catch {
		// An unreadable file shows no trust gap; Codex still asks for its own review.
		return false;
	}
}

/** Install options that take a value, each with the check of that value: the error, or null. */
const VALUED_OPTIONS = new Map<
	string,
	(value: string | undefined, args: readonly string[]) => string | null
>([
	["--server", (value) => (!value || value.startsWith("--") ? "--server needs a URL." : null)],
	[
		"--scope",
		(value) =>
			value !== "global" && value !== "local" ? "--scope must be global or local." : null,
	],
	[
		"--path",
		(value, args) => {
			if (!value || value.startsWith("--")) return "--path needs a repository directory.";
			if (!args.includes("--scope") || args[args.indexOf("--scope") + 1] !== "local")
				return "--path requires --scope local.";
			return null;
		},
	],
]);

/** Install options that take no value. */
const FLAG_OPTIONS = [
	"--migrate-legacy",
	"--memory-hooks",
	"--skip-runtime",
	"--native-delegation",
];

/** Reject a mistyped explicit install command before it can authorize or change settings. */
export function validateInstallArguments(args: readonly string[]): string | null {
	for (let i = 0; i < args.length; i++) {
		const check = VALUED_OPTIONS.get(args[i]);
		if (check) {
			const error = check(args[i + 1], args);
			if (error) return error;
			i++;
		} else if (!FLAG_OPTIONS.includes(args[i])) {
			return "Unknown install option. Run pharaoh-mcp install --help.";
		}
	}
	if (args.includes("--native-delegation") && args[args.indexOf("--scope") + 1] !== "global")
		return "--native-delegation requires --scope global.";
	return null;
}

function sameOrigin(left: string, right: string): boolean {
	try {
		return new URL(left).origin === new URL(right).origin;
	} catch {
		return false;
	}
}

interface InstallAuthResult {
	credentials: Credentials;
	runtimeApprovals?: RuntimeDeviceApproval[];
	/** The saved sign-in was still good, so this run updates an existing setup. */
	reused?: true;
}

/** Copy and record under one lock. Client settings are synced only after its release. */
async function prepareMarkedNotice(directory: string): Promise<string | null> {
	const path = join(directory, "credentials.json");
	if (!writableCredentialProfile(path)) return null;
	const options = { existingOnly: true };
	let release: (() => void) | undefined;
	try {
		release = await acquireCredentialsLock(path, options);
		if (!writableCredentialProfile(path)) return null;
		const hook = copyUpdateNoticeHook(directory, options);
		if (!hook || !writeUpdateState({ version: getPackageVersion() }, directory, options))
			return null;
		return hook;
	} catch {
		// ALLOWED-CATCH: an unavailable profile skips only the optional notice.
		return null;
	} finally {
		release?.();
	}
}

/**
 * Place the session-start update notice for these clients: the hook at its
 * stable path, the installed version beside it, and one SessionStart handler per
 * client. Never throws; a client whose hooks can't be written goes without.
 * @param clients - Coding clients this install connected
 * @param node - The Node executable their Pharaoh registration runs
 * @param options.home - Home directory (tests)
 * @param options.env - Environment for CLAUDE_CONFIG_DIR / CODEX_HOME (tests)
 * @param options.portable - Write Claude Code's Global handler as a portable entry
 * @param options.existingOnly - Preserve the reused native profile's directory and permissions
 */
export async function installUpdateNotice(
	clients: readonly ("claude-code" | "codex")[],
	node: string,
	{
		home = homedir(),
		env = process.env,
		scope,
		portable,
		existingOnly,
	}: {
		home?: string;
		env?: NodeJS.ProcessEnv;
		scope?: InstallScope;
		portable?: boolean;
		existingOnly?: boolean;
	} = {},
): Promise<void> {
	if (!clients.length) return;
	const directory = join(home, ".pharaoh");
	const hook = existingOnly
		? await withProtectedProfile(directory, () => prepareMarkedNotice(directory))
		: copyUpdateNoticeHook(directory);
	if (!hook) return;
	if (
		!existingOnly &&
		!(await recordInstalledVersion(getPackageVersion(), join(directory, "credentials.json")))
	)
		return;
	for (const client of clients) {
		try {
			syncUpdateNoticeHook(client, hook, { node, home, env, scope, portable });
		} catch {
			// Disabled or unreadable hook settings: this client has no notice, and nothing else changes.
		}
	}
}

/** Keep working credentials until a new device authorization has actually succeeded. */
export async function authenticateInstall(
	server: string,
	runtimeInstallations: readonly RuntimeEnrollmentIntent[],
	ui: InstallUi,
	{ read = readCredentialSnapshot, expected }: CachedSignIn = {},
): Promise<InstallAuthResult> {
	const existing = observeSignIn(read);
	expected ??= upgradeCandidate(existing, server);
	if (expected || (existing && sameOrigin(existing.creds.sse_url, server))) {
		const current = await loadStartupSignIn(server, undefined, true, { read, expected });
		if (current?.ok) {
			// Which repos have memory is checked in the background at the next session start.
			return { credentials: current.creds, reused: true };
		}
		if (current && current.action !== "reauth") {
			throw new Error(
				"Sign-in could not be refreshed. Try again; your saved credentials were kept.",
			);
		}
	}

	const device = await requestDeviceCode(server, runtimeInstallations);
	printActivationPrompt(device, ui.activation);
	const token = await pollForToken(server, device.device_code, device.interval);
	// Validate the server binding before replacing credentials.
	const sseUrl = resolveSseUrl(token.sse_url, server);
	const credentials = tokenToCredentials(token, sseUrl, server);
	const offered = Array.isArray(token.runtime_approvals) ? token.runtime_approvals : [];
	const runtimeApprovals = runtimeInstallations.flatMap((intent) => {
		const approval = offered.find(
			(offer) =>
				offer?.client === intent.client &&
				offer.installationId === intent.installationId &&
				offer.generation === intent.generation &&
				offer.policyVersion === intent.policyVersion,
		);
		return approval ? [approval] : [];
	});
	if (runtimeApprovals.length) credentials.runtime_session = randomUUID();
	// A device ticket stays in this process. Only the ordinary OAuth record goes to disk.
	return {
		credentials: await publishAuthorizedCredentials(credentials),
		runtimeApprovals,
	};
}

interface InstallDependencies {
	discover: () => ClientTarget[];
	migrations: typeof legacyMigrations;
	authenticate: typeof authenticateInstall;
	/** Prepare the runtime; `onInstall` fires only when a version has to be installed. */
	runtime: (
		onInstall: (version: string) => void,
		onDiagnostic: (message: string) => void,
		signal: AbortSignal,
		protectedParent?: string,
	) => Promise<LaunchConfig>;
	/** A transient progress line naming the current step. */
	progress: () => InstallUi["progress"];
	/** Puts the runtime behind the stable launcher; null keeps the exact-version launch (Windows). */
	launcher: (launch: LaunchConfig) => Promise<string | null>;
	configure: typeof configureClients;
	/** Whether Claude Desktop is open and this install doesn't run inside it. */
	canRestartDesktop: () => boolean;
	/** Quit Claude Desktop, register `launch`, reopen it; null when it didn't quit or `signal` ended the wait. */
	restartDesktop: (
		target: ClientTarget,
		launch: LaunchConfig,
		flags: { migrateLegacy: boolean; signal: AbortSignal },
	) => Promise<ClientOutcome | null>;
	/** A signal Enter aborts until `stop`, the person's way out of a wait; `onListen` fires once Enter counts. */
	skipOnEnter: (onListen: () => void) => { signal: AbortSignal; stop(): void };
	ask: (question: string) => Promise<boolean | null>;
	askPath: (question: string) => Promise<string | null>;
	resolveRoot: (path: string) => string | null;
	preflightScope: (targets: readonly ClientTarget[], scope: InstallScope) => ClientOutcome[];
	/** Pick one of `options` from a menu: its 0-based index, -1 for none, null on ended input. */
	choose: (
		title: string,
		options: readonly string[],
		details?: readonly string[],
	) => Promise<number | null>;
	startAgent: (agent: AgentLaunch) => Promise<boolean>;
	write: (...lines: string[]) => void;
	latest: typeof fetchLatestVersion;
	updateNotice: typeof installUpdateNotice;
	nativeFeedHooks: typeof syncNativeFeedHooks;
	/** Pharaoh-marked hooks that can't run: their Node or script is gone. */
	deadHooks: typeof deadPharaohHooks;
	/** How many Pharaoh-marked hooks are another machine's, guarded so they do nothing here. */
	foreignHooks: typeof guardedPharaohHooks;
	/** How fast the Node that runs the feed hook starts. */
	probeHookNode: typeof probeHookNode;
	bootstrapFeed: typeof bootstrapLegacyFeedSignIn;
	/** The sign-in saved on this computer, if any. */
	savedCredentials: CredentialReader;
	localAnalyzer: typeof installedLocalAnalyzer;
	freshRuntimeClients: typeof freshRuntimeClients;
	verifiedRuntimeClients: typeof verifiedCodingClients;
	runtimeIntent: typeof automaticRuntimeIntent;
	enableRuntime: typeof enableInstalledRuntime;
	attachRuntime: typeof attachInstalledRuntime;
	disableRuntime: typeof disableRuntime;
	enableRuntimeFromTerminal: typeof enableRuntimeFromTerminal;
}

/** Install hooks only for coding clients whose enabled registration was verified. */
export interface InstallOptions {
	/** Only the explicit install command can refresh a kept Claude registration's bundle. */
	explicitInstall?: boolean;
	/** Use the terminal installer presentation. */
	branded?: boolean;
	server: string;
	/** Literal --server option tokens; absent retains the existing programmatic default. */
	serverArgv?: string[];
	migrateLegacy?: boolean;
	skipRuntime?: boolean;
	/** Selected activation kind; omitted presents the picker in a terminal. */
	scope?: InstallScope["kind"];
	/** Local checkout path; omitted resolves the current working directory. */
	path?: string;
	/** Working directory override for isolated installer fixtures. */
	cwd?: string;
	/** Check hook and plugin overlaps before any setup side effects. */
	preflightScope?: (
		scope: InstallScope,
		targets: readonly ClientTarget[],
	) => string[] | Promise<string[]>;
	/** Ask questions and offer to start an agent (default: canStartAgent()). */
	interactive?: boolean;
	/**
	 * Optional client setup. Lines passed to `note` show in the summary, after the client list.
	 * `portable` says this machine's hook entry is in place, so Claude Code's Global hooks
	 * can name it instead of this machine's paths.
	 */
	afterConfigure?: (
		credentials: Credentials,
		clients: string[],
		note: ((...lines: string[]) => void) & { detail?: (...lines: string[]) => void },
		scope: InstallScope,
		portable: boolean,
		codexLaunch?: CodexMemoryLaunch,
	) => Promise<void>;
	/** Optional, separately consented guidance for a managed Global pilot connection. */
	offerNativeDelegation?: (
		client: "codex" | "claude-code",
		version: string,
		eligible: () => boolean,
	) => Promise<string | null>;
	/** Isolated process/filesystem fixtures use the same orchestration without real user writes. */
	dependencies?: Partial<InstallDependencies>;
}

/** What an install connects: where it activates, and the clients it targets. */
interface InstallPlan {
	ui: InstallUi;
	options: InstallOptions;
	dependencies: InstallDependencies;
	/** Ask questions (a terminal on both sides, unless the caller said otherwise). */
	interactive: boolean;
	scope: InstallScope;
	targets: ClientTarget[];
	/** The targets that are neither unavailable nor ambiguous. */
	activeTargets: ClientTarget[];
}

/** An install that has signed in and configured its clients. */
interface ConnectedInstall extends InstallPlan {
	credentials: Credentials;
	runtimeApprovals?: RuntimeDeviceApproval[];
	/** The saved sign-in was still good, so this run updates an existing setup. */
	reused?: true;
	runtimeInstallations: RuntimeEnrollmentIntent[];
	/** The prepared runtime's own launch. */
	launch: LaunchConfig;
	/** The stable launcher in front of it; null keeps the exact-version launch (Windows). */
	launcher: string | null;
	/** The launch every registration and hook names. */
	configuredLaunch: LaunchConfig;
	outcomes: ClientOutcome[];
	/** Stdio coding clients (Claude Code / Codex) this install configured or found configured. */
	codingClients: Array<"claude-code" | "codex">;
	/** Claude Code's Global hooks name this machine's hook entry, not its paths (portableHooks). */
	portable: boolean;
	/** Lines the summary prints after the client list. */
	notes: string[];
}

/**
 * Discover the supported clients (none: stop before anything else), prepare the pinned
 * runtime, configure every client independently, then sign in. A failed runtime never reaches
 * a configuration writer, and an install that stops early stops the runtime's preparation too.
 * Partial successes are retained: a sign-in that never finishes leaves each registration working.
 * @returns A shell exit status; does not terminate the caller or mark onboarding complete.
 */
export async function runInstall(options: InstallOptions): Promise<number> {
	const dependencies = installDependencies(options);
	const write = dependencies.write;
	const ui = createInstallUi(Boolean(options.branded), dependencies);
	// Whichever way runInstall leaves, nothing it started keeps the process alive: an
	// unfinished runtime preparation stops (a finished one ignores this).
	const preparation = new AbortController();
	try {
		const plan = await planInstall(options, dependencies, ui);
		if (typeof plan === "number") return plan;
		return await install(plan, preparation.signal);
	} catch (error) {
		ui.progress.stop();
		// Never print native process errors: npm output/configuration may contain registry secrets.
		if (error instanceof RuntimeSetupError) write(`Pharaoh: ${error.message}`);
		write(`Pharaoh: installation could not finish. Retry ${INSTALL_COMMAND}.`);
		return 1;
	} finally {
		preparation.abort();
	}
}

/** The installer's dependencies: the real ones, with the caller's fixtures over them. */
function installDependencies(options: InstallOptions): InstallDependencies {
	return {
		discover: discoverClients,
		migrations: legacyMigrations,
		authenticate: authenticateInstall,
		runtime: (onInstall, onDiagnostic, signal, protectedParent) =>
			ensureRuntime({ onDiagnostic, onInstall, signal, protectedParent }),
		progress: () =>
			options.branded && canDrawInstall()
				? showProgress()
				: { visible: false, step() {}, stop() {} },
		launcher: (launch) => adoptLauncher(launch),
		configure: configureClients,
		canRestartDesktop: () => desktopRestartable(),
		restartDesktop: (target, launch, flags) => restartDesktop(target, launch, flags),
		skipOnEnter: (onListen) => abortOnEnter(DESKTOP_SKIP_AFTER_MS, onListen),
		ask: (question) => askYesNo(question),
		askPath: askInstallPath,
		resolveRoot: gitWorktreeRoot,
		preflightScope: (targets, scope) => preflightInstallScope(targets, { scope }),
		choose: (title, labels, details) =>
			pickOption(
				title,
				labels,
				process.stdin,
				process.stderr,
				details,
				!options.branded || !canDrawInstall(),
			),
		startAgent,
		write: printLines,
		latest: fetchLatestVersion,
		updateNotice: installUpdateNotice,
		nativeFeedHooks: syncNativeFeedHooks,
		deadHooks: deadPharaohHooks,
		foreignHooks: guardedPharaohHooks,
		probeHookNode,
		bootstrapFeed: bootstrapLegacyFeedSignIn,
		savedCredentials: readCredentialSnapshot,
		localAnalyzer: installedLocalAnalyzer,
		freshRuntimeClients,
		verifiedRuntimeClients: verifiedCodingClients,
		runtimeIntent: automaticRuntimeIntent,
		enableRuntime: enableInstalledRuntime,
		attachRuntime: attachInstalledRuntime,
		disableRuntime,
		enableRuntimeFromTerminal,
		...options.dependencies,
	};
}

/**
 * Where the install activates and which clients it targets, or the exit status
 * when it stops first: no client to connect (1), a cancelled scope picker (0),
 * overlapping hook or plugin settings (1), or no available client (1).
 */
async function planInstall(
	options: InstallOptions,
	dependencies: InstallDependencies,
	ui: InstallUi,
): Promise<InstallPlan | number> {
	const write = dependencies.write;
	// Nothing here to connect (an agent's cloud sandbox, say): stop before sign-in and before
	// any download, and say so in words the agent relays (VISION.md § Setup ends).
	const discovered = dependencies.discover();
	if (!discovered.length) {
		write(...noAgentHere(options.server));
		return 1;
	}
	const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);
	const scope = await resolveInstallScope({
		kind: options.scope,
		path: options.path,
		cwd: options.cwd,
		interactive,
		choose: (title, labels) => dependencies.choose(ui.question(title), labels),
		askPath: dependencies.askPath,
		resolveRoot: dependencies.resolveRoot,
		write,
	});
	if (!scope) return 0;
	const targets = scopeInstallTargets(discovered, scope);
	// Unsupported clients are reported by configure, but cannot overlap an installation
	// that will not activate them. Do not let their unrelated settings block this scope.
	const activeTargets = targets.filter(
		(target) => !target.unavailableReason && !target.ambiguousReason,
	);
	const plan: InstallPlan = {
		ui,
		options,
		dependencies,
		interactive,
		scope,
		targets,
		activeTargets,
	};
	if (await reportConflicts(plan)) return 1;
	if (targets.every((target) => target.unavailableReason || target.ambiguousReason)) {
		for (const target of targets)
			write(
				`${CLIENT_LABELS[target.client]}: ${target.unavailableReason ?? target.ambiguousReason}`,
			);
		return 1;
	}
	return plan;
}

/** Whether hook or plugin settings overlap this scope's installation; each overlap is written. */
async function reportConflicts({
	options,
	dependencies,
	scope,
	activeTargets,
}: InstallPlan): Promise<boolean> {
	const write = dependencies.write;
	const conflicts = dependencies.preflightScope(activeTargets, scope);
	const extraConflicts = (await options.preflightScope?.(scope, activeTargets)) ?? [];
	if (!conflicts.length && !extraConflicts.length) return false;
	for (const conflict of conflicts)
		write(
			`${CLIENT_LABELS[conflict.client]}: ${conflict.detail}`,
			...(conflict.recovery ? [conflict.recovery] : []),
		);
	write(...extraConflicts);
	return true;
}

/**
 * Configure every client, sign in, set up hooks and analytics, then write the summary and the
 * next step. Registrations come first and need no sign-in: a stdio launch serves sign-in itself
 * and Cursor runs its own OAuth, so a sign-in that never finishes still leaves each client working.
 */
async function install(plan: InstallPlan, signal: AbortSignal): Promise<number> {
	const { options, dependencies, scope, targets, ui } = plan;
	// Keep the first oversized sign-in as the identity to verify, even if setup outlives it.
	const read = dependencies.savedCredentials;
	const initial = observeSignIn(read);
	const cached: CachedSignIn = { read, expected: upgradeCandidate(initial, options.server) };
	// The runtime and the newest version start now; the install waits only for what's left.
	const runtime = startRuntime(
		dependencies,
		ui,
		signal,
		markedProfileDirectory(initial?.creds ?? null),
	);
	const latestVersion = dependencies.latest();
	if (options.skipRuntime && !(await disableRuntimeAnalytics(dependencies))) return 1;
	const migrateLegacy = await legacyMigrationConsent(plan);
	// Read before any registration is written: only a client with none yet is fresh.
	const runtimeInstallations = runtimeEnrollments(plan);
	const launch = await preparedRuntime(plan, ui, runtime);
	// Registrations and hooks name the launcher, so a later update changes no client setting.
	const launcher = await dependencies.launcher(launch);
	const configuredLaunch = launchFor(plan, launch, launcher);
	let refreshClaude: ((credentials: Credentials) => Promise<void>) | undefined;
	const onPreservedClaudeMemory = (recheck: () => void, home: string) => {
		refreshClaude = (credentials) =>
			refreshInstalledClaudeMemory(credentials, {
				home,
				node: configuredLaunch.command,
				packageRoot: new URL("../", pathToFileURL(launch.args[0])),
				selectVersion,
				stagedReleaseVerified,
				verifyRelease: (version, digest) =>
					verifyMemoryRelease({ home, version, entry: launch.args[0], signal }, digest),
				recheck,
			});
	};
	const register = async () =>
		(await reportConflicts(plan))
			? null
			: dependencies.configure(targets, configuredLaunch, {
					migrateLegacy,
					scope,
					nativeFeed: true,
					remoteMcpUrl: remoteMcpUrl(options.server),
					...(options.explicitInstall &&
						scope.kind === "global" &&
						launcher && {
							onPreservedClaudeMemory,
						}),
				});
	// Registrations come before sign-in only for Pharaoh's own server, with no other origin's
	// sign-in saved: a registration naming another server beside saved credentials would send
	// their refresh token there if this sign-in failed.
	const saved = observeSignIn(read);
	cached.expected ??= upgradeCandidate(saved, options.server);
	const early =
		options.server === DEFAULT_SERVER &&
		(!saved || sameOrigin(saved.creds.sse_url, options.server));
	let outcomes = early ? await register() : [];
	if (!outcomes) return 1;
	ui.progress.stop();
	// Runtime diagnostics are permanent. Print them before starting the replaceable approval block.
	if (runtimeInstallations.length) {
		ui.notice(
			"Eligible new managed clients send runtime usage metadata by default. No prompt or instruction text is sent.",
			`To turn it off, run ${INSTALL_COMMAND} --skip-runtime.`,
			"https://pharaoh.so/docs/use-pharaoh/what-we-measure#optional-runtime-analytics",
		);
	}
	const signedIn = await signIn(plan, outcomes, runtimeInstallations, cached);
	if (!signedIn) return 1;
	const { credentials, runtimeApprovals, reused } = signedIn;
	if (options.branded || dependencies.authenticate === authenticateInstall)
		ui.signedIn(credentials);
	// The hooks and instruction line need the sign-in.
	ui.progress = dependencies.progress();
	ui.progress.step(`Connecting ${listClients(targets)}`);
	if (!early) {
		outcomes = await register();
		if (!outcomes) return 1;
	}
	const desktopRestarted = await restartOpenDesktop(
		plan,
		ui,
		outcomes,
		configuredLaunch,
		migrateLegacy,
	);
	const codingClients = codingClientsOf(outcomes);
	const portable = portableHooks(plan, launcher, configuredLaunch.command, codingClients);
	const protectedParent = reused ? markedProfileDirectory(credentials) : undefined;
	const extras = await withProtectedProfile(protectedParent, () =>
		runAfterConfigure(
			plan,
			credentials,
			codingClients,
			portable.ready,
			launch,
			configuredLaunch,
			launcher,
			refreshClaude,
		),
	);
	const run: ConnectedInstall = {
		...plan,
		ui,
		credentials,
		runtimeApprovals,
		reused,
		runtimeInstallations,
		launch,
		launcher,
		configuredLaunch,
		outcomes,
		codingClients,
		portable: portable.ready,
		notes: portable.note ? [portable.note, ...extras.notes] : extras.notes,
	};
	await installHooks(run);
	// Existing setup decides Claude tool permissions before runtime hooks can create settings.json.
	// Both clients publish through the same private runtime lock.
	for (const { client } of runtimeInstallations) await activateRuntimeAnalytics(run, client);
	await attachRuntimeAnalytics(run);
	reportDeadHooks(run);
	reportSlowHookNode(run);
	const held = launcher && heldVersionNote(dirname(launcher));
	if (held) run.notes.push(held);

	ui.progress.stop();
	const connected = writeSummary(run);
	await askRuntimeAnalytics(run);
	const latest = await latestVersion;
	if (latest && isNewerVersion(latest, getPackageVersion())) {
		ui.detail(`Pharaoh ${latest} is available: ${UPGRADE_COMMAND}`);
	}
	const status =
		extras.extrasFailed ||
		outcomes.some((outcome) => outcome.status === "failed" || outcome.status === "ambiguous")
			? 1
			: 0;
	await nextStep(run, connected, desktopRestarted);
	ui.flush();
	return status;
}

/**
 * Start preparing the runtime. Until the questions before setup are done, its progress
 * and notes are held back so they stay clean.
 */
function startRuntime(
	dependencies: InstallDependencies,
	ui: InstallUi,
	signal: AbortSignal,
	protectedParent?: string,
): Promise<LaunchConfig> {
	const write = dependencies.write;
	const runtime = dependencies.runtime(
		(version) => {
			ui.installing = version;
			if (ui.asked) ui.progress.step(`Installing Pharaoh ${version}`);
		},
		(message) => {
			if (ui.asked) {
				write(message);
			} else ui.held.push(message);
		},
		signal,
		protectedParent,
	);
	// Awaited once the questions are done; a failure before then must not go unhandled.
	runtime.then(
		() => {
			ui.runtimeReady = true;
		},
		() => {},
	);
	return runtime;
}

/**
 * Sign in once the registrations are written. When it doesn't finish (the code expired, it
 * was refused, the network failed), say so, what is connected anyway, and that running the
 * install again adds the rest. Native errors are never printed.
 * @returns The sign-in, or null when it didn't finish.
 */
async function signIn(
	{ options, dependencies, ui }: InstallPlan,
	outcomes: ClientOutcome[],
	runtimeInstallations: RuntimeEnrollmentIntent[],
	cached: CachedSignIn,
): Promise<InstallAuthResult | null> {
	try {
		return await dependencies.authenticate(options.server, runtimeInstallations, ui, cached);
	} catch (error) {
		const write = dependencies.write;
		write(
			`Pharaoh: ${error instanceof DeviceCodeExpiredError ? "sign-in timed out before it was approved" : "sign-in could not finish"}. Run the same command again: ${INSTALL_COMMAND}`,
		);
		const connected = outcomes.filter((outcome) => CONNECTED.has(outcome.status));
		if (connected.length)
			write(`✓ Connected to ${listClients(connected)}. Pharaoh asks you to sign in on first use.`);
		for (const outcome of outcomes) writeOutcome(outcome, write);
		// Its connection is no longer new on the next run, so default enrollment won't apply there.
		for (const { client } of runtimeInstallations)
			if (outcomes.some((outcome) => outcome.client === client && outcome.created))
				write(
					`${CLIENT_LABELS[client]}: runtime analytics not enabled: the sign-in didn't finish. Run --runtime-enable --client ${client} to turn it on.`,
				);
		if (connected.length) write("Running it again signs you in here and adds the hooks.");
		return null;
	}
}

/** --skip-runtime: turn runtime analytics off for every client. False when a choice could not be saved. */
async function disableRuntimeAnalytics(dependencies: InstallDependencies): Promise<boolean> {
	const stopped = await Promise.allSettled(
		RUNTIME_CLIENTS.map(async (client) => dependencies.disableRuntime(client)),
	);
	const results = stopped.map((result) =>
		result.status === "fulfilled" ? result.value : "not_saved",
	);
	for (const [index, client] of RUNTIME_CLIENTS.entries())
		dependencies.write(describeRuntimeDisable(client, results[index]));
	return !results.includes("not_saved");
}

/** Whether to move existing pinned NPX connections to the managed runtime: --migrate-legacy, or asked. */
async function legacyMigrationConsent({
	ui,
	options,
	dependencies,
	interactive,
	targets,
}: InstallPlan): Promise<boolean> {
	const write = dependencies.write;
	const migrations = dependencies.migrations(targets);
	let migrateLegacy = options.migrateLegacy === true;
	if (!migrations.length || migrateLegacy) return migrateLegacy;
	const pins = [
		"Existing pinned NPX connections:",
		...migrations.map(
			(item) =>
				`  ${CLIENT_LABELS[item.client]}: ${item.launch.command} ${item.launch.args.join(" ")}`,
		),
	];
	if (interactive)
		migrateLegacy =
			(await ui.ask("Move these connections to Pharaoh's managed runtime? [Y/n] ", pins)) === true;
	else write(...pins);
	if (!migrateLegacy) {
		write(`Kept those pins. To migrate them: ${INSTALL_COMMAND} --migrate-legacy`);
	}
	return migrateLegacy;
}

/** The new managed clients that send runtime usage metadata by default, said once before sign-in. */
function runtimeEnrollments({
	options,
	dependencies,
	scope,
	targets,
}: InstallPlan): RuntimeEnrollmentIntent[] {
	let runtimeInstallations: RuntimeEnrollmentIntent[] = [];
	if (!options.skipRuntime && options.server === DEFAULT_SERVER) {
		try {
			runtimeInstallations = dependencies
				.freshRuntimeClients(targets, { scope })
				.flatMap((client) => {
					const intent = dependencies.runtimeIntent(client, { scope });
					return intent ? [intent] : [];
				});
		} catch {
			// Unavailable runtime metadata cannot prevent sign-in or setup.
		}
	}
	return runtimeInstallations;
}

/** Once the questions are done: the held notes, the progress line, and the prepared runtime. */
async function preparedRuntime(
	{ dependencies, targets }: InstallPlan,
	ui: InstallUi,
	runtime: Promise<LaunchConfig>,
): Promise<LaunchConfig> {
	ui.asked = true;
	if (ui.held.length) dependencies.write(...ui.held);
	// What's left shows as one line naming the step, erased before the summary.
	ui.progress = dependencies.progress();
	if (ui.installing && !ui.runtimeReady) ui.progress.step(`Installing Pharaoh ${ui.installing}`);
	const launch = await runtime;
	ui.progress.step(`Connecting ${listClients(targets)}`);
	return launch;
}

/** The launch registrations name: the launcher (or the runtime), the server and a Local scope's root. */
function launchFor(
	{ options, scope }: InstallPlan,
	launch: LaunchConfig,
	launcher: string | null,
): LaunchConfig {
	const runLaunch = launcher ? { command: launch.command, args: [launcher] } : launch;
	const serverArgv =
		options.serverArgv ?? (options.server === DEFAULT_SERVER ? [] : ["--server", options.server]);
	const serverLaunch = { ...runLaunch, args: [...runLaunch.args, ...serverArgv] };
	return scope.kind === "local"
		? {
				...serverLaunch,
				args: [...serverLaunch.args, "--install-scope", "local", "--install-root", scope.root],
			}
		: serverLaunch;
}

/**
 * An open Desktop saves its earlier settings over the change; restarted, it
 * keeps this one. Asks, then quits, registers and reopens it.
 * @returns Whether Desktop restarted onto the new registration.
 */
async function restartOpenDesktop(
	{ dependencies, interactive, targets }: InstallPlan,
	ui: InstallUi,
	outcomes: ClientOutcome[],
	configuredLaunch: LaunchConfig,
	migrateLegacy: boolean,
): Promise<boolean> {
	const opened = outcomes.findIndex((outcome) => outcome.desktopOpen);
	const desktopTarget = targets.find((target) => target.client === "claude-desktop");
	if (opened < 0 || !desktopTarget || !interactive || !dependencies.canRestartDesktop())
		return false;
	ui.progress.stop();
	let desktopRestarted = false;
	if (
		await ui.ask(
			"Claude Desktop is open and saves its earlier settings over this change. Restart it now? [Y/n] ",
			[],
		)
	) {
		ui.progress.step("Restarting Claude Desktop");
		// Desktop may ask to confirm, and a "no" there can't be seen from here: Enter ends the
		// wait, once a quit it doesn't question would have finished.
		const skip = dependencies.skipOnEnter(() => {
			const waiting = "Waiting for Claude Desktop to quit";
			// Where the line doesn't draw (TERM=dumb, stderr piped), Enter still works: say so once.
			if (ui.progress.visible) ui.progress.step(`Enter skips · ${waiting}`);
			else dependencies.write(`${waiting}. Press Enter to skip.`);
		});
		try {
			// Desktop may write a legacy pin back as it quits; the consent to migrate it holds.
			const restarted = await dependencies.restartDesktop(desktopTarget, configuredLaunch, {
				migrateLegacy,
				signal: skip.signal,
			});
			if (restarted) outcomes[opened] = restarted;
			desktopRestarted = restarted !== null;
		} finally {
			skip.stop();
		}
	}
	// The rest of the setup, under the line it had before the question.
	ui.progress.step(`Connecting ${listClients(targets)}`);
	return desktopRestarted;
}

/** The coding clients (stdio proxy + hooks) whose registration is configured. */
function codingClientsOf(outcomes: ClientOutcome[]): Array<"claude-code" | "codex"> {
	return outcomes.flatMap((outcome) => {
		if (outcome.client !== "claude-code" && outcome.client !== "codex") return [];
		if (outcome.status !== "configured" && outcome.status !== "already-configured") return [];
		return [outcome.client];
	});
}

/** The families a portable hook command names: this machine's entry must run every one. */
const PORTABLE_FAMILIES = ["local-worktree", "memory", "native-feed", "update-notice"];

/**
 * Whether Claude Code's Global hooks can name "$HOME/.pharaoh/bin/pharaoh-hook" instead of
 * this machine's Node and paths, so settings synced between machines run on each. Writes
 * this machine's entry beside the adopted launcher, then keeps portable hooks only when the
 * entry's probe lists every family; otherwise the absolute commands stay, said in one line.
 * @returns Whether to write portable hooks, and the summary line when the entry failed
 */
function portableHooks(
	{ scope }: InstallPlan,
	launcher: string | null,
	node: string,
	codingClients: ClientId[],
): { ready: boolean; note?: string } {
	if (!launcher || scope.kind !== "global" || !codingClients.includes("claude-code"))
		return { ready: false };
	let entry: string | undefined;
	try {
		// The entry goes in the home the launcher's runtimes live in: <home>/.pharaoh/runtimes/mcp.
		const pharaoh = dirname(dirname(dirname(launcher)));
		if (
			basename(pharaoh) !== ".pharaoh" ||
			join(pharaoh, "runtimes", "mcp", LAUNCHER_NAME) !== launcher
		)
			throw new Error("The launcher is outside Pharaoh's home.");
		const home = dirname(pharaoh);
		entry = writePortableHookShim({ home, node, launcher });
		const probe = spawnSync(entry, ["probe"], {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const { hooks } = JSON.parse(probe.stdout);
		if (PORTABLE_FAMILIES.every((family) => hooks.includes(family))) {
			// A computer with the same home path shares these entries and runs none until it installs.
			const replaced = ownAbsolutePharaohHooks("claude-code", { home });
			return replaced
				? {
						ready: true,
						note: "Pharaoh: Claude Code's hooks now run ~/.pharaoh/bin/pharaoh-hook. Every computer that shares these settings needs `npx @pharaoh-so/mcp@latest install` once.",
					}
				: { ready: true };
		}
	} catch {
		// ALLOWED-CATCH: without a working entry, Claude Code keeps this machine's absolute commands.
	}
	// The startup repair goes portable only when the entry is in place, so drop one that failed.
	if (entry) rmSync(entry, { force: true });
	return {
		ready: false,
		note: "Pharaoh: ~/.pharaoh/bin/pharaoh-hook could not be set up, so Claude Code's hooks keep this machine's paths.",
	};
}

/**
 * One note when the Node that runs Claude Code's feed hook starts too slowly for its 150 ms,
 * so parallel-agent notices would be skipped without a word. Only while those notices are on.
 */
function reportSlowHookNode({
	dependencies,
	outcomes,
	codingClients,
	notes,
	scope,
	configuredLaunch,
}: ConnectedInstall) {
	const feed = outcomes.find((outcome) => outcome.client === "claude-code")?.nativeFeed;
	if (!feed || !codingClients.includes("claude-code")) return;
	const where = { home: feed.home, settingsPath: feed.settingsPath };
	if (nativeFeedDependencyState("claude-code", where) !== "on") return;
	// Only the Node this install wrote into its hooks (or hook entry), read back from hooks it
	// wrote: a cloned repo's Local settings can carry a feed hook naming any binary.
	const node = nativeFeedHookNode("claude-code", { ...where, scope });
	if (node !== configuredLaunch.command) return;
	const note = slowHookNodeNote(node, dependencies.probeHookNode(node), INSTALL_COMMAND);
	if (note) notes.push(note);
}

/** The caller's optional client setup: its notes, and whether it failed (a nonzero exit). */
async function runAfterConfigure(
	{ options, scope, dependencies, ui }: InstallPlan,
	credentials: Credentials,
	codingClients: ClientId[],
	portable: boolean,
	launch: LaunchConfig,
	runningLaunch: LaunchConfig,
	launcher: string | null,
	refreshClaude?: (credentials: Credentials) => Promise<void>,
): Promise<{ notes: string[]; extrasFailed: boolean }> {
	const notes: string[] = [];
	try {
		const codexLaunch: CodexMemoryLaunch | undefined =
			launcher && scope.kind === "global" && codingClients.includes("codex")
				? {
						node: runningLaunch.command,
						launcher,
						entry: launch.args[0],
						selectVersion,
						stagedReleaseVerified,
						registered: (minimumVersion) =>
							dependencies
								.verifiedRuntimeClients({
									scope,
									runningLaunch,
									requireWorktreeHooks: true,
									requiredProxy: { server: options.server, minimumVersion },
								})
								.includes("codex"),
					}
				: undefined;
		await options.afterConfigure?.(
			credentials,
			codingClients,
			Object.assign(
				(...lines: string[]) => {
					notes.push(...lines);
				},
				{ detail: ui.detail },
			),
			scope,
			portable,
			...(codexLaunch ? [codexLaunch] : []),
		);
		await refreshClaude?.(credentials);
		return { notes, extrasFailed: false };
	} catch {
		notes.push(`Pharaoh: optional client setup could not finish. Retry ${INSTALL_COMMAND}.`);
		return { notes, extrasFailed: true };
	}
}

/**
 * The update notice, saved-worktree hooks and native feed hooks of the
 * connected coding clients, then the optional pilot delegation guidance.
 */
async function installHooks(run: ConnectedInstall): Promise<void> {
	const { options, dependencies, scope, configuredLaunch, codingClients } = run;
	const managedProxyRoot = dirname(dirname(run.launch.args[0]));
	// Looked up first: on Windows it also sets up the private-path check every hook settings write needs.
	const analyzer =
		options.server === DEFAULT_SERVER ? dependencies.localAnalyzer(managedProxyRoot) : undefined;
	if (options.server === DEFAULT_SERVER)
		await dependencies.updateNotice(codingClients, configuredLaunch.command, {
			scope,
			portable: run.portable,
			...(run.reused && markedProfileDirectory(run.credentials) ? { existingOnly: true } : {}),
		});
	if (analyzer) syncWorktreeHooks(run, managedProxyRoot);
	// The feed is independent of analyzer, memory, and runtime-analytics enrollment.
	if (process.platform === "win32" && codingClients.length) dependencies.write(WINDOWS_UNAVAILABLE);
	const delegationTargets = await installFeedHooks(run, managedProxyRoot);
	if (options.offerNativeDelegation) await offerDelegation(run, delegationTargets);
}

/** Why a client got no hooks and what to do: for paths Windows refused, the change its check needs. */
function hookFailure(label: string, refused: string[]): string {
	return refused.length
		? `${label} hooks are off: ${refused.join(" and ")} may be open to other Windows accounts. In Properties > Security > Advanced, make yourself the owner. Keep yourself, SYSTEM and Administrators, remove anyone else, then run ${INSTALL_COMMAND}.`
		: `${label}: saved-worktree hooks could not be configured. Hosted queries remain available. Run ${INSTALL_COMMAND} to try again.`;
}

/** Saved-worktree hooks for each verified coding client; a client whose hooks fail keeps hosted queries. */
function syncWorktreeHooks(run: ConnectedInstall, managedProxyRoot: string): void {
	const { options, dependencies, scope, launcher, configuredLaunch, codingClients } = run;
	const hookPath = launcher ?? join(managedProxyRoot, "runtime", "local-worktree-hook.mjs");
	const projectRoot =
		scope.kind === "local" ? scope.root : (gitWorktreeRoot(process.cwd()) ?? process.cwd());
	const verified = dependencies.verifiedRuntimeClients({
		scope,
		runningLaunch: configuredLaunch,
		rejectProjectOverrides: true,
		requireWorktreeHooks: true,
		projectRoot,
	});
	for (const client of verified) {
		if (!codingClients.includes(client)) continue;
		try {
			syncLocalWorktreeHooks(client, hookPath, {
				node: configuredLaunch.command,
				viaLauncher: launcher !== null,
				scope,
				projectRoot,
				primaryCwd: process.cwd(),
				portable: run.portable,
				...(options.server !== DEFAULT_SERVER ? { server: options.server } : {}),
			});
		} catch {
			dependencies.write(
				hookFailure(CLIENT_LABELS[client], refusedHookSettings(client, { scope })),
			);
		}
	}
}

/**
 * Add to each Claude Code and Codex summary line the Pharaoh hooks that still can't run because
 * the Node or script they name is gone (Node moved, or the settings came from another
 * machine). The hook writers above already replaced the ones this install manages, so what
 * is left stays as it is and is named once, beside the client's registration outcome and
 * its recovery. Unmarked hooks are never counted. Another machine's hooks a portable install
 * kept behind a guard are counted once, with the step that finishes them.
 */
function reportDeadHooks({
	dependencies,
	scope,
	outcomes,
	codingClients,
	notes,
}: ConnectedInstall): void {
	const foreign = codingClients.includes("claude-code")
		? dependencies.foreignHooks("claude-code", { scope })
		: 0;
	if (foreign)
		notes.push(
			`${foreign === 1 ? "1 Pharaoh hook from another machine is" : `${foreign} Pharaoh hooks from another machine are`} inactive here; run ${INSTALL_COMMAND} on that machine to finish.`,
		);
	for (const [index, outcome] of outcomes.entries()) {
		if (outcome.client !== "claude-code" && outcome.client !== "codex") continue;
		const dead = dependencies.deadHooks(outcome.client, { scope });
		if (!dead.length) continue;
		const hooks = dead.length === 1 ? "1 Pharaoh hook" : `${dead.length} Pharaoh hooks`;
		const report = `${hooks} can't run: ${dead[0].missing} is missing.`;
		outcomes[index] = {
			...outcome,
			notices: outcome.notices && [...outcome.notices, { kind: "action", text: report }],
			detail: outcome.detail ? `${outcome.detail} ${report}` : report,
		};
	}
}

/** A coding client eligible for the pilot native delegation guidance. */
interface DelegationTarget {
	client: "codex" | "claude-code";
	version: string;
	/** Rechecked right before the offer. */
	eligible: () => boolean;
}

/**
 * Native feed hooks for each verified coding client with a feed registration.
 * A client whose hooks fail keeps hosted queries.
 * @returns The clients eligible for the pilot delegation guidance.
 */
async function installFeedHooks(
	run: ConnectedInstall,
	managedProxyRoot: string,
): Promise<DelegationTarget[]> {
	const { dependencies, scope, configuredLaunch, codingClients } = run;
	const feedClients = dependencies.verifiedRuntimeClients({
		scope,
		runningLaunch: configuredLaunch,
		rejectProjectOverrides: true,
	});
	const bootstrapped = new Set<string>();
	const delegationTargets: DelegationTarget[] = [];
	for (const outcome of run.outcomes) {
		const feed = outcome.nativeFeed;
		if (
			!feed ||
			(outcome.client !== "claude-code" && outcome.client !== "codex") ||
			!codingClients.includes(outcome.client) ||
			!feedClients.includes(outcome.client)
		)
			continue;
		try {
			const target = await installFeedHook(
				run,
				outcome.client,
				feed,
				managedProxyRoot,
				bootstrapped,
			);
			if (target) delegationTargets.push(target);
		} catch {
			dependencies.write(
				`${CLIENT_LABELS[outcome.client]}: native context hooks could not be configured. Hosted queries remain available.`,
			);
		}
	}
	return delegationTargets;
}

/**
 * One coding client's native feed hook, after carrying a reused sign-in into
 * its feed credentials. Throws when either can't be written.
 * @returns The client, when it's eligible for the pilot delegation guidance.
 */
async function installFeedHook(
	run: ConnectedInstall,
	client: "codex" | "claude-code",
	feed: NonNullable<ClientOutcome["nativeFeed"]>,
	managedProxyRoot: string,
	bootstrapped: Set<string>,
): Promise<DelegationTarget | undefined> {
	const { options, dependencies, scope, launcher, configuredLaunch } = run;
	const credentialsPath = join(feed.home, ".pharaoh", "credentials.json");
	if (run.reused && !run.credentials.native_feed_generation && !bootstrapped.has(credentialsPath)) {
		await dependencies.bootstrapFeed(run.credentials, options.server, credentialsPath);
		bootstrapped.add(credentialsPath);
	}
	const hookPath = launcher ?? join(managedProxyRoot, "runtime", "native-feed-hook.mjs");
	const hookOptions = {
		node: configuredLaunch.command,
		viaLauncher: launcher !== null,
		home: feed.home,
		settingsPath: feed.settingsPath,
		registration: feed.registration,
		serverArgv: feed.serverArgv,
		scope,
		// Claude Code's Global feed hooks name this machine's hook entry once it is in place.
		portable: run.portable,
	};
	dependencies.nativeFeedHooks(client, hookPath, hookOptions);
	if (!options.offerNativeDelegation || scope.kind !== "global") return undefined;
	const target = run.targets.find((target) => target.client === client && target.cli);
	const name = client === "codex" ? "codex-mcp-client" : "claude-code";
	if (
		!target?.version ||
		classifyFeedProfile(name, target.version, "PostToolUse")?.client !== client
	)
		return undefined;
	const eligible = () =>
		dependencies
			.verifiedRuntimeClients({
				scope,
				runningLaunch: configuredLaunch,
				requiredFeedRegistration: feed.registration,
				rejectProjectOverrides: true,
			})
			.includes(client) &&
		(client !== "codex" || codexHooksAllowed(target.path)) &&
		nativeFeedHooksReady(client, hookPath, hookOptions);
	return eligible() ? { client, version: target.version, eligible } : undefined;
}

/** Offer the pilot native delegation guidance to each client still eligible; its notes go in the summary. */
async function offerDelegation(
	{ options, notes }: ConnectedInstall,
	delegationTargets: DelegationTarget[],
): Promise<void> {
	if (delegationTargets.length === 0)
		notes.push("Pilot native delegation guidance requires an eligible managed Global CLI setup.");
	for (const { client, version, eligible } of delegationTargets) {
		try {
			if (!eligible()) continue;
			const note = await options.offerNativeDelegation?.(client, version, eligible);
			if (note) notes.push(note);
		} catch {
			// ALLOWED-CATCH: pilot consent cannot interrupt hosted or native feed setup.
			notes.push(`${CLIENT_LABELS[client]}: could not offer pilot native delegation guidance.`);
		}
	}
}

/** Whether a client's verified registration runs this proxy version against this server. */
function runtimeActivatable(
	{ options, dependencies, scope, configuredLaunch }: ConnectedInstall,
	client: "claude-code" | "codex",
): () => boolean {
	return () =>
		dependencies
			.verifiedRuntimeClients({
				scope,
				runningLaunch: configuredLaunch,
				requiredProxy: { minimumVersion: getPackageVersion(), server: options.server },
				rejectProjectOverrides: true,
			})
			.includes(client);
}

/** Enable runtime analytics for a client sign-in enrolled; a failure leaves its connection working. */
async function activateRuntimeAnalytics(
	run: ConnectedInstall,
	client: RuntimeEnrollmentIntent["client"],
): Promise<void> {
	const { options, dependencies, scope, credentials } = run;
	const label = CLIENT_LABELS[client];
	if (!run.outcomes.some((outcome) => outcome.client === client && outcome.created)) {
		dependencies.write(
			`${label}: runtime analytics skipped. Review the connection setup result below.`,
		);
		return;
	}
	const canActivate = runtimeActivatable(run, client);
	const approval = run.runtimeApprovals?.find((entry) => entry.client === client);
	// The reason names the step that stopped enrollment: no device sign-in ran,
	// the sign-in page returned no approval, or saving the enrollment failed.
	const enable = `Run --runtime-enable --client ${client}`;
	let failure = run.reused
		? `this install reused your saved sign-in, so it couldn't show the runtime notice. ${enable} to turn it on`
		: `the sign-in page didn't confirm the runtime notice. ${enable} to turn it on`;
	try {
		if (!canActivate()) {
			dependencies.write(
				`${label}: runtime analytics skipped. Review the client and project settings.`,
			);
			return;
		}
		if (approval && credentials.runtime_session) {
			failure = `Pharaoh couldn't save the enrollment. ${enable} to retry`;
			if (
				await dependencies.enableRuntime(
					options.server,
					approval,
					credentials.runtime_session,
					canActivate,
					{ scope },
				)
			)
				return;
		}
	} catch {
		// Analytics setup failures leave the working client connection available.
	}
	dependencies.write(`${label}: runtime analytics not enabled: ${failure}.`);
}

/** The installer's runtime analytics question; a yes enrolls, a no saves the off choice. */
const RUNTIME_QUESTION = "Report basic usage to Pharaoh? [Y/n] ";

/**
 * Ask once, in a terminal, whether existing connections report runtime analytics: they never saw
 * the device sign-in's notice. A no is saved like --skip-runtime, so it isn't asked again, and
 * nothing is sent before the answer. Nothing here changes the install's result.
 */
async function askRuntimeAnalytics(run: ConnectedInstall): Promise<void> {
	const { options, dependencies, scope } = run;
	if (!run.interactive || options.skipRuntime || options.server !== DEFAULT_SERVER) return;
	try {
		const intents = run.codingClients.flatMap((client) => {
			if (run.runtimeInstallations.some((intent) => intent.client === client)) return [];
			const intent = dependencies.runtimeIntent(client, { scope });
			return intent && runtimeActivatable(run, client)() ? [intent] : [];
		});
		if (!intents.length) return;
		const answer = await run.ui.ask(RUNTIME_QUESTION, [
			"Shares usage data like counts, model and app versions, and session IDs. No code, prompts, instruction text or file paths are sent. To skip, answer n or use --skip-runtime. https://pharaoh.so/docs/use-pharaoh/what-we-measure#optional-runtime-analytics",
		]);
		if (answer === null) return;
		for (const intent of intents) {
			if (answer)
				await dependencies.enableRuntimeFromTerminal(
					options.server,
					intent,
					runtimeActivatable(run, intent.client),
					{ scope },
				);
			else await dependencies.disableRuntime(intent.client);
		}
	} catch {
		// ALLOWED-CATCH: optional analytics never changes the install's result.
	}
}

/** Attach runtime analytics to the other managed coding clients; a failure is a note. */
async function attachRuntimeAnalytics(run: ConnectedInstall): Promise<void> {
	const { options, dependencies, scope } = run;
	if (options.skipRuntime || options.server !== DEFAULT_SERVER) return;
	for (const client of run.codingClients) {
		if (run.runtimeInstallations.some((intent) => intent.client === client)) continue;
		try {
			await dependencies.attachRuntime(client, runtimeActivatable(run, client), { scope });
		} catch {
			run.notes.push(
				`${CLIENT_LABELS[client]}: runtime analytics could not be attached. Check --runtime-status.`,
			);
		}
	}
}

/**
 * The summary: who's connected, a line per problem or needed action, the
 * notes, and the Codex hook trust when it's missing.
 * @returns The connected clients' outcomes.
 */
function writeSummary({
	ui,
	options,
	dependencies,
	codingClients,
	outcomes,
	notes,
	targets,
}: ConnectedInstall): ClientOutcome[] {
	const write = dependencies.write;
	const connected = outcomes.filter((outcome) => CONNECTED.has(outcome.status));
	if (connected.length) write(`✓ Connected to ${listClients(connected)}`);
	for (const outcome of outcomes) {
		if (options.branded && outcome.notices?.length && CONNECTED.has(outcome.status)) {
			for (const notice of outcome.notices) {
				if (notice.kind === "desktop-review") {
					ui.action("! Review Pharaoh in Claude Desktop.");
					ui.detail(notice.text);
				} else ui.action(`! ${CLIENT_LABELS[outcome.client]}: ${notice.text}`);
			}
			if (outcome.recovery) write(`  ${outcome.recovery}`);
		} else writeOutcome(outcome, write);
	}
	if (notes.length) write(...notes);
	const codex = targets.find((target) => target.client === "codex");
	if (
		codex &&
		connected.some((outcome) => outcome.client === "codex") &&
		codexHookUntrusted(dirname(codex.path))
	)
		write("! Codex: trust the Pharaoh hook in /hooks");
	// Registration alone skips project memory setup. The CLI supplies afterConfigure.
	if (options.afterConfigure && codingClients.length) ui.detail(...handoffGuidance());
	// Always print once for editors install does not auto-write (VS Code, Windsurf, …).
	ui.detail(`Other MCP clients: ${remoteMcpUrl(options.server)}`);
	return connected;
}

/** One client's summary lines: its problem or its detail, then its recovery. */
function writeOutcome(outcome: ClientOutcome, write: InstallDependencies["write"]): void {
	const label = CLIENT_LABELS[outcome.client];
	const problem = PROBLEMS[outcome.status];
	// "…registration was kept." only restates the status; other details explain it.
	const detail = outcome.detail && !/ was kept\.$/.test(outcome.detail) ? outcome.detail : "";
	if (problem) write(`✗ ${label}: ${problem}.${detail ? ` ${detail}` : ""}`);
	else if (detail) write(`! ${label}: ${detail}`);
	if (outcome.recovery) write(`  ${outcome.recovery}`);
}

/**
 * The summary's last line: nothing connected, a restart after an agent's
 * update, or the next step (offering to start a connected agent CLI).
 */
async function nextStep(
	{ options, dependencies, scope, targets, reused, ui }: ConnectedInstall,
	connected: ClientOutcome[],
	desktopRestarted: boolean,
): Promise<void> {
	const write = dependencies.write;
	if (!connected.length) {
		write(
			"No agent connected; your existing choices were kept.",
			`Shell queries: ${NPX_COMMAND} get_codebase_map --repo <name>`,
		);
		return;
	}
	// An agent that ran this update tells the person to restart; starting another agent is a first-setup step.
	if (reused && !(options.interactive ?? canStartAgent())) {
		if (options.branded)
			await chooseAgent(
				[],
				desktopNextStep(connected, desktopRestarted) ?? "rerun",
				false,
				dependencies,
				ui,
			);
		write(`Restart ${listClients(connected)} to use Pharaoh ${getPackageVersion()}.`);
		return;
	}
	const agents: AgentLaunch[] = targets.flatMap((target) =>
		target.cli && connected.some((outcome) => outcome.client === target.client)
			? [
					{
						client: target.client,
						command: target.cli,
						args: [SETUP_TOOL_PROMPT],
						...(scope.kind === "local" ? { cwd: scope.root } : {}),
					},
				]
			: [],
	);
	const agent = await chooseAgent(
		agents,
		desktopNextStep(connected, desktopRestarted),
		options.interactive ?? canStartAgent(),
		dependencies,
		ui,
	);
	if (agent && !(await dependencies.startAgent(agent))) {
		write(`Pharaoh: ${agent.command} could not start. Run: ${agentCommand(agent)}`);
	}
}

/** What to do in a connected Claude Desktop; a restarted one's outcome was written while it was closed, without desktopOpen. */
function desktopNextStep(
	connected: ClientOutcome[],
	desktopRestarted: boolean,
): "open" | "restart" | "rerun" | null {
	const desktop = connected.find((outcome) => outcome.client === "claude-desktop");
	if (!desktop) return null;
	if (desktop.desktopOpen) return "rerun";
	return desktop.status === "configured" && !desktopRestarted ? "restart" : "open";
}
