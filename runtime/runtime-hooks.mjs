/**
 * Independently managed native hooks; memory and unrelated hook definitions are preserved.
 * Claude Code's Global worktree and update-notice hooks can be portable: they name this
 * machine's hook entry (writePortableHookShim) instead of its paths, for synced settings.
 * Observer sync/update live in runtime-hook-settings.mjs so the installed bundle stays closed.
 */

import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import {
	guardedHook,
	portableHook,
	portableHookCommand,
	portableHookHome,
	portableHookPath,
	settleOwnedHandlers,
	updateUserHooks,
} from "../project-memory/hook-config.mjs";
import { ensureLocalPrivatePaths, installCheckout } from "../project-memory/install-scope.mjs";
import {
	claudeQuotaIncumbent,
	composeClaudeQuotaStatusLine,
	QUOTA_MARKER,
} from "./handoff-quota.mjs";
import {
	readHookSettings,
	syncRuntimeHooks as syncRuntimeHooksCore,
	writeHookSettings as writeHookSettingsCore,
} from "./runtime-hook-settings.mjs";
import {
	runtimeProfilePath,
	runtimeScopeArguments,
	runtimeSettingsPath,
} from "./runtime-scope.mjs";
import {
	ensurePrivateDirectory,
	privatePath,
	privateStorageRefusalText,
	readRuntimeJSON,
	runtimeLock,
	writeRuntimeJSON,
} from "./runtime-storage.mjs";
import { UPDATE_NOTICE_HOOK, UPDATE_NOTICE_MARKER } from "./update-notice.mjs";

export { supportsAutomaticRuntimeHooks, updateRuntimeHooks } from "./runtime-hook-settings.mjs";
export {
	runtimeScopeFromArguments,
	runtimeScopeMatches,
	runtimeSettingsPath,
} from "./runtime-scope.mjs";

const shellWord = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** Package-side sync: default the private-path guard so local installs keep working. */
export function syncRuntimeHooks(client, hookPath, options = {}) {
	return syncRuntimeHooksCore(client, hookPath, {
		...options,
		privatePaths: options.privatePaths ?? ensureLocalPrivatePaths,
	});
}

function writeHookSettings(path, config, next, exists, identity, windows = false, scope) {
	return writeHookSettingsCore(
		path,
		config,
		next,
		exists,
		identity,
		windows,
		scope,
		ensureLocalPrivatePaths,
	);
}

const LOCAL_MARKER = "--pharaoh-local-worktree-v1";
// Post-edit capture and resume each verify live access again after collecting evidence.
const HANDOFF_HOOK_SECONDS = 9;
const RESUME_HOOK_SECONDS = 20;

// Absolute process deadlines leave time for the native client to receive the
// result. Explicit resumes and managed takeover requests can spend more time checking saved work.
export function handoffDeadline(input, batch = false) {
	return input.hook_event_name === "UserPromptSubmit" &&
		typeof input.prompt === "string" &&
		(batch || /^pharaoh handoff resume(?: [\w-]{16,64}){0,2}$/i.test(input.prompt.trim()))
		? RESUME_HOOK_SECONDS * 1000 - 1000
		: HANDOFF_HOOK_SECONDS * 1000 - 600;
}

const HANDOFF_BOUNDARIES = ["PreCompact", "PostCompact"];
const CLAUDE_TASK_CARDS = "^(?:TaskCreate|TaskUpdate)$";
const HANDOFF_OWNERSHIP_BYTES = 32_768;
const LOCAL_MCP_TOOLS =
	"^mcp__pharaoh__(?:get_blast_radius|pharaoh_local_worktree_status|pharaoh_memory_(?:recall|expand|capture|feedback))$";
const powerShellWord = (value) => `'${String(value).replaceAll("'", "''")}'`;
const editMatcher = (client) =>
	client === "claude-code" ? "^(?:Edit|Write|MultiEdit)$" : "^apply_patch$";

const CLAUDE_HANDOFF_SLOTS = [
	["cardTasks", "PostToolUse", CLAUDE_TASK_CARDS],
	["editFailures", "PostToolUseFailure", editMatcher("claude-code")],
];

const quotaWrapper = (value) => typeof value === "string" && value.includes(QUOTA_MARKER);

function validQuotaOwner(quota, home) {
	return (
		claudeQuotaIncumbent(quota?.original, home) &&
		quotaWrapper(quota.command) &&
		(quota.pending === undefined || quota.pending === quota.original || quotaWrapper(quota.pending))
	);
}

function worktreeOwnership(path, options) {
	const home = options.home ?? homedir();
	const directory = memoryClientRoot(home);
	const name = `handoff-hooks-${createHash("sha256").update(path).digest("hex")}.json`;
	const receipt = join(directory, name);
	return {
		read() {
			if (!lstatSync(receipt, { throwIfNoEntry: false })) return { version: 1 };
			for (const parent of [dirname(directory), directory]) privatePath(parent, true);
			const record = readRuntimeJSON(receipt, HANDOFF_OWNERSHIP_BYTES);
			if (
				record?.version !== 1 ||
				typeof record.compaction !== "boolean" ||
				CLAUDE_HANDOFF_SLOTS.some(
					([key]) => record[key] !== undefined && typeof record[key] !== "boolean",
				) ||
				(record.quota !== undefined && !validQuotaOwner(record.quota, home))
			)
				throw new Error("Invalid saved-worktree ownership receipt.");
			return record;
		},
		commit(operation) {
			for (const parent of [dirname(directory), directory]) ensurePrivateDirectory(parent);
			return runtimeLock(
				directory,
				() =>
					operation((record) => writeRuntimeJSON(directory, name, record, HANDOFF_OWNERSHIP_BYTES)),
				Date.now(),
				60_000,
				`${name}.lock`,
			);
		},
	};
}

function quotaOverridden(path, { scope, projectRoot, primaryCwd, currentCwd, workspaceRoot } = {}) {
	try {
		const managed =
			process.platform === "darwin"
				? "/Library/Application Support/ClaudeCode"
				: "/etc/claude-code";
		if (
			["managed-settings.json", "managed-settings.d"].some((file) =>
				lstatSync(join(managed, file), { throwIfNoEntry: false }),
			)
		)
			return true;
		const roots = new Set(
			[scope?.root, projectRoot, primaryCwd, currentCwd, workspaceRoot]
				.filter(Boolean)
				.map((root) => realpathSync(root)),
		);
		return [...roots].some((root) =>
			["settings.json", "settings.local.json"].some((file) => {
				const candidate = join(root, ".claude", file);
				return (
					candidate !== path &&
					Object.hasOwn(readHookSettings("claude-code", candidate).config, "statusLine")
				);
			}),
		);
	} catch {
		// If the effective status line is unknown, leave it unchanged.
		return true;
	}
}

