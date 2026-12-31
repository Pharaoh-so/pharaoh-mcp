import { once } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate as nextTick } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { saveHandoff } from "../project-memory/handoff-store.mjs";
import {
	runHandoffManagerCommand,
	runHandoffTaskCommand,
} from "../runtime/handoff-move-command.mjs";
import * as picker from "../runtime/handoff-picker.mjs";
import { pickHandoffTasks, runHandoffPicker } from "../runtime/handoff-picker.mjs";
import * as catalog from "../runtime/handoff-tasks.mjs";
import {
	type HandoffTaskRequest,
	type HandoffTaskResult,
	type HandoffTaskSummary,
	parseHandoffTaskArgs,
} from "../runtime/handoff-tasks.mjs";
import { worktreeHookAnalysis } from "../src/local-host.js";
import { temporaryHome } from "./fixtures/handoff-install.js";

const pin = (i: number) => String(i).padStart(32, "-");
const version = "Q".repeat(32);
const migrationWarning = "Update all clients first. Older versions cannot read the new format.";
const tasks = Array.from(
	{ length: 10 },
	(_, i): HandoffTaskSummary => ({
		taskId: String(i + 1).padStart(32, "x"),
		pin: pin(i + 1),
		title: "Made-up target " + (i + 1),
		state: "ready",
		pinned: false,
		updatedAt: 10 + i,
		blockedBy: [],
	}),
);
const page: HandoffTaskResult = {
	status: "ok",
	version,
	canOpen: true,
	counts: { ready: 10, archived: 0, later: 0, finished: 0 },
	tasks,
};

function terminal(columns = 72) {
	const input = Object.assign(new PassThrough(), {
		isTTY: true,
		setRawMode: vi.fn(),
		isRaw: false,
	});
	const output = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 20 });
	let transcript = "";
	output.on("data", (chunk) => {
		transcript += chunk.toString();
	});
	const key = (...names: string[]) => {
		for (const name of names) input.emit("keypress", name, { name });
	};
	return { input, output, key, text: () => transcript };
}

function openPicker(rows: HandoffTaskSummary[], columns = 72) {
	const t = terminal(columns);
	const run = vi.fn(async () => page);
	return { t, run, result: pickHandoffTasks({ ...page, tasks: rows }, run, t) };
}
const selection = (...pins: string[]) => ({ action: "select", pins, version });
const childrenOfFirst = (...indices: number[]) =>
	tasks.map((task, i) => (indices.includes(i) ? { ...task, parentId: tasks[0].taskId } : task));

it("selects exactly 2, 5 and 8 in the terminal and the same dash-leading pins in text", async () => {
	const t = terminal();
	const run = vi.fn(async ({ pins }: HandoffTaskRequest) => ({
		...page,
		tasks: tasks.filter((task) => pins?.includes(task.pin)),
	}));
	const result = pickHandoffTasks(page, run, t);
	const next = ["down", "down", "down", "space"];
	t.key("down", "space", ...next, ...next, "return");
	await result;
	const expected = selection(pin(2), pin(5), pin(8));
	expect(run).toHaveBeenCalledWith(expected);
	expect(parseHandoffTaskArgs(["select", "--version", version, "--", ...expected.pins])).toEqual(
		expected,
	);
	expect(t.input.setRawMode.mock.calls).toEqual([[true], [false]]);
	expect(t.input.listenerCount("keypress")).toBe(0);
});

it("suggests worker commands for a selection only in a checkout with a branch", async () => {
	const picked = [tasks[1], tasks[4]].map((task) => ({
		...task,
		command: `Pharaoh handoff resume ${task.pin}`,
	}));
	for (const noBranch of [undefined, true] as const) {
		const t = terminal();
		const args = ["select", "--version", version, "--", pin(2), pin(5)];
		await runHandoffPicker(args, async () => ({ ...page, tasks: picked, noBranch }), t);
		for (const { command } of picked) expect(t.text()).toContain(command);
		expect(t.text().includes("handoff manager")).toBe(!noBranch);
	}
});

