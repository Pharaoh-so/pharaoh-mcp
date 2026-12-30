/**
 * Composition root for saved-worktree answers. It hands src/local the proxy
 * services it runs with (the saved sign-in, the launch entry, the managed
 * clients), and hands runtime/local-worktree-hook.mjs's hook command its
 * compiled analysis, which the hook loads from this file's place in the build.
 * So neither src/local nor runtime/ imports anything above it.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { memoryScopeMatches } from "../project-memory/install-scope.mjs";
import { conversationMemoryBinding } from "../project-memory/local.mjs";
import {
	PROJECT_MEMORY_ORIGIN,
	requestHandoffAuthority,
	requestHandoffCount,
	requestHandoffMirror,
} from "../project-memory/memory-api.mjs";
import { readFeedRegistration } from "../runtime/feed-identity.mjs";
import type { HandoffManagerSession } from "../runtime/handoff.mjs";
import type {
	ClaudeSessionRepair,
	LocalWorktreeAnalysis,
} from "../runtime/local-worktree-hook.mjs";
import { reconcileClaudeLinks } from "../runtime/runtime-hooks.mjs";
import { runtimeUuid } from "../runtime/runtime-native.mjs";
import { localEntryUrl } from "../runtime/runtime-scope.mjs";
import { repairClaudeDiscovery, verifiedCodingClients } from "./client-install.js";
import { type Credentials, readCredentials } from "./credentials.js";
import { readFirstPromptDesign, visualRequest } from "./design-first-prompt.js";
import type { HandoffHost } from "./handoff-tools.js";
import type { InstallScope } from "./install-types.js";
import type { LocalHost, LocalSignIn } from "./local/contracts.js";
import {
	captureHandoffEvidence,
	readHandoffCheckout,
	resumeHandoffEvidence,
	verifyHandoffSourceTree,
} from "./local/handoff-evidence.js";
import {
	fingerprintLocalSources,
	listLocalCheckoutPaths,
	resolveLocalCheckout,
	rootCheckouts,
} from "./local/scope.js";
import { isLocalSourcePath } from "./local/snapshot.js";
import { installedLocalAnalyzer } from "./local/worker-host.js";
import { gitFolder, type NativeFeedRuntime } from "./native-feed.js";
import { renewOriginBoundSignIn, sameCredentialSnapshot } from "./refresh.js";
import { getPackageVersion, launcherInfo, runningEntry } from "./version.js";

/**
 * The sign-in saved at `path`, read and compared as saved, and renewed against
 * its own server only.
 *
 * @param path - Credentials file; the user's when omitted
 * @returns The sign-in port local authorization runs with
 */
export function savedSignIn(path?: string): LocalSignIn {
	return {
		read: () => readCredentials(path),
		same: sameCredentialSnapshot,
		renew: (creds, server) => renewOriginBoundSignIn(creds, server, path),
	};
}

/** Negotiation and device authorization can complete in either order. */
export function reconcileClaudeStartup(
	client: string | undefined,
	scope: InstallScope | undefined,
	server: string,
	credentials: Credentials | null,
	args = process.argv.slice(2),
) {
	if (client !== "claude-code" || scope?.kind !== "local" || !credentials) return;
	try {
		const saved = readCredentials(join(homedir(), ".pharaoh", "credentials.json"));
		const serverIndex = args.indexOf("--server");
		const configured = serverIndex < 0 ? undefined : args[serverIndex + 1];
		if (
			!saved ||
			!sameCredentialSnapshot(saved, credentials) ||
			Date.parse(saved.expires_at) <= Date.now() ||
			new URL(saved.sse_url).origin !== server ||
			new URL(configured ?? PROJECT_MEMORY_ORIGIN).origin !== server ||
			!memoryScopeMatches(process.cwd(), scope)
		)
			return;
		const launcher = launcherInfo();
		const entry = runningEntry(fileURLToPath(new URL("./index.js", import.meta.url)));
		if (
			!verifiedCodingClients({
				scope,
				runningLaunch: { command: process.execPath, args: [entry, ...args] },
				requireExactArgs: true,
				requireCurrentFeed: true,
				requireWorktreeHooks: true,
				rejectProjectOverrides: true,
			}).includes(client)
		)
			return;
		reconcileClaudeLinks(
			launcher?.path ??
				fileURLToPath(new URL("../runtime/local-worktree-hook.mjs", import.meta.url)),
			{ scope, viaLauncher: !!launcher, server: configured },
		);
	} catch {
		// Missing or changed setup leaves the native installation alone.
	}
}

