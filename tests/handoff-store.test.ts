import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { encodePortableBrief, newPortableSalt } from "../project-memory/handoff-portable.mjs";
import {
	acknowledgeHandoffManifest,
	acknowledgeLegacyHandoffManifest,
	activeHandoffTask,
	admitHandoff,
	closeHandoffTask,
	continueHandoff,
	describeHandoff,
	discardHandoffReservations,
	finishHandoff,
	type HandoffWriterReview,
	handoffDraftCipher,
	handoffManifest,
	handoffRetirementPending,
	importHandoff,
	initializeHandoffDraft,
	legacyHandoffManifest,
	localHandoffTaskIds,
	openHandoff,
	reconcileLegacyHandoff,
	recoverHandoffWriter,
	reserveHandoffEdit,
	retireHandoff,
	saveHandoff,
	settleHandoffEdit,
	withHandoffManagerState,
} from "../project-memory/handoff-store.mjs";
import { reconcileHandoff } from "../runtime/handoff.mjs";

const scope = {
	localInstallation: "a".repeat(64),
	tenantId: "fixture-tenant",
	installationId: 17,
	githubRepoId: 44,
	repoAccessEpoch: 1,
	actorId: 67,
	repo: "made-up/fixture",
	branch: "handoff-task",
	checkout: "fixture-checkout",
};
const sender = "b".repeat(64);
const revisionA = { nextAction: "Use the fixture caller", evidence: { head: "a1" } };
const revisionB = { nextAction: "Recheck the fixture caller", evidence: { head: "b2" } };
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pharaoh-handoff-store-"));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

type Head = { taskId: string; pin: string };
const receiver = "c".repeat(64);
const turnRef = "d".repeat(64);
const readCatalog = () => JSON.parse(readFileSync(catalogPath(), "utf8"));
const revision = ({ taskId, pin }: Head) => ({
	taskId,
	expectedPin: pin,
	cursor: 1,
	checkpoint: revisionB,
});
const select = (head: Head, sessionRef = receiver, turn = turnRef) => ({
	...head,
	observed: { taskId: head.taskId },
	explicit: true,
	sessionRef,
	turnRef: turn,
});
const resume = (input: Parameters<typeof continueHandoff>[1]) =>
	continueHandoff(scope, input, { home });
function claimed(input: Parameters<typeof continueHandoff>[1]) {
	const result = resume(input);
	if (result.status !== "continued")
		throw new Error(`Expected writer claim, received ${result.status}`);
	return result;
}
function saveChecked(input: Parameters<typeof saveHandoff>[1], destination = scope) {
	const result = saveHandoff(destination, input, { home });
	if (result.status !== "saved")
		throw new Error(`Expected new checkpoint, received ${result.status}`);
	return result;
}

function saveTask(destination = scope) {
	return saveChecked({ sessionRef: sender, cursor: 0, checkpoint: revisionA }, destination);
}

function catalogPath() {
	return join(
		home,
		".pharaoh",
		"project-memory-client",
		"handoff-v1",
		`${scope.localInstallation}.json`,
	);
}

function portableImport(): Parameters<typeof importHandoff>[1] {
	const brief: Parameters<typeof importHandoff>[1]["brief"] = {
		version: 1,
		salt: newPortableSalt(),
		repo: scope.repo,
		githubRepoId: scope.githubRepoId,
		branch: scope.branch,
		head: "c".repeat(40),
		localEdits: "observed",
		objective: "Review the made-up input",
		reason: "The fixture changed",
		blocker: null,
		nextAction: "Check the made-up result",
		refs: ["src/fixture.ts"],
	};
	return {
		brief,
		digest: createHash("sha256").update(encodePortableBrief(brief)).digest("hex"),
		expiresAt: Date.now() + 3_600_000,
		baseline: {
			version: 1,
			capturedAt: Date.now(),
			worktreeId: scope.checkout,
			branch: scope.branch,
			head: brief.head,
			dirty: [],
			gaps: ["shallow-history"],
		},
	};
}

function saveImport(input = portableImport()) {
	const saved = importHandoff(scope, input, { home });
	if (saved.status !== "saved") throw new Error(`Expected an imported pin, got ${saved.status}`);
	return saved;
}

it("seals only the reviewed source and one destination baseline under the normal pin", () => {
	const input = portableImport();
	for (const baseline of [
		{ ...input.baseline, worktreeId: "different-checkout" },
		{ ...input.baseline, head: "d".repeat(40) },
		{ ...input.baseline, branch: "different-branch" },
	])
		expect(importHandoff(scope, { ...input, baseline }, { home }).status).toBe("invalidated");
	for (const changed of [
		{ digest: "invalid" },
		{ brief: { ...input.brief, reason: "use /private/fixture" } },
		{ expiresAt: Date.now() - 1 },
	])
		expect(importHandoff(scope, { ...input, ...changed }, { home }).status).not.toBe("saved");
	expect(localHandoffTaskIds(scope, { home })).toEqual([]);
	const saved = saveImport(input);
	const { salt, ...approved } = input.brief;
	const opened = openHandoff(scope, { home, pin: saved.pin });
	expect(opened).toMatchObject({ checkpoint: { imported: approved, baseline: input.baseline } });
	if (opened.status !== "available") throw new Error("Expected imported checkpoint");
	expect(opened.checkpoint).toEqual({ imported: approved, baseline: input.baseline });
	const disk = readFileSync(catalogPath(), "utf8");
	for (const value of [salt, approved.objective, scope.checkout, input.digest])
		expect(disk).not.toContain(value);
	expect(resume({ pin: saved.pin, sessionRef: sender }).status).not.toBe("continued");
	expect(activeHandoffTask(scope, opened.sessionRef, { home })).toBeUndefined();
});

it("shares the destination task limit without counting an older access epoch", () => {
	for (let i = 0; i < 16; i++) saveTask();
	const input = portableImport();
	expect(importHandoff(scope, input, { home })).toEqual({ status: "limit" });
	const destination = { ...scope, repoAccessEpoch: 2 };
	const imported = importHandoff(destination, input, { home });
	if (imported.status !== "saved")
		throw new Error(`Expected an imported pin, got ${imported.status}`);
	expect(localHandoffTaskIds(destination, { home })).toEqual([imported.taskId]);
	for (let i = 0; i < 15; i++) saveTask(destination);
	expect(importHandoff(destination, portableImport(), { home })).toEqual({ status: "limit" });
	expect(importHandoff(destination, input, { home })).toEqual({ ...imported, status: "unchanged" });
});

it("reserves a retired import through receipt expiry even after 65 other retirements", () => {
	const now = Date.now();
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	try {
		const input = portableImport();
		clock.mockReturnValue(now - 60_000); // Destination clock trails the issuing server.
		const saved = saveImport(input);
		expect(importHandoff(scope, input, { home })).toEqual({ ...saved, status: "unchanged" });
		retireHandoff(scope, saved.pin, { home });
		for (let i = 0; i < 65; i++) retireHandoff(scope, saveTask().pin, { home });
		expect(describeHandoff(scope, { home, pin: saved.pin }).status).toBe("missing");
		clock.mockReturnValue(input.expiresAt - 1);
		expect(importHandoff(scope, input, { home })).toEqual({ status: "retired" });
		clock.mockReturnValue(input.expiresAt);
		expect(importHandoff(scope, input, { home }).status).toBe("expired");
		expect(localHandoffTaskIds(scope, { home })).toEqual([]);
	} finally {
		clock.mockRestore();
	}
});

