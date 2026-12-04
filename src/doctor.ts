/**
 * Offline diagnosis of Pharaoh's local plugin, instruction markers and memory runtimes. It reads
 * bounded files only; it cannot establish what a running agent loaded or used.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { packageRoot, selectVersion } from "../runtime/launcher-v1.mjs";
import { type MemoryRuntimeState, memoryRuntimeStates } from "../runtime/local-worktree-hook.mjs";
import { runtimeStatus } from "../runtime/runtime-client.mjs";
import { deadPharaohHooks } from "../runtime/runtime-hooks.mjs";
import { RUNTIME_CLIENTS } from "../runtime/runtime-native.mjs";
import { listClients } from "./client-install.js";
import { INSTALL_COMMAND } from "./helpers.js";
import { claudePluginState, instructionStates } from "./install-skills.js";
import { getPackageVersion } from "./version.js";

/** How the doctor names each memory runtime state. */
const MEMORY_RUNTIME_WORDS: Record<MemoryRuntimeState["state"], string> = {
	current: "current",
	absent: "not installed",
	stale: "stale; its files don't match the Pharaoh version your hooks run",
	split: "this checkout's runtime differs from the global one",
	unbound: "diagnostics are on with no runtime to hold them",
	unreadable: "unreadable",
};

/**
 * Each client's memory runtime against the project-memory files of the Pharaoh version the
 * hooks run: `version` when given, else the launcher's current version, else this package.
 * The hooks compare against their own version, so the doctor must too. Reads files only.
 * @param home - The home whose ~/.pharaoh to read
 * @param version - A version under the launcher, such as one an update just staged
 * @returns One state per memory client, for the Global installation
 */
export function memoryRuntimeFor(home: string, version?: string): MemoryRuntimeState[] {
	const runtimes = join(home, ".pharaoh", "runtimes", "mcp");
	const hooks = version ?? selectVersion(runtimes, { log: false })?.version;
	const source = hooks
		? pathToFileURL(join(packageRoot(runtimes, hooks), "project-memory", "/"))
		: undefined;
	return memoryRuntimeStates(home, undefined, source);
}

/** Whether design guidance and recall are withheld, and the command that refreshes what holds them. */
function describeHeldMemory(held: readonly MemoryRuntimeState[]): string {
	return held.length
		? `Design guidance and recall: off in every client. ${INSTALL_COMMAND} refreshes the memory runtime for ${listClients(held)}.`
		: "Design guidance and recall: no memory runtime holds them back.";
}

/** Memory runtimes that withhold design guidance and recall from every client. */
export function heldMemoryRuntimes(states: readonly MemoryRuntimeState[]): MemoryRuntimeState[] {
	return states.filter(({ state }) => state !== "current" && state !== "absent");
}

/** Local observations; no file text, credentials, paths or configured-version claim. */
interface LocalSetupDiagnosis {
	/** Version of this diagnostic's running package. */
	proxyVersion: string;
	/** Explicit supported client selection, never inferred from a folder or CLI. */
	client: "claude-code" | "unsupported" | "unverified";
	/** Pharaoh's enabled-plugin setting, not proof of loading. */
	plugin: ReturnType<typeof claudePluginState>;
	/** Pharaoh marker states in the bounded user/project instruction files. */
	instructions: ReturnType<typeof instructionStates>;
	/** Offline consent and receipt coverage, without reading credential records. */
	runtime: Array<{ client: string; status: ReturnType<typeof runtimeStatus> }>;
	/** Pharaoh-marked user hooks whose Node or script is missing; a count, never the paths. */
	deadHooks: Array<{ client: string; count: number }>;
	/** Each client's memory runtime against the version the hooks run; a state, never a path or digest. */
	memoryRuntime: MemoryRuntimeState[];
}

/**
 * Read existing Pharaoh markers without sign-in, network access or changes.
 * @param options - Explicit client and local fixture overrides; only Claude Code has a verified project scan.
 * @returns Finite observed states; loading, use and a configured package pin remain unmeasured.
 */
export function diagnoseLocalSetup(
	options: { clientName?: string; cwd?: string; home?: string; env?: NodeJS.ProcessEnv } = {},
): LocalSetupDiagnosis {
	const home = options.home ?? homedir();
	const env = options.env ?? process.env;
	const client =
		options.clientName === "claude-code"
			? "claude-code"
			: options.clientName
				? "unsupported"
				: "unverified";
	return {
		proxyVersion: getPackageVersion(),
		client,
		plugin: claudePluginState(home, env),
		instructions: instructionStates(
			client === "claude-code" ? client : undefined,
			options.cwd,
			home,
			env,
		),
		runtime: RUNTIME_CLIENTS.map((name) => ({
			client: name,
			status: runtimeStatus(name, { home }),
		})),
		deadHooks: RUNTIME_CLIENTS.map((name) => ({
			client: name,
			count: deadPharaohHooks(name, { home, env }).length,
		})),
		memoryRuntime: memoryRuntimeFor(home),
	};
}

/**
 * Render a local diagnostic without leaking file contents or implying live context access.
 * @param diagnosis - Finite states from diagnoseLocalSetup.
 * @returns Human-readable offline observations and the existing native diagnostic entry point.
 */
export function renderLocalSetupDiagnosis(diagnosis: LocalSetupDiagnosis): string {
	return [
		`Pharaoh local setup · running package ${diagnosis.proxyVersion}`,
		"Offline observations; no sign-in, uploads or changes.",
		`Client selection: ${diagnosis.client}`,
		`Claude Code Pharaoh plugin setting: ${diagnosis.plugin}`,
		`Claude Code user instruction marker: ${diagnosis.instructions.user}`,
		`Pharaoh managed instruction block: ${diagnosis.instructions.managed}`,
		`Project instruction marker: ${diagnosis.instructions.project}`,
		...diagnosis.runtime.map(
			({ client, status }) =>
				`Runtime observations (${client}): ${status.consent}; receipt coverage ${status.receiptCoverage}; token coverage ${status.tokenCoverage}.`,
		),
		...diagnosis.deadHooks.map(({ client, count }) =>
			count
				? `Pharaoh hooks that can't run (${client}): ${count}; their Node or script is missing. npx @pharaoh-so/mcp@latest install rewrites the ones it manages.`
				: `Pharaoh hooks that can't run (${client}): none.`,
		),
		...diagnosis.memoryRuntime.map(
			({ client, state }) => `Memory runtime (${client}): ${MEMORY_RUNTIME_WORDS[state]}.`,
		),
		describeHeldMemory(heldMemoryRuntimes(diagnosis.memoryRuntime)),
		"File presence does not establish instruction loading, skill use or compliance.",
		"The configured package pin is not inspected. For a general instruction audit, use Claude Code's /doctor prompt-audit.",
		"To inspect project markers for Claude Code, run npx @pharaoh-so/mcp@latest --doctor --client claude-code from the repository root.",
	].join("\n");
}
