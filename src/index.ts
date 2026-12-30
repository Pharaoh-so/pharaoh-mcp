#!/usr/bin/env node
/**
 * @pharaoh-so/mcp — Stdio-to-SSE proxy for headless MCP environments.
 *
 * Presents as an MCP server on stdio (for Claude Code) and relays messages
 * to a remote Pharaoh SSE server. Authenticates via RFC 8628 device flow
 * so the user can authorize on any device with a browser.
 *
 * Two modes determined by whether stdin is a TTY:
 * - Interactive (TTY): authenticate, print setup instructions, exit.
 * - Proxy (pipe):      bridge stdio ↔ SSE. No valid creds? Run in auth-required
 *                      mode until device flow completes, then swap to SSE in
 *                      place — the stdio session never disconnects.
 */
import { fileURLToPath } from "node:url";
import { memoryScopeMatches, setMemoryInstallScope } from "../project-memory/install-scope.mjs";
import { resetHookPreferences, setMemoryCapture } from "../project-memory/preferences.mjs";
import {
	applyMemoryHookChoices,
	type CodexMemoryLaunch,
	chooseMemoryHooks,
	configureChangeReview,
	syncMemoryHooks,
} from "../project-memory/setup.mjs";
import { logUpdate } from "../runtime/launcher-v1.mjs";
import { runtimeRefusal } from "../runtime/pharaoh-tls.mjs";
import { armAutomaticUpdates } from "./auto-update.js";
import { AuthRequiredBackend, createSseBackend } from "./backend.js";
import {
	CLAUDE_DISPATCH,
	CLAUDE_GENERATION,
	resolveClaudeDispatch,
	verifiedCodingClients,
} from "./client-install.js";
import { type Credentials, readCredentials, takeCredentialsForLogout } from "./credentials.js";
import { createGateway } from "./gateway.js";
import {
	askYesNo,
	askYesNoInTerminal,
	DEFAULT_SERVER,
	formatTtl,
	parseArgs,
	printLines,
	printUsage,
	unknownTopLevelFlag,
} from "./helpers.js";
import { gitWorktreeRoot, installScopeArguments } from "./install-scope.js";
import {
	describeAgentInstructionOutcome,
	installReadTools,
	offerAgentInstructionLines,
	offerNativeDelegationGuidance,
	runInstallSkills,
} from "./install-skills.js";
import type { ClientId, InstallScope } from "./install-types.js";
import { handleRefreshFailure, tryMidSessionRefresh } from "./lifecycle.js";
import { NativeFeedRuntime } from "./native-feed.js";
import { TenantSuspendedError, TokenExpiredError } from "./proxy.js";
import {
	managedMemoryRepair,
	type ProxyServer,
	startInAuthRequiredMode,
	startInSseMode,
} from "./proxy-server.js";
import { loadStartupSignIn, markedProfileDirectory, withProtectedProfile } from "./runtime.js";
import { getPackageVersion, launcherInfo, runningEntry } from "./version.js";

function reportMemorySetup(options?: Parameters<typeof syncMemoryHooks>[0]): boolean {
	try {
		const notices = syncMemoryHooks(options);
		if (notices.length) printLines(...notices);
		return notices.length === 0;
	} catch {
		printLines("Pharaoh: project memory setup could not update local activation.");
		return false;
	}
}

function clearMemoryHookChoices(disable: boolean): boolean {
	try {
		resetHookPreferences(disable);
		return true;
	} catch {
		printLines("Pharaoh: could not update local project memory choices.");
		return false;
	}
}

async function setupMemoryHooks(
	credentials: Credentials,
	clients: string[],
	requested: boolean,
	note: (...lines: string[]) => void,
	scope?: InstallScope,
	portable = false,
	codexLaunch?: CodexMemoryLaunch,
) {
	try {
		if (requested) setMemoryCapture(true);
		const decision = await chooseMemoryHooks({
			credentials,
			clients,
			requested,
			scope,
			ask: askYesNoInTerminal,
		});
		// Memory runs on its own (DECIDED 2026-11-10: hands-off), so install reports only its
		// failures, which start "Pharaoh:". The Codex trust step is the summary's own check.
		const notices = applyMemoryHookChoices(decision, { credentials, scope, portable, codexLaunch });
		note(...notices.filter((notice) => notice.startsWith("Pharaoh:")));
	} catch {
		note("Pharaoh: could not finish local project memory setup. MCP remains available.");
	}
}

/** What a cleanup says when it can't read the installation record. */
const RECORD_UNREADABLE =
	"Pharaoh: the installation record could not be read; managed cleanup could not be verified.";

/** Explicit reset retains its old broad Claude cleanup; logout removes managed connections only. */
async function cleanupClientRegistrations(
	reset: boolean,
): Promise<{ ok: boolean; removed: boolean }> {
	const { cleanCodexSetup, cleanupManagedClients, cleanSlate } = await import("./setup.js");
	let outcomes: ReturnType<typeof cleanupManagedClients> = [];
	let provenanceFailed = false;
	try {
		outcomes = cleanupManagedClients();
	} catch {
		printLines(RECORD_UNREADABLE);
		provenanceFailed = true;
	}
	if (reset) cleanSlate();
	const codexRemoved = cleanCodexSetup();
	if (!(await cleanupClientHooks())) provenanceFailed = true;
	const unresolved = outcomes.filter(
		(outcome) => outcome.status === "failed" || outcome.status === "ambiguous",
	);
	for (const outcome of unresolved) {
		printLines(
			`Pharaoh: ${outcome.client} cleanup needs attention. ${outcome.recovery ?? "Retry the install command."}`,
		);
	}
	return {
		ok: !provenanceFailed && !unresolved.length,
		removed: codexRemoved || registrationRemoved(outcomes),
	};
}

/** Whether a cleanup outcome deleted a managed registration. */
function registrationRemoved(outcomes: { status: string }[]): boolean {
	return outcomes.some((outcome) => outcome.status === "configured");
}

/**
 * Remove both coding clients' native context, saved-worktree and update notice
 * hooks, where this platform supports local cleanup.
 * @returns False when a hook's cleanup needs attention.
 */
