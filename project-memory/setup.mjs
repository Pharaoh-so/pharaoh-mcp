import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	bundledHook,
	compatibleMemoryPin,
	installMemoryBundle,
	packagedMemoryBundle,
	privateMemoryPath,
	readBoundedFile,
} from "./bundle.mjs";
import { changeReviewPluginNeedsRepair, syncChangeReviewPlugin } from "./change-review-plugin.mjs";
import {
	assertMemoryActivationCompatible,
	hasOtherActiveMemoryClient,
	memoryClientRoot,
	readActiveMemoryClients,
	readHookSettings,
	readMemoryActivations,
} from "./client-settings.mjs";
import {
	clearDiagnosticQueue,
	diagnosticsPolicyEligible,
	revokeDiagnosticConsent,
} from "./diagnostics-collector.mjs";
import { listedOff, memoryOff } from "./graph-cues.mjs";
import {
	hasCaptureHook,
	hasChangeReviewHooks,
	hasCodexLauncherHooks,
	hasCodexMemoryEntries,
	hasLegacyHooks,
	hasMemoryCueHook,
	hasStructuralCueHooks,
	hasUserHookMode,
	hasUserHooks,
	portableHookPath,
	portableHookReady,
	repairUserHooks,
	stableNode,
	updateHooks,
	updateUserHooks,
	validHookTransition,
	verifyPortableClaudeHooks,
} from "./hook-config.mjs";
import {
	ensureLocalPrivatePaths,
	memoryActivePath,
	memoryInstallScope,
	memorySettingsPath,
} from "./install-scope.mjs";
import { atomicWrite, checkout, git, gitTimeouts, hasMemoryGit, shellWord } from "./local.mjs";
import {
	requestHandoffAuthority,
	requestMemory,
	requestMemoryPolicy,
	requestMemoryReadiness,
} from "./memory-api.mjs";
import {
	changeReviewEnabled,
	MEMORY_HOOK_CLIENTS,
	memoryHookStateForClient,
	nativeMemoryClient,
	readHookPreferences,
	withMemoryInstallLock,
	writeHookPreferences,
} from "./preferences.mjs";
import {
	checkoutMemoryHint,
	hasAcceptedCommit,
	legacySettingsPath,
	projectMemoryHint,
} from "./user-target.mjs";

function userSettings(client, home, env, scope) {
	return memorySettingsPath(client, home, env, scope);
}

function canonicalSettingsPath(path) {
	try {
		return realpathSync(path);
	} catch (error) {
		const parent = dirname(path);
		if (error.code !== "ENOENT" || parent === path) throw error;
		// Even a missing settings file can be under a linked ancestor.
		return join(canonicalSettingsPath(parent), basename(path));
	}
}

function inspectSettings(path) {
	const resolved = canonicalSettingsPath(path);
	return { path, resolved, config: readHookSettings(resolved) };
}

function writeSettings(
	{ path, resolved, config },
	next,
	target,
	requireIgnored = false,
	scope,
	verify,
) {
	if (JSON.stringify(config) === JSON.stringify(next)) return;
	if (requireIgnored && path !== resolved)
		throw new Error("The checkout hook settings are linked.");
	if (target) {
		const location = relative(target.root, resolved);
		if (
			location &&
			location !== ".." &&
			!location.startsWith(`..${sep}`) &&
			!isAbsolute(location)
		) {
			if (git(target.root, "ls-files", "--", `:(literal)${location}`))
				throw new Error("The checkout hook settings are tracked.");
			if (requireIgnored) git(target.root, "check-ignore", "--quiet", "--no-index", "--", location);
		}
	}
	const directory = dirname(path);
	const file = lstatSync(path, { throwIfNoEntry: false });
	if (file && !file.isFile()) throw new Error("The hook settings are linked.");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const info = lstatSync(directory);
	if (!info.isDirectory() || info.uid !== process.getuid?.())
		throw new Error("Client settings directory is not owner-controlled.");
	atomicWrite(resolved, `${JSON.stringify(next, null, "\t")}\n`, (temporary) => {
		ensureLocalPrivatePaths(scope, [temporary]);
		verify?.();
	});
}

function migrateCheckout(client, target, notices) {
	if (!target) return;
	let known = false;
	try {
		const settings = inspectSettings(legacySettingsPath(client, target.root));
		known = hasLegacyHooks(settings.config, client, target.root);
		if (known)
			writeSettings(settings, updateHooks(settings.config, client, target, true), target, true);
	} catch {
		if (known)
			notices.push(
				`Pharaoh: the earlier ${client} checkout hook remains in place for this checkout.`,
			);
	}
}

const LAUNCHER_SOURCE = new URL("../runtime/launcher-v1.mjs", import.meta.url);
const LAUNCHER_NAME = basename(fileURLToPath(LAUNCHER_SOURCE));

// This package's v1 dispatcher supports memory. Require both the selected
// release's copy and the separately placed launcher to match it byte for
// byte. Never execute a candidate launcher to discover its capabilities.
function launcherVerifier(launcher, directory) {
	const source = readBoundedFile(LAUNCHER_SOURCE, 512 * 1024);
	const copies = [join(directory, "runtime", LAUNCHER_NAME), launcher];
	const identities = copies.map((path) => ownedFile(path).identity);
	return () => {
		for (const [index, path] of copies.entries()) {
			const { identity, stat } = ownedFile(path);
			if (
				identity !== identities[index] ||
				stat.size !== source.length ||
				!readBoundedFile(path, source.length, stat).equals(source) ||
				ownedFile(path).identity !== identity
			)
				throw new Error("The managed memory launcher changed.");
		}
	};
}

function memoryLauncher(home, launch) {
	if (!launch) return;
	const { node, launcher, entry, selectVersion, stagedReleaseVerified, registered } = launch;
	const root = join(realpathSync(home), ".pharaoh", "runtimes", "mcp");
	let verifyCopies;
	const verify = () => {
		const selected = selectVersion(root, { log: false });
		if (
			!selected ||
			selected.entry !== entry ||
			realpathSync(entry) !== entry ||
			launcher !== join(root, LAUNCHER_NAME) ||
			!isAbsolute(node) ||
			realpathSync(node) !== realpathSync(process.execPath) ||
			!stagedReleaseVerified(root, selected.version) ||
			!registered(selected.version)
		)
			throw new Error("The managed memory launch changed.");
		verifyCopies ??= launcherVerifier(launcher, dirname(dirname(entry)));
		verifyCopies();
		return selected.version;
	};
	try {
		const version = verify();
		return { node, launcher, version, verify };
	} catch {
		return undefined;
	}
}

