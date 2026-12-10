/**
 * How quickly the Node that runs Pharaoh's native feed hook starts. The hook's 150 ms budget
 * counts Node's own start, so a Node built without a startup snapshot, or a slow machine, can
 * leave it no time to deliver; install and --doctor say so instead of staying silent.
 */
import { spawnSync } from "node:child_process";

/** The feed hook's budget from process start (QUIET_MS in runtime/native-feed-hook.source.mjs). */
const FEED_HOOK_BUDGET_MS = 150;
/** A start at or past half the budget leaves too little of it for the hook's own work. */
const SLOW_START_MS = FEED_HOOK_BUDGET_MS / 2;
// The fastest of a few starts, so one busy moment doesn't count against the Node.
const RUNS = 3;
// Printed by the probed Node itself: its time since its own process start is the clock the
// hook's budget runs on, which excludes what the OS spends before Node's own start.
const PROBE =
	"process.stdout.write(JSON.stringify({version:process.versions.node,snapshot:process.config.variables.node_use_node_snapshot!==false,startMs:process.uptime()*1000}))";

/** One Node's start, as the feed hook's budget sees it. */
export interface HookNodeStart {
	/** The Node's version, as process.versions.node reports it. */
	version: string;
	/** False when it was built without a startup snapshot (Homebrew's node@22 is). */
	snapshot: boolean;
	/** Its fastest start of RUNS, in whole ms on its own process clock. */
	startMs: number;
}

/**
 * Start a Node a few times and keep its fastest start. Runs nothing but Node's own -e.
 * @param node - The absolute Node path a hook command or hook entry runs
 * @returns Its start, or null when it doesn't start or answers with something else
 */
export function probeHookNode(node: string): HookNodeStart | null {
	let fastest: HookNodeStart | null = null;
	for (let run = 0; run < RUNS; run++) {
		const result = spawnSync(node, ["-e", PROBE], {
			encoding: "utf8",
			timeout: 5_000,
			stdio: ["ignore", "pipe", "ignore"],
		});
		let start: unknown;
		try {
			start = JSON.parse(result.stdout);
		} catch {
			return null;
		}
		const { version, snapshot, startMs } = (start ?? {}) as Record<string, unknown>;
		if (
			typeof version !== "string" ||
			!/^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(version) ||
			typeof snapshot !== "boolean" ||
			typeof startMs !== "number" ||
			!Number.isFinite(startMs) ||
			startMs < 0
		)
			return null;
		if (!fastest || startMs < fastest.startMs)
			fastest = { version, snapshot, startMs: Math.round(startMs) };
	}
	return fastest;
}

/**
 * Install's line when the feed hook's Node can make parallel-agent notices skip.
 * @param node - The Node path the hooks run, named so the person can find it
 * @param start - That Node's probe, or null when it couldn't be probed
 * @param installCommand - The command that rewrites the hooks with the Node first on PATH
 * @returns One line, or null when the Node starts fast enough or wasn't probed
 */
export function slowHookNodeNote(
	node: string,
	start: HookNodeStart | null,
	installCommand: string,
): string | null {
	if (!start) return null;
	const head = `Pharaoh: parallel-agent notices can be skipped: your hooks' Node (${node}, ${start.version})`;
	if (!start.snapshot)
		return `${head} was built without a startup snapshot, so it spends much of the hook's ${FEED_HOOK_BUDGET_MS} ms starting. Put Node 24 first on your PATH and run ${installCommand} again.`;
	if (start.startMs >= SLOW_START_MS)
		return `${head} takes ${start.startMs} ms of the hook's ${FEED_HOOK_BUDGET_MS} ms to start.`;
	return null;
}

/**
 * The doctor's line for the feed hook's Node. It names the version, never the path.
 * @param start - The probe, or "unstartable" when the hook's Node didn't answer
 */
export function describeHookNode(start: HookNodeStart | "unstartable"): string {
	if (start === "unstartable") return "Feed hook Node: it didn't start, so no notices arrive.";
	const line = `Feed hook Node: ${start.version}, starts in ${start.startMs} ms of the hook's ${FEED_HOOK_BUDGET_MS} ms`;
	if (!start.snapshot)
		return `${line}. It was built without a startup snapshot, so notices can be skipped when the machine is busy; Node 24 has one.`;
	return start.startMs >= SLOW_START_MS ? `${line}, so notices can be skipped.` : `${line}.`;
}