const priorKeys = ["none", "x", "space"];
it.each(priorKeys)("selects only available pins with All ready after %s", async (prior) => {
	const busy = {
		...tasks[0],
		reason: "An assignment or edit is still open.",
		blockedBy: [tasks[1].taskId],
	};
	const child = { ...tasks[1], parentId: busy.taskId };
	const queued = {
		...tasks[2],
		parentId: busy.taskId,
		blockedBy: [child.taskId],
		reason: "Check dependencies before continuing.",
		dependencyOnly: true as const,
	};
	const later = { ...tasks[3], state: "later" as const };
	const { t, run, result } = openPicker([busy, child, queued, later]);
	if (prior !== "none") t.key(prior);
	t.key("left", "*");
	expect(run).not.toHaveBeenCalled();
	t.key("return");
	expect(run).toHaveBeenCalledExactlyOnceWith(selection(pin(2), pin(3)));
	await result;
	expect(t.input.setRawMode.mock.calls).toEqual([[true], [false]]);
});

it("submits nothing when every task is waiting or All ready is toggled off", async () => {
	for (const prior of ["none", "x", "*"]) {
		const row = prior === "*" ? tasks[0] : { ...tasks[0], reason: "Waiting on a session card." };
		const { t, run, result: done } = openPicker([row]);
		if (prior !== "none") t.key(prior);
		t.key("*", "return", "escape");
		expect(await done).toBeUndefined();
		expect(run).not.toHaveBeenCalled();
		expect(t.input.listenerCount("keypress")).toBe(0);
		expect(t.output.listenerCount("resize")).toBe(0);
	}
});

it("uses only known links for a branch, survives collapse and marks unselected siblings", async () => {
	const { t, run, result } = openPicker(childrenOfFirst(1, 2));
	t.key("space", "left", "return");
	await result;
	expect(run).toHaveBeenCalledWith(selection(pin(1), pin(2), pin(3)));
});

it("keeps cancellation safe on resize, strips hostile text and restores the terminal", async () => {
	const hostile = { ...tasks[0], title: "\u001b]52;c;hello\u0007\n\u202e fake" };
	const { t, run, result } = openPicker([hostile], 36);
	t.output.columns = 23;
	t.output.emit("resize");
	t.key("escape");
	expect(await result).toBeUndefined();
	for (const unsafe of ["\x1b]52", "\x07", "\u202e"]) expect(t.text()).not.toContain(unsafe);
	expect(run).not.toHaveBeenCalled();
	expect(t.input.setRawMode).toHaveBeenLastCalledWith(false);
	expect(t.output.listenerCount("resize")).toBe(0);
});

const actions = [
	["archive", "a", "archived"],
	["restore", "r", "ready", "archive"],
	["delete", "d", undefined],
	["snooze", "s", "later"],
	["pin", "p", "ready"],
	["unpin", "p", "ready", "pin"],
] as const;

function savedTask() {
	const home = temporaryHome();
	const taskScope = {
		localInstallation: "a".repeat(64),
		tenantId: "fixture",
		installationId: 17,
		githubRepoId: 44,
		repoAccessEpoch: 1,
		actorId: 67,
		repo: "made-up/fixture",
		branch: "main",
		checkout: "made-up",
	};
	const checkpoint = { objective: "Made-up picker task" };
	const draft = { sessionRef: "a".repeat(64), cursor: 0, checkpoint };
	const saved = saveHandoff(taskScope, draft, { home });
	if (saved.status !== "saved") throw Error("Missing picker fixture");
	const session = {
		home,
		taskScope,
		generation: "fixture",
		head: "a".repeat(40),
		canOpen: true,
		current: () => true,
		confirm: async () => true,
		reconcile: async () => true,
		withConsent: <T>(fn: () => T) => fn(),
	};
	return { session, pins: [saved.pin] };
}

