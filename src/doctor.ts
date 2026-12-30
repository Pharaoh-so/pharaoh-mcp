/**
 * Offline diagnosis of Pharaoh's local plugin, instruction markers and memory runtimes. It reads
 * bounded files only; it cannot establish what a running agent loaded or used.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { nativeFeedHookNode } from "../runtime/feed-hooks.mjs";
import { packageRoot, selectVersion } from "../runtime/launcher-v1.mjs";
import {
	type FirstPromptRecord,
	type MemoryRuntimeState,
	memoryRuntimeStates,
	readFirstPromptOutcome,
} from "../runtime/local-worktree-hook.mjs";
import { runtimeStatus } from "../runtime/runtime-client.mjs";
import { deadPharaohHooks, refusedHookSettings } from "../runtime/runtime-hooks.mjs";
import { RUNTIME_CLIENTS } from "../runtime/runtime-native.mjs";
import { describeAutomaticUpdates } from "./auto-update.js";
import { listClients } from "./client-install.js";
import { handoffGuidance, INSTALL_COMMAND } from "./helpers.js";
import { describeHookNode, type HookNodeStart, probeHookNode } from "./hook-node.js";
import { claudePluginState, instructionStates } from "./install-skills.js";
import { type ParallelAgentsStatus, parallelAgentsStatus } from "./native-feed-status.js";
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

/** How the doctor names each parallel-agents state (nativeFeedDependencyState). */
const PARALLEL_AGENT_WORDS: Record<ParallelAgentsStatus["state"], string> = {
	on: "on",
	shadow: "shadow; changes are counted, not delivered",
	"off-choice": "off by your saved choice",
	"off-native": "off; native context is disabled",
	"off-hooks": `off; its hooks predate it. ${INSTALL_COMMAND} turns it on`,
	"not-installed": `not set up. ${INSTALL_COMMAND} sets it up`,
	unsupported: "not available on this platform",
};

/** The parallel-agents line: the local state, plus whether the feed admits the last Claude Code build seen. */
function describeParallelAgents({ state, build }: ParallelAgentsStatus): string {
	const line = `Parallel agents (claude-code): ${PARALLEL_AGENT_WORDS[state]}.`;
	if (!build || (state !== "on" && state !== "shadow")) return line;
	return build.supported
		? `${line} Last Claude Code seen: ${build.version}, supported.`
		: `${line} Last Claude Code seen: ${build.version}, not supported yet, so no notices arrive.`;
}

/** Whether design guidance and recall are withheld, and the command that refreshes what holds them. */
function describeHeldMemory(states: readonly MemoryRuntimeState[]): string {
	const held = heldMemoryRuntimes(states);
	if (held.length)
		return `Design guidance and recall: off in every client. ${INSTALL_COMMAND} refreshes the memory runtime for ${listClients(held)}.`;
	// With nothing installed, "nothing holds them back" would read as healthy (QA of 0.3.100, F10).
	return states.every(({ state }) => state === "absent")
		? "Design guidance and recall: no Pharaoh memory runtime is installed here."
		: "Design guidance and recall: no memory runtime holds them back.";
}

/** Why the last visual prompt got no design cue, and what changes that. */
const SILENCE_WORDS: Record<NonNullable<FirstPromptRecord["silence"]>, string> = {
	"no-target":
		"no production UI file in this checkout matched the request. Name one by its path in the checkout",
	tie: "more than one file matched the request. Name one by its path in the checkout",
	"non-production":
		"only test, example, fixture, benchmark or build files matched, and the cue reads production files only",
	unsupported: "the matching file's type isn't analyzed (.html, .vue, .svelte, .scss and others)",
	"no-facts": "the file has no components, callers or tokens to cite, and no recorded reasons",
	"no-analyzer": "the installed local analyzer doesn't read design facts",
	unverified: "this folder isn't a Git checkout with one GitHub origin that Pharaoh can verify",
	failed: "the local read failed",
	unfinished: "the read ran out of time, or the checkout or hook settings changed during it",
};
/** Why the last cue carried no recorded Git history. */
const HISTORY_WORDS: Record<NonNullable<FirstPromptRecord["history"]>, string> = {
	shallow: "this is a shallow clone",
	"no-default-branch": "the checkout has no origin/HEAD, main or master",
	"no-reasons": "none of the file's recent commits records a reason the cue can use",
	unconfirmed: "Git couldn't read it, or it couldn't be confirmed in time",
};

