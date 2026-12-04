/**
 * Independently managed native hooks; memory and unrelated hook definitions are preserved.
 * Claude Code's Global worktree and update-notice hooks can be portable: they name this
 * machine's hook entry (writePortableHookShim) instead of its paths, for synced settings.
 */

import { randomUUID } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
	guardedHook,
	portableHook,
	portableHookCommand,
	portableHookHome,
	portableHookPath,
	settleOwnedHandlers,
} from "../project-memory/hook-config.mjs";
import { ensureLocalPrivatePaths } from "../project-memory/install-scope.mjs";
import { RUNTIME_TOOL_NAMES, runtimeUuid } from "./runtime-native.mjs";
import { runtimeProfilePath, runtimeScopeArguments, runtimeTargetId } from "./runtime-scope.mjs";
import { ensurePrivateDirectory, privatePath } from "./runtime-storage.mjs";
import { UPDATE_NOTICE_HOOK, UPDATE_NOTICE_MARKER } from "./update-notice.mjs";

export { runtimeScopeFromArguments, runtimeScopeMatches } from "./runtime-scope.mjs";

const MARKER = "--pharaoh-runtime-v1";
const OWNED = / --pharaoh-runtime-v1(?: '[0-9a-f-]{36}')?$/;
const COMMON = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"];
const TOOL_NAMES = `mcp__pharaoh__(?:${RUNTIME_TOOL_NAMES.join("|")})`;
const shellWord = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

function atLeast(build, floor) {
	if (typeof build !== "string" || !/^\d+\.\d+\.\d+$/.test(build)) return false;
	const actual = build.split(".").map(Number);
	for (let i = 0; i < floor.length; i++) if (actual[i] !== floor[i]) return actual[i] > floor[i];
	return true;
}

/** Merge/remove only this observer's marked handlers, keeping every unrelated matcher and option. */
export function updateRuntimeHooks(
	config,
	client,
	hookPath,
	node = process.execPath,
	clientBuild,
	generation,
	selectionId,
	metadataVersion = 1,
	targetId,
) {
	if (
		config.hooks !== undefined &&
		(!config.hooks || typeof config.hooks !== "object" || Array.isArray(config.hooks))
	)
		throw new Error("Invalid native hook configuration.");
	const hooks = { ...(config.hooks ?? {}) };
	const marker =
		!hookPath && runtimeUuid(generation)
			? new RegExp(` '${generation}'(?: '[0-9a-f-]{36}')? ${MARKER}$`)
			: OWNED;
	let changed = false;
	for (const [event, groups] of Object.entries(hooks)) {
		if (!Array.isArray(groups)) throw new Error("Invalid native hook configuration.");
		hooks[event] = groups.flatMap((group) => {
			if (!Array.isArray(group?.hooks)) throw new Error("Invalid native hook configuration.");
			const kept = group.hooks.filter((handler) => !marker.test(String(handler?.command ?? "")));
			if (kept.length === group.hooks.length) return [group];
			changed = true;
			return kept.length ? [{ ...group, hooks: kept }] : [];
		});
		if (groups.length && !hooks[event].length) delete hooks[event];
	}
	if (hookPath) {
		const claude = client === "claude-code";
		if (!runtimeUuid(generation)) throw new Error("Invalid runtime hook generation.");
		const selector =
			typeof targetId === "string" && /^[a-f0-9]{64}$/.test(targetId)
				? ` --target ${shellWord(targetId)}`
				: "";
		const command = `${[node, hookPath, client].map(shellWord).join(" ")}${selector} ${shellWord(generation)}${runtimeUuid(selectionId) ? ` ${shellWord(selectionId)}` : ""} ${MARKER}`;
		const events = [
			...COMMON,
			...(claude ? ["PreToolUse", "PostToolUseFailure", "StopFailure"] : ["Interrupt"]),
		];
		if (metadataVersion === 2 && claude && atLeast(clientBuild, [2, 1, 251]))
			events.push("PostModelSwitch");
		if (claude && atLeast(clientBuild, [2, 1, 69])) events.push("InstructionsLoaded");
		// 2.1.318 is a documented-current baseline, not a claim about introduction.
		if (claude && atLeast(clientBuild, [2, 1, 318])) events.push("UserPromptExpansion");
		if (!claude && atLeast(clientBuild, [0, 164, 0])) events.push("PostModelRequest");
		for (const event of events) {
			const matcher = {
				PreToolUse: "^Skill$",
				PostToolUse: `^(?:${claude ? "Skill|" : ""}${TOOL_NAMES})$`,
				PostToolUseFailure: `^${TOOL_NAMES}$`,
				UserPromptExpansion:
					"^pharaoh:(?:pharaoh|plan|review|refactor|debug|verify|brainstorm|tdd)$",
			}[event];
			hooks[event] = [
				...(hooks[event] ?? []),
				{ ...(matcher && { matcher }), hooks: [{ type: "command", command, timeout: 3 }] },
			];
		}
	}
	if (!hookPath && !changed) return config;
	return { ...config, hooks };
}

