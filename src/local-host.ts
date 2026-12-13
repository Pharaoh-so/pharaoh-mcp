/**
 * Composition root for saved-worktree answers. It hands src/local the proxy
 * services it runs with (the saved sign-in, the launch entry, the managed
 * clients), and hands runtime/local-worktree-hook.mjs's hook command its
 * compiled analysis, which the hook loads from this file's place in the build.
 * So neither src/local nor runtime/ imports anything above it.
 */
import { fileURLToPath } from "node:url";
import {
	PROJECT_MEMORY_ORIGIN,
	requestHandoffAuthority,
	requestHandoffCount,
	requestHandoffMirror,
} from "../project-memory/memory-api.mjs";
import { readFeedRegistration } from "../runtime/feed-identity.mjs";
import type { LocalWorktreeAnalysis } from "../runtime/local-worktree-hook.mjs";
import { verifiedCodingClients } from "./client-install.js";
import { readCredentials } from "./credentials.js";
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
} from "./local/scope.js";
import { isLocalSourcePath } from "./local/snapshot.js";
import { installedLocalAnalyzer } from "./local/worker-host.js";
import type { NativeFeedRuntime } from "./native-feed.js";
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
		bind(client, root) {
			const requiresThread = !root && (client === "codex" || scope?.kind !== "local");
			if (requiresThread && (feed !== "codex" || !native?.codexCheckout())) return;
			if ((feed || registration) && (feed !== client || !registration)) return;
			const cwd = root ? fileURLToPath(root) : process.cwd();
			const analyzer = installedLocalAnalyzer();
			if (!analyzer) return;
			const resolve = () => {
				const evidence = resolveLocalCheckout(cwd, analyzer.reader);
				return evidence.kind === "checkout" ? evidence.checkout : undefined;
			};
			const checkout = resolve();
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
			return {
				root: checkout.root,
				requiresThread,
				current,
				async run(request, guard) {
					const [{ runHandoffTasks }, { createHandoffCatalogAccess }] = await Promise.all([
						import("../runtime/handoff-tasks.mjs"),
						import("../runtime/handoff-move-command.mjs"),
					]);
					const access = createHandoffCatalogAccess({
						analysis: worktreeHookAnalysis,
						entry,
						client,
						server,
						cwd: checkout.root,
						version: getPackageVersion(),
						viaLauncher: !!launcherInfo(),
					});
					return runHandoffTasks(request, {
						access,
						current: () => guard() && resolve()?.worktreeId === checkout.worktreeId,
					});
				},
			};
		},
	};
}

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
	handoffAuthority: requestHandoffAuthority,
	handoffCount: requestHandoffCount,
	handoffMirror: requestHandoffMirror,
	readHandoffCheckout,
	captureHandoffEvidence,
	resumeHandoffEvidence,
	verifyHandoffSourceTree,
};