async function cleanupClientHooks(): Promise<boolean> {
	const localCleanupSupported =
		typeof process.getuid === "function" ||
		(process.platform === "win32" &&
			Boolean((await import("./local/worker-host.js")).installedLocalAnalyzer()));
	if (!localCleanupSupported) return true;
	const { syncNativeFeedHooks } = await import("../runtime/feed-hooks.mjs");
	const { syncLocalWorktreeHooks, syncUpdateNoticeHook } = await import(
		"../runtime/runtime-hooks.mjs"
	);
	let cleaned = true;
	for (const client of ["claude-code", "codex"] as const) {
		const cleanups: [() => void, string][] = [
			[
				() => syncNativeFeedHooks(client, null),
				"Pharaoh: native context hook cleanup needs attention.",
			],
			[
				() => syncLocalWorktreeHooks(client, null),
				"Pharaoh: saved-worktree hook cleanup needs attention.",
			],
			[
				() => syncUpdateNoticeHook(client, null),
				"Pharaoh: update notice hook cleanup needs attention.",
			],
		];
		for (const [cleanup, failure] of cleanups) {
			try {
				cleanup();
			} catch {
				printLines(failure);
				cleaned = false;
			}
		}
	}
	return cleaned;
}

/** What a scoped cleanup achieved: whether it finished, and whether it deleted a registration. */
interface CleanupResult {
	ok: boolean;
	removed: boolean;
}

/** Remove one owned activation boundary without clearing sign-in or another checkout. */
async function cleanupInstallScope(scope: InstallScope, client: ClientId): Promise<CleanupResult> {
	const { cleanupManagedClients } = await import("./setup.js");
	if (client === "claude-desktop" || client === "cursor")
		return cleanupRegistrationOnly(scope, client, cleanupManagedClients);
	const { cleanupInstallExtras } = await import("./install-skills.js");
	const { detachRuntimeTarget } = await import("../runtime/runtime-client.mjs");
	const { syncNativeFeedHooks } = await import("../runtime/feed-hooks.mjs");
	const { syncLocalWorktreeHooks, syncUpdateNoticeHook } = await import(
		"../runtime/runtime-hooks.mjs"
	);
	// Revoke the checkout before waiting on any remote runtime cleanup.
	let outcomes: ReturnType<typeof cleanupManagedClients> | undefined;
	if (client === "claude-code" && scope.kind === "local") {
		try {
			outcomes = cleanupManagedClients({ scope, client });
		} catch {
			printLines(RECORD_UNREADABLE);
			return { ok: false, removed: false };
		}
	}
	const notices = syncMemoryHooks({ clients: [client], scope });
	notices.push(...cleanupInstallExtras(scope, [client]));
	let runtimeCleaned = false;
	try {
		runtimeCleaned = await detachRuntimeTarget(client, { scope });
		syncNativeFeedHooks(client, null, { scope });
		syncLocalWorktreeHooks(client, null, { scope });
		syncUpdateNoticeHook(client, null, { scope });
		if (!runtimeCleaned)
			notices.push(
				"Pharaoh: runtime revocation or hook cleanup is pending. Retry this cleanup after signing in to the original server.",
			);
	} catch {
		notices.push("Pharaoh: scoped runtime cleanup needs attention. Retry the cleanup command.");
	}
	try {
		outcomes ??= cleanupManagedClients({ scope, client });
	} catch {
		notices.push(RECORD_UNREADABLE);
		printLines(...notices);
		return { ok: false, removed: false };
	}
	for (const outcome of outcomes)
		if (!["configured", "already-configured"].includes(outcome.status))
			notices.push(outcome.recovery ?? "Pharaoh: scoped registration cleanup needs attention.");
	if (notices.length) printLines(...notices);
	return { ok: runtimeCleaned && !notices.length, removed: registrationRemoved(outcomes) };
}

/** Remove only the MCP registration for clients without stdio hooks (Desktop, Cursor). */
function cleanupRegistrationOnly(
	scope: InstallScope,
	client: "claude-desktop" | "cursor",
	cleanupManagedClients: typeof import("./setup.js").cleanupManagedClients,
): CleanupResult {
	let outcomes: ReturnType<typeof cleanupManagedClients>;
	try {
		outcomes = cleanupManagedClients({ scope, client });
	} catch {
		printLines(RECORD_UNREADABLE);
		return { ok: false, removed: false };
	}
	const unresolved = outcomes.filter(
		(outcome) => !["configured", "already-configured"].includes(outcome.status),
	);
	const label = client === "cursor" ? "Cursor" : "Desktop";
	for (const outcome of unresolved)
		printLines(outcome.detail ?? `Pharaoh: ${label} cleanup needs attention.`);
	return { ok: unresolved.length === 0, removed: registrationRemoved(outcomes) };
}

/** The scoped cleanup command's usage line, said for any argument it doesn't accept. */
const CLEANUP_USAGE =
	"Use cleanup --client claude-code|codex|claude-desktop|cursor --scope global|local [--path <repo>].";

/** Validate the explicit scoped removal command before doing any filesystem work. */
async function runScopedCleanup(args: string[]): Promise<void> {
	const { scope, client } = cleanupArguments(args);
	process.exitCode = (await cleanupInstallScope(scope, client)).ok ? 0 : 1;
	if (!process.exitCode)
		printLines("Pharaoh: selected installation removed. Restart the client to unload it.");
}

/** The cleanup command's client and scope; throws when the arguments don't name them. */
function cleanupArguments(args: string[]): { scope: InstallScope; client: ClientId } {
	if (!cleanupOptionsPaired(args)) throw new Error(CLEANUP_USAGE);
	const { kind, path } = installScopeArguments(args);
	const client = args[args.indexOf("--client") + 1];
	if (!kind || !args.includes("--client") || !isClientId(client) || (kind === "global" && path))
		throw new Error(CLEANUP_USAGE);
	return { scope: cleanupScope(kind, path, client), client };
}

/** Whether every argument is --scope, --path or --client followed by its value. */
function cleanupOptionsPaired(args: string[]): boolean {
	for (let i = 0; i < args.length; i += 2)
		if (
			!["--scope", "--path", "--client"].includes(args[i]) ||
			!args[i + 1] ||
			args[i + 1].startsWith("--")
		)
			return false;
	return true;
}

/** Clients a scoped cleanup can target. */
const CLEANUP_CLIENTS = [
	"claude-code",
	"codex",
	"claude-desktop",
	"cursor",
] as const satisfies readonly ClientId[];

/** Whether `client` names a client a cleanup can target. */
function isClientId(client: string | undefined): client is ClientId {
	return (CLEANUP_CLIENTS as readonly string[]).includes(client ?? "");
}

/** The scope a cleanup removes; a Local one needs a coding client and a Git checkout. */
function cleanupScope(
	kind: InstallScope["kind"],
	path: string | undefined,
	client: ClientId,
): InstallScope {
	if (kind === "global") return { kind };
	const root = gitWorktreeRoot(path ?? process.cwd());
	if (client === "claude-desktop" || client === "cursor" || !root)
		throw new Error("Local cleanup needs a supported coding client and Git checkout.");
	return { kind, root };
}