/** The last visual prompt's design cue, as its hook recorded it. */
function describeFirstPrompt(record: FirstPromptRecord | undefined): string {
	if (!record) return "Last design cue: no visual prompt recorded yet.";
	const when = new Date(record.at).toISOString().slice(0, 16).replace("T", " ");
	const head = `Last design cue (${record.client}, ${when} UTC):`;
	const history = record.history ? ` No recorded history: ${HISTORY_WORDS[record.history]}.` : "";
	if (record.shown) return `${head} shown.${history}`;
	return `${head} none; ${SILENCE_WORDS[record.silence ?? "unfinished"]}.${history}`;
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
	/** Pharaoh-marked user hooks whose Node or script is missing; a count, never the paths. `refused`:
	 * Windows settings the hook writers won't trust, so their hooks can't be counted. */
	deadHooks: Array<{ client: string; count: number; refused: boolean }>;
	/** Each client's memory runtime against the version the hooks run; a state, never a path or digest. */
	memoryRuntime: MemoryRuntimeState[];
	/** Claude Code's parallel-agent notices: local state and the last negotiated build, if one was recorded. */
	parallelAgents: ParallelAgentsStatus;
	/** While those notices are on or counted, how fast the feed hook's Node starts; never its path. */
	feedHookNode?: HookNodeStart | "unstartable";
	/** Whether this install updates itself, and why not. */
	automaticUpdates: string;
	/** The last visual prompt's design cue outcome: reason codes, never a path or prompt. */
	firstPrompt: FirstPromptRecord | undefined;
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
	const parallelAgents = parallelAgentsStatus({ home, env });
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
			refused: refusedHookSettings(name, { home, env }).length > 0,
		})),
		memoryRuntime: memoryRuntimeFor(home),
		parallelAgents,
		feedHookNode: feedHookNodeStart(parallelAgents, home, env),
		automaticUpdates: describeAutomaticUpdates(home),
		firstPrompt: readFirstPromptOutcome(home),
	};
}

/** Start the feed hook's Node, only while its notices are on or counted. */
function feedHookNodeStart(
	{ state }: ParallelAgentsStatus,
	home: string,
	env: NodeJS.ProcessEnv,
): LocalSetupDiagnosis["feedHookNode"] {
	if (state !== "on" && state !== "shadow") return undefined;
	const node = nativeFeedHookNode("claude-code", { home, env });
	return node ? (probeHookNode(node) ?? "unstartable") : undefined;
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
		diagnosis.automaticUpdates,
		`Client selection: ${diagnosis.client}`,
		`Claude Code Pharaoh plugin setting: ${diagnosis.plugin}`,
		`Claude Code user instruction marker: ${diagnosis.instructions.user}`,
		`Pharaoh managed instruction block: ${diagnosis.instructions.managed}`,
		`Project instruction marker: ${diagnosis.instructions.project}`,
		...diagnosis.runtime.map(
			({ client, status }) =>
				`Runtime observations (${client}): ${status.consent}; receipt coverage ${status.receiptCoverage}; token coverage ${status.tokenCoverage}.`,
		),
		...diagnosis.deadHooks.map(({ client, count, refused }) => {
			const label = `Pharaoh hooks that can't run (${client})`;
			if (refused)
				return `${label}: unknown. Pharaoh adds none because this app's settings may be open to other Windows accounts. ${INSTALL_COMMAND} says what to change.`;
			return count
				? `${label}: ${count}; their Node or script is missing. ${INSTALL_COMMAND} rewrites the ones it manages.`
				: `${label}: none.`;
		}),
		...diagnosis.memoryRuntime.map(
			({ client, state }) => `Memory runtime (${client}): ${MEMORY_RUNTIME_WORDS[state]}.`,
		),
		describeHeldMemory(diagnosis.memoryRuntime),
		describeParallelAgents(diagnosis.parallelAgents),
		...(diagnosis.feedHookNode ? [describeHookNode(diagnosis.feedHookNode)] : []),
		describeFirstPrompt(diagnosis.firstPrompt),
		...handoffGuidance("doctor"),
		"File presence does not establish instruction loading or compliance.",
		"The configured package pin is not inspected. For a general instruction audit, use Claude Code's /doctor prompt-audit.",
		...(diagnosis.client === "claude-code"
			? []
			: [
					"To inspect project markers for Claude Code, run npx @pharaoh-so/mcp@latest --doctor --client claude-code from the repository root.",
				]),
	].join("\n");
}
