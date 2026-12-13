import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { catalogHandoff, saveHandoff } from "../project-memory/handoff-store.mjs";
import { conversationMemoryBinding } from "../project-memory/local.mjs";
import {
	captureHandoffTranscript,
	displayHandoffCards,
	mergeHandoffTranscript,
	projectHandoffCards,
} from "../runtime/handoff-transcript.mjs";

const session = "11111111-1111-4111-8111-111111111111";
const otherSession = "22222222-2222-4222-8222-222222222222";
const line = (value: object) => `${JSON.stringify(value)}\n`;
let home: string;
let checkoutRoot: string;

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-transcript-")));
	checkoutRoot = join(home, "fixture-repo");
	mkdirSync(checkoutRoot);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function nativeLog(client: "codex" | "claude-code") {
	const transcript_path =
		client === "codex"
			? join(
					home,
					".codex",
					"sessions",
					"2026",
					"12",
					"11",
					`rollout-2026-12-11T11-11-11-${session}.jsonl`,
				)
			: join(home, ".claude", "projects", "-fixture-repo", `${session}.jsonl`);
	mkdirSync(dirname(transcript_path), { recursive: true });
	return {
		input: { session_id: session, cwd: checkoutRoot, transcript_path },
		options: { binding: conversationMemoryBinding(client, session), checkoutRoot, home, env: {} },
	};
}

function result(call_id: string) {
	return line({
		type: "response_item",
		payload: { type: "custom_tool_call_output", call_id, output: "Private fixture body" },
	});
}

it("captures an exact Codex tool position and excludes records appended after its cursor", () => {
	const { input, options } = nativeLog("codex");
	const header = line({ type: "session_meta", payload: { id: session, cwd: checkoutRoot } });
	const prefix = header + result("call-original");
	writeFileSync(input.transcript_path, prefix);
	const event = { ...input, hook_event_name: "PostToolUse", tool_use_id: "call-original" };
	const initial = captureHandoffTranscript(event, options);
	expect(initial.cursor?.end).toBe(Buffer.byteLength(prefix));
	expect(initial.toolPosition).toBe(Buffer.byteLength(prefix));
	expect(initial.gaps).toEqual(["card-evidence-unavailable"]);
	expect(JSON.stringify(initial)).not.toMatch(/Private fixture body|fixture-repo|call-original/);
	appendFileSync(input.transcript_path, result("call-later"));
	const later = { ...event, tool_use_id: "call-later" };
	expect(captureHandoffTranscript(later, { ...options, cursor: initial.cursor })).toMatchObject({
		cursor: initial.cursor,
		gaps: ["card-evidence-unavailable", "tool-event-unavailable"],
	});
	expect(captureHandoffTranscript(later, options).toolPosition).toBeGreaterThan(
		initial.cursor?.end ?? Infinity,
	);
	writeFileSync(input.transcript_path, header + result("call-rewrite"));
	expect(captureHandoffTranscript(event, { ...options, cursor: initial.cursor }).gaps).toContain(
		"transcript-changed",
	);
});

it("refuses other sessions, other checkouts and linked native logs", () => {
	const { input, options } = nativeLog("codex");
	writeFileSync(
		input.transcript_path,
		line({ type: "session_meta", payload: { id: otherSession, cwd: checkoutRoot } }),
	);
	expect(captureHandoffTranscript(input, options).gaps).toContain("transcript-binding-mismatch");
	writeFileSync(
		input.transcript_path,
		line({ type: "session_meta", payload: { id: session, cwd: home } }),
	);
	expect(captureHandoffTranscript(input, options).gaps).toContain("transcript-binding-mismatch");
	expect(captureHandoffTranscript({ ...input, agent_id: "child" }, options).gaps).toContain(
		"transcript-binding-mismatch",
	);
	rmSync(input.transcript_path);
	const unrelated = join(home, "unrelated.jsonl");
	writeFileSync(
		unrelated,
		line({ type: "session_meta", payload: { id: session, cwd: checkoutRoot } }),
	);
	symlinkSync(unrelated, input.transcript_path);
	expect(captureHandoffTranscript(input, options).gaps).toContain("transcript-unavailable");
});