/** Commands that only inspect or remove local setup: not refused, so an old Node can still clean up. */
const LOCAL_ONLY = new Set([
	"--help",
	"-h",
	"--version",
	"-v",
	"--doctor",
	"--clean",
	"--logout",
	"cleanup",
]);

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args[0] === "recover-claude") {
		const { runClaudeRecovery } = await import("./update.js");
		process.exitCode = await runClaudeRecovery(args.slice(1), fileURLToPath(import.meta.url));
		if (process.exitCode)
			printLines("Pharaoh could not confirm Claude recovery for this checkout.");
		return;
	}
	// .124 exits for an unknown question tool on supported Node and refuses
	// the named command on older Node. Never fall through to bare stdio.
	// Named commands own their option values. A stray private flag on the
	// commandless proxy path must still fail before runtime refusal or stdio.
	const flags = args[0]?.startsWith("-") ? args : [unknownTopLevelFlag(args)];
	if (
		args[0] === CLAUDE_DISPATCH ||
		flags.some((flag) => flag === CLAUDE_GENERATION || flag?.startsWith(`${CLAUDE_GENERATION}=`))
	) {
		const scoped = resolveClaudeDispatch(args, runningEntry(fileURLToPath(import.meta.url)));
		if (!scoped) {
			printLines("Pharaoh Local is not active for this Claude checkout.");
			process.exitCode = 1;
			return;
		}
		const refusal = runtimeRefusal();
		if (refusal) return refuseRuntime(args, refusal);
		process.argv.splice(2, args.length, ...scoped);
		return runProxy(scoped, parseArgs(scoped), true);
	}
	// Everything else reaches Pharaoh, or installs something that will: a runtime that
	// can't make post-quantum connections stops here, before any request or install step.
	const refusal = runtimeRefusal();
	if (refusal && (args[0] === "handoff" || !args.some((arg) => LOCAL_ONLY.has(arg))))
		return refuseRuntime(args, refusal);
	const explicitInstall = args[0] === "install";
	if (explicitInstall) args.shift();
	if (!explicitInstall && (await runSubcommand(args))) return;
	if (await runFlagCommand(args)) return;

	const unknown = unknownTopLevelFlag(args);
	if (unknown) {
		printLines(`Pharaoh: unknown flag ${unknown}. Use --help.`);
		process.exitCode = 1;
		return;
	}

	const { server, serverArgv, feedClient, feedRegistration, logout } = parseArgs(args);
	if (logout) return signOut();

	// ── Interactive mode (user running in a terminal) ──
	// The explicit command also works on a pipe; the bare TTY command stays an alias.
	const isInteractive = explicitInstall || Boolean(process.stdin.isTTY);
	if (isInteractive) return runInteractiveInstall(args, explicitInstall, server, serverArgv);
	return runProxy(args, { server, serverArgv, feedClient, feedRegistration });
}

/**
 * Stop on a runtime that can't make post-quantum connections. The MCP server a client starts
 * (a pipe and no command, main's last branch) stays up and answers every tool call with the
 * line, because a client shows a server that exits only in its log: an update the released
 * updater activated on such a Node lands here. Under the launcher it's recorded in update.log.
 * Every other command prints the line and exits 1.
 */
async function refuseRuntime(args: string[], refusal: string): Promise<void> {
	printLines(refusal);
	const command =
		(args[0] && !args[0].startsWith("-")) || FLAG_COMMANDS.some((c) => c.applies(args));
	if (process.stdin.isTTY || command) {
		process.exitCode = 1;
		return;
	}
	const launcher = launcherInfo();
	if (launcher) {
		const entry = {
			event: "refused",
			version: launcher.version,
			openssl: process.versions.openssl,
		};
		logUpdate(launcher.root, entry);
		// An update still on trial steps aside: the launcher starts the previous version.
		if (launcher.trial) process.exit(1);
	}
	const { runInspect } = await import("./inspect.js");
	await runInspect(refusal);
}

/** Dispatch a named CLI command before interpreting flags for the interactive installer. */
async function runSubcommand(args: string[]): Promise<boolean> {
	if (args[0] === "handoff") {
		// Detached wake-ups carry a selector only. The supervisor reopens
		// the authenticated checkout and claims the recorded launch exactly once.
		if (args[1] === "--supervise") {
			const [, , launchId, client, server] = args;
			if (
				(args.length !== 4 && args.length !== 5) ||
				!/^[a-f0-9-]{36}$/.test(launchId) ||
				!["codex", "claude-code"].includes(client)
			) {
				process.exitCode = 2;
				return true;
			}
			const { runHandoffSupervisor } = await import("../runtime/handoff.mjs");
			await runHandoffSupervisor(launchId, client, server);
			return true;
		}
		const {
			runHandoffListCommand,
			runHandoffManagerCommand,
			runHandoffMoveCommand,
			runHandoffTaskCommand,
		} = await import("../runtime/handoff-move-command.mjs");
		const { worktreeHookAnalysis } = await import("./local-host.js");
		const { readProjectEditProof } = await import("./handoff-project-edits.js");
		const deps = {
			readProjectEditProof,
			analysis: worktreeHookAnalysis,
			version: getPackageVersion(),
			entry: runningEntry(fileURLToPath(import.meta.url)),
			viaLauncher: Boolean(launcherInfo()),
		};
		if (args[1] === "--send-list") {
			// Nobody reads this process. What it can't send goes with the next save.
			await runHandoffListCommand(args.slice(2), deps).catch(() => {});
			return true;
		}
		process.exitCode =
			args[1] === "manager"
				? await runHandoffManagerCommand(args.slice(2), deps)
				: args[1] === "tasks"
					? await runHandoffTaskCommand(args.slice(2), deps)
					: await runHandoffMoveCommand(args.slice(1), deps);
		return true;
	}
	if (args[0] === "design") {
		const { runDesignCommand } = await import("./design-cli.js");
		process.exitCode = await runDesignCommand(args.slice(1));
		return true;
	}
	if (args[0] === "update") {
		const { runUpdateCommand } = await import("./update.js");
		process.exitCode = await runUpdateCommand(args.slice(1));
		return true;
	}
	if (args[0] === "cleanup") {
		await runScopedCleanup(args.slice(1));
		return true;
	}
	if (args[0] && !args[0].startsWith("-")) {
		const { runCli } = await import("./cli.js");
		await runCli(args);
		return true;
	}
	return false;
}

/** A command a flag selects: whether the arguments ask for it, and what it does. */
interface FlagCommand {
	applies: (args: string[]) => boolean;
	run: (args: string[]) => Promise<void> | void;
}