function syncUserHooks(
	client,
	home,
	env,
	target,
	hookPath,
	node,
	alreadyActive,
	graphCues,
	diagnostics,
	capture,
	scope,
	review,
	preserveHandlers,
	portable,
	journal,
	launch,
) {
	let known = Boolean(alreadyActive);
	try {
		const settings = inspectSettings(userSettings(client, home, env, scope));
		known ||= hasUserHooks(settings.config, client, scope);
		if (hookPath || known) {
			const legacy = target && legacySettingsPath(client, target.root);
			const checkoutHook =
				legacy &&
				[settings.path, settings.resolved].includes(legacy) &&
				hasLegacyHooks(settings.config, client, target.root);
			const preserve = preserveHandlers
				? {
						diagnostics: ["PostToolUse", "Stop", "StopFailure", "Interrupt", "SessionEnd"].filter(
							(event) => hasUserHookMode(settings.config, [event], "--diagnostics", scope),
						),
						graphPre: hasUserHookMode(settings.config, ["PreToolUse"], "--graph", scope),
						graphMap: (settings.config.hooks?.PostToolUse ?? []).some(
							(entry) =>
								typeof entry.matcher === "string" &&
								entry.matcher.includes("mcp__pharaoh__get_codebase_map") &&
								hasUserHookMode(
									{ hooks: { PostToolUse: [entry] } },
									["PostToolUse"],
									"--graph",
									scope,
								),
						),
					}
				: undefined;
			const next = updateUserHooks(
				settings.config,
				client,
				hookPath,
				node,
				graphCues,
				diagnostics,
				capture,
				scope,
				review,
				preserve,
				{ portable, home, launcher: launch?.launcher },
			);
			let staged;
			const stageEnrollment = () => {
				launch?.verify();
				const enrollment = enrollmentInput(client, settings);
				const current = inspectSettings(settings.path);
				if (
					known ||
					enrollmentInput(client, current) !== enrollment ||
					!missingInstallation(client, home, env, scope)
				)
					throw new Error("Memory hooks changed during enrollment.");
				const { definitions } = repairUserHooks(next, client, {
					home,
					scope,
					node,
					from: hookPath,
					to: hookPath,
					enrollmentPath: settings.resolved,
				});
				staged = writeJournal(journal, [{ to: hookPath, definitions, enrollment }]);
			};
			writeSettings(
				settings,
				next,
				target ?? (scope?.kind === "local" ? { root: scope.root } : undefined),
				checkoutHook,
				scope,
				journal ? stageEnrollment : launch?.verify,
			);
			if (journal) {
				if (!staged || JSON.stringify(readHookSettings(settings.resolved)) !== JSON.stringify(next))
					throw new Error("Memory hooks changed before activation.");
				unchangedFile(staged, true);
			}
		}
	} catch (error) {
		if (hookPath || known) throw error;
	}
}

function writeActivation(path, active) {
	if (Object.keys(active).length) atomicWrite(path, `${JSON.stringify(active)}\n`);
	else rmSync(path, { force: true });
}

// A settings editor need not take our lock. Refuse an in-place edit, replacement,
// permission change or linked path even when the parsed hook commands look identical.
function ownedFile(path, receipt = false) {
	const info = receipt ? privateMemoryPath(path, false) : lstatSync(path);
	const directory = lstatSync(dirname(path));
	if (
		!info.isFile() ||
		info.nlink !== 1 ||
		info.uid !== process.getuid() ||
		info.mode & 0o022 ||
		info.size > (receipt ? 8192 : 512 * 1024) ||
		!directory.isDirectory() ||
		directory.uid !== process.getuid() ||
		directory.mode & 0o022 ||
		realpathSync(path) !== path
	)
		throw new Error("Unsafe project memory installation.");
	return {
		stat: info,
		identity: [info.dev, info.ino, info.ctimeMs, info.mode, directory.ino, directory.mode].join(
			":",
		),
		writable: !!(info.mode & 0o200) && !!(directory.mode & 0o200),
	};
}

function repairFile(path, receipt = false) {
	const { stat, ...info } = ownedFile(path, receipt);
	const contents = readBoundedFile(path, stat.size, stat).toString("utf8");
	return { ...info, path, resolved: path, config: JSON.parse(contents), contents };
}

function unchangedFile(before, receipt = false) {
	const file = repairFile(before.path, receipt);
	if (before.identity !== file.identity || before.contents !== file.contents)
		throw new Error("Project memory installation changed.");
}

function writeJournal(path, transitions) {
	const contents = JSON.stringify(transitions);
	atomicWrite(path, contents);
	const record = repairFile(path, true);
	if (record.contents !== contents) throw new Error("Memory repair journal changed.");
	return record;
}

// Bind a retry to the original profile without retaining any of its settings.
function enrollmentInput(client, { resolved, config }) {
	return createHash("sha256")
		.update(JSON.stringify([client, resolved, config]))
		.digest("hex");
}

function missingInstallation(client, home, env, scope) {
	const settings = inspectSettings(userSettings(client, home, env, scope));
	if (
		(client === "codex"
			? hasCodexMemoryEntries(settings.config)
			: hasUserHooks(settings.config, client, scope)) ||
		(client === "claude-code" && changeReviewEnabled(home, scope))
	)
		return false;
	const root = memoryClientRoot(home);
	const journal = `${memoryActivePath(root, scope)}.${client}.pending`;
	if (!lstatSync(journal, { throwIfNoEntry: false })) return true;
	// A stop before the settings rename can retry ordinary enrollment, but only
	// from the same untouched input and only for the initiating client.
	const { config: pending, writable } = repairFile(journal, true);
	return (
		writable &&
		Array.isArray(pending) &&
		pending.length === 1 &&
		validHookTransition(pending[0], root, basename(bundledHook(root))) &&
		pending[0].enrollment === enrollmentInput(client, settings)
	);
}

function installedHooks(client, digest, options, destination, maintain) {
	const { home, env, scope, root, activePath, hook } = options;
	const from = digest ? bundledHook(join(root, digest)) : undefined;
	const journal = `${activePath}.${client}.pending`;
	const record = lstatSync(journal, { throwIfNoEntry: false }) && repairFile(journal, true);
	const pending = record?.config;
	if (record && !record.writable) throw new Error("Invalid memory repair journal.");
	const settings = repairFile(userSettings(client, home, env, scope));
	const { config, definitions, previous, to, addsCue, addsCapture } = repairUserHooks(
		settings.config,
		client,
		{
			...options,
			from,
			to: hook,
			destination,
			maintain,
			pending,
			enrollmentPath: digest ? undefined : settings.resolved,
		},
	);
	const installed = digest ? from : previous.to;
	privateMemoryPath(dirname(installed), true);
	privateMemoryPath(installed, false);
	const changed = JSON.stringify(settings.config) !== JSON.stringify(config);
	if (changed && !settings.writable) throw new Error("Read-only memory hooks.");
	return {
		settings,
		config,
		addsCue,
		addsCapture,
		changed,
		journal,
		record,
		transitions: [previous, { to, definitions, enrollment: previous?.enrollment }].filter(Boolean),
	};
}