function quotedCommandNode(command, prefix = "") {
	if (typeof command !== "string" || !command.startsWith(prefix)) return;
	const word = /^'(?:[^']|'\\'')*'(?= )/.exec(command.slice(prefix.length))?.[0];
	const path = word?.slice(1, -1).replaceAll("'\\''", "'");
	if (path && isAbsolute(path)) return path;
}

function sameNode(left, right) {
	if (!left || !right) return false;
	if (left === right) return true;
	try {
		return realpathSync(left) === realpathSync(right);
	} catch {
		return false;
	}
}

function quotaComposition(statusLine, hookPath, options) {
	return composeClaudeQuotaStatusLine(statusLine, {
		node: options.node ?? process.execPath,
		adapter: hookPath,
		home: options.home,
		entryArgs: [...(options.viaLauncher ? ["hook", "local-worktree"] : []), "claude-code"],
		scopeArgs: [
			...(options.server ? ["--server", options.server] : []),
			...runtimeScopeArguments(options.scope),
		],
	});
}

function verifiedQuotaNode(statusLine, hookPath, options, quota) {
	const node = quotedCommandNode(quota?.command, 'if [ "$(');
	if (
		sameNode(node, options.node ?? process.execPath) &&
		quotaComposition({ ...statusLine, command: quota.original }, hookPath, { ...options, node })
			?.command === quota.command
	)
		return node;
}

/** The running status adapter must still be the exact command the managed settings writer owns. */
export function claudeQuotaEntryOwned(hookPath, incumbent, options = {}) {
	try {
		const path = runtimeSettingsPath("claude-code", options);
		const { config } = readHookSettings("claude-code", path, undefined, true);
		const { quota } = worktreeOwnership(path, options).read();
		const statusLine = config.statusLine;
		if (
			config.disableAllHooks === true ||
			statusLine?.type !== "command" ||
			!quota ||
			quota.command !== statusLine.command ||
			quotaOverridden(path, options)
		)
			return false;
		return (
			claudeQuotaIncumbent(quota.original, options.home) === incumbent &&
			Boolean(verifiedQuotaNode(statusLine, hookPath, options, quota))
		);
	} catch {
		return false;
	}
}

function ownedStatusLine(statusLine, quota) {
	return (
		quota &&
		statusLine?.type === "command" &&
		typeof statusLine.command === "string" &&
		(statusLine.command === quota.command ||
			(statusLine.command === quota.pending && quota.pending !== quota.original))
	);
}

function reconcileWorktreeSettings(
	client,
	path,
	config,
	next,
	hookPath,
	options,
	ownership,
	commit,
) {
	const statusLine = config.statusLine;
	const { quota } = ownership;
	if (client !== "claude-code") {
		commit(next);
		return { version: 1, compaction: Boolean(hookPath) };
	}
	if (!hookPath) {
		commit(
			ownedStatusLine(statusLine, quota)
				? { ...next, statusLine: { ...statusLine, command: quota.original } }
				: next,
		);
		return { version: 1, compaction: false };
	}
	const pending =
		statusLine?.type === "command" &&
		typeof quota?.pending === "string" &&
		statusLine.command === quota.pending;
	if (
		(quota && !ownedStatusLine(statusLine, quota) && !pending) ||
		quotaOverridden(path, options)
	) {
		commit(next);
		return { ...ownership, compaction: true };
	}
	const original = quota?.original ?? statusLine?.command;
	const node = verifiedQuotaNode(statusLine, hookPath, options, quota) ?? options.node;
	const wrapped = quotaComposition({ ...statusLine, command: original }, hookPath, {
		...options,
		node,
	});
	if (!wrapped) {
		commit(next);
		return { ...ownership, compaction: true };
	}
	const record = { version: 1, compaction: true, quota: { command: wrapped.command, original } };
	commit(
		{ ...next, statusLine: wrapped },
		wrapped.command === statusLine.command
			? undefined
			: {
					...record,
					compaction: Boolean(ownership.compaction),
					quota: { ...record.quota, pending: statusLine.command },
				},
	);
	return record;
}

/** A handler this hook family wrote: its command ends with the marker, or (Windows) its args do. */
function ownsHandler(handler, marker, script) {
	const command = String(handler?.command ?? "");
	const markerAt = command.lastIndexOf(` ${marker}`);
	const suffix = markerAt < 0 ? null : command.slice(markerAt + marker.length + 1);
	const scoped =
		typeof suffix === "string" &&
		/^(?: '--server' '(?:[^']|'\\'')*')?(?: '--install-scope' 'local' '--install-root' '(?:[^']|'\\'')*')?$/.test(
			suffix,
		);
	return (
		command.endsWith(` ${marker}`) ||
		scoped ||
		(Array.isArray(handler?.args) &&
			(handler.args.length === 3 ||
				(handler.args.length === 5 &&
					handler.args[3] === "--server" &&
					typeof handler.args[4] === "string") ||
				([7, 9].includes(handler.args.length) &&
					(handler.args.length === 7 ||
						(handler.args[3] === "--server" && typeof handler.args[4] === "string")) &&
					handler.args.at(-4) === "--install-scope" &&
					handler.args.at(-3) === "local" &&
					handler.args.at(-2) === "--install-root" &&
					isAbsolute(handler.args.at(-1)))) &&
			handler.args[2] === marker &&
			String(handler.args[0]).endsWith(script))
	);
}

/**
 * One hook handler. `mode` runs the stable launcher's hook mode instead of a script directly
 * (`hookPath` is then the launcher), so the command never changes when Pharaoh updates.
 * A `family` writes the portable entry instead, which names no path of this machine.
 */
function markedHandler(client, hookPath, node, marker, mode = [], scope, server, family) {
	const base = { type: "command", timeout: 3 };
	const scopeArgs = [...(server ? ["--server", server] : []), ...runtimeScopeArguments(scope)];
	const tail = `${marker}${scopeArgs.length ? ` ${scopeArgs.map(shellWord).join(" ")}` : ""}`;
	if (family) return { ...base, command: portableHookCommand([family, client], tail) };
	if (process.platform === "win32" && client === "claude-code")
		return { ...base, command: node, args: [hookPath, client, marker, ...scopeArgs] };
	const command = `${[node, hookPath, ...mode, client].map(shellWord).join(" ")} ${tail}`;
	if (process.platform === "win32")
		return {
			...base,
			command,
			commandWindows: `& ${[node, hookPath, client].map(powerShellWord).join(" ")} ${marker}${scopeArgs.length ? ` ${scopeArgs.map(powerShellWord).join(" ")}` : ""}`,
		};
	return { ...base, command };
}

