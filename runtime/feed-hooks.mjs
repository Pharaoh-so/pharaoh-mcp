/** Managed native context hooks and stable, per-adapter registration identities. */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	portableHook,
	portableHookCommand,
	portableHookHome,
	portableHookPath,
	portableHookReady,
} from "../project-memory/hook-config.mjs";
import { ensureLocalPrivatePaths } from "../project-memory/install-scope.mjs";
import { runtimeSettingsPath } from "./runtime-hooks.mjs";
import {
	ensurePrivateDirectory,
	readRuntimeJSON,
	runtimeLock,
	writeRuntimeJSON,
} from "./runtime-storage.mjs";

export const NATIVE_FEED_MARKER = "--pharaoh-native-feed-v1";
/** Set to 1 in the hook command once the dependency feed's hooks are registered. */
export const DEPENDENCY_HOOKS_ENV = "PHARAOH_DEPENDENCY_HOOKS";
const DEPENDENCY_PREFIX = `${DEPENDENCY_HOOKS_ENV}=1 `;
const CLIENTS = ["claude-code", "codex"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const word = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

function settingsRoot(options = {}) {
	const home = resolve(options.home ?? homedir());
	return join(home, ".pharaoh", "private", "feed");
}

function ensureSettingsRoot(options = {}) {
	const root = settingsRoot(options);
	for (const directory of [dirname(dirname(root)), dirname(root), root])
		ensurePrivateDirectory(directory);
	return root;
}

/** Read the saved feed choice; a missing choice enables setup and malformed state disables it. */
export function nativeFeedEnabled(client, options = {}) {
	if (!CLIENTS.includes(client)) return false;
	const path = join(settingsRoot(options), `choice-${client}.json`);
	const value = readRuntimeJSON(path, 1024);
	if (value?.version === 1 && typeof value.enabled === "boolean") return value.enabled;
	try {
		lstatSync(path);
		return false;
	} catch (error) {
		return error.code === "ENOENT";
	}
}

/** Persist an explicit feed choice independently of memory and runtime analytics. */
export function setNativeFeedEnabled(client, enabled, options = {}) {
	if (!CLIENTS.includes(client) || typeof enabled !== "boolean" || process.platform === "win32")
		throw new Error("Native context preferences are unavailable for this client.");
	const root = ensureSettingsRoot(options);
	writeRuntimeJSON(root, `choice-${client}.json`, { version: 1, enabled }, 1024);
}

/** Persist the preview choice without changing native hook trust or the base feed choice. */
export function setNativeFeedPreviewEnabled(client, enabled, options = {}) {
	if (!CLIENTS.includes(client) || typeof enabled !== "boolean" || process.platform === "win32")
		throw new Error("Native context preview is unavailable for this client.");
	writeRuntimeJSON(
		ensureSettingsRoot(options),
		`preview-${client}.json`,
		{ version: 1, enabled },
		256,
	);
}

const DEPENDENCY_MODES = ["deliver", "shadow", "off"];
/**
 * The dependency feed's mode for this install: "deliver", "shadow", or null when off. On by
 * default for Claude Code (Dan, 2026-12-04); Codex reads cannot qualify yet, so it stays off
 * unless chosen. A saved choice wins; a malformed one turns the feed off. Never on Windows.
 */
export function nativeFeedDependencyMode(client, options = {}) {
	if (!CLIENTS.includes(client) || process.platform === "win32") return null;
	const path = join(settingsRoot(options), `dependency-${client}.json`);
	const value = readRuntimeJSON(path, 256);
	if (value?.version === 1 && DEPENDENCY_MODES.includes(value.mode))
		return value.mode === "off" ? null : value.mode;
	try {
		lstatSync(path);
		return null;
	} catch (error) {
		return error.code === "ENOENT" && client === "claude-code" ? "deliver" : null;
	}
}

/**
 * Choose the dependency feed's mode (no user-facing command yet): "deliver", "shadow" or
 * "off", or null for the default. The hooks follow at the next sync.
 */
export function setNativeFeedDependencyMode(client, mode, options = {}) {
	if (
		!CLIENTS.includes(client) ||
		(mode !== null && !DEPENDENCY_MODES.includes(mode)) ||
		process.platform === "win32"
	)
		throw new Error("The dependency feed is unavailable for this client.");
	const root = ensureSettingsRoot(options);
	if (mode === null) rmSync(join(root, `dependency-${client}.json`), { force: true });
	else writeRuntimeJSON(root, `dependency-${client}.json`, { version: 1, mode }, 256);
}

/**
 * Why parallel-agent notices are or aren't on for this install, from local files only, with the
 * hook's precedence: a saved choice wins, else Claude Code's default needs hooks that carry
 * DEPENDENCY_HOOKS_ENV. A per-session PHARAOH_NATIVE_DEPENDENCY_FEED isn't visible here.
 * @param {string} client - "claude-code" or "codex"
 * @param {{ home?: string, env?: object, settingsPath?: string }} [options]
 * @returns {"on" | "shadow" | "off-choice" | "off-native" | "off-hooks" | "not-installed" | "unsupported"}
 */
export function nativeFeedDependencyState(client, options = {}) {
	if (!CLIENTS.includes(client) || process.platform === "win32") return "unsupported";
	if (!nativeFeedEnabled(client, options)) return "off-native";
	const choicePath = join(settingsRoot(options), `dependency-${client}.json`);
	const choice = readRuntimeJSON(choicePath, 256);
	if (choice?.version === 1 && DEPENDENCY_MODES.includes(choice.mode))
		return choice.mode === "deliver" ? "on" : choice.mode === "shadow" ? "shadow" : "off-choice";
	try {
		lstatSync(choicePath);
		return "off-choice"; // present but malformed: the hook treats it as off
	} catch (error) {
		if (error.code !== "ENOENT") return "off-choice";
	}
	if (client !== "claude-code") return "unsupported";
	const commands = feedCommands(client, options);
	if (!commands.length) return "not-installed";
	return commands.some(carriesDependency) ? "on" : "off-hooks";
}

/** The commands of Pharaoh's feed handlers in a client's settings; none unless read safely. */
function feedCommands(client, options) {
	try {
		const found = readFeedSettings(options.settingsPath ?? runtimeSettingsPath(client, options));
		if (!found) return [];
		return Object.values(JSON.parse(found.source).hooks ?? {})
			.flatMap((groups) => (Array.isArray(groups) ? groups : []))
			.flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []))
			.filter(ownsFeedHandler)
			.map((handler) => handler.command);
	} catch {
		// An unreadable or unsafe settings file has no hooks this install can rely on.
		return [];
	}
}