function checkoutScope(target, scope) {
	return target ? { kind: "local", root: target.root } : scope;
}

/** Inspect a complete batch before access. Only a verified pin can be retained.
 * Prefer this checkout's compatible Local pin in both scopes. A Global
 * launcher can follow it without changing either scope's commands. */
function prepareRepair(enrolled, receipts, preferences, options, maintain) {
	const { home, scope, packageRoot = new URL("../", import.meta.url), target } = options;
	const local = scope?.kind === "local";
	const active = local ? receipts.local : receipts.global;
	const next = { ...active };
	const root = realpathSync(memoryClientRoot(home));
	const activePath = memoryActivePath(root, scope);
	const receipt = Object.keys(active).length ? repairFile(activePath, true) : undefined;
	const bundle = packagedMemoryBundle(packageRoot);
	const hook = bundledHook(join(root, bundle.sha256));
	const installation = { ...options, root, activePath, hook };
	const pins = new Map();
	const compatible = (pin) => {
		if (!pins.has(pin)) pins.set(pin, compatibleMemoryPin(root, pin, packageRoot));
		return pins.get(pin);
	};
	if (local) {
		for (const [client, pin] of Object.entries(receipts.global)) {
			if (!active[client] && (client === "codex" ? !compatible(pin) : pin !== bundle.sha256))
				throw new Error("An inherited memory runtime needs Global repair.");
		}
	}
	let verifyLauncher;
	const hooks = enrolled.map((client) => {
		const destination = (launcher, previous) => {
			if (launcher) {
				verifyLauncher = launcherVerifier(launcher, fileURLToPath(packageRoot));
				verifyLauncher();
			}
			let pin = bundle.sha256;
			if (client === "codex") {
				const pending = previous && basename(dirname(previous.to));
				const current = active.codex;
				const other = receipts.local.codex;
				const retained = current && compatible(current);
				// Ordinary startup may only remove diagnostics from a launcher
				// installation. Keep the verified receipt even across releases.
				if (launcher && maintain?.removeDiagnostics && current)
					return bundledHook(join(root, current));
				// Finish an exact interrupted path change before considering another
				// compatible release. A rollback still selects its own guarded files.
				if (pending && compatible(pending) && !launcher) pin = pending;
				else if (!local && other && compatible(other)) pin = other;
				else if (retained && !launcher) pin = current;
			}
			next[client] = pin;
			return bundledHook(join(root, pin));
		};
		return installedHooks(client, active[client], installation, destination, maintain);
	});
	const transition = target && { root: target.root, active };
	const checkScope = () => assertMemoryActivationCompatible(home, scope, next, transition);
	checkScope();
	const activating = enrolled.some((client) => active[client] !== next[client]);
	if (activating && receipt && !receipt.writable) throw new Error("Read-only memory activation.");
	const repairing = activating || hooks.some((item) => item.changed || item.record);
	function verify() {
		if (receipt) unchangedFile(receipt, true);
		for (const item of hooks) {
			if (item.record) unchangedFile(item.record, true);
			else if (lstatSync(item.journal, { throwIfNoEntry: false }))
				throw new Error("Repair pending.");
		}
		checkScope();
		if (
			JSON.stringify(preferences) !== JSON.stringify(readHookPreferences(home)) ||
			JSON.stringify(receipts) !==
				JSON.stringify(readMemoryActivations(home, checkoutScope(target, scope)))
		)
			throw new Error("Project memory repair superseded.");
	}

	// Caller holds the shared installation lock. Recheck the inputs and staged
	// closure on both sides of the settings renames, publishing the receipt last.
	function publish(authorize, beforeSettings, beforeActivation) {
		const check = (final = false) => {
			verify();
			for (const item of hooks) unchangedFile(item.settings);
			authorize?.(final);
			verifyLauncher?.();
		};
		const verifyPins = () => {
			if (packagedMemoryBundle(packageRoot).sha256 !== bundle.sha256)
				throw new Error("Memory release changed.");
			for (const [pin, match] of pins)
				if (compatibleMemoryPin(root, pin, packageRoot) !== match)
					throw new Error("Memory pin changed.");
		};
		// An opt-out needs only one settings rename. Never stage a bundle,
		// replay a journal or publish a receipt without managed authorization.
		if (verifyLauncher && !authorize) {
			const [item] = hooks;
			if (
				!maintain?.removeDiagnostics ||
				hooks.length !== 1 ||
				!active.codex ||
				activating ||
				item.record ||
				item.addsCue ||
				item.addsCapture
			)
				throw new Error("Managed memory launch required.");
			verifyPins();
			return writeSettings(item.settings, item.config, target, local, scope, check);
		}
		const verifyBundles = (staged) => {
			verifyPins();
			if (enrolled.some((client) => next[client] === bundle.sha256)) {
				if (staged) privateMemoryPath(dirname(hook), true);
				installMemoryBundle(root, target?.root, bundle);
			}
		};
		check();
		verifyBundles(false);
		beforeSettings?.();
		for (const item of hooks) {
			if (!item.changed) continue;
			check();
			item.record = writeJournal(item.journal, item.transitions);
			ensureLocalPrivatePaths(scope, [item.settings.path]);
			writeSettings(item.settings, item.config, target, local, scope, check);
			item.settings = repairFile(item.settings.path);
			if (JSON.stringify(item.settings.config) !== JSON.stringify(item.config))
				throw new Error("Memory hooks changed.");
		}
		verifyBundles(true);
		beforeActivation?.();
		check(true);
		if (activating) writeActivation(activePath, next);
		for (const item of hooks)
			if (item.changed || item.record) rmSync(item.journal, { force: true });
	}
	return { installation, hooks, repairing, verify, publish, sha256: bundle.sha256 };
}