const interruptions = actions.flatMap((row) =>
	["escape", "ctrl-c", "end", "close"].flatMap((event) =>
		["denied", "approved", "committed"].map((stage) => ({ row, action: row[0], event, stage })),
	),
);
const command = { analysis: worktreeHookAnalysis, entry: "/made-up/pharaoh" };
it.each(interruptions)("settles $action through the task command despite $event ($stage)", async ({
	row,
	event,
	stage,
}) => {
	const [action, key, state, setup] = row;
	const { session, pins } = savedTask();
	const access = async () => session;
	const run = catalog.runHandoffTasks;
	const list = () => run({ action: "list" }, { access });
	if (setup) {
		const { version } = await list();
		const prepared = await run({ action: setup, pins, version }, { access });
		expect(prepared.status).toBe("ok");
	}
	const before = await list();
	const t = terminal();
	const reached = once(t.input, "held");
	const release = once(t.input, "release").then(() => stage === "approved");
	const hold = () => {
		t.input.emit("held");
		return release;
	};
	const committed = stage === "committed";
	const held = { ...session, [committed ? "reconcile" : "confirm"]: hold };
	// Only replace access. The command owns current() throughout the write.
	const submit = vi.spyOn(catalog, "runHandoffTasks").mockImplementation((r, deps) => {
		const writing = r.action === action && (action !== "delete" || r.confirmation);
		return run(r, { ...deps, access: async () => (writing ? held : session) });
	});
	const pick = picker.runHandoffPicker;
	const tty = vi.spyOn(picker, "runHandoffPicker").mockImplementation((a, r) => pick(a, r, t));
	try {
		const opened = once(t.output, "data");
		const settled = vi.fn();
		const done = runHandoffTaskCommand([], command).finally(settled);
		await opened;
		expect(Boolean(before.migrationRequired)).toBe(!setup);
		expect(t.text().includes(migrationWarning)).toBe(!setup);
		if (action === "restore") t.key("tab", "tab");
		t.key("space", key);
		if (action === "delete") {
			await nextTick();
			expect(t.text()).toContain("Delete saved work?");
			t.key("y");
		}
		await reached;
		const during = await list();
		expect(during.version !== before.version).toBe(committed);
		if (event === "escape") t.key(event);
		else if (event === "ctrl-c") t.input.emit("keypress", "\x03", { ctrl: true, name: "c" });
		else {
			if (event === "end") t.input.emit("end");
			t.input.emit("close");
		}
		await nextTick();
		expect(settled).not.toHaveBeenCalled();
		expect(t.input.setRawMode.mock.calls).toEqual([[true]]);
		t.input.emit("release");
		const denied = stage === "denied";
		expect(await done).toBe(denied ? 1 : 0);
		const receipt = state ? "Updated the selected tasks." : "Removed the selected saved context.";
		expect(t.text()).toContain(denied ? "Check your Pharaoh sign-in" : receipt);
		const final = await list();
		if (denied) expect(final).toEqual(before);
		else {
			expect(final.version).not.toBe(before.version);
			if (committed) expect(final).toEqual(during);
			expect(final.tasks).toMatchObject(state ? [{ state, pinned: action === "pin" }] : []);
		}
		const calls = submit.mock.calls.map(([r]) => r.action);
		expect(calls).toEqual(state ? ["list", action] : ["list", "delete", "delete"]);
		expect(t.input.setRawMode.mock.calls).toEqual([[true], [false]]);
		expect(t.input.listenerCount("keypress")).toBe(0);
	} finally {
		t.input.emit("release");
		tty.mockRestore();
		submit.mockRestore();
	}
});

it.each(["n", "return", "d"])("cancels a pending read (%s) before it resolves", async (name) => {
	const t = terminal();
	const run = vi.fn(() => once(t.input, "release").then(() => page));
	const done = pickHandoffTasks({ ...page, nextCursor: pin(11) }, run, t);
	t.key("x", name, "escape");
	expect(run).toHaveBeenCalledOnce();
	expect(await done).toBeUndefined();
	expect(t.input.setRawMode.mock.calls).toEqual([[true], [false]]);
	const text = t.text();
	t.input.emit("release");
	await nextTick();
	expect(t.text()).toBe(text);
	expect(t.input.setRawMode).toHaveBeenCalledTimes(2);
});