/**
 * Read a client's user hook settings with this family's handlers taken out. With a `home`
 * (a write of portable entries), another machine's stay in place, guarded.
 * @returns The settings as read, their hooks without ours, and whether any changed
 */
function settingsWithoutHandlers(
	client,
	path,
	adding,
	marker,
	script,
	home,
	parseForStatus = false,
) {
	const { config, exists, identity } = readHookSettings(
		client,
		path,
		adding || parseForStatus ? undefined : marker,
		true,
	);
	if (adding && client === "claude-code" && config.disableAllHooks === true)
		throw new Error("Claude Code hooks are disabled.");
	if (
		config.hooks !== undefined &&
		(!config.hooks || typeof config.hooks !== "object" || Array.isArray(config.hooks))
	)
		throw new Error("Invalid native hook configuration.");

	const owns = (handler) => ownsHandler(handler, marker, script);
	return { config, exists, identity, ...settledHookGroups(config.hooks, owns, home) };
}

function settledHookGroups(installed, owns, home) {
	const hooks = { ...installed };
	let changed = false;
	for (const [event, groups] of Object.entries(hooks)) {
		if (!Array.isArray(groups)) throw new Error("Invalid native hook configuration.");
		hooks[event] = groups.flatMap((group) => {
			if (!Array.isArray(group?.hooks)) throw new Error("Invalid native hook configuration.");
			const kept = settleOwnedHandlers(group.hooks, owns, home);
			if (!kept) return [group];
			changed = true;
			return kept.length ? [{ ...group, hooks: kept }] : [];
		});
		if (groups.length && !hooks[event].length) delete hooks[event];
	}
	return { hooks, changed };
}

function commitWorktreeSettings(client, path, old, hookPath, options, plan) {
	const { config, exists, identity } = old;
	const write = (next) =>
		writeHookSettings(
			path,
			config,
			next,
			exists,
			identity,
			process.platform === "win32",
			options.scope,
		);
	if (process.platform === "win32" || (options.settingsPath && !options.home))
		return write(plan({}));
	const receipt = worktreeOwnership(path, options);
	let written = false;
	try {
		receipt.commit((save) => {
			const previous = receipt.read();
			const planned = plan(previous);
			const current = reconcileWorktreeSettings(
				client,
				path,
				config,
				planned,
				hookPath,
				options,
				previous,
				(next, prepared) => {
					if (prepared) save(prepared);
					write(next);
					written = true;
				},
			);
			if (client === "claude-code")
				for (const [key, event, matcher] of CLAUDE_HANDOFF_SLOTS)
					current[key] = Boolean(
						hookPath &&
							(previous[key] ||
								planned.hooks[event]?.some(
									(group) =>
										group.matcher === matcher &&
										group.hooks.some((handler) =>
											ownsHandler(handler, LOCAL_MARKER, "local-worktree-hook.mjs"),
										),
								)),
					);
			if (JSON.stringify(previous) !== JSON.stringify(current)) save(current);
		});
	} catch {
		// A broken quota receipt or concurrent update cannot block ordinary hooks.
	}
	if (!written) write(plan({ compaction: true }));
}

function handoffSlots(client) {
	return [
		["UserPromptSubmit"],
		["Stop"],
		...HANDOFF_BOUNDARIES.map((event) => [event]),
		["PreToolUse", editMatcher(client)],
		["PostToolUse", editMatcher(client)],
		...(client === "claude-code"
			? CLAUDE_HANDOFF_SLOTS.map(([, event, matcher]) => [event, matcher])
			: []),
	];
}

function handoffGroup(handler, event, matcher) {
	const timeout = event === "UserPromptSubmit" ? RESUME_HOOK_SECONDS : HANDOFF_HOOK_SECONDS;
	return {
		...(matcher && { matcher }),
		hooks: [{ ...handler, timeout }],
	};
}

// Claude on Windows runs Node directly, so the script and scope live in args.
function sameWorktreeHandler(entry, candidate) {
	return (
		isDeepStrictEqual(entry?.args, candidate.args) &&
		sameWorktreeCommand(entry?.command, candidate.command, candidate.args)
	);
}

// A registration match alone permits extra user options. Only one exact
// factory group may migrate or serve as a template for a new boundary.
function factoryGroup(groups, expected, matcher, timeout) {
	if (!Array.isArray(groups)) return;
	const matches = groups.filter(
		(group) =>
			group?.matcher === matcher &&
			Array.isArray(group?.hooks) &&
			group.hooks.some((entry) =>
				expected.some((candidate) => sameWorktreeHandler(entry, candidate)),
			),
	);
	if (matches.length !== 1) return;
	const group = matches[0];
	const command = group.hooks[0]?.command;
	for (const candidate of expected) {
		if (!sameWorktreeHandler(group.hooks[0], candidate)) continue;
		const factory = {
			...(matcher && { matcher }),
			hooks: [{ ...candidate, command, timeout }],
		};
		if (isDeepStrictEqual(group, factory)) return group;
	}
}

function repairHandoffTimeouts(installed, client, expected) {
	const hooks = { ...installed };
	for (const [event, matcher] of handoffSlots(client)) {
		const groups = hooks[event];
		const legacy = factoryGroup(groups, expected, matcher, 3);
		if (!legacy) continue;
		hooks[event] = groups.map((group) =>
			group === legacy ? handoffGroup(group.hooks[0], event, matcher) : group,
		);
	}
	return hooks;
}

// Build the two supported graph matcher variants in memory. Enabling every
// optional group here only enumerates factory shapes, never writes settings.
function portableMemoryMatcher(home) {
	const profiles = [false, true].map(
		(graphCues) =>
			updateUserHooks(
				{},
				"claude-code",
				portableHookPath(home),
				process.execPath,
				graphCues,
				true,
				true,
				{ kind: "global" },
				true,
				undefined,
				{ home, portable: true },
			).hooks,
	);
	return (event, group) =>
		profiles.some((profile) =>
			profile[event]?.some((factory) => isDeepStrictEqual(group, factory)),
		);
}