/**
 * The proxy services local answers run with, for this process's launch.
 *
 * @returns The user's saved sign-in, the entry registrations name, and the clients that run it
 */
export function localHost(scope?: InstallScope): LocalHost {
	const entry = runningEntry(fileURLToPath(new URL("./index.js", import.meta.url)));
	return {
		signIn: savedSignIn(),
		scope,
		entry,
		desktopApp: process.env.CLAUDE_CODE_ENTRYPOINT === "claude-desktop",
		chat: process.env.CLAUDE_CODE_SESSION_ID,
		managedClients: () =>
			verifiedCodingClients({
				scope,
				runningLaunch: {
					command: process.execPath,
					args: [entry, ...(scope?.kind === "local" ? process.argv.slice(2) : [])],
				},
				rejectProjectOverrides: true,
				projectRoot: process.cwd(),
			}),
	};
}

const SEVERAL_CHECKOUTS =
	"This chat has more than one repo or worktree open, so Handoff can't tell which one to use. Start a chat in the one you want, without the others.";
const UNCHECKED_FOLDER =
	"Pharaoh couldn't check every folder in this chat, so Handoff stopped before using the wrong one. Try again, or start a chat with only the folder you want.";

/**
 * Bind the exact installed launch, including feed flags and server provenance.
 * A global install cannot infer a checkout from the proxy's working directory.
 */