/** Resolve the active native settings file without creating or reading it. */
export function runtimeSettingsPath(client, options = {}) {
	if (options.scope?.kind === "local") {
		if (!isAbsolute(options.scope.root)) throw new Error("Invalid local runtime root.");
		return resolve(
			options.scope.root,
			client === "codex" ? ".codex/hooks.json" : ".claude/settings.local.json",
		);
	}
	return runtimeProfilePath(client, options);
}

function settingsIdentity(stat) {
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function currentSettingsIdentity(path) {
	try {
		return settingsIdentity(lstatSync(path));
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return null;
	}
}

function readHookSettings(client, path, removalMarker, local = false) {
	const root = dirname(path);
	const windows = local && process.platform === "win32";
	if (
		!isAbsolute(path) ||
		!(client === "codex" ? ["hooks.json"] : ["settings.json", "settings.local.json"]).includes(
			basename(path),
		) ||
		!["claude-code", "codex"].includes(client) ||
		(!windows && typeof process.getuid !== "function")
	)
		throw new Error("Unsupported native hook configuration.");
	try {
		const stat = windows ? privatePath(root, true) : lstatSync(root);
		if (!stat.isDirectory() || (!windows && stat.uid !== process.getuid()))
			throw new Error("Native settings directory is not owner-controlled.");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return { config: {}, exists: false, identity: null };
	}
	let config = {};
	let identity = null;
	try {
		const stat = windows ? privatePath(path) : lstatSync(path);
		if (!stat.isFile() || (!windows && stat.uid !== process.getuid()) || stat.size > 262_144)
			throw new Error("Unsafe native hook settings.");
		identity = settingsIdentity(stat);
		const source = readFileSync(path, "utf8");
		// A removal needs to parse only settings that can contain a command we wrote.
		if (removalMarker && !source.includes(removalMarker)) return { config, exists: true, identity };
		config = JSON.parse(source);
		if (!config || typeof config !== "object" || Array.isArray(config))
			throw new Error("Invalid native hook settings.");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	return { config, exists: true, identity };
}

function acceptsAutomaticHooks(config, client) {
	return (
		!(client === "claude-code" && config.disableAllHooks === true) &&
		updateRuntimeHooks(config, client, null) === config
	);
}

/** Check that automatic enrollment can add hooks without replacing a previous observer. */
export function supportsAutomaticRuntimeHooks(client, options) {
	return acceptsAutomaticHooks(
		readHookSettings(client, runtimeSettingsPath(client, options)).config,
		client,
	);
}

/** Install/remove independently marked user hooks without following configuration symlinks. */
export function syncRuntimeHooks(client, hookPath, options = {}) {
	const path = options.settingsPath ?? runtimeSettingsPath(client, options);
	if (hookPath) ensureLocalPrivatePaths(options.scope, [path]);
	const { config, exists, identity } = readHookSettings(client, path);
	if (hookPath && client === "claude-code" && config.disableAllHooks === true)
		throw new Error("Claude Code hooks are disabled.");
	if (hookPath && options.automatic && !acceptsAutomaticHooks(config, client))
		throw new Error("Native hook settings changed during setup.");
	const next = updateRuntimeHooks(
		config,
		client,
		hookPath,
		options.node,
		options.clientBuild,
		options.generation,
		undefined,
		options.metadataVersion,
		options.targetId ??
			(options.scope?.kind === "local" ? runtimeTargetId(client, options) : undefined),
	);
	writeHookSettings(path, config, next, exists, identity, false, options.scope);
}

function writeHookSettings(path, config, next, exists, identity, windows = false, scope) {
	if (JSON.stringify(next) === JSON.stringify(config)) return;
	const temporary = join(dirname(path), `${randomUUID()}.runtime.tmp`);
	ensureLocalPrivatePaths(scope, [path, temporary]);
	if (!exists) {
		if (windows) ensurePrivateDirectory(dirname(path));
		else mkdirSync(dirname(path), { mode: 0o700 });
	}
	try {
		writeFileSync(temporary, `${JSON.stringify(next, null, "\t")}\n`, { flag: "wx", mode: 0o600 });
		if (windows) privatePath(temporary);
		if (currentSettingsIdentity(path) !== identity)
			throw new Error("Native hook settings changed during setup.");
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

const LOCAL_MARKER = "--pharaoh-local-worktree-v1";
const LOCAL_MCP_TOOLS =
	"^mcp__pharaoh__(?:get_blast_radius|pharaoh_local_worktree_status|pharaoh_memory_(?:recall|expand|capture|feedback))$";
const powerShellWord = (value) => `'${String(value).replaceAll("'", "''")}'`;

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
function settingsWithoutHandlers(client, path, adding, marker, script, home) {
	const { config, exists, identity } = readHookSettings(
		client,
		path,
		adding ? undefined : marker,
		true,
	);
	if (adding && client === "claude-code" && config.disableAllHooks === true)
		throw new Error("Claude Code hooks are disabled.");
	if (
		config.hooks !== undefined &&
		(!config.hooks || typeof config.hooks !== "object" || Array.isArray(config.hooks))
	)
		throw new Error("Invalid native hook configuration.");

	const hooks = { ...(config.hooks ?? {}) };
	let changed = false;
	for (const [event, groups] of Object.entries(hooks)) {
		if (!Array.isArray(groups)) throw new Error("Invalid native hook configuration.");
		hooks[event] = groups.flatMap((group) => {
			if (!Array.isArray(group?.hooks)) throw new Error("Invalid native hook configuration.");
			const kept = settleOwnedHandlers(
				group.hooks,
				(handler) => ownsHandler(handler, marker, script),
				home,
			);
			if (!kept) return [group];
			changed = true;
			return kept.length ? [{ ...group, hooks: kept }] : [];
		});
		if (groups.length && !hooks[event].length) delete hooks[event];
	}
	return { config, exists, identity, hooks, changed };
}

/** Merge or remove only Pharaoh's local-readiness hooks; native trust remains with the client. */
export function syncLocalWorktreeHooks(client, hookPath, options = {}) {
	const path = options.settingsPath ?? runtimeSettingsPath(client, options);
	if (hookPath) ensureLocalPrivatePaths(options.scope, [path]);
	const home = hookPath ? portableHookHome(client, options.scope, options) : undefined;
	const { config, exists, identity, hooks, ...removal } = settingsWithoutHandlers(
		client,
		path,
		Boolean(hookPath),
		LOCAL_MARKER,
		"local-worktree-hook.mjs",
		home,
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
		const events =
			client === "claude-code"
				? [
						"SessionStart",
						"UserPromptSubmit",
						"PreToolUse",
						"Stop",
						"StopFailure",
						"SessionEnd",
						"CwdChanged",
					]
				: ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop", "Interrupt", "SessionEnd"];
		for (const event of events) {
			const matcher = event === "PreToolUse" ? LOCAL_MCP_TOOLS : undefined;
			hooks[event] = [
				...(hooks[event] ?? []),
				{
					...(matcher && { matcher }),
					hooks: [handler],
				},
			];
		}
		const editMatcher = client === "claude-code" ? "^(?:Edit|Write|MultiEdit)$" : "^apply_patch$";
		for (const event of ["PreToolUse", "PostToolUse"]) {
			hooks[event] = [...(hooks[event] ?? []), { matcher: editMatcher, hooks: [handler] }];
		}
		changed = true;
	}
	if (!changed) return;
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
	const words = NODE_AND_SCRIPT.exec(command);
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
		if (!Array.isArray(handler?.args) && portableHook(command) && PHARAOH_MARK.test(command)) {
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