/** The commands flags select, checked in this order: the first that applies runs, and the CLI stops. */
const FLAG_COMMANDS: FlagCommand[] = [
	{
		applies: (args) => args.includes("--help") || args.includes("-h"),
		run: () => {
			printUsage();
			process.exit(0);
		},
	},
	{
		// Stdout, alone on its line, so a script can capture the version to pin
		applies: (args) => args.includes("--version") || args.includes("-v"),
		run: () => {
			process.stdout.write(`${getPackageVersion()}\n`);
		},
	},
	{ applies: (args) => args.includes("--doctor"), run: runDoctor },
	{ applies: (args) => args.some((arg) => arg.startsWith("--runtime-")), run: runRuntime },
	{
		// Inspect mode — dump the bundled tool catalog as JSON (README). The stdio MCP
		// server in inspect.ts remains for refuseRuntime / Glama directory listing.
		applies: (args) => args.includes("--inspect"),
		run: async () => {
			const { loadBundledCatalog } = await import("./catalog.js");
			process.stdout.write(`${JSON.stringify(loadBundledCatalog(), null, 2)}\n`);
		},
	},
	{
		// Install-skills mode — the Claude Code plugin and OpenClaw's MCP entry
		applies: (args) => args.includes("--install-skills"),
		run: async () => {
			const { runInstallSkills } = await import("./install-skills.js");
			runInstallSkills();
		},
	},
	{
		applies: (args) =>
			args.includes("--enable-change-review") || args.includes("--disable-change-review"),
		run: runChangeReview,
	},
	{ applies: (args) => args.includes("--disable-memory-capture"), run: disableMemoryCapture },
	{ applies: (args) => args.includes("--undo-memory"), run: undoMemory },
	{
		applies: (args) => args.includes("--disable-memory-hooks"),
		run: () => {
			const saved = clearMemoryHookChoices(true);
			if (!reportMemorySetup() || !saved) process.exitCode = 1;
		},
	},
	{ applies: (args) => nativeContextSwitches(args).length > 0, run: runNativeContextSwitch },
	{
		applies: (args) => args.includes("--native-context-status"),
		run: async () => {
			const { nativeFeedStatus } = await import("./native-feed-status.js");
			process.stdout.write(`${JSON.stringify(nativeFeedStatus(), null, 2)}\n`);
		},
	},
	{
		// Clean mode — remove all pharaoh traces from Claude Code config (MCP entries,
		// disabled states, project-scoped configs). Useful for resetting broken installs.
		applies: (args) => args.includes("--clean"),
		run: runClean,
	},
];

/** Run the first flag command that applies. False when none does. */
async function runFlagCommand(args: string[]): Promise<boolean> {
	const command = FLAG_COMMANDS.find(({ applies }) => applies(args));
	if (!command) return false;
	await command.run(args);
	return true;
}

/** On Windows, Pharaoh's private files can be read only once the pinned analyzer is found. */
async function loadWindowsReader(): Promise<void> {
	if (process.platform === "win32")
		(await import("./local/worker-host.js")).installedLocalAnalyzer();
}

/** --doctor: the local setup's diagnosis, for one client with --client. */
async function runDoctor(args: string[]): Promise<void> {
	const { diagnoseLocalSetup, heldMemoryRuntimes, renderLocalSetupDiagnosis } = await import(
		"./doctor.js"
	);
	const clientFlag = args.indexOf("--client");
	const clientName = clientFlag >= 0 ? args[clientFlag + 1] : undefined;
	await loadWindowsReader();
	const diagnosis = diagnoseLocalSetup({ clientName });
	process.stdout.write(`${renderLocalSetupDiagnosis(diagnosis)}\n`);
	// Scripts can tell when a stale memory runtime holds design guidance and recall back.
	if (heldMemoryRuntimes(diagnosis.memoryRuntime).length) process.exitCode = 1;
}

/** --runtime-*: the local runtime commands; a failure says only that setup could not finish. */
async function runRuntime(args: string[]): Promise<void> {
	try {
		const { runRuntimeCommand } = await import("./runtime-command.js");
		process.exitCode = await runRuntimeCommand(args);
	} catch {
		printLines(
			"Pharaoh: local runtime setup could not finish. Check the private setup state and retry.",
		);
		process.exitCode = 1;
	}
}

/** --enable-change-review / --disable-change-review, for Claude Code in a Global or Local scope. */
async function runChangeReview(args: string[]): Promise<void> {
	const refusal = changeReviewRefusal(args);
	if (refusal) {
		printLines(refusal);
		process.exitCode = 2;
		return;
	}
	const scope = changeReviewScope(args);
	setMemoryInstallScope(scope);
	const enabled = args.includes("--enable-change-review");
	try {
		const notices = configureChangeReview(enabled, {
			credentials: readCredentials() ?? undefined,
			scope,
		});
		printLines(
			enabled
				? "Pharaoh: automatic change review is on for this Claude Code installation. Restart Claude Code to load its hooks."
				: "Pharaoh: automatic change review is off for this installation.",
			...notices,
		);
	} catch (error) {
		printLines(
			`Pharaoh: ${error instanceof Error ? error.message : "Could not update change review."}`,
		);
		process.exitCode = 1;
	}
}

/** Why a change review command can't run: both switches, or a client other than Claude Code. */
function changeReviewRefusal(args: string[]): string | null {
	if (args.includes("--enable-change-review") && args.includes("--disable-change-review"))
		return "Pharaoh: choose enable or disable change review, not both.";
	const clientIndex = args.indexOf("--client");
	if (clientIndex >= 0 && args[clientIndex + 1] !== "claude-code")
		return "Pharaoh: change review currently supports Claude Code only.";
	return null;
}

/** The scope a change review command applies to; a Local one needs a Git checkout. */
function changeReviewScope(args: string[]): InstallScope {
	const selected = installScopeArguments(args);
	if (selected.kind !== "local") return { kind: "global" };
	const root = gitWorktreeRoot(selected.path ?? process.cwd());
	if (!root) throw new Error("Local review needs a Git checkout.");
	return { kind: "local", root };
}

/** --disable-memory-capture: turn automatic project memory saving off. */
function disableMemoryCapture(): void {
	try {
		setMemoryCapture(false);
		printLines(
			"Pharaoh: automatic project memory saving is off. Run `npx @pharaoh-so/mcp install --memory-hooks` to turn it back on.",
		);
	} catch {
		printLines("Pharaoh: could not update local project memory choices.");
		process.exitCode = 1;
	}
}