// The Node line of this machine's hook entry (writePortableHookShim).
const ENTRY_NODE = /^exec '((?:[^']|'\\'')*)' /m;
/**
 * The Node that runs a client's native feed hook here, for timing its start: only one this
 * machine's install wrote. Anyone can end a command with NATIVE_FEED_MARKER (a cloned repo's
 * Local settings can), so the settings must pass readFeedSettings' checks and hold exactly the
 * handlers desiredFeedHooks writes for the registration saved here, at least one in an enabled
 * group. A portable command runs the Node of this machine's owner-private hook entry.
 * Reads local files only.
 * @param {"claude-code" | "codex"} client
 * @param {{ home?: string, env?: NodeJS.ProcessEnv, settingsPath?: string, scope?: object }} [options]
 * @returns {string | null} An absolute Node path, or null when no such hook names one
 */
export function nativeFeedHookNode(client, options = {}) {
	if (!CLIENTS.includes(client) || process.platform === "win32") return null;
	try {
		const saved = readRuntimeJSON(join(settingsRoot(options), `registration-${client}.json`), 1024);
		if (saved?.version !== 1 || saved.client !== client) return null;
		const own = ownedFeedHooks(client, options, saved.registration);
		if (!own?.owned.some((group) => group.enabled !== false && group.disabled !== true))
			return null;
		const written = { ...options, ...own.identity, registration: saved.registration };
		const exact = [true, false].some((dependency) =>
			matchingFeedHooks(
				own.config.hooks,
				desiredFeedHooks(client, own.hookPath, written, dependency),
			),
		);
		if (!exact) return null;
		const node = own.identity.portable ? entryNode(options.home ?? homedir()) : own.identity.node;
		return node && isAbsolute(node) ? node : null;
	} catch {
		// Unsafe or malformed settings, or no entry on this machine: no Node this install wrote.
		return null;
	}
}

// The Node this machine's hook entry runs, once the entry is owner-private (portableHookReady).
function entryNode(home) {
	if (!portableHookReady(home)) return undefined;
	return ENTRY_NODE.exec(readFileSync(portableHookPath(home), "utf8"))?.[1].replaceAll(
		"'\\''",
		"'",
	);
}