/** Inspect before any network or lock activity. Existing installs never fall through to enrollment. */
export async function repairInstalledMemoryRuntimes(
	credentials,
	{
		home = homedir(),
		env = process.env,
		cwd,
		scope = memoryInstallScope(),
		node = stableNode(process.execPath, env.PATH ?? ""),
		packageRoot,
		verifiedClients,
		onlyClient,
		current,
		savedCredentials,
		starting,
		feedAccess,
		ended,
		limit = 3000,
		signal,
	},
) {
	const deadline = performance.now() + limit;
	const slowGit = gitTimeouts();
	let settled = false;
	const settle = (clients) => {
		settled = true;
		return clients;
	};
	try {
		if (typeof process.getuid !== "function" || !hasMemoryGit || !current()) return [];
		const local = scope?.kind === "local";
		const resolveTarget = () => checkout(cwd ?? process.cwd(), deadline);
		const target = resolveTarget();
		if (!target || (local && target.root !== scope.root)) return [];
		const clients = verifiedClients(target.root);
		if (!clients.length) return [];
		// Never disclose a checkout name solely because this client is registered.
		// Re-read both sides immediately before each request and again at publication.
		const authorized = () => {
			const here = resolveTarget();
			const saved = savedCredentials();
			return (
				here?.root === target.root &&
				here.repo === target.repo &&
				saved?.access_token &&
				saved.access_token === credentials.access_token &&
				saved.sse_url === credentials.sse_url &&
				Date.parse(saved.expires_at) > Date.now() &&
				current() &&
				performance.now() < deadline &&
				// With Memory off the list names no repo. The repair goes ahead and never names this one.
				(listedOff(saved) || checkoutMemoryHint(target, saved, home))
			);
		};
		if (!authorized()) return [];
		const receipts = readMemoryActivations(home, checkoutScope(target, scope));
		const active = local ? receipts.local : receipts.global;
		if (onlyClient && !active[onlyClient]) return [];
		const enrolled = onlyClient ? [onlyClient] : Object.keys(active);
		const preferences = readHookPreferences(home);
		const absent = [];
		for (const client of clients) {
			if (onlyClient || receipts.global[client] || receipts.local[client]) continue;
			// Only an exact interrupted enrollment may stand in for a receipt.
			// installedHooks rejects unjournaled or edited definitions before access.
			if (!missingInstallation(client, home, env, scope)) enrolled.push(client);
			else if (preferences[client]?.memory !== false) absent.push(client);
		}
		if (!enrolled.length && !Object.keys(receipts.global).length) return settle(absent);
		for (const client of enrolled)
			if (!clients.includes(client) || preferences[client]?.memory === false) return [];
		const repair = prepareRepair(enrolled, receipts, preferences, {
			home,
			env,
			scope,
			node,
			packageRoot,
			target,
		});
		if (!enrolled.length) return settle(absent);
		const { installation: options, repairing } = repair;
		const review = () =>
			enrolled.includes("claude-code") &&
			reviewEligible("claude-code", preferences["claude-code"], home, scope);
		const plugin = review();
		const reconcile = plugin && changeReviewPluginNeedsRepair(options);
		if (!repairing && !reconcile) return settle(absent);
		const authorize = () => {
			const verified = verifiedClients(target.root);
			if (
				enrolled.some((client) => !verified.includes(client)) ||
				plugin !== review() ||
				!authorized()
			)
				throw new Error("Project memory repair superseded.");
		};
		const verify = () => {
			repair.verify();
			authorize();
		};
		verify();
		starting?.(target.repo, deadline);
		const unlisted = listedOff(credentials);
		const access = unlisted || (await feedAccess(target.repo, deadline));
		const captureOnly = access === "map-only";
		if (captureOnly) {
			// A plan refusal grants nothing. An already enrolled recorder needs its
			// own live Handoff scope even though it cannot open a checkpoint.
			if (
				!repairing ||
				enrolled.some((client) => !active[client]) ||
				!enrolled.some((client) => preferences[client]?.capture !== false)
			)
				return [];
			verify();
			const timeoutMs = Math.floor(deadline - performance.now());
			if (timeoutMs < 1) return [];
			const authority = await requestHandoffAuthority(target.repo, credentials, {
				background: true,
				timeoutMs,
				denialHome: home,
				signal,
			});
			if (authority.canOpen !== false) return [];
		} else if (access !== true) return [];
		verify();
		// It gets all the time left, so a slow answer still completes the repair.
		const revision =
			!unlisted &&
			(await requestMemoryReadiness(
				target.repo,
				credentials,
				deadline,
				undefined,
				false,
				home,
				Infinity,
				signal,
			));
		// The files also serve what works without Memory, and Pharaoh gives no mapped commit while it's off.
		const off = memoryOff(credentials, home);
		const proven = () =>
			off || hasAcceptedCommit(target, revision, savedCredentials(), home, deadline);
		if (!proven()) return [];
		verify();
		if (plugin && changeReviewPluginNeedsRepair(options) !== reconcile) return [];
		withMemoryInstallLock(home, () => {
			repair.publish(
				authorize,
				() => {
					if (plugin && !captureOnly) syncChangeReviewPlugin({ ...options, repair: true, verify });
				},
				() => {
					if (!proven()) throw new Error("Repair incomplete.");
					if (plugin && !captureOnly && changeReviewPluginNeedsRepair(options))
						throw new Error("Receipt plugin changed.");
				},
			);
		});
		return settle(captureOnly ? [] : absent);
	} catch {
		// An unavailable proof or interrupted replacement retries on the next verified start.
		return [];
	} finally {
		if (settled) ended?.("done");
		// A request's own time is rounded down, so it can end just before the deadline.
		// One Git call has less time than the repair, so on a busy machine it can stop the repair first.
		else if (performance.now() + 5 >= deadline || gitTimeouts() > slowGit) ended?.("late");
	}
}

/**
 * A completed check that named no repo: the grant is gone. Before the first
 * check, or after an incomplete one, the hooks install and stay quiet.
 * A referenced index can be temporarily unreadable. Only a completed empty
 * answer removes both the prefix and the index.
 */
function grantLost(credentials) {
	return (
		!projectMemoryHint(credentials).length &&
		!credentials?.project_memory_index &&
		Boolean(credentials?.project_memory_checked_at) &&
		credentials?.project_memory_status !== "unavailable"
	);
}

// Match writePortableHookShim's exact v1 script. Never probe or replace a retained entry.
function retainedShim(home, node, launcher) {
	const path = portableHookPath(home);
	const expected = `#!/bin/sh
# Pharaoh hook entry for this machine, written by install. Synced client settings name only "$HOME/.pharaoh/bin/pharaoh-hook".
exec ${shellWord(node)} ${shellWord(launcher)} hook "$@"
`;
	const { identity, stat } = ownedFile(path);
	return (
		portableHookReady(home) &&
		(stat.mode & 0o7777) === 0o700 &&
		readBoundedFile(path, Buffer.byteLength(expected), stat).equals(Buffer.from(expected)) &&
		ownedFile(path).identity === identity
	);
}

