import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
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
	catalogHandoff,
	closeHandoffTask,
	continueHandoff,
	describeHandoff,
	discardHandoffReservations,
	finishHandoff,
	type HandoffWriterReview,
	handoffDraftCipher,
	handoffManifest,
	handoffPass,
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
import {
	PROJECT_MEMORY_ORIGIN,
	requestHandoffAuthority,
	requestHandoffCount,
	requestHandoffMirror,
} from "../project-memory/memory-api.mjs";
import { reconcileHandoff } from "../runtime/handoff.mjs";
import { discardHandoffCheckoutDrafts } from "../runtime/handoff-pending.mjs";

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
const id = (character: string) => character.repeat(64);
const sender = id("b");
const receiver = id("c");
const turnRef = id("d");
const revisionA = { nextAction: "Use the fixture caller", evidence: { head: "a1" } };
const revisionB = { nextAction: "Recheck the fixture caller", evidence: { head: "b2" } };
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pharaoh-handoff-store-"));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

type Head = { taskId: string; pin: string };
const memoryRoot = () => join(home, ".pharaoh", "project-memory-client");
const catalogPath = () => join(memoryRoot(), "handoff-v1", `${scope.localInstallation}.json`);
const catalogBytes = () => readFileSync(catalogPath(), "utf8");
const readCatalog = () => JSON.parse(catalogBytes());
const writeCatalog = (catalog: object) => writeFileSync(catalogPath(), JSON.stringify(catalog));

const initial = { sessionRef: sender, cursor: 0, checkpoint: revisionA };
const authored = { ...initial, eventId: id("f") };
const revision = ({ taskId, pin }: Head) => ({
	taskId,
	expectedPin: pin,
	cursor: 1,
	checkpoint: revisionB,
});
const refresh = (head: Head) => ({ ...revision(head), sessionRef: sender });
const reportFor = (head: Head) => ({ ...refresh(head), eventId: id("d") });
const select = (head: Head, sessionRef = receiver, turn = turnRef) => ({
	...head,
	observed: { taskId: head.taskId },
	explicit: true,
	sessionRef,
	turnRef: turn,
});

type Selection = Parameters<typeof continueHandoff>[1];
const resume = (input: Selection, target = scope) => continueHandoff(target, input, { home });
function claimed(input: Selection, target = scope) {
	const result = resume(input, target);
	if (result.status !== "continued")
		throw new Error(`Expected writer claim, received ${result.status}`);
	return result;
}

type Save = Parameters<typeof saveHandoff>[1];
const save = (input: Save, target = scope) => saveHandoff(target, input, { home });
function saveChecked(input: Save, destination = scope) {
	const result = save(input, destination);
	if (result.status !== "saved")
		throw new Error(`Expected new checkpoint, received ${result.status}`);
	return result;
}

const saveTask = (target = scope) => saveChecked(initial, target);
const openPin = (pin?: string, target = scope) => openHandoff(target, { home, pin });
const active = (sessionRef: string) => activeHandoffTask(scope, sessionRef, { home });
const taskIds = (target = scope) => localHandoffTaskIds(target, { home });
const retire = (ref: string, target = scope) => retireHandoff(target, ref, { home });
function expectLatest(count: number, pin: string) {
	expect(describeHandoff(scope, { home })).toEqual({ status: "available", count, pin });
}

function freezeTime() {
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	return Date.now();
}

type Admission = Parameters<typeof reserveHandoffEdit>[1];
const reserve = (edit: Admission, target = scope) =>
	reserveHandoffEdit(target, edit, { home }).status;
const settle = (edit: Parameters<typeof settleHandoffEdit>[1], target = scope) =>
	settleHandoffEdit(target, edit, { home }).status;
const admission = (call: string, origin: string, sessionRef = sender, turn = turnRef) => ({
	id: id(call),
	origin: id(origin),
	sessionRef,
	turnRef: turn,
});
const discard = (target = scope) =>
	discardHandoffReservations(target.localInstallation, target.checkout, home);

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

const importBrief = (input = portableImport(), target = scope) =>
	importHandoff(target, input, { home });
function saveImport(input = portableImport(), target = scope) {
	const saved = importBrief(input, target);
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
		expect(importBrief({ ...input, baseline }).status).toBe("invalidated");
	for (const changed of [
		{ digest: "invalid" },
		{ brief: { ...input.brief, reason: "use /private/fixture" } },
		{ expiresAt: Date.now() - 1 },
	])
		expect(importBrief({ ...input, ...changed }).status).not.toBe("saved");
	expect(taskIds()).toEqual([]);
	const saved = saveImport(input);
	const { salt, ...approved } = input.brief;
	const opened = openPin(saved.pin);
	expect(opened).toMatchObject({ checkpoint: { imported: approved, baseline: input.baseline } });
	if (opened.status !== "available") throw new Error("Expected imported checkpoint");
	expect(opened.checkpoint).toEqual({ imported: approved, baseline: input.baseline });
	const disk = catalogBytes();
	for (const value of [salt, approved.objective, scope.checkout, input.digest])
		expect(disk).not.toContain(value);
	expect(resume({ pin: saved.pin, sessionRef: sender }).status).not.toBe("continued");
	expect(active(opened.sessionRef)).toBeUndefined();
});

it("shares the destination task limit without counting an older access epoch", () => {
	for (let i = 0; i < 16; i++) saveTask();
	const input = portableImport();
	expect(importBrief(input)).toEqual({ status: "limit" });
	const destination = { ...scope, repoAccessEpoch: 2 };
	const imported = saveImport(input, destination);
	expect(taskIds(destination)).toEqual([imported.taskId]);
	for (let i = 0; i < 15; i++) saveTask(destination);
	expect(importBrief(portableImport(), destination)).toEqual({ status: "limit" });
	expect(importBrief(input, destination)).toEqual({ ...imported, status: "unchanged" });
});