// An existing portable entry can coexist with several machines' predecessors.
// Retire just this machine's guards, preserving the user's edits and removals.
function reinstalledWorktreeHooks(hooks, handler, home) {
	const current = Object.values(hooks ?? {}).some((groups) =>
		groups.some((group) => group.hooks.some((entry) => sameWorktreeHandler(entry, handler))),
	);
	if (!current) return;
	if (!home) return hooks;
	const predecessor = (entry) =>
		guardedHook(entry?.command) && ownsHandler(entry, LOCAL_MARKER, "local-worktree-hook.mjs");
	const settled = settledHookGroups(hooks, predecessor, home).hooks;
	// The memory installer appends its groups before worktree setup. Restore
	// their original order only across adjacent, unedited portable slots.
	const factoryMemory = portableMemoryMatcher(home);
	for (const [event, matcher] of handoffSlots("claude-code").reverse()) {
		const groups = settled[event];
		const timeout = event === "UserPromptSubmit" ? RESUME_HOOK_SECONDS : HANDOFF_HOOK_SECONDS;
		const group =
			factoryGroup(groups, [handler], matcher, timeout) ??
			factoryGroup(groups, [handler], matcher, 3);
		if (!group) continue;
		for (let index = groups.indexOf(group) + 1; index < groups.length; index++) {
			const next = groups[index];
			if (!factoryMemory(event, next)) break;
			groups[index - 1] = next;
			groups[index] = group;
		}
	}
	return settled;
}

// The native and profile commands must agree on each event, matcher and timeout.
function worktreeGroups(client, handler) {
	const resets = client === "claude-code" ? ["StopFailure", "CwdChanged"] : ["Interrupt"];
	return [
		...["SessionStart", "SessionEnd", ...resets].map((event) => [event, { hooks: [handler] }]),
		["PreToolUse", { matcher: LOCAL_MCP_TOOLS, hooks: [handler] }],
		...handoffSlots(client).map(([event, matcher]) => [
			event,
			handoffGroup(handler, event, matcher),
		]),
	];
}

const LINKED = "--pharaoh-claude-linked-v1";
const CLAUDE = "claude-code";
const fingerprint = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const PROFILE_BYTES = 262_144;

function linkedReceipt(options) {
	const path = runtimeProfilePath(CLAUDE, options);
	const directory = memoryClientRoot(options.home);
	const profile = fingerprint(path);
	const name = `claude-linked-${profile}.json`;
	const file = join(directory, name);
	return {
		path,
		directory,
		profile,
		name,
		file,
		read() {
			if (!lstatSync(file, { throwIfNoEntry: false })) return;
			for (const parent of [dirname(directory), directory]) privatePath(parent, true);
			const value = readRuntimeJSON(file, PROFILE_BYTES);
			if (value?.version !== 1 || !value.members || !value.groups)
				throw new Error("Invalid Claude hook ownership.");
			return value;
		},
	};
}

function linkedSlots(
	hookPath,
	{ node = process.execPath, viaLauncher, scope, server },
	profile,
	groups,
	enrolling = false,
) {
	const mode = viaLauncher ? ["hook", "local-worktree"] : [];
	const handler = markedHandler(CLAUDE, hookPath, node, LOCAL_MARKER, mode, scope, server);
	return worktreeGroups(CLAUDE, handler).map(([event, local]) => {
		const key = `${event} ${local.matcher ?? ""}`;
		// Keep the shared executable if equivalent, preferring the installer's
		// stable alias over the version-specific binary Node reports at startup.
		const previous = groups[key]?.hooks[0];
		const prior = previous?.args ? previous.command : quotedCommandNode(previous?.command);
		const equivalent = sameNode(prior, node);
		const profileNode = equivalent && (!enrolling || prior !== process.execPath) ? prior : node;
		const migrate = prior && prior !== profileNode && (equivalent || !existsSync(prior));
		const args = [profile, event, local.matcher ?? "-"];
		const command = markedHandler(CLAUDE, hookPath, profileNode, LINKED, mode);
		if (command.args) command.args.push(...args);
		else command.command += ` ${args.map(shellWord).join(" ")}`;
		const group = {
			...local,
			hooks: [
				{
					...local.hooks[0],
					command: command.command,
					...(command.args && { args: command.args }),
				},
			],
		};
		return { key, event, local, group, migrate, argv: [CLAUDE, LINKED, ...args] };
	});
}

function markedGroups(config, event, expected, marker) {
	return (config.hooks?.[event] ?? []).filter(
		(group) =>
			group.matcher === expected.matcher &&
			group.hooks.some(
				(handler) => handler.args?.includes(marker) || handler.command?.includes(marker),
			),
	);
}

// Ignore independent hooks in the same event. Two Pharaoh copies are ambiguous.
function ownedGroup(config, event, expected, marker) {
	const matches = markedGroups(config, event, expected, marker);
	return matches.length === 1 && isDeepStrictEqual(matches[0], expected) ? matches[0] : undefined;
}

// A pending receipt can outlive the atomic settings replacement. Even a
// disabled group proves the additions landed. Missing siblings were then
// removed by the user and cannot authorize fallback or be added again.
function unappliedProfileSlots(record, profile) {
	if (!record?.pending) return [];
	const { added } = record.pending;
	for (const key of added) {
		const event = key.split(" ")[0];
		const expected = record.groups[key];
		if (markedGroups(profile, event, expected, LINKED).length) return [];
		// A user can change the matcher without changing the hook command.
		if (
			profile.hooks?.[event]?.some((group) =>
				group.hooks.some((handler) => sameWorktreeHandler(handler, expected.hooks[0])),
			)
		)
			return [];
	}
	return added;
}

// A custom profile can itself be a Git checkout, independent of every selected link.
function profileScope(path) {
	// The settings directory may be new. Its first existing parent must
	// describe the same checkout the lexical walk below will inspect.
	const directory = dirname(path);
	const existing = lstatSync(directory, { throwIfNoEntry: false }) ? directory : dirname(directory);
	if (realpathSync(existing) !== existing) throw new Error("Aliased Claude profile path.");
	for (let root = dirname(path); ; root = dirname(root)) {
		if (lstatSync(join(root, ".git"), { throwIfNoEntry: false })) return { kind: "local", root };
		if (dirname(root) === root) return;
	}
}