/** Explicit Global reinstall only. Keep registration, settings and preferences read-only. */
export async function refreshInstalledClaudeMemory(
	credentials,
	{
		home,
		env = process.env,
		node,
		packageRoot,
		recheck,
		selectVersion,
		stagedReleaseVerified,
		verifyRelease,
	},
) {
	if (typeof process.getuid !== "function" || !hasMemoryGit || grantLost(credentials)) return;
	const scope = { kind: "global" };
	const client = "claude-code";
	const root = join(home, ".pharaoh", "runtimes", "mcp");
	const launcher = join(root, LAUNCHER_NAME);
	const entry = fileURLToPath(new URL("dist/index.js", packageRoot));
	const snapshot = () => {
		const receipts = readMemoryActivations(home, scope);
		if (!receipts.global[client]) return;
		const preferences = readHookPreferences(home);
		if (preferences[client]?.memory === false) return;
		const settings = repairFile(canonicalSettingsPath(userSettings(client, home, env, scope)));
		if (settings.config.disableAllHooks === true) return;
		return { receipts, preferences, settings };
	};

	const initial = withMemoryInstallLock(home, () => {
		const state = snapshot();
		if (!state) return;
		// Portable commands omit the launcher path. Retain the verifier's original
		// file identities across both the independent install and bundle staging.
		const launch = memoryLauncher(home, {
			node,
			launcher,
			entry,
			selectVersion,
			stagedReleaseVerified,
			registered: () => {
				recheck();
				return retainedShim(home, node, launcher);
			},
		});
		if (!launch) throw new Error("The retained Claude memory launcher is unavailable.");
		return { state, launch };
	});
	if (!initial) return;

	// npm must run outside the installation lock. Its input is the signed lockfile,
	// and its output is independent of the cached package used by prepareRepair.
	const { state, launch } = initial;
	const release = await verifyRelease(launch.version, (base) => packagedMemoryBundle(base).sha256);
	withMemoryInstallLock(home, () => {
		const current = snapshot();
		if (!current) return;
		if (!isDeepStrictEqual(state, current)) throw new Error("Project memory repair superseded.");
		const { receipts, preferences } = current;
		const repair = prepareRepair([client], receipts, preferences, {
			home,
			env,
			scope,
			node,
			packageRoot,
		});
		const [item] = repair.hooks;
		if (item.record || item.changed) throw new Error("Claude memory needs a settings change.");
		verifyPortableClaudeHooks(item.settings.config, repair.installation, preferences[client]);
		if (
			release.version !== launch.version ||
			release.entry !== entry ||
			release.sha256 !== repair.sha256
		)
			throw new Error("Memory release changed.");

		const check = (final) => {
			launch.verify();
			release.recheck();
			unchangedFile(item.settings);
			repair.verify();
			// Registration can change the pointer during authorization. Resolve again
			// afterwards, including fallback, and verify both closures before the rename.
			const selected = selectVersion(root, { log: false });
			if (
				selected?.version !== release.version ||
				selected.entry !== entry ||
				realpathSync(entry) !== entry
			)
				throw new Error("The managed memory launch changed.");
			if (
				final &&
				(packagedMemoryBundle(packageRoot).sha256 !== release.sha256 ||
					!compatibleMemoryPin(repair.installation.root, release.sha256, packageRoot, true))
			)
				throw new Error("The installed Claude memory bundle is incompatible.");
		};
		if (repair.repairing) repair.publish(check);
		else check(true);
	});
}

/** Resolve memory defaults and explicit choices after a supported client's MCP registration. */
export async function chooseMemoryHooks({
	credentials,
	clients,
	requested = false,
	ask,
	home = homedir(),
	env = process.env,
	scope = memoryInstallScope(),
}) {
	const choices = {
		accepted: [],
		declined: [],
		graphClients: [],
		diagnosticClients: [],
		notices: [],
	};
	if (typeof process.getuid !== "function") {
		if (requested)
			choices.notices.push("Pharaoh: project memory hooks need a POSIX client with system Git.");
		return choices;
	}
	// An incomplete eligibility check doesn't stop setup: the hooks stay quiet until
	// the background check at the next session start names a repo.
	// A completed check that found no repo is a lost grant. Before the first check
	// (it runs at the next session start) the hooks install and stay quiet.
	if (grantLost(credentials)) {
		if (requested) choices.notices.push("Pharaoh: this session has no project memory hook grant.");
		return { ...choices, removeUnentitled: true };
	}
	if (!clients.length || !hasMemoryGit) {
		if (requested && !hasMemoryGit)
			choices.notices.push("Pharaoh: project memory hooks need a POSIX client with system Git.");
		return choices;
	}
	for (const client of clients) {
		try {
			await revokeDiagnosticConsent(client, { home, readCredentials: async () => credentials });
		} catch {
			/* A pending content-free tombstone retries at the next setup. */
		}
	}
	const previous = readHookPreferences(home);
	const active = readActiveMemoryClients(home, scope);
	const next = { ...previous };
	// A policy lookup failure never prevents ordinary memory setup.
	let diagnosticPolicy;
	try {
		const repo = projectMemoryHint(credentials)[0]?.repo;
		if (repo)
			diagnosticPolicy = await requestMemoryPolicy(
				repo,
				credentials,
				performance.now() + 500,
				undefined,
				home,
			);
	} catch {
		/* Closed until the server supplies eligible disclosure policy. */
	}
	for (const client of MEMORY_HOOK_CLIENTS) {
		if (!clients.includes(client)) continue;
		const label = client === "codex" ? "Codex" : "Claude Code";
		let config;
		try {
			config = inspectSettings(userSettings(client, home, env, scope)).config;
		} catch {
			// An unreadable settings file cannot establish a previous installation.
		}
		if (client === "claude-code" && config?.disableAllHooks === true) continue;
		const choice = { ...previous[client] };
		const sharedDiagnostics =
			scope?.kind === "local" || hasOtherActiveMemoryClient(client, home, scope);
		let diagnosticEnabled = choice.diagnostics === true;
		if (requested || choice.memory !== false) choice.memory = true;
		if (choice.memory === true) {
			// A reminder reinstall must not restore diagnostic handlers from an old choice.
			if (
				choice.diagnostics === true &&
				(!active[client] || !hasUserHookMode(config, ["Stop"], "--diagnostics", scope))
			) {
				diagnosticEnabled = false;
				if (!sharedDiagnostics) delete choice.diagnostics;
			}
			// The structural cues come with memory, with no question; an earlier "no" stands.
			if (requested || choice.graph !== false) choice.graph = true;
			const graphEnabled = choice.graph;
			if (
				((requested && !sharedDiagnostics) || choice.diagnostics === undefined) &&
				diagnosticsPolicyEligible(diagnosticPolicy)
			) {
				const answer = await ask(
					`Share bounded project-memory task/action/final excerpts and record links from ${label} for diagnostics? Includes prompt text (1 KB), action descriptions (2 KB), final text (2 KB), edited paths and tool result metadata; incidental source may occur. No file-read bodies, patches, arbitrary shell output or hidden reasoning. Local queue: 1 MB/24 h; server retention: ${diagnosticPolicy.retentionDays ?? 90} days. Native hook review/trust remains required. [y/N] `,
					false,
				);
				if (answer !== null) {
					choice.diagnostics = false;
					diagnosticEnabled = false;
					if (!answer) {
						clearDiagnosticQueue(client, home);
						if (choice.diagnosticsGeneration)
							for (const hint of projectMemoryHint(credentials)) {
								try {
									await requestMemory(
										"diagnostics/control",
										{
											repo: hint.repo,
											clientName: client,
											enabled: false,
											generation: choice.diagnosticsGeneration,
											policyVersion: choice.diagnosticsPolicyVersion,
										},
										{ credentials, timeoutMs: 1_200 },
									);
								} catch {
									/* Local decline still prevents collection. */
								}
							}
					}
					if (answer) {
						const generation = randomUUID();
						try {
							for (const hint of projectMemoryHint(credentials)) {
								const control = await requestMemory(
									"diagnostics/control",
									{
										repo: hint.repo,
										clientName: client,
										enabled: true,
										generation,
										policyVersion: diagnosticPolicy.policyVersion,
									},
									{ credentials },
								);
								if (control?.enabled !== true || control.generation !== generation)
									throw new Error("Diagnostic consent was not confirmed.");
							}
							choice.diagnostics = true;
							diagnosticEnabled = true;
							choice.diagnosticsGeneration = generation;
							choice.diagnosticsPolicyVersion = diagnosticPolicy.policyVersion;
						} catch {
							choices.notices.push(
								`Pharaoh: ${label} diagnostics remain off because consent could not be confirmed. Retry setup later.`,
							);
						}
					}
				}
			}
			choices.accepted.push(client);
			if (graphEnabled) choices.graphClients.push(client);
			if (diagnosticEnabled) choices.diagnosticClients.push(client);
		} else {
			choices.declined.push(client);
		}
		next[client] = choice;
	}
	writeHookPreferences(next, home, previous);
	return choices;
}