it("reserves a retired import through receipt expiry even after 65 other retirements", () => {
	const now = freezeTime();
	const input = portableImport();
	vi.setSystemTime(now - 60_000); // Destination clock trails the issuing server.
	const saved = saveImport(input);
	expect(importBrief(input)).toEqual({ ...saved, status: "unchanged" });
	retire(saved.pin);
	for (let i = 0; i < 65; i++) retire(saveTask().pin);
	expect(describeHandoff(scope, { home, pin: saved.pin }).status).toBe("missing");
	vi.setSystemTime(input.expiresAt - 1);
	expect(importBrief(input)).toEqual({ status: "retired" });
	vi.setSystemTime(input.expiresAt);
	expect(importBrief(input).status).toBe("expired");
	expect(taskIds()).toEqual([]);
});

async function runStore(method: string, arg: object) {
	const args = method === "openHandoff" ? [{ home, ...arg }] : [arg, { home }];
	const module = new URL("../project-memory/handoff-store.mjs", import.meta.url).href;
	const { stdout } = await promisify(execFile)(process.execPath, [
		"--input-type=module",
		"--eval",
		`
			const store = await import(process.argv[1]);
			const [method, ...args] = JSON.parse(process.argv[2]);
			for(let i=0;i<100;i++) {
				const result = store[method](...args);
				if(result.status !== "busy") { console.log(JSON.stringify(result)); break; }
				await new Promise(resolve => setTimeout(resolve,5));
			}
		`,
		module,
		JSON.stringify([method, scope, ...args]),
	]);
	return JSON.parse(stdout);
}

it("serializes simultaneous destination retries and conflicting native saves", async () => {
	const input = portableImport();
	const attempt = () => runStore("importHandoff", input);
	const [a, b] = await Promise.all([attempt(), attempt()]);
	expect([a.status, b.status].sort()).toEqual(["saved", "unchanged"]);
	expect(a.pin).toBe(b.pin);
	saveTask();
	const { writerRef } = claimed(importSelection(a.pin, id("f")));
	const update = { ...refresh(a), writerRef };
	const changes = await Promise.all(
		["first", "second"].map((nextAction) =>
			runStore("saveHandoff", { ...update, checkpoint: { nextAction, baseline: input.baseline } }),
		),
	);
	expect(changes.map((change) => change.status).sort()).toEqual(["saved", "stale"]);
	expect(taskIds()).toHaveLength(2);
});

const importSelection = (pin: string, turnRef: string) => ({
	pin,
	sessionRef: sender,
	turnRef,
	claimImport: () => true,
});
it("keeps the claimed import selected for its writer when that session owns a newer task", () => {
	const moved = saveImport();
	const native = saveTask();
	const turnRef = "e".repeat(64);
	const selection = importSelection(moved.pin, turnRef);
	expect(resume(selection)).toMatchObject({ status: "continued", taskId: moved.taskId });
	expect(active(sender)?.taskId).toBe(moved.taskId);
	const conflict = { pin: native.pin, sessionRef: sender, turnRef };
	expect(resume(conflict)).toEqual({ status: "stale" });
	expect(describeHandoff(scope, { home })).toMatchObject({ count: 2, pin: native.pin });
});

it("refuses new imports at reservation capacity without displacing a live retry", () => {
	freezeTime();
	const first = portableImport();
	for (let index = 0; index < 128; index++) {
		const saved = saveImport(index === 0 ? first : portableImport());
		retire(saved.pin);
	}
	expect(importBrief()).toEqual({ status: "limit" });
	expect(importBrief(first)).toEqual({ status: "retired" });
	vi.setSystemTime(first.expiresAt);
	expect(importBrief().status).toBe("saved");
});

it("persists one task across processes and opens the exact revision after refresh", async () => {
	const original = saveTask();
	const refreshed = saveChecked(reportFor(original));
	expect(refreshed).toMatchObject({ status: "saved", taskId: original.taskId });
	expect(refreshed.pin).not.toBe(original.pin);
	expectLatest(1, refreshed.pin);
	const { taskId } = original;
	const { pin } = refreshed;
	expect(active(sender)).toMatchObject({ taskId, pin, cursor: 1, checkpoint: revisionB });
	const answer = await runStore("openHandoff", { pin: original.pin });
	expect(answer).toMatchObject({ status: "available", checkpoint: revisionA });
	const state = catalogBytes();
	expect(state).not.toContain(revisionA.nextAction);
	expect(state).not.toContain(scope.repo);
});

it("isolates scope and prevents replay from reordering or restoring a retired task", () => {
	const first = saveTask();
	const report = reportFor(first);
	const refreshed = saveChecked(report);
	expect(refreshed.status).toBe("saved");
	const second = saveTask();
	expect(save(report)).toMatchObject({ status: "unchanged" });
	expectLatest(2, second.pin);
	for (const changed of [
		{ actorId: 78 },
		{ repoAccessEpoch: 2 },
		{ branch: "another-branch" },
		{ checkout: "another-checkout" },
		{ localInstallation: "e".repeat(64) },
	]) {
		const wrongScope = { ...scope, ...changed };
		const description = describeHandoff(wrongScope, { home, pin: first.pin });
		expect(description).toEqual({ status: "missing", count: 0 });
		expect(openPin(first.pin, wrongScope)).toEqual({ status: "missing" });
	}
	expect(retire(second.taskId)).toEqual({ status: "retired" });
	expectLatest(1, refreshed.pin);
	expect(retire(first.taskId)).toEqual({ status: "retired" });
	expect(save(report)).toEqual({ status: "retired" });
	expect(describeHandoff(scope, { home, pin: first.pin })).toEqual({ status: "retired", count: 0 });
	expect(describeHandoff(scope, { home })).toEqual({ status: "missing", count: 0 });
});

