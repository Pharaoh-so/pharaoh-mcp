import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { pickHandoffTasks, runHandoffPicker } from "../runtime/handoff-picker.mjs";
import {
	type HandoffTaskRequest,
	type HandoffTaskResult,
	type HandoffTaskSummary,
	parseHandoffTaskArgs,
} from "../runtime/handoff-tasks.mjs";

const pin = (i: number) => String(i).padStart(32, "-");
const version = "Q".repeat(32);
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
	const key = (name: string) => input.emit("keypress", name, { name });
	return { input, output, key, text: () => transcript };
}

it("selects exactly 2, 5 and 8 in the terminal and the same dash-leading pins in text", async () => {
	const t = terminal();
	const run = vi.fn(
		async (request: HandoffTaskRequest): Promise<HandoffTaskResult> => ({
			...page,
			tasks: tasks.filter((task) => request.pins?.includes(task.pin)),
		}),
	);
	const result = pickHandoffTasks(page, run, t);
	for (const name of [
		"down",
		"space",
		"down",
		"down",
		"down",
		"space",
		"down",
		"down",
		"down",
		"space",
		"return",
	])
		t.key(name);
	await result;
	const expected = { action: "select", pins: [pin(2), pin(5), pin(8)], version };
	expect(run).toHaveBeenCalledWith(expected);
	expect(parseHandoffTaskArgs(["select", "--version", version, "--", ...expected.pins])).toEqual(
		expected,
	);
	expect(t.input.setRawMode.mock.calls).toEqual([[true], [false]]);
	expect(t.input.listenerCount("keypress")).toBe(0);
});

it("uses only known links for a branch, survives collapse and marks unselected siblings", async () => {
	const t = terminal();
	const children = tasks.map((task, i) =>
		i === 1 || i === 2 ? { ...task, parentId: tasks[0].taskId } : task,
	);
	const run = vi.fn(async () => page);
	const result = pickHandoffTasks({ ...page, tasks: children }, run, t);
	for (const key of ["space", "left", "return"]) t.key(key);
	await result;
	expect(run).toHaveBeenCalledWith({ action: "select", pins: [pin(1), pin(2), pin(3)], version });
});

it("keeps cancellation safe on resize, strips hostile text and restores the terminal", async () => {
	const t = terminal(36);
	const run = vi.fn(async () => page);
	const result = pickHandoffTasks(
		{ ...page, tasks: [{ ...tasks[0], title: "\u001b]52;c;hello\u0007\n\u202e fake" }] },
		run,
		t,
	);
	t.output.columns = 23;
	t.output.emit("resize");
	t.key("escape");
	expect(await result).toBeUndefined();
	for (const unsafe of ["\x1b]52", "\x07", "\u202e"]) expect(t.text()).not.toContain(unsafe);
	expect(run).not.toHaveBeenCalled();
	expect(t.input.setRawMode).toHaveBeenLastCalledWith(false);
	expect(t.output.listenerCount("resize")).toBe(0);
});

it("does not accept stale selection after downgrade or erase on a type-ahead return", async () => {
	const t = terminal();
	const run = vi.fn(
		async (): Promise<HandoffTaskResult> => ({
			status: "denied",
			canOpen: false,
			counts: page.counts,
		}),
	);
	const result = pickHandoffTasks(page, run, t);
	t.key("space");
	t.key("d");
	t.key("return");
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
		else {
			t.key("d");
			for (const c of pin(4)) t.key(c);
			t.key("return");
		}
		t.key("return");
		t.key("y");
		expect(run).toHaveBeenCalledTimes(1);
		await Promise.resolve();
		t.output.emit("resize");
		expect(t.text()).toContain("Review removal");
		expect(t.text()).not.toContain("Made-up target");
		t.key(outcome === "cancel" ? "escape" : "y");
		expect((await done)?.status).toBe(outcome === "cancel" ? undefined : outcome);
		const base = {
			action: "delete",
			version,
			...(mode === "purge" ? { purge: true } : { pins: [pin(4)] }),
		};
		expect(run.mock.calls.map(([request]) => request)).toEqual(
			outcome === "cancel" ? [base] : [base, { ...base, confirmation }],
		);
	}
});
it("lets x choose a parent alone and Space fetch a missing page without selecting a sibling", async () => {
	const children = tasks.map((task, i) =>
		i === 1 ? { ...task, parentId: tasks[0].taskId } : task,
	);
	for (const single of [true, false]) {
		const t = terminal();
		const run = vi.fn(
			async (request: HandoffTaskRequest): Promise<HandoffTaskResult> =>
				request.action === "detail" ? { ...page, tasks: children.slice(0, 2) } : page,
		);
		const done = pickHandoffTasks(
			{ ...page, tasks: [children[0], children[2]], nextCursor: "N".repeat(32) },
			run,
			t,
		);
		t.key(single ? "x" : "space");
		await Promise.resolve();
		t.key("return");
		expect(await done).toBe(page);
		expect(run).toHaveBeenLastCalledWith({
			action: "select",
			version,
			pins: single ? [pin(1)] : [pin(1), pin(2)],
		});
	}
});