/** Apply the outcome against the saved choices, which can change after the prompt. */
export function applyMemoryHookChoices(decision, options = {}) {
	const { accepted, declined, graphClients, diagnosticClients, removeUnentitled } = decision;
	const notices = [...decision.notices];
	if (removeUnentitled)
		return [...notices, ...syncMemoryHooks({ ...options, clients: MEMORY_HOOK_CLIENTS })];

	if (declined.length) {
		const saved = readHookPreferences(options.home);
		const clients = declined.filter((client) => saved[client]?.memory === false);
		if (clients.length) notices.push(...syncMemoryHooks({ ...options, clients }));
	}
	if (accepted.length) {
		const saved = readHookPreferences(options.home);
		const clients = accepted.filter((client) => saved[client]?.memory === true);
		const cues = graphClients.filter((client) => saved[client]?.graph === true);
		if (clients.length)
			notices.push(
				...syncMemoryHooks({
					...options,
					clients,
					graphClients: cues,
					diagnosticClients,
					enable: true,
				}),
			);
	}
	return notices;
}

/**
 * At proxy start, give the identified Claude Code or Codex client the default
 * memory hooks without asking, as the installer would: the reminder and the
 * edit-time memory cue, added to installs from before the cue came with memory.
 * Leaves alone anyone who declined or ran --disable-memory-hooks, Claude Code with
 * disableAllHooks, and an edited or unreadable Pharaoh entry; keeps the structural
 * cues and diagnostics only where the user chose them before. Returns lines for
 * the user when it turned hooks on, or added a Codex hook that needs trusting.
 */
export function ensureMemoryHooks(info, credentials, options = {}) {
	const { home = homedir(), env = process.env, scope = memoryInstallScope() } = options;
	const client = nativeMemoryClient(info);
	if (!client || typeof process.getuid !== "function" || !hasMemoryGit) return [];
	if (grantLost(credentials)) return [];
	return withMemoryInstallLock(home, ({ writeHookPreferences }) => {
		const target = checkout(options.cwd ?? process.cwd());
		if (scope?.kind === "local" && target?.root !== scope.root) return [];
		let receipts;
		try {
			receipts = readMemoryActivations(home, checkoutScope(target, scope));
		} catch {
			return [];
		}
		if (options.onlyIfAbsent) {
			const { global, local } = receipts;
			if (
				!target ||
				!checkoutMemoryHint(target, credentials, home) ||
				global[client] ||
				local[client] ||
				!missingInstallation(client, home, env, scope) ||
				memoryHookStateForClient(info, { home, env, scope }) !== "absent" ||
				!options.onlyIfAbsent(target.root)
			)
				return [];
			assertMemoryActivationCompatible(home, scope, {
				...(scope?.kind === "local" ? local : global),
				[client]: packagedMemoryBundle(options.packageRoot).sha256,
			});
		}
		return ensureClientHooks(
			info,
			client,
			credentials,
			{ ...options, target, receipts },
			writeHookPreferences,
		);
	});
}