it("grants a fresh access epoch its own capacity while preserving old heads and retirement fences", () => {
	const original = saveChecked(authored);
	for (let i = 1; i < 16; i++) saveTask();
	expect(save(initial)).toEqual({ status: "limit" });
	for (const repoAccessEpoch of [2, 3]) {
		const rotated = { ...scope, repoAccessEpoch };
		const saved = saveChecked(authored, rotated);
		expect(saved.taskId).not.toBe(original.taskId);
		expect(taskIds(rotated)).toEqual([saved.taskId]);
		expect(openPin(original.pin, rotated)).toEqual({ status: "missing" });
		expect(retire(original.taskId, rotated)).toEqual({ status: "missing" });
		expect(retire(saved.taskId, rotated)).toEqual({ status: "retired" });
		expect(save(authored, rotated)).toEqual({ status: "retired" });
	}
	expect(openPin(original.pin)).toMatchObject({ checkpoint: revisionA });
	expect(save(authored)).toEqual({ ...original, status: "unchanged" });
});

it("deduplicates an authored retry and rejects transplanted or non-private checkpoint data", () => {
	const original = saveChecked(authored);
	expect(save(authored)).toEqual({ ...original, status: "unchanged" });
	const second = saveTask();
	const catalog = readCatalog();
	catalog.tasks[1].revisions[0].sealed = catalog.tasks[0].revisions[0].sealed;
	writeCatalog(catalog);
	expect(openPin(second.pin)).toEqual({ status: "invalidated" });
	expect(openPin(original.pin)).toMatchObject({ checkpoint: revisionA });
	chmodSync(catalogPath(), 0o644);
	expect(describeHandoff(scope, { home })).toEqual({ status: "invalidated", count: 0 });
});

it("lets a receiver claim the exact task head while its older pins stay immutable", () => {
	const original = saveTask();
	const pending = refresh(original);
	const receiver = "e".repeat(64);
	const own = claimed({ pin: original.pin, sessionRef: receiver });
	expect(own).toMatchObject({ taskId: original.taskId, pin: original.pin });
	expect(active(sender)).toBeUndefined();
	expect(active(receiver)).toMatchObject({ writerRef: own.writerRef, checkpoint: revisionA });
	const checkOriginal = () =>
		expect(openPin(original.pin)).toMatchObject({ sessionRef: sender, checkpoint: revisionA });
	checkOriginal();
	for (const sessionRef of [sender, receiver])
		expect(save({ ...pending, sessionRef })).toEqual({ status: "stale" });
	const received = { ...pending, sessionRef: receiver, writerRef: own.writerRef };
	const receivedHead = saveChecked(received);
	expect(resume({ pin: original.pin, sessionRef: sender })).toEqual({ status: "stale" });
	const staleReceiver = { ...received, expectedPin: receivedHead.pin, cursor: 2 };
	const observed = (writerRef: string) => ({ taskId: original.taskId, writerRef });
	const pin = receivedHead.pin;
	const back = claimed({ pin, sessionRef: sender, observed: observed(own.writerRef) });
	const again = claimed({
		pin,
		sessionRef: receiver,
		observed: observed(back.writerRef),
		handbackRef: back.handbackRef,
	});
	expect(again.writerRef).not.toBe(own.writerRef);
	expect(save(staleReceiver)).toEqual({ status: "stale" });
	checkOriginal();
});

it("mirrors exact checkout subsets and keeps a failed retirement pending across sibling acknowledgements", () => {
	const first = saveTask();
	const sibling = { ...scope, branch: "other-branch", checkout: "other-checkout" };
	const second = saveChecked({ ...initial, checkpoint: revisionB }, sibling);
	expect(save(initial, { ...scope, actorId: 78 }).status).toBe("saved");
	const manifest = handoffManifest(scope, { home });
	expect(manifest).toEqual({
		installationRef: expect.stringMatching(/^[\w-]{32}$/),
		sequence: 3,
		taskIds: [first.taskId],
	});
	expect(taskIds()).toEqual([first.taskId]);
	expect(handoffManifest({ ...scope, repoAccessEpoch: 2 }, { home })).toBeUndefined();
	const siblingSnapshot = () => handoffManifest(sibling, { home });
	const other = siblingSnapshot();
	expect(other).toMatchObject({ sequence: 3, taskIds: [second.taskId] });
	expect(siblingSnapshot()?.installationRef).not.toBe(manifest?.installationRef);
	expect(resume({ pin: first.pin, sessionRef: "e".repeat(64) }).status).toBe("continued");
	expect(handoffManifest(scope, { home })).toEqual(manifest);
	expect(retireHandoff(scope, undefined, { home })).toEqual({ status: "missing" });
	const key = catalogPath().replace(/\.json$/, ".key");
	chmodSync(key, 0o644); // Opening the payload would now fail.
	expect(retire(first.pin)).toEqual({ status: "retired" });
	const retired = handoffManifest(scope, { home });
	expect(retired).toEqual({ installationRef: manifest?.installationRef, sequence: 4, taskIds: [] });
	expect(handoffRetirementPending(sibling, { home })).toBe(true);
	const siblingManifest = siblingSnapshot();
	expect(acknowledgeHandoffManifest(sibling, siblingManifest, { home })).toBe(true);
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
	writeCatalog(catalog);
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
	writeCatalog(catalog);
	expect(handoffManifest(scope, { home })).toBeUndefined();
	expect(taskIds()).toEqual([task.taskId]);
	expect(openPin(task.pin)).toMatchObject({ checkpoint: revisionA });
	expect(saveChecked(refresh(task)).status).toBe("saved");
	expect(handoffManifest(scope, { home })).toMatchObject({ sequence: 2, taskIds: [task.taskId] });
});

it("serializes a writer transfer on either side of native edit admission", () => {
	const head = saveTask();
	const selection = select(head);
	const edit = { ...admission("e", "f", sender, id("a")), expected: head };
	expect(reserve(edit)).toBe("admitted");
	expect(resume(selection).status).toBe("unresolved");
	expect(active(sender)?.pin).toBe(head.pin);
	expect(settle(edit)).toBe("settled");
	const claim = claimed(selection);
	expect(resume(selection)).toMatchObject({ writerRef: claim.writerRef });
	expect(reserve(edit)).toBe("stale");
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
	expect(reserve(edit)).toBe("stale");
});