async function runStore(method: string, arg: object) {
	const module = new URL("../project-memory/handoff-store.mjs", import.meta.url).href;
	const { stdout } = await promisify(execFile)(process.execPath, [
		"--input-type=module",
		"--eval",
		`
			const store = await import(process.argv[1]);
			const [method, scope, input, options] = JSON.parse(process.argv[2]);
			for(let i=0;i<100;i++) {
				const result = store[method](scope,input,options);
				if(result.status !== "busy") { console.log(JSON.stringify(result)); break; }
				await new Promise(resolve => setTimeout(resolve,5));
			}
		`,
		module,
		JSON.stringify([method, scope, arg, { home }]),
	]);
	return JSON.parse(stdout);
}

it("serializes simultaneous destination retries and conflicting native saves", async () => {
	const input = portableImport();
	const [a, b] = await Promise.all([
		runStore("importHandoff", input),
		runStore("importHandoff", input),
	]);
	expect([a.status, b.status].sort()).toEqual(["saved", "unchanged"]);
	expect(a.pin).toBe(b.pin);
	saveTask();
	const selection = {
		pin: a.pin,
		sessionRef: sender,
		turnRef: "f".repeat(64),
		claimImport: () => true,
	};
	const owned = resume(selection);
	if (owned.status !== "continued") throw new Error("Expected imported writer binding");
	const update = {
		sessionRef: sender,
		taskId: a.taskId,
		expectedPin: a.pin,
		writerRef: owned.writerRef,
		cursor: 1,
	};
	const changes = await Promise.all(
		["first", "second"].map((nextAction) =>
			runStore("saveHandoff", { ...update, checkpoint: { nextAction, baseline: input.baseline } }),
		),
	);
	expect(changes.map((change) => change.status).sort()).toEqual(["saved", "stale"]);
	expect(localHandoffTaskIds(scope, { home })).toHaveLength(2);
});

it("keeps the claimed import selected for its writer when that session owns a newer task", () => {
	const moved = saveImport();
	const native = saveTask();
	const turnRef = "e".repeat(64);
	const selection = { pin: moved.pin, sessionRef: sender, turnRef, claimImport: () => true };
	expect(resume(selection)).toMatchObject({
		status: "continued",
		taskId: moved.taskId,
	});
	expect(activeHandoffTask(scope, sender, { home })?.taskId).toBe(moved.taskId);
	const conflict = { pin: native.pin, sessionRef: sender, turnRef };
	expect(resume(conflict)).toEqual({ status: "stale" });
	expect(describeHandoff(scope, { home })).toMatchObject({ count: 2, pin: native.pin });
});

it("refuses new imports at reservation capacity without displacing a live retry", () => {
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
	try {
		const first = portableImport();
		for (let index = 0; index < 128; index++) {
			const saved = saveImport(index === 0 ? first : portableImport());
			retireHandoff(scope, saved.pin, { home });
		}
		expect(importHandoff(scope, portableImport(), { home })).toEqual({ status: "limit" });
		expect(importHandoff(scope, first, { home })).toEqual({ status: "retired" });
		clock.mockReturnValue(first.expiresAt);
		expect(importHandoff(scope, portableImport(), { home }).status).toBe("saved");
	} finally {
		clock.mockRestore();
	}
});

it("persists one task across processes and opens the exact revision after refresh", () => {
	const original = saveTask();
	const refreshed = saveChecked({
		...revision(original),
		sessionRef: sender,
		eventId: "d".repeat(64),
	});
	expect(refreshed).toMatchObject({ status: "saved", taskId: original.taskId });
	expect(refreshed.pin).not.toBe(original.pin);
	expect(describeHandoff(scope, { home })).toEqual({
		status: "available",
		count: 1,
		pin: refreshed.pin,
	});
	expect(activeHandoffTask(scope, sender, { home })).toMatchObject({
		taskId: original.taskId,
		pin: refreshed.pin,
		cursor: 1,
		checkpoint: revisionB,
	});
	const module = new URL("../project-memory/handoff-store.mjs", import.meta.url);
	const answer = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`const {openHandoff} = await import(process.argv[1]);
console.log(JSON.stringify(openHandoff(JSON.parse(process.argv[2]), {home: process.argv[3], pin: process.argv[4]})));`,
			module.href,
			JSON.stringify(scope),
			home,
			original.pin,
		],
		{ encoding: "utf8" },
	);
	expect(JSON.parse(answer)).toMatchObject({ status: "available", checkpoint: revisionA });
	const state = readFileSync(catalogPath(), "utf8");
	expect(state).not.toContain(revisionA.nextAction);
	expect(state).not.toContain(scope.repo);
});

it("isolates scope and prevents replay from reordering or restoring a retired task", () => {
	const first = saveTask();
	const report = {
		sessionRef: sender,
		taskId: first.taskId,
		expectedPin: first.pin,
		eventId: "d".repeat(64),
		cursor: 1,
		checkpoint: revisionB,
	};
	const refreshed = saveHandoff(scope, report, { home });
	expect(refreshed.status).toBe("saved");
	if (refreshed.status !== "saved") throw new Error("Expected a refresh receipt");
	const second = saveTask();
	expect(saveHandoff(scope, report, { home })).toMatchObject({ status: "unchanged" });
	expect(describeHandoff(scope, { home })).toEqual({
		status: "available",
		count: 2,
		pin: second.pin,
	});
	for (const changed of [
		{ actorId: 78 },
		{ repoAccessEpoch: 2 },
		{ branch: "another-branch" },
		{ checkout: "another-checkout" },
		{ localInstallation: "e".repeat(64) },
	]) {
		const wrongScope = { ...scope, ...changed };
		expect(describeHandoff(wrongScope, { home, pin: first.pin })).toEqual({
			status: "missing",
			count: 0,
		});
		expect(openHandoff(wrongScope, { home, pin: first.pin })).toEqual({ status: "missing" });
	}
	expect(retireHandoff(scope, second.taskId, { home })).toEqual({ status: "retired" });
	expect(describeHandoff(scope, { home })).toEqual({
		status: "available",
		count: 1,
		pin: refreshed.pin,
	});
	expect(retireHandoff(scope, first.taskId, { home })).toEqual({ status: "retired" });
	expect(saveHandoff(scope, report, { home })).toEqual({ status: "retired" });
	expect(describeHandoff(scope, { home, pin: first.pin })).toEqual({ status: "retired", count: 0 });
	expect(describeHandoff(scope, { home })).toEqual({ status: "missing", count: 0 });
});