const BUILD = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
/**
 * Remember the client build the proxy last negotiated, so an offline diagnosis can say whether
 * the feed admits it. Rewritten only when the build changes or the record is an hour old.
 * @param {string} client - The managed feed adapter
 * @param {{ name?: string, version?: string } | undefined} info - Negotiated MCP clientInfo
 */
export function recordNativeClientBuild(client, info, options = {}) {
	if (
		!CLIENTS.includes(client) ||
		process.platform === "win32" ||
		typeof info?.name !== "string" ||
		!/^[a-z0-9-]{1,40}$/.test(info.name) ||
		!BUILD.test(info.version ?? "")
	)
		return;
	const now = options.now ?? Date.now();
	const prior = lastNativeClientBuild(client, options);
	if (prior?.name === info.name && prior.version === info.version && now - prior.seenAt < 3_600_000)
		return;
	writeRuntimeJSON(
		ensureSettingsRoot(options),
		`client-build-${client}.json`,
		{ version: 1, name: info.name, clientVersion: info.version, seenAt: now },
		256,
	);
}

/** The client build recorded by recordNativeClientBuild, or null. */
export function lastNativeClientBuild(client, options = {}) {
	if (!CLIENTS.includes(client)) return null;
	const value = readRuntimeJSON(join(settingsRoot(options), `client-build-${client}.json`), 256);
	return value?.version === 1 &&
		typeof value.name === "string" &&
		BUILD.test(value.clientVersion ?? "") &&
		Number.isFinite(value.seenAt)
		? { name: value.name, version: value.clientVersion, seenAt: value.seenAt }
		: null;
}

/** Resolve the native settings file shared by this adapter's managed feed hooks. */
export function nativeFeedSettingsPath(client, options = {}) {
	return runtimeSettingsPath(client, options);
}

