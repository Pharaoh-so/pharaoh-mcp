/** Read only the admitted native conversation and project finite Handoff evidence from it. */
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { safeRecap } from "../project-memory/execute-turn.mjs";
import { conversationMemoryBinding } from "../project-memory/local.mjs";
import { nativeIdentifier, runtimeUuid } from "./runtime-native.mjs";

const HEADER_BYTES = 64 * 1024;
const SCAN_BYTES = 512 * 1024;
const SUMMARY_BYTES = 2500;
const DIGEST = /^[a-f0-9]{64}$/;
const STAMP = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/;
const CARD_GAP = "card-evidence-unavailable";
const CARD_PAIR_GAP = "card-evidence-pair-unavailable";
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_STATUS = ["pending", "in_progress", "completed", "deleted"];

function inside(root, path) {
	if (typeof path !== "string" || !isAbsolute(path)) return false;
	const local = relative(root, path);
	return !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`);
}

function owned(stat, directory) {
	return (
		typeof process.getuid === "function" &&
		stat.uid === process.getuid() &&
		!(stat.mode & 0o022) &&
		(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
	);
}

function nativeLog(input, client, checkoutRoot, home, env) {
	const path = input.transcript_path;
	const session = input.session_id;
	if (typeof path !== "string" || path.length > 4096 || !isAbsolute(path) || resolve(path) !== path)
		return;
	const codex = client === "codex";
	const profile = codex
		? (env.CODEX_HOME ?? join(home, ".codex"))
		: (env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"));
	if (!isAbsolute(profile) || inside(checkoutRoot, profile)) return;
	const root = join(profile, codex ? "sessions" : "projects");
	if (!inside(root, path) || realpathSync(path) !== path) return;
	const parts = relative(root, path).split(sep);
	if (codex) {
		if (parts.length !== 4 || !/^\d{4}\/\d{2}\/\d{2}$/.test(parts.slice(0, 3).join("/"))) return;
		if (!STAMP.test(parts[3]) || !parts[3].endsWith(".jsonl")) return;
		const [thread, rollout, ...extra] = parts[3].replace(STAMP, "").slice(0, -6).split("_");
		if (thread !== session || (rollout !== undefined && !runtimeUuid(rollout)) || extra.length)
			return;
	} else if (parts.length !== 2 || parts[1] !== `${session}.jsonl`) {
		return;
	}
	let directory = profile;
	for (const part of relative(profile, path).split(sep).slice(0, -1)) {
		if (!owned(lstatSync(directory), true)) return;
		directory = join(directory, part);
	}
	if (!owned(lstatSync(directory), true)) return;
	const stat = lstatSync(path);
	if (owned(stat, false)) return { path, stat };
}

function readBytes(fd, offset, length) {
	const bytes = Buffer.alloc(length);
	if (readSync(fd, bytes, 0, length, offset) !== length) throw new Error("Transcript changed.");
	return bytes;
}

function* lines(bytes, start = 0) {
	for (
		let offset = start, end = bytes.indexOf(10, offset);
		end !== -1;
		end = bytes.indexOf(10, offset)
	) {
		yield { line: bytes.subarray(offset, end), end: end + 1 };
		offset = end + 1;
	}
}

function jsonLine(bytes) {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return null;
	}
}

function canonicalHeader(bytes, client, session, checkoutRoot) {
	for (const item of lines(bytes)) {
		const row = jsonLine(item.line);
		if (!row) continue;
		if (client === "codex") {
			if (row.type !== "session_meta") continue;
			if (row.payload?.id !== session || !inside(checkoutRoot, row.payload?.cwd)) return;
			return item;
		}
		if (row.sessionId === undefined) continue;
		if (row.sessionId !== session) return;
		if (row.cwd === undefined) continue;
		if (inside(checkoutRoot, row.cwd)) return item;
		return;
	}
}

function sameFile(left, right) {
	return owned(right, false) && left.dev === right.dev && left.ino === right.ino;
}

function validCursor(cursor, size) {
	return (
		Number.isSafeInteger(cursor.end) &&
		cursor.end > 0 &&
		cursor.end <= size &&
		typeof cursor.fileRef === "string" &&
		DIGEST.test(cursor.fileRef) &&
		typeof cursor.digest === "string" &&
		DIGEST.test(cursor.digest)
	);
}

function toolMatches(row, client, session, id) {
	if (client === "codex") {
		return (
			row.type === "response_item" &&
			row.payload?.call_id === id &&
			["function_call_output", "custom_tool_call_output"].includes(row.payload.type)
		);
	}
	return (
		row.type === "user" &&
		row.sessionId === session &&
		row.isSidechain !== true &&
		Array.isArray(row.message?.content) &&
		row.message.content.some((item) => item?.type === "tool_result" && item.tool_use_id === id)
	);
}

function toolPosition(bytes, offset, start, client, input, signal) {
	const id = nativeIdentifier(input.tool_use_id);
	let found;
	for (const item of id ? lines(bytes, start) : []) {
		if (signal?.aborted) break;
		const row = jsonLine(item.line);
		if (!row || !toolMatches(row, client, input.session_id, id)) continue;
		if (found !== undefined) {
			found = undefined;
			break;
		}
		found = offset + item.end;
	}
	return found;
}

function taskId(value) {
	return typeof value === "string" && TASK_ID.test(value) ? value : undefined;
}

function taskEdges(value, fields, name, argument) {
	if (!fields.includes(name) && !fields.includes(argument)) return;
	if (Array.isArray(value) && value.length <= 8 && value.every(taskId)) return value;
}

function taskChange(use, output) {
	if (use.name === "TaskCreate") {
		const id = taskId(output?.task?.id);
		const subject = use.input?.subject;
		if (
			id &&
			typeof subject === "string" &&
			subject === output?.task?.subject &&
			subject.trim() &&
			subject.length <= 280 &&
			!/[\r\n<>{}`]/.test(subject) &&
			safeRecap(subject)
		)
			return { tool: use.name, taskId: id, subject };
		return;
	}
	const {
		taskId: id,
		id: alias,
		task_id: alternate,
		status,
		addBlockedBy,
		addBlocks,
	} = use.input ?? {};
	const ids = [id, alias, alternate].filter((id) => id !== undefined);
	const key = taskId(ids[0]);
	if (
		!key ||
		ids.some((id) => id !== key) ||
		output?.taskId !== key ||
		output.success !== true ||
		output.error != null ||
		!Array.isArray(output.updatedFields)
	)
		return;
	const fields = output.updatedFields;
	const confirmedStatus =
		fields.includes("status") && output.statusChange?.to === status && TASK_STATUS.includes(status)
			? status
			: undefined;
	const blockedBy = taskEdges(addBlockedBy, fields, "blockedBy", "addBlockedBy");
	const blocks = taskEdges(addBlocks, fields, "blocks", "addBlocks");
	if (confirmedStatus || blockedBy?.length || blocks?.length)
		return { tool: use.name, taskId: key, status: confirmedStatus, blockedBy, blocks };
}

