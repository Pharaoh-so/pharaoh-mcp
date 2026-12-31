/** Project memory's native hook entries, and the portable form synced Claude Code settings use. Bundle file: built-ins and bundle imports only. */
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { memoryInstallScope, memoryScopeKey } from "./install-scope.mjs";
import { shellWord } from "./local.mjs";

const EVENTS = {
	"claude-code": ["UserPromptSubmit", "Stop", "StopFailure", "SessionEnd"],
	codex: ["UserPromptSubmit", "Stop", "Interrupt", "SessionEnd"],
};
const GLOBAL_MARKER = "# pharaoh-project-memory:user-v1";
const CODEX_DISPATCH = "'hook' 'memory' 'codex'";
const LEGACY_MARKER = / # pharaoh-project-memory:[a-f0-9]{64}$/;
const TOOL_EVENTS = ["PreToolUse", "PostToolUse", "PostToolUseFailure"];
/** What the change review's observer matched, until the release that removed it. */
const RETIRED_REVIEW_MATCHER =
	"^mcp__.*__(?:get_codebase_map|get_module_context|search_functions|get_blast_radius|get_unused_code|pharaoh_recon|pharaoh_local_worktree_status)$";

// Each machine writes its own entry; a machine without it drains the hook's input and exits 0.
const PORTABLE_ENTRY = '"$HOME/.pharaoh/bin/pharaoh-hook"';
const SKIP = "exec cat >/dev/null";
const PORTABLE_PREFIX = `[ -x ${PORTABLE_ENTRY} ] || ${SKIP}; ${PORTABLE_ENTRY} `;
const FOREIGN_GUARD = /^\[ -f '(?:[^']|'\\'')*' \] \|\| exec cat >\/dev\/null; /;
const NODE_AND_SCRIPT = /^'((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)'/;

/** A portable command running `words` (family, client, mode) through this machine's entry, ending with `marker`. */
export function portableHookCommand(words, marker) {
	return `${PORTABLE_PREFIX}${words.map(shellWord).join(" ")} ${marker}`;
}

/** The portable command of one Global project memory hook mode. */
export function portableUserHook(client, mode) {
	return portableHookCommand(["memory", client, mode], GLOBAL_MARKER);
}

/** Whether a command is a portable entry. */
export function portableHook(command) {
	return command.startsWith(PORTABLE_PREFIX);
}

/** Whether a command is another machine's entry behind its guard. */
export function guardedHook(command) {
	return FOREIGN_GUARD.test(command);
}

/** This machine's hook entry. */
export function portableHookPath(home = homedir()) {
	return join(home, ".pharaoh", "bin", "pharaoh-hook");
}

function ownerPrivate(path, directory) {
	const stat = lstatSync(path);
	return (
		(directory ? stat.isDirectory() : stat.isFile()) &&
		stat.uid === process.getuid?.() &&
		(stat.mode & 0o077) === 0
	);
}

/** Whether the entry is an owner-private executable in an owner-private, unlinked bin. Reads only. */
export function portableHookReady(home = homedir()) {
	try {
		const entry = portableHookPath(home);
		return (
			ownerPrivate(join(home, ".pharaoh", "bin"), true) &&
			ownerPrivate(entry, false) &&
			(lstatSync(entry).mode & 0o100) !== 0
		);
	} catch {
		return false;
	}
}

/** The home whose entries become portable: only when asked, for Claude Code Global, off Windows. */
export function portableHookHome(client, scope, { portable, home } = {}) {
	return portable === true &&
		client === "claude-code" &&
		scope?.kind !== "local" &&
		process.platform !== "win32"
		? (home ?? homedir())
		: undefined;
}

// Another machine's entry (absolute script outside <home>/.pharaoh/), guarded idempotently; null for ours.
function foreignHookCommand(command, home) {
	const bare = command.replace(FOREIGN_GUARD, "");
	const script = NODE_AND_SCRIPT.exec(bare)?.[2].replaceAll("'\\''", "'");
	if (!script || !isAbsolute(script)) return null;
	const own = [home];
	try {
		own.push(realpathSync(home));
	} catch {
		// Compared as written.
	}
	if (own.some((root) => script.startsWith(join(root, ".pharaoh") + sep))) return null;
	return `[ -f ${shellWord(script)} ] || ${SKIP}; ${bare}`;
}