it("grants a fresh access epoch its own capacity while preserving old heads and retirement fences", () => {
	const input = { sessionRef: sender, cursor: 0, checkpoint: revisionA };
	const authored = { ...input, eventId: "f".repeat(64) };
	const original = saveHandoff(scope, authored, { home });
	if (original.status !== "saved") throw new Error("Expected the original head");
	for (let i = 1; i < 16; i++) saveTask();
	expect(saveHandoff(scope, input, { home })).toEqual({ status: "limit" });
	for (const repoAccessEpoch of [2, 3]) {
		const rotated = { ...scope, repoAccessEpoch };
		const saved = saveHandoff(rotated, authored, { home });
		if (saved.status !== "saved") throw new Error("Expected a fresh head after access rotation");
		expect(saved.taskId).not.toBe(original.taskId);
		expect(localHandoffTaskIds(rotated, { home })).toEqual([saved.taskId]);
		expect(openHandoff(rotated, { home, pin: original.pin })).toEqual({ status: "missing" });
		expect(retireHandoff(rotated, original.taskId, { home })).toEqual({ status: "missing" });
		expect(retireHandoff(rotated, saved.taskId, { home })).toEqual({ status: "retired" });
		expect(saveHandoff(rotated, authored, { home })).toEqual({ status: "retired" });
	}
	expect(openHandoff(scope, { home, pin: original.pin })).toMatchObject({ checkpoint: revisionA });
	expect(saveHandoff(scope, authored, { home })).toEqual({ ...original, status: "unchanged" });
});

it("deduplicates an authored retry and rejects transplanted or non-private checkpoint data", () => {
	const authored = {
		sessionRef: sender,
		cursor: 0,
		eventId: "f".repeat(64),
		checkpoint: revisionA,
	};
	const original = saveHandoff(scope, authored, { home });
	if (original.status !== "saved") throw new Error("Expected an authored receipt");
	expect(saveHandoff(scope, authored, { home })).toEqual({ ...original, status: "unchanged" });
	const second = saveTask();
	const catalog = readCatalog();
	catalog.tasks[1].revisions[0].sealed = catalog.tasks[0].revisions[0].sealed;
	writeFileSync(catalogPath(), JSON.stringify(catalog));
	expect(openHandoff(scope, { pin: second.pin, home })).toEqual({ status: "invalidated" });
	expect(openHandoff(scope, { pin: original.pin, home })).toMatchObject({ checkpoint: revisionA });
	chmodSync(catalogPath(), 0o644);
	expect(describeHandoff(scope, { home })).toEqual({ status: "invalidated", count: 0 });
});

it("lets a receiver claim the exact task head while its older pins stay immutable", () => {
	const original = saveTask();
	const pending = { ...revision(original), sessionRef: sender };
	const receiver = "e".repeat(64);
	const own = claimed({ pin: original.pin, sessionRef: receiver });
	expect(own).toMatchObject({ taskId: original.taskId, pin: original.pin });
	expect(activeHandoffTask(scope, sender, { home })).toBeUndefined();
	expect(activeHandoffTask(scope, receiver, { home })).toMatchObject({
		writerRef: own.writerRef,
		checkpoint: revisionA,
	});
	expect(openHandoff(scope, { home, pin: original.pin })).toMatchObject({
		sessionRef: sender,
		checkpoint: revisionA,
	});
	expect(saveHandoff(scope, pending, { home })).toEqual({ status: "stale" });
	expect(saveHandoff(scope, { ...pending, sessionRef: receiver }, { home })).toEqual({
		status: "stale",
	});
	const refresh = saveChecked({ ...pending, sessionRef: receiver, writerRef: own.writerRef });
	expect(resume({ pin: original.pin, sessionRef: sender })).toEqual({
		status: "stale",
	});
	const staleReceiver = {
		...pending,
		expectedPin: refresh.pin,
		sessionRef: receiver,
		writerRef: own.writerRef,
		cursor: 2,
	};
	const observed = (writerRef: string) => ({ taskId: original.taskId, writerRef });
	const pin = refresh.pin;
	const back = claimed({ pin, sessionRef: sender, observed: observed(own.writerRef) });
	const again = claimed({
		pin,
		sessionRef: receiver,
		observed: observed(back.writerRef),
		handbackRef: back.handbackRef,
	});
	expect(again.writerRef).not.toBe(own.writerRef);
	expect(saveHandoff(scope, staleReceiver, { home })).toEqual({ status: "stale" });
	expect(openHandoff(scope, { home, pin: original.pin })).toMatchObject({
		sessionRef: sender,
		checkpoint: revisionA,
	});
});

it("mirrors exact checkout subsets and keeps a failed retirement pending across sibling acknowledgements", () => {
	const first = saveTask();
	const sibling = { ...scope, branch: "other-branch", checkout: "other-checkout" };
	const second = saveHandoff(
		sibling,
		{ sessionRef: sender, cursor: 0, checkpoint: revisionB },
		{ home },
	);
	if (second.status !== "saved") throw new Error("Expected a save on the other checkout");
	const hidden = saveHandoff(
		{ ...scope, actorId: 78 },
		{ sessionRef: sender, cursor: 0, checkpoint: revisionA },
		{ home },
	);
	expect(hidden.status).toBe("saved");
	const manifest = handoffManifest(scope, { home });
	expect(manifest).toEqual({
		installationRef: expect.stringMatching(/^[\w-]{32}$/),
		sequence: 3,
		taskIds: [first.taskId],
	});
	expect(localHandoffTaskIds(scope, { home })).toEqual([first.taskId]);
	expect(handoffManifest({ ...scope, repoAccessEpoch: 2 }, { home })).toBeUndefined();
	expect(handoffManifest(sibling, { home })).toMatchObject({
		sequence: 3,
		taskIds: [second.taskId],
	});
	expect(handoffManifest(sibling, { home })?.installationRef).not.toBe(manifest?.installationRef);
	expect(resume({ pin: first.pin, sessionRef: "e".repeat(64) }).status).toBe("continued");
	expect(handoffManifest(scope, { home })).toEqual(manifest);
	expect(retireHandoff(scope, undefined, { home })).toEqual({ status: "missing" });
	const key = catalogPath().replace(/\.json$/, ".key");
	chmodSync(key, 0o644); // Opening the payload would now fail.
	expect(retireHandoff(scope, first.pin, { home })).toEqual({ status: "retired" });
	const retired = handoffManifest(scope, { home });
	expect(retired).toEqual({ installationRef: manifest?.installationRef, sequence: 4, taskIds: [] });
	expect(handoffRetirementPending(sibling, { home })).toBe(true);
	expect(acknowledgeHandoffManifest(sibling, handoffManifest(sibling, { home }), { home })).toBe(
		true,
	);
	expect(acknowledgeHandoffManifest(scope, manifest, { home })).toBe(false);
	expect(handoffRetirementPending(sibling, { home })).toBe(true);
	expect(acknowledgeHandoffManifest(scope, retired, { home })).toBe(true);
	expect(handoffRetirementPending(sibling, { home })).toBe(false);
});