it("permits only read-only delivery when just the writer changed", () => {
	const head = saveTask();
	const observed = { taskId: head.taskId, writerSession: sender };
	const installDraft = vi.fn(() => true);
	const pending = { ...select(head, id("e"), id("f")), explicit: false, observed, installDraft };
	const owner = claimed({ ...select(head), explicit: false });
	const bytes = catalogBytes();
	expect(resume(pending)).toEqual({ status: "assigned", writerChanged: true });
	for (const changed of [
		{ observed: { ...observed, taskId: "different" } },
		{ observed: { ...observed, writerSession: receiver } },
		{ explicit: true },
		{ handbackRef: owner.handbackRef },
		{ turnRef },
		{ sessionRef: receiver },
	])
		expect(resume({ ...pending, ...changed })).toEqual({ status: "stale" });
	expect(catalogBytes()).toBe(bytes);
	saveChecked({ ...revision(head), sessionRef: receiver, writerRef: owner.writerRef });
	expect(resume(pending)).toEqual({ status: "stale" });
	expect(installDraft).not.toHaveBeenCalled();
});

it("keeps a claimed task alive when its former writer tries to close it during an edit", () => {
	const head = saveTask();
	const claim = claimed(select(head));
	const expected = { ...head, writerRef: claim.writerRef };
	const edit = { ...admission("e", "f", receiver), expected };
	expect(reserve(edit)).toBe("admitted");
	const close = (sessionRef: string) => retireHandoff(scope, head.pin, { home, sessionRef });
	expect(close(sender).status).toBe("stale");
	expect(close(receiver).status).toBe("stale");
	expect(active(receiver)?.pin).toBe(head.pin);
	expect(settle({ ...edit, writerRef: claim.writerRef })).toBe("settled");
	expect(close(sender).status).toBe("stale");
	expect(retireHandoff(scope, head.taskId, { home, sessionRef: sender }).status).toBe("stale");
	expect(close(receiver).status).toBe("retired");
});

it("attaches both origin reservations to the first checkpoint and repairs a lost save acknowledgment", () => {
	const origin = id("a");
	const authority = { origin, turnRef: id("1"), grantRef: id("2"), sessionRef: sender };
	const first = id("3");
	const second = id("4");
	for (const id of [first, second]) expect(reserve({ ...authority, id })).toBe("admitted");
	const creation = { ...initial, ...authority, eventId: origin, receiptId: first };
	const head = saveChecked(creation);
	expect(save(creation)).toEqual({ ...head, status: "unchanged" });
	const claim = select(head, "5".repeat(64), "6".repeat(64));
	expect(resume(claim)).toMatchObject({ status: "unresolved", receipt: second });
	const edit = { ...authority, ...revision(head), eventId: second, receiptId: second };
	const grantRef = id("7");
	expect(save({ ...edit, grantRef }).status).toBe("stale");
	expect(settle({ ...authority, id: second, grantRef })).toBe("stale");
	const next = saveChecked(edit);
	expect(next.taskId).toBe(head.taskId);
	expect(save(edit)).toEqual({ ...next, status: "unchanged" });
	expect(retire(head.pin).status).toBe("stale");
	const accepted = resume({ ...claim, pin: next.pin });
	expect(accepted.status).toBe("continued");
	expect(save(edit).status).toBe("stale");
	const pins = readCatalog().tasks[0].revisions.map((r: { pin: string }) => r.pin);
	expect(pins).toEqual([next.pin, head.pin]);
});

