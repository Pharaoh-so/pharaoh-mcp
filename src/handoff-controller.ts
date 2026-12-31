/** The browser entry point has no runtime imports. Bundle it into the static MCP App with
 * node scripts/bundle-handoff-app.mjs --write after editing this file. */

import type {
	HandoffTaskRequest,
	HandoffTaskState as State,
	HandoffTaskSummary as Task,
} from "../runtime/handoff-tasks.mjs";
import type { HandoffManagerRequest } from "./handoff-manager.js";

export type PickerQuery = Omit<HandoffTaskRequest, "confirmation">;
type Snapshot = {
	version: string;
	counts: Record<State, number>;
	canOpen: boolean;
	noBranch?: boolean;
	nextCursor?: string;
	migrationRequired?: boolean;
};
type Provider = Extract<HandoffManagerRequest, { action: "prepare" }>["provider"];
type Intent =
	| { action: "resume"; version: string; pins: [string] }
	| { action: "prepare"; version: string; pins: string[]; provider: Provider };
type Pending =
	| { id: number; q: PickerQuery; message?: false; intent?: Intent }
	| { id: number; message: true; q?: never; intent: Intent };
type HostMessage = {
	jsonrpc?: string;
	id?: number;
	method?: string;
	error?: unknown;
	result?: {
		protocolVersion?: string;
		isError?: boolean;
		hostContext?: unknown;
		hostCapabilities?: { serverTools?: unknown; message?: unknown };
		structuredContent?: unknown;
	};
	params?: {
		arguments?: unknown;
		isError?: boolean;
		structuredContent?: { status?: string; version?: unknown };
	};
};

function required<T extends HTMLElement = HTMLElement>(id: string) {
	const node = document.getElementById(id);
	if (!node) throw new Error("Incomplete Handoff page.");
	return node as T;
}
const work = required("work"),
	actions = required("actions"),
	tabs = required("tabs"),
	refresh = required<HTMLButtonElement>("refresh"),
	notice = required("notice"),
	context = required("context");
const labels = { ready: "Ready", later: "Later", archived: "Archive", finished: "Finished" };
const read = "pharaoh_handoff",
	write = "pharaoh_handoff_manage",
	protocol = "2026-01-26";
const isObject = (x: unknown): x is Record<string, unknown> =>
	x !== null && typeof x === "object" && !Array.isArray(x);
const opaque = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9_-]{32}$/.test(x);
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
	const node = document.createElement(tag);
	node.className = cls;
	node.textContent = text;
	return node;
};
const button = (label: string, fn: () => void, cls = "") => {
	const node = el("button", cls, label);
	node.onclick = fn;
	return node;
};
let serial = 0;
let pending: Pending | undefined;
let initiating: PickerQuery | null | undefined;
let deadline: number | undefined;
let expiry: number | undefined;
let hostOrigin: string | undefined;
let ready = false;
let closed = false;
let canCall = false;
let canSend = false;
let state: State = "ready";
let snapshot: Snapshot | undefined;
let rows: Task[] = [];
let mode: "list" | "detail" | "select" = "list";
let expanded = new Set<string>();
let selected = new Set<string>();
let page: string[] = [];
let chosen: Task[] = [];
let before: string | undefined;
const send = (message: object) => {
	if (!closed && window.parent !== window)
		window.parent.postMessage(
			{ jsonrpc: "2.0", ...message },
			hostOrigin && hostOrigin !== "null" ? hostOrigin : "*",
		);
};
const size = () =>
	send({
		method: "ui/notifications/size-changed",
		params: { height: document.body.scrollHeight, width: document.body.clientWidth },
	});