/** --undo-memory: remove the last automatic save from project memory. */
async function undoMemory(): Promise<void> {
	const { undoLastCapture } = await import("../project-memory/capture.mjs");
	try {
		// The npm package has no bundled runtime/refresh.js; its own refresh module is the same code.
		const { undone, repo } = await undoLastCapture({ helper: await import("./refresh.js") });
		printLines(
			undone
				? `Pharaoh: removed the last automatic save from ${repo} project memory.`
				: "Pharaoh: there is no automatic save to undo.",
		);
	} catch {
		printLines(
			"Pharaoh: could not reach project memory to undo the last save. Retry, or remove it at https://mcp.pharaoh.so/setup/memory.",
		);
		process.exitCode = 1;
	}
}

/** The native context switches among the arguments (--enable-/--disable-native-context, optionally -preview). */
function nativeContextSwitches(args: string[]): string[] {
	return args.filter((arg) => /^--(?:enable|disable)-native-context(?:-preview)?$/.test(arg));
}

/** One native context switch, for both coding clients or the one --client names. */
async function runNativeContextSwitch(args: string[]): Promise<void> {
	const contextChoice = nativeContextSwitches(args);
	if (contextChoice.length !== 1) throw new Error("Choose one native context switch.");
	const { setNativeFeedEnabled, setNativeFeedPreviewEnabled, syncNativeFeedHooks } = await import(
		"../runtime/feed-hooks.mjs"
	);
	const enabled = contextChoice[0].startsWith("--enable-");
	const preview = contextChoice[0].endsWith("-preview");
	const clientIndex = args.indexOf("--client");
	const selected = clientIndex < 0 ? ["codex", "claude-code"] : [args[clientIndex + 1]];
	if (selected.some((client) => client !== "codex" && client !== "claude-code"))
		throw new Error("Invalid native context client.");
	await loadWindowsReader();
	for (const client of selected) {
		const adapter = client as "codex" | "claude-code";
		if (preview) setNativeFeedPreviewEnabled(adapter, enabled);
		else {
			setNativeFeedEnabled(adapter, enabled);
			if (!enabled) syncNativeFeedHooks(adapter, null);
		}
	}
	printLines(
		preview
			? `Pharaoh: native context preview ${enabled ? "enabled" : "disabled"}.`
			: enabled
				? `Pharaoh: native context enabled.${process.platform === "win32" ? "" : " Run the install command to restore its hooks."}`
				: "Pharaoh: native context disabled.",
	);
}

/** --clean: remove this computer's Pharaoh setup, keeping any Local installation it can see. */
async function runClean(): Promise<void> {
	const { recordedLocalRoots } = await import("./setup.js");
	let localRoots: string[] = [];
	let scopeUnknown = false;
	try {
		localRoots = recordedLocalRoots();
	} catch {
		scopeUnknown = true;
	}
	if (localRoots.length || scopeUnknown) {
		await cleanGlobalOnly(scopeUnknown);
		return;
	}
	const { uninstallClaudePlugin } = await import("./install-skills.js");
	const { clearRuntimeForCleanup } = await import("./runtime-command.js");
	const runtimeCleaned = await clearRuntimeForCleanup();
	clearMemoryHookChoices(false);
	reportMemorySetup();
	const { ok: cleaned } = await cleanupClientRegistrations(true);
	uninstallClaudePlugin();
	printLines("Pharaoh: local setup cleanup finished.");
	process.exit(cleaned && runtimeCleaned ? 0 : 1);
}

/** --clean with Local installations (or an unreadable record): clean the Global scope only. */
async function cleanGlobalOnly(scopeUnknown: boolean): Promise<void> {
	let cleaned = true;
	for (const client of CLEANUP_CLIENTS)
		cleaned = (await cleanupInstallScope({ kind: "global" }, client)).ok && cleaned;
	if (scopeUnknown) {
		const { cleanSlate, cleanCodexSetup } = await import("./setup.js");
		cleanSlate();
		cleanCodexSetup();
	}
	printLines("Pharaoh: Global cleanup finished; Local installations were preserved.");
	process.exitCode = cleaned ? 0 : 1;
}

/** --logout: clean up every installation, clear the local credentials, then exit. */
async function signOut(): Promise<void> {
	const { uninstallClaudePlugin } = await import("./install-skills.js");
	const { recordedLocalRoots } = await import("./setup.js");
	let localCleaned = true;
	let removed = false;
	try {
		for (const root of recordedLocalRoots()) {
			for (const client of ["claude-code", "codex"] as const) {
				const cleanedScope = await cleanupInstallScope({ kind: "local", root }, client);
				localCleaned = cleanedScope.ok && localCleaned;
				removed = cleanedScope.removed || removed;
			}
		}
	} catch {
		localCleaned = false;
		printLines(
			"Pharaoh: Local installation cleanup needs attention; sign-out will still clear credentials.",
		);
	}
	// Retain the origin-bound bearer in memory long enough to request revocation.
	// A cleanup step that fails must never leave credentials on disk.
	const { credentials: previousCredentials, stored } = await takeCredentialsForLogout();
	const { clearRuntimeForCleanup } = await import("./runtime-command.js");
	const runtimeCleaned = await clearRuntimeForCleanup(previousCredentials);
	// Last: runtime revocation above still authenticates with this session's access token.
	const { revokeSignIn } = await import("./auth.js");
	const revoked = await revokeSignIn(previousCredentials);
	clearMemoryHookChoices(false);
	reportMemorySetup();
	const registrations = await cleanupClientRegistrations(false);
	uninstallClaudePlugin();
	removed = registrations.removed || removed;
	if (stored && removed)
		printLines("Pharaoh: credentials cleared and local setup cleanup finished.");
	else if (stored) printLines("Pharaoh: credentials cleared.");
	else
		printLines(
			"Pharaoh: no credentials were stored on this machine.",
			...(removed ? ["Pharaoh: local setup cleanup finished."] : []),
		);
	if (!revoked)
		printLines(
			"Pharaoh: the server didn't confirm sign-out. The sign-in was removed from this machine.",
		);
	const ok = registrations.ok && runtimeCleaned && localCleaned;
	if (!ok) printLines("Pharaoh: part of the cleanup needs attention. Run --doctor to see which.");
	process.exit(ok && revoked ? 0 : 1);
}