it("retains screened Claude PostCompact summaries and records a gap on other native payloads", () => {
	const { input, options } = nativeLog("claude-code");
	writeFileSync(
		input.transcript_path,
		line({ type: "assistant", sessionId: session, cwd: checkoutRoot }),
	);
	const event = { ...input, hook_event_name: "PostCompact", trigger: "auto" };
	expect(
		captureHandoffTranscript(
			{ ...event, compact_summary: "Continue from the fixture caller." },
			options,
		),
	).toMatchObject({
		compaction: { trigger: "auto", summary: "Continue from the fixture caller." },
	});
	expect(captureHandoffTranscript(event, options).gaps).toContain("compaction-summary-unavailable");
	const unsafe = captureHandoffTranscript(
		{ ...event, compact_summary: "secret: made-up-fixture-credential" },
		options,
	);
	expect(unsafe.compaction).toBeUndefined();
	expect(unsafe.gaps).toContain("compaction-summary-rejected");
});

it("binds an edit to its tool result rather than later transcript rows", () => {
	const { input, options } = nativeLog("codex");
	const prefix = line({ type: "session_meta", payload: { id: session, cwd: checkoutRoot } });
	const matched = prefix + result("call-edit");
	writeFileSync(input.transcript_path, matched + result("call-later"));
	const event = { ...input, hook_event_name: "PostToolUse", tool_use_id: "call-edit" };
	const captured = captureHandoffTranscript(event, options);
	expect(captured.cursor?.end).toBe(Buffer.byteLength(matched));
	const unmatched = captureHandoffTranscript({ ...event, tool_use_id: "unwritten" }, options);
	expect(unmatched.cursor).toBeUndefined();
	expect(unmatched.gaps).toContain("tool-event-unavailable");
	const newer = captureHandoffTranscript({ ...event, tool_use_id: "call-later" }, options);
	expect(captureHandoffTranscript(event, { ...options, previous: newer }).gaps).toContain(
		"transcript-stale",
	);
});

it("requires a verified append before accepting a changed summary", () => {
	const { input, options } = nativeLog("claude-code");
	const prefix = line({ type: "assistant", sessionId: session, cwd: checkoutRoot });
	writeFileSync(input.transcript_path, prefix + line({ type: "summary", body: "fixture A" }));
	const event = { ...input, hook_event_name: "PostCompact", trigger: "auto" };
	const first = captureHandoffTranscript({ ...event, compact_summary: "Use fixture A." }, options);
	expect(first.compaction?.summary).toBe("Use fixture A.");
	const next = { ...event, compact_summary: "Use fixture B." };
	const read = () => captureHandoffTranscript(next, { ...options, previous: first });
	const unproven = read();
	expect(unproven.compaction).toBeUndefined();
	expect(unproven.gaps).toContain("compaction-summary-unmatched");
	appendFileSync(input.transcript_path, line({ type: "summary", body: "fixture B" }));
	const second = read();
	expect(second.compaction?.summary).toBe("Use fixture B.");
	expect(second.cursor?.end).toBeGreaterThan(first.cursor?.end ?? Infinity);
	writeFileSync(
		input.transcript_path,
		prefix + line({ type: "summary", body: "fixture C rewrite" }),
	);
	const rewritten = read();
	expect(rewritten.compaction).toBeUndefined();
	expect(rewritten.gaps).toContain("transcript-stale");
	expect(mergeHandoffTranscript(first, rewritten, "PostCompact")).toEqual({
		evidence: first,
		changed: false,
	});
	const missingSidecar = captureHandoffTranscript(
		{ ...event, transcript_path: undefined },
		options,
	);
	expect(missingSidecar.gaps).toEqual([
		"card-evidence-unavailable",
		"transcript-unavailable",
		"compaction-summary-unavailable",
	]);
});

