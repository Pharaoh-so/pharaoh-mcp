import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	closeHandoffTask,
	committedHandoffEdit,
	continueHandoff,
	handoffManifest,
	openHandoff,
	recordHandoffResultReceipt,
	reserveHandoffEdit,
	retireHandoff,
	saveHandoff,
} from "../project-memory/handoff-store.mjs";
import { type HandoffTaskRequest, runHandoffTasks } from "../runtime/handoff-tasks.mjs";

const scope = {
	localInstallation: "a".repeat(64),
	tenantId: "fixture",
	installationId: 17,
	githubRepoId: 44,
	repoAccessEpoch: 1,
	actorId: 67,
	repo: "made-up/fixture",
	branch: "catalog",
	checkout: "made-up",
};
let home: string;
const day = 86400000;
const id = (i: number) => String(i).padStart(32, "_");
const ref = (i: number) => String(i).padStart(64, "b");
const current = () => true;
const reconcile = vi.fn(async () => true);
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "catalog-fixture-"));
	vi.useFakeTimers({ toFake: ["Date"] });
	reconcile.mockClear();
});
afterEach(() => {
	vi.useRealTimers();
	rmSync(home, { recursive: true, force: true });
});
function saved(n: number, links?: { logicalId?: string; parentId?: string; blockedBy?: string[] }) {
	const task = saveHandoff(
		scope,
		{
			sessionRef: ref(n),
			cursor: 0,
			eventId: ref(n),
			sourceClient: "claude-code",
			links,
			checkpoint: {
				objective: "PRIVATE_SENTINEL",
				observedChanges: [{ path: "src/parcel-" + n + ".ts", change: "modified" }],
			},
		},
		{ home },
	);
	if (task.status !== "saved") throw new Error("Expected save, got " + task.status);
	return task;
}
const run = (request: HandoffTaskRequest, options = {}) =>
	runHandoffTasks(request, {
		access: async () => ({
			home,
			taskScope: scope,
			generation: "generation",
			head: "a".repeat(40),
			canOpen: true,
			current,
			confirm: async () => true,
			reconcile,
			withConsent: <T>(action: () => T) => action(),
			...options,
		}),
	});
const catalog = () =>
	readFileSync(
		join(
			home,
			".pharaoh",
			"project-memory-client",
			"handoff-v1",
			scope.localInstallation + ".json",
		),
		"utf8",
	);

it("prepares exactly the requested commands and preserves every writer and head", async () => {
	const rows = Array.from({ length: 10 }, (_, i) => saved(i + 1));
	const before = catalog();
	const result = await run({ action: "list" });
	expect(result.status).toBe("ok");
	expect(before).not.toMatch(/parcel-|PRIVATE_SENTINEL|claude-code/);
	expect(JSON.stringify(result)).not.toContain("PRIVATE_SENTINEL");
	const pins = [2, 5, 8].map(
		(n) => result.tasks?.find((t) => t.title.includes("parcel-" + n + ".ts"))?.pin ?? "missing",
	);
	expect(pins).toEqual([rows[1].pin, rows[4].pin, rows[7].pin]);
	expect(
		(await run({ action: "select", version: result.version, pins })).tasks?.map((t) => t.command),
	).toEqual(pins.map((p) => "Pharaoh handoff resume " + p));
	expect(catalog()).toBe(before);
	expect(
		(await run({ action: "select", version: result.version, pins }, { head: "c".repeat(40) }))
			.status,
	).toBe("stale");
	expect(
		(await run({ action: "list" }, { taskScope: { ...scope, actorId: 68 } })).counts?.ready,
	).toBe(0);
});
it("projects age without writing, protects dependencies, and retains scope-local exact branches", async () => {
	const root = saved(1, { logicalId: id(1), blockedBy: [id(3)] });
	const child = saved(2, { logicalId: id(2), parentId: id(1) });
	saved(3, { logicalId: id(3) });
	const pinned = saved(4);
	const pin = await run({
		action: "pin",
		pins: [pinned.pin],
		version: (await run({ action: "list" })).version,
	});
	expect(pin.status).toBe("ok");
	const before = catalog();
	const manifest = handoffManifest(scope, { home });
	vi.setSystemTime(Date.now() + 15 * day);
	const page = await run({ action: "list" });
	expect(page.counts).toMatchObject({ ready: 3, archived: 1 });
	expect(catalog()).toBe(before);
	expect(handoffManifest(scope, { home })).toEqual(manifest);
	expect(openHandoff(scope, { home, pin: child.pin }).status).toBe("retired");
	expect(
		(await run({ action: "detail", version: page.version, branch: root.pin })).tasks
			?.map((t) => t.pin)
			.sort(),
	).toEqual([root.pin, child.pin].sort());
	expect(
		(await run({ action: "select", version: page.version, pins: [root.pin] })).tasks?.[0].reason,
	).toBeTruthy();
	saved(5);
	expect(handoffManifest(scope, { home })?.taskIds).not.toContain(child.taskId);
	expect(
		(
			await run({
				action: "restore",
				pins: [child.pin],
				version: (await run({ action: "list" })).version,
			})
		).status,
	).toBe("ok");
	expect(openHandoff(scope, { home, pin: child.pin }).status).toBe("available");
});

