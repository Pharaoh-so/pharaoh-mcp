/** Presents saved-worktree scope and coverage without implying hosted risk detection. */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { LocalSnapshot } from "./snapshot.js";
import type { LocalAnalysisResult } from "./worker-host.js";

const MAX_CALLERS = 60;

const OUTCOME = {
	answered: "Known production callers",
	empty: "No known production callers in the captured scope",
	// The saved-worktree reader captures these languages only (snapshot.ts SOURCE_EXTENSIONS)
	missing:
		"The target was not found in the captured scope. Local scope reads TypeScript, JavaScript, Vue and Python files only.",
	ambiguous: "More than one target matches. Use an exact file-qualified function name.",
	incomplete: "Coverage is incomplete. Omitted or unresolved code may contain other callers.",
} as const;

/** Say so when time ran out before every file was read. */
function timeNote({ unread }: LocalAnalysisResult): string | undefined {
	if (unread)
		return `Time ran out before ${unread} ${unread === 1 ? "file was" : "files were"} read. Files that mention the target were read first.`;
}

/**
 * Format one private result for the requesting client.
 * @param result - Validated result from the confined analyzer
 * @param snapshot - Capture time and covered source inventory
 * @returns A model-visible text result and finite scope metadata
 */
export function formatLocalBlastRadius(
	result: LocalAnalysisResult,
	snapshot: LocalSnapshot,
): CallToolResult {
	const captured = new Date(snapshot.capturedAt).toISOString();
	const lines = [
		"Scope: local saved worktree",
		`Captured ${captured}. ${snapshot.sources.size} saved source files. Coverage: ${result.coverage}.`,
		OUTCOME[result.status],
	];
	const time = timeNote(result);
	if (time) lines.push(time);
	for (const caller of result.callers.slice(0, MAX_CALLERS)) {
		lines.push(`- ${JSON.stringify(`${caller.file}:${caller.name}`)} (${caller.depth} hops)`);
	}
	const omitted = Math.max(0, result.callers.length - MAX_CALLERS) + (result.cut?.callers ?? 0);
	if (omitted > 0) lines.push(`${omitted} more callers omitted.`);
	if (result.status === "ambiguous") {
		for (const target of result.targets.slice(0, MAX_CALLERS))
			lines.push(`- ${JSON.stringify(`${target.file}:${target.name}`)}`);
	}
	lines.push("Risk, endpoint, cron, and database impact are not computed locally.");
	return {
		content: [{ type: "text", text: lines.join("\n") }],
		_meta: {
			pharaohScope: {
				scope: "local",
				status: result.status,
				capturedAt: captured,
				coverage: result.coverage,
				risk: null,
				endpoints: "not_computed",
				crons: "not_computed",
				database: "not_computed",
			},
		},
	};
}

const PARTIAL = "Partial: some files couldn't be traced, so other callers may exist.";
const UNKNOWN = "Could not establish callers. This does not mean there are none.";
const ONLY_CALLBACKS =
	"No direct callers were established, but callbacks call it. Other callers may exist.";
const CALLBACKS =
	"These functions contain a callback that calls the target. The callback may run later, or never.";
const PLURAL = {
	callers: "callers",
	callbacks: "callbacks",
	callLines: "call lines",
} as const;

/** Name what didn't fit in the result. */
function cutNote({ cut = {} }: LocalAnalysisResult): string | undefined {
	const parts = (["callers", "callbacks", "callLines"] as const).flatMap((key) =>
		cut[key] ? [`${cut[key]} more ${PLURAL[key]}`] : [],
	);
	if (parts.length > 0) return `Left out for length: ${parts.join(", ")}.`;
}

function rows(callers: LocalAnalysisResult["callers"]) {
	return callers.map(({ file, name, line, callLines }) => ({ file, name, line, callLines }));
}

/** Return the proven invocation rows, and say so when others may be missing. */
export function formatOneHopCallers(
	result: LocalAnalysisResult,
	snapshot: LocalSnapshot,
): CallToolResult {
	const { callbacks = [] } = result;
	const partial = result.status === "incomplete" && result.callers.length + callbacks.length > 0;
	const complete =
		result.coverage === "complete" && (result.status === "answered" || result.status === "empty");
	const capturedAt = new Date(snapshot.capturedAt).toISOString();
	const status =
		result.coverage === "complete" || result.status === "ambiguous" ? result.status : "incomplete";
	const target = complete || partial ? result.targets[0] : undefined;
	const reach =
		result.callers.length > 0 ? PARTIAL : callbacks.length > 0 ? ONLY_CALLBACKS : UNKNOWN;
	const note = [status === "incomplete" && reach, timeNote(result), cutNote(result)]
		.filter(Boolean)
		.join(" ");
	const structuredContent = {
		scope: "local",
		mode: "one_hop_callers",
		status,
		coverage: result.coverage,
		...(note && { note }),
		capturedAt,
		...(target && { target: { file: target.file, name: target.name } }),
		callers: target ? rows(result.callers) : [],
		...(target && callbacks.length > 0 && { callbacks: rows(callbacks), callbacksNote: CALLBACKS }),
	};
	return {
		content: [
			{
				type: "text",
				text: JSON.stringify(structuredContent),
			},
		],
		structuredContent,
		_meta: {
			pharaohScope: { scope: "local", status, capturedAt, coverage: result.coverage },
		},
	};
}