it.each(["before", "after"])("rejects the old writer %s the admitted receiver saves", (order) => {
	const original = saveTask();
	const sessionRef = receiver;
	const { writerRef } = claimed(select(original));
	const expected = { ...original, writerRef };
	const edit = admission("1", "2", sessionRef);
	expect(reserve({ ...edit, expected })).toBe("admitted");
	const late = () => expect(save(refresh(original)).status).toBe("stale");
	if (order === "before") late();
	const write = { ...revision(original), sessionRef, turnRef, writerRef };
	const saved = save({ ...write, receiptId: edit.id, eventId: edit.id });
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

const proof = { digest: id("f"), paths: 1, changes: [] };
const goalRef = id("1");
function stoppedWriter(
	imported = false,
	gaps?: ReturnType<typeof portableImport>["baseline"]["gaps"],
	scopeForWriter = scope,
) {
	const input = portableImport();
	if (gaps) input.baseline = { ...input.baseline, gaps };
	const checkpoint = {
		automatic: true,
		goalRef,
		baseline: { ...input.baseline, branch: scopeForWriter.branch },
	};
	const original = imported
		? saveImport(input)
		: saveChecked({ sessionRef: sender, cursor: 0, checkpoint }, scopeForWriter);
	let { pin } = original;
	const head = input.brief.head;
	const selectHead = (sessionRef: string, turn: string) => {
		const open = openPin(pin, scopeForWriter);
		if (open.status !== "available") throw new Error("Missing fixture");
		const observed = { taskId: original.taskId, writerRef: open.writerRef };
		const choice = select({ ...original, pin }, sessionRef, id(turn));
		return { ...choice, head, observed, ...(imported && { claimImport: () => true }) };
	};
	const selection = selectHead(receiver, turnRef[0]);
	const grant = claimed(selection, scopeForWriter);
	const options = { home, head, generation: "fixture", current: () => true };
	const recover = (review?: HandoffWriterReview, editProof = () => proof) => {
		const result = recoverHandoffWriter(scopeForWriter, { pin, review }, { ...options, editProof });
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
		expect(importBrief(input)).toEqual({ status: "unchanged", taskId, pin });
	const loser = () => resume(selectHead(fresh, "2"));
	expect(loser()).toMatchObject({ status: "assigned", recoverable: true });
	if (imported) retry(pin);
	const aged = readCatalog();
	aged.tasks[1].progressAt = 1;
	writeCatalog(aged);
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
	expect(openPin(pin).status).toBe("missing");
	expect(loser().status).toBe("stale");
	const drift = { ...selectHead(fresh, "3"), head: "f".repeat(40) };
	expect(resume(drift).status).toBe("stale");
	const repeat = { sessionRef: receiver, origin: id("3"), turnRef: id("4"), goalRef };
	if (imported) retry(currentPin);
	else
		expect(initializeHandoffDraft(scope, repeat, vi.fn(), { home })).toEqual({
			status: "assigned",
		});
	expect(active(receiver)).toBeUndefined();
	const writerRef = grant.writerRef;
	const old = { ...original, writerRef, sessionRef: receiver, turnRef };
	const edit = { ...old, id: id("3"), origin: id("4"), expected: old };
	expect(resume(selection).status).toBe("missing");
	expect(admitHandoff(scope, old, { home }).status).toBe("stale");
	expect(reserve(edit)).toBe("stale");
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
	expect(save(stale).status).toBe("stale");
	expect(recover(review()).status).toBe("recovered");
	for (const prior of [fresh, receiver])
		expect(resume(selectHead(prior, "7")).status).toBe("stale");
	const claim = claimed(selectHead(winner, "8"));
	expect(claim.writerRef).not.toBe(later.writerRef);
	const saved = saveChecked({ ...revision(claim), sessionRef: winner, writerRef: claim.writerRef });
	expect(saved.taskId).toBe(taskId);
	expect(saved.pin).not.toBe(pin);
	const other = openPin(sibling.pin);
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
	const base = admission("2", "3", fresh, id(taskless ? "a" : "1"));
	const edit = taskless ? base : { ...base, expected, writerRef: expected.writerRef };
	expect(reserve(edit)).toBe("admitted");
	expect(recover().status).toBe("blocked");
	expect(settle(edit)).toBe("settled");
	const pin = expected.pin;
	expect(openPin(pin)).toMatchObject({ currentPin: pin });
	expect(recover(version).status).toBe("stale");
});

function sealedTurn(branch = scope, legacy = false) {
	const cipher = handoffDraftCipher(branch, { home });
	if (!cipher) throw new Error("Missing fixture key");
	const group = digest([scope.localInstallation, scope.checkout]);
	const header = { binding: id("1"), group, ref: id("2"), expiresAt: Date.now() + 60000 };
	const name = `handoff-turn-${legacy ? sender : "v2-" + header.ref}.json`;
	const path = join(memoryRoot(), name);
	return (edits: object[], expected?: object, damaged = false) => {
		const draft = { origin: id("3"), expected, edits, completed: [] };
		const sealed = cipher.seal(header, draft);
		const record = damaged ? { scope: cipher.scopeDigest, sealed: sealed.slice(2) } : { sealed };
		writeFileSync(path, JSON.stringify({ ...header, ...record }), { mode: 0o600 });
		return path;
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
	writeCatalog(state);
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
	expect(reserve(edit)).toBe("admitted");
	expect(recover().status).toBe("blocked");
	expect(recover(version).status).not.toBe("recovered");
	const receipt = { ...edit, writerRef: grant.writerRef };
	expect(settle(receipt)).toBe("settled");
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
	writeCatalog(catalog);
	expect(recover().status).toBe("blocked");
	expect(readCatalog()).toEqual(catalog);
});

function legacyCatalog(version = 1) {
	return { ...readCatalog(), version };
}
function legacyDraft(head: Head, sessionRef: string, origin: string, completed: string[]) {
	const { taskId, pin } = head;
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
	const author = evidence === "wrong-post" ? sender : receiver;
	const eventId = digest(["codex", author, call, "PostToolUse"]);
	const write = { ...revision(head), sessionRef: receiver, writerRef, checkpoint };
	const updated = saveChecked({ ...write, eventId });
	const catalog = legacyCatalog();
	// 0.3.117 held the writer on the task, not in the sealed draft's expected pin.
	const owner = evidence === "wrong-writer" ? sender : receiver;
	catalog.tasks[0].writer = { sessionRef: owner, ref: writerRef };
	writeCatalog(catalog);
	const completed = evidence === "missing-post" ? [call, "unposted"] : [call];
	const envelope = legacyDraft(updated, receiver, digest(["made-up-receiver"]), completed);
	const result = reconcileLegacyHandoff(scope, owner, envelope, { home });
	expect(result?.status).toBe(evidence === "matched" ? "settled" : "unresolved");
	if (evidence !== "matched") {
		expect(catalogBytes()).toBe(JSON.stringify(catalog));
		return;
	}
	const upgraded = readCatalog().tasks[0];
	const settled = { pin: updated.pin, sessionRef: receiver, calls: 1 };
	expect(upgraded.legacySettlement).toMatchObject(settled);
	expect(upgraded.writer).toEqual(catalog.tasks[0].writer);
	const after = { ...checkpoint, progress: "after upgrade" };
	const update = { ...write, expectedPin: updated.pin, cursor: 2, checkpoint: after };
	expect(saveChecked(update).status).toBe("saved");
});

it.each([
	[1, true],
	[1, false],
	[2, true],
	[2, false],
] as const)("restores only the manual v1 owner (catalog %i, resume first %s)", (version, resumeFirst) => {
	const original = saveTask();
	const catalog = legacyCatalog(version);
	if (version !== 1) catalog.tasks[0].legacyWriter = true;
	writeCatalog(catalog);
	const update = refresh(original);
	expect(resume(select(original)).status).toBe("unresolved");
	for (const changed of [
		{ sessionRef: receiver },
		{ expectedPin: "x".repeat(32) },
		{ writerRef: "x".repeat(32) },
		{ receiptId: id("1") },
	])
		expect(save({ ...update, ...changed }).status).toBe("stale");
	expect(save({ ...update, checkpoint }).status).toBe("stale");
	expect(readCatalog()).toEqual(catalog);
	if (resumeFirst) {
		expect(resume({ ...select(original, sender), installDraft: () => false }).status).toBe("busy");
		expect(readCatalog()).toEqual(catalog);
	}
	const writerRef = resumeFirst ? claimed(select(original, sender)).writerRef : undefined;
	const saved = saveChecked({ ...update, writerRef });
	if (!resumeFirst) expect(claimed(select(saved, sender)).taskId).toBe(original.taskId);
	expect(taskIds()).toEqual([original.taskId]);
	const taskId = original.taskId;
	const prior = { taskId, currentPin: saved.pin, checkpoint: revisionA };
	expect(openPin(original.pin)).toMatchObject(prior);
	expect(openPin()).toMatchObject({ taskId, pin: saved.pin, checkpoint: revisionB });
	expect(readCatalog().tasks[0].legacyWriter).toBeUndefined();
});

it("checks the existing v1 writer reference and current sealed manual head", () => {
	const task = saveTask();
	const { writerRef } = claimed(select(task, sender));
	const catalog = legacyCatalog();
	catalog.tasks[0].writer = { sessionRef: sender, ref: writerRef };
	writeCatalog(catalog);
	const input = refresh(task);
	expect(save(input).status).toBe("stale");
	expect(saveChecked({ ...input, writerRef }).taskId).toBe(task.taskId);
});

it.each([
	"reservation",
	"v1 draft",
	"current draft",
	"compacted",
])("keeps the legacy manual owner fenced by an unresolved %s", (evidence) => {
	const task = saveTask();
	const edit = { ...admission("4", "5"), expected: task, expiresAt: Date.now() + 60000 };
	if (evidence === "reservation" || evidence === "compacted") {
		expect(reserve(edit)).toBe("admitted");
	} else {
		sealedTurn(scope, evidence === "v1 draft")([{ call: "in-flight" }], task);
	}
	const catalog = legacyCatalog();
	if (evidence === "compacted") catalog.reservations[0].expiresAt = Date.now() - 1;
	writeCatalog(catalog);
	if (evidence === "compacted") {
		const other = { ...scope, checkout: "another-checkout" };
		expect(reserve({ ...edit, expected: undefined }, other)).toBe("admitted");
		expect(readCatalog().reservations).toHaveLength(1);
	}
	const before = readCatalog();
	expect(resume(select(task, sender)).status).toBe("unresolved");
	expect(save(refresh(task)).status).toBe("stale");
	expect(readCatalog()).toEqual(before);
});

it.each([
	["resume", false],
	["refresh", false],
	["resume", true],
	["refresh", true],
] as const)("keeps an expired v1 draft fenced on %s (cleanup %s)", (action, cleanup) => {
	const now = freezeTime();
	const task = saveTask();
	const path = sealedTurn(scope, true)(
		[{ call: "in-flight", before: [["one.ts", id("a")]] }],
		task,
	);
	const before = legacyCatalog();
	writeCatalog(before);
	vi.setSystemTime(now + 60001);
	if (cleanup) discardHandoffCheckoutDrafts(home, scope.localInstallation, "other-checkout");
	if (action === "resume") expect(resume(select(task, sender)).status).toBe("unresolved");
	else expect(save(refresh(task)).status).toBe("stale");
	expect(readCatalog()).toEqual(before);
	if (cleanup) {
		const guard = JSON.parse(readFileSync(path, "utf8"));
		const cipher = handoffDraftCipher(scope, { home });
		expect(cipher?.open(guard, guard.sealed)).toBeUndefined();
		vi.setSystemTime(now);
		expect(cipher?.open(guard, guard.sealed)).toEqual({
			expected: { taskId: task.taskId },
			unresolved: true,
		});
		vi.setSystemTime(now + 60001);
	}
	discardHandoffCheckoutDrafts(home, scope.localInstallation, scope.checkout);
	expect(save(refresh(task)).status).toBe("saved");
});

function pick(...pins: string[]) {
	const head = "a".repeat(40);
	const options = { home, generation: "fixture", head, canOpen: true, current: () => true };
	const { version } = catalogHandoff(scope, { action: "list" }, options);
	return catalogHandoff(scope, { action: "select", pins, version }, options).status;
}

it("reclaims 2048 expired admissions and keeps unresolved tasks out of single and group selections", () => {
	const now = freezeTime();
	const busy = saveTask();
	const ready = saveTask();
	expect(pick(busy.pin, ready.pin)).toBe("ok");
	const { recover } = stoppedWriter();
	const other = { ...scope, checkout: "other-checkout" };
	const sibling = { ...scope, branch: "only-in-expired-row" };
	const unaffected = { ...scope, branch: "independent" };
	const unaffectedWriter = stoppedWriter(false, undefined, unaffected);
	const writeSibling = sealedTurn(sibling);
	writeSibling([{ call: "in-flight" }]);
	const deadline = { grantRef: id("3"), expiresAt: now + 100 };
	const bound = { ...admission("1", "4", sender, id("6")), ...deadline, expected: busy };
	const unbound = { ...admission("2", "7", sender, id("8")), ...deadline };
	expect(reserve(bound)).toBe("admitted");
	for (const target of [scope, sibling]) expect(reserve(unbound, target)).toBe("admitted");
	const full = readCatalog();
	while (full.reservations.length < 2048)
		full.reservations.push({ ...full.reservations[0], id: digest([full.reservations.length]) });
	writeCatalog(full);
	const next = { ...unbound, id: id("9"), expiresAt: now + 5000 };
	expect(reserve(next, other)).toBe("limit");
	vi.setSystemTime(now + 100);
	expect(settle(bound)).toBe("stale");
	expect(reserve(next, other)).toBe("admitted");
	const checkSelections = () => {
		expect(pick(busy.pin)).toBe("blocked");
		expect(pick(ready.pin, busy.pin)).toBe("blocked");
		expect(pick(ready.pin)).toBe("ok");
	};
	checkSelections();
	expect(readCatalog().version).toBe(7);
	expect(readCatalog().reservations).toMatchObject([{ id: next.id }]);
	expect(settle(next, other)).toBe("settled");
	expect(readCatalog().reservations).toEqual([]);
	checkSelections();
	expect(resume(select(busy, receiver, id("a")))).toMatchObject({
		status: "unresolved",
		reason: "compacted",
	});
	expect(retire(busy.taskId).status).toBe("stale");
	expect(recover().status).toBe("blocked");
	const review = unaffectedWriter.review();
	writeSibling([], undefined, true);
	expect(unaffectedWriter.recover(review).status).toBe("blocked");
	writeSibling([{ call: "in-flight" }]);
	expect(unaffectedWriter.recover(unaffectedWriter.review()).status).toBe("recovered");
	expect(recover().status).toBe("blocked");
	for (const edit of [bound, unbound]) {
		const retry = { ...edit, expiresAt: now + 5000 };
		expect(reserve(retry)).not.toBe("admitted");
		expect(settle(retry)).toBe("stale");
		const replay = { ...edit, receiptId: edit.id };
		const late =
			"expected" in edit
				? save({ ...replay, ...revision(busy) })
				: save({ ...replay, cursor: 0, checkpoint });
		expect(late.status).toBe("stale");
		const changed = { ...retry, id: id("b"), grantRef: id("c") };
		const install = vi.fn(() => true);
		expect(initializeHandoffDraft(scope, changed, install, { home })).toBe(false);
		expect(install).not.toHaveBeenCalled();
		expect(reserve(changed)).toBe("stale");
	}
	expect(discard(other)).toBe(true);
	checkSelections();
	expect(discard()).toBe(true);
	expect(pick(busy.pin)).toBe("ok");
	expect(readCatalog().version).toBe(7);
});

it("preserves undated and live edits and refuses reuse of an expired ID before capacity", () => {
	const now = freezeTime();
	const base = { sessionRef: sender, turnRef, origin: id("3") };
	const expired = { ...base, id: id("4"), expiresAt: now + 10 };
	const undated = { ...base, id: id("5") };
	const live = { ...base, id: id("6"), expiresAt: now + 5000 };
	for (const edit of [expired, undated, live]) expect(reserve(edit)).toBe("admitted");
	vi.setSystemTime(now + 10);
	expect(reserve({ ...expired, expiresAt: now + 5000 })).not.toBe("admitted");
	expect(readCatalog().reservations).toMatchObject([{ id: undated.id }, { id: live.id }]);
	for (const edit of [undated, live]) expect(settle(edit)).toBe("settled");
});

it("reclaims fenced no-change records before any task exists and protects live grants", () => {
	const now = freezeTime();
	const sibling = { ...scope, checkout: "another-checkout" };
	const dated = (i: number, ttl: number) => ({
		sessionRef: sender,
		origin: id("b"),
		turnRef: id("c"),
		id: String(i).padStart(64, "a"),
		grantRef: id("d"),
		expiresAt: now + ttl,
	});
	const complete = (target: typeof scope, i: number, ttl: number) => {
		const input = dated(i, ttl);
		expect(reserve(input, target)).toBe("admitted");
		expect(settle(input, target)).toBe("settled");
		expect(reserve(input, target)).toBe("completed");
	};
	for (let i = 0; i < 32; i++) complete(scope, i, 100);
	complete(scope, 40, 500);
	complete(sibling, 41, 500);
	const missing = dated(42, 100);
	expect(reserve(missing, sibling)).toBe("admitted");
	expect(Object.keys(readCatalog().noChange)).toHaveLength(34);
	vi.setSystemTime(now + 100);
	complete(sibling, 43, 500);
	expect(readCatalog().tasks).toEqual([]);
	expect(Object.keys(readCatalog().noChange)).toHaveLength(3);
	const checkMissing = () => {
		expect(readCatalog().reservations).toEqual([]);
		expect(reserve({ ...missing, expiresAt: now + 500 }, sibling)).not.toBe("admitted");
	};
	checkMissing();
	expect(reserve(dated(1, 100))).toBe("stale");
	expect(settle(dated(1, 100))).toBe("stale");
	expect(reserve(dated(40, 500))).toBe("completed");
	expect(discard()).toBe(true);
	expect(Object.keys(readCatalog().noChange)).toHaveLength(2);
	checkMissing();
	expect(reserve(dated(41, 500), sibling)).toBe("completed");
	expect(discard(sibling)).toBe(true);
	expect(Object.keys(readCatalog().noChange ?? {})).toHaveLength(0);
	expect(readCatalog().reservations).toEqual([]);
});

it("keeps a retired task's live no-op and ages undated no-ops once", () => {
	const began = freezeTime();
	const task = saveTask();
	const input = { ...admission("c", "e"), expected: task, expiresAt: began + 500 };
	expect(reserve(input)).toBe("admitted");
	expect(settle(input)).toBe("settled");
	const legacy = readCatalog();
	legacy.noChange["old-undated"] = true;
	writeCatalog(legacy);
	expect(retire(task.taskId).status).toBe("retired");
	expect(Object.keys(readCatalog().noChange)).toHaveLength(2);
	const legacyDeadline = readCatalog().noChange["old-undated"].expiresAt;
	expect(legacyDeadline).toBe(began + 30 * 60_000);
	vi.setSystemTime(began + 500);
	saveTask();
	expect(readCatalog().noChange).toEqual({ "old-undated": { expiresAt: legacyDeadline } });
	vi.setSystemTime(legacyDeadline);
	saveTask();
	expect(readCatalog().noChange).toEqual({});
});

it.each([
	"one-post",
	"unposted-call",
	"missing-envelope",
	"damaged-envelope",
])("requires authenticated positive proof before upgrading a legacy head (%s)", (evidence) => {
	const origin = "d".repeat(64);
	const native = saveChecked({ sessionRef: sender, eventId: origin, cursor: 0, checkpoint });
	const catalog = legacyCatalog();
	writeCatalog(catalog);
	const completed = evidence === "unposted-call" ? ["first", "unposted"] : ["first"];
	const envelope = legacyDraft(native, sender, origin, completed);
	if (evidence === "damaged-envelope") envelope.sealed = envelope.sealed.slice(1);
	expect(openPin(native.pin).status).toBe("available");
	expect(readCatalog().version).toBe(1);
	const legacyEnvelope = evidence === "missing-envelope" ? undefined : envelope;
	const selection = {
		...native,
		sessionRef: fresh,
		turnRef: winner,
		observed: { taskId: native.taskId },
	};
	const result = resume({ ...selection, legacyEnvelope });
	expect(result.status).toBe(evidence === "one-post" ? "continued" : "unresolved");
	const retained = readCatalog();
	expect(retained.tasks[0].revisions).toEqual(catalog.tasks[0].revisions);
	if (evidence === "one-post") {
		expect(retained.version).toBe(2);
		const settled = { pin: native.pin, sessionRef: sender, origin, calls: 1 };
		expect(retained.tasks[0].legacySettlement).toMatchObject(settled);
	} else expect(retained.tasks[0].writer).toBeUndefined();
});

it.each(
	kinds,
)("admits one of two native processes claiming an observed head (explicit %s)", async (explicit) => {
	const head = saveTask();
	const observed = { taskId: head.taskId };
	const claim = (sessionRef: string, turnRef: string, explicit: boolean) =>
		runStore("continueHandoff", { ...head, observed, explicit, sessionRef, turnRef });
	const results = await Promise.all([
		claim(receiver, id("1"), true),
		claim(id("d"), id("2"), explicit),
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
	expect(active("d".repeat(64))?.writerRef).toBe(other.writerRef);
});

it("retains replay protection in a full legacy catalog and admits edits when its window ends", () => {
	const now = freezeTime();
	const window = 30 * 60_000;
	const edit = admission("1", "2");
	expect(reserve(edit)).toBe("admitted");
	expect(settle(edit)).toBe("settled");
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
	expect(reserve(edit)).toBe("completed");
	vi.setSystemTime(now + 60_000);
	const fresh = { ...edit, id: "f".repeat(64) };
	expect(reserve(fresh)).toBe("admitted");
	vi.setSystemTime(now + window - 1);
	expect(reserve(edit)).toBe("completed");
	vi.setSystemTime(now + window);
	expect(reserve(edit)).toBe("admitted");
	expect(readCatalog().noChange).toEqual({});
	const ids = readCatalog().reservations.map((row: { id: string }) => row.id);
	expect(ids).toEqual([fresh.id, edit.id]);
});

const access = {
	actor: 67,
	tenantId: "fixture-tenant",
	installationId: 17,
	githubRepoId: 44,
	repoAccessEpoch: 1,
};
const HOUR = 60 * 60_000;
function keptPass(binding: unknown[] = ["made-up-token"]) {
	handoffDraftCipher(scope, { home, create: true });
	return handoffPass(scope.localInstallation, binding, { home });
}

it("keeps a passed check just under six hours, private and for one sign-in", () => {
	vi.useFakeTimers();
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const start = Date.now();
	const pass = keptPass();
	expect(pass.read()).toBeUndefined();
	const saved = pass.save({ ...access, canOpen: true } as typeof access, start);
	expect(pass.read()).toEqual({ id: saved?.id, scope: access, checkedAt: start });
	expect(keptPass(["other-token"]).read()).toBeUndefined();

	const directory = join(memoryRoot(), "handoff-v1");
	const passes = () => readdirSync(directory).filter((name) => name.startsWith("pass-"));
	const [file] = passes();
	const path = join(directory, file);
	expect(readFileSync(path, "utf8")).toMatch(/^[\w-]+$/);
	expect(file).not.toContain("made-up-token");

	vi.setSystemTime(start + 6 * HOUR - 30_001);
	expect(pass.read()?.checkedAt).toBe(start);
	vi.setSystemTime(start + 6 * HOUR - 30_000);
	expect(pass.read()).toBeUndefined();
	vi.setSystemTime(start - 1);
	expect(pass.read()).toBeUndefined();

	vi.setSystemTime(start + 7 * HOUR);
	utimesSync(path, new Date(start), new Date(start));
	keptPass(["next-token"]).save(access, Date.now());
	expect(passes()).toHaveLength(1);
	expect(passes()).not.toContain(file);
	writeFileSync(join(directory, passes()[0]), "damaged");
	expect(keptPass(["next-token"]).read()).toBeUndefined();
});

it("records the list it sent only on the check that sent it", () => {
	const pass = keptPass();
	const first = pass.save(access, Date.now());
	expect(pass.mark(first?.id ?? "", "list-a")).toBe(true);
	expect(pass.read()?.mirrored).toBe("list-a");
	const second = pass.save(access, Date.now());
	expect(pass.mark(first?.id ?? "", "list-b")).toBe(false);
	expect(pass.read()).toMatchObject({ id: second?.id });
	expect(pass.read()).not.toHaveProperty("mirrored");
});

it.each([
	["authority", 401, true],
	["authority", 403, true],
	["authority", 404, true],
	["mirror", 403, true],
	["count", 404, true],
	["authority", 429, false],
	["authority", 503, false],
	["mirror", 409, false],
] as const)("ends a kept check when %s answers %i: %s", async (operation, status, ends) => {
	const pass = keptPass();
	const started = Date.now() - 1;
	pass.save(access, started);
	const credentials = {
		access_token: "made-up",
		expires_at: new Date(Date.now() + HOUR).toISOString(),
		sse_url: `${PROJECT_MEMORY_ORIGIN}/sse`,
	};
	const options = {
		home,
		canSend: () => true,
		fetcher: async () => new Response(null, { status }),
	};
	const manifest = { installationRef: "a".repeat(32), sequence: 1, taskIds: [] };
	const request = {
		authority: () => requestHandoffAuthority(scope.repo, credentials, options),
		mirror: () => requestHandoffMirror(scope.repo, access, manifest, credentials, options),
		count: () => requestHandoffCount(scope.repo, access, [], credentials, options),
	}[operation];
	await expect(request()).rejects.toThrow();
	expect(pass.read()?.checkedAt).toBe(ends ? undefined : started);
	// An answer to a check that began before the refusal can't bring it back.
	pass.save(access, started);
	expect(Boolean(pass.read())).toBe(!ends);
});
