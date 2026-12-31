import { emitKeypressEvents } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import { handoffVerification, parseHandoffTaskArgs, readOnlyTask } from "./handoff-tasks.mjs";

const terminal = { input: process.stdin, output: process.stdout };
const states = ["ready", "later", "archived", "finished"];
const labels = ["Ready", "Later", "Archive", "Finished"];
const help = [
	"pharaoh-mcp handoff tasks [--client codex|claude-code] [--server URL]",
	"  list [--state ready|later|archived|finished] [--cursor TOKEN --version VERSION]",
	"  detail PIN | detail --branch PIN --version VERSION",
	"  select --version VERSION -- PIN1 PIN2",
	"  pin|unpin|archive|restore --version VERSION -- PIN...",
	"  snooze --until UNIX_MILLISECONDS --version VERSION -- PIN...",
	"  delete --version VERSION [--confirm TOKEN] -- PIN...",
	"  delete --version VERSION [--confirm TOKEN] --purge",
	"To link a new task, send Pharaoh handoff child PARENT_PIN in a fresh chat. Put the coding task on the next line.",
	"Review deletion before confirming. Purge removes every saved task in this checkout and branch.",
	"Update all clients before changing saved tasks. Older builds may stop reading Handoff.",
].join("\n");

function plain(text) {
	return stripVTControlCharacters(String(text)).replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ");
}

function clip(value, columns) {
	let line = "";
	// Count non-ASCII characters conservatively, including wide characters on narrow terminals.
	for (const character of plain(value)) {
		columns -= character.codePointAt(0) > 127 ? 2 : 1;
		if (columns < 0) break;
		line += character;
	}
	return line;
}

function totals(counts) {
	return states.map((state, i) => labels[i] + " " + (counts?.[state] ?? 0)).join("   ");
}

function age(task, now) {
	if (task.state === "finished")
		return task.result?.stage === "live_verified" ? "Verified live" : "Pending";
	if (task.reason) return "Waiting";
	if (!task.updatedAt) return "";
	const minutes = Math.floor(Math.max(0, now - task.updatedAt) / 60000);
	if (minutes < 1) return "Now";
	if (minutes < 60) return minutes + "m";
	if (minutes < 1440) return Math.floor(minutes / 60) + "h";
	return Math.floor(minutes / 1440) + "d";
}

function details(task) {
	return [
		handoffVerification(task),
		task.sourceClient,
		task.reason,
		task.nextAction,
		task.until && new Date(task.until).toISOString(),
		task.result?.summary,
		task.result?.reference,
	]
		.filter(Boolean)
		.join(" · ");
}

function print(result, output) {
	const lines = [result.message ?? result.status];
	if (result.counts) lines.push(totals(result.counts));
	if (result.canOpen) {
		for (const task of result.tasks ?? []) {
			lines.push(task.title + " [" + task.state + "] " + task.pin);
			if (details(task)) lines.push("  " + details(task));
			if (task.command) lines.push(task.command);
		}
	}
	if (result.version) lines.push("Version " + result.version);
	if (!result.noBranch && result.tasks?.some((task) => task.command)) {
		lines.push(
			...["codex", "claude-code"].map(
				(provider) =>
					`To prepare ${provider} workers for this selection, send Pharaoh handoff manager prepare ${provider} ${result.version} ${result.tasks.map((task) => task.pin).join(" ")}`,
			),
		);
	}
	if (result.nextCursor) lines.push("Next page --cursor " + result.nextCursor);
	if (result.confirmation)
		lines.push(
			"After review, repeat the exact command with --confirm " +
				result.confirmation +
				" before --.",
		);
	output.write(lines.map(plain).join("\n") + "\n");
}

export async function runHandoffPicker(args, run, io = terminal) {
	const { input, output } = io;
	const request = parseHandoffTaskArgs(args);
	if (!request) {
		output.write(help + "\n");
		return args.length === 1 && args[0] === "--help" ? 0 : 2;
	}
	const page = await run(request);
	const interactive =
		args.length === 0 && page.status === "ok" && input.isTTY && input.setRawMode && output.isTTY;
	const result = interactive ? await pickHandoffTasks(page, run, io) : page;
	if (!result) return 0;
	print(result, output);
	return ["ok", "confirm"].includes(result.status) ? 0 : 1;
}

/** A dependency is never a child. Unknown and cyclic parents stay independently selectable. */
function tree(tasks, collapsed) {
	const byId = new Map(tasks.map((task) => [task.logicalId ?? task.taskId, task]));
	const children = new Map();
	const roots = [];
	for (const task of tasks) {
		const parent = byId.get(task.parentId);
		const seen = new Set([task]);
		let ancestor = parent;
		while (ancestor && !seen.has(ancestor)) {
			seen.add(ancestor);
			ancestor = byId.get(ancestor.parentId);
		}
		if (!parent || ancestor) roots.push(task);
		else {
			if (!children.has(parent)) children.set(parent, []);
			children.get(parent).push(task);
		}
	}
	const rows = [];
	function visit(task, depth, visible) {
		const row = { task, depth, pins: [task.pin] };
		if (visible) rows.push(row);
		for (const child of children.get(task) ?? [])
			row.pins.push(...visit(child, depth + 1, visible && !collapsed.has(task.pin)));
		return row.pins;
	}
	for (const task of roots) visit(task, 0, true);
	return rows;
}