/** Only the exact PostToolUse ID can select a native task observation. */
function taskObservation(window, input, checkoutRoot, position, signal) {
	const id = nativeIdentifier(input.tool_use_id);
	let use;
	let toolPosition;
	const start = window.startsMidLine ? window.bytes.indexOf(10) + 1 : 0;
	for (const item of lines(window.bytes, start)) {
		if (signal?.aborted) return;
		const row = jsonLine(item.line);
		if (
			row?.sessionId !== input.session_id ||
			row.isSidechain === true ||
			row.agentId != null ||
			row.agent_id != null ||
			(row.cwd !== undefined && !inside(checkoutRoot, row.cwd)) ||
			!Array.isArray(row.message?.content)
		)
			continue;
		const end = window.offset + item.end;
		if (row.type === "assistant") {
			for (const block of row.message.content) {
				if (block?.type !== "tool_use" || block.id !== id) continue;
				if (use || block.name !== input.tool_name) return;
				use = block;
				toolPosition = end;
			}
		} else if (row.type === "user" && end === position && use) {
			const results = row.message.content.filter((block) => block?.type === "tool_result");
			if (
				results.length !== 1 ||
				results[0].tool_use_id !== id ||
				(results[0].is_error !== undefined && results[0].is_error !== false)
			)
				return;
			// The transcript uses camelCase. SDK-shaped records use the equivalent snake_case field.
			if (row.toolUseResult !== undefined && row.tool_use_result !== undefined) return;
			const change = taskChange(use, row.toolUseResult ?? row.tool_use_result);
			if (change) return { ...change, toolPosition, resultPosition: end };
		}
	}
}