const showContext = (ctx: unknown) => {
	if (!isObject(ctx)) return;
	if (ctx?.theme === "dark" || ctx?.theme === "light")
		document.documentElement.style.colorScheme = ctx.theme;
};
function reset() {
	clearTimeout(deadline);
	clearTimeout(expiry);
	pending = undefined;
	initiating = undefined;
	snapshot = undefined;
	before = undefined;
	mode = "list";
	rows = [];
	chosen = [];
	expanded.clear();
	selected.clear();
	page = [];
	boxes.clear();
	work.replaceChildren();
	actions.replaceChildren();
	tabs.replaceChildren();
	work.inert = false;
	tabs.inert = false;
	actions.inert = false;
	work.removeAttribute("aria-busy");
	context.textContent = "Saved work in this checkout";
	notice.textContent = "";
	refresh.disabled = !canCall;
}
function fallback(message: string) {
	reset();
	const panel = el("div", "info");
	panel.append(
		el("h2", "", message),
		el("p", "sub", "Use the task list in chat or run this in your checkout."),
		el("code", "", "pharaoh-mcp handoff tasks"),
		el("p", "sub", "If the command is missing, use the installed launcher."),
		el("code", "", 'node "$HOME/.pharaoh/runtimes/mcp/launcher-v1.mjs" handoff tasks'),
	);
	work.append(panel);
	notice.textContent = canCall
		? "Refresh to check your saved work."
		: "You can still use the terminal.";
}
function busy() {
	clearTimeout(expiry);
	work.inert = true;
	tabs.inert = true;
	actions.inert = true;
	work.setAttribute("aria-busy", "true");
	refresh.disabled = true;
	notice.textContent = "Checking saved work…";
}
// Notifications can be replayed. Reissue only the original read, never a mutation
// or a task payload from the notification.
function initialRead(args: unknown): PickerQuery | null {
	if (!isObject(args) || Object.keys(args).length !== 1 || !isObject(args.handoff)) return null;
	const q = args.handoff;
	const { action, state, branch, pins, cursor, version } = q;
	const only = (...keys: string[]) =>
		Object.keys(q).every((k) => ["action", "version", ...keys].includes(k));
	if (version !== undefined && !opaque(version)) return null;
	if (action === "list") {
		if (
			!only("state", "cursor") ||
			(state !== undefined && (typeof state !== "string" || !Object.hasOwn(labels, state))) ||
			(cursor !== undefined && (!opaque(cursor) || !version))
		)
			return null;
		return { ...q, action, state: (state ?? "ready") as State };
	}
	if (!version) return null;
	if (action === "detail" && opaque(branch) && only("branch")) return { action, version, branch };
	if (
		(action === "detail" || action === "select") &&
		only("pins") &&
		Array.isArray(pins) &&
		pins.length > 0 &&
		pins.length <= (action === "detail" ? 1 : 16) &&
		new Set(pins).size === pins.length &&
		Array.from(pins).every(opaque)
	)
		return { action, version, pins };
	return null;
}
function ask(q: PickerQuery, intent?: Intent) {
	if (pending || closed || !canCall) return;
	const name = ["list", "select", "detail"].includes(q.action) ? read : write;
	busy();
	pending = { id: ++serial, q, intent };
	deadline = window.setTimeout(
		() => fallback("No reply from chat. Check your tasks before retrying."),
		q.action === "delete" ? 80000 : 25000,
	);
	send({ id: pending.id, method: "tools/call", params: { name, arguments: { handoff: q } } });
}
function list(filter: State = state, cursor?: string, version?: string) {
	if (pending) return;
	const previous = cursor ? page : [];
	reset();
	state = filter;
	page = previous;
	ask({ action: "list", state, ...(cursor ? { cursor, version } : {}) });
}
function checked(node: HTMLInputElement, items: Task[]) {
	const n = items.filter((t) => selected.has(t.pin)).length;
	node.indeterminate = n > 0 && n < items.length;
	node.checked = n === items.length;
}
const age = (t: number) => {
	const minutes = Math.max(0, Math.floor((Date.now() - t) / 60000));
	if (minutes < 1) return "Now";
	if (minutes < 60) return `${minutes}m ago`;
	if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
	return `${Math.floor(minutes / 1440)}d ago`;
};
const byId = (id: string) => rows.find((t) => (t.logicalId ?? t.taskId) === id);
const children = (t: Task) => rows.filter((c) => c.parentId && byId(c.parentId) === t && c !== t);
const blocked = (t: Task) => !!(t.reason || t.blockedBy.length);
const wait = (t: Task) =>
	t.blockedBy.length
		? `Waiting for ${t.blockedBy.map((id) => byId(id)?.title || "another task").join(", ")}`
		: t.reason;