/** A single Claude profile route, shared only by selected linked checkouts. */
export function reconcileClaudeLinks(hookPath, options = {}) {
	if (options.scope?.kind !== "local" || options.settingsPath) return "disabled";
	const { root } = options.scope;
	try {
		const checkout = hookPath && installCheckout(root);
		if (checkout && (checkout.root !== root || checkout.main === root)) return "disabled";
		const receipt = linkedReceipt(options);
		const { path, profile, directory, name } = receipt;
		if (!checkout && !receipt.read()) return "ready";
		for (const parent of [dirname(directory), directory]) ensurePrivateDirectory(parent);
		const work = () => {
			const saved = receipt.read();
			if (!checkout && !saved) return "ready";
			const record = saved ?? { version: 1, members: {}, groups: {} };
			const save = () => writeRuntimeJSON(directory, name, record, PROFILE_BYTES);
			if (!checkout && record.members[root]) {
				delete record.members[root];
				save(); // Revoke before even attempting settings cleanup.
			}
			const guard = profileScope(path);
			const { config, exists, identity } = readHookSettings(CLAUDE, path, undefined, true);
			const hooks = { ...config.hooks };
			// A competing profile edit can invalidate both snapshots without
			// installing our commands. Settle the receipt before any early exit.
			if (record.pending) {
				const { removed, replaced = {}, after } = record.pending;
				const live = (key, group) => ownedGroup(config, key.split(" ")[0], group, LINKED);
				const committed = fingerprint(config) === after;
				const unapplied =
					identity === record.pending.identity
						? record.pending.added
						: unappliedProfileSlots(record, config);
				for (const key of unapplied) delete record.groups[key];
				if (committed) for (const key of removed) delete record.groups[key];
				for (const [key, prior] of Object.entries(replaced))
					if (live(key, prior)) record.groups[key] = prior;
				delete record.pending;
				save();
			}
			if (config.disableAllHooks === true && checkout) return "disabled";
			ensureLocalPrivatePaths(guard, [path]);
			const before = JSON.stringify(record);
			const added = [];
			const replaced = {};
			let status = "ready";
			if (checkout) {
				const local = readHookSettings(
					CLAUDE,
					runtimeSettingsPath(CLAUDE, options),
					undefined,
					true,
				).config;
				if (local.disableAllHooks === true) return "disabled";
				// Startup runs through the resolved Node binary. Preserve the
				// persistent alias the installer placed in the native command.
				const expected = expectedWorktreeHandlers(CLAUDE, hookPath, options);
				const installed =
					registeredWorktreeHandler(local, expected, "UserPromptSubmit") ??
					registeredWorktreeHandler(local, expected, "SessionStart");
				const member = {
					id: checkout.id,
					server: options.server,
					node: quotedCommandNode(installed?.command) ?? options.node ?? process.execPath,
					slots: {},
				};
				for (const slot of linkedSlots(
					hookPath,
					{ ...options, node: member.node },
					profile,
					record.groups,
					true,
				)) {
					const { key, event, group } = slot;
					if (!ownedGroup(local, event, slot.local, LOCAL_MARKER)) {
						status = "disabled";
						continue;
					}
					if (!Object.hasOwn(record.groups, key)) {
						if (markedGroups({ hooks }, event, group, LINKED).length) {
							status = "disabled";
							continue;
						}
						record.groups[key] = group;
						hooks[event] = [...(hooks[event] ?? []), group];
						added.push(key);
					} else if (slot.migrate) {
						const owned = ownedGroup(config, event, record.groups[key], LINKED);
						if (owned) {
							replaced[key] = record.groups[key];
							record.groups[key] = group;
							hooks[event] = hooks[event].map((g) => (g === owned ? group : g));
						}
					}
					if (
						isDeepStrictEqual(record.groups[key], group) &&
						ownedGroup({ hooks }, event, group, LINKED)
					)
						member.slots[key] = fingerprint(slot.local);
					else status = "disabled";
				}
				if (!Object.keys(member.slots).length) return "disabled";
				record.members[root] = member;
			}
			const removed = [];
			for (const [key, group] of Object.entries(record.groups)) {
				if (Object.values(record.members).some((member) => member.slots[key])) continue;
				const event = key.split(" ")[0];
				const owned = ownedGroup(config, event, group, LINKED);
				if (!owned) continue;
				hooks[event] = hooks[event].filter((g) => g !== owned);
				if (!hooks[event].length) delete hooks[event];
				removed.push(key);
			}
			const changed = added.length || removed.length || Object.keys(replaced).length;
			if (changed) {
				record.pending = {
					identity,
					added,
					removed,
					replaced,
					after: fingerprint({ ...config, hooks }),
				};
				save();
				writeHookSettings(
					path,
					config,
					{ ...config, hooks },
					exists,
					identity,
					process.platform === "win32",
					guard,
				);
				for (const key of removed) delete record.groups[key];
				delete record.pending;
			}
			if (changed || before !== JSON.stringify(record)) save();
			return status;
		};
		const deadline = performance.now() + 750;
		do {
			const result = runtimeLock(directory, work, Date.now(), 60_000, `${name}.lock`);
			if (result !== null) return result;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
		} while (performance.now() < deadline);
	} catch {
		// An unavailable profile must never break native checkout handling.
	}
	return "failed";
}

/** Reject stale cached commands, including a removed or edited individual matcher, before stdin. */
export function linkedClaudeRoute(root, hookPath, argv, options) {
	const receipt = linkedReceipt(options);
	const record = receipt.read();
	const member = record?.members[root];
	if (!member || record.pending || !sameNode(member.node, process.execPath)) return;
	const scope = { kind: "local", root };
	const setup = { ...options, scope, node: member.node, server: member.server };
	const slot = linkedSlots(hookPath, setup, receipt.profile, record.groups).find((slot) =>
		isDeepStrictEqual(slot.argv, argv),
	);
	if (
		!slot ||
		member.slots[slot.key] !== fingerprint(slot.local) ||
		!isDeepStrictEqual(record.groups[slot.key], slot.group)
	)
		return;
	const checkout = installCheckout(root);
	if (checkout.id !== member.id || checkout.main === root) return;
	const live = (path, group, marker) => {
		const { config } = readHookSettings(CLAUDE, path, undefined, true);
		return config.disableAllHooks !== true && ownedGroup(config, slot.event, group, marker);
	};
	if (
		!live(receipt.path, slot.group, LINKED) ||
		!live(runtimeSettingsPath(CLAUDE, setup), slot.local, LOCAL_MARKER)
	)
		return;
	return { scope, event: slot.event, matcher: slot.group.matcher, server: member.server };
}

/** Native commands have no event argument. Only read an event when some live
 * checkout handler has no matching profile route, e.g. after an interrupted install. */