it("keeps an unreadable final close pending until an exact empty acknowledgment", async () => {
	const task = saveTask();
	expect(retireHandoff(scope, task.pin, { home })).toEqual({ status: "retired" });
	const manifest = handoffManifest(scope, { home });
	expect(manifest?.taskIds).toEqual([]);
	const publish = vi.fn(async (_manifest: NonNullable<typeof manifest>) => true);
	chmodSync(catalogPath(), 0o644);
	expect(await reconcileHandoff(scope, home, publish)).toBe(false);
	expect(publish).not.toHaveBeenCalled();
	chmodSync(catalogPath(), 0o600);
	expect(handoffRetirementPending(scope, { home })).toBe(true);
	expect(await reconcileHandoff(scope, home, publish)).toBe(true);
	expect(publish.mock.calls[0]?.[0]).toEqual(manifest);
	expect(handoffRetirementPending(scope, { home })).toBe(false);
});

it("rejects an acknowledgment that lost a race to a second closure", async () => {
	const a = saveTask();
	const b = saveChecked({ sessionRef: receiver, cursor: 0, checkpoint: revisionB });
	expect(retireHandoff(scope, a.pin, { home })).toMatchObject({ status: "retired" });
	expect(
		await reconcileHandoff(scope, home, async () => {
			expect(retireHandoff(scope, b.pin, { home })).toMatchObject({ status: "retired" });
			return true;
		}),
	).toBe(false);
	expect(handoffRetirementPending(scope, { home })).toBe(true);
	expect(
		await reconcileHandoff(scope, home, async (manifest) => manifest.taskIds.length === 0),
	).toBe(true);
	expect(handoffRetirementPending(scope, { home })).toBe(false);
});

it("returns only the pinned objective and next action from the current checkpoint", () => {
	const first = saveTask();
	const nextAction = "n".repeat(1_200);
	saveChecked({
		...revision(first),
		sessionRef: sender,
		checkpoint: {
			authored: { task: "Adjust the fixture", nextAction, selector: "private" },
			transcript: { cursor: "private" },
		},
	});
	const result = withHandoffManagerState(
		scope,
		{
			home,
			generation: "g",
			canOpen: true,
			current: () => true,
		},
		false,
		(_state, store) => store.objective(store.task(first.taskId)),
	);
	expect(result).toEqual({ task: "Adjust the fixture", nextAction: nextAction.slice(0, 1_000) });
});

it("revokes erased pins and their batch grants without shrinking the required membership", () => {
	const first = saveTask();
	const second = saveChecked({ sessionRef: receiver, cursor: 0, checkpoint: revisionB });
	const options = { home, generation: "fixture", canOpen: true, current: () => true };
	const kept = { runId: "unrelated", pins: [second.pin] };
	withHandoffManagerState(scope, options, true, (state, store) => {
		state.batches = [
			{ runId: "unstarted", pins: [first.pin] },
			{ runId: "prepared", pins: ["expired-pin"] },
			{ runId: "started", pins: ["expired-pin", second.pin] },
			kept,
		];
		state.prepared = [
			{
				runId: "prepared",
				taskIds: [first.taskId],
				dispatch: { selection: [{ pin: "expired-pin" }] },
			},
		];
		state.runs.push({
			id: "started",
			authority: store.authority,
			batch: "started",
			memberCount: 2,
			assignments: [first, second].map(({ taskId, pin }) => ({
				id: taskId,
				pin,
				launchId: taskId,
				generation: 1,
				released: true,
			})),
		});
	});
	expect(retireHandoff(scope, first.pin, { home })).toEqual({ status: "retired" });
	const ledger = withHandoffManagerState(scope, options, false, (state) => state);
	expect(ledger.batches).toEqual([kept]);
	expect(ledger.prepared).toEqual([]);
	expect(ledger.runs).toMatchObject([{ memberCount: 2, assignments: [{ id: second.taskId }] }]);
	expect(JSON.stringify(ledger)).not.toContain(first.pin);
});

it("empties an older aggregate ref without re-sending any old task IDs", () => {
	const saved = saveTask();
	const catalog = readCatalog();
	delete catalog.checkoutMirrors;
	writeFileSync(catalogPath(), JSON.stringify(catalog));
	const legacy = legacyHandoffManifest(scope, { home });
	expect(legacy).toEqual({ installationRef: catalog.installationRef, sequence: 2, taskIds: [] });
	expect(handoffManifest(scope, { home })).toMatchObject({ sequence: 1, taskIds: [saved.taskId] });
	expect(acknowledgeLegacyHandoffManifest(scope, legacy, { home })).toBe(true);
	expect(legacyHandoffManifest(scope, { home })).toBeUndefined();
});

it("keeps legacy revisions readable and mirrors them only after verified meaningful progress", () => {
	const task = saveTask();
	const catalog = readCatalog();
	delete catalog.installationRef;
	delete catalog.tasks[0].group;
	writeFileSync(catalogPath(), JSON.stringify(catalog));
	expect(handoffManifest(scope, { home })).toBeUndefined();
	expect(localHandoffTaskIds(scope, { home })).toEqual([task.taskId]);
	expect(openHandoff(scope, { home, pin: task.pin })).toMatchObject({ checkpoint: revisionA });
	expect(saveChecked({ ...revision(task), sessionRef: sender }).status).toBe("saved");
	expect(handoffManifest(scope, { home })).toMatchObject({ sequence: 2, taskIds: [task.taskId] });
});

it("serializes a writer transfer on either side of native edit admission", () => {
	const head = saveTask();
	const selection = select(head);
	const admission = {
		id: "e".repeat(64),
		origin: "f".repeat(64),
		turnRef: "a".repeat(64),
		sessionRef: sender,
		expected: head,
	};
	expect(reserveHandoffEdit(scope, admission, { home }).status).toBe("admitted");
	expect(resume(selection).status).toBe("unresolved");
	expect(activeHandoffTask(scope, sender, { home })?.pin).toBe(head.pin);
	expect(settleHandoffEdit(scope, admission, { home }).status).toBe("settled");
	const claim = claimed(selection);
	expect(resume(selection)).toMatchObject({ writerRef: claim.writerRef });
	expect(reserveHandoffEdit(scope, admission, { home }).status).toBe("stale");
	const delayed = {
		...selection,
		sessionRef: sender,
		turnRef: "1".repeat(64),
		observed: { taskId: head.taskId, writerRef: claim.writerRef },
		handbackRef: claim.handbackRef,
	};
	const recovered = claimed(delayed);
	expect(recovered.writerRef).not.toBe(claim.writerRef);
	const observed = { taskId: head.taskId, writerRef: recovered.writerRef };
	expect(resume({ ...delayed, turnRef: "2".repeat(64), observed }).status).toBe("stale");
	expect(resume(selection).status).toBe("stale");
	expect(reserveHandoffEdit(scope, admission, { home }).status).toBe("stale");
});