export function handoffHost(
	scope?: InstallScope,
	native?: Pick<NativeFeedRuntime, "codexCheckout">,
): HandoffHost {
	const entry = runningEntry(fileURLToPath(new URL("./index.js", import.meta.url)));
	const args = process.argv.slice(2);
	const value = (key: string) => (args.includes(key) ? args[args.indexOf(key) + 1] : undefined);
	const feed = value("--feed-client"),
		registration = value("--feed-registration"),
		server = value("--server");
	const origin = new URL(server ?? PROJECT_MEMORY_ORIGIN).origin;
	return {
		bind(client, roots) {
			const requiresThread = !roots && (client === "codex" || scope?.kind !== "local");
			if (requiresThread && (feed !== "codex" || !native?.codexCheckout())) return;
			if ((feed || registration) && (feed !== client || !registration)) return;
			const analyzer = installedLocalAnalyzer();
			if (!analyzer) return;
			const found = roots && rootCheckouts(roots, analyzer.reader);
			if (found?.checkouts.length === 0) return;
			const own = scope?.kind === "local" && scope.root;
			const named = found?.checkouts.find(({ root }) => root === own) ?? found?.checkouts[0];
			const cwd = named?.root ?? process.cwd();
			const resolve = () => {
				const evidence = resolveLocalCheckout(cwd, analyzer.reader);
				return evidence.kind === "checkout" ? evidence.checkout : undefined;
			};
			const checkout = named ?? resolve();
			if (!checkout || (scope?.kind === "local" && checkout.root !== scope.root)) return;
			const current = () => {
				const credentials = readCredentials();
				if (!credentials || new URL(credentials.sse_url).origin !== origin) return false;
				if (registration && registration !== readFeedRegistration({ client })) return false;
				if (requiresThread && native?.codexCheckout() !== checkout.root) return false;
				return verifiedCodingClients({
					scope,
					projectRoot: checkout.root,
					runningLaunch: { command: process.execPath, args: [entry, ...args] },
					requiredFeedRegistration: registration,
					requireExactArgs: true,
					requireWorktreeHooks: true,
					rejectProjectOverrides: true,
				}).includes(client);
			};
			if (!current()) return;
			if (found && !found.complete) return { refused: UNCHECKED_FOLDER };
			// Two worktrees of one repo hold different branches, so they count as two. So does a repo
			// without a GitHub remote, which `found` leaves out: the chat may be working there.
			const elsewhere = (uri: string) =>
				uri.startsWith("file:") &&
				(gitFolder(fileURLToPath(uri)) ?? checkout.root) !== checkout.root;
			if (roots?.some(elsewhere)) return { refused: SEVERAL_CHECKOUTS };
			const catalogAccess = async () => {
				const { createHandoffCatalogAccess } = await import("../runtime/handoff-move-command.mjs");
				return createHandoffCatalogAccess({
					analysis: worktreeHookAnalysis,
					entry,
					client,
					server,
					cwd: checkout.root,
					version: getPackageVersion(),
					viaLauncher: !!launcherInfo(),
				});
			};
			const sameCheckout = () => resolve()?.worktreeId === checkout.worktreeId;
			return {
				root: checkout.root,
				requiresThread,
				current,
				async run(request, guard) {
					const [{ runHandoffTasks }, access] = await Promise.all([
						import("../runtime/handoff-tasks.mjs"),
						catalogAccess(),
					]);
					return runHandoffTasks(request, { access, current: () => guard() && sameCheckout() });
				},
				batch:
					client === "codex" && feed === "codex" && registration
						? async (request, thread, guard) => {
								const binding = runtimeUuid(thread) && conversationMemoryBinding("codex", thread);
								// The connection guard checks this registration on every call.
								const active = () => guard() && sameCheckout();
								if (!binding || !active()) return { status: "denied" };
								const [{ runAuthorizedHandoffManager }, obtain] = await Promise.all([
									import("../runtime/handoff.mjs"),
									catalogAccess(),
								]);
								const access = async (): Promise<HandoffManagerSession> => {
									if (!active()) throw Error("Handoff checkout changed");
									const session = await obtain();
									const valid = () =>
										active() &&
										session.current() &&
										session.root === checkout.root &&
										session.client === "codex";
									if (!valid()) throw Error("Handoff checkout changed");
									return {
										...session,
										current: valid,
										confirm: async () => valid() && (await session.confirm()) && valid(),
										withConsent: (action) => session.withConsent(() => valid() && action()),
										...(session.tryWithConsent && {
											tryWithConsent: <T>(action: () => T) =>
												session.tryWithConsent?.(() => valid() && action()),
										}),
										reconcile: async () => valid() && (await session.reconcile()) && valid(),
									};
								};
								return runAuthorizedHandoffManager(request, {
									access,
									nativeSessionRef: binding.sessionRef,
									current: active,
									home: homedir(),
								});
							}
						: undefined,
			};
		},
	};
}

/** The launcher can repair legacy discovery at a native SessionStart only. */
export const repairClaudeSession: ClaudeSessionRepair = (...args) => repairClaudeDiscovery(...args);

/**
 * What the worktree hook command runs with.
 * @public Used by the packaged local-worktree hook through the compiled module.
 */
export const worktreeHookAnalysis: LocalWorktreeAnalysis = {
	visualRequest,
	readFirstPromptDesign,
	resolveLocalCheckout,
	fingerprintLocalSources,
	listLocalCheckoutPaths,
	isLocalSourcePath,
	installedLocalAnalyzer,
	verifiedCodingClients,
	async handoffAuthority(...request) {
		const { rememberHandoffPlan } = await import("../runtime/handoff-tasks.mjs");
		return rememberHandoffPlan(requestHandoffAuthority, ...request);
	},
	handoffCount: requestHandoffCount,
	handoffMirror: requestHandoffMirror,
	sendHandoffList(root, args) {
		const child = spawn(
			process.execPath,
			[fileURLToPath(localEntryUrl()), "handoff", "--send-list", ...args],
			{ cwd: root, detached: true, stdio: "ignore", windowsHide: true },
		);
		// The list stays unsent, and the next save tries again.
		child.on("error", () => {});
		child.unref();
	},
	readHandoffCheckout,
	captureHandoffEvidence,
	resumeHandoffEvidence,
	verifyHandoffSourceTree,
};