const when = (t: number) =>
	new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const verifiedLive = (t: Task) => t.state === "finished" && t.result?.stage === "live_verified";
function badge(t: Task) {
	if (t.state === "finished") return verifiedLive(t) ? "Verified live" : "Awaiting verification";
	if (blocked(t)) return t.reason || "Waiting";
	if (t.until) return `Until ${new Date(t.until).toLocaleDateString()}`;
	return (t.pinned ? "Pinned · " : "") + age(t.updatedAt);
}
function branch(t: Task, seen = new Set<Task>()): Task[] {
	if (seen.has(t)) return [];
	seen.add(t);
	return [t, ...children(t).flatMap((c) => branch(c, seen))];
}
const boxes = new Map<HTMLInputElement, Task[]>();
function updateSelection(items: Task[], on: boolean) {
	const change = new Set(selected);
	for (const t of items) {
		if (on) change.add(t.pin);
		else change.delete(t.pin);
	}
	if (change.size > 16) notice.textContent = "Choose up to 16 tasks at a time.";
	else {
		selected = change;
		bottom();
	}
	for (const [box, tasks] of boxes) checked(box, tasks);
}
function line(t: Task, seen: Set<Task>, depth = 0): HTMLLIElement {
	seen.add(t);
	const group = branch(t),
		isGroup = group.length > 1,
		open = expanded.has(t.pin);
	const item = el("li"),
		bar = el("div", `line${isGroup ? " group" : ""}`);
	const fold = isGroup
		? button(
				"",
				() => {
					if (open) expanded.delete(t.pin);
					else expanded.add(t.pin);
					tree();
					document.getElementById(`fold-${t.pin}`)?.focus();
				},
				"twist",
			)
		: el("span", "twist");
	if (isGroup) {
		fold.id = `fold-${t.pin}`;
		fold.setAttribute("aria-expanded", String(open));
		fold.setAttribute("aria-label", (open ? "Collapse " : "Expand ") + t.title);
		const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		const path = document.createElementNS(svg.namespaceURI, "path");
		svg.setAttribute("height", "12");
		svg.setAttribute("width", "12");
		svg.setAttribute("aria-hidden", "true");
		path.setAttribute("d", "M4 1.5 8.5 6 4 10.5");
		path.setAttribute("stroke", "currentColor");
		path.setAttribute("fill", "none");
		path.setAttribute("stroke-width", "1.5");
		svg.append(path);
		fold.append(svg);
	}
	const box = el("input");
	box.type = "checkbox";
	box.setAttribute("aria-label", t.title + (isGroup ? " and its visible branch" : ""));
	box.onchange = () => updateSelection(group, box.checked);
	boxes.set(box, group);
	checked(box, group);
	const name = button(
		t.title,
		() => {
			before = t.pin;
			if (snapshot) ask({ action: "detail", version: snapshot.version, pins: [t.pin] });
		},
		"name",
	);
	name.id = `task-${t.pin}`;
	name.dir = "auto";
	if (isGroup) name.append(el("span", "badge", String(group.length)));
	if (rows.some((c) => c.title === t.title && c !== t))
		name.append(el("span", "badge", t.pin.slice(-6)));
	const status = el("span", `status${verifiedLive(t) ? " ok" : ""}`, badge(t));
	status.title = wait(t) || when(t.updatedAt);
	bar.append(fold, box, name, status);
	item.append(bar);
	if (open && isGroup) {
		const list = el("ul");
		if (depth >= 4) list.style.marginLeft = "0";
		for (const child of children(t))
			if (!seen.has(child)) list.append(line(child, seen, depth + 1));
		item.append(list);
	} else for (const child of group) seen.add(child);
	return item;
}
function tree() {
	const data = snapshot;
	if (!data) return;
	const top = work.scrollTop;
	work.replaceChildren();
	boxes.clear();
	const forest = el("ul"),
		seen = new Set<Task>();
	for (const t of rows)
		if ((!t.parentId || !byId(t.parentId)) && !seen.has(t)) forest.append(line(t, seen));
	for (const t of rows) if (!seen.has(t)) forest.append(line(t, seen));
	if (data.migrationRequired)
		work.append(
			el(
				"p",
				"sub",
				"Update all Pharaoh clients before changing saved tasks. Older versions cannot open them after the change.",
			),
		);
	work.append(forest);
	if (!rows.length)
		work.append(
			el("div", "info", state === "ready" ? "No tasks ready in this checkout." : "No tasks here."),
		);
	const pager = el("div", "buttons");
	if (page.length) pager.append(button("First page", () => list()));
	const next = data.nextCursor;
	if (next)
		pager.append(
			button("Next page", () => {
				page.push(next);
				list(state, data.nextCursor, data.version);
			}),
		);
	work.append(pager);
	work.scrollTop = top;
	bottom();
}

