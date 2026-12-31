import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { DETACHED_SCOPE, projectHandoff } from "../project-memory/handoff-store.mjs";
import { sessionLocalSensitivity } from "../project-memory/local.mjs";
import * as api from "../project-memory/memory-api.mjs";
import { readHookPreferences } from "../project-memory/preferences.mjs";
import { legacyMemoryHooksMayRun } from "../project-memory/user-target.mjs";
import * as handoff from "./handoff.mjs";
import { NO_BRANCH, REBASING } from "./handoff-tasks.mjs";
import { LAUNCHER_NAME, readPointer, usableVersion } from "./launcher-v1.mjs";
import { localWorktreeBinding, localWorktreeDiagnosticsReady } from "./local-worktree-hook.mjs";
import { handoffHooksRegistered } from "./runtime-hooks.mjs";
import { runtimeScopeArguments, runtimeSettingsPath } from "./runtime-scope.mjs";
import { ensurePrivateDirectory, privatePath, readRuntimeJSON } from "./runtime-storage.mjs";

const usage = [
	"pharaoh-mcp handoff recover <checkpoint-pin> [--client codex|claude-code]",
	"pharaoh-mcp handoff export <checkpoint-pin> <file> [--client codex|claude-code]",
	"pharaoh-mcp handoff import <file> [--client codex|claude-code]",
	"pharaoh-mcp handoff project challenge <request> --from <root-pin>",
	"pharaoh-mcp handoff project challenge <request> --return <parked-pin>",
	"pharaoh-mcp handoff project export <root-pin> <request> <file>",
	"pharaoh-mcp handoff project import <file>",
	"pharaoh-mcp handoff project return <project-ref> <request> <file>",
	"pharaoh-mcp handoff project retry <parked-pin> <new-file>",
	"Create the request in the receiving checkout. Carry it to the sender, then bring the reviewed file back. Transfer Git edits separately.",
	"Run in the source checkout for export or the destination checkout for import. Choose a private folder for the file.",
].join("\n");
const checkpointPin = /^[\w-]{32}$/;

class MoveError extends Error {}
function unavailable() {
	throw new MoveError("Handoff needs a current Premium sign-in and access to this checkout.");
}