/**
 * Take Pharaoh's handlers (`owns`) out of a group. With `home` (a portable write), another
 * machine's stay in place, guarded, so they keep running there and do nothing here.
 * @returns {unknown[] | null} The handlers to keep, or null when nothing changed
 */
export function settleOwnedHandlers(handlers, owns, home) {
	let changed = false;
	const kept = handlers.flatMap((handler) => {
		if (!owns(handler)) return [handler];
		const command =
			typeof handler?.command === "string" && !Array.isArray(handler.args) ? handler.command : "";
		const guarded = home ? foreignHookCommand(command, home) : null;
		if (guarded === command) return [handler];
		changed = true;
		return guarded ? [{ ...handler, command: guarded }] : [];
	});
	return changed ? kept : null;
}

function isObject(value) {
	return value && typeof value === "object" && !Array.isArray(value);
}

function legacyMarker(client, root) {
	return `# pharaoh-project-memory:${createHash("sha256").update(`${client}\0${root}`).digest("hex")}`;
}

function hookCommand(entry) {
	return entry?.type === "command" && typeof entry.command === "string" ? entry.command : "";
}

function matchesLegacyHook(client, root) {
	const suffix = ` ${legacyMarker(client, root)}`;
	return (value) => value.includes("pharaoh-memory-hook.mjs") && value.endsWith(suffix);
}

function matchesUserHook(value, scope = memoryInstallScope()) {
	if (scope?.kind === "local")
		return (
			value.includes("pharaoh-memory-hook.mjs") &&
			value.endsWith(` # pharaoh-project-memory:local-v1:${memoryScopeKey(scope)}`)
		);
	return (
		(value.includes("pharaoh-memory-hook.mjs") &&
			(value.endsWith(` ${GLOBAL_MARKER}`) || LEGACY_MARKER.test(value))) ||
		((value.startsWith(`${PORTABLE_PREFIX}'memory' `) || value.includes(` ${CODEX_DISPATCH} `)) &&
			value.endsWith(` ${GLOBAL_MARKER}`))
	);
}

/** A user hook that runs here: ours, and not another machine's behind its guard. */
function activeUserHook(scope) {
	return (value) => !guardedHook(value) && matchesUserHook(value, scope);
}

/**
 * Keep unrelated handlers even when they share an event group with ours. With `home`
 * (portable entries), another machine's stay, guarded (settleOwnedHandlers).
 */
function replaceHooks(config, events, matches, additions, home) {
	if (!isObject(config) || (config.hooks !== undefined && !isObject(config.hooks))) {
		throw new Error("The existing hooks configuration is not a JSON object.");
	}
	const hooks = { ...config.hooks };
	for (const event of events) {
		const current = hooks[event];
		const install = additions[event];
		if (!install && (current === undefined || (Array.isArray(current) && !current.length)))
			continue;
		if (
			current !== undefined &&
			(!Array.isArray(current) || current.some((group) => !Array.isArray(group?.hooks)))
		) {
			throw new Error(`The existing ${event} configuration is invalid.`);
		}
		const kept = (current ?? []).flatMap((group) => {
			const rest = settleOwnedHandlers(group.hooks, (entry) => matches(hookCommand(entry)), home);
			if (!rest) return [group];
			return rest.length ? [{ ...group, hooks: rest }] : [];
		});
		if (install) kept.push(...(Array.isArray(install) ? install : [install]));
		if (kept.length) hooks[event] = kept;
		else delete hooks[event];
	}
	return config.hooks === undefined && Object.keys(hooks).length === 0
		? config
		: { ...config, hooks };
}

/** Seconds a client gives one hook; past it the client cancels the hook and drops its output. */
const HOOK_TIMEOUT = 3;
/**
 * Capture's recorder and Stop hooks. A passing check is recorded by the hook that runs right after
 * it, when a test run has just loaded the machine and every PostToolUse hook starts at once; at 3 s
 * Claude Code cancelled them (2026-12-10: 2.5-3.9 s at load ~31), so no turn proved a check and
 * capture never asked. The hook returns as soon as it is done; the ceiling only stops a cancel.
 */
