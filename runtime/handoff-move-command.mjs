import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as api from "../project-memory/memory-api.mjs";
import { readHookPreferences } from "../project-memory/preferences.mjs";
import { legacyMemoryHooksMayRun } from "../project-memory/user-target.mjs";
import * as handoff from "./handoff.mjs";
import { LAUNCHER_NAME, readPointer, usableVersion } from "./launcher-v1.mjs";
import { localWorktreeDiagnosticsReady } from "./local-worktree-hook.mjs";
import { handoffHooksRegistered } from "./runtime-hooks.mjs";
import { runtimeScopeArguments } from "./runtime-scope.mjs";
import { ensurePrivateDirectory, privatePath, readRuntimeJSON } from "./runtime-storage.mjs";

const usage = [
	"pharaoh-mcp handoff export <checkpoint-pin> <file> [--client codex|claude-code]",
	"pharaoh-mcp handoff import <file> [--client codex|claude-code]",
	"Run in the source checkout for export or the destination checkout for import. Choose a private folder for the file.",
].join("\n");
const checkpointPin = /^[\w-]{32}$/;

class MoveError extends Error {}
function unavailable() {
	throw new MoveError("Handoff needs a current Premium sign-in and access to this checkout.");
}

function registration({ analysis, client, checkout, home, env, entry, viaLauncher, server }) {
	const hook = viaLauncher
		? entry
		: fileURLToPath(new URL("./local-worktree-hook.mjs", import.meta.url));
	const preferences = readHookPreferences(home);
	for (const scope of [{ kind: "local", root: checkout.root }, { kind: "global" }]) {
		const options = { home, env, scope, server, viaLauncher, projectRoot: checkout.root };
		const managed = analysis.verifiedCodingClients({
			...options,
			rejectProjectOverrides: true,
			runningLaunch: {
				command: process.execPath,
				args: [entry, ...(server ? ["--server", server] : []), ...runtimeScopeArguments(scope)],
			},
		});
		const candidates = client ? managed.filter((name) => name === client) : managed;
		if (!candidates.length) continue;
		const enabled = (name) =>
			preferences[name]?.capture !== false && preferences[name]?.memory !== false;
		if (!client && candidates.some((name) => enabled(name) !== enabled(candidates[0]))) {
			throw Object.assign(new MoveError("Choose a client for this move."), {
				code: "choose-client",
			});
		}
		const selected = candidates.find(
			(name) =>
				enabled(name) &&
				handoffHooksRegistered(name, hook, options) &&
				!legacyMemoryHooksMayRun(name, checkout.root, { ensurePrivateDirectory, privatePath }),
		);
		if (!selected || !localWorktreeDiagnosticsReady(home, scope)) unavailable();
		return { client: selected, scope, entry };
	}
}

function registeredSetup(options, version) {
	const direct = registration(options);
	if (direct) return direct;
	if (options.viaLauncher || !version) unavailable();
	const root = join(options.home, ".pharaoh", "runtimes", "mcp");
	if (readPointer(root, "current.json")?.version !== version) unavailable();
	const installed = usableVersion(root, version);
	if (
		!installed ||
		!lstatSync(join(dirname(installed), "../runtime/handoff-move-command.mjs"), {
			throwIfNoEntry: false,
		})?.isFile()
	)
		unavailable();
	return (
		registration({ ...options, entry: join(root, LAUNCHER_NAME), viaLauncher: true }) ??
		unavailable()
	);
}

export function createHandoffMoveAccess(deps) {
	return verifiedAccess(deps, false);
}

export function createHandoffCatalogAccess(deps) {
	return verifiedAccess(deps, true);
}