it("keeps a claimed task alive when its former writer tries to close it during an edit", () => {
	const head = saveTask();
	const claim = claimed(select(head));
	const id = "e".repeat(64);
	const admission = {
		id,
		origin: "f".repeat(64),
		turnRef,
		sessionRef: receiver,
		expected: { ...head, writerRef: claim.writerRef },
	};
	expect(reserveHandoffEdit(scope, admission, { home }).status).toBe("admitted");
	const close = (sessionRef: string) => retireHandoff(scope, head.pin, { home, sessionRef });
	expect(close(sender).status).toBe("stale");
	expect(close(receiver).status).toBe("stale");
	expect(activeHandoffTask(scope, receiver, { home })?.pin).toBe(head.pin);
	expect(
		settleHandoffEdit(scope, { ...admission, writerRef: claim.writerRef }, { home }).status,
	).toBe("settled");
	expect(close(sender).status).toBe("stale");
	expect(retireHandoff(scope, head.taskId, { home, sessionRef: sender }).status).toBe("stale");
	expect(close(receiver).status).toBe("retired");
});

it("attaches both origin reservations to the first checkpoint and repairs a lost save acknowledgment", () => {
	const origin = "a".repeat(64);
	const turnRef = "1".repeat(64);
	const grantRef = "2".repeat(64);
	const authority = { origin, turnRef, grantRef, sessionRef: sender };
	const first = "3".repeat(64);
	const second = "4".repeat(64);
	for (const id of [first, second])
		expect(reserveHandoffEdit(scope, { ...authority, id }, { home }).status).toBe("admitted");
	const creation = {
		...authority,
		cursor: 0,
		eventId: origin,
		receiptId: first,
		checkpoint: revisionA,
	};
	const head = saveChecked(creation);
	expect(saveHandoff(scope, creation, { home })).toEqual({ ...head, status: "unchanged" });
	const claim = select(head, "5".repeat(64), "6".repeat(64));
	expect(resume(claim)).toMatchObject({
		status: "unresolved",
		receipt: second,
	});
	const edit = { ...authority, ...revision(head), eventId: second, receiptId: second };
	expect(saveHandoff(scope, { ...edit, grantRef: "7".repeat(64) }, { home }).status).toBe("stale");
	expect(
		settleHandoffEdit(scope, { ...authority, id: second, grantRef: "7".repeat(64) }, { home })
			.status,
	).toBe("stale");
	const next = saveChecked(edit);
	expect(next.taskId).toBe(head.taskId);
	expect(saveHandoff(scope, edit, { home })).toEqual({ ...next, status: "unchanged" });
	expect(retireHandoff(scope, head.pin, { home }).status).toBe("stale");
	const accepted = resume({ ...claim, pin: next.pin });
	expect(accepted.status).toBe("continued");
	expect(saveHandoff(scope, edit, { home }).status).toBe("stale");
	expect(readCatalog().tasks[0].revisions.map((r: { pin: string }) => r.pin)).toEqual([
		next.pin,
		head.pin,
	]);
});

it.each(["before", "after"])("rejects the old writer %s the admitted receiver saves", (order) => {
	const original = saveTask();
	const sessionRef = receiver;
	const selected = claimed(select(original));
	const expected = { ...original, writerRef: selected.writerRef };
	const id = "1".repeat(64);
	const origin = "2".repeat(64);
	expect(
		reserveHandoffEdit(scope, { id, origin, turnRef, sessionRef, expected }, { home }).status,
	).toBe("admitted");
	const write = revision(original);
	const late = () =>
		expect(saveHandoff(scope, { ...write, sessionRef: sender }, { home }).status).toBe("stale");
	if (order === "before") late();
	const saved = saveHandoff(
		scope,
		{ ...write, sessionRef, turnRef, writerRef: selected.writerRef, receiptId: id, eventId: id },
		{ home },
	);
	expect(saved.status).toBe("saved");
	if (order === "after") late();
	const catalog = readCatalog();
	expect(catalog.tasks).toHaveLength(1);
	expect(catalog.tasks[0].revisions).toHaveLength(2);
	expect(catalog.reservations).toEqual([]);
});

const digest = (parts: unknown[]) =>
	createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const checkpoint = {
	automatic: true,
	observedChanges: [{ path: "sample.ts", change: "modified" }],
};

const id = (character: string) => character.repeat(64);
const proof = { digest: id("f"), paths: 1, changes: [] };
const goalRef = id("1");
function stoppedWriter(
	imported = false,
	gaps?: ReturnType<typeof portableImport>["baseline"]["gaps"],
) {
	const input = portableImport();
	if (gaps) input.baseline = { ...input.baseline, gaps };
	const checkpoint = { automatic: true, goalRef, baseline: input.baseline };
	const original = imported
		? saveImport(input)
		: saveChecked({ sessionRef: sender, cursor: 0, checkpoint });
	let { pin } = original;
	const head = input.brief.head;
	const selectHead = (sessionRef: string, turn: string) => {
		const open = openHandoff(scope, { home, pin });
		if (open.status !== "available") throw new Error("Missing fixture");
		const observed = { taskId: original.taskId, writerRef: open.writerRef };
		const choice = select({ ...original, pin }, sessionRef, id(turn));
		return { ...choice, head, observed, ...(imported && { claimImport: () => true }) };
	};
	const selection = selectHead(receiver, turnRef[0]);
	const grant = claimed(selection);
	const options = { home, head, generation: "fixture", current: () => true };
	const recover = (review?: HandoffWriterReview, editProof = () => proof) => {
		const result = recoverHandoffWriter(scope, { pin, review }, { ...options, editProof });
		if (result.status === "recovered") pin = result.pin;
		return result;
	};
	const review = (scan?: () => typeof proof) => {
		const result = recover(undefined, scan);
		if (result.status !== "review") throw new Error(`Missing review: ${result.status}`);
		onTestFinished(result.review.close);
		return result.review;
	};
	return { original, input, grant, selection, selectHead, recover, review };
}