function ensureClientHooks(info, client, credentials, options, writeHookPreferences) {
	const { home = homedir(), env = process.env, scope = memoryInstallScope(), receipts } = options;
	const preferences = readHookPreferences(home);
	const choice = preferences[client] ?? {};
	if (choice.memory === false) return [];
	const current = (scope?.kind === "local" ? receipts.local : receipts.global)[client];
	if (client === "codex" && !current && (receipts.global.codex || receipts.local.codex)) return [];
	let config;
	let repair;
	let missingDiagnostics;
	let clearDiagnostics;
	try {
		config = inspectSettings(userSettings(client, home, env, scope)).config;
		missingDiagnostics =
			choice.diagnostics === true &&
			(!current || !hasUserHookMode(config, ["Stop"], "--diagnostics", scope));
		clearDiagnostics =
			missingDiagnostics &&
			scope?.kind !== "local" &&
			!hasOtherActiveMemoryClient(client, home, scope);
		if (client === "codex" && current) {
			// A pending settings rename can point somewhere other than the
			// active receipt. Inspect the exact journal before ordinary discovery.
			repair = prepareRepair(
				[client],
				receipts,
				preferences,
				{ ...options, home, env, scope },
				{
					capture: choice.capture !== false,
					removeDiagnostics: missingDiagnostics,
					clearDiagnostics,
				},
			);
			if (repair.repairing) repair.publish();
		}
	} catch {
		return [];
	}
	if (client === "claude-code" && config?.disableAllHooks === true) return [];
	const state = repair ? "installed" : memoryHookStateForClient(info, { home, env, scope });
	const fresh = state === "absent";
	if (options.onlyIfAbsent && !fresh) return [];
	// No first hooks, nor the line about them, while the person has Memory off.
	if (fresh && memoryOff(credentials, home)) return [];
	if (!fresh && !repair) {
		// "installed" is Pharaoh's exact entry; anything else may be the user's edit.
		if (state !== "installed") return [];
		const digest = packagedMemoryBundle(options.packageRoot).sha256;
		if (
			hasMemoryCueHook(config, scope) &&
			(choice.capture === false || hasCaptureHook(config, scope)) &&
			(!reviewEligible(client, choice, home, scope) || hasChangeReviewHooks(config, scope)) &&
			current === digest &&
			existsSync(bundledHook(join(memoryClientRoot(home), digest)))
		) {
			if (reviewEligible(client, choice, home, scope))
				return syncReceiptDisplay({
					home,
					env,
					scope,
					node: options.node ?? stableNode(process.execPath, env.PATH ?? ""),
					digest,
					target: checkout(scope?.kind === "local" ? scope.root : (options.cwd ?? process.cwd())),
					packageRoot: options.packageRoot,
				});
			return [];
		}
	}
	// As at setup: a saved diagnostics choice never puts back handlers the user removed.
	if (clearDiagnostics) {
		const { diagnostics: _removed, ...kept } = choice;
		writeHookPreferences({ ...readHookPreferences(home), [client]: kept }, home);
	}
	if (repair) {
		const [{ addsCue, addsCapture }] = repair.hooks;
		if (!addsCue && !addsCapture) return [];
		return [
			addsCapture
				? "Pharaoh added project memory hooks to Codex: after a turn that changed code and passed a check, your agent saves the fix and its reason to project memory. Review and trust them in /hooks or Settings > Hooks. To stop automatic saving, run `npx @pharaoh-so/mcp --disable-memory-capture`."
				: "Pharaoh added a project memory hook to Codex: when your agent edits a file, it shows what project memory says about that file. Review and trust it in /hooks or Settings > Hooks. To turn memory hooks off, run `npx @pharaoh-so/mcp --disable-memory-hooks`.",
		];
	}
	const graph = choice.graph === true && hasStructuralCueHooks(config, client, scope);
	const receiptNotices = [];
	syncHookInstallation(
		{
			...options,
			credentials,
			clients: [client],
			graphClients: graph ? [client] : [],
			diagnosticClients: missingDiagnostics ? [] : [client],
			enable: true,
			// Portable entries only once install has put this machine's entry in place; never written here.
			portable: portableHookReady(home),
		},
		receiptNotices,
	);
	if (!fresh || memoryHookStateForClient(info, { home, env, scope }) !== "installed")
		return receiptNotices;
	const label = client === "codex" ? "Codex" : "Claude Code";
	return [
		...receiptNotices,
		`Pharaoh turned on project memory reminders in ${label}: from your next conversation, the agent is reminded to check past decisions for this repo. To turn them off, run \`npx @pharaoh-so/mcp --disable-memory-hooks\`.`,
		...(client === "codex"
			? [
					"Codex runs the reminder only after you review and trust it in /hooks or Settings > Hooks.",
				]
			: []),
	];
}

/** Keep an optional receipt display failure separate from the installed review and capture hooks. */
function syncReceiptDisplay({ digest, ...options }) {
	try {
		// Use the same physical bundle root as installMemoryBundle. Rewriting register.js
		// through a different spelling of HOME makes Claude reload the worker mid-turn.
		const hook = digest
			? bundledHook(join(realpathSync(memoryClientRoot(options.home)), digest))
			: undefined;
		syncChangeReviewPlugin({ ...options, hook });
		return [];
	} catch (error) {
		const scope = options.scope?.kind === "local" ? "this checkout" : "your Claude Code profile";
		const operation = digest ? "install verified receipts" : "finish removing verified receipts";
		return [`Pharaoh: could not ${operation} for ${scope}. ${error.message}`];
	}
}

/** Run only during setup or explicit cleanup of the local memory hooks. */
export function syncMemoryHooks(options = {}) {
	if (typeof process.getuid !== "function")
		return options.enable ? ["Pharaoh: project memory reminders need a POSIX client."] : [];
	return withMemoryInstallLock(options.home, () => syncInstallation(options));
}

function syncInstallation(options) {
	const receiptNotices = [];
	return [...syncHookInstallation(options, receiptNotices), ...receiptNotices];
}