function bottom() {
	const data = snapshot;
	if (!data) return;
	actions.replaceChildren();
	const picked = rows.filter((t) => selected.has(t.pin)),
		pins = picked.map((t) => t.pin);
	const count = pins.length;
	for (const [box, group] of boxes) {
		const row = box.parentElement;

		row?.classList.toggle("on", selected.has(group[0].pin));
	}
	const all = document.getElementById("all");
	if (all) all.textContent = count === rows.length && count ? "Clear selection" : "Select all";
	const waiting = picked.filter(blocked).length;
	notice.textContent = count
		? `${count} selected${waiting ? ` · ${waiting} waiting` : ""}`
		: "Choose tasks or open a title to see its next step.";
	const command = (action: PickerQuery["action"]) =>
		ask({
			action,
			pins,
			version: data.version,
			...(action === "snooze" ? { until: Date.now() + 7 * 86400000 } : {}),
		});
	const menu = el("select");
	menu.setAttribute("aria-label", "Manage selected tasks");
	const choices = new Map<string, PickerQuery["action"]>();
	const option = (value: PickerQuery["action"] | "", text: string) => {
		if (value) choices.set(value, value);
		const opt = el("option", "", text);
		opt.value = value;
		menu.append(opt);
	};
	option("", "Manage…");
	if (state === "ready") option("snooze", "Snooze 7 days");
	if (state === "ready" || state === "later") {
		const pinned = picked.length && picked.every((t) => t.pinned);
		option(pinned ? "unpin" : "pin", pinned ? "Unpin" : "Pin");
		option("archive", "Archive");
	}
	if (state === "archived" || state === "later") option("restore", "Restore");
	option("delete", "Review deletion…");
	menu.disabled = !count;
	actions.append(menu);
	const main =
		state === "ready"
			? button(`Review${count ? ` ${count}` : ""} to resume`, () => command("select"), "primary")
			: state === "finished"
				? button("Review deletion", () => command("delete"), "remove")
				: button("Restore", () => command("restore"), "primary");
	main.disabled = !count;
	const apply = button(
		"Apply",
		() => {
			const action = choices.get(menu.value);
			if (action) command(action);
		},
		"primary",
	);
	apply.id = "apply";
	apply.hidden = true;
	menu.onchange = () => {
		main.hidden = !!menu.value;
		apply.hidden = !menu.value;
	};
	actions.append(main, apply);
}
function draw() {
	const data = snapshot;
	if (!data) return;
	mode = "list";
	tabs.replaceChildren();
	actions.replaceChildren();
	for (const key of Object.keys(labels) as State[]) {
		const label = labels[key];
		const b = button(label, () => {
			list(key);
		});
		b.append(el("span", "badge", String(data.counts[key])));
		b.setAttribute("aria-pressed", String(key === state));
		b.disabled = !data.canOpen;
		tabs.append(b);
	}
	if (!data.canOpen) {
		const info = el("div", "info");
		info.append(
			el("h2", "", "Free saves your work"),
			el("p", "sub", "Open tasks with Trial or Pro. You can delete saved tasks on any plan."),
		);
		if (data.migrationRequired)
			info.append(
				el(
					"p",
					"sub",
					"Update all Pharaoh clients before deleting tasks. Older versions cannot open them after the change.",
				),
			);
		work.replaceChildren(info);
		notice.textContent = "Only task counts are visible.";
		if (Object.values(data.counts).some(Boolean))
			actions.append(
				button(
					"Review deletion of all tasks",
					() => ask({ action: "delete", purge: true, version: data.version }),
					"remove",
				),
			);
		return;
	}
	const all = button(
		"Select all",
		() => updateSelection(rows, selected.size !== rows.length),
		"push",
	);
	all.id = "all";
	all.disabled = !rows.length || rows.length > 16;
	if (rows.length > 16) all.textContent = "Choose up to 16";
	tabs.append(all);
	const sources = new Set(rows.map((t) => t.sourceClient));
	const source =
		sources.size === 1 && sources.has("claude-code")
			? "Claude Code"
			: sources.size === 1 && sources.has("codex")
				? "Codex"
				: "Saved work";
	context.textContent =
		source +
		" · This checkout" +
		(data.nextCursor || page.length ? ` · Page ${page.length + 1}` : "");
	tree();
}
function back() {
	if (!rows.length) return list();
	draw();
	if (before) document.getElementById(`task-${before}`)?.focus();
	else actions.querySelector<HTMLElement>(".primary")?.focus();
}
function show(tasks: Task[], kind: "detail" | "select", copy?: Intent) {
	mode = kind;
	chosen = tasks;
	work.replaceChildren();
	tabs.replaceChildren();
	actions.replaceChildren();
	tabs.append(button("‹ Back to tasks", back, "details"));
	actions.append(button("Back", back));
	if (copy) {
		const panel = el("section", "info");
		const field = commandField("Command to paste into chat");
		field.value = commandText(copy);
		panel.append(el("h2", "", "Copy the request into chat"), field);
		work.append(panel);
		const select = button(
			"Select command",
			() => {
				if (!reviewing(tasks)) return;
				field.focus();
				field.select();
			},
			"primary",
		);
		select.id = "select-request";
		actions.append(select);
	} else if (kind === "select" && snapshot && !snapshot.noBranch)
		managerPanel(tasks, snapshot.version);
	for (const t of tasks) {
		const block = el("div", "detail");
		block.append(el("h2", "", t.title), el("small", "", `${when(t.updatedAt)} · ${badge(t)}`));
		if (t.nextAction) block.append(el("p", "", t.nextAction));
		if (t.result)
			block.append(
				el("p", verifiedLive(t) ? "ok" : "sub", t.result.summary),
				el("small", "", t.result.reference || ""),
			);
		if (wait(t) && wait(t) !== badge(t)) block.append(el("p", "sub", wait(t)));
		if (kind === "select" && snapshot && !copy) {
			const intent: Intent = { action: "resume", version: snapshot.version, pins: [t.pin] };
			const code = el("code", "", commandText(intent));
			const single = button(
				canSend ? "Resume only this task" : "Select this resume command",
				() => {
					if (!reviewing(tasks)) return;
					if (canSend) sendRequest(intent);
					else window.getSelection()?.selectAllChildren(code);
				},
				"details single-task",
			);
			single.setAttribute("aria-label", `${single.textContent} · ${t.title}`);
			block.append(code, single);
		}
		if (kind === "detail" && (rows.length || t.state === "ready")) {
			const pick = button(
				!rows.length
					? "Review this task"
					: selected.has(t.pin)
						? "Deselect this task"
						: "Select this task",
				() => {
					if (!rows.length && snapshot)
						return ask({ action: "select", pins: [t.pin], version: snapshot.version });
					const on = !selected.has(t.pin);
					updateSelection([t], on);
					back();
				},
				"details",
			);
			block.append(pick);
		}
		work.append(block);
	}
	work.scrollTop = 0;
	notice.textContent = copy
		? "Chat declined the request. Nothing was sent again."
		: kind === "select"
			? tasks.some(blocked)
				? "Review dependencies before resuming."
				: `Nothing started. ${snapshot?.noBranch ? "Resume" : "Choose a client or resume"} one task.`
			: "Viewing a saved task.";
	tabs.querySelector("button")?.focus();
}