const fresh = id("e");
const winner = id("f");
const kinds = [false, true];
it.each(kinds)("recovers a stopped writer and fences prior chats (import %s)", (imported) => {
	const sibling = saveTask();
	const { original, input, grant, selection, selectHead, recover, review } =
		stoppedWriter(imported);
	const { pin, taskId } = original;
	const retry = (pin: string) =>
		expect(importHandoff(scope, input, { home })).toEqual({ status: "unchanged", taskId, pin });
	const loser = () => resume(selectHead(fresh, "2"));
	expect(loser()).toMatchObject({ status: "assigned", recoverable: true });
	if (imported) retry(pin);
	const aged = readCatalog();
	aged.tasks[1].progressAt = 1;
	writeFileSync(catalogPath(), JSON.stringify(aged));
	const version = review();
	expect(readCatalog()).toEqual(aged);
	expect(recover(version).status).toBe("recovered");
	expect(recover(version).status).not.toBe("recovered");
	const after = readCatalog();
	expect(after.version).toBe(6);
	expect(after.tasks[0]).toEqual(aged.tasks[0]);
	const task = after.tasks[1];
	expect(task).toMatchObject({ id: taskId, progressAt: 1 });
	expect(task.revisions).toHaveLength(1);
	const currentPin = task.revisions[0].pin;
	expect(currentPin).not.toBe(pin);
	expect(openHandoff(scope, { home, pin }).status).toBe("missing");
	expect(loser().status).toBe("stale");
	const drift = { ...selectHead(fresh, "3"), head: "f".repeat(40) };
	expect(resume(drift).status).toBe("stale");
	const repeat = { sessionRef: receiver, origin: id("3"), turnRef: id("4"), goalRef };
	if (imported) retry(currentPin);
	else
		expect(initializeHandoffDraft(scope, repeat, vi.fn(), { home })).toEqual({
			status: "assigned",
		});
	expect(activeHandoffTask(scope, receiver, { home })).toBeUndefined();
	const writerRef = grant.writerRef;
	const old = { ...original, writerRef, sessionRef: receiver, turnRef };
	const edit = { ...old, id: id("3"), origin: id("4"), expected: old };
	expect(resume(selection).status).toBe("missing");
	expect(admitHandoff(scope, old, { home }).status).toBe("stale");
	expect(reserveHandoffEdit(scope, edit, { home }).status).toBe("stale");
	expect(closeHandoffTask(scope, old, { home }).status).toBe("stale");
	for (const sessionRef of imported ? [receiver] : [sender, receiver]) {
		const next = selectHead(sessionRef, "5");
		const observed = { pin: currentPin, writerRef: next.observed.writerRef };
		expect(resume(next).status).toBe("stale");
		expect(resume({ ...next, handbackRef: grant.handbackRef }).status).toBe("stale");
		expect(retireHandoff(scope, currentPin, { home, sessionRef }).status).toBe("stale");
		expect(finishHandoff(scope, taskId, { home, sessionRef, observed }).status).toBe("stale");
	}
	const later = claimed(selectHead(fresh, "6"));
	const stale = { ...revision(original), sessionRef: receiver, writerRef };
	expect(saveHandoff(scope, stale, { home }).status).toBe("stale");
	expect(recover(review()).status).toBe("recovered");
	for (const prior of [fresh, receiver])
		expect(resume(selectHead(prior, "7")).status).toBe("stale");
	const claim = claimed(selectHead(winner, "8"));
	expect(claim.writerRef).not.toBe(later.writerRef);
	const saved = saveChecked({ ...revision(claim), sessionRef: winner, writerRef: claim.writerRef });
	expect(saved.taskId).toBe(taskId);
	expect(saved.pin).not.toBe(pin);
	const other = openHandoff(scope, { home, pin: sibling.pin });
	expect(other).toMatchObject({ taskId: sibling.taskId, currentPin: sibling.pin });
});

it("requires the replacement pin even on the latest recovered local task", () => {
	const { recover, review, selectHead } = stoppedWriter();
	expect(recover(review()).status).toBe("recovered");
	const installDraft = vi.fn(() => true);
	const bare = { ...selectHead(fresh, "5"), explicit: false, installDraft };
	expect(resume(bare).status).toBe("stale");
	expect(installDraft).not.toHaveBeenCalled();
	expect(resume(selectHead(winner, "6")).status).toBe("continued");
});

const incomplete = [
	"history-unavailable",
	"saved-sources-omitted",
	"baseline-unavailable",
] as const;
it.each(incomplete)("refuses an incomplete recovery baseline (%s)", (gap) => {
	expect(stoppedWriter(false, [gap]).recover().status).toBe("blocked");
});

it("allows continuation in another checkout during both recovery scans", () => {
	const sibling = { ...scope, checkout: "other-checkout" };
	const saved = saveTask(sibling);
	const { recover, review, selectHead } = stoppedWriter();
	const admits: string[] = [];
	const scan = () => {
		const admission = { ...saved, sessionRef: sender, turnRef: id(String(admits.length)) };
		admits.push(admitHandoff(sibling, admission, { home }).status);
		return proof;
	};
	const first = review(scan);
	expect(admits).toEqual(["admitted"]);
	expect(recover(first).status).toBe("recovered");
	claimed(selectHead(winner, "e"));
	expect(recover(review(), scan).status).toBe("recovered");
	expect(admits).toEqual(["admitted", "admitted"]);
});

it("allows one fresh process to claim the exact recovered pin", async () => {
	const { original, recover, review, selectHead } = stoppedWriter();
	const release = recover(review());
	if (release.status !== "recovered") throw new Error("No release");
	const claim = (turn: string) => runStore("continueHandoff", selectHead(id(turn), turn));
	const results = await Promise.all([claim("e"), claim("f")]);
	expect(results.map((r) => r.status).sort()).toEqual(["continued", "stale"]);
	const selected = results.find((r) => r.status === "continued");
	expect(selected).toMatchObject({ taskId: original.taskId, pin: release.pin });
});

it.each(kinds)("invalidates v6 recovery after settlement (taskless %s)", (taskless) => {
	const { recover, review, selectHead } = stoppedWriter();
	expect(recover(review()).status).toBe("recovered");
	const expected = claimed(selectHead(fresh, "1"));
	const version = review();
	const base = {
		id: id("2"),
		origin: id("3"),
		sessionRef: fresh,
		turnRef: id(taskless ? "a" : "1"),
	};
	const edit = taskless ? base : { ...base, expected, writerRef: expected.writerRef };
	expect(reserveHandoffEdit(scope, edit, { home }).status).toBe("admitted");
	expect(recover().status).toBe("blocked");
	expect(settleHandoffEdit(scope, edit, { home }).status).toBe("settled");
	const pin = expected.pin;
	expect(openHandoff(scope, { home, pin })).toMatchObject({ currentPin: pin });
	expect(recover(version).status).toBe("stale");
});

function sealedTurn(branch = scope) {
	const cipher = handoffDraftCipher(branch, { home });
	if (!cipher) throw new Error("Missing fixture key");
	const group = digest([scope.localInstallation, scope.checkout]);
	const header = { binding: id("1"), group, ref: id("2"), expiresAt: Date.now() + 60000 };
	const name = `handoff-turn-v2-${header.ref}.json`;
	const path = join(home, ".pharaoh", "project-memory-client", name);
	return (edits: object[], expected?: object, damaged = false) => {
		const draft = { origin: id("3"), expected, edits, completed: [] };
		const sealed = cipher.seal(header, draft);
		const record = damaged ? { scope: cipher.scopeDigest, sealed: sealed.slice(2) } : { sealed };
		writeFileSync(path, JSON.stringify({ ...header, ...record }), { mode: 0o600 });
	};
}

it("authenticates another branch's older draft before excluding it from recovery", () => {
	const { recover, review } = stoppedWriter();
	const branch = { ...scope, branch: "previous-branch" };
	saveTask(branch);
	const write = sealedTurn(branch);
	write([]);
	const approval = review();
	write([], undefined, true);
	expect(recover(approval).status).toBe("blocked");
	expect(recover().status).toBe("blocked");
});