it("retains receipts separately, erases on confirmed deletion, and refuses delayed proof", async () => {
	const task = saved(1);
	const writer = continueHandoff(scope, { pin: task.pin, sessionRef: ref(2) }, { home });
	if (writer.status !== "continued") throw new Error("missing writer");
	const close = { taskId: task.taskId, pin: task.pin, writerRef: writer.writerRef };
	const receipt = closeHandoffTask(scope, close, { home });
	if (receipt.status !== "finished") throw new Error("missing closure");
	expect(closeHandoffTask(scope, close, { home })).toEqual(receipt);
	expect((await run({ action: "list" })).tasks?.[0].result).toBeUndefined();
	const proof = {
		taskId: task.taskId,
		closureId: receipt.closureId,
		result: { summary: "Made-up result", reference: "example/1" },
	};
	for (let i = 0; i < 2; i++)
		expect(recordHandoffResultReceipt(scope, proof, { home }).status).toBe("recorded");
	expect(
		recordHandoffResultReceipt(scope, { ...proof, result: { summary: "Other" } }, { home }).status,
	).toBe("stale");
	expect(catalog()).not.toContain("Made-up result");
	expect((await run({ action: "list" })).tasks?.[0].result).toEqual(proof.result);
	const access = { canOpen: false };
	const page = await run({ action: "list" }, access);
	expect(page.tasks).toBeUndefined();
	expect(page.counts?.finished).toBe(1);
	const request = { action: "delete" as const, pins: [task.pin], version: page.version };
	const preview = await run(request, access);
	expect(preview.status).toBe("confirm");
	const remove = { ...request, confirmation: preview.confirmation };
	expect((await run(remove, { ...access, generation: "second" })).status).toBe("stale");
	expect((await run(remove, access)).status).toBe("ok");
	expect(recordHandoffResultReceipt(scope, proof, { home }).status).toBe("stale");
	expect(catalog()).not.toMatch(/"meta"|"result"|"sealed"/);
});
it("checks expiration and stale transitions before any mutation or publication", async () => {
	const task = saved(1);
	const page = await run({ action: "list" });
	const request = { action: "delete" as const, purge: true as const, version: page.version };
	const preview = await run(request);
	const before = catalog();
	vi.setSystemTime(Date.now() + 10 * 60_000);
	reconcile.mockClear();
	expect((await run({ ...request, confirmation: preview.confirmation })).status).toBe("stale");
	expect(catalog()).toBe(before);
	expect(reconcile).not.toHaveBeenCalled();
	expect(
		(
			await run({
				action: "snooze",
				pins: [task.pin],
				version: page.version,
				until: Date.now() + day,
			})
		).status,
	).toBe("ok");
	expect((await run({ action: "select", pins: [task.pin], version: page.version })).status).toBe(
		"stale",
	);
	vi.setSystemTime(Date.now() + day);
	expect((await run({ action: "list" })).counts?.ready).toBe(1);
});