it("does not accept stale selection after downgrade or erase on a type-ahead return", async () => {
	const t = terminal();
	const denied: HandoffTaskResult = { status: "denied", canOpen: false, counts: page.counts };
	const run = vi.fn(async () => denied);
	const result = pickHandoffTasks(page, run, t);
	t.key("space", "d", "return");
	expect((await result)?.status).toBe("denied");
	expect(run).toHaveBeenCalledTimes(1);
	expect(t.text().split("\x1b[0J").at(-1)).not.toContain("Made-up");
});

it("lists without allocating a TTY in a pipe and displays explicit commands only for a selection", async () => {
	const t = terminal();
	t.input.isTTY = false;
	const run = vi.fn(async () => page);
	expect(await runHandoffPicker([], run, t)).toBe(0);
	expect(run).toHaveBeenCalledExactlyOnceWith({ action: "list" });
	expect(t.input.setRawMode).not.toHaveBeenCalled();
	expect(t.text()).toContain(tasks[5].pin);
	expect(t.text()).not.toContain("\x1b");
});

it("requires an explicit delete preview with the identical scope and version", () => {
	const token = "A".repeat(32);
	expect(
		parseHandoffTaskArgs(["delete", "--purge", "--version", version, "--confirm", token]),
	).toEqual({ action: "delete", purge: true, version, confirmation: token });
	for (const args of [
		["delete"],
		["delete", "--purge", pin(1)],
		["select", "--version", version],
		["select", "--unknown"],
		["archive", pin(1), pin(1)],
		["detail", "--branch", "bad"],
	])
		expect(parseHandoffTaskArgs(args)).toBeUndefined();
});

it.each([
	"pin",
	"purge",
])("requires fresh Free confirmation for %s and never prints cached labels", async (mode) => {
	for (const outcome of ["cancel", "stale", "ok"]) {
		const t = terminal(45);
		const free: HandoffTaskResult = { ...page, canOpen: false };
		const confirmation = "k".repeat(32);
		const run = vi.fn(
			async (request: HandoffTaskRequest): Promise<HandoffTaskResult> =>
				request.confirmation
					? { status: outcome === "ok" ? "ok" : "stale", canOpen: false }
					: { status: "confirm", message: "Review removal", confirmation, canOpen: false },
		);
		const done = pickHandoffTasks(free, run, t);
		if (mode === "purge") t.key("p");
		else t.key("d", ...pin(4), "return");
		t.key("return", "y");
		expect(run).toHaveBeenCalledTimes(1);
		await Promise.resolve();
		t.output.emit("resize");
		expect(t.text()).toContain("Review removal");
		expect(t.text()).not.toContain("Made-up target");
		t.key(outcome === "cancel" ? "escape" : "y");
		expect((await done)?.status).toBe(outcome === "cancel" ? undefined : outcome);
		const scope = mode === "purge" ? { purge: true } : { pins: [pin(4)] };
		const base = { action: "delete", version, ...scope };
		expect(run.mock.calls.map(([request]) => request)).toEqual(
			outcome === "cancel" ? [base] : [base, { ...base, confirmation }],
		);
	}
});
it("lets x choose a parent alone and Space fetch a missing page without selecting a sibling", async () => {
	const children = childrenOfFirst(1);
	for (const single of [true, false]) {
		const t = terminal();
		const detail = { ...page, tasks: children.slice(0, 2) };
		const run = vi.fn(async ({ action }: HandoffTaskRequest) =>
			action === "detail" ? detail : page,
		);
		const first = { ...page, tasks: [children[0], children[2]], nextCursor: "N".repeat(32) };
		const done = pickHandoffTasks(first, run, t);
		t.key(single ? "x" : "space");
		await Promise.resolve();
		t.key("return");
		expect(await done).toBe(page);
		const expected = single ? selection(pin(1)) : selection(pin(1), pin(2));
		expect(run).toHaveBeenLastCalledWith(expected);
	}
});