function reviewing(tasks: Task[]) {
	return snapshot?.canOpen && !pending && !closed && mode === "select" && chosen === tasks;
}

function commandText(intent: Intent) {
	return intent.action === "resume"
		? `Pharaoh handoff resume ${intent.pins[0]}`
		: `Pharaoh handoff manager prepare ${intent.provider} ${intent.version} ${intent.pins.join(" ")}`;
}
function commandField(label: string) {
	const field = el("textarea");
	field.setAttribute("aria-label", label);
	field.readOnly = true;
	field.rows = 3;
	return field;
}
function managerPanel(tasks: Task[], version: string) {
	const panel = el("section", "info manager");
	const group = el("div", "buttons providers");
	group.setAttribute("role", "group");
	group.setAttribute("aria-label", "Choose one client");
	const field = commandField("Preparation command to paste into chat");
	field.placeholder = "Choose a client to get the command.";
	const pins = tasks.map((t) => t.pin);
	let intent: Intent | undefined;
	const prepare = button(
		canSend ? "Prepare in chat" : "Select command",
		() => {
			if (!reviewing(tasks) || !intent) return;
			if (canSend) sendRequest(intent);
			else {
				field.focus();
				field.select();
			}
		},
		"primary",
	);
	prepare.disabled = true;
	if (!canSend) prepare.id = "select-request";
	const providerButton = (provider: Provider, label: string) => {
		const option = button(label, () => {
			if (!reviewing(tasks)) return;
			for (const client of group.querySelectorAll("button"))
				client.setAttribute("aria-pressed", String(client === option));
			intent = { action: "prepare", provider, version, pins };
			field.value = commandText(intent);
			prepare.textContent = canSend ? `Prepare for ${label}` : "Select command";
			prepare.disabled = false;
			notice.textContent = canSend
				? "Review destinations before starting."
				: "Paste the command into chat.";
		});
		option.id = `prepare-${provider}`;
		option.setAttribute("aria-pressed", "false");
		return option;
	};
	group.append(providerButton("codex", "Codex"), providerButton("claude-code", "Claude Code"));
	panel.append(
		el("h2", "", tasks.length === 1 ? "Prepare one task" : `Prepare ${tasks.length} tasks`),
		group,
		el(
			"p",
			"sub",
			"Choose one client. Preparation creates a Git worktree for each task. Review the destinations in chat before sending the separate start command.",
		),
	);
	if (!canSend) panel.append(field);
	work.append(panel);
	actions.append(prepare);
}