it("retains a missing-summary gap after a same-cursor replay and a later edit", () => {
	const { input, options } = nativeLog("claude-code");
	writeFileSync(
		input.transcript_path,
		line({ type: "user", sessionId: session, cwd: checkoutRoot }),
	);
	const event = { ...input, hook_event_name: "PostCompact", trigger: "auto" };
	const withSummary = { ...event, compact_summary: "Use the verified fixture summary." };
	const first = captureHandoffTranscript(withSummary, options);
	const missing = captureHandoffTranscript(event, { ...options, previous: first });
	const { evidence: second, changed } = mergeHandoffTranscript(first, missing, "PostCompact");
	expect(changed).toBe(true);
	expect(second.compaction).toEqual(first.compaction);
	expect(second.gaps).toContain("compaction-summary-unavailable");
	const replay = captureHandoffTranscript(withSummary, { ...options, previous: second });
	expect(mergeHandoffTranscript(second, replay, "PostCompact")).toEqual({
		evidence: second,
		changed: false,
	});
	appendFileSync(
		input.transcript_path,
		line({
			type: "user",
			sessionId: session,
			message: { content: [{ type: "tool_result", tool_use_id: "edit" }] },
		}),
	);
	const edit = captureHandoffTranscript(
		{ ...input, hook_event_name: "PostToolUse", tool_use_id: "edit" },
		{ ...options, previous: second },
	);
	const later = mergeHandoffTranscript(second, edit, "PostToolUse");
	expect(later.changed).toBe(false);
	expect(later.evidence.compaction).toEqual(first.compaction);
	expect(later.evidence.gaps).toContain("compaction-summary-unavailable");
});