it("requires matching idle sealed drafts even without a catalog reservation", () => {
	const { grant, recover, review } = stoppedWriter();
	const write = sealedTurn();
	write([{ call: "unsettled" }], grant);
	expect(recover().status).toBe("blocked");
	write([{ call: "ambiguous" }]);
	expect(recover().status).toBe("blocked");
	write([], grant);
	const before = review();
	write([], grant);
	expect(recover(before).status).toBe("stale");
	expect(recover(review()).status).toBe("recovered");
});

it("refuses to install either same-pin draft when activity cannot be saved", () => {
	const { grant, selection, selectHead } = stoppedWriter();
	const admitted = { ...grant, sessionRef: receiver, turnRef: id("f") };
	expect(admitHandoff(scope, admitted, { home }).status).toBe("admitted");
	const state = { ...readCatalog(), padding: "" };
	state.padding = "x".repeat(12 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(state)));
	writeFileSync(catalogPath(), JSON.stringify(state));
	const installDraft = vi.fn(() => true);
	for (const continuation of [selection, selectHead(receiver, "f")]) {
		expect(resume({ ...continuation, installDraft }).status).toBe("limit");
	}
	expect(installDraft).not.toHaveBeenCalled();
});

it("rejects recovery after same-pin activity or an edit even if the edit later settles", () => {
	const { original, grant, selection, recover, review, selectHead } = stoppedWriter();
	for (const continuation of [selection, selectHead(receiver, "1")]) {
		const before = review();
		expect(claimed(continuation).writerRef).toBe(grant.writerRef);
		expect(recover(before).status).toBe("stale");
	}
	const version = review();
	const edit = { id: id("5"), origin: id("6"), sessionRef: receiver, turnRef, expected: grant };
	expect(reserveHandoffEdit(scope, edit, { home }).status).toBe("admitted");
	expect(recover().status).toBe("blocked");
	expect(recover(version).status).not.toBe("recovered");
	const receipt = { ...edit, writerRef: grant.writerRef };
	expect(settleHandoffEdit(scope, receipt, { home }).status).toBe("settled");
	expect(recover(version).status).toBe("stale");
	const handback = { ...selectHead(sender, "a"), handbackRef: grant.handbackRef };
	expect(claimed(handback).pin).toBe(original.pin);
});

const inactive = ["archivedAt", "finishedAt", "parkedAt", "snoozedUntil"];
const blockedStates = ["legacyWriter", "managerLaunch", "runningAt", "waiting", ...inactive];
it.each(blockedStates)("denies stopped writer recovery for %s", (field) => {
	const { recover } = stoppedWriter();
	const catalog = readCatalog();
	const task = catalog.tasks[0];
	if (field === "waiting") task.protection.waiting = true;
	else task[field] = Date.now() + 30_000;
	writeFileSync(catalogPath(), JSON.stringify(catalog));
	expect(recover().status).toBe("blocked");
	expect(readCatalog()).toEqual(catalog);
});
function legacyDraft(
	{ taskId, pin }: Head,
	sessionRef: string,
	origin: string,
	completed: string[],
) {
	const epoch = "made-up-epoch";
	const header = {
		binding: digest([scope, sessionRef, epoch, "made-up-turn", "made-up-consent"]),
		group: digest([scope.localInstallation, scope.checkout]),
		ref: digest([sessionRef, epoch]),
		expiresAt: Date.now() + 30_000,
	};
	const cipher = handoffDraftCipher(scope, { home });
	if (!cipher) throw new Error("Missing legacy key");
	const sealed = cipher.seal(header, { origin, expected: { taskId, pin }, edits: [], completed });
	return { ...header, sealed };
}

it.each([
	"matched",
	"wrong-post",
	"wrong-writer",
	"missing-post",
])("checks a resumed v1 receiver against its own completed edits (%s)", (evidence) => {
	const head = saveTask();
	const observed = { taskId: head.taskId };
	const { writerRef } = claimed({ pin: head.pin, sessionRef: receiver, observed });
	const call = "made-up-edit";
	const eventId = digest([
		"codex",
		evidence === "wrong-post" ? sender : receiver,
		call,
		"PostToolUse",
	]);
	const write = { ...revision(head), sessionRef: receiver, writerRef, checkpoint };
	const updated = saveChecked({ ...write, eventId });
	const path = catalogPath();
	const catalog = readCatalog();
	catalog.version = 1;
	// 0.3.117 held the writer on the task, not in the sealed draft's expected pin.
	const owner = evidence === "wrong-writer" ? sender : receiver;
	catalog.tasks[0].writer = { sessionRef: owner, ref: writerRef };
	writeFileSync(path, JSON.stringify(catalog));
	const completed = evidence === "missing-post" ? [call, "unposted"] : [call];
	const envelope = legacyDraft(updated, receiver, digest(["made-up-receiver"]), completed);
	const result = reconcileLegacyHandoff(scope, owner, envelope, { home });
	expect(result?.status).toBe(evidence === "matched" ? "settled" : "unresolved");
	if (evidence !== "matched") {
		expect(readFileSync(path, "utf8")).toBe(JSON.stringify(catalog));
		return;
	}
	const upgraded = readCatalog().tasks[0];
	expect(upgraded.legacySettlement).toMatchObject({
		pin: updated.pin,
		sessionRef: receiver,
		calls: 1,
	});
	expect(upgraded.writer).toEqual(catalog.tasks[0].writer);
	const after = { ...checkpoint, progress: "after upgrade" };
	expect(
		saveChecked({ ...write, expectedPin: updated.pin, cursor: 2, checkpoint: after }).status,
	).toBe("saved");
});

it("reclaims fenced no-change records before any task exists and protects live grants", () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const now = Date.now();
		const sibling = { ...scope, checkout: "another-checkout" };
		const admission = (i: number, ttl: number) => ({
			id: String(i).padStart(64, "a"),
			origin: "b".repeat(64),
			turnRef: "c".repeat(64),
			grantRef: "d".repeat(64),
			sessionRef: sender,
			expiresAt: now + ttl,
		});
		const settle = (target: typeof scope, i: number, ttl: number) => {
			const input = admission(i, ttl);
			expect(reserveHandoffEdit(target, input, { home }).status).toBe("admitted");
			expect(settleHandoffEdit(target, input, { home }).status).toBe("settled");
			expect(reserveHandoffEdit(target, input, { home }).status).toBe("completed");
		};
		for (let i = 0; i < 32; i++) settle(scope, i, 100);
		settle(scope, 40, 500);
		settle(sibling, 41, 500);
		const missing = admission(42, 100);
		expect(reserveHandoffEdit(sibling, missing, { home }).status).toBe("admitted");
		expect(Object.keys(readCatalog().noChange)).toHaveLength(34);
		vi.setSystemTime(now + 100);
		settle(sibling, 43, 500);
		expect(readCatalog().tasks).toEqual([]);
		expect(Object.keys(readCatalog().noChange)).toHaveLength(3);
		expect(readCatalog().reservations).toMatchObject([{ id: missing.id }]);
		expect(reserveHandoffEdit(scope, admission(1, 100), { home }).status).toBe("stale");
		expect(settleHandoffEdit(scope, admission(1, 100), { home }).status).toBe("stale");
		expect(reserveHandoffEdit(scope, admission(40, 500), { home }).status).toBe("completed");
		expect(discardHandoffReservations(scope.localInstallation, scope.checkout, home)).toBe(true);
		expect(Object.keys(readCatalog().noChange)).toHaveLength(2);
		expect(readCatalog().reservations).toMatchObject([{ id: missing.id }]);
		expect(reserveHandoffEdit(sibling, admission(41, 500), { home }).status).toBe("completed");
		expect(discardHandoffReservations(scope.localInstallation, sibling.checkout, home)).toBe(true);
		expect(Object.keys(readCatalog().noChange ?? {})).toHaveLength(0);
		expect(readCatalog().reservations).toEqual([]);
	} finally {
		vi.useRealTimers();
	}
});

