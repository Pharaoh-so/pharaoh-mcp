import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	acknowledgeHandoffManifest,
	acknowledgeLegacyHandoffManifest,
	activeHandoffTask,
	continueHandoff,
	describeHandoff,
	handoffManifest,
	handoffRetirementPending,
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

function saveTask() {
	const receipt = saveHandoff(
		scope,
		{ sessionRef: sender, cursor: 0, checkpoint: revisionA },
		{ home },
	);
	expect(receipt.status).toBe("saved");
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