function registration({
	analysis,
	client,
	checkout,
	home,
	env,
	entry,
	viaLauncher,
	server,
	managedDestination,
}) {
	const hook = viaLauncher
		? entry
		: fileURLToPath(new URL("./local-worktree-hook.mjs", import.meta.url));
	const preferences = readHookPreferences(home);
	for (const scope of [{ kind: "local", root: checkout.root }, { kind: "global" }]) {
		const options = {
			home,
			env,
			scope,
			server,
			viaLauncher,
			projectRoot: checkout.root,
			managedDestination,
		};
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

// One preflight group may overlap the exact same repository reads. A fresh
// group is used for dispatch after discovery. No response survives a read,
// and confirmation cannot join the initial read.
async function readAuthority(group, phase, repo, credentials, request) {
	const read = () => api.requestHandoffAuthority(repo, credentials, request);
	if (!group) return read();
	const { home, server, background, fetcher } = request;
	const identity = { repo, credentials, home, server, background, fetcher };
	const active = group[phase];
	if (active) {
		if (!isDeepStrictEqual(active.identity, identity) || !request.canSend()) unavailable();
		return active.pending;
	}
	const pending = read();
	group[phase] = { identity, pending };
	try {
		return await pending;
	} finally {
		delete group[phase];
	}
}

function verifiedAccess(
	{
		analysis,
		readProjectEditProof,
		entry,
		version,
		viaLauncher = false,
		managedDestination = false,
		needsBranch,
		home = homedir(),
		cwd = process.cwd(),
		env = process.env,
		client,
		server,
		fetcher,
		rateClock,
		launchId,
		preflight,
		background = false,
		conversation,
	},
	catalog,
) {
	// Files and workers carry work between checkouts by its branch.
	const branchOnly = needsBranch ?? !catalog;
	return async () => {
		const analyzer = analysis.installedLocalAnalyzer();
		if (!analyzer) unavailable();
		const resolve = () => analysis.resolveLocalCheckout(cwd, analyzer.reader).checkout;
		const checkout = resolve();
		if (!checkout) unavailable();
		const setup = () =>
			registeredSetup(
				{ analysis, checkout, home, env, entry, viaLauncher, server, client, managedDestination },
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
		const localCurrent = (checkingHead = false) => {
			// A live HEAD read already re-resolves the root and validates its
			// origin and worktree identity. A nested cwd still needs its own check.
			const now = checkingHead && cwd === checkout.root ? checkout : resolve();
			return (
				now?.worktreeId === checkout.worktreeId &&
				now.repoSlug === checkout.repoSlug &&
				(!conversation || sessionLocalSensitivity(conversation, { home }) !== "unknown") &&
				JSON.stringify(setup()) === JSON.stringify(selected) &&
				Date.parse(credentials.expires_at) > Date.now() &&
				JSON.stringify(credentialsAt()) === JSON.stringify(credentials)
			);
		};
		const request = {
			server,
			timeoutMs: 5000,
			fetcher,
			home,
			rateClock,
			launchId,
			background,
			canSend: localCurrent,
		};
		const authority = await readAuthority(
			preflight,
			"initial",
			checkout.repoSlug,
			credentials,
			request,
		);
		const live = () => analysis.readHandoffCheckout(checkout, analyzer, AbortSignal.timeout(4000));
		const first = live();
		// Access is settled first, so a refused sign-in is never reported as a missing branch.
		if (
			authority &&
			(catalog || authority.canOpen) &&
			!managedDestination &&
			first?.branch === null &&
			first.head &&
			(branchOnly || first.rebasing) &&
			localCurrent(true)
		)
			throw first.rebasing
				? Object.assign(new MoveError(REBASING), { code: "rebasing" })
				: Object.assign(new MoveError(NO_BRANCH), { code: "no-branch" });
		if (
			!authority ||
			(!catalog && !authority.canOpen) ||
			(!first?.branch && first?.branch !== null) ||
			!first.head ||
			!localCurrent(true)
		)
			unavailable();
		const atOriginalHead = () => {
			if (!localCurrent(true)) return false;
			const now = live();
			return (
				now?.worktreeId === checkout.worktreeId &&
				now.branch === first.branch &&
				now.head === first.head &&
				now.rebasing === first.rebasing
			);
		};
		const consentFor = catalog ? handoff.handoffCatalogConsent : handoff.handoffMoveConsent;
		const consent = await consentFor({
			...selected,
			home,
			origin,
			checkout,
			authority,
			branch: first.branch ?? (managedDestination ? `detached@${first.head}` : DETACHED_SCOPE),
			current: atOriginalHead,
		});
		if (!consent) unavailable();
		const current = () => localCurrent() && consent.current();
		if (catalog) {
			const valid = () => consent.current() && atOriginalHead();
			const { taskScope, generation } = consent;
			const confirm = async () => {
				if (!valid()) return false;
				const latest = await readAuthority(
					preflight,
					"confirmation",
					checkout.repoSlug,
					credentials,
					request,
				);
				return JSON.stringify(latest) === JSON.stringify(authority) && valid();
			};
			let mirrorFailure;
			const publish = async (manifest, getManifest) => {
				const canSend = () =>
					valid() && JSON.stringify(getManifest(taskScope, { home })) === JSON.stringify(manifest);
				if (!canSend()) return false;
				try {
					const { status } = await api.requestHandoffMirror(
						checkout.repoSlug,
						authority,
						manifest,
						credentials,
						{ ...request, canSend },
					);
					if (status === "stale") mirrorFailure = "stale";
					return ["mirrored", "unchanged"].includes(status) && canSend();
				} catch (error) {
					if (error instanceof api.PilotError && error.mirrorFailure) {
						mirrorFailure = error.mirrorFailure;
						if (mirrorFailure === "conflict" && canSend() && (await confirm()) && canSend())
							return "conflict";
					}
					return false;
				}
			};
			return {
				home,
				root: checkout.root,
				client: selected.client,
				projectLocal: selected.scope.kind === "local",
				hookSettingsPath: runtimeSettingsPath(selected.client, {
					home,
					env,
					scope: selected.scope,
				}),
				nativeReady: Boolean(
					localWorktreeBinding(selected.client, selected.entry, credentials, selected.scope),
				),
				server,
				taskScope,
				generation,
				head: first.head,
				pendingSignIn: () =>
					credentials.runtime_session ??
					credentials.project_memory_session ??
					credentials.native_feed_generation,
				canOpen: authority.canOpen,
				current: valid,
				confirm,
				tryWithConsent: (action) => consent.tryWithConsent(() => valid() && action()),
				withConsent: (action) => consent.withConsent(() => valid() && action()),
				mirrorFailure: () => mirrorFailure,
				pass: () =>
					handoff.handoffListPass({
						home,
						localInstallation: consent.taskScope.localInstallation,
						server,
						checkout,
						client: selected.client,
						owner: consent.owner,
						generation,
						credentials,
					}),
				async reconcile() {
					mirrorFailure = undefined;
					try {
						if (await handoff.reconcileHandoff(taskScope, home, publish)) {
							mirrorFailure = undefined;
							return true;
						}
					} catch {
						// A lost mirror reply cannot undo the durable local close.
					}
					mirrorFailure ??= "unavailable";
					return false;
				},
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
			project: (action) => projectHandoff(consent.taskScope, action, { home, current }),
			editProof: (identity, required) =>
				current() && readProjectEditProof?.(checkout, analyzer.reader, identity, required),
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

/**
 * Send one checkout's task list after the hook that saved a task has answered. The save is already
 * on this device. Every check runs again here, and an unsent list goes with the next save or resume.
 */
export async function runHandoffListCommand([client, target, sessionRef, server], deps) {
	const home = deps.home ?? homedir();
	// In an outage or a full request window, leave the next requests to edits that need them.
	if (api.handoffWindowDelay({ home, rateClock: deps.rateClock }, 2) > 1_000) return;
	const access = createHandoffCatalogAccess({
		...deps,
		client,
		server,
		background: true,
		conversation: { client, sessionRef },
	});
	const session = await access();
	const { taskScope, generation } = session;
	// Another account, checkout, branch or choice has its own list. Never send it in this one's place.
	if (handoff.handoffListTarget(taskScope, generation) !== target) return;
	const pass = session.pass();
	const id = pass.read()?.id;
	const list = handoff.handoffListDigest(taskScope, home);
	const sent = (await session.reconcile()) && handoff.handoffListDigest(taskScope, home) === list;
	// An unsent list is free for the next save to send at once.
	if (id) pass.mark(id, sent ? list : undefined);
}

function catalogCommandArgs(args) {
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
				return;
			if (key === "server" && !URL.canParse(value)) return;
			params[key] = value;
		} else command.push(arg);
	}
	return { params, command };
}

export async function runHandoffTaskCommand(args, deps) {
	const parsed = catalogCommandArgs(args);
	if (!parsed) return 2;
	const { params, command } = parsed;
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

function parseMove(args) {
	const project = args[0] === "project";
	const tokens = project ? args.slice(1) : args.slice();
	// Pins are base64url and can start with dashes, including a return pin.
	const hasPin =
		["export", "return", "retry", "recover"].includes(tokens[0]) && checkpointPin.test(tokens[1]);
	const firstPin = hasPin ? tokens.splice(1, 1)[0] : undefined;
	for (const key of ["--from", "--return"]) {
		const flag = tokens.indexOf(key);
		if (flag >= 0 && checkpointPin.test(tokens[flag + 1]))
			tokens.splice(flag, 2, key + "=" + tokens[flag + 1]);
	}
	const { positionals, values } = parseArgs({
		args: tokens,
		allowPositionals: true,
		options: {
			client: { type: "string" },
			server: { type: "string" },
			return: { type: "string", multiple: true },
			from: { type: "string", multiple: true },
		},
	});
	const [operation, ...paths] = positionals;
	const pin =
		firstPin ??
		(["export", "return", "retry", "recover"].includes(operation) && checkpointPin.test(paths[0])
			? paths.shift()
			: undefined);
	const { return: returns, from, ...options } = values;
	const bindings = [...(returns ?? []), ...(from ?? [])];
	if (values.client && !["codex", "claude-code"].includes(values.client))
		throw new MoveError(usage);
	if (
		project && operation === "challenge"
			? bindings.length !== 1 || !checkpointPin.test(bindings[0])
			: bindings.length !== 0
	)
		throw new MoveError(usage);
	if (!project) {
		if (operation === "recover" && pin && !paths.length)
			return { command: { operation, pin }, options };
		if (paths.length !== 1 || !(operation === "import" || (operation === "export" && pin)))
			throw new MoveError(usage);
		return { command: { operation, pin, path: paths[0] }, options };
	}
	const outgoing = operation === "export" || operation === "return";
	if (
		outgoing
			? !pin || paths.length !== 2 || paths[0] === paths[1]
			: paths.length !== 1 ||
				!(operation === "challenge" || operation === "import" || (operation === "retry" && pin))
	)
		throw new MoveError(usage);
	return {
		command: {
			operation: "project",
			project: operation,
			pin: pin ?? returns?.[0],
			from: from?.[0],
			request: outgoing ? paths[0] : undefined,
			path: paths.at(-1),
		},
		options,
	};
}

export async function runHandoffMoveCommand(args, deps) {
	if (args.length === 0 || args.includes("--help")) {
		process.stdout.write(`${usage}\n`);
		return args.length ? 0 : 2;
	}
	let operator;
	try {
		const { command, options } = parseMove(args);
		const { runHandoffMove, createMoveOperator } = await import("./handoff-move.mjs");
		operator = await createMoveOperator();
		const result = await runHandoffMove({
			...command,
			access: createHandoffMoveAccess({
				...deps,
				...options,
				needsBranch: command.operation !== "recover",
			}),
			operator,
		});
		return ["exported", "imported", "cancelled", "challenge", "recovered"].includes(result?.status)
			? 0
			: 1;
	} catch (error) {
		process.stderr.write(
			`${error instanceof MoveError ? error.message : "Handoff could not finish. Check the terminal, sign-in, and checkout, then try again."}\n`,
		);
		return 1;
	} finally {
		operator?.close?.();
	}
}

async function chooseManagerTasks(access) {
	const { pickHandoffTasks } = await import("./handoff-picker.mjs");
	const { runHandoffTasks } = await import("./handoff-tasks.mjs");
	const { createInterface } = await import("node:readline/promises");
	const run = (request) => runHandoffTasks(request, { access });
	const reject = (result) => {
		const reason = result.status === "ok" ? "denied" : result.status;
		const message = result.message ?? "Check your access and select the tasks again.";
		process.stderr.write(`Handoff selection ${reason}. ${message}\n`);
		return 1;
	};
	// All tabs filter the same version. Do not hide later states beyond page one.
	const page = await run({ action: "list" });
	if (page.status !== "ok" || !page.canOpen) return reject(page);
	const tasks = [...(page.tasks ?? [])];
	let cursor = page.nextCursor;
	while (cursor) {
		const next = await run({ action: "list", cursor, version: page.version });
		if (next.status !== "ok" || !next.canOpen) return reject(next);
		if (next.version !== page.version || next.nextCursor === cursor)
			return reject({ status: "stale" });
		tasks.push(...(next.tasks ?? []));
		cursor = next.nextCursor;
	}
	const selection = await pickHandoffTasks({ ...page, tasks, nextCursor: undefined }, run);
	if (!selection) return 0;
	if (selection.status !== "ok" || selection.canOpen === false) return reject(selection);
	if (!selection.tasks?.length && selection.message) {
		process.stdout.write(selection.message + "\n");
		return 0;
	}
	if (
		!selection.canOpen ||
		!selection.tasks?.length ||
		!selection.tasks.every((task) => task.command)
	)
		return reject(selection);
	const terminal = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const provider = (
			await terminal.question(
				"Prepare isolated checkouts for which worker (codex or claude-code)? ",
			)
		).trim();
		if (!["codex", "claude-code"].includes(provider)) return 2;
		const request = {
			action: "prepare",
			provider,
			pins: selection.tasks.map((task) => task.pin),
			version: selection.version,
		};
		const plan = await handoff.runAuthorizedHandoffManager(request, {
			access,
			rootIntent: () => request,
		});
		process.stdout.write((plan.message ?? plan.status) + "\n");
		if (plan.status !== "ok") return 1;
		if ((await terminal.question("Type start to launch this selection: ")).trim() !== "start")
			return 0;
		const start = { action: "start", runId: plan.runId };
		const result = await handoff.runAuthorizedHandoffManager(start, {
			access,
			rootIntent: () => start,
		});
		process.stdout.write((result.message ?? result.status) + "\n");
		return result.status === "ok" ? 0 : 1;
	} finally {
		terminal.close();
	}
}

export async function runHandoffManagerCommand(args, deps) {
	const help = [
		"pharaoh-mcp handoff manager  (choose tasks, review destinations, then start)",
		"pharaoh-mcp handoff manager prepare codex|claude-code VERSION PIN... [--parent CHILD_NUMBER PARENT_NUMBER] | start RUN_ID",
		"pharaoh-mcp handoff manager prepare codex VERSION FIRST_PIN SECOND_PIN --after-commit 2 1   (require a verified local commit from task 1 before starting task 2)",
		"pharaoh-mcp handoff manager status [RUN_ID [all | selected PIN...]]",
		"pharaoh-mcp handoff manager pause|recover|retry RUN_ID",
		"pharaoh-mcp handoff manager review|handback|finish RUN_ID CURRENT_PIN  (after reviewing all uncovered commands and external effects)",
		"pharaoh-mcp handoff manager dispatch RUN_ID codex|claude-code VERSION PIN DESTINATION [PIN DESTINATION ...]",
		"Use an absolute path to each isolated worktree. Dispatch grants launch permission for those exact pins and that client.",
	].join("\n");
	if (args.length === 1 && args[0] === "--help") {
		process.stdout.write(help + "\n");
		return 0;
	}
	const { parseManagerArgs } = await import("./handoff-manager.mjs");
	const parsed = catalogCommandArgs(args);
	if (parsed && !parsed.command.length && process.stdin.isTTY && process.stdout.isTTY)
		return chooseManagerTasks(
			createHandoffCatalogAccess({ ...deps, ...parsed.params, needsBranch: true }),
		);
	const request = parsed && parseManagerArgs(parsed.command);
	if (!request) {
		process.stderr.write(help + "\n");
		return 2;
	}
	const verify = createHandoffCatalogAccess({ ...deps, ...parsed.params, needsBranch: true });
	let refusal;
	const access = () =>
		verify().catch((error) => {
			if (["no-branch", "rebasing"].includes(error?.code)) refusal = error.message;
			throw error;
		});
	const managed = await handoff.runAuthorizedHandoffManager(request, {
		access,
		rootIntent: () => parseManagerArgs(parsed.command),
	});
	// The manager reports any failed check as "unavailable". Say which one it was.
	const result = refusal ? { status: "unavailable", message: refusal } : managed;
	process.stdout.write(
		(process.stdout.isTTY && result.message ? result.message : JSON.stringify(result)) + "\n",
	);
	return result.status === "ok" ? 0 : 1;
}