const CAPTURE_HOOK_TIMEOUT = 10;

function group(command, matcher, timeout = HOOK_TIMEOUT) {
	return { ...(matcher && { matcher }), hooks: [{ type: "command", command, timeout }] };
}

/**
 * The Node hooks name: a PATH node, else Homebrew's opt/<formula>/bin/node, resolving to this very
 * binary; else this binary. A versioned Cellar path dies at the next upgrade.
 * @param execPath - The running Node binary
 * @param searchPath - PATH to look through
 */
export function stableNode(execPath = process.execPath, searchPath = process.env.PATH ?? "") {
	try {
		const real = realpathSync(execPath);
		const opt = real.replace(/\/Cellar\/([^/]+)\/[^/]+(?=\/bin\/node$)/, "/opt/$1");
		for (const candidate of [...searchPath.split(":").map((dir) => join(dir, "node")), opt]) {
			try {
				if (isAbsolute(candidate) && candidate !== real && realpathSync(candidate) === real)
					return candidate;
			} catch {
				// ALLOWED-CATCH: skipped.
			}
		}
	} catch {
		// ALLOWED-CATCH: an unresolvable binary keeps its own path.
	}
	return execPath;
}

export function updateHooks(config, client, target, remove, hookPath, node = stableNode()) {
	const marker = legacyMarker(client, target.root);
	if (!remove && !hookPath) throw new Error("A pinned project memory hook is required.");
	const command = remove
		? null
		: `${[node, hookPath, client, target.root, target.repo].map(shellWord).join(" ")} ${marker}`;
	const events = EVENTS[client];
	const additions = command
		? Object.fromEntries(events.map((event) => [event, group(command)]))
		: {};
	return replaceHooks(config, events, matchesLegacyHook(client, target.root), additions);
}

/**
 * Set or remove Pharaoh's user-level memory hooks, keeping every unrelated handler.
 * `options.portable` (with `options.home`) writes portable entries where they apply
 * (portableHookHome); without it the commands name this machine's Node and hook.
 * @returns The new settings object
 */
export function updateUserHooks(
	config,
	client,
	hookPath,
	node = stableNode(),
	graphCues = false,
	diagnostics = false,
	capture = true,
	scope = memoryInstallScope(),
	options,
) {
	// Portable entries replace this machine's absolute ones and leave another machine's guarded.
	const home = hookPath ? portableHookHome(client, scope, options) : undefined;
	const additions = {};
	const add = (event, entry) => {
		additions[event] = additions[event] ? [additions[event], entry].flat() : entry;
	};
	if (hookPath) {
		const marker =
			scope?.kind === "local"
				? `# pharaoh-project-memory:local-v1:${memoryScopeKey(scope)}`
				: GLOBAL_MARKER;
		const command = (mode) => {
			if (home) return portableUserHook(client, mode);
			if (client === "codex" && scope?.kind !== "local" && options?.launcher)
				return `${shellWord(node)} ${shellWord(options.launcher)} ${CODEX_DISPATCH} ${shellWord(mode)} ${marker}`;
			return `${[node, hookPath, client, mode, ...(scope?.kind === "local" ? ["--install-root", scope.root] : [])].map(shellWord).join(" ")} ${marker}`;
		};
		additions.UserPromptSubmit = group(command("--user"));
		if (diagnostics) {
			const diagnostic = command("--diagnostics");
			for (const event of EVENTS[client])
				if (event !== "UserPromptSubmit") additions[event] = group(diagnostic);
			const edit = client === "codex" ? "apply_patch" : "Edit|Write|MultiEdit";
			additions.PostToolUse = group(
				diagnostic,
				`^(?:${edit}|Bash|exec_command|functions\\.exec_command|mcp__.*__pharaoh_memory_(?:recall|expand|capture|feedback))$`,
			);
		}
		// The memory cue (records that cite an edited file) is part of project memory, so
		// its edit hook comes with the reminder. The structural cues (a Pharaoh query for a
		// code grep, a note after the map) are on by default but can be turned off: graphCues.
		const graph = command("--graph");
		const edit = client === "codex" ? "apply_patch" : "Edit|Write|MultiEdit";
		if (graphCues) additions.PreToolUse = group(graph, "^Bash$");
		const graphGroup = group(
			graph,
			graphCues ? `^(?:${edit}|mcp__pharaoh__get_codebase_map)$` : `^(?:${edit})$`,
		);
		add("PostToolUse", graphGroup);
		if (capture) {
			// Automatic capture (capture.mjs): log code edits and checks, decide at Stop.
			const recorder = command("--capture");
			const shell = client === "codex" ? "Bash|exec_command|functions\\.exec_command" : "Bash";
			add("PostToolUse", group(recorder, `^(?:${edit}|${shell})$`, CAPTURE_HOOK_TIMEOUT));
			if (client === "claude-code")
				add("PostToolUseFailure", group(recorder, "^Bash$", CAPTURE_HOOK_TIMEOUT));
			add("Stop", group(recorder, undefined, CAPTURE_HOOK_TIMEOUT));
		}
	}
	const toolEvents = TOOL_EVENTS.filter(
		(event) =>
			additions[event] || hasHooks(config, [event], (value) => matchesUserHook(value, scope)),
	);
	return replaceHooks(
		config,
		[...EVENTS[client], ...toolEvents],
		(value) => matchesUserHook(value, scope),
		additions,
		home,
	);
}