function observeCompaction(input, client) {
	if (input?.hook_event_name !== "PostCompact") return;
	const summary = client === "claude-code" ? input.compact_summary : undefined;
	if (
		typeof summary !== "string" ||
		!summary.trim() ||
		!["auto", "manual"].includes(input.trigger)
	) {
		return { gap: "compaction-summary-unavailable" };
	}
	if (Buffer.byteLength(JSON.stringify(summary)) > SUMMARY_BYTES || !safeRecap(summary))
		return { gap: "compaction-summary-rejected" };
	return { note: { trigger: input.trigger, summary: summary.trim() } };
}

function cursorWindow(fd, end) {
	const offset = Math.max(0, end - SCAN_BYTES);
	return { offset, bytes: readBytes(fd, offset, end - offset) };
}

function windowDigest(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function sameSummary(left, right) {
	return left?.trigger === right?.trigger && left?.summary === right?.summary;
}

/** Capture a cursor at the last complete JSONL line, or read through a known earlier cursor. */
export function captureHandoffTranscript(
	input,
	{
		binding,
		checkoutRoot,
		home = homedir(),
		env = process.env,
		cursor,
		previous,
		cardCursor,
		signal,
	},
) {
	const client = binding?.client;
	const session = input?.session_id;
	const bound = conversationMemoryBinding(client, session);
	const observed = !cursor && observeCompaction(input, client);
	const isTask =
		client === "claude-code" &&
		input.hook_event_name === "PostToolUse" &&
		["TaskCreate", "TaskUpdate"].includes(input.tool_name);
	const gap = (reason) => ({
		gaps: [
			isTask ? CARD_PAIR_GAP : CARD_GAP,
			reason,
			...(observed?.gap ? [observed.gap] : observed?.note ? ["compaction-summary-unmatched"] : []),
		],
	});
	if (
		!bound ||
		bound.sessionRef !== binding.sessionRef ||
		input.agent_id != null ||
		typeof checkoutRoot !== "string" ||
		!isAbsolute(checkoutRoot) ||
		!inside(checkoutRoot, input.cwd)
	)
		return gap("transcript-binding-mismatch");
	if (!input.transcript_path || signal?.aborted) return gap("transcript-unavailable");
	let fd;
	try {
		const native = nativeLog(input, client, checkoutRoot, home, env);
		if (!native) return gap("transcript-unavailable");
		fd = openSync(native.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!sameFile(native.stat, stat) || !Number.isSafeInteger(stat.size))
			return gap("transcript-changed");
		if (cursor !== undefined && (!cursor || !validCursor(cursor, stat.size)))
			return gap("transcript-changed");
		const limit = cursor?.end ?? stat.size;
		const header = canonicalHeader(
			readBytes(fd, 0, Math.min(limit, HEADER_BYTES)),
			client,
			session,
			checkoutRoot,
		);
		if (!header) return gap("transcript-binding-mismatch");
		const fileRef = createHash("sha256")
			.update(
				JSON.stringify([
					"handoff-transcript-v1",
					bound.sessionRef,
					native.path,
					stat.dev,
					stat.ino,
				]),
			)
			.update(header.line)
			.digest("hex");
		const { offset, bytes } = cursorWindow(fd, limit);
		const complete = bytes.lastIndexOf(10) + 1;
		if (!complete || offset + complete < header.end) return gap("transcript-unavailable");
		const isTool = input.hook_event_name === "PostToolUse";
		const start = offset && readBytes(fd, offset - 1, 1)[0] !== 10 ? bytes.indexOf(10) + 1 : 0;
		const position = isTool ? toolPosition(bytes, offset, start, client, input, signal) : undefined;
		if (!cursor && isTool && position === undefined) return gap("tool-event-unavailable");
		const end = cursor ? offset + complete : (position ?? offset + complete);
		const captured = cursorWindow(fd, end);
		const digest = windowDigest(captured.bytes);
		if (cursor && (cursor.fileRef !== fileRef || cursor.end !== end || cursor.digest !== digest))
			return gap("transcript-changed");
		const earlier =
			!cursor &&
			previous?.cursor &&
			(previous.sessionRef === bound.sessionRef ||
				(!previous.sessionRef && previous.cursor.fileRef === fileRef))
				? previous.cursor
				: undefined;
		let priorWindow;
		if (earlier) {
			if (
				!validCursor(earlier, end) ||
				earlier.fileRef !== fileRef ||
				(isTool && end === earlier.end)
			)
				return gap("transcript-stale");
			priorWindow = cursorWindow(fd, earlier.end);
			if (windowDigest(priorWindow.bytes) !== earlier.digest) return gap("transcript-stale");
			if (observed?.note && end === earlier.end) return gap("transcript-stale");
		}
		let cardWindow;
		if (isTask && cardCursor) {
			if (!validCursor(cardCursor, end) || cardCursor.fileRef !== fileRef)
				return gap("transcript-stale");
			cardWindow = cursorWindow(fd, cardCursor.end);
			if (windowDigest(cardWindow.bytes) !== cardCursor.digest) return gap("transcript-stale");
		}
		const result = {
			sessionRef: bound.sessionRef,
			cursor: { fileRef, end, digest },
			gaps: [CARD_GAP],
		};
		if (captured.offset || offset + complete !== limit)
			result.gaps.push("transcript-records-omitted");
		if (position !== undefined) result.toolPosition = position;
		else if (isTool) result.gaps.push("tool-event-unavailable");
		const final = lstatSync(native.path);
		if (
			signal?.aborted ||
			!sameFile(stat, final) ||
			final.size < limit ||
			(final.size === stat.size &&
				(final.mtimeMs !== stat.mtimeMs || final.ctimeMs !== stat.ctimeMs))
		)
			return gap("transcript-changed");
		if (
			final.size !== stat.size &&
			(!readBytes(fd, captured.offset, captured.bytes.length).equals(captured.bytes) ||
				(priorWindow &&
					!readBytes(fd, priorWindow.offset, priorWindow.bytes.length).equals(priorWindow.bytes)) ||
				(cardWindow &&
					!readBytes(fd, cardWindow.offset, cardWindow.bytes.length).equals(cardWindow.bytes)) ||
				!readBytes(fd, header.end - 1 - header.line.length, header.line.length).equals(header.line))
		)
			return gap("transcript-changed");
		if (isTask) {
			const startsMidLine = captured.offset > 0 && readBytes(fd, captured.offset - 1, 1)[0] !== 10;
			const card =
				position <= end &&
				taskObservation({ ...captured, startsMidLine }, input, checkoutRoot, position, signal);
			if (card) {
				if (cardCursor && card.toolPosition <= cardCursor.end) return gap("transcript-stale");
				result.card = card;
				result.gaps = result.gaps.filter((gap) => gap !== CARD_GAP);
			} else {
				result.gaps = result.gaps.map((gap) => (gap === CARD_GAP ? CARD_PAIR_GAP : gap));
			}
		}

		if (observed?.gap) result.gaps.push(observed.gap);
		if (observed?.note) result.compaction = { position: end, ...observed.note };
		return result;
	} catch {
		return gap("transcript-unavailable");
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function nativeCardId(sessionRef, taskId) {
	return createHash("sha256")
		.update(JSON.stringify([sessionRef, taskId]))
		.digest()
		.subarray(0, 24)
		.toString("base64url");
}

/** Apply an observed task transition only to this parent revision's verified native children. */
export function projectHandoffCards(cards = [], observation, sessionRef) {
	const id = nativeCardId(sessionRef, observation.taskId);
	const parentCard = cards.find((card) => card.id === id);
	const evidence = {
		source: "claude-task",
		toolPosition: observation.toolPosition,
		resultPosition: observation.resultPosition,
	};
	if (observation.tool === "TaskCreate") {
		if (parentCard || cards.length >= 8) return;
		return [
			...cards,
			{ id, label: observation.subject, status: "pending", blockedBy: [], evidence },
		];
	}
	if (!parentCard || parentCard.status === "deleted") return;
	const inScope = (ids = []) =>
		ids
			.map((id) => nativeCardId(sessionRef, id))
			.filter((id) => id !== parentCard.id && cards.some((card) => card.id === id));
	// A dependency can remain unresolved without creating a selectable card.
	const blockedBy = (observation.blockedBy ?? [])
		.map((id) => nativeCardId(sessionRef, id))
		.filter((id) => id !== parentCard.id);
	const blocks = inScope(observation.blocks);
	if (!observation.status && !blockedBy.length && !blocks.length) return;
	return cards.map((card) => {
		if (card === parentCard)
			return {
				...card,
				status: observation.status ?? card.status,
				blockedBy: [...new Set([...card.blockedBy, ...blockedBy])].slice(0, 16),
				evidence,
			};
		if (blocks.includes(card.id) && card.status !== "deleted")
			return { ...card, blockedBy: [...new Set([...card.blockedBy, id])].slice(0, 16), evidence };
		return card;
	});
}

const CARD_STATES = {
	pending: "suggested",
	in_progress: "started",
	completed: "completed",
	deleted: "withdrawn",
};

export function displayHandoffCards(authored = [], native = []) {
	const incomplete = new Set(
		native.filter((card) => !["completed", "deleted"].includes(card.status)).map((card) => card.id),
	);
	return [
		...authored,
		...native.map(({ id, label, status, blockedBy, evidence }) => ({
			id,
			label,
			state:
				incomplete.has(id) &&
				blockedBy.some((id) => incomplete.has(id) || !native.some((card) => card.id === id))
					? "blocked"
					: CARD_STATES[status],
			evidence,
		})),
	];
}

function isCompactionGap(gap) {
	return gap.startsWith("compaction-summary-");
}

function compactionGaps(evidence) {
	return (
		evidence?.gaps
			.filter(
				(item) =>
					isCompactionGap(item) ||
					item === "transcript-unavailable" ||
					item === "transcript-binding-mismatch" ||
					item === "transcript-changed" ||
					item === CARD_GAP,
			)
			.sort() ?? []
	);
}

/** Keep verified evidence when a later event cannot establish a new cursor. */
export function mergeHandoffTranscript(previous, captured, event) {
	if (captured.gaps.includes("transcript-stale") || (!captured.cursor && event !== "PostCompact"))
		return { evidence: previous ?? captured, changed: false };
	const sameConversation = !previous?.sessionRef || previous.sessionRef === captured.sessionRef;
	const gaps =
		event !== "PostCompact" && sameConversation && previous
			? [...new Set([...captured.gaps, ...previous.gaps.filter(isCompactionGap)])]
			: captured.gaps;
	const evidence = captured.cursor
		? {
				...captured,
				gaps,
				...(sameConversation &&
					!captured.compaction &&
					previous?.compaction && {
						compaction: previous.compaction,
					}),
			}
		: { ...previous, gaps };
	const changed =
		event === "PostCompact" &&
		(!sameSummary(previous?.compaction, evidence.compaction) ||
			JSON.stringify(compactionGaps(previous)) !== JSON.stringify(compactionGaps(evidence)));
	return { evidence, changed };
}