it("keeps unfinished proof pending in terminal lists and details", async () => {
	for (const stage of [
		"local_commit",
		"merged",
		"published",
		"live_verified",
		"legacy",
		"absent",
	] as const) {
		const task: HandoffTaskSummary = {
			...tasks[0],
			state: "finished",
			result:
				stage === "absent"
					? undefined
					: { summary: "Fictional receipt", stage: stage === "legacy" ? undefined : stage },
		};
		const io = terminal();
		const result = { ...page, tasks: [task] };
		const run = async () => result;
		const label = stage === "live_verified" ? "Verified live" : "Awaiting verification";
		expect(await runHandoffPicker(["list", "--state", "finished"], run, io)).toBe(0);
		expect(io.text()).toContain(label);
		const tty = terminal();
		const picked = pickHandoffTasks(result, run, tty);
		for (let i = 0; i < 3; i++) {
			tty.key("tab");
			await nextTick();
		}
		expect(tty.text()).toContain(label);
		tty.key("escape");
		await picked;
	}
});

const managerStates = [
	"escape",
	"stale",
	"blocked",
	"unavailable",
	"denied",
	"changed",
	"revoked",
] as const;
const managerCases = managerStates.flatMap((status) =>
	[false, true].map((legacy) => ({ status, legacy })),
);
it.each(
	managerCases,
)("manager picker shows each state and reports $status (legacy $legacy)", async ({
	status,
	legacy,
}) => {
	const io = terminal();
	const states = ["ready", "later", "archived", "finished"] as const;
	const rows = states.map((state, i) => ({ ...tasks[i], state }));
	const original = picker.pickHandoffTasks;
	const run = vi.spyOn(catalog, "runHandoffTasks").mockImplementation(async (request) => {
		if (request.action === "list") {
			if (request.cursor && status === "changed") return { ...page, version: pin(8) };
			return {
				...page,
				...(legacy && { migrationRequired: true as const }),
				counts: { ready: 1, later: 1, archived: 1, finished: 1 },
				tasks: request.cursor ? rows.slice(2) : rows.slice(0, 2),
				nextCursor: request.cursor ? undefined : pin(6),
			};
		}
		if (status === "revoked")
			return { status: "ok", canOpen: false, message: "Check the selected task." };
		return {
			status: status === "escape" || status === "changed" ? "unavailable" : status,
			message: "Check the selected task.",
		};
	});
	const choose = vi.spyOn(picker, "pickHandoffTasks").mockImplementation((data, read) => {
		const selection = original(data, read, io);
		for (let i = 0; i < 4; i++) io.key("tab");
		if (status === "escape") io.key("escape");
		else io.key("space", "return");
		return selection;
	});
	const error = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const streams = [process.stdin, process.stdout];
	const tty = streams.map((s) => Object.getOwnPropertyDescriptor(s, "isTTY"));
	try {
		for (const s of streams) Object.defineProperty(s, "isTTY", { value: true, configurable: true });
		const exit = await runHandoffManagerCommand([], command);
		expect(run.mock.calls[0]?.[0]).toEqual({ action: "list" });
		expect(run.mock.calls[1]?.[0]).toEqual({ action: "list", cursor: pin(6), version });
		if (status === "changed") {
			expect(exit).toBe(1);
			expect(choose).not.toHaveBeenCalled();
			expect(error.mock.calls.flat().join("")).toContain("stale");
			return;
		}
		expect(choose).toHaveBeenCalledOnce();
		expect(io.text().includes(migrationWarning)).toBe(legacy);
		for (const row of rows) expect(io.text()).toContain(row.title);
		expect(exit).toBe(status === "escape" ? 0 : 1);
		if (status === "escape") expect(error).not.toHaveBeenCalled();
		else expect(error.mock.calls.flat().join("")).toContain("Check the selected task.");
	} finally {
		streams.forEach((s, i) => {
			const desc = tty[i];
			if (desc) Object.defineProperty(s, "isTTY", desc);
			else Reflect.deleteProperty(s, "isTTY");
		});
		error.mockRestore();
		choose.mockRestore();
		run.mockRestore();
	}
});