it("fences older clients only at durable migration and preserves both scopes", async () => {
	const other = { ...scope, branch: "sibling" };
	const a = saved(1);
	const b = saveHandoff(
		other,
		{ sessionRef: ref(2), cursor: 0, checkpoint: { madeUp: "other" } },
		{ home },
	);
	if (b.status !== "saved") throw new Error("Expected sibling save.");
	const oldReader = (version: number) => {
		const state = JSON.parse(catalog());
		if (state.version > version) throw new Error("Unsupported catalog");
		return state;
	};
	const old = oldReader(2);
	expect(old.version).toBe(2);
	const path = join(
		home,
		".pharaoh",
		"project-memory-client",
		"handoff-v1",
		scope.localInstallation + ".json",
	);
	old.version = 1;
	for (const task of old.tasks) {
		delete task.progressAt;
		delete task.meta;
		delete task.protection;
	}
	writeFileSync(path, JSON.stringify(old));
	expect(openHandoff(scope, { home, pin: a.pin }).status).toBe("available");
	expect(openHandoff(other, { home, pin: b.pin }).status).toBe("available");
	expect((await run({ action: "list" })).migrationRequired).toBe(true);
	expect(oldReader(1).version).toBe(1);
	const c = saved(3);
	expect(oldReader(2).version).toBe(2);
	const version = (await run({ action: "list" })).version;
	expect((await run({ action: "archive", pins: [c.pin], version })).status).toBe("ok");
	for (const version of [1, 2]) expect(() => oldReader(version)).toThrow("Unsupported catalog");
	expect(openHandoff(scope, { home, pin: a.pin }).status).toBe("available");
	expect(openHandoff(other, { home, pin: b.pin }).status).toBe("available");
	expect(openHandoff(scope, { home, pin: c.pin }).status).toBe("retired");
});
it("paginates by snapshot, finds a descendant on the second page and refuses stale cursors", async () => {
	const root = saved(1, { logicalId: id(1) });
	const child = saved(2, { logicalId: id(2), parentId: id(1) });
	const archive = async (pins: string[]) =>
		expect(
			(await run({ action: "archive", pins, version: (await run({ action: "list" })).version }))
				.status,
		).toBe("ok");
	await archive([child.pin]);
	for (let i = 0; i < 4; i++)
		await archive(Array.from({ length: 12 }, (_, j) => saved(3 + i * 12 + j).pin));
	const page = await run({ action: "list" });
	expect(page.tasks).toHaveLength(48);
	expect(page.tasks?.some((t) => t.pin === child.pin)).toBe(false);
	const more = { action: "list" as const, cursor: page.nextCursor, version: page.version };
	expect((await run(more)).tasks?.map((t) => t.pin)).toContain(child.pin);
	expect((await run({ ...more, state: "archived" })).status).toBe("stale");
	const branch = await run({ action: "detail", branch: root.pin, version: page.version });
	expect(branch.tasks?.map((t) => t.pin)).toEqual([root.pin, child.pin]);
	saved(100);
	expect((await run(more)).status).toBe("stale");
});
it("retains an admitted edit at day 14, charges the next real change and ignores a compaction", async () => {
	const changed = saved(1);
	const idle = saved(2);
	const reservation = {
		id: ref(99),
		origin: ref(1),
		sessionRef: ref(1),
		turnRef: ref(100),
		client: "codex" as const,
		expected: { pin: changed.pin, taskId: changed.taskId },
	};
	vi.setSystemTime(Date.now() + 13 * day);
	expect(reserveHandoffEdit(scope, reservation, { home }).status).toBe("admitted");
	const compacted = saveHandoff(
		scope,
		{
			sessionRef: ref(2),
			taskId: idle.taskId,
			expectedPin: idle.pin,
			cursor: 1,
			checkpoint: { compaction: "fixture" },
		},
		{ home },
	);
	expect(compacted.status).toBe("saved");
	vi.setSystemTime(Date.now() + day);
	const page = await run({ action: "list" });
	expect(page.counts).toMatchObject({ ready: 1, archived: 1 });
	expect(
		(await run({ action: "archive", version: page.version, pins: [changed.pin] })).status,
	).toBe("blocked");
	expect(
		saveHandoff(
			scope,
			{
				sessionRef: ref(1),
				taskId: changed.taskId,
				expectedPin: changed.pin,
				turnRef: reservation.turnRef,
				receiptId: reservation.id,
				cursor: 1,
				checkpoint: { change: "made-up bytes" },
			},
			{ home },
		).status,
	).toBe("saved");
	expect((await run({ action: "list" })).counts).toMatchObject({ ready: 1, archived: 1 });
	expect(handoffManifest(scope, { home })?.taskIds).toEqual([changed.taskId]);
});
it("keeps full capacity and erased replay guards through more than 64 retirements", async () => {
	const first = saved(1);
	const list = await run({ action: "list" });
	expect((await run({ action: "archive", version: list.version, pins: [first.pin] })).status).toBe(
		"ok",
	);
	const batch = Array.from({ length: 16 }, (_, i) => saved(i + 2));
	const all = await run({ action: "list" });
	const before = catalog();
	expect((await run({ action: "restore", version: all.version, pins: [first.pin] })).status).toBe(
		"limit",
	);
	expect(catalog()).toBe(before);
	const remove = { action: "delete" as const, version: all.version, pins: [first.pin] };
	const preview = await run(remove);
	expect((await run({ ...remove, confirmation: preview.confirmation })).status).toBe("ok");
	for (const task of batch) expect(retireHandoff(scope, task.pin, { home }).status).toBe("retired");
	for (let n = 18; n < 78; n++)
		expect(retireHandoff(scope, saved(n).pin, { home }).status).toBe("retired");
	expect(JSON.parse(catalog()).tasks).toHaveLength(64);
	expect(
		saveHandoff(
			scope,
			{ sessionRef: ref(1), eventId: ref(1), cursor: 0, checkpoint: { duplicate: true } },
			{ home },
		).status,
	).toBe("retired");
	expect((await run({ action: "list" })).counts?.ready).toBe(0);
});