export function pickHandoffTasks(page, run, { input, output } = terminal) {
	return new Promise((resolve) => {
		const selected = new Map();
		const collapsed = new Set();
		const raw = Boolean(input.isRaw);
		const flowing = input.readableFlowing;
		let view = 0,
			index = 0,
			offset = 0,
			busy = false,
			finished = false;
		let note = "",
			known,
			preview,
			prompt;
		let tasks = page.canOpen ? [...(page.tasks ?? [])] : [];
		const visible = () =>
			tree(
				tasks.filter((task) => task.state === states[view]),
				collapsed,
			);
		const redraw = () => {
			if (finished) return;
			const columns = Math.max(1, (output.columns ?? 80) - 1);
			const height = Math.max(1, (output.rows ?? 24) - 1);
			const rows = visible();
			const now = Date.now();
			index = Math.max(0, Math.min(rows.length - 1, index));
			const frame = [
				"Pharaoh    " + labels[view] + "    " + selected.size + " selected",
				totals(page.counts),
			];
			let footer;
			const slots = Math.max(1, height - 8);
			if (preview) {
				frame[0] = "Delete saved work?";
				frame[1] = preview.message ?? "This cannot be undone.";
				const names = preview.canOpen ? (preview.tasks?.map((task) => task.title) ?? []) : [];
				offset = Math.min(Math.max(0, names.length - slots), offset);
				frame.push(...names.slice(offset, offset + slots));
				footer = [
					"Only saved context is removed.",
					"Files and commits stay in place.",
					offset + slots < names.length ? "Down  Review more" : "Y  Delete     Esc  Cancel",
				];
			} else if (!page.canOpen) {
				frame.push("Free saves checkpoints.", "Trial and Pro can open them.");
				footer =
					known === undefined
						? ["d  Delete by pin", "p  Delete all here", "Esc  Cancel"]
						: ["Enter the known pin", known, "Enter  Review    Esc  Cancel"];
			} else {
				const start = Math.max(0, index - slots + 1);
				for (const row of rows.slice(start, start + slots)) {
					const current = row === rows[index];
					const { task, pins, depth } = row;
					const checked = pins.filter((pin) => selected.has(pin)).length;
					const mark = checked === 0 ? " " : checked === pins.length ? "x" : "-";
					const control = pins.length === 1 ? " " : collapsed.has(task.pin) ? ">" : "v";
					const status = columns >= 44 ? age(task, now) : "";
					const name = clip(
						(current ? "> " : "  ") +
							"  ".repeat(Math.min(6, depth)) +
							control +
							" [" +
							mark +
							"] " +
							(task.pinned ? "* " : "") +
							task.title,
						columns - (status ? status.length + 2 : 0),
					);
					const width = [...name].reduce((n, char) => n + (char.codePointAt(0) > 127 ? 2 : 1), 0);
					frame.push(
						status
							? name + " ".repeat(Math.max(0, columns - width - status.length)) + status
							: name,
					);
				}
				if (!rows.length) frame.push("No tasks in " + labels[view] + ".");
				const task = rows[index]?.task;
				footer =
					columns < 57
						? [
								task ? details(task) : "",
								"Space tree   x one   Tab view",
								"a archive  r restore  p pin",
								"Enter commands  d delete  Esc",
							]
						: [
								task ? details(task) : "",
								"Arrows  Move/fold   Space  Branch   x  One" +
									(view === 0 ? "   *  All ready" : ""),
								"Tab  Views   a  Archive   r  Restore   p  Pin   s  Snooze 7 days",
								"Enter  Get commands   d  Delete   Esc  Cancel" +
									(page.nextCursor ? "   n  More" : ""),
							];
			}
			while (frame.length < height - footer.length - 2) frame.push("");
			frame.push(
				note ||
					(page.migrationRequired
						? "Update all clients first. Older versions cannot read the new format."
						: ""),
				busy ? "Checking access…" : "",
				...footer,
			);
			output.write(
				"\x1b[H\x1b[0J" +
					frame
						.slice(-height)
						.map((line) => clip(line, columns))
						.join("\r\n"),
			);
		};
		const end = (result) => {
			if (finished) return;
			finished = true;
			selected.clear();
			tasks = [];
			input.off("keypress", key);
			input.off("end", cancel);
			input.off("close", cancel);
			output.off("resize", redraw);
			input.setRawMode(raw);
			if (!flowing) input.pause();
			output.write("\x1b[H\x1b[0J\x1b[?25h\x1b[?1049l");
			resolve(result);
		};
		function cancel() {
			// Returning closes the command's authority. Let a submitted write settle first.
			if (busy !== "write") end();
		}
		function toggle(pins, { replace = false } = {}) {
			if ((!replace || selected.size === pins.length) && pins.every((pin) => selected.has(pin))) {
				for (const pin of pins) selected.delete(pin);
			} else {
				const size = replace ? pins.length : new Set([...selected.keys(), ...pins]).size;
				if (size > 16) {
					note = "Choose up to 16 tasks at a time.";
					return;
				}
				if (replace) selected.clear();
				for (const task of tasks) if (pins.includes(task.pin)) selected.set(task.pin, task);
			}
		}
		async function submit(request, after = end) {
			busy = readOnlyTask(request) ? "read" : "write";
			redraw();
			try {
				const result = await run(request);
				if (finished) return;
				if (!["ok", "confirm"].includes(result.status) || result.canOpen !== page.canOpen)
					return end(result);
				busy = false;
				after(result);
				redraw();
			} catch {
				end({ status: "unavailable" });
			}
		}
		function deletion(scope) {
			const request = { action: "delete", version: page.version, ...scope };
			return submit(request, (result) => {
				if (result.status !== "confirm" || !result.confirmation)
					return end({ status: "unavailable" });
				preview = result;
				prompt = { ...request, confirmation: result.confirmation };
				offset = 0;
			});
		}
		function addPage(next) {
			if (next.version !== page.version) return end({ status: "stale" });
			const pins = new Set(tasks.map((task) => task.pin));
			for (const task of next.tasks ?? []) if (!pins.has(task.pin)) tasks.push(task);
			page = { ...page, nextCursor: next.nextCursor };
		}
		function key(character, event = {}) {
			if (finished) return;
			const { name, ctrl } = event;
			if (name === "escape" || (ctrl && name === "c")) return cancel();
			if (busy) return;
			note = "";
			if (preview) {
				if (name === "down") offset++;
				if (name === "up") offset = Math.max(0, offset - 1);
				if (
					name === "y" &&
					offset + Math.max(1, (output.rows ?? 24) - 9) >= (preview.tasks?.length ?? 0)
				)
					return submit(prompt);
			} else if (!page.canOpen) {
				if (known !== undefined) {
					if (name === "return" && known.length === 32) return deletion({ pins: [known] });
					if (name === "backspace") known = known.slice(0, -1);
					else if (/^[a-zA-Z0-9_-]$/.test(character) && known.length < 32) known += character;
				} else if (name === "d") known = "";
				else if (name === "p") return deletion({ purge: true });
			} else {
				const row = visible()[index];
				if (name === "tab") {
					view = (view + 1) % states.length;
					index = 0;
				} else if (name === "down") index++;
				else if (name === "up") index--;
				else if (name === "n" && page.nextCursor)
					return submit(
						{ action: "list", cursor: page.nextCursor, version: page.version },
						addPage,
					);
				else if (row && name === "left") collapsed.add(row.task.pin);
				else if (row && name === "right") collapsed.delete(row.task.pin);
				else if (row && name === "x") toggle([row.task.pin]);
				else if (row && name === "space") {
					if (page.nextCursor)
						return submit(
							{ action: "detail", branch: row.task.pin, version: page.version },
							(branch) => {
								const cursor = page.nextCursor;
								addPage({ ...branch, nextCursor: cursor });
								toggle(
									branch.tasks
										.filter((task) => task.state === states[view])
										.map((task) => task.pin),
								);
							},
						);
					toggle(row.pins);
				} else if (character === "*" && view === 0) {
					const ready = tasks.filter(
						(task) => task.state === "ready" && (!task.reason || task.dependencyOnly),
					);
					toggle(
						ready.map((task) => task.pin),
						{ replace: true },
					);
				} else if (["a", "s", "r", "p", "d", "return"].includes(name)) {
					const pins = [...selected.keys()];
					if (!pins.length) note = "Choose work with Space or x first.";
					else if (name === "d") return deletion({ pins });
					else {
						const action = {
							a: "archive",
							s: "snooze",
							r: "restore",
							p: [...selected.values()].every((t) => t.pinned) ? "unpin" : "pin",
							return: "select",
						}[name];
						return submit({
							action,
							version: page.version,
							pins,
							...(action === "snooze" ? { until: Date.now() + 7 * 86400000 } : {}),
						});
					}
				}
			}
			redraw();
		}
		emitKeypressEvents(input);
		input.setRawMode(true);
		input.on("keypress", key);
		input.once("end", cancel);
		input.once("close", cancel);
		output.on("resize", redraw);
		input.resume();
		output.write("\x1b[?1049h\x1b[?25l");
		redraw();
	});
}