/** The install a person runs in a terminal (or the explicit `install` command on a pipe). */
async function runInteractiveInstall(
	args: string[],
	explicitInstall: boolean,
	server: string,
	serverArgv: string[],
): Promise<void> {
	const { runInstall, validateInstallArguments } = await import("./install.js");
	const invalid = explicitInstall ? validateInstallArguments(args) : null;
	if (invalid) {
		printLines(invalid);
		process.exitCode = 2;
		return;
	}
	const selectedScope = installScopeArguments(args);
	process.exitCode = await runInstall({
		branded: true,
		explicitInstall,
		server,
		serverArgv,
		scope: selectedScope.kind,
		path: selectedScope.path,
		preflightScope: preflightExtras,
		migrateLegacy: args.includes("--migrate-legacy"),
		skipRuntime: args.includes("--skip-runtime"),
		...(explicitInstall &&
			args.includes("--native-delegation") && { offerNativeDelegation: offerDelegationGuidance }),
		// Questions print as they're asked; the outcomes wait for the install summary.
		afterConfigure: (credentials, clients, note, scope, portable, codexLaunch) =>
			configureExtras(args, credentials, clients, note, scope, portable, codexLaunch),
	});
}

/** The install's extra overlap check: hooks against the recorded Local roots. */
async function preflightExtras(
	scope: InstallScope,
	targets: readonly { client: ClientId }[],
): Promise<string[]> {
	const { preflightInstallExtras } = await import("./install-skills.js");
	const { recordedLocalRoots } = await import("./setup.js");
	const clients = targets.flatMap((target) =>
		target.client === "claude-code" || target.client === "codex" ? [target.client] : [],
	);
	return preflightInstallExtras(scope, clients, undefined, recordedLocalRoots());
}

/** --native-delegation: offer the pilot guidance; its note names the detected CLI build. */
async function offerDelegationGuidance(
	client: "codex" | "claude-code",
	version: string,
	eligible: () => boolean,
): Promise<string | null> {
	const result = await offerNativeDelegationGuidance(
		client,
		(question) => askYesNo(question, undefined, undefined, false),
		Boolean(process.stdin.isTTY && process.stderr.isTTY),
		eligible,
	);
	const note = result && describeAgentInstructionOutcome(result);
	return note ? `${note} Detected CLI build ${version}.` : null;
}

/**
 * The install's optional client setup: the Claude Code plugin, read-tool permissions, agent
 * instruction lines and project memory. Throws when the plugin or instruction lines
 * fail; permission and memory problems are reported as notes. `portable` writes
 * Claude Code's Global memory hooks as portable entries (install's probe passed).
 */
async function configureExtras(
	args: string[],
	credentials: Credentials,
	clients: string[],
	note: ((...lines: string[]) => void) & { detail?: (...lines: string[]) => void },
	scope: InstallScope,
	portable: boolean,
	codexLaunch?: CodexMemoryLaunch,
): Promise<void> {
	setMemoryInstallScope(scope);
	const codingClients = clients.filter(
		(client): client is "claude-code" | "codex" => client === "claude-code" || client === "codex",
	);
	let extraFailures = false;
	if (clients.length && !installExtraSkills(codingClients, scope, note)) extraFailures = true;
	if (clients.includes("claude-code")) installReadTools(scope, note, note.detail ?? note);
	if (!(await offerInstructionLines(codingClients, scope, note))) extraFailures = true;
	await setupMemoryHooks(
		credentials,
		clients,
		args.includes("--memory-hooks"),
		note,
		scope,
		portable,
		codexLaunch,
	);
	if (extraFailures) throw new Error("Optional client setup needs attention.");
}

/** Set up the plugin and remove retired skills for these coding clients. False when any failed (its errors are notes). */
function installExtraSkills(
	codingClients: ("claude-code" | "codex")[],
	scope: InstallScope,
	note: (...lines: string[]) => void,
): boolean {
	const { errors, warnings } = runInstallSkills(undefined, {
		collect: true,
		silent: true,
		clients: codingClients,
		scope,
	});
	note(...warnings, ...errors);
	return errors.length === 0;
}

/** Offer the agent instruction lines (Global installs only). False when one failed. */
async function offerInstructionLines(
	codingClients: ("claude-code" | "codex")[],
	scope: InstallScope,
	note: (...lines: string[]) => void,
): Promise<boolean> {
	const instructions =
		scope?.kind === "local"
			? []
			: await offerAgentInstructionLines(
					codingClients,
					(question) => askYesNo(question),
					Boolean(process.stdin.isTTY && process.stderr.isTTY),
				);
	for (const instruction of instructions) {
		const message = describeAgentInstructionOutcome(instruction);
		if (message) note(message);
	}
	return !instructions.some((instruction) => instruction.outcome === "failed");
}

/** The managed proxy's launch options. */
interface ProxyLaunch {
	server: string;
	serverArgv: string[];
	feedClient?: "claude-code" | "codex";
	feedRegistration?: string;
}

// ── Proxy mode (Claude Code spawned us as a stdio MCP server) ──

/**
 * The managed proxy's flow.
 * Single flow: load creds → pick starting backend → wait for lifetime
 * events → swap backends in place. Session C design note: we never exit
 * on recoverable conditions (missing creds, expired-refresh, mid-session
 * 401). The stdio session stays alive for the whole life of the agent;
 * only non-recoverable failures (tenant suspended, transient refresh error
 * on cold start) terminate the process.
 */
async function runProxy(
	args: string[],
	{ server, serverArgv, feedClient, feedRegistration }: ProxyLaunch,
	claudeDispatch = false,
): Promise<void> {
	armAutomaticUpdates();
	const scope = await proxyScope(args, claudeDispatch);
	setMemoryInstallScope(scope);
	const outcome = await loadStartupSignIn(server);
	// A changed sign-in or failed refresh must stop startup before optional setup writes.
	if (outcome && !outcome.ok && outcome.action !== "reauth") {
		handleRefreshFailure(outcome.action, outcome.message);
		return;
	}
	const protectedParent = outcome?.ok ? markedProfileDirectory(outcome.creds) : undefined;
	const setupSkills = (current?: () => boolean) =>
		withProtectedProfile(protectedParent, () => installSkillsQuietly(args, scope, server, current));
	// Direct registrations keep the existing single-client installer. Only
	// the signed launcher can establish a release to repair across clients.
	const launcher = launcherInfo();
	const memoryRepair = launcher
		? managedMemoryRepair({
				server,
				serverArgv,
				args,
				entry: fileURLToPath(import.meta.url),
				feedClient,
				feedRegistration,
				scope,
			})
		: undefined;
	// A launch without feed flags can be shared. Only negotiation can identify
	// the caller for repair, but an exact Codex registration can defer setup.
	// An update on trial always defers it: its repair waits for the first answer.
	const install =
		launcher &&
		outcome?.ok &&
		(launcher.trial ||
			feedClient === "codex" ||
			(!feedClient &&
				verifiedCodingClients({
					scope,
					runningLaunch: { command: process.execPath, args: [launcher.path, ...args] },
					requireExactArgs: true,
				}).includes("codex")))
			? setupSkills
			: undefined;
	if (!install) await memoryRepair?.run(outcome?.ok ? outcome.creds : null);
	const nativeFeed =
		feedClient && feedRegistration
			? new NativeFeedRuntime({
					client: feedClient,
					registration: feedRegistration,
					server,
					serverArgv,
					credentials: outcome?.ok ? outcome.creds : undefined,
					// Handoff reads the checkout a Codex process started in; its registration stays there.
					followsRoots: feedClient !== "codex",
				})
			: undefined;
	if (!install) await setupSkills();

	// Needs auth: either no creds file OR refresh token is terminally rejected.
	// Both cases: start in auth-required mode, wait for the user to complete
	// device flow, then swap to SSE via the onAuthorized callback.
	if (!outcome?.ok) {
		await serveUntilAuthorized(server, scope, nativeFeed, memoryRepair);
		return;
	}
	await serveSignedIn(outcome.creds, server, scope, nativeFeed, memoryRepair, install);
}