/** The change review's own command in this scope, whichever Node and pin it names. */
function retiredReviewCommand(scope) {
	const local = scope?.kind === "local";
	const marker = local
		? `# pharaoh-project-memory:local-v1:${memoryScopeKey(scope)}`
		: GLOBAL_MARKER;
	const words = ["claude-code", "--review", ...(local ? ["--install-root", scope.root] : [])];
	const rest = ` ${words.map(shellWord).join(" ")} ${marker}`;
	return (command) =>
		(!local && command === portableUserHook("claude-code", "--review")) ||
		(activeUserHook(scope)(command) &&
			NODE_AND_SCRIPT.test(command) &&
			command.replace(NODE_AND_SCRIPT, "") === rest);
}

/**
 * Take the retired change review's observer out of Claude Code's settings. With automatic saving
 * off, the review also added a Stop hook of its own: no recorder stands beside it, and it goes too.
 * @returns The new settings object, or the same one when there was nothing to take out
 */
export function dropRetiredReview(config, scope, captureOff) {
	const review = retiredReviewCommand(scope);
	if (!hasHooks(config, ["PostToolUse"], review)) return config;
	const next = replaceHooks(config, ["PostToolUse"], review, {});
	if (!captureOff || hasUserHookMode(next, ["PostToolUse"], "--capture", scope)) return next;
	const capture = shellWord("--capture");
	return replaceHooks(
		next,
		["Stop"],
		(command) => activeUserHook(scope)(command) && command.includes(capture),
		{},
	);
}

function hasHooks(config, events, matches) {
	return events.some((event) => {
		const groups = config?.hooks?.[event];
		return (
			Array.isArray(groups) &&
			groups.some(
				(group) =>
					Array.isArray(group?.hooks) && group.hooks.some((entry) => matches(hookCommand(entry))),
			)
		);
	});
}

// Check marked entries even if an edit changed their type, client, scope or
// event. Such an entry cannot be treated as an empty slot on the next start.
function codexMemoryEntry(entry) {
	const marked = (word) =>
		typeof word === "string" &&
		(word.includes("pharaoh-project-memory:") ||
			word.includes("pharaoh-memory-hook.mjs") ||
			word.includes(CODEX_DISPATCH));
	return marked(entry?.command) || (Array.isArray(entry?.args) && entry.args.some(marked));
}

/** Even a misplaced or disabled entry prevents a second automatic enrollment. */
export function hasCodexMemoryEntries(config) {
	return Object.values(config?.hooks ?? {}).some((groups) =>
		groups.some((group) => group.hooks.some(codexMemoryEntry)),
	);
}

/** Even one surviving launcher command can dispatch a new Global receipt. */
export function hasCodexLauncherHooks(config) {
	return hasHooks(config, Object.keys(config?.hooks ?? {}), (command) =>
		command.includes(CODEX_DISPATCH),
	);
}