/** The release supervisor reconstructs the same registration as the normal CLI. */
export function handoffReleaseHost() {
	return {
		loadCatalog: () => import("../runtime/handoff-move-command.mjs"),
		analysis: worktreeHookAnalysis,
		entry: runningEntry(fileURLToPath(new URL("./index.js", import.meta.url))),
		version: getPackageVersion(),
		viaLauncher: Boolean(launcherInfo()),
	};
}

function clientSettings(file: string) {
	const stat = lstatSync(file);
	if (
		!stat.isFile() ||
		stat.uid !== process.getuid?.() ||
		stat.mode & 0o022 ||
		stat.size > 4 * 1024 * 1024
	)
		throw new Error("Invalid client settings");
	return readFileSync(file, "utf8");
}

/** Check the client’s saved project trust for this exact checkout without granting access. */
export function trustedHandoffProject(client: string, destination: string, home = homedir()) {
	try {
		if (client === "claude-code") {
			const preferences = JSON.parse(clientSettings(join(home, ".claude.json")));
			return preferences.projects?.[destination]?.hasTrustDialogAccepted === true;
		}
		if (client !== "codex") return false;
		const config = parseToml(clientSettings(join(home, ".codex", "config.toml")));
		const projects = config.projects as Record<string, { trust_level?: string }> | undefined;
		return projects?.[destination]?.trust_level === "trusted";
	} catch {
		return false;
	}
}

/** Match the native client's own prior trust decision for the exact destination. */
export function trustedHandoffDestination(
	client: string,
	destination: string,
	home = homedir(),
	hookSettingsPath = join(home, ".codex", "hooks.json"),
): boolean {
	try {
		if (!trustedHandoffProject(client, destination, home)) return false;
		if (client === "claude-code") return true;
		const root = join(home, ".codex");
		const config = parseToml(clientSettings(join(root, "config.toml")));
		// Check the trust records for each Pharaoh slot in the registered hooks file.
		const path = hookSettingsPath;
		if (path !== join(root, "hooks.json") && path !== join(destination, ".codex", "hooks.json"))
			return false;
		const hooks = JSON.parse(clientSettings(path)).hooks;
		const state = (
			config.hooks as
				| { state?: Record<string, { trusted_hash?: unknown; enabled?: boolean }> }
				| undefined
		)?.state;
		let found = false;
		for (const [event, groups] of Object.entries(hooks)) {
			if (!Array.isArray(groups)) return false;
			for (const [i, group] of groups.entries()) {
				for (const [j, hook] of (group.hooks ?? []).entries()) {
					if (!JSON.stringify([hook.command, hook.args]).includes("--pharaoh-local-worktree-v1"))
						continue;
					found = true;
					const name = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
					const approval = state?.[`${path}:${name}:${i}:${j}`];
					if (
						!approval ||
						approval.enabled === false ||
						hook.type !== "command" ||
						typeof hook.command !== "string" ||
						!Number.isSafeInteger(hook.timeout) ||
						Object.keys(hook).some((key) => !["type", "command", "timeout"].includes(key))
					)
						return false;
					// Codex 0.177 hashes the sorted, normalized declaration for one slot.
					const short = event === "Interrupt" || event === "SessionEnd";
					const identity = {
						event_name: name,
						hooks: [
							{
								async: false,
								command: hook.command,
								timeout: Math.max(1, short ? Math.min(3, hook.timeout) : hook.timeout),
								type: "command",
							},
						],
						...(group.matcher && { matcher: group.matcher }),
					};
					const expected =
						"sha256:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
					if (approval.trusted_hash !== expected) return false;
				}
			}
		}
		return found;
	} catch {
		return false;
	}
}