export function nativeClaudeEvents(checkout, hookPath, options) {
	const receipt = linkedReceipt(options);
	const record = receipt.read();
	const member = record?.members[checkout.root];
	if (member && (member.id !== checkout.id || member.server !== options.server)) return [];
	const { config: local } = readHookSettings(
		CLAUDE,
		runtimeSettingsPath(CLAUDE, options),
		undefined,
		true,
	);
	const { config: profile } = readHookSettings(CLAUDE, receipt.path, undefined, true);
	if (local.disableAllHooks === true || profile.disableAllHooks === true) return [];
	const expected = expectedWorktreeHandlers(CLAUDE, hookPath, options);
	const slots = linkedSlots(
		hookPath,
		{ ...options, node: member?.node },
		receipt.profile,
		record?.groups ?? {},
	);
	const available = [];
	const unapplied = unappliedProfileSlots(record, profile);
	for (const slot of slots) {
		const { key, event, local: group } = slot;
		if (!registeredWorktreeHandler(local, expected, event, group.matcher)) continue;
		const enrolled = record?.groups[key];
		if (enrolled && !unapplied.includes(key) && !ownedGroup(profile, event, enrolled, LINKED))
			continue;
		if (
			!record?.pending &&
			isDeepStrictEqual(enrolled, slot.group) &&
			member?.slots[key] === fingerprint(group) &&
			sameNode(member.node, process.execPath) &&
			ownedGroup(local, event, group, LOCAL_MARKER)
		)
			continue;
		available.push({ event, matcher: group.matcher });
	}
	return available;
}

/** Merge or remove only Pharaoh's local-readiness hooks; native trust remains with the client. */
export function syncLocalWorktreeHooks(client, hookPath, options = {}) {
	if (client === CLAUDE && !hookPath) reconcileClaudeLinks(null, options);
	syncCheckoutHooks(client, hookPath, options);
	if (client === CLAUDE && hookPath) reconcileClaudeLinks(hookPath, options);
}

function syncCheckoutHooks(client, hookPath, options) {
	const path = options.settingsPath ?? runtimeSettingsPath(client, options);
	if (hookPath) ensureLocalPrivatePaths(options.scope, [path]);
	const home = hookPath ? portableHookHome(client, options.scope, options) : undefined;
	let parseForStatus = false;
	if (!hookPath && client === "claude-code" && process.platform !== "win32") {
		try {
			parseForStatus = Boolean(worktreeOwnership(path, options).read().quota);
		} catch {
			// An unverified receipt cannot authorize restoring any user setting.
		}
	}
	const { config, exists, identity, hooks, ...removal } = settingsWithoutHandlers(
		client,
		path,
		Boolean(hookPath),
		LOCAL_MARKER,
		"local-worktree-hook.mjs",
		home,
		parseForStatus,
	);
	let changed = removal.changed;
	if (hookPath) {
		const handler = markedHandler(
			client,
			hookPath,
			options.node ?? process.execPath,
			LOCAL_MARKER,
			options.viaLauncher === true ? ["hook", "local-worktree"] : [],
			options.scope,
			options.server,
			home && "local-worktree",
		);
		const installed = reinstalledWorktreeHooks(config.hooks, handler, home);
		if (installed) {
			const old = { config, exists, identity };
			return upgradeWorktreeHooks(client, path, old, hookPath, options, [handler], installed);
		}
		for (const [event, group] of worktreeGroups(client, handler))
			hooks[event] = [...(hooks[event] ?? []), group];
		changed = true;
	}
	if (!changed && !parseForStatus) return;
	commitWorktreeSettings(client, path, { config, exists, identity }, hookPath, options, () => ({
		...config,
		hooks,
	}));
}

/** Repair Handoff on an installed profile. Native trust remains with the client. */
export function repairLocalWorktreeHooks(client, hookPath, options = {}) {
	if (!handoffHooksRegistered(client, hookPath, options)) return;
	const path = runtimeSettingsPath(client, options);
	const old = readHookSettings(client, path, undefined, true);
	const expected = expectedWorktreeHandlers(client, hookPath, options);
	upgradeWorktreeHooks(
		client,
		path,
		old,
		hookPath,
		options,
		expected,
		old.config.hooks,
		client === "codex",
	);
}

function upgradeWorktreeHooks(
	client,
	path,
	old,
	hookPath,
	options,
	expected,
	installed,
	preserveTimeouts = false,
) {
	const { config, exists, identity } = old;
	if (!installed || config.disableAllHooks === true) return;
	// Codex reviews each occupied slot, including its timeout. Only reinstall migrates it.
	const hooks = preserveTimeouts ? installed : repairHandoffTimeouts(installed, client, expected);
	const prompt =
		factoryGroup(hooks.UserPromptSubmit, expected, undefined, RESUME_HOOK_SECONDS) ??
		(preserveTimeouts && factoryGroup(hooks.UserPromptSubmit, expected, undefined, 3));
	if (!prompt || !worktreeRegistered(config, expected, client, options)) {
		// A customized or partial install can still have untouched slots. Only
		// migrate those timeouts. Do not add a handler, quota adapter or receipt.
		return writeHookSettings(
			path,
			config,
			{ ...config, hooks },
			exists,
			identity,
			process.platform === "win32",
			options.scope,
		);
	}
	const handler = prompt.hooks[0];
	const node = quotedCommandNode(handler.command) ?? options.node;
	commitWorktreeSettings(client, path, old, hookPath, { ...options, node }, (receipt) => {
		const next = { ...hooks };
		if (!receipt.compaction && !HANDOFF_BOUNDARIES.some((event) => Object.hasOwn(next, event)))
			for (const event of HANDOFF_BOUNDARIES) next[event] = [handoffGroup(handler, event)];
		if (client === "claude-code")
			for (const [key, event, matcher] of CLAUDE_HANDOFF_SLOTS) {
				const groups = next[event] ?? [];
				if (receipt[key] || groups.some((group) => group.matcher === matcher)) continue;
				next[event] = [...groups, handoffGroup(handler, event, matcher)];
			}
		return { ...config, hooks: next };
	});
}

function expectedWorktreeHandlers(client, hookPath, { home, scope, viaLauncher, server }) {
	const mode = viaLauncher ? ["hook", "local-worktree"] : [];
	const expected = [
		markedHandler(client, hookPath, process.execPath, LOCAL_MARKER, mode, scope, server),
	];
	if (viaLauncher && portableHookHome(client, scope, { portable: true, home }))
		expected.push(
			markedHandler(
				client,
				hookPath,
				process.execPath,
				LOCAL_MARKER,
				mode,
				scope,
				server,
				"local-worktree",
			),
		);
	return expected;
}

function matchesHandler(entry, expected) {
	return (
		entry?.enabled !== false &&
		expected.some((handler) => entry?.type === handler.type && sameWorktreeHandler(entry, handler))
	);
}

function sameWorktreeCommand(actual, expected, args) {
	if (actual === expected) return true;
	if (typeof actual !== "string") return false;
	if (args && isAbsolute(actual) && isAbsolute(expected)) return sameNode(actual, expected);
	const actualNode = quotedCommandNode(actual);
	const expectedNode = quotedCommandNode(expected);
	return (
		sameNode(actualNode, expectedNode) &&
		actual.slice(shellWord(actualNode).length) === expected.slice(shellWord(expectedNode).length)
	);
}

