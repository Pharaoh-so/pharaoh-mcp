/** In-process MCP protocol tests with made-up accounts, checkout and saved tasks. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
	CallToolResultSchema,
	ElicitRequestSchema,
	ListRootsRequestSchema,
	type Tool,
	ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveHandoff } from "../project-memory/handoff-store.mjs";
import {
	type HandoffTaskRequest,
	NO_BRANCH,
	REBASING,
	runHandoffTasks,
} from "../runtime/handoff-tasks.mjs";
import type { Backend } from "../src/backend.js";
import type { Credentials } from "../src/credentials.js";
import type { PickerQuery } from "../src/handoff-controller.js";
import type { HandoffHost } from "../src/handoff-tools.js";
import { ProxyServer } from "../src/proxy-server.js";

const fake = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../src/credentials.js", async (original) => ({
	...(await original<typeof import("../src/credentials.js")>()),
	readCredentials: fake.read,
}));
vi.mock("../src/design-evaluate.js", async (original) => ({
	...(await original<typeof import("../src/design-evaluate.js")>()),
	localDesignCheckout() {
		throw Error("No design fixture");
	},
}));
vi.mock("../project-memory/setup.mjs", async (original) => ({
	...(await original<typeof import("../project-memory/setup.mjs")>()),
	ensureMemoryHooks: () => [],
}));

const uri = "ui://pharaoh/handoff/v1.html";
const type = "text/html;profile=mcp-app";
const version = "v".repeat(32);
const pin = (i: number) => String(i).padStart(32, "p");
const tasks = Array.from({ length: 10 }, (_, i) => ({
	pin: pin(i),
	taskId: String(i).padStart(32, "t"),
	state: "ready" as const,
	pinned: false,
	updatedAt: 1_770_000_000_000,
	blockedBy: [] as string[],
	title: `Fictional run ${i === 4 ? 1 : i}`,
	...(i === 1 || i === 2 ? { parentId: String(0).padStart(32, "t") } : {}),
}));
const snapshot = {
	status: "ok" as const,
	version,
	counts: { ready: 10, later: 0, archived: 0, finished: 0 },
	canOpen: true,
	tasks,
};
const saved = (id: string): Credentials => ({
	version: 2,
	access_token: `fixture-${id}`,
	refresh_token: `fixture-refresh-${id}`,
	expires_at: new Date(Date.now() + 60_000).toISOString(),
	refresh_expires_at: new Date(Date.now() + 120_000).toISOString(),
	expires_in: 60,
	sse_url: "https://mcp.pharaoh.so/sse",
	github_login: null,
	tenant_name: null,
	repos: [],
});
const a = saved("a");
const b = saved("b");
const read = "pharaoh_handoff",
	write = "pharaoh_handoff_manage";
const selected = {
	action: "select",
	version,
	pins: [pin(1), pin(4), pin(7)],
} satisfies PickerQuery;
const forwarded = vi.fn(async () => ({ content: [] }));
function backend(account: Credentials | null): Backend {
	const schema: Tool["inputSchema"] = { type: "object" };
	return {
		name: account ? "sse" : "auth-required",
		matchesCredentials: (c) => account?.access_token === c.access_token,
		listTools: async () =>
			[read, write, `${read}_other`, "refresh_repo"].map((name) => ({ name, inputSchema: schema })),
		callTool: forwarded,
	};
}
const close: Array<() => Promise<void>> = [];
beforeEach(() => {
	fake.read.mockReturnValue(a);
	forwarded.mockClear();
});
afterEach(async () => {
	for (const fn of close.splice(0)) await fn();
});

async function harness({
	ui = true,
	form = false as boolean | "legacy" | "url",
	registered = true,
	auth = true,
	roots = true,
	notify = true,
	clientName = "codex",
	local = false,
	negotiate = false,
	threadHost = false,
	lease = false,
} = {}) {
	const run = vi.fn(
		async (_req: HandoffTaskRequest, _current: () => boolean): Promise<Record<string, unknown>> =>
			snapshot,
	);
	const bind = vi.fn((client: string, roots?: readonly string[]) =>
		client === "codex" && (`${roots}` === "file:///work" || (!roots && (local || threadHost)))
			? { root: "/work", current: () => true, run, requiresThread: !roots && (local || threadHost) }
			: undefined,
	);
	const host: HandoffHost = { bind: bind as HandoffHost["bind"] };
	const initial = backend(auth ? a : null);
	if (negotiate) initial.withClientCapabilities = () => backend(a);
	const proxy = new ProxyServer(
		initial,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		registered ? host : undefined,
		auth ? a : undefined,
	);
	const [front, back] = InMemoryTransport.createLinkedPair();
	const client = new Client(
		{ name: clientName, version: "1.0" },
		{
			capabilities: {
				...(ui ? { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [type] } } } : {}),
				...(lease ? { extensions: { "codex/connection-lease": {} } } : {}),
				...(form
					? { elicitation: form === "legacy" ? {} : form === "url" ? { url: {} } : { form: {} } }
					: {}),
				...(roots ? { roots: notify ? { listChanged: true } : {} } : {}),
			},
		},
	);
	const list = vi.fn(async () => ({ roots: [{ uri: "file:///work" }] }));
	const elicit = vi.fn(async () => ({ action: "accept" as const, content: { confirm: true } }));
	if (roots) client.setRequestHandler(ListRootsRequestSchema, list);
	if (form) client.setRequestHandler(ElicitRequestSchema, elicit);
	await proxy.startWithTransport(back);
	await client.connect(front);
	close.push(async () => {
		await client.close();
		await proxy.stop();
	});
	async function call(
		q: Record<string, unknown> = { action: "list" },
		name = read,
		_meta?: { threadId: string },
	) {
		const result = await client.callTool({ name, arguments: { handoff: q }, _meta });
		return CallToolResultSchema.parse(result);
	}
	return { client, proxy, call, run, bind, list, elicit, initial };
}

it("reserves Handoff before authentication, discovery, direct calls and hosted replay", async () => {
	const { client, call, run } = await harness({ auth: false });
	expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["refresh_repo"]);
	for (const name of [read, write, `${read}_other`, "refresh_repo"])
		expect((await call(selected, name)).isError).toBe(true);
	expect(run).not.toHaveBeenCalled();
	expect(forwarded).not.toHaveBeenCalled();
	await client.callTool({ name: "refresh_repo", arguments: { action: "refresh_repo" } });
	expect(forwarded).toHaveBeenCalledTimes(1);
});

it("composes Trace and Handoff resources only for a supported installation and rejects lookalikes", async () => {
	const { client, run } = await harness();
	const tools = (await client.listTools()).tools;
	expect(tools.map((t) => t.name)).toEqual(["refresh_repo", read, write]);
	expect(tools.find((t) => t.name === read)?._meta).toMatchObject({ ui: { resourceUri: uri } });
	expect((await client.listResources()).resources.map((r) => r.uri)).toEqual([
		"ui://pharaoh/trace/v1.1.html",
		uri,
	]);
	const shell = await client.readResource({ uri });
	expect(shell.contents[0]).toMatchObject({
		uri,
		mimeType: type,
		text: readFileSync(join(import.meta.dirname, "../handoff-app.html"), "utf8"),
		_meta: { ui: { csp: { resourceDomains: [], connectDomains: [] } } },
	});
	for (const input of [`${uri}?pin=private`, `${uri}#private`, "file:///work"])
		await expect(client.readResource({ uri: input })).rejects.toThrow();
	expect(run).not.toHaveBeenCalled();
	expect(forwarded).not.toHaveBeenCalled();
});

it("gives text hosts the same ten tasks and exact continuation commands for all, a branch and 2, 5 and 8", async () => {
	const { client, call, run } = await harness({ ui: false });
	expect((await client.listTools()).tools.find((t) => t.name === read)?._meta).toBeUndefined();
	expect((await client.listResources()).resources).toHaveLength(1);
	const result = await call();
	expect(result.structuredContent).toMatchObject({ counts: snapshot.counts, tasks });
	for (const { pin } of tasks) expect(JSON.stringify(result.content)).toContain(pin);
	for (const subset of [tasks, tasks.slice(0, 3), [tasks[1], tasks[4], tasks[7]]]) {
		const chosen = subset.map((t) => ({ ...t, command: `Pharaoh handoff resume ${t.pin}` }));
		run.mockResolvedValueOnce({ ...snapshot, tasks: chosen });
		const req = { action: "select", version, pins: subset.map((t) => t.pin) };
		const r = await call(req);
		expect(r.structuredContent?.tasks).toEqual(chosen);
		const text = JSON.stringify(r.content);
		for (const { command } of chosen) expect(text).toContain(command);
		for (const client of ["codex", "claude-code"])
			expect(text).toContain(
				`Pharaoh handoff manager prepare ${client} ${version} ${req.pins.join(" ")}`,
			);
		expect(text).toContain("separate start command");
		expect(text).not.toMatch(/manager (start|dispatch) /);
		expect(run.mock.calls.at(-1)?.[0]).toEqual(req);
		// With no branch, manager commands are refused, so none is suggested.
		run.mockResolvedValueOnce({ ...snapshot, tasks: chosen, noBranch: true });
		const detached = await call(req);
		expect(detached.structuredContent).toMatchObject({ noBranch: true, tasks: chosen });
		const plain = JSON.stringify(detached.content);
		for (const { command } of chosen) expect(plain).toContain(command);
		expect(plain).not.toMatch(/handoff manager|Choose one client/);
	}
	expect(forwarded).not.toHaveBeenCalled();
});

it("rejects stale or mismatched selections before showing any command", async () => {
	const { run, call } = await harness();
	const picked = [1, 4, 7].map((i) => ({
		...tasks[i],
		command: `Pharaoh handoff resume ${pin(i)}`,
	}));
	for (const change of [
		{ version: pin(9) },
		{ tasks: picked.slice().reverse() },
		{ tasks: picked.map((t) => ({ ...t, taskId: picked[0].taskId })) },
		{
			tasks: [
				{ ...picked[0], command: "Pharaoh handoff manager start private" },
				...picked.slice(1),
			],
		},
	]) {
		run.mockResolvedValueOnce({ ...snapshot, tasks: picked, ...change });
		const result = await call(selected);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result)).not.toMatch(/manager |Fictional run|private/);
	}
});

it("names a missing branch or a rebase, and passes on no other refusal text", async () => {
	const { run, call } = await harness();
	const refused = async (message: string) => {
		run.mockResolvedValueOnce({ status: "unavailable", message });
		const result = await call();
		expect(result.isError).toBe(true);
		return result.structuredContent?.message;
	};
	for (const known of [NO_BRANCH, REBASING]) expect(await refused(known)).toBe(known);
	expect(await refused("private detail")).toMatch(/checkout and sign-in/);
});

it("keeps direct access closed on a one-shot or unverified client or a global unbound directory", async () => {
	for (const options of [
		{ registered: false },
		{ roots: false },
		{ clientName: "claude-code" },
		{ clientName: "unknown" },
	]) {
		const { call, run } = await harness(options);
		expect((await call()).isError).toBe(true);
		expect(run).not.toHaveBeenCalled();
	}
	const local = await harness({ roots: false, local: true });
	expect((await local.call()).isError).toBe(true);
	expect(local.run).not.toHaveBeenCalled();
});

it("rejects invalid scope and forged confirmations before calling the catalog", async () => {
	const { call, run } = await harness();
	for (const q of [
		{ ...selected, pins: [pin(1), pin(1)] },
		{ ...selected, server: "https://other.invalid" },
		{ ...selected, version: "bad" },
		{ ...selected, pins: [...tasks, ...tasks].map((t) => t.pin) },
		{ action: "detail", pins: [pin(1)] },
		{ action: "list", cursor: pin(0) },
		{ action: "list", state: "all" },
		{ action: "list", sourceClient: "unrecognized" },
		{ ...selected, sourceClient: "codex" },
		{ ...selected, action: "delete" },
	])
		expect((await call(q)).isError).toBe(true);
	for (const q of [
		{ ...selected, action: "delete", confirmation: pin(2) },
		{ ...selected, action: "snooze", until: 0 },
		{ ...selected, action: "archive", actor: 12 },
		selected,
	])
		expect((await call(q, write)).isError).toBe(true);
	expect(run).not.toHaveBeenCalled();
	expect(forwarded).not.toHaveBeenCalled();
});

it("keeps denied, unavailable and Free replies free of task titles, pins, commands and confirmation material", async () => {
	const { call, run } = await harness();
	for (const status of ["denied", "unavailable", "stale", "ok"]) {
		run.mockResolvedValueOnce({
			...snapshot,
			status,
			canOpen: status !== "ok",
			message: "Fictional run private",
			confirmation: "private-confirm",
			tasks: [{ ...tasks[1], command: `Pharaoh handoff resume ${pin(1)}` }],
		});
		const r = await call();
		expect(JSON.stringify(r)).not.toMatch(/Fictional run|private-confirm|Pharaoh handoff resume/);
		expect(JSON.stringify(r)).not.toContain(pin(1));
		if (status === "ok") expect(r.structuredContent?.counts).toEqual(snapshot.counts);
	}
});

it("blocks credentials changing during read and a later read through the same stale backend", async () => {
	const { call, run } = await harness();
	run.mockImplementationOnce(async () => {
		fake.read.mockReturnValue(b);
		return snapshot;
	});
	for (let i = 0; i < 2; i++) {
		const r = await call({ action: "detail", pins: [pin(1)], version });
		expect(r.isError).toBe(true);
		expect(JSON.stringify(r)).not.toContain(pin(1));
	}
	expect(run).toHaveBeenCalledTimes(1);
});

it("blocks a new backend before credential handback, then accepts the matching account", async () => {
	const { call, proxy, run } = await harness();
	await proxy.setBackend(backend(b));
	expect((await call()).isError).toBe(true);
	expect(run).not.toHaveBeenCalled();
	fake.read.mockReturnValue(b);
	await proxy.setMemoryCredentials(b);
	expect((await call()).structuredContent?.tasks).toEqual(tasks);
	await proxy.setBackend(backend(null));
	expect((await call()).isError).toBe(true);
	expect((await call(selected, write)).isError).toBe(true);
	expect(run).toHaveBeenCalledTimes(1);
});

it("invalidates a late root answer and a pending edit before the write", async () => {
	const { call, client, proxy, list, run } = await harness();
	list.mockImplementationOnce(async () => {
		await client.sendRootsListChanged();
		return { roots: [{ uri: "file:///work" }] };
	});
	expect((await call()).isError).toBe(true);
	expect(run).not.toHaveBeenCalled();
	const saved: string[] = [];
	run.mockImplementationOnce(async (_q, current) => {
		await proxy.setBackend(backend(null));
		if (current()) saved.push("saved");
		return snapshot;
	});
	expect((await call({ ...selected, action: "archive" }, write)).isError).toBe(true);
	expect(saved).toEqual([]);
});

it("denies roots without notifications before a silent checkout change could race access", async () => {
	const { call, run, list, client } = await harness({ notify: false });
	const writes: string[] = [];
	run.mockImplementation(async (_q, current) => {
		list.mockResolvedValue({ roots: [{ uri: "file:///other" }] });
		if (current()) writes.push("changed");
		return snapshot;
	});
	expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(read);
	expect((await call()).isError).toBe(true);
	expect((await call({ ...selected, action: "archive" }, write)).isError).toBe(true);
	expect(run).not.toHaveBeenCalled();
	expect(writes).toHaveLength(0);
});

it.each([
	false,
	true,
	"legacy",
	"url",
] as const)("confirms only with negotiated forms (%s) and gives Free the correct shortcuts", async (form) => {
	const { run, call, elicit } = await harness({ form });
	const preview = {
		status: "confirm",
		canOpen: false,
		version,
		counts: snapshot.counts,
		confirmation: "c".repeat(32),
	};
	for (const choice of [{ purge: true }, { pins: [pin(1)] }]) {
		run.mockResolvedValueOnce(preview);
		const response = await call({ action: "delete", version, ...choice }, write);
		expect(JSON.stringify(response)).not.toContain(preview.confirmation);
		if (form === true || form === "legacy") {
			expect(run.mock.calls.at(-1)?.[0].confirmation).toBe(preview.confirmation);
			const answer = JSON.stringify(elicit.mock.calls.at(-1));
			expect(answer).toContain(choice.purge ? "all 10" : pin(1));
			expect(answer).not.toContain("Fictional");
		} else {
			expect(response.structuredContent?.message).toContain(choice.purge ? "Press p" : "Press d");
			expect(response.structuredContent?.message).not.toContain("Space");
			expect(elicit).not.toHaveBeenCalled();
		}
	}
});

it("requires a separate user decision, keeps the challenge private and rechecks the scoped selection", async () => {
	const q = { ...selected, action: "delete" };
	const challenge = {
		...snapshot,
		status: "confirm",
		confirmation: "c".repeat(32),
		tasks: [tasks[1], tasks[4], tasks[7]],
	};
	const text = await harness();
	text.run.mockResolvedValueOnce(challenge);
	const fallback = await text.call(q, write);
	expect(JSON.stringify(fallback)).toContain("pharaoh-mcp handoff tasks");
	expect(fallback.structuredContent?.message).toContain(
		'node "$HOME/.pharaoh/runtimes/mcp/launcher-v1.mjs" handoff tasks',
	);
	expect(JSON.stringify(fallback)).not.toContain(challenge.confirmation);
	expect(text.run).toHaveBeenCalledTimes(1);
	const gated = await harness({ form: true });
	gated.run.mockResolvedValueOnce(challenge);
	const r = await gated.call(q, write);
	expect(gated.elicit).toHaveBeenCalledTimes(1);
	expect(gated.run.mock.calls[1][0]).toEqual({ ...q, confirmation: challenge.confirmation });
	expect(JSON.stringify(r)).not.toContain(challenge.confirmation);
	gated.run.mockResolvedValueOnce(challenge);
	gated.elicit.mockImplementationOnce(async () => {
		await gated.client.sendRootsListChanged();
		return { action: "accept", content: { confirm: true } };
	});
	expect((await gated.call(q, write)).isError).toBe(true);
	expect(gated.run).toHaveBeenCalledTimes(3);
});

it("re-advertises the private tools once sign-in is adopted and preserves an optional UI negotiation", async () => {
	const { client, proxy } = await harness({ auth: false });
	let notices = 0;
	client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
		notices++;
	});
	await proxy.setBackend(backend(a));
	expect((await client.listTools()).tools.map((t) => t.name)).not.toContain(read);
	const before = notices;
	await proxy.setMemoryCredentials(a);
	expect(notices).toBeGreaterThan(before);
	expect((await client.listTools()).tools.map((t) => t.name)).toContain(read);
	const ui = await harness({ negotiate: true });
	await ui.client.listTools();
	expect(ui.proxy.getBackend()).not.toBe(ui.initial);
	expect((await ui.call()).structuredContent?.tasks).toEqual(tasks);
});

it("shows no private data after a backend swap during detail and refuses an obsolete root on delete", async () => {
	const { call, run, proxy } = await harness();
	run.mockImplementationOnce(async () => {
		await proxy.setBackend(backend(b));
		return snapshot;
	});
	const old = await call({ action: "detail", version, pins: [pin(0)] });
	expect(old.isError).toBe(true);
	expect(JSON.stringify(old)).not.toContain("Fictional run");
	const app = await harness({ form: true });
	app.run.mockResolvedValueOnce({
		...snapshot,
		status: "confirm",
		tasks: [tasks[0]],
		confirmation: "q".repeat(32),
	});
	app.elicit.mockImplementationOnce(async () => {
		app.list.mockResolvedValueOnce({ roots: [{ uri: "file:///other" }] });
		return { action: "accept", content: { confirm: true } };
	});
	expect((await app.call({ action: "delete", pins: [pin(0)], version }, write)).isError).toBe(true);
	expect(app.run).toHaveBeenCalledTimes(1);
});

it("routes real catalog pins identically in text and UI, refuses stale Git and deletes only confirmed work", async () => {
	const home = mkdtempSync(join(tmpdir(), "fictional-chat-work-"));
	close.push(async () => {
		rmSync(home, { recursive: true, force: true });
	});
	const scope = {
		localInstallation: "a".repeat(64),
		tenantId: "fixture",
		installationId: 17,
		githubRepoId: 44,
		repoAccessEpoch: 1,
		actorId: 67,
		repo: "made-up/checkout",
		branch: "catalog",
		checkout: "fictional",
	};
	const pins = tasks.map((task, i) => {
		const ref = String(i).padStart(64, "b");
		const saved = saveHandoff(
			scope,
			{
				sourceClient: "claude-code",
				sessionRef: ref,
				cursor: 0,
				eventId: ref,
				links: { logicalId: task.taskId, parentId: task.parentId },
				checkpoint: {
					objective: "PRIVATE_NOTE",
					observedChanges: [{ path: `src/sample-${i}.ts`, change: "modified" }],
				},
			},
			{ home },
		);
		if (saved.status !== "saved") throw Error("Fixture save failed");
		return saved.pin;
	});
	let head = "a".repeat(40),
		canOpen = true;
	const app = await harness({ form: true }),
		text = await harness({ ui: false });
	for (const h of [app, text])
		h.run.mockImplementation(async (request, current) => ({
			...(await runHandoffTasks(request, {
				current,
				access: async () => ({
					home,
					taskScope: scope,
					generation: "fixture",
					head,
					canOpen,
					current,
					confirm: async () => true,
					reconcile: async () => true,
					withConsent: <T>(fn: () => T) => fn(),
				}),
			})),
		}));
	const file = join(
		home,
		".pharaoh",
		"project-memory-client",
		"handoff-v1",
		`${scope.localInstallation}.json`,
	);
	const prior = readFileSync(file);
	const listed = await app.call();
	const version = listed.structuredContent?.version;
	expect(JSON.stringify(listed)).not.toContain("PRIVATE_NOTE");
	expect((await text.call()).structuredContent).toEqual(listed.structuredContent);
	const detail = await app.call({ action: "detail", branch: pins[0], version });
	expect(detail.structuredContent?.tasks).toHaveLength(3);
	for (const chosen of [pins, pins.slice(0, 3), [pins[1], pins[4], pins[7]]]) {
		const q = { action: "select", version, pins: chosen };
		const result = await app.call(q);
		expect((await text.call(q)).structuredContent).toEqual(result.structuredContent);
		for (const pin of chosen)
			expect(JSON.stringify(result.content)).toContain(`Pharaoh handoff resume ${pin}`);
	}
	head = "b".repeat(40);
	expect((await app.call({ action: "select", version, pins })).structuredContent?.status).toBe(
		"stale",
	);
	head = "a".repeat(40);
	expect(readFileSync(file)).toEqual(prior);
	const remove = { action: "delete", pins: [pins[4]], version };
	app.elicit.mockResolvedValueOnce({ action: "accept", content: { confirm: false } });
	expect((await app.call(remove, write)).isError).toBe(true);
	expect(readFileSync(file)).toEqual(prior);
	expect((await app.call(remove, write)).structuredContent?.counts).toMatchObject({ ready: 9 });
	expect((await app.call(remove, write)).isError).toBe(true);
	const after = JSON.stringify((await app.call()).structuredContent);
	for (const [i, pin] of pins.entries()) expect(after.includes(pin)).toBe(i !== 4);
	canOpen = false;
	const counts = await app.call();
	expect(counts.structuredContent?.counts).toMatchObject({ ready: 9 });
	expect(JSON.stringify(counts)).not.toMatch(/sample-|PRIVATE_NOTE/);
	const freeVersion = counts.structuredContent?.version;
	for (const action of ["select", "detail"]) {
		const free = await app.call({ action, pins: [pins[1]], version: freeVersion });
		expect(free.isError).toBe(true);
		expect(JSON.stringify(free)).not.toContain(pins[1]);
	}
	const one = await app.call({ action: "delete", pins: [pins[1]], version: freeVersion }, write);
	expect(one.structuredContent?.counts).toMatchObject({ ready: 8 });
	expect(JSON.stringify(one)).not.toContain(pins[1]);
	const purged = await app.call(
		{ action: "delete", purge: true, version: one.structuredContent?.version },
		write,
	);
	expect(purged.structuredContent?.counts).toMatchObject({ ready: 0 });
	expect(JSON.stringify(purged)).not.toContain(pins[1]);
	expect(forwarded).not.toHaveBeenCalled();
});

it.each([
	false,
	true,
])("requires a lease and a single thread on rootless Codex, local=%s", async (local) => {
	const inventory = await harness({
		ui: false,
		local,
		threadHost: !local,
		roots: false,
		clientName: "codex-mcp-client",
	});
	expect((await inventory.client.listTools()).tools.map((t) => t.name)).not.toContain(read);
	expect((await inventory.call()).isError).toBe(true);
	const thread = await harness({
		ui: false,
		local,
		threadHost: !local,
		roots: false,
		lease: true,
		clientName: "codex-mcp-client",
	});
	expect((await thread.client.listTools()).tools.map((t) => t.name)).toContain(read);
	const ask = (threadId: string) => thread.call({ action: "list" }, read, { threadId });
	const first = "22222222-4444-7777-8888-aaaaaaaaaaaa";
	expect((await thread.call()).isError).toBe(true);
	expect((await ask("malformed")).isError).toBe(true);
	expect(thread.run).not.toHaveBeenCalled();
	const list = await ask(first);
	expect(list.structuredContent?.tasks).toEqual(tasks);
	expect(JSON.stringify(list.content)).toContain("1. ");
	expect(JSON.stringify(list.content)).not.toContain(first);
	expect((await ask(first)).isError).not.toBe(true);
	expect((await ask("88888888-4444-7777-8888-aaaaaaaaaaaa")).isError).toBe(true);
	expect((await ask(first)).isError).toBe(true);
	expect(thread.run).toHaveBeenCalledTimes(2);
});

it("keeps numbered text and structured order aligned when children saved more recently", async () => {
	const { call, run } = await harness();
	const parent = { ...tasks[0], logicalId: "l".repeat(32) };
	const child = { ...tasks[1], parentId: parent.logicalId };
	const other = tasks[7];
	run.mockResolvedValueOnce({ ...snapshot, tasks: [child, other, parent] });
	const result = await call();
	expect(result.structuredContent?.tasks).toEqual([other, parent, child]);
	expect(result.content).toMatchObject([
		{ text: expect.stringContaining('  3. "Fictional run 1"') },
	]);
});

it("invalidates a pending action when its client closes the connection", async () => {
	const { client, call, run } = await harness();
	const observed: boolean[] = [];
	const { promise: checked, resolve: completed } = Promise.withResolvers<void>();
	run.mockImplementationOnce(async (_request, current) => {
		await client.close();
		observed.push(current());
		completed();
		return snapshot;
	});
	const request = call({ ...selected, action: "archive" }, write).catch(() => undefined);
	await checked;
	await request;
	expect(observed).toEqual([false]);
});

it.each([
	true,
	false,
])("keeps provider scoped discovery private across MCP pages (App %s)", async (ui) => {
	const { client, call, run } = await harness({ ui });
	const tools = (await client.listTools()).tools;
	const field = "properties.handoff.properties.sourceClient";
	expect(tools.find((t) => t.name === read)?.inputSchema).toHaveProperty(
		field,
		expect.objectContaining({ enum: ["claude-code", "codex"] }),
	);
	expect(tools.find((t) => t.name === write)?.inputSchema).not.toHaveProperty(field);
	const request = { action: "list", sourceClient: "claude-code", state: "archived" };
	const cursor = pin(33);
	run.mockResolvedValueOnce({
		...snapshot,
		nextCursor: cursor,
		tasks: [{ ...tasks[0], state: "archived", sourceClient: "claude-code" }],
	});
	const response = await call(request);
	if (ui) expect(response.structuredContent).toBeUndefined();
	else
		expect(response.structuredContent).toMatchObject({
			sourceClient: "claude-code",
			nextCursor: cursor,
		});
	expect(JSON.stringify(response.content)).toContain(tasks[0].pin);
	expect(JSON.stringify(response.content)).toContain("sourceClient claude-code");
	const next = { ...request, cursor, version };
	run.mockResolvedValueOnce({
		...snapshot,
		tasks: [{ ...tasks[1], state: "archived", sourceClient: "codex" }],
	});
	const mismatched = await call(next);
	expect(run.mock.calls.at(-1)?.[0]).toEqual(next);
	expect(mismatched.isError).toBe(true);
	expect(JSON.stringify(mismatched)).not.toContain(tasks[1].pin);
	expect(forwarded).not.toHaveBeenCalled();
});

it("defaults to Ready in text as well as chat and allows explicit history", async () => {
	const { call, run } = await harness({ ui: false });
	await call();
	expect(run.mock.calls.at(-1)?.[0]).toEqual({ action: "list", state: "ready" });
	await call({ action: "list", state: "archived" });
	expect(run.mock.calls.at(-1)?.[0]).toEqual({ action: "list", state: "archived" });
});

it("exposes only live receipts as verified and keeps private operation IDs out of chat", async () => {
	const { run, call } = await harness();
	const stages = [
		"local_commit",
		"merged",
		"published",
		"live_verified",
		"legacy",
		"absent",
		"unexpected",
	];
	for (const stage of stages) {
		const result =
			stage === "absent"
				? undefined
				: {
						summary: "Fictional finding",
						reference: "fixture",
						operationId: "private-id",
						...(stage === "legacy" ? {} : { stage }),
					};
		run.mockResolvedValueOnce({ ...snapshot, tasks: [{ ...tasks[4], state: "finished", result }] });
		const response = await call({ action: "list", state: "finished" });
		const text = JSON.stringify(response.content);
		expect(text).toContain(stage === "live_verified" ? "Verified live" : "Awaiting verification");
		expect(JSON.stringify(response)).not.toMatch(
			/operationId|private-id|unexpected|Pharaoh handoff resume/,
		);
		expect(response.structuredContent?.tasks).toMatchObject([
			{
				state: "finished",
				...(result
					? {
							result: {
								summary: result.summary,
								reference: result.reference,
								...(["legacy", "unexpected"].includes(stage) ? {} : { stage }),
							},
						}
					: {}),
			},
		]);
	}
});