/** Obtain the install's stable adapter registration; an unsafe or busy store is refused. */
export function nativeFeedRegistration(client, options = {}) {
	if (!CLIENTS.includes(client) || process.platform === "win32")
		throw new Error("Native context hooks are unavailable for this client.");
	const root = ensureSettingsRoot(options);
	const name = `registration-${client}.json`;
	const result = runtimeLock(
		root,
		() => {
			const current = readRuntimeJSON(join(root, name), 1024);
			if (current?.version === 1 && current.client === client && UUID.test(current.registration))
				return current.registration;
			try {
				lstatSync(join(root, name));
				throw new Error("Native context registration is invalid.");
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
			const registration = randomUUID();
			writeRuntimeJSON(root, name, { version: 1, client, registration }, 1024);
			return registration;
		},
		Date.now(),
		30_000,
		"registration.lock",
	);
	if (!result) throw new Error("Native context registration is busy. Retry installation.");
	return result;
}

function ownsFeedHandler(entry) {
	return typeof entry?.command === "string" && entry.command.endsWith(` ${NATIVE_FEED_MARKER}`);
}

const fileIdentity = (stat) =>
	`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

// The settings text and the file's identity when read, or null while it (or its directory)
// doesn't exist. Refuses a link, another user's file or an oversized one.
function readFeedSettings(path) {
	try {
		const directory = lstatSync(dirname(path));
		if (!directory.isDirectory() || directory.uid !== process.getuid())
			throw new Error("Unsafe native settings directory.");
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.uid !== process.getuid() || stat.size > 262_144)
			throw new Error("Unsafe native settings.");
		return { before: fileIdentity(stat), source: readFileSync(path, "utf8") };
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

const hookSettings = (config) =>
	Boolean(config) &&
	typeof config === "object" &&
	!Array.isArray(config) &&
	(config.hooks === undefined ||
		(Boolean(config.hooks) && typeof config.hooks === "object" && !Array.isArray(config.hooks)));

function desiredFeedHooks(
	client,
	hookPath,
	options,
	dependency = client === "claude-code" && nativeFeedDependencyMode(client, options) !== null,
) {
	// A portable command (Claude Code Global, entry in place: portableHookHome) names this
	// machine's hook entry and no registration, so settings synced between machines run on
	// each: the hook reads the registration this machine's install saved, and a machine that
	// never registered stays silent (readFeedRegistration).
	const portable =
		options.viaLauncher === true && portableHookHome(client, options.scope, options) !== undefined;
	if (
		(!portable && (typeof hookPath !== "string" || !isAbsolute(hookPath))) ||
		!UUID.test(options.registration)
	)
		throw new Error("Invalid native context registration.");
	const serverArgv = options.serverArgv ?? [];
	if (
		!(
			serverArgv.length === 0 ||
			(serverArgv.length === 2 && serverArgv[0] === "--server" && typeof serverArgv[1] === "string")
		)
	)
		throw new Error("Invalid native context server arguments.");
	// With the dependency feed on, Claude Code also hears failed calls and the file tools that
	// may write, so those own changes never look like someone else's (Agent and Monitor are not
	// heard yet: PROGRESS.md residual risks). Grep, Glob, ToolSearch and SendMessage add quiet
	// boundaries: in stage 1 a ToolSearch was a worker's only call between a sibling's change
	// and its own reread. TaskStop adds an ambiguous one. DEPENDENCY_HOOKS_ENV tells the hook
	// these are registered: only then does the default deliver, so an install whose hooks
	// predate it stays quiet until a session start refreshes them (refreshNativeFeedHooks).
	// It is a leading environment assignment, not an argument: hook code from before it
	// rejects any argument it doesn't know and then emits nothing at all, and that code can
	// run this command after a launcher fallback, an older install or a revert. Claude Code
	// runs hooks through a shell.
	// The portable entry's guard ends at its first "; ": the assignment goes right after it.
	const command = portable
		? portableHookCommand(
				["native-feed", "--client", client, ...serverArgv],
				NATIVE_FEED_MARKER,
			).replace("; ", `; ${dependency ? DEPENDENCY_PREFIX : ""}`)
		: (dependency ? DEPENDENCY_PREFIX : "") +
			[
				options.node ?? process.execPath,
				hookPath,
				...(options.viaLauncher ? ["hook", "native-feed"] : []),
				"--client",
				client,
				"--feed-registration",
				options.registration,
				...serverArgv,
			]
				.map(word)
				.join(" ") +
			` ${NATIVE_FEED_MARKER}`;
	const matchers = dependency
		? {
				PostToolUse:
					"^(?:Bash|Read|Grep|Glob|Edit|Write|MultiEdit|NotebookEdit|ToolSearch|SendMessage|TaskStop|mcp__.*)$",
				PostToolUseFailure: "^(?:Bash|NotebookEdit|mcp__.*)$",
			}
		: {
				PostToolUse:
					"^(?:Bash|Read|Edit|Write|MultiEdit|apply_patch|exec_command|mcp__pharaoh__.*)$",
			};
	const events = ["SessionStart", "UserPromptSubmit", "SubagentStart", ...Object.keys(matchers)];
	return Object.fromEntries(
		events.map((event) => [
			event,
			{
				...(matchers[event] ? { matcher: matchers[event] } : {}),
				hooks: [{ type: "command", command, timeout: 1 }],
			},
		]),
	);
}

// Native clients key trust to hook position. A user adding a later handler must not move ours.
function matchingFeedHooks(hooks, desired) {
	const seen = new Set();
	for (const [event, groups] of Object.entries(hooks ?? {})) {
		if (!Array.isArray(groups)) return false;
		for (const group of groups) {
			if (!Array.isArray(group?.hooks)) return false;
			for (const handler of group.hooks) {
				if (!ownsFeedHandler(handler)) continue;
				if (
					!desired[event] ||
					seen.has(event) ||
					group.matcher !== desired[event].matcher ||
					JSON.stringify(handler) !== JSON.stringify(desired[event].hooks[0])
				)
					return false;
				seen.add(event);
			}
		}
	}
	return seen.size === Object.keys(desired).length;
}

/** Read-only proof that the managed registration still has all enabled feed handlers. */
export function nativeFeedHooksReady(client, hookPath, options = {}) {
	try {
		if (process.platform === "win32" || !nativeFeedEnabled(client, options)) return false;
		const registration = readRuntimeJSON(
			join(settingsRoot(options), `registration-${client}.json`),
			1024,
		);
		if (
			registration?.version !== 1 ||
			registration.client !== client ||
			registration.registration !== options.registration
		)
			return false;
		const found = readFeedSettings(options.settingsPath ?? runtimeSettingsPath(client, options));
		if (!found) return false;
		const config = JSON.parse(found.source);
		const desired = desiredFeedHooks(client, hookPath, options);
		if (!config || config.disableAllHooks === true || !matchingFeedHooks(config.hooks, desired))
			return false;
		return Object.entries(desired).every(([name]) =>
			config.hooks[name].some(
				(group) =>
					group.enabled !== false &&
					group.disabled !== true &&
					group.hooks.some((handler) => ownsFeedHandler(handler)),
			),
		);
	} catch {
		return false;
	}
}

/** Install/remove only Pharaoh's feed handlers; native trust and unrelated hooks are preserved. */
export function syncNativeFeedHooks(client, hookPath, options = {}) {
	if (process.platform === "win32" && !hookPath) return;
	if (!CLIENTS.includes(client) || process.platform === "win32")
		throw new Error("Native context hooks are unavailable for this client.");
	if (hookPath && !nativeFeedEnabled(client, options)) hookPath = null;
	const path = options.settingsPath ?? runtimeSettingsPath(client, options);
	if (!isAbsolute(path)) throw new Error("Native context settings path is invalid.");
	const found = readFeedSettings(path);
	// Removal never needs to parse an unrelated settings file, including malformed JSON.
	if (!hookPath && !found?.source.includes(NATIVE_FEED_MARKER)) return;
	const config = found ? JSON.parse(found.source) : {};
	if (!hookSettings(config)) throw new Error("Invalid native hook settings.");
	if (hookPath && config.disableAllHooks === true) throw new Error("Native hooks are disabled.");
	const desired = hookPath ? desiredFeedHooks(client, hookPath, options) : null;
	if (desired && matchingFeedHooks(config.hooks, desired)) return;
	writeFeedHooks(path, config, found?.before ?? null, desired, options.scope);
}

// A portable feed command, with or without DEPENDENCY_HOOKS_ENV after its guard.
const portableFeed = (command) => portableHook(command.replace(`; ${DEPENDENCY_PREFIX}`, "; "));
// Whether a feed command carries DEPENDENCY_HOOKS_ENV, in either form desiredFeedHooks writes.
const carriesDependency = (command) =>
	command.startsWith(DEPENDENCY_PREFIX) ||
	(portableFeed(command) && command.includes(`; ${DEPENDENCY_PREFIX}`));

// The installer's arguments, read back from a command desiredFeedHooks wrote. The caller writes
// them again and compares, so a misread can only fail to match. A portable command names no
// Node, hook path or registration: the caller keeps its own.
function feedCommandArguments(command) {
	const portable = portableFeed(command);
	const body = (
		command.startsWith(DEPENDENCY_PREFIX) ? command.slice(DEPENDENCY_PREFIX.length) : command
	).slice(0, -NATIVE_FEED_MARKER.length - 1);
	const words = [...body.matchAll(/'((?:[^']|'\\'')*)'/g)].map(([, word]) =>
		word.replaceAll("'\\''", "'"),
	);
	if (portable) {
		const [family, clientFlag, client, ...serverArgv] = words;
		return family === "native-feed" && clientFlag === "--client"
			? { portable: true, viaLauncher: true, client, serverArgv }
			: null;
	}
	const [node, hookPath, ...rest] = words;
	const viaLauncher = rest[0] === "hook" && rest[1] === "native-feed";
	const [clientFlag, client, registrationFlag, registration, ...serverArgv] = viaLauncher
		? rest.slice(2)
		: rest;
	return clientFlag === "--client" && registrationFlag === "--feed-registration"
		? { node, hookPath, viaLauncher, client, registration, serverArgv }
		: null;
}

// The groups holding Pharaoh's feed handlers in a client's settings, read with readFeedSettings'
// checks, and the installer arguments the first one's command was written with. Null when hooks
// are off, none is there, or that command names another client or `registration`. Throws on
// unsafe or malformed settings.
function ownedFeedHooks(client, options, registration) {
	const path = options.settingsPath ?? runtimeSettingsPath(client, options);
	const found = readFeedSettings(path);
	if (!found?.source.includes(NATIVE_FEED_MARKER)) return null;
	const config = JSON.parse(found.source);
	if (!hookSettings(config) || config.disableAllHooks === true) return null;
	const owned = Object.values(config.hooks ?? {}).flatMap((groups) =>
		Array.isArray(groups)
			? groups.filter((group) => Array.isArray(group?.hooks) && group.hooks.some(ownsFeedHandler))
			: [],
	);
	if (!owned.length) return null;
	const {
		hookPath,
		client: named,
		...identity
	} = feedCommandArguments(owned[0].hooks.find(ownsFeedHandler).command) ?? {};
	// A portable command names no registration: the one saved on this machine is the one it runs.
	if (named !== client || (!identity.portable && identity.registration !== registration))
		return null;
	return { path, found, config, owned, hookPath, identity };
}

/**
 * At session start, bring Pharaoh's own Claude Code feed handlers to what this version's
 * installer writes, so an update reaches hooks that predate it without another install. It
 * rewrites them only when they are exactly the other shape this installer writes for the
 * running registration, with the same Node, hook path and server. A saved off choice, disabled
 * hooks, an edited handler and every entry Pharaoh doesn't own stay as they are; Codex and
 * Windows keep what install wrote. Reads and writes local files only.
 * @param {"claude-code" | "codex"} client
 * @param {{ registration?: string, home?: string, env?: NodeJS.ProcessEnv, settingsPath?: string, scope?: object, canWrite?: () => boolean }} options
 *   registration: the running proxy's --feed-registration; scope selects Global or Local settings;
 *   canWrite: asked only once a rewrite is due, and false leaves the settings alone
 * @returns {boolean} Whether the settings were rewritten. Throws on unsafe or malformed settings.
 */
export function refreshNativeFeedHooks(client, options = {}) {
	if (
		client !== "claude-code" ||
		process.platform === "win32" ||
		!nativeFeedEnabled(client, options)
	)
		return false;
	const stored = readRuntimeJSON(join(settingsRoot(options), `registration-${client}.json`), 1024);
	if (
		stored?.version !== 1 ||
		stored.client !== client ||
		stored.registration !== options.registration
	)
		return false;
	const own = ownedFeedHooks(client, options, options.registration);
	// A group the user disabled or annotated is theirs to keep.
	if (
		!own ||
		own.owned.some((group) =>
			Object.keys(group).some((key) => key !== "matcher" && key !== "hooks"),
		)
	)
		return false;
	const { path, found, config, hookPath, identity } = own;
	const written = { ...options, ...identity, registration: options.registration };
	const dependency = nativeFeedDependencyMode(client, options) !== null;
	if (!matchingFeedHooks(config.hooks, desiredFeedHooks(client, hookPath, written, !dependency)))
		return false;
	if (options.canWrite && !options.canWrite()) return false;
	const desired = desiredFeedHooks(client, hookPath, written, dependency);
	writeFeedHooks(path, config, found.before, desired, options.scope);
	return true;
}

// Replace Pharaoh's handlers in `config` with `desired` (remove them when null) and write the
// file atomically, unless it changed since it was read as `before`.
function writeFeedHooks(path, config, before, desired, scope) {
	const hooks = {};
	let removed = false;
	for (const [event, groups] of Object.entries(config.hooks ?? {})) {
		if (!Array.isArray(groups)) {
			if (desired) throw new Error("Invalid native hook settings.");
			hooks[event] = groups;
			continue;
		}
		hooks[event] = groups.flatMap((group) => {
			if (!Array.isArray(group?.hooks)) {
				if (desired) throw new Error("Invalid native hook settings.");
				return [group];
			}
			const kept = group.hooks.filter((entry) => !ownsFeedHandler(entry));
			if (kept.length === group.hooks.length) return [group];
			removed = true;
			return kept.length ? [{ ...group, hooks: kept }] : [];
		});
		if (!hooks[event].length && groups.length) delete hooks[event];
	}
	if (desired) {
		for (const [event, group] of Object.entries(desired))
			hooks[event] = [...(hooks[event] ?? []), group];
	} else if (!removed) return;
	const next = { ...config, hooks };
	if (JSON.stringify(next) === JSON.stringify(config)) return;
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	const stat = lstatSync(parent);
	if (!stat.isDirectory() || stat.uid !== process.getuid())
		throw new Error("Unsafe native settings directory.");
	const temporary = join(parent, `.pharaoh-feed-${randomUUID()}.tmp`);
	ensureLocalPrivatePaths(scope, [path, temporary]);
	try {
		writeFileSync(temporary, `${JSON.stringify(next, null, "\t")}\n`, { flag: "wx", mode: 0o600 });
		let current = null;
		try {
			current = fileIdentity(lstatSync(path));
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		if (current !== before) throw new Error("Native hook settings changed during installation.");
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}