function verifiedAccess(
	{
		analysis,
		entry,
		version,
		viaLauncher = false,
		home = homedir(),
		cwd = process.cwd(),
		env = process.env,
		client,
		server,
		fetcher,
	},
	catalog,
) {
	return async () => {
		const analyzer = analysis.installedLocalAnalyzer();
		if (!analyzer) unavailable();
		const resolve = () => analysis.resolveLocalCheckout(cwd, analyzer.reader).checkout;
		const checkout = resolve();
		if (!checkout) unavailable();
		const setup = () =>
			registeredSetup(
				{ analysis, checkout, home, env, entry, viaLauncher, server, client },
				version,
			);
		const selected = setup();
		const credentialsAt = () => {
			privatePath(join(home, ".pharaoh"), true);
			return readRuntimeJSON(join(home, ".pharaoh", "credentials.json"), 65536);
		};
		const credentials = credentialsAt();
		const origin = new URL(server ?? api.PROJECT_MEMORY_ORIGIN).origin;
		if (!credentials || new URL(credentials.sse_url).origin !== origin) unavailable();
		const localCurrent = () => {
			const now = resolve();
			return (
				now?.worktreeId === checkout.worktreeId &&
				now.repoSlug === checkout.repoSlug &&
				JSON.stringify(setup()) === JSON.stringify(selected) &&
				Date.parse(credentials.expires_at) > Date.now() &&
				JSON.stringify(credentialsAt()) === JSON.stringify(credentials)
			);
		};
		const request = { server, timeoutMs: 5000, fetcher };
		const authority = await api.requestHandoffAuthority(checkout.repoSlug, credentials, request);
		const live = () => analysis.readHandoffCheckout(checkout, analyzer, AbortSignal.timeout(4000));
		const first = live();
		if (
			!authority ||
			(!catalog && !authority.canOpen) ||
			!first?.branch ||
			!first.head ||
			!localCurrent()
		)
			unavailable();
		const consentFor = catalog ? handoff.handoffCatalogConsent : handoff.handoffMoveConsent;
		const consent = await consentFor({
			...selected,
			home,
			origin,
			checkout,
			authority,
			branch: first.branch,
			current: () => {
				if (!localCurrent()) return false;
				const identity = live();
				return (
					identity?.worktreeId === checkout.worktreeId &&
					identity.branch === first.branch &&
					identity.head === first.head
				);
			},
		});
		if (!consent) unavailable();
		const current = () => localCurrent() && consent.current();
		if (catalog) {
			const valid = () => {
				if (!current()) return false;
				const now = live();
				return (
					now?.worktreeId === checkout.worktreeId &&
					now.branch === first.branch &&
					now.head === first.head
				);
			};
			const { taskScope, generation } = consent;
			const confirm = async () => {
				if (!valid()) return false;
				const latest = await api.requestHandoffAuthority(checkout.repoSlug, credentials, request);
				return JSON.stringify(latest) === JSON.stringify(authority) && valid();
			};
			return {
				home,
				taskScope,
				generation,
				head: first.head,
				canOpen: authority.canOpen,
				current: valid,
				confirm,
				withConsent: (action) => consent.withConsent(() => valid() && action()),
				reconcile: () =>
					handoff.reconcileHandoff(taskScope, home, async (manifest, getManifest) => {
						const canSend = () =>
							valid() &&
							JSON.stringify(getManifest(taskScope, { home })) === JSON.stringify(manifest);
						if (!canSend()) return false;
						const { status } = await api.requestHandoffMirror(
							checkout.repoSlug,
							authority,
							manifest,
							credentials,
							{ ...request, canSend },
						);
						return ["mirrored", "unchanged"].includes(status) && canSend();
					}),
			};
		}
		return {
			home,
			taskScope: consent.taskScope,
			generation: consent.generation,
			current,
			identity() {
				if (!current()) return;
				const identity = live();
				if (identity?.worktreeId === checkout.worktreeId)
					return {
						...identity,
						root: checkout.root,
						repo: checkout.repoSlug,
						githubRepoId: authority.githubRepoId,
					};
			},
			withConsent: (action) => consent.withConsent(() => current() && action()),
			sourceTreeVerified: (head) =>
				current() &&
				analysis.verifyHandoffSourceTree(checkout, analyzer, head, AbortSignal.timeout(2500)),
			capture: () =>
				analysis.captureHandoffEvidence(checkout, analyzer, AbortSignal.timeout(10000)),
			receipt: (digest, proof) =>
				api.requestHandoffReceipt(checkout.repoSlug, authority, digest, proof, credentials, {
					...request,
					canSend: current,
				}),
		};
	};
}

export async function runHandoffTaskCommand(args, deps) {
	const params = {};
	const command = [];
	let pins = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--") pins = true;
		if (!pins && ["--client", "--server"].includes(arg)) {
			const key = arg.slice(2);
			const value = args[++i];
			if (
				!value ||
				Object.hasOwn(params, key) ||
				(key === "client" && !["codex", "claude-code"].includes(value))
			)
				return 2;
			if (key === "server" && !URL.canParse(value)) return 2;
			params[key] = value;
		} else command.push(arg);
	}
	const { runHandoffPicker } = await import("./handoff-picker.mjs");
	const { runHandoffTasks } = await import("./handoff-tasks.mjs");
	const access = createHandoffCatalogAccess({ ...deps, ...params });
	let active = true;
	try {
		return await runHandoffPicker(command, (request) =>
			runHandoffTasks(request, { access, current: () => active }),
		);
	} finally {
		active = false;
	}
}

export async function runHandoffMoveCommand(args, deps) {
	if (args.length === 0 || args.includes("--help")) {
		process.stdout.write(`${usage}\n`);
		return args.length ? 0 : 2;
	}
	let operator;
	try {
		// In the documented export form this slot is a pin, even when base64url starts with a dash.
		const dashPin = args[0] === "export" && args[1]?.startsWith("-") && checkpointPin.test(args[1]);
		const { positionals, values } = parseArgs({
			args: dashPin ? [args[0], ...args.slice(2)] : args,
			allowPositionals: true,
			options: {
				client: { type: "string" },
				server: { type: "string" },
			},
		});
		if (dashPin) positionals.splice(1, 0, args[1]);
		const [operation] = positionals;
		if (
			(values.client && !["codex", "claude-code"].includes(values.client)) ||
			!(
				(operation === "import" && positionals.length === 2) ||
				(operation === "export" && positionals.length === 3 && checkpointPin.test(positionals[1]))
			)
		)
			throw new MoveError(usage);
		const { runHandoffMove, createMoveOperator } = await import("./handoff-move.mjs");
		operator = await createMoveOperator();
		const result = await runHandoffMove({
			operation,
			pin: operation === "export" ? positionals[1] : undefined,
			path: positionals.at(-1),
			access: createHandoffMoveAccess({ ...deps, ...values }),
			operator,
		});
		return ["exported", "imported", "cancelled"].includes(result?.status) ? 0 : 1;
	} catch (error) {
		process.stderr.write(
			`${error instanceof MoveError ? error.message : "Handoff could not finish. Check the terminal, sign-in, and checkout, then try again."}\n`,
		);
		return 1;
	} finally {
		operator?.close?.();
	}
}