it("bounds repeated receipt metadata without losing live, undated or unresolved proof", () => {
	const expiresAt = Date.now() + 300_000;
	const origin = ref(3000);
	const sessionRef = ref(700);
	const turnRef = ref(701);
	const grantRef = ref(702);
	const grant = { origin, sessionRef, turnRef, grantRef };
	let expected: { taskId: string; pin: string } | undefined;
	const pins: string[] = [];
	for (let cursor = 0; cursor < 400; cursor++) {
		const id = ref(cursor);
		const admission = { ...grant, id, expected, expiresAt: cursor === 0 ? undefined : expiresAt };
		expect(reserveHandoffEdit(scope, admission, { home }).status).toBe("admitted");
		const edit = {
			...grant,
			cursor,
			receiptId: id,
			eventId: cursor ? id : origin,
			checkpoint: { madeUp: cursor },
		};
		const receipt = saveHandoff(
			scope,
			expected ? { ...edit, taskId: expected.taskId, expectedPin: expected.pin } : edit,
			{ home },
		);
		if (receipt.status !== "saved") throw new Error("Expected edit " + cursor);
		expected = { taskId: receipt.taskId, pin: receipt.pin };
		pins.push(receipt.pin);
		if (cursor === 63) expect(JSON.parse(catalog()).version).toBe(2);
	}
	const bytes = catalog().length;
	const proof = (n: number) =>
		committedHandoffEdit(scope, ref(n), sessionRef, turnRef, { home, grantRef });
	expect(JSON.parse(catalog()).version).toBe(3);
	expect(Object.keys(JSON.parse(catalog()).tasks[0].receipts).length).toBeLessThanOrEqual(64);
	expect(JSON.parse(catalog()).tasks[0].revisions).toHaveLength(8);
	for (const n of [0, 1, 64, 128, 399]) expect(proof(n)?.committedPin).toBe(pins[n]);
	expect(
		reserveHandoffEdit(scope, { ...grant, id: ref(1), expected, expiresAt }, { home }).status,
	).toBe("completed");
	const unresolved = { ...grant, id: ref(500), expected, expiresAt };
	expect(reserveHandoffEdit(scope, unresolved, { home }).status).toBe("admitted");
	vi.setSystemTime(expiresAt + 1);
	saved(999);
	expect(catalog().length).toBeLessThan(bytes);
	expect(JSON.parse(catalog()).reservations.map((r: { id: string }) => r.id)).toEqual([
		unresolved.id,
	]);
	expect(proof(0)?.committedPin).toBe(pins[0]);
	expect(proof(1)).toBeUndefined();
	expect(
		reserveHandoffEdit(
			scope,
			{ ...grant, id: ref(1), expected, expiresAt: expiresAt + 10000 },
			{ home },
		).status,
	).toBe("completed");
	expect(
		saveHandoff(
			scope,
			{ ...grant, receiptId: ref(1), cursor: 401, eventId: ref(1), checkpoint: { replay: true } },
			{ home },
		).status,
	).toBe("stale");
}, 20000);

it("refuses delivery when work or caller changes during authorization", async () => {
	const a = saved(1);
	const { version } = await run({ action: "list" });
	const request = { action: "select" as const, version, pins: [a.pin] };
	const result = await run(request, {
		confirm: async () => {
			saved(2);
			return true;
		},
	});
	expect(result.status).toBe("stale");
	expect(result.tasks).toBeUndefined();
	let cancelled = false;
	const commit = {
		action: "archive" as const,
		pins: [a.pin],
		version: (await run({ action: "list" })).version,
	};
	const before = catalog();
	expect(
		(
			await run(commit, {
				withConsent: (action: () => unknown) => {
					cancelled = true;
					return action();
				},
				current: () => !cancelled,
			})
		).status,
	).toBe("unavailable");
	expect(catalog()).toBe(before);
});