// The recorder and completion used the ordinary 3s ceiling through 0.3.105.
// Accept that timeout only when the rest of the handler still matches exactly.
function matchesDefinition(factory, options, entry) {
	const expected = factory.hooks[0];
	return (
		isDeepStrictEqual(options, factory.matcher ? { matcher: factory.matcher } : {}) &&
		(isDeepStrictEqual(entry, expected) ||
			(expected.timeout === CAPTURE_HOOK_TIMEOUT &&
				isDeepStrictEqual(entry, { ...expected, timeout: HOOK_TIMEOUT })))
	);
}

// Only the executable and script prefix differ between a guarded foreign
// command and a local portable one. Check the guard without opening either file.
function foreignClaudeHandler(entry, home) {
	const command = hookCommand(entry);
	if (!guardedHook(command) || foreignHookCommand(command, home) !== command) return;
	const bare = command.replace(FOREIGN_GUARD, "");
	const [prefix, node, quoted] = NODE_AND_SCRIPT.exec(bare);
	const script = quoted.replaceAll("'\\''", "'");
	if (
		!isAbsolute(node) ||
		join(script) !== script ||
		!/\/\.pharaoh\/project-memory-client\/[a-f0-9]{64}\/pharaoh-memory-hook\.mjs$/.test(script)
	)
		return;
	return { ...entry, command: `${PORTABLE_PREFIX}'memory'${bare.slice(prefix.length)}` };
}

/** repairUserHooks already requires one active local reminder. Match all
 * remaining marked handlers to their writer, including synced foreign copies. */