function registeredWorktreeHandler(config, expected, event, matcher) {
	return config.hooks?.[event]
		?.filter(
			(group) => group && group.enabled !== false && (group.matcher || undefined) === matcher,
		)
		.flatMap((group) => group.hooks ?? [])
		.find((entry) => matchesHandler(entry, expected));
}

function worktreeRegistered(config, expected, client, { event, taskCard, managedDestination }) {
	if (config.disableAllHooks === true) return false;
	const has = (event, matcher) =>
		Boolean(registeredWorktreeHandler(config, expected, event, matcher));
	if (
		managedDestination &&
		![
			["SessionStart"],
			["SessionEnd"],
			["PreToolUse", LOCAL_MCP_TOOLS],
			...(client === "claude-code" ? [["CwdChanged"]] : []),
			...handoffSlots(client),
		].every(([event, matcher]) => has(event, matcher))
	)
		return false;
	return (
		[
			"UserPromptSubmit",
			"Stop",
			client === "claude-code" ? "StopFailure" : "Interrupt",
			...(HANDOFF_BOUNDARIES.includes(event) ? [event] : []),
		].every((event) => has(event)) &&
		(!taskCard || (client === "claude-code" && has("PostToolUse", CLAUDE_TASK_CARDS))) &&
		(event !== "PostToolUseFailure" ||
			(client === "claude-code" && has("PostToolUseFailure", editMatcher(client)))) &&
		has("PostToolUse", editMatcher(client)) &&
		has("PreToolUse", editMatcher(client))
	);
}

/** Registration check only. The native host still decides whether each hook runs. */
export function handoffHooksRegistered(client, hookPath, options) {
	try {
		const path = runtimeSettingsPath(client, options);
		const { config } = readHookSettings(client, path, undefined, true);
		const expected = expectedWorktreeHandlers(client, hookPath, options);
		return worktreeRegistered(config, expected, client, options);
	} catch {
		return false;
	}
}

/**
 * Whether Codex gives the installed prompt hook today's time. An update keeps the three seconds of
 * an older install, because Codex would ask the person to trust a changed hook again.
 */
export function codexPromptHookHasTime(hookPath, options) {
	try {
		const { config } = readHookSettings(
			"codex",
			runtimeSettingsPath("codex", options),
			undefined,
			true,
		);
		const expected = expectedWorktreeHandlers("codex", hookPath, options);
		const ours = config.hooks.UserPromptSubmit.flatMap((group) => group.hooks).filter((entry) =>
			expected.some((candidate) => sameWorktreeHandler(entry, candidate)),
		);
		return ours.length > 0 && ours.every((entry) => entry.timeout >= RESUME_HOOK_SECONDS);
	} catch {
		return false;
	}
}

/**
 * Add or remove the session-start update notice (runtime/update-notice.mjs): one
 * SessionStart handler, beside every unrelated hook. Codex asks the person to
 * trust it once; the command stays the same across updates.
 * @param {"claude-code" | "codex"} client
 * @param {string | null} hookPath - The hook's stable copy, or null to remove it
 * @param {{ node?: string, settingsPath?: string, home?: string, env?: NodeJS.ProcessEnv, portable?: boolean }} [options]
 */
export function syncUpdateNoticeHook(client, hookPath, options = {}) {
	const path = options.settingsPath ?? runtimeSettingsPath(client, options);
	if (hookPath) ensureLocalPrivatePaths(options.scope, [path]);
	const home = hookPath ? portableHookHome(client, options.scope, options) : undefined;
	const { config, exists, identity, hooks, changed } = settingsWithoutHandlers(
		client,
		path,
		Boolean(hookPath),
		UPDATE_NOTICE_MARKER,
		UPDATE_NOTICE_HOOK,
		home,
	);
	if (hookPath) {
		const handler = markedHandler(
			client,
			hookPath,
			options.node ?? process.execPath,
			UPDATE_NOTICE_MARKER,
			[],
			options.scope,
			undefined,
			home && "update-notice",
		);
		// Already in place: keep its position, since Codex records trust by position.
		const owned = Object.values(config.hooks ?? {})
			.flat()
			.flatMap((group) => group.hooks)
			.filter((entry) => ownsHandler(entry, UPDATE_NOTICE_MARKER, UPDATE_NOTICE_HOOK));
		// Each one settled alone: [] is this machine's, null another machine's already guarded.
		const settled = owned.map((entry) => settleOwnedHandlers([entry], () => true, home));
		const mine = owned.filter((_, index) => settled[index]?.length === 0);
		if (
			mine.length === 1 &&
			settled.every((entry) => !entry?.length) &&
			JSON.stringify(mine[0]) === JSON.stringify(handler) &&
			config.hooks.SessionStart?.some((group) => group.hooks.includes(mine[0]))
		)
			return;
		hooks.SessionStart = [...(hooks.SessionStart ?? []), { hooks: [handler] }];
	} else if (!changed) return;
	writeHookSettings(
		path,
		config,
		{ ...config, hooks },
		exists,
		identity,
		process.platform === "win32",
		options.scope,
	);
}

/**
 * Every hook Pharaoh writes carries its family's marker as a word of its command (or, on
 * Windows, one of its args): `--pharaoh-<family>-v<n>` (runtime, local worktree, update
 * notice, native feed; scope arguments may follow it), or a project-memory comment,
 * `# pharaoh-project-memory:` then `user-v1`, `local-v1:<scope key>` or a legacy hash.
 */