function sendRequest(intent: Intent) {
	const text = commandText(intent);
	busy();
	pending = { id: ++serial, message: true, intent };
	send({
		id: pending.id,
		method: "ui/message",
		params: { role: "user", content: [{ type: "text", text }] },
	});
	deadline = window.setTimeout(
		() => fallback("Check whether your request reached chat before sending it again."),
		15000,
	);
}
function validTask(t: unknown): t is Task {
	return (
		isObject(t) &&
		opaque(t.taskId) &&
		opaque(t.pin) &&
		typeof t.title === "string" &&
		typeof t.pinned === "boolean" &&
		Number.isFinite(t.updatedAt) &&
		typeof t.state === "string" &&
		Object.hasOwn(labels, t.state) &&
		Array.isArray(t.blockedBy) &&
		t.blockedBy.every(opaque) &&
		(!t.parentId || opaque(t.parentId)) &&
		(!t.logicalId || opaque(t.logicalId)) &&
		(!t.result ||
			(isObject(t.result) &&
				typeof t.result.summary === "string" &&
				t.result.summary.trim().length > 0))
	);
}
function validCounts(value: unknown): value is Snapshot["counts"] {
	if (!isObject(value)) return false;
	return Object.keys(labels).every((k) => {
		const count = value[k];
		return typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
	});
}
function matchesDetail(q: PickerQuery, tasks: Task[]) {
	if (q.action === "detail" && q.branch) {
		const root = tasks.find((t) => t.pin === q.branch);
		if (!root) return false;
		const family = new Set([root]);
		for (const t of family)
			for (const child of tasks)
				if (child.parentId === (t.logicalId ?? t.taskId)) family.add(child);
		return family.size === tasks.length;
	}
	return (
		tasks.length === q.pins?.length &&
		tasks.every(
			(t, i) =>
				q.pins?.[i] === t.pin &&
				(q.action !== "select" ||
					(t.state === "ready" && t.command === `Pharaoh handoff resume ${t.pin}`)),
		)
	);
}
function response(m: HostMessage) {
	if (!pending) return;
	const { q, message, intent } = pending;
	pending = undefined;
	clearTimeout(deadline);
	if (message) {
		const rejected =
			m.error === undefined
				? m.result?.isError === true
				: isObject(m.error) && Number.isSafeInteger(m.error.code) && m.error.code !== -32001;
		if (rejected && snapshot?.canOpen && snapshot.version === intent.version) {
			// Recheck access and the exact selection before restoring a copyable request.
			// A timeout leaves delivery uncertain. Never automatically send a second message.
			const { version, pins } = intent;
			canSend = false;
			reset();
			ask({ action: "select", version, pins }, intent);
			return;
		}
		fallback(
			m.result && !m.error && !m.result.isError
				? "Command sent. Review the reply in chat."
				: "Check chat before sending another request.",
		);
		return;
	}
	const value = m.result?.structuredContent;
	const reply = isObject(value) ? value : undefined;
	if (m.error || m.result?.isError || !reply || reply.status !== "ok") {
		// Ignore arbitrary error text. A failed or replayed response must not restore private fields.
		if (reply?.status === "stale") fallback("Saved work changed. Refresh before continuing.");
		else if (reply?.status === "blocked") fallback("Check for active edits before continuing.");
		else if (reply?.status === "limit")
			fallback("Check available space and the limit of 16 active tasks.");
		else if (q.action === "delete")
			fallback(
				q.purge
					? "Deletion unconfirmed. Press p in the terminal to review deleting all saved tasks here."
					: "Deletion unconfirmed. Press Space to choose tasks in the terminal, then d to review.",
			);
		else fallback("Saved work is unavailable.");
		return;
	}
	if (q.action !== "list" && q.action !== "select" && q.action !== "detail") {
		list();
		return;
	}
	if (
		!opaque(reply.version) ||
		(q.version !== undefined && q.version !== reply.version) ||
		!validCounts(reply.counts) ||
		(reply.nextCursor !== undefined && !opaque(reply.nextCursor))
	) {
		fallback("Refresh to confirm your access.");
		return;
	}
	resetBusy();
	if (reply.canOpen === false) {
		reset();
		snapshot = {
			version: reply.version,
			counts: reply.counts,
			canOpen: false,
			migrationRequired: reply.migrationRequired === true,
		};
		draw();
		armExpiry();
		return;
	}
	const tasks = reply.tasks;
	if (
		reply.canOpen !== true ||
		!Array.isArray(tasks) ||
		tasks.length > 48 ||
		!tasks.every(validTask) ||
		new Set(tasks.map((t) => t.taskId)).size !== tasks.length ||
		new Set(tasks.map((t) => t.pin)).size !== tasks.length
	) {
		fallback("Refresh to confirm your saved work.");
		return;
	}
	const current = {
		version: reply.version,
		counts: reply.counts,
		canOpen: true,
		noBranch: reply.noBranch === true,
		migrationRequired: reply.migrationRequired === true,
		nextCursor: reply.nextCursor,
	};
	if (q.action === "list") {
		snapshot = current;
		rows = tasks.filter((t) => t.state === state);
		expanded = new Set(rows.map((t) => t.pin));
		draw();
	} else {
		if (
			q.version !== reply.version ||
			(snapshot && reply.version !== snapshot.version) ||
			!matchesDetail(q, tasks)
		) {
			fallback("The selection changed. Refresh before continuing.");
			return;
		}
		if (!snapshot) {
			snapshot = current;
			state = tasks[0].state;
		}
		snapshot.noBranch = current.noBranch;
		show(tasks, q.action, intent);
	}
	armExpiry();
}
function resetBusy() {
	work.inert = false;
	tabs.inert = false;
	actions.inert = false;
	work.removeAttribute("aria-busy");
	refresh.disabled = false;
}
function armExpiry() {
	clearTimeout(expiry);
	expiry = window.setTimeout(() => fallback("Refresh to check your current access."), 60000);
}
refresh.onclick = () => list();
document.addEventListener("keydown", (e) => {
	if (e.key === "Escape" && mode !== "list" && snapshot && !pending) back();
});
document.addEventListener("visibilitychange", () => {
	if (document.hidden && (snapshot || pending)) fallback("Refresh when you're ready.");
});
window.addEventListener("message", (event) => {
	const m: HostMessage = event.data;
	if (
		closed ||
		window.parent === window ||
		event.source !== window.parent ||
		!isObject(m) ||
		m.jsonrpc !== "2.0" ||
		(hostOrigin && event.origin !== hostOrigin)
	)
		return;
	if (m.method === "ui/resource-teardown") {
		reset();
		send({ id: m.id, result: {} });
		closed = true;
		return;
	}
	if (!ready && m.id === 0 && !m.method) {
		clearTimeout(deadline);
		if (m.error || m.result?.protocolVersion !== protocol) {
			fallback("This chat supports the text view.");
			return;
		}
		hostOrigin = event.origin;
		ready = true;
		showContext(m.result.hostContext);
		canCall = isObject(m.result.hostCapabilities?.serverTools);
		canSend = isObject(m.result.hostCapabilities?.message);
		send({ method: "ui/notifications/initialized", params: {} });
		if (!canCall) fallback("Open the task list in chat.");
		else {
			refresh.disabled = false;
			notice.textContent = "Waiting for the saved task list…";
			deadline = window.setTimeout(() => fallback("Refresh to load your tasks."), 10000);
		}
		size();
		return;
	}
	if (!ready) return;
	if (m.method === "ui/notifications/host-context-changed") showContext(m.params);
	else if (m.method === "ui/notifications/tool-cancelled") fallback("Request cancelled.");
	else if (m.method === "ui/notifications/tool-result" && canCall) {
		const q = initiating;
		const result = m.params?.structuredContent;
		reset();
		if (
			m.params?.isError ||
			result?.status !== "ok" ||
			q === null ||
			!opaque(result.version) ||
			(q?.version !== undefined && q.version !== result.version)
		) {
			fallback("Refresh to check your current access.");
			return;
		}
		// Only carry the snapshot version into a fresh authorized read. The host
		// may omit tool input, or send a list input without its result version.
		state = q?.state ?? "ready";
		ask({ ...(q ?? { action: "list", state }), version: result.version });
	} else if (m.method === "ui/notifications/tool-input" && canCall) {
		reset();
		initiating = initialRead(m.params?.arguments);
		armExpiry();
	} else if (pending && m.id === pending.id && !m.method) response(m);
});
if (window.parent !== window) {
	deadline = window.setTimeout(() => fallback("This chat supports the text view."), 8000);
	send({
		id: 0,
		method: "ui/initialize",
		params: {
			appInfo: { name: "Pharaoh Handoff", version: "1.0.0" },
			appCapabilities: { availableDisplayModes: ["inline"] },
			protocolVersion: protocol,
		},
	});
	new ResizeObserver(() => {
		if (ready) size();
	}).observe(document.body);
} else fallback("Open Handoff in a coding chat.");
