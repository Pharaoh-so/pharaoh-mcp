/**
 * Closed observer hook settings API for the installed runtime-observations bundle.
 * Must not import project-memory (or any package path outside this bundle's FILES list).
 */

import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { RUNTIME_TOOL_NAMES, runtimeUuid } from "./runtime-native.mjs";
import { runtimeSettingsPath, runtimeTargetId } from "./runtime-scope.mjs";
import { ensurePrivateDirectory, privatePath, writeNewPrivateFile } from "./runtime-storage.mjs";

export {
	runtimeScopeFromArguments,
	runtimeScopeMatches,
	runtimeSettingsPath,
} from "./runtime-scope.mjs";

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

/** Local-scope writers must pass the installer's private-path guard; global is a no-op. */
function guardLocalPaths(scope, paths, privatePaths) {
	if (scope?.kind !== "local") return;
	if (typeof privatePaths !== "function")
		throw new Error("Local configuration needs the installer's private-path guard.");
	privatePaths(scope, paths);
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

/** Read a client's user hook settings without following configuration symlinks. */
export function readHookSettings(client, path, removalMarker, local = false) {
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

/**
 * Write hook settings when they changed. Local scope needs `privatePaths` (the installer's
 * ensureLocalPrivatePaths); the installed observer never carries a local scope.
 */
export function writeHookSettings(
	path,
	config,
	next,
	exists,
	identity,
	windows = false,
	scope,
	privatePaths,
) {
	if (JSON.stringify(next) === JSON.stringify(config)) return;
	const temporary = join(dirname(path), `${randomUUID()}.runtime.tmp`);
	guardLocalPaths(scope, [path, temporary], privatePaths);
	if (!exists) {
		if (windows) ensurePrivateDirectory(dirname(path));
		else mkdirSync(dirname(path), { mode: 0o700 });
	}
	try {
		const text = `${JSON.stringify(next, null, "\t")}\n`;
		if (windows) {
			writeNewPrivateFile(temporary, text);
			privatePath(temporary);
		} else writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
		if (currentSettingsIdentity(path) !== identity)
			throw new Error("Native hook settings changed during setup.");
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Install/remove independently marked user hooks without following configuration symlinks. */
export function syncRuntimeHooks(client, hookPath, options = {}) {
	const path = options.settingsPath ?? runtimeSettingsPath(client, options);
	if (hookPath) guardLocalPaths(options.scope, [path], options.privatePaths);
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
	writeHookSettings(
		path,
		config,
		next,
		exists,
		identity,
		false,
		options.scope,
		options.privatePaths,
	);
}