it("keeps a retired task's live no-op and ages undated no-ops once", () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const task = saveTask();
		const began = Date.now();
		const input = {
			id: "c".repeat(64),
			turnRef: "d".repeat(64),
			origin: "e".repeat(64),
			sessionRef: sender,
			expected: task,
			expiresAt: began + 500,
		};
		expect(reserveHandoffEdit(scope, input, { home }).status).toBe("admitted");
		expect(settleHandoffEdit(scope, input, { home }).status).toBe("settled");
		const legacy = readCatalog();
		legacy.noChange["old-undated"] = true;
		writeFileSync(catalogPath(), JSON.stringify(legacy));
		expect(retireHandoff(scope, task.taskId, { home }).status).toBe("retired");
		expect(Object.keys(readCatalog().noChange)).toHaveLength(2);
		const legacyDeadline = readCatalog().noChange["old-undated"].expiresAt;
		expect(legacyDeadline).toBe(began + 30 * 60_000);
		vi.setSystemTime(began + 500);
		saveTask();
		expect(readCatalog().noChange).toEqual({ "old-undated": { expiresAt: legacyDeadline } });
		vi.setSystemTime(legacyDeadline);
		saveTask();
		expect(readCatalog().noChange).toEqual({});
	} finally {
		vi.useRealTimers();
	}
});

it.each([
	"one-post",
	"unposted-call",
	"missing-envelope",
	"damaged-envelope",
])("requires authenticated positive proof before upgrading a legacy head (%s)", (evidence) => {
	const origin = "d".repeat(64);
	const native = saveChecked({ sessionRef: sender, eventId: origin, cursor: 0, checkpoint });
	const path = catalogPath();
	const catalog = readCatalog();
	catalog.version = 1;
	writeFileSync(path, JSON.stringify(catalog));
	const completed = evidence === "unposted-call" ? ["first", "unposted"] : ["first"];
	const envelope = legacyDraft(native, sender, origin, completed);
	if (evidence === "damaged-envelope") envelope.sealed = envelope.sealed.slice(1);
	expect(openHandoff(scope, { home, pin: native.pin }).status).toBe("available");
	expect(readCatalog().version).toBe(1);
	const legacyEnvelope = evidence === "missing-envelope" ? undefined : envelope;
	const result = resume({
		...native,
		sessionRef: "e".repeat(64),
		turnRef: "f".repeat(64),
		observed: { taskId: native.taskId },
		legacyEnvelope,
	});
	expect(result.status).toBe(evidence === "one-post" ? "continued" : "unresolved");
	const retained = readCatalog();
	expect(retained.tasks[0].revisions).toEqual(catalog.tasks[0].revisions);
	if (evidence === "one-post") {
		expect(retained.version).toBe(2);
		expect(retained.tasks[0].legacySettlement).toMatchObject({
			pin: native.pin,
			sessionRef: sender,
			origin,
			calls: 1,
		});
	} else expect(retained.tasks[0].writer).toBeUndefined();
});

it.each([
	false,
	true,
])("admits one of two native processes claiming an observed head (explicit %s)", async (explicit) => {
	const head = saveTask();
	const observed = { taskId: head.taskId };
	const claim = (sessionRef: string, turnRef: string, explicit: boolean) =>
		runStore("continueHandoff", { ...head, observed, explicit, sessionRef, turnRef });
	const results = await Promise.all([
		claim("c".repeat(64), "1".repeat(64), true),
		claim("d".repeat(64), "2".repeat(64), explicit),
	]);
	expect(results.map((result) => result.status).sort()).toEqual(["continued", "stale"]);
	expect(readCatalog().tasks[0].revisions).toHaveLength(1);
});

it("rejects the first delivery of a handback issued for an obsolete assignment", () => {
	const first = saveTask();
	const select = (pin: string, sessionRef: string, writerRef?: string, handbackRef?: string) => ({
		pin,
		sessionRef,
		explicit: true,
		observed: { taskId: first.taskId, writerRef },
		handbackRef,
	});
	const { writerRef, handbackRef } = claimed(select(first.pin, receiver));
	const successor = saveChecked({ ...revision(first), sessionRef: receiver, writerRef });
	const other = claimed(select(successor.pin, "d".repeat(64), writerRef));
	expect(resume(select(first.pin, sender, writerRef, handbackRef)).status).toBe("stale");
	expect(activeHandoffTask(scope, "d".repeat(64), { home })?.writerRef).toBe(other.writerRef);
});

it("retains replay protection in a full legacy catalog and admits edits when its window ends", () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		const now = Date.now();
		const window = 30 * 60_000;
		const id = "1".repeat(64);
		const edit = { id, origin: "2".repeat(64), turnRef, sessionRef: sender };
		const reserve = (input = edit) => reserveHandoffEdit(scope, input, { home }).status;
		expect(reserve()).toBe("admitted");
		expect(settleHandoffEdit(scope, edit, { home }).status).toBe("settled");
		const catalog = readCatalog();
		const [key] = Object.keys(catalog.noChange);
		catalog.noChange[key] = true;
		const capacity = 12 * 1024 * 1024;
		const stride = Buffer.byteLength(JSON.stringify({ [key]: true })) - 1;
		const count = Math.floor((capacity - Buffer.byteLength(JSON.stringify(catalog))) / stride);
		for (let i = 0; i < count; i++)
			catalog.noChange[key.slice(0, -64) + i.toString(16).padStart(64, "0")] = true;
		const raw = JSON.stringify(catalog);
		expect(Buffer.byteLength(raw)).toBeGreaterThan(capacity - stride);
		expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(capacity);
		writeFileSync(catalogPath(), raw);
		expect(reserve()).toBe("completed");
		vi.setSystemTime(now + 60_000);
		const fresh = { ...edit, id: "f".repeat(64) };
		expect(reserve(fresh)).toBe("admitted");
		vi.setSystemTime(now + window - 1);
		expect(reserve()).toBe("completed");
		vi.setSystemTime(now + window);
		expect(reserve()).toBe("admitted");
		expect(readCatalog().noChange).toEqual({});
		expect(readCatalog().reservations.map((row: { id: string }) => row.id)).toEqual([fresh.id, id]);
	} finally {
		vi.useRealTimers();
	}
});