/**
 * The Local scope a managed launch names (--install-scope local --install-root
 * <root>), checked against this checkout; undefined for a Global launch.
 */
async function proxyScope(
	args: string[],
	claudeDispatch: boolean,
): Promise<InstallScope | undefined> {
	const scopeFlag = args.indexOf("--install-scope");
	const rootFlag = args.indexOf("--install-root");
	if (scopeFlag < 0 && rootFlag < 0) return undefined;
	if (args[scopeFlag + 1] !== "local" || rootFlag < 0) {
		throw new Error("Invalid scoped Pharaoh launch. Run the Local installer again.");
	}
	const scope: InstallScope = { kind: "local", root: args[rootFlag + 1] ?? "" };
	if (
		!memoryScopeMatches(process.cwd(), scope) ||
		!verifiedCodingClients({
			scope,
			requireExactArgs: claudeDispatch,
			runningLaunch: {
				command: process.execPath,
				args: [runningEntry(fileURLToPath(import.meta.url)), ...args],
			},
		}).some((client) => !claudeDispatch || client === "claude-code")
	)
		throw new Error("Pharaoh Local is not active for this checkout. Run the Local installer here.");
	return scope;
}

/**
 * Refresh the plugin and remove retired skills opportunistically — must not block startup. Failures
 * here include network hiccups (npm registry blips) and transient fs
 * issues, neither of which should prevent the proxy serving MCP traffic.
 * Log the message so "silent" is still distinguishable from "never ran."
 */
async function installSkillsQuietly(
	args: string[],
	scope: InstallScope | undefined,
	server: string,
	current = () => true,
): Promise<void> {
	try {
		if (!current()) return;
		const entry = runningEntry(fileURLToPath(import.meta.url));
		const runningLaunch = { command: process.execPath, args: [entry, ...args] };
		const clients = verifiedCodingClients({
			scope,
			runningLaunch,
		});
		if (clients.length) runInstallSkills(undefined, { clients, scope });
		if (clients.length && server === DEFAULT_SERVER) {
			const { installedLocalAnalyzer } = await import("./local/worker-host.js");
			if (!current() || !installedLocalAnalyzer()) return;
			const { repairLocalWorktreeHooks } = await import("../runtime/runtime-hooks.mjs");
			if (!current()) return;
			const launcher = launcherInfo();
			const hookPath =
				launcher?.path ??
				fileURLToPath(new URL("../runtime/local-worktree-hook.mjs", import.meta.url));
			const projectRoot =
				scope?.kind === "local" ? scope.root : (gitWorktreeRoot(process.cwd()) ?? process.cwd());
			for (const client of verifiedCodingClients({
				scope,
				runningLaunch,
				rejectProjectOverrides: true,
				requireWorktreeHooks: true,
				projectRoot,
			}))
				repairLocalWorktreeHooks(client, hookPath, {
					viaLauncher: Boolean(launcher),
					scope,
					projectRoot,
					primaryCwd: process.cwd(),
				});
		}
	} catch (err) {
		// ALLOWED-CATCH: plugin setup failure must not block MCP proxy startup
		const msg = err instanceof Error ? err.message : String(err);
		process.stderr.write(`Pharaoh: plugin setup skipped — ${msg}\n`);
	}
}

/**
 * Serve without credentials until device flow completes, then swap to SSE.
 * A rejected refresh has already removed the stale creds file
 * (refreshIfNeeded, under the lock) unless another process replaced it.
 */
async function serveUntilAuthorized(
	server: string,
	scope: InstallScope | undefined,
	nativeFeed: NativeFeedRuntime | undefined,
	memoryRepair?: ReturnType<typeof managedMemoryRepair>,
): Promise<void> {
	// The callback closure captures `proxy` via the destructured `const`
	// binding declared below. The closure is only invoked once authorization
	// completes (after the user's device-flow round trip), long after the
	// assignment — so TS's strict-binding checks accept the reference.
	const { proxy } = await startInAuthRequiredMode(server, {
		nativeFeed,
		scope,
		memoryRepair,
		onAuthorized: async (creds) => {
			printLines("Pharaoh: authenticated — swapping to SSE backend.");
			await useSse(proxy, server, creds);
		},
	});
	// Any MCP client can launch this, not only the ones the installer detects.
	printLines("Pharaoh: not signed in yet. Any Pharaoh tool call returns the sign-in steps.");
	await waitForProxyLifetime(proxy, server);
}

/**
 * Happy path: valid credentials. Start SSE backend, wait for lifetime,
 * handle any mid-session failures by swapping backends in place.
 */
async function serveSignedIn(
	creds: Credentials,
	server: string,
	scope: InstallScope | undefined,
	nativeFeed: NativeFeedRuntime | undefined,
	memoryRepair?: ReturnType<typeof managedMemoryRepair>,
	install?: (current: () => boolean) => Promise<void>,
): Promise<void> {
	printLines(`Pharaoh: token valid for ${formatTtl(creds.expires_at)} — connecting`);
	activeCreds = creds;
	const proxy = await startInSseMode(creds, scope, nativeFeed, memoryRepair, install);
	if (!memoryRepair) await proxy.setMemoryCredentials(creds);
	proxy.startMemoryChecks(server, creds);
	await waitForProxyLifetime(proxy, server);
}

/** Circuit breaker: abort after this many TokenExpiredError recoveries in the window. */
const RECOVERY_WINDOW_MS = 60_000;
const MAX_RECOVERIES_PER_WINDOW = 3;