export function verifyPortableClaudeHooks(config, { home, node, scope, hook }, choice) {
	const profile = (graph) =>
		updateUserHooks({}, "claude-code", hook, node, graph, true, true, scope, {
			portable: true,
			home,
		}).hooks;
	const full = profile(true);
	// The change review's switch kept a removed map observer out even with graph cues enabled.
	const editOnly = profile(false);
	// Another machine on an earlier version may still sync its review hook here.
	const review = group(portableUserHook("claude-code", "--review"), RETIRED_REVIEW_MATCHER);
	const marked = (word) =>
		typeof word === "string" &&
		/pharaoh-project-memory:|pharaoh-memory-hook\.mjs|pharaoh-hook["']?\s+["']?memory\b/.test(word);
	for (const [event, groups] of Object.entries(config.hooks)) {
		const seen = new Set();
		for (const { hooks, ...options } of groups) {
			for (const entry of hooks) {
				if (!marked(entry?.command) && !(Array.isArray(entry?.args) && entry.args.some(marked)))
					continue;
				const foreign = foreignClaudeHandler(entry, home);
				const matches = (factory) => matchesDefinition(factory, options, foreign ?? entry);
				if (
					seen.has(entry.command) ||
					!(
						editOnly[event]?.some(matches) ||
						((foreign || choice?.graph !== false) && full[event]?.some(matches)) ||
						(foreign && event === "PostToolUse" && matches(review))
					)
				)
					throw new Error("The retained Claude memory hook was customized.");
				seen.add(entry.command);
			}
		}
	}
}

function codexDefinitions(config, expected, defaults) {
	const owned = [];
	// Keep the factory event order used by existing journal fingerprints.
	for (const event of new Set([...Object.keys(expected), ...Object.keys(config.hooks)])) {
		const seen = new Set();
		for (const { hooks, ...options } of config.hooks[event] ?? []) {
			for (const entry of hooks) {
				if (!codexMemoryEntry(entry)) continue;
				const command = hookCommand(entry);
				const factory = [...(expected[event] ?? []), ...(defaults[event] ?? [])].find(
					(group) => group.matcher === options.matcher && group.hooks[0].command === command,
				);
				if (!factory || seen.has(command) || !matchesDefinition(factory, options, entry))
					throw new Error("The Codex memory hook was customized.");
				seen.add(command);
				owned.push([event, options, entry]);
			}
		}
	}
	return owned;
}

/** Claude Code's handlers from setup, the retired review's included: a journal may cover it. */
function claudeDefinitions(config, expected, scope) {
	const owns = activeUserHook(scope);
	const review = retiredReviewCommand(scope);
	const owned = [];
	for (const [event, groups] of Object.entries(expected)) {
		const commands = new Set(groups.map((group) => group.hooks[0].command));
		for (const { hooks, ...options } of config.hooks[event] ?? []) {
			for (const entry of hooks) {
				const command = hookCommand(entry);
				if (!owns(command)) continue;
				const retired = event === "PostToolUse" && review(command);
				if ("args" in entry || !(retired || commands.has(command)))
					throw new Error("The project memory hook command was customized.");
				owned.push([event, options, entry]);
			}
		}
	}
	return owned;
}

/** Check the private journal against the installation root before using either
 * its original settings fingerprint or the commands it says were written. */
export function validHookTransition(item, root, hookName) {
	if (typeof item?.to !== "string" || typeof item.definitions !== "string") return false;
	const digest = basename(dirname(item.to));
	return (
		/^[a-f0-9]{64}$/.test(digest) &&
		/^[a-f0-9]{64}$/.test(item.definitions) &&
		(item.enrollment === undefined ||
			(typeof item.enrollment === "string" && /^[a-f0-9]{64}$/.test(item.enrollment))) &&
		item.to === join(root, digest, hookName)
	);
}

/** Upgrade only the script word in commands emitted by setup. The journal binds the
 * owned definitions to their events, without claiming other handlers in those groups. */
export function repairUserHooks(
	config,
	client,
	{
		home,
		scope,
		node = stableNode(),
		from,
		to,
		pending = [],
		enrollmentPath,
		destination,
		maintain,
		captureOff,
	},
) {
	const validTransition = (item) => validHookTransition(item, dirname(dirname(to)), basename(to));
	if (!Array.isArray(pending) || pending.length > 2 || !pending.every(validTransition))
		throw new Error("The project memory update journal is invalid.");
	const owns = activeUserHook(scope);
	let next = structuredClone(config);
	const reminders = next.hooks?.UserPromptSubmit?.flatMap(({ hooks, enabled }) =>
		hooks.filter(
			(entry) => enabled !== false && entry.enabled !== false && owns(hookCommand(entry)),
		),
	);
	if (next.disableAllHooks === true || reminders?.length !== 1)
		throw new Error("No unique enabled project memory reminder.");
	const reminder = reminders[0].command;
	const portable = portableHook(reminder);
	let script = from ?? to;
	let executable = node;
	let launcher;
	if (portable) {
		if (!portableHookHome(client, scope, { portable, home }) || !portableHookReady(home))
			throw new Error("The portable project memory hook is unavailable.");
	} else {
		const argv = NODE_AND_SCRIPT.exec(reminder);
		executable = argv?.[1].replaceAll("'\\''", "'");
		script = argv?.[2].replaceAll("'\\''", "'");
		if (
			!executable ||
			!isAbsolute(executable) ||
			realpathSync(executable) !== realpathSync(node) ||
			!script
		)
			throw new Error("The project memory reminder is not pinned to this installation.");
		if (
			client === "codex" &&
			scope?.kind !== "local" &&
			script === join(realpathSync(home), ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs")
		) {
			if (realpathSync(script) !== script || !lstatSync(script).isFile())
				throw new Error("The memory launcher is unavailable.");
			launcher = script;
			script = from ?? to;
		}
	}
	const profile = (optional) =>
		updateUserHooks({}, client, script, executable, optional, optional, true, scope, {
			portable,
			home,
			launcher,
		}).hooks;
	const expected = profile(true);
	const defaults = client === "codex" && profile(false);
	let owned = defaults
		? codexDefinitions(next, expected, defaults)
		: claudeDefinitions(next, expected, scope);
	const definitions = () =>
		createHash("sha256")
			.update(JSON.stringify([client, memoryScopeKey(scope), owned]))
			.update(enrollmentPath ?? "")
			.digest("hex");
	let previous;
	// A first enrollment has no active pin proving ownership, even for the
	// current release or a portable command. Require the exact saved definitions.
	if (script !== from) {
		const current = definitions();
		previous = pending.find(
			(item) =>
				(portable || launcher || item.to === script) &&
				item.definitions === current &&
				(!enrollmentPath || item.enrollment),
		);
		if (!previous) throw new Error("The interrupted project memory update was edited.");
	}
	if (destination) to = destination(launcher, previous);
	// Only now: the journal above still counted the retired review among the definitions.
	if (!defaults) {
		next = dropRetiredReview(next, scope, captureOff);
		owned = claudeDefinitions(next, expected, scope);
	}
	let addsCue = false;
	let addsCapture = false;
	if (defaults && maintain && !previous) {
		// Only ordinary startup supplies missing default slots. Managed repair
		// and journal recovery leave removals in place.
		const diagnostics = expected.Stop[0].hooks[0].command;
		if (maintain.removeDiagnostics) {
			// Codex records both indices. An empty group runs nothing and keeps
			// the following graph and capture groups in their approved slots.
			for (const groups of Object.values(next.hooks)) {
				for (const { hooks } of groups) {
					const index = hooks.findIndex((entry) => hookCommand(entry) === diagnostics);
					if (index < 0) continue;
					if (index === hooks.length - 1) hooks.pop();
					// A following user handler cannot move. The approved diagnostic
					// exits before collection when its preference is cleared. When
					// another scope still needs consent, disable only this slot.
					else if (!maintain.clearDiagnostics)
						hooks[index] = { type: "command", command: ":", enabled: false };
				}
			}
		}
	}
	if (defaults && maintain && !previous && !launcher) {
		for (const event of ["PostToolUse", "Stop"]) {
			for (const group of defaults[event]) {
				const command = group.hooks[0].command;
				const capture = command.includes(shellWord("--capture"));
				if (
					(capture && !maintain.capture) ||
					owned.some(([name, , entry]) => name === event && entry.command === command)
				)
					continue;
				next.hooks[event] ??= [];
				next.hooks[event].push(group);
				if (capture) addsCapture = true;
				else addsCue = true;
			}
		}
		owned = codexDefinitions(next, expected, defaults);
	}
	if (!portable && !launcher && script !== to)
		for (const [, , entry] of owned)
			entry.command = entry.command.replace(shellWord(script), () => shellWord(to));
	return { config: next, definitions: definitions(), previous, to, addsCue, addsCapture };
}

export function hasLegacyHooks(config, client, root) {
	return hasHooks(config, EVENTS[client], matchesLegacyHook(client, root));
}

/** Whether Pharaoh's user hooks run here: another machine's guarded entries don't count. */
export function hasUserHooks(config, client, scope = memoryInstallScope()) {
	return hasHooks(config, [...EVENTS[client], ...TOOL_EVENTS], activeUserHook(scope));
}

/** Whether Pharaoh's edit-time memory cue (a PostToolUse `--graph` entry) is installed. */
export function hasMemoryCueHook(config, scope) {
	return hasUserHookMode(config, ["PostToolUse"], "--graph", scope);
}

/** Whether Pharaoh's automatic capture (a Stop `--capture` entry) is installed. */
export function hasCaptureHook(config, scope) {
	return hasUserHookMode(config, ["Stop"], "--capture", scope);
}

/** Whether a Pharaoh user hook in one mode (`--graph`, `--capture`, `--diagnostics`) runs on `events`. */
export function hasUserHookMode(config, events, mode, scope) {
	const flag = shellWord(mode);
	return hasHooks(
		config,
		events,
		(command) => activeUserHook(scope)(command) && command.includes(flag),
	);
}

/**
 * Whether both structural cue hooks are installed: the PreToolUse grep hook and the
 * PostToolUse group that also follows the codebase map. Removing either turns them off.
 */
export function hasStructuralCueHooks(config, client, scope) {
	const cue = shellWord("--graph");
	const graph = (command) => activeUserHook(scope)(command) && command.includes(cue);
	return (
		hasUserHooks({ hooks: { PreToolUse: config?.hooks?.PreToolUse } }, client, scope) &&
		Array.isArray(config?.hooks?.PostToolUse) &&
		config.hooks.PostToolUse.some(
			(group) =>
				typeof group?.matcher === "string" &&
				group.matcher.includes("mcp__pharaoh__get_codebase_map") &&
				Array.isArray(group.hooks) &&
				group.hooks.some((entry) => graph(hookCommand(entry))),
		)
	);
}
