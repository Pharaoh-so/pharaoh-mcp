import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { encodePortableBrief, newPortableSalt } from "../project-memory/handoff-portable.mjs";
import {
	acknowledgeHandoffManifest,
	acknowledgeLegacyHandoffManifest,
	activeHandoffTask,
	continueHandoff,
	describeHandoff,
	handoffManifest,
	handoffRetirementPending,
	importHandoff,
	legacyHandoffManifest,
	localHandoffTaskIds,
	openHandoff,
	retireHandoff,
	saveHandoff,
} from "../project-memory/handoff-store.mjs";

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

function saveTask(destination = scope) {
	const receipt = saveHandoff(
		destination,
		{ sessionRef: sender, cursor: 0, checkpoint: revisionA },
		{ home },
	);
	if (receipt.status !== "saved") throw new Error("Expected a checkpoint receipt");
	return receipt;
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
	expect(continueHandoff(scope, { pin: saved.pin, sessionRef: sender }, { home }).status).not.toBe(
		"continued",
	);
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

it("serializes simultaneous destination retries and conflicting native saves", async () => {
	const module = new URL("../project-memory/handoff-store.mjs", import.meta.url).href;
	const input = portableImport();
	const run = async (method: string, arg: object) => {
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
	};
	const [a, b] = await Promise.all([run("importHandoff", input), run("importHandoff", input)]);
	expect([a.status, b.status].sort()).toEqual(["saved", "unchanged"]);
	expect(a.pin).toBe(b.pin);
	saveTask();
	const selection = {
		pin: a.pin,
		sessionRef: sender,
		turnRef: "f".repeat(64),
		claimImport: () => true,
	};
	const owned = continueHandoff(scope, selection, { home });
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
			run("saveHandoff", { ...update, checkpoint: { nextAction, baseline: input.baseline } }),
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
	expect(continueHandoff(scope, selection, { home })).toMatchObject({
		status: "continued",
		taskId: moved.taskId,
	});
	expect(activeHandoffTask(scope, sender, { home })?.taskId).toBe(moved.taskId);
	const conflict = { pin: native.pin, sessionRef: sender, turnRef };
	expect(continueHandoff(scope, conflict, { home })).toEqual({ status: "stale" });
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
	const refreshed = saveHandoff(
		scope,
		{
			sessionRef: sender,
			taskId: original.taskId,
			expectedPin: original.pin,
			eventId: "d".repeat(64),
			cursor: 1,
			checkpoint: revisionB,
		},
		{ home },
	);
	expect(refreshed).toMatchObject({ status: "saved", taskId: original.taskId });
	if (refreshed.status !== "saved") throw new Error("Expected a refresh receipt");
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
	const catalog = JSON.parse(readFileSync(catalogPath(), "utf8"));
	catalog.tasks[1].revisions[0].sealed = catalog.tasks[0].revisions[0].sealed;
	writeFileSync(catalogPath(), JSON.stringify(catalog));
	expect(openHandoff(scope, { pin: second.pin, home })).toEqual({ status: "invalidated" });
	expect(openHandoff(scope, { pin: original.pin, home })).toMatchObject({ checkpoint: revisionA });
	chmodSync(catalogPath(), 0o644);
	expect(describeHandoff(scope, { home })).toEqual({ status: "invalidated", count: 0 });
});

it("lets a receiver claim the exact task head while its older pins stay immutable", () => {
	const original = saveTask();
	const pending = {
		taskId: original.taskId,
		expectedPin: original.pin,
		sessionRef: sender,
		cursor: 1,
		checkpoint: revisionB,
	};
	const receiver = "e".repeat(64);
	const own = continueHandoff(scope, { pin: original.pin, sessionRef: receiver }, { home });
	if (own.status !== "continued") throw new Error("Expected the receiver to claim the head");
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
	const refresh = saveHandoff(
		scope,
		{ ...pending, sessionRef: receiver, writerRef: own.writerRef },
		{ home },
	);
	if (refresh.status !== "saved") throw new Error("Expected the receiver to refresh the head");
	expect(continueHandoff(scope, { pin: original.pin, sessionRef: sender }, { home })).toEqual({
		status: "stale",
	});
	const staleReceiver = {
		...pending,
		expectedPin: refresh.pin,
		sessionRef: receiver,
		writerRef: own.writerRef,
		cursor: 2,
	};
	const back = continueHandoff(scope, { pin: refresh.pin, sessionRef: sender }, { home });
	if (back.status !== "continued") throw new Error("Expected the sender to claim the current head");
	const again = continueHandoff(scope, { pin: refresh.pin, sessionRef: receiver }, { home });
	if (again.status !== "continued")
		throw new Error("Expected the receiver to reclaim the current head");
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
	expect(
		continueHandoff(scope, { pin: first.pin, sessionRef: "e".repeat(64) }, { home }).status,
	).toBe("continued");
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
	expect(acknowledgeHandoffManifest(scope, manifest, { home })).toBe(true);
	expect(handoffRetirementPending(sibling, { home })).toBe(true);
	expect(acknowledgeHandoffManifest(scope, retired, { home })).toBe(true);
	expect(handoffRetirementPending(sibling, { home })).toBe(false);
});

it("empties an older aggregate ref without re-sending any old task IDs", () => {
	const saved = saveTask();
	const catalog = JSON.parse(readFileSync(catalogPath(), "utf8"));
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
	const catalog = JSON.parse(readFileSync(catalogPath(), "utf8"));
	delete catalog.installationRef;
	delete catalog.tasks[0].group;
	writeFileSync(catalogPath(), JSON.stringify(catalog));
	expect(handoffManifest(scope, { home })).toBeUndefined();
	expect(localHandoffTaskIds(scope, { home })).toEqual([task.taskId]);
	expect(openHandoff(scope, { home, pin: task.pin })).toMatchObject({ checkpoint: revisionA });
	expect(
		saveHandoff(
			scope,
			{
				sessionRef: sender,
				taskId: task.taskId,
				expectedPin: task.pin,
				cursor: 1,
				checkpoint: revisionB,
			},
			{ home },
		).status,
	).toBe("saved");
	expect(handoffManifest(scope, { home })).toMatchObject({ sequence: 2, taskIds: [task.taskId] });
});