it("keeps missing parents independent and rejects duplicate identities and ancestry cycles", async () => {
	const first = saved(1, { logicalId: id(1), parentId: id(2) });
	const unrelated = saved(2, { logicalId: id(3) });
	const page = await run({ action: "list" });
	const pins = [first.pin, unrelated.pin];
	expect(
		(await run({ action: "select", pins, version: page.version })).tasks?.map((t) => t.pin),
	).toEqual(pins);
	expect(
		(await run({ action: "detail", branch: first.pin, version: page.version })).tasks?.map(
			(t) => t.pin,
		),
	).toEqual([first.pin]);
	const before = catalog();
	for (const links of [{ logicalId: id(3) }, { logicalId: id(2), parentId: id(1) }]) {
		expect(
			saveHandoff(
				scope,
				{ sessionRef: ref(3), cursor: 0, links, checkpoint: { madeUp: true } },
				{ home },
			).status,
		).toBe("invalidated");
		expect(catalog()).toBe(before);
	}
});

it("returns no batch commands if a selected sealed head is unreadable", async () => {
	const pins = [saved(1).pin, saved(2).pin];
	const { version } = await run({ action: "list" });
	const broken = JSON.parse(catalog());
	broken.tasks[1].revisions[0].sealed = "broken";
	writeFileSync(
		join(
			home,
			".pharaoh",
			"project-memory-client",
			"handoff-v1",
			scope.localInstallation + ".json",
		),
		JSON.stringify(broken),
	);
	reconcile.mockClear();
	const result = await run({ action: "select", pins, version });
	expect(result.status).toBe("unavailable");
	expect(result.tasks).toBeUndefined();
	expect(reconcile).not.toHaveBeenCalled();
});

it("fences a v2 reader and writer before a delayed first save can recreate withdrawn work", () => {
	const task = saved(1);
	const callback = () =>
		saveHandoff(
			scope,
			{ sessionRef: ref(1), eventId: ref(1), cursor: 0, checkpoint: { madeUp: "retry" } },
			{ home },
		);
	// v2 only checks the original identity. A digest without the format fence looks brand new.
	const oldWriter = () => {
		const state = JSON.parse(catalog());
		if (![1, 2].includes(state.version)) return "invalidated";
		const replay = state.tasks.find(
			(row: { origin?: string }) => row.origin === ref(1) + ":" + ref(1),
		);
		if (!replay) return "saved";
		return replay.retiredAt ? "retired" : "unchanged";
	};
	expect(oldWriter()).toBe("unchanged");
	expect(retireHandoff(scope, task.taskId, { home }).status).toBe("retired");
	expect(oldWriter()).toBe("invalidated");
	expect(callback().status).toBe("retired");
});

it("preserves unverified v2 dependencies beyond the upgrade grace period", async () => {
	const blocked = saveHandoff(
		scope,
		{
			sessionRef: ref(1),
			cursor: 0,
			checkpoint: { nativeCards: [{ id: "7", status: "in_progress", blockedBy: ["88"] }] },
		},
		{ home },
	);
	if (blocked.status !== "saved") throw new Error("missing fixture");
	const legacy = JSON.parse(catalog());
	expect(legacy.version).toBe(2);
	const [task] = legacy.tasks;
	delete task.meta;
	delete task.protection;
	delete task.progressAt;
	writeFileSync(
		join(
			home,
			".pharaoh",
			"project-memory-client",
			"handoff-v1",
			scope.localInstallation + ".json",
		),
		JSON.stringify(legacy),
	);
	saved(2);
	vi.setSystemTime(Date.now() + 15 * day);
	expect((await run({ action: "list" })).counts).toMatchObject({ ready: 1, archived: 1 });
	saved(3);
	expect(openHandoff(scope, { home, pin: blocked.pin }).status).toBe("available");
});

it("acknowledges confirmed deletion without details after final authorization fails", async () => {
	const task = saved(1);
	const { version } = await run({ action: "list" });
	const request = { action: "delete" as const, version, pins: [task.pin] };
	const { confirmation } = await run(request);
	const confirm = vi.fn().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("timeout"));
	const result = await run({ ...request, confirmation }, { confirm });
	expect(confirm).toHaveBeenCalledTimes(2);
	expect(result).toEqual({ status: "ok", message: "Removed the selected saved context." });
	expect(openHandoff(scope, { home, pin: task.pin }).status).toBe("retired");
});