const PHARAOH_MARK = /(?:^| )(?:--pharaoh-[a-z-]+-v\d+|# pharaoh-[a-z-]+:[\w:-]+)(?: |$)/;
/** The first two single-quoted shell words of a command: the Node and the script it runs. */
const NODE_AND_SCRIPT = /^'((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)'/;

/** The Node and script a Pharaoh-marked handler runs; nothing for any other handler. */
function markedExecutables(handler) {
	const command = String(handler?.command ?? "");
	// Windows Claude Code handlers name Node as the command and pass the script and marker as args.
	if (Array.isArray(handler?.args))
		return handler.args.some((arg) => PHARAOH_MARK.test(String(arg)))
			? [command, String(handler.args[0] ?? "")]
			: [];
	if (!PHARAOH_MARK.test(command)) return [];
	// The native feed's Claude Code commands may lead with PHARAOH_DEPENDENCY_HOOKS=1.
	const words = NODE_AND_SCRIPT.exec(command.replace(/^PHARAOH_DEPENDENCY_HOOKS=1 /, ""));
	return words ? [words[1], words[2]].map((word) => word.replaceAll("'\\''", "'")) : [];
}

/** Every handler in a client's hook settings, with its event; none when they can't be read. */
function settingsHandlers(client, options) {
	let hooks;
	try {
		// `local` reads Windows settings through the same privacy check the hook writers use.
		const path = options.settingsPath ?? runtimeSettingsPath(client, options);
		hooks = readHookSettings(client, path, undefined, true).config.hooks;
	} catch {
		return [];
	}
	if (!hooks || typeof hooks !== "object") return [];
	return Object.entries(hooks).flatMap(([event, groups]) =>
		(Array.isArray(groups) ? groups : []).flatMap((group) =>
			(Array.isArray(group?.hooks) ? group.hooks : []).map((handler) => ({ event, handler })),
		),
	);
}

/**
 * The client's settings folder and file that the Windows reader refuses, so no hook writer will
 * touch them. Both are asked, so the person can fix them together. Read-only; a path that is
 * absent or couldn't be checked isn't named, and other platforms have none.
 * @param {"claude-code" | "codex"} client
 * @param {{ settingsPath?: string, home?: string, env?: NodeJS.ProcessEnv, scope?: { kind: "global" } | { kind: "local", root: string } }} [options]
 * @returns {string[]}
 */
export function refusedHookSettings(client, options = {}) {
	if (process.platform !== "win32") return [];
	let path;
	try {
		path = options.settingsPath ?? runtimeSettingsPath(client, options);
	} catch {
		// A relative CODEX_HOME, CLAUDE_CONFIG_DIR or project root names no settings to check.
		return [];
	}
	return [dirname(path), path].filter((item) => {
		try {
			privatePath(item, item !== path);
			return false;
		} catch (error) {
			return privateStorageRefusalText(error) !== undefined;
		}
	});
}

/**
 * Pharaoh-marked hooks in a client's hook settings that can't run, because the absolute
 * Node or script path they name is gone: Node moved, or the settings came from another
 * machine. A portable entry can't run only when this machine's hook entry is missing or not
 * executable; another machine's guarded entry is never counted. Read-only; unmarked hooks
 * are never counted, and settings the hook writers would refuse to read (or any read
 * failure) report nothing.
 * @param {"claude-code" | "codex"} client
 * @param {{ settingsPath?: string, home?: string, env?: NodeJS.ProcessEnv, scope?: { kind: "global" } | { kind: "local", root: string } }} [options]
 * @returns {Array<{ event: string, missing: string }>} One entry per such handler: its event and the first missing path
 */
export function deadPharaohHooks(client, options = {}) {
	const entry = portableHookPath(options.home ?? homedir());
	return settingsHandlers(client, options).flatMap(({ event, handler }) => {
		const command = String(handler?.command ?? "");
		let missing;
		// The native feed's portable entry may set PHARAOH_DEPENDENCY_HOOKS=1 after its guard.
		const entryCommand = command.replace("; PHARAOH_DEPENDENCY_HOOKS=1 ", "; ");
		if (!Array.isArray(handler?.args) && portableHook(entryCommand) && PHARAOH_MARK.test(command)) {
			try {
				accessSync(entry, constants.X_OK);
			} catch {
				missing = entry;
			}
		} else
			missing = markedExecutables(handler).find((path) => isAbsolute(path) && !existsSync(path));
		return missing ? [{ event, missing }] : [];
	});
}

/**
 * How many Pharaoh-marked hooks in a client's hook settings are another machine's, kept
 * behind a guard that makes them do nothing here (a portable install leaves them so).
 * Read-only, like deadPharaohHooks.
 * @param {"claude-code" | "codex"} client
 * @param {{ settingsPath?: string, home?: string, env?: NodeJS.ProcessEnv, scope?: { kind: "global" } | { kind: "local", root: string } }} [options]
 * @returns {number}
 */
export function guardedPharaohHooks(client, options = {}) {
	return settingsHandlers(client, options).filter(({ handler }) => {
		const command = String(handler?.command ?? "");
		return guardedHook(command) && PHARAOH_MARK.test(command);
	}).length;
}

/**
 * How many Pharaoh-marked hooks name this machine's own absolute paths (under
 * `<home>/.pharaoh/`), which a portable install replaces. A computer sharing these settings
 * with the same home path runs them too until it installs this release. Read-only.
 * @param {"claude-code" | "codex"} client
 * @param {{ settingsPath?: string, home?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {number}
 */
export function ownAbsolutePharaohHooks(client, options = {}) {
	const own = join(options.home ?? homedir(), ".pharaoh") + sep;
	return settingsHandlers(client, options).filter(({ handler }) =>
		String(markedExecutables(handler)[1] ?? "").startsWith(own),
	).length;
}

/**
 * Write this machine's hook entry, `<home>/.pharaoh/bin/pharaoh-hook`: a shell script that
 * runs the stable launcher's hook mode with this machine's Node, so synced client settings
 * name only "$HOME/.pharaoh/bin/pharaoh-hook". Refuses a bin directory that is a link, not
 * this user's, or not private; leaves an unchanged entry as it is.
 * @param {{ home?: string, node: string, launcher: string }} options - This machine's Node and launcher
 * @returns {string} The entry's path
 */
export function writePortableHookShim({ home = homedir(), node, launcher }) {
	const entry = portableHookPath(home);
	const bin = dirname(entry);
	if (typeof process.getuid !== "function" || !isAbsolute(node) || !isAbsolute(launcher))
		throw new Error("Unsupported portable hook entry.");
	mkdirSync(bin, { recursive: true, mode: 0o700 });
	const directory = lstatSync(bin);
	if (!directory.isDirectory() || directory.uid !== process.getuid() || directory.mode & 0o077)
		throw new Error("The Pharaoh hook directory is not private to this user.");
	const content = [
		"#!/bin/sh",
		`# Pharaoh hook entry for this machine, written by install. Synced client settings name only "$HOME/.pharaoh/bin/pharaoh-hook".`,
		`exec ${shellWord(node)} ${shellWord(launcher)} hook "$@"`,
		"",
	].join("\n");
	const current = lstatSync(entry, { throwIfNoEntry: false });
	if (
		current?.isFile() &&
		current.uid === process.getuid() &&
		(current.mode & 0o777) === 0o700 &&
		readFileSync(entry, "utf8") === content
	)
		return entry;
	const temporary = join(bin, `.pharaoh-hook.${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, content, { flag: "wx", mode: 0o700 });
		// The mode asked for at creation is narrowed by umask; the entry must be executable.
		chmodSync(temporary, 0o700);
		renameSync(temporary, entry);
	} finally {
		rmSync(temporary, { force: true });
	}
	return entry;
}