function syncHookInstallation(
	{
		credentials,
		clients = MEMORY_HOOK_CLIENTS,
		graphClients = [],
		diagnosticClients,
		enable = false,
		home = homedir(),
		env = process.env,
		cwd = process.cwd(),
		// A PATH Node, not the Cellar path a Homebrew upgrade deletes (QA of 0.3.100, F11).
		node = stableNode(process.execPath, env.PATH ?? ""),
		packageRoot,
		scope = memoryInstallScope(),
		preserveHandlers = false,
		onlyIfAbsent,
		codexLaunch,
		// A caller that doesn't decide (change review, repair) keeps a ready entry's portable hooks.
		portable = portableHookReady(home),
	},
	receiptNotices,
) {
	const root = memoryClientRoot(home);
	const activePath = memoryActivePath(root, scope);
	let active = readActiveMemoryClients(home, scope);
	const target = checkout(scope?.kind === "local" ? scope.root : cwd);
	const notices = [];
	const configured = [];
	const preferences = readHookPreferences(home);

	let installed;
	let digest;
	if (enable) {
		if (grantLost(credentials)) return ["Pharaoh: this session has no project memory hook grant."];
		try {
			if (!hasMemoryGit) throw new Error("Project memory needs a POSIX client with system Git.");
			const enrolledRoot =
				target && checkoutMemoryHint(target, credentials, home) ? target.root : undefined;
			const bundle = packagedMemoryBundle(packageRoot);
			digest = bundle.sha256;
			installed = bundledHook(installMemoryBundle(root, enrolledRoot, bundle));
		} catch (error) {
			return [`Pharaoh: project memory reminders unavailable. ${error.message}`];
		}
	}

	for (const client of MEMORY_HOOK_CLIENTS) {
		if (!clients.includes(client)) continue;
		const next = { ...active, [client]: digest };
		if (
			(!enable ||
				preferences[client]?.memory === false ||
				preferences[client]?.diagnostics !== true) &&
			!hasOtherActiveMemoryClient(client, home, scope)
		)
			clearDiagnosticQueue(client, home);
		try {
			const review = reviewEligible(client, preferences[client], home, scope);
			if (client === "claude-code" && receiptNotices)
				receiptNotices.push(
					...syncReceiptDisplay({
						home,
						env,
						scope,
						node,
						digest: enable && review ? digest : undefined,
						target,
						packageRoot,
					}),
				);
			ensureLocalPrivatePaths(scope, [userSettings(client, home, env, scope)]);
			const launch =
				enable && client === "codex" && scope?.kind !== "local"
					? memoryLauncher(home, codexLaunch)
					: undefined;
			// Explicit setup protects its existing hooks if activation fails. A new
			// managed enrollment has no predecessor and publishes its receipt last.
			const replacing = enable && active[client] !== digest;
			const journal =
				replacing &&
				(onlyIfAbsent ||
					(launch && !active[client] && missingInstallation(client, home, env, scope)))
					? `${activePath}.${client}.pending`
					: undefined;
			if (journal) assertMemoryActivationCompatible(home, scope, next);
			if (replacing && !journal) {
				// Explicit reinstall publishes before changing existing settings.
				// A pinned fallback must never feed an already approved dispatcher.
				if (
					client === "codex" &&
					scope?.kind !== "local" &&
					!launch &&
					hasCodexLauncherHooks(inspectSettings(userSettings(client, home, env, scope)).config)
				)
					throw new Error("Managed memory launch required.");
				launch?.verify();
				writeActivation(activePath, next);
			}
			try {
				syncUserHooks(
					client,
					home,
					env,
					target,
					installed,
					launch?.node ?? node,
					active[client],
					graphClients.includes(client),
					preferences[client]?.memory !== false &&
						preferences[client]?.diagnostics === true &&
						(diagnosticClients === undefined || diagnosticClients.includes(client)),
					preferences[client]?.capture !== false,
					scope,
					review,
					preserveHandlers,
					portable,
					journal,
					launch,
				);
			} catch (error) {
				if (replacing && !journal) writeActivation(activePath, active);
				throw error;
			}
			if (enable) {
				if (journal) {
					// A superseded start leaves the owned hooks pending for a later
					// authorized repair. Never publish over a concurrent receipt.
					const { global, local } = readMemoryActivations(home, checkoutScope(target, scope));
					const latest = scope?.kind === "local" ? local : global;
					if (
						latest[client] ||
						JSON.stringify(latest) !== JSON.stringify(active) ||
						(onlyIfAbsent &&
							(global[client] || local[client] || !target || !onlyIfAbsent(target.root))) ||
						readHookPreferences(home)[client]?.memory === false
					)
						throw new Error("Memory enrollment superseded.");
					assertMemoryActivationCompatible(home, scope, next);
					if (launch && !compatibleMemoryPin(realpathSync(root), digest, packageRoot))
						throw new Error("Memory enrollment changed.");
					launch?.verify();
					writeActivation(activePath, next);
					rmSync(journal, { force: true });
				}
				active = next;
				configured.push(client);
			}
		} catch {
			notices.push(
				`Pharaoh: could not update ${client} project memory hooks. Check the client settings and retry.`,
			);
		}
	}

	// Deactivate loaded user hooks even if known settings could not be edited.
	if (!enable) {
		const remaining = Object.fromEntries(
			Object.entries(active).filter(([client]) => !clients.includes(client)),
		);
		if (Object.keys(remaining).length !== Object.keys(active).length)
			writeActivation(activePath, remaining);
	}
	for (const client of enable ? configured : clients) {
		if (scope?.kind !== "local" && MEMORY_HOOK_CLIENTS.includes(client))
			migrateCheckout(client, target, notices);
	}
	return notices;
}

/**
 * Change review is an explicit local workflow, independent of capture and analytics.
 * It reuses an existing active Claude installation and never enables memory on its behalf.
 */
export function configureChangeReview(enabled, options = {}) {
	return withMemoryInstallLock(options.home, ({ setChangeReview }) =>
		updateChangeReview(enabled, setChangeReview, options),
	);
}

function updateChangeReview(
	enabled,
	setChangeReview,
	{
		credentials,
		home = homedir(),
		env = process.env,
		cwd = process.cwd(),
		scope = memoryInstallScope(),
		packageRoot,
	} = {},
) {
	const options = {
		credentials,
		home,
		env,
		cwd,
		scope,
		packageRoot,
		clients: ["claude-code"],
		enable: true,
		preserveHandlers: true,
	};
	if (!enabled) {
		setChangeReview(false, home, scope);
		// Optional display cleanup needs neither a current grant nor a working hook bundle.
		const removalNotices = syncReceiptDisplay({ home, env, scope });
		if (memoryHookStateForClient({ name: "claude-code" }, { home, env, scope }) !== "installed")
			return removalNotices;
		const choice = readHookPreferences(home)["claude-code"];
		return [
			...syncHookInstallation({
				...options,
				graphClients: choice?.graph === true ? ["claude-code"] : [],
			}),
			...removalNotices,
		];
	}
	const previous = changeReviewEnabled(home, scope);
	const choice = readHookPreferences(home)["claude-code"];
	const target = checkout(scope?.kind === "local" ? scope.root : cwd);
	if (
		choice?.memory === false ||
		choice?.graph === false ||
		!credentials?.access_token ||
		!(Date.parse(credentials.expires_at) > Date.now()) ||
		!target ||
		!checkoutMemoryHint(target, credentials, home) ||
		memoryHookStateForClient({ name: "claude-code" }, { home, env, scope }) !== "installed"
	)
		throw new Error(
			"Run this in a mapped checkout with active, signed-in Claude Code memory hooks and structural hints enabled.",
		);
	setChangeReview(true, home, scope);
	try {
		const receiptNotices = [];
		const notices = syncHookInstallation(
			{
				...options,
				graphClients: choice?.graph === true ? ["claude-code"] : [],
			},
			receiptNotices,
		);
		const config = inspectSettings(userSettings("claude-code", home, env, scope)).config;
		if (notices.length || !hasChangeReviewHooks(config, scope))
			throw new Error(
				"Could not install the change review hooks. Existing choices were preserved.",
			);
		return receiptNotices;
	} catch (error) {
		setChangeReview(previous, home, scope);
		if (!previous)
			syncInstallation({ ...options, graphClients: choice?.graph === true ? ["claude-code"] : [] });
		throw error;
	}
}

/** Use the same opt-in and decline rules for startup repair and actual hook registration. */
function reviewEligible(client, choice, home, scope) {
	return (
		client === "claude-code" &&
		choice?.memory !== false &&
		choice?.graph !== false &&
		changeReviewEnabled(home, scope)
	);
}