/**
 * Block on proxy.waitForLifetime() and reconcile mid-session failures by
 * swapping the backend in place. Loops so successive swaps (e.g. SSE → auth
 * → SSE) all stay under the same stdio connection.
 *
 * Terminates (returns normally) only when:
 *   - stdio closes (Claude Code disconnects), or
 *   - a non-recoverable branch explicitly process.exit()s.
 *
 * Circuit breaker: a buggy or hostile upstream can force a SSE↔auth churn by
 * issuing a fresh 401 immediately after each successful reauth. Cap the
 * recovery rate so the proxy exits with a diagnostic instead of pinning the
 * user in a loop that re-prompts device flow every few seconds.
 */
async function waitForProxyLifetime(proxy: ProxyServer, server: string): Promise<void> {
	const recoveryTimestamps: number[] = [];
	while (true) {
		try {
			await proxy.waitForLifetime();
			return; // stdio closed cleanly — end of session
		} catch (err) {
			if (err instanceof TokenExpiredError) {
				const now = Date.now();
				// Drop timestamps older than the window.
				while (recoveryTimestamps.length && now - recoveryTimestamps[0] > RECOVERY_WINDOW_MS) {
					recoveryTimestamps.shift();
				}
				recoveryTimestamps.push(now);
				if (recoveryTimestamps.length > MAX_RECOVERIES_PER_WINDOW) {
					printLines(
						`Pharaoh: ${recoveryTimestamps.length} token-expired recoveries in ${RECOVERY_WINDOW_MS / 1000}s — aborting to avoid an auth loop. Restart to retry.`,
					);
					process.exit(1);
				}
				const recovered = await recoverFromTokenExpired(proxy, server);
				if (recovered) continue; // swapped to a new backend; keep waiting
				return; // recovery exited / handed off to auth-required loop
			}
			if (err instanceof TenantSuspendedError) {
				printLines(`Pharaoh: ${err.message}`);
				process.exit(1);
			}
			throw err;
		}
	}
}

/**
 * Handle a mid-session 401 without tearing down the stdio session:
 *   1. Attempt a silent refresh. If it works, swap to a fresh SSE backend.
 *   2. If the refresh says reauth, swap to AuthRequiredBackend — the next
 *      tool call surfaces the auth URL. The onAuthorized callback swaps us
 *      back to SSE once the user completes device flow.
 *   3. If the refresh is transient/preserve, the session can't recover here
 *      — exit with the classified message.
 *
 * Returns `true` when a backend swap happened and the caller should keep
 * waiting on waitForLifetime(); returns `false` when the caller's loop should
 * exit (because this function either handed off to an async auth-required
 * swap-back or process.exit()'d for a non-recoverable case).
 */
async function recoverFromTokenExpired(proxy: ProxyServer, server: string): Promise<boolean> {
	// The rejected token is the one the live backend was built from. Pass
	// those creds, not a fresh disk read: if another proxy already refreshed
	// (which is what invalidated ours — the server keeps one access token per
	// session), refreshIfNeeded sees the newer token on disk and adopts it
	// instead of refreshing again and invalidating everyone else in turn.
	const rejected = activeCreds ?? readCredentials();
	if (!rejected) {
		// No creds anywhere — shouldn't happen mid-session, but if it does,
		// fall through to auth-required mode to get new ones.
		await swapToAuthRequired(proxy, server);
		return true;
	}
	const result = await tryMidSessionRefresh(rejected, server);
	if (result.ok) {
		printLines("Pharaoh: token refreshed mid-session — swapping SSE backend");
		await useSse(proxy, server, result.creds);
		return true;
	}
	// Branch on the explicit classification returned by tryMidSessionRefresh
	// rather than inferring from disk state. `reauth` means the refresh token
	// is terminally rejected — swap to auth-required so the user can re-
	// authenticate without the session tearing down. `preserve`/`transient`
	// mean the server's temporarily unable to refresh us; exit with the
	// message so the user knows their credentials are intact.
	if (result.action === "reauth") {
		await swapToAuthRequired(proxy, server);
		return true;
	}
	printLines(
		`Pharaoh: mid-session refresh failed (${result.action}) — credentials preserved; restart to retry.`,
	);
	process.exit(1);
}

/**
 * Credentials the live SSE backend was built from. After a 401 these are the
 * rejected ones — recoverFromTokenExpired compares them with what's on disk.
 */
let activeCreds: Credentials | null = null;

/** Point the proxy at a fresh SSE backend for `creds`, remembering which creds it uses. */
async function useSse(proxy: ProxyServer, server: string, creds: Credentials): Promise<void> {
	await proxy.setBackend(createSseBackend(creds.sse_url, creds.access_token));
	activeCreds = creds;
	proxy.setNativeFeedCredentials(creds);
	const repair = proxy.setMemoryCredentials(creds);
	proxy.startMemoryChecks(server, creds);
	await repair;
}

/**
 * Swap the live ProxyServer over to an AuthRequiredBackend, wiring an
 * onAuthorized callback that swaps back to SSE. Used on both mid-session
 * reauth and first-missing-creds recovery.
 */
async function swapToAuthRequired(proxy: ProxyServer, server: string): Promise<void> {
	await proxy.setMemoryCredentials(null);
	const gateway = createGateway({ server });
	const authBackend = new AuthRequiredBackend(gateway, async () => {
		const fresh = gateway.getCredentials();
		if (!fresh) {
			process.stderr.write("Pharaoh: swap-back aborted — gateway returned no creds\n");
			return;
		}
		printLines("Pharaoh: re-authenticated — swapping back to SSE backend.");
		await useSse(proxy, server, fresh);
	});
	printLines("Pharaoh: re-authentication required — next tool call will surface the URL.");
	await proxy.setBackend(authBackend);
}

main().catch((err) => {
	// Default: print only error name/code to avoid leaking tokens, internal URLs,
	// or stack fragments that persist in CI logs. Full message behind PHARAOH_DEBUG.
	if (process.env.PHARAOH_DEBUG === "1" && err instanceof Error) {
		// Use main's comprehensive redaction patterns when showing the full message
		const safeMsg = err.message
			.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
			.replace(/(?:phat|phrt|ghp|gho|ghs|ghu)_\S+/gi, "[REDACTED_TOKEN]")
			.replace(/[?&](?:code|token|key|secret|password|state)=[^&\s]+/gi, "?[REDACTED_PARAM]")
			.replace(/\b[0-9a-f]{32,}\b/gi, "[REDACTED_HEX]");
		printLines(`Pharaoh: fatal — ${safeMsg}`);
	} else {
		const label = err instanceof Error ? err.name : "Error";
		printLines(`Pharaoh: fatal — ${label}. Set PHARAOH_DEBUG=1 for details.`);
	}
	process.exit(1);
});