it("only observes the paired structured result for the exact root Claude task tool call", () => {
	const { input, options } = nativeLog("claude-code");
	const row = (body: object) => line({ sessionId: session, cwd: checkoutRoot, ...body });
	const makeUse = (id: string, name: string, toolInput: object) =>
		row({
			type: "assistant",
			message: { content: [{ type: "tool_use", id, name, input: toolInput }] },
		});
	const makeResult = (id: string, output: object, is_error = false) =>
		row({
			type: "user",
			toolUseResult: output,
			message: {
				content: [
					{ type: "tool_result", tool_use_id: id, is_error, content: "Private tool prose" },
				],
			},
		});
	const subject = "Run the made-up staged check";
	const create = makeUse("task-create", "TaskCreate", {
		subject,
		description: "Private task description",
	});
	const created = makeResult("task-create", { task: { id: "7", subject } });
	const update = makeUse("task-update", "TaskUpdate", { taskId: "7", status: "in_progress" });
	const updated = makeResult("task-update", {
		success: true,
		taskId: "7",
		updatedFields: ["status"],
		statusChange: { from: "pending", to: "in_progress" },
	});
	const event = {
		...input,
		hook_event_name: "PostToolUse",
		tool_name: "TaskCreate",
		tool_use_id: "task-create",
	};
	writeFileSync(input.transcript_path, create + created + update + updated);
	const first = captureHandoffTranscript(event, options);
	expect(first).toMatchObject({
		card: {
			tool: "TaskCreate",
			taskId: "7",
			subject,
			toolPosition: Buffer.byteLength(create),
			resultPosition: Buffer.byteLength(create + created),
		},
	});
	expect(JSON.stringify(first)).not.toContain("Private");
	if (!first.card) throw new Error("Expected the observed card");
	const cards = projectHandoffCards(undefined, first.card, session);
	const outside = makeUse("missing-blocker", "TaskUpdate", { taskId: "7", addBlockedBy: ["88"] });
	const confirmed = makeResult("missing-blocker", {
		taskId: "7",
		success: true,
		updatedFields: ["blockedBy"],
	});
	appendFileSync(input.transcript_path, outside + confirmed);
	const observed = captureHandoffTranscript(
		{ ...event, tool_name: "TaskUpdate", tool_use_id: "missing-blocker" },
		{ ...options, previous: first },
	);
	if (!observed.card) throw new Error("Expected a verified blocker-only update");
	const nativeCards = projectHandoffCards(cards, observed.card, session);
	expect(displayHandoffCards([], nativeCards)).toMatchObject([
		{ label: subject, state: "blocked" },
	]);
	const scope = {
		localInstallation: "a".repeat(64),
		tenantId: "fixture",
		installationId: 3,
		githubRepoId: 7,
		repoAccessEpoch: 1,
		actorId: 42,
		repo: "made-up/catalog",
		branch: "main",
		checkout: checkoutRoot,
	};
	const access = {
		home,
		generation: "made-up",
		head: "a".repeat(40),
		current: () => true,
		canOpen: true,
	};
	const blocked = saveHandoff(
		scope,
		{ sessionRef: "a".repeat(64), cursor: 0, checkpoint: { nativeCards } },
		{ home },
	);
	if (blocked.status !== "saved") throw new Error("Missing blocked task");
	expect(
		saveHandoff(
			scope,
			{ sessionRef: "b".repeat(64), cursor: 0, checkpoint: { nativeCards: cards } },
			{ home },
		).status,
	).toBe("saved");
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		vi.setSystemTime(Date.now() + 15 * 86400000);
		const { counts, version } = catalogHandoff(scope, { action: "list" }, access);
		expect(counts).toMatchObject({ ready: 1, archived: 1 });
		const selected = catalogHandoff(
			scope,
			{ action: "select", version, pins: [blocked.pin] },
			access,
		);
		expect(selected.tasks).toMatchObject([
			{ reason: "Waiting on a session card.", command: "Pharaoh handoff resume " + blocked.pin },
		]);
		expect(
			catalogHandoff(scope, { action: "detail", branch: blocked.pin, version }, access).tasks?.map(
				(t) => t.taskId,
			),
		).toEqual([blocked.taskId]);
	} finally {
		vi.useRealTimers();
	}
	writeFileSync(input.transcript_path, create + created + update + updated);
	const next = { ...event, tool_name: "TaskUpdate", tool_use_id: "task-update" };
	expect(captureHandoffTranscript(next, { ...options, previous: first })).toMatchObject({
		card: {
			tool: "TaskUpdate",
			taskId: "7",
			status: "in_progress",
			resultPosition: Buffer.byteLength(create + created + update + updated),
		},
	});
	expect(captureHandoffTranscript(next, { ...options, cursor: first.cursor }).card).toBeUndefined();
	if (!first.cursor) throw new Error("Expected a verified admission cursor");
	for (const falseFloor of [
		{ ...first.cursor, digest: "0".repeat(64) },
		{ ...first.cursor, fileRef: "0".repeat(64) },
	]) {
		const unbound = captureHandoffTranscript(next, { ...options, cardCursor: falseFloor });
		expect(unbound.card).toBeUndefined();
		expect(unbound.gaps).toContain("transcript-stale");
	}
	for (const badResult of [
		makeResult("task-update", { success: true, taskId: "7", updatedFields: ["status"] }, true),
		makeResult("task-update", { success: false, taskId: "7" }),
		makeResult("task-update", { success: true, taskId: "8", updatedFields: ["status"] }),
		row({
			type: "user",
			sessionId: otherSession,
			message: { content: [{ type: "tool_result", tool_use_id: "task-update" }] },
		}),
		updated + updated,
	]) {
		writeFileSync(input.transcript_path, create + created + update + badResult);
		const unproven = captureHandoffTranscript(next, options);
		expect(unproven.card).toBeUndefined();
		expect(unproven.gaps).toContain("card-evidence-pair-unavailable");
	}
});
