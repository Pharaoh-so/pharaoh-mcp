import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeProjectMove, signProjectMove } from "../project-memory/handoff-portable.mjs";
import {
	closeHandoffTask,
	continueHandoff,
	type HandoffManagerTransaction,
	handoffRetirementTarget,
	localHandoffTaskIds,
	openHandoff,
	type ProjectAction,
	projectHandoff,
	recordHandoffResultReceipt,
	recoverHandoffWriter,
	reserveHandoffEdit,
	retireHandoff,
	saveHandoff,
	settleHandoffEdit,
	withHandoffManagerState,
} from "../project-memory/handoff-store.mjs";
import { runHandoffMove } from "../runtime/handoff-move.mjs";
import type { MoveSession } from "../runtime/handoff-move-command.mjs";

const faults = vi.hoisted(() => ({ rename: "", sync: 0 }));
vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		renameSync(from: string, to: string) {
			const fault = to.endsWith(".json") ? faults.rename : "";
			if (fault) faults.rename = "";
			if (fault === "before") throw new Error("before rename");
			fs.renameSync(from, to);
			if (fault === "after") throw new Error("lost acknowledgement");
		},
		fsyncSync(fd: number) {
			if (faults.sync && fs.fstatSync(fd).isDirectory()) {
				faults.sync--;
				throw new Error("interrupted directory sync");
			}
			fs.fsyncSync(fd);
		},
	};
});

const { selectMoveFile } = createRequire(import.meta.url)("../runtime/handoff-move-file.mjs");

function folders() {
	const home = mkdtempSync(join(realpathSync(tmpdir()), "made-up-project-"));
	onTestFinished(() => rmSync(home, { recursive: true, force: true }));
	const root = join(home, "checkout");
	mkdirSync(root);
	return { home, root, path: join(home, "project.move") };
}

it("refuses a readable-by-others project and checks permissions again after review", () => {
	const { root, path } = folders();
	if (process.platform === "win32") {
		expect(() => selectMoveFile(path, root, true)).toThrow();
		return;
	}
	writeFileSync(path, "fixture", { mode: 0o600 });
	chmodSync(path, 0o644);
	const input = selectMoveFile(path, root, true);
	try {
		expect(() => input.read()).toThrow();
		chmodSync(path, 0o600);
		expect(input.read().toString()).toBe("fixture");
		chmodSync(path, 0o640);
		expect(() => input.check()).toThrow();
	} finally {
		input.close();
	}
});

function operatorFixture() {
	const { home, root, path } = folders();
	const request = join(home, "request");
	const pin = "p".repeat(32);
	const ref = "r".repeat(32);
	const head = "d".repeat(40);
	const git = { repo: "fixture/made-up", githubRepoId: 42, branch: "main" };
	const taskScope = {
		...git,
		localInstallation: "e".repeat(64),
		actorId: 1,
		tenantId: 2,
		installationId: 3,
		repoAccessEpoch: 4,
		checkout: "fixture",
	};
	const identity = { ...git, head, root, worktreeId: taskScope.checkout, gaps: [] };
	const sender = generateKeyPairSync("ed25519");
	const recipient = generateKeyPairSync("ed25519");
	const common = { version: 2, ...git, direction: "export", generation: 1, predecessor: null };
	const challenge = signProjectMove(
		{ ...common, kind: "challenge", nonce: "k".repeat(32), assignment: null },
		recipient.privateKey,
	);
	const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
	const edits = { digest: "c".repeat(64), paths: 1, changes: [] };
	const message = signProjectMove(
		{
			...common,
			kind: "project",
			recipient: challenge.signer,
			destination: hash(encodeProjectMove(challenge)),
			head,
			assignment: ref,
			edits,
			nodes: [
				{
					id: "n".repeat(32),
					parentId: null,
					blockedBy: [],
					title: "Review parser",
					objective: "Run fixture",
					nextAction: "Check the result",
					reason: null,
					blocker: null,
					refs: ["index.ts"],
					result: null,
				},
			],
		},
		sender.privateKey,
	);
	const actions: string[] = [];
	let consumed = false;
	const project = vi.fn(({ action }: { action: string }) => {
		actions.push(action);
		switch (action) {
			case "pending":
			case "challenge":
				return { status: "challenge", message: challenge };
			case "prepare":
				return { status: "prepared", message, seal: "private" };
			case "park":
				expect(existsSync(path)).toBe(false);
				return { status: "parked", pin };
			case "retry":
				return { status: "parked", message, pin };
			case "lookup":
				if (!consumed) return { status: "waiting" };
				break;
			case "accept":
				consumed = true;
				break;
			default:
				throw new Error("Unknown move operation");
		}
		return { status: "accepted", pin, ref, state: "ready" };
	});
	const approveProject = vi.fn(async (_operation: string, _bytes: Buffer) => true);
	const operator = { approve: vi.fn(), edit: vi.fn(), approveProject, notice: vi.fn() };
	const expiresAt = Date.now() + 3600000;
	const receipt = vi.fn(async (digest: string, proof: unknown) => {
		const expected = { expiresAt, mac: hash(Buffer.from(digest)) };
		if (proof !== null && JSON.stringify(proof) !== JSON.stringify(expected))
			throw new Error("denied");
		return expected;
	});
	const editProof = vi.fn(() => edits);
	const session: MoveSession = {
		home,
		taskScope,
		generation: "fixture",
		current: () => true,
		identity: () => identity,
		sourceTreeVerified: () => true,
		capture: vi.fn(async () => ({
			version: 1 as const,
			branch: git.branch,
			head,
			worktreeId: "fixture",
			dirty: [],
			gaps: [],
			capturedAt: Date.now(),
		})),
		receipt,
		withConsent: (action) => action(),
		editProof,
		project,
	};
	const run = (
		operation: "challenge" | "export" | "import" | "retry",
		file = operation === "challenge" ? request : path,
	) =>
		runHandoffMove({
			operation: "project",
			project: operation,
			path: file,
			request,
			pin: operation === "export" || operation === "retry" ? pin : undefined,
			access: async () => session,
			operator,
		});
	return {
		path,
		request,
		pin,
		ref,
		actions,
		project,
		operator,
		approveProject,
		identity,
		receipt,
		session,
		editProof,
		edits,
		run,
	};
}

if (process.platform !== "win32") {
	it("reviews exact canonical files, parks before publication and resolves replay before stale Git comparisons", async () => {
		const { path, pin, ref, actions, approveProject, identity, receipt, editProof, run } =
			operatorFixture();
		expect(await run("challenge")).toMatchObject({ status: "challenge" });
		expect(await run("export")).toMatchObject({ status: "exported" });
		const bytes = readFileSync(path);
		expect(bytes.includes(approveProject.mock.calls[1][1])).toBe(true);
		expect(bytes.toString()).not.toContain("private");
		expect(bytes.toString()).not.toContain(pin);
		expect(actions).toEqual(["challenge", "pending", "prepare", "park"]);
		expect(await run("import")).toMatchObject({ status: "imported", pin, ref });
		expect(approveProject.mock.calls[2][1]).toEqual(approveProject.mock.calls[1][1]);
		editProof.mockClear();
		identity.head = "f".repeat(40);
		expect(await run("import")).toMatchObject({ status: "imported", pin, ref });
		expect(editProof).not.toHaveBeenCalled();
		expect(approveProject).toHaveBeenCalledTimes(3);
		expect(actions.slice(4)).toEqual(["lookup", "accept", "lookup"]);
		for (const [digest, proof] of receipt.mock.calls) {
			expect(digest).toMatch(/^[a-f0-9]{64}$/);
			if (proof !== null) expect(Object.keys(proof as object).sort()).toEqual(["expiresAt", "mac"]);
		}
	}, 15_000);

	it("leaves the sender writable on a denied request or changed edits during export review", async () => {
		const { actions, approveProject, receipt, path, edits, editProof, run } = operatorFixture();
		await run("challenge");
		receipt.mockRejectedValueOnce(new Error("wrong actor"));
		expect(await run("export")).toMatchObject({ status: "unavailable" });
		expect(actions).toEqual(["challenge", "pending"]);
		approveProject.mockImplementationOnce(async () => {
			editProof.mockReturnValue({ ...edits, digest: "f".repeat(64) });
			return true;
		});
		expect(await run("export")).toMatchObject({ status: "edits-mismatch" });
		expect(actions).not.toContain("park");
		expect(existsSync(path)).toBe(false);
	}, 15_000);

	it("refuses altered permissions or mismatched bytes before consuming a destination challenge", async () => {
		const { actions, approveProject, path, editProof, edits, run } = operatorFixture();
		await run("challenge");
		await run("export");
		editProof.mockReturnValueOnce({ ...edits, digest: "f".repeat(64) });
		expect(await run("import")).toMatchObject({ status: "edits-mismatch" });
		expect(approveProject).toHaveBeenCalledTimes(2);
		approveProject.mockImplementationOnce(async () => {
			chmodSync(path, 0o644);
			return true;
		});
		expect(await run("import")).toMatchObject({ status: "file-unavailable" });
		expect(actions).not.toContain("accept");
	}, 15_000);
	it("retries a failed file publication against the same parked bytes", async () => {
		const { run, path, actions, operator, pin, approveProject } = operatorFixture();
		await run("challenge");
		operator.notice.mockImplementationOnce((text: string) => {
			expect(text).toContain(pin);
			writeFileSync(path, "pre-existing");
		});
		expect(await run("export")).toMatchObject({ status: "file-unavailable" });
		expect(actions.at(-1)).toBe("park");
		expect(readFileSync(path, "utf8")).toBe("pre-existing");
		const fresh = `${path}.new`;
		expect(await run("retry", fresh)).toMatchObject({ status: "exported" });
		expect(approveProject.mock.calls[2][1]).toEqual(approveProject.mock.calls[1][1]);
		expect(readFileSync(fresh).includes(approveProject.mock.calls[1][1])).toBe(true);
		expect(actions.filter((a) => a === "park")).toHaveLength(1);
	}, 15_000);

	it("denies tampering, expiry, revoked consent and a changed account without consuming a move", async () => {
		const { run, path, actions, session, approveProject } = operatorFixture();
		await run("challenge");
		await run("export");
		const original = readFileSync(path, "utf8");
		writeFileSync(path, original.replace("Review parser", "Altered"));
		expect(await run("import")).toMatchObject({ status: "invalid-brief" });
		writeFileSync(path, original.replace(/"expiresAt":\d+/, '"expiresAt":1'));
		expect(await run("import")).toMatchObject({ status: "expired" });
		writeFileSync(path, original);
		session.current = () => false;
		expect(await run("import")).toMatchObject({ status: "unavailable" });
		expect(approveProject).toHaveBeenCalledTimes(2);
		session.current = () => true;
		approveProject.mockImplementationOnce(async () => {
			session.taskScope = { ...session.taskScope, actorId: 77 };
			return true;
		});
		expect(await run("import")).toMatchObject({ status: "unavailable" });
		expect(actions).not.toContain("accept");
	}, 15_000);
}

// Frozen from d842e0e92: readCatalog and the stable-ID path of endHandoff.
// That runtime checked the session only if a writer existed. Keep this fixture
// independent of today's ownership checks, including the returned-task guard.
function withdrawWithV4(file: string, taskId: string, sessionRef: string) {
	const catalog = JSON.parse(readFileSync(file, "utf8"));
	if (
		![1, 2, 3, 4].includes(catalog?.version) ||
		!Number.isSafeInteger(catalog.sequence) ||
		catalog.sequence < 0 ||
		!Array.isArray(catalog.tasks)
	)
		throw new Error("Invalid Handoff catalog.");
	const task = catalog.tasks.find((row: { id: string }) => row.id === taskId);
	if (!task || task.retiredAt) return "missing";
	if (
		task.parkedAt ||
		task.runningAt ||
		catalog.reservations?.some((row: { taskId: string }) => row.taskId === taskId) ||
		!/^[a-f0-9]{64}$/.test(sessionRef) ||
		(task.writer && task.writer.sessionRef !== sessionRef)
	)
		return "stale";
	catalog.tasks[catalog.tasks.indexOf(task)] = {
		scope: task.scope,
		id: task.id,
		group: task.group,
		retiredAt: ++catalog.sequence,
		revisions: task.revisions.map(({ pin }: { pin: string }) => ({ pin })),
	};
	writeFileSync(file, JSON.stringify(catalog));
	return "retired";
}

function stores(transferredEdit = false) {
	const head = "a".repeat(40);
	const index = `100644 ${"e".repeat(40)}`;
	const path = "fixture.ts";
	const digest = "d".repeat(64);
	const changes = transferredEdit ? [{ path, head: index, index, saved: `100644 ${digest}` }] : [];
	const edits = { digest: "b".repeat(64), paths: 3, changes };
	const expiresAt = Date.now() + 3600000;
	const side = (checkout: string, home = folders().home) => {
		const scope = {
			localInstallation: "f".repeat(64),
			tenantId: 3,
			installationId: 2,
			actorId: 1,
			githubRepoId: 4,
			repoAccessEpoch: 1,
			repo: "fixture/made-up",
			branch: "main",
			checkout,
		};

		const fileState = { staged: false, unstaged: true, untracked: false, functions: null };
		const dirty = transferredEdit ? [{ ...fileState, path, digest, indexEntry: index }] : [];
		const identity = { head, branch: "main", worktreeId: checkout };
		const baseline = { version: 1 as const, ...identity, capturedAt: Date.now(), dirty, gaps: [] };
		const transaction = (input: ProjectAction) =>
			projectHandoff(scope, input, { home, current: () => true });
		const offer = (from?: string, pin?: string) => {
			const draft = transaction({ action: "challenge", pin, from });
			if (draft.status !== "challenge" || draft.message?.kind !== "challenge")
				throw new Error("No challenge");
			const confirmed = transaction({
				action: "pending",
				message: draft.message,
				seal: draft.seal,
			});
			expect(confirmed.status).toBe("challenge");
			return draft.message;
		};
		const prepare = (pin: string, challenge: ReturnType<typeof offer>) => {
			const draft = transaction({ action: "prepare", pin, challenge, head, edits });
			if (draft.status !== "prepared" || draft.message?.kind !== "project" || !draft.seal)
				throw new Error(`Failed to prepare ${draft.status}`);
			const { message, seal } = draft;
			return {
				message,
				park: () => transaction({ action: "park", pin, challenge, message, seal, expiresAt }),
			};
		};
		const accept = (message: ReturnType<typeof prepare>["message"]) =>
			transaction({ action: "accept", message, expiresAt, baseline });
		const save = (n: number, links = {}, automatic = false) => {
			const sessionRef = String(n).padStart(64, "0");
			const checkpoint = {
				...(automatic && { automatic }),
				authored: { task: `Task ${n}`, nextAction: `Review fixture ${n}` },
				baseline,
			};
			const saved = saveHandoff(
				scope,
				{ sessionRef, cursor: 0, checkpoint, links, sourceClient: "claude-code" },
				{ home },
			);
			if (saved.status !== "saved") throw new Error("Seed failed");
			return { ...saved, sessionRef, checkpoint };
		};

		const release = (pin: string, interleave?: () => void) => {
			const editProof = () => edits;
			const options = { home, head, generation: "fixture", current: () => true, editProof };
			const apply = (duringReview?: () => void) => {
				const first = recoverHandoffWriter(scope, { pin }, options);
				if (first.status !== "review") throw new Error("Missing review");
				onTestFinished(first.review.close);
				duringReview?.();
				return recoverHandoffWriter(scope, { pin, review: first.review }, options);
			};
			if (interleave) expect(apply(interleave).status).toBe("stale");
			const result = apply();
			if (result.status !== "recovered") throw new Error("Missing release");
			return result;
		};
		const file = join(
			home,
			".pharaoh",
			"project-memory-client",
			"handoff-v1",
			`${scope.localInstallation}.json`,
		);
		const manager = <T>(fn: HandoffManagerTransaction<T>, write = false) =>
			withHandoffManagerState(
				scope,
				{ home, generation: "fixture", head, canOpen: true, current: () => true },
				write,
				fn,
			);
		return {
			scope,
			home,
			baseline,
			manager,
			file,
			catalog: () => JSON.parse(readFileSync(file, "utf8")),
			transaction,
			release,
			offer,
			prepare,
			accept,
			save,
			ids: () => localHandoffTaskIds(scope, { home }),
		};
	};
	const a = side("source");
	const b = side("destination");
	const childId = "c".repeat(32);
	const parent = a.save(1, { blockedBy: [childId] });
	const child = a.save(2, {
		logicalId: childId,
		parentId: parent.taskId,
		groupId: "g".repeat(32),
		interruptionId: "i".repeat(32),
	});
	return { side, a, b, parent, child, head, edits, expiresAt };
}

if (process.platform !== "win32") {
	it.each([
		"live_verified",
		"merged",
		"published",
		"local_commit",
		"finished",
		undefined,
	] as const)("parks a reviewed tree and preserves the child's completion across two round trips (%s)", (stage) => {
		const { side, a, b, parent, child } = stores();
		const request = b.offer(parent.pin);
		const transfer = a.prepare(parent.pin, request);
		expect(transfer.message.nodes[1]).toMatchObject({
			sourceClient: "claude-code",
			groupId: "g".repeat(32),
			interruptionId: "i".repeat(32),
		});
		expect(transfer.park().status).toBe("parked");
		expect(a.ids()).toEqual([]);
		expect(openHandoff(a.scope, { home: a.home, pin: child.pin }).status).toBe("retired");
		expect(
			saveHandoff(
				a.scope,
				{
					sessionRef: child.sessionRef,
					taskId: child.taskId,
					expectedPin: child.pin,
					cursor: 1,
					checkpoint: child.checkpoint,
				},
				{ home: a.home },
			).status,
		).not.toBe("saved");
		expect(side("other", b.home).accept(transfer.message).status).toBe("wrong-destination");
		expect(side("other").accept(transfer.message).status).toBe("wrong-destination");
		const accepted = b.accept(transfer.message);
		expect(accepted).toMatchObject({ status: "accepted", state: "ready" });
		if (!accepted.pin || !accepted.ref) throw new Error("No runnable task");
		expect(b.ids()).toHaveLength(2);
		const opened = openHandoff(b.scope, { home: b.home, pin: accepted.pin });
		if (opened.status !== "available") throw new Error("No matching task");
		expect(opened.checkpoint.imported?.nextAction).toBe("Review fixture 2");
		const sessionRef = "4".repeat(64);
		const claim = continueHandoff(
			b.scope,
			{ sessionRef, pin: opened.pin, turnRef: "5".repeat(64), claimImport: () => true },
			{ home: b.home },
		);
		if (claim.status !== "continued" || !claim.writerRef) throw new Error("Failed to claim");
		const work = saveHandoff(
			b.scope,
			{
				sessionRef,
				taskId: opened.taskId,
				expectedPin: opened.pin,
				writerRef: claim.writerRef,
				cursor: 1,
				checkpoint: {
					baseline: b.baseline,
					authored: { task: "Fixture", nextAction: "Publish result" },
				},
			},
			{ home: b.home },
		);
		if (work.status !== "saved") throw new Error("Failed to advance");
		expect(b.accept(transfer.message)).toMatchObject({ pin: work.pin });
		const close = closeHandoffTask(
			b.scope,
			{ taskId: work.taskId, pin: work.pin, writerRef: claim.writerRef },
			{ home: b.home },
		);
		if (close.status !== "finished") throw new Error("Did not finish");
		const external = stage && stage !== "finished" ? stage : undefined;
		const operationId = external ? "z".repeat(32) : close.closureId;
		const result = {
			summary: "Fixture result",
			reference: stage === "local_commit" ? "a".repeat(40) : "PR #42",
			...(external && { stage: external, operationId }),
		};
		const proof = { taskId: work.taskId, closureId: close.closureId, result };
		if (stage !== "finished")
			expect(recordHandoffResultReceipt(b.scope, proof, { home: b.home }).status).toBe("recorded");
		const pending = b.manager((_, store) => store.pendingExternal(store.task(work.taskId)));
		const live = stage === "live_verified";
		const state = live ? "ready" : "blocked";
		expect(b.accept(transfer.message).state).toBe(state);
		const back = b.prepare(accepted.ref, a.offer(undefined, parent.pin));
		expect(back.message.nodes[1]).toMatchObject({
			sourceClient: "claude-code",
			groupId: "g".repeat(32),
			interruptionId: "i".repeat(32),
		});
		expect(back.message.nodes[1].result).toEqual(stage === "finished" ? null : result);
		if (!external) expect(back.message.nodes[1].pendingOperationId).toBe(operationId);
		expect(back.park().status).toBe("parked");
		expect(b.ids()).toEqual([]);
		expect(b.accept(transfer.message)).toMatchObject({ state: "parked" });
		const returned = a.accept(back.message);
		expect(returned).toMatchObject({ status: "accepted", state });
		expect(b.manager((_, store) => store.task(work.taskId))).toBeUndefined();
		expect(recordHandoffResultReceipt(b.scope, proof, { home: b.home }).status).toBe("stale");
		expect(a.manager((_, store) => store.verifiedResult(store.task(child.taskId)))).toEqual(
			live ? result : null,
		);
		expect(a.catalog().version).toBe(5);
		expect(a.manager((_, store) => store.pendingExternal(store.task(child.taskId)))).toEqual(
			pending,
		);
		expect(a.ids()).toEqual([parent.taskId]);
		expect(a.accept(back.message)).toEqual(returned);
		expect(a.transaction({ action: "retry", pin: parent.pin }).status).not.toBe("parked");
		const current = handoffRetirementTarget(a.scope, parent.taskId, { home: a.home })?.pin;
		if (!current) throw new Error("Missing returned project");
		const requestAgain = b.offer(current);
		const next = a.prepare(current, requestAgain);
		const settled = a.catalog();
		const marked = a.catalog();
		marked.tasks[1].managerLaunch = "finishing";
		writeFileSync(a.file, JSON.stringify(marked));
		expect(next.park().status).toBe("in-flight");
		writeFileSync(a.file, JSON.stringify(settled));
		expect(next.park().status).toBe("parked");
		const second = b.accept(next.message);
		expect(second.state).toBe(state);
		expect(b.manager((_, store) => store.dependencyResult("c".repeat(32)))).toBe(live);
		if (!second.ref) throw new Error("Missing second assignment");
		// The same operation can acquire live evidence while it is away.
		const advance = stage === "merged" || stage === "finished";
		const latest = advance ? { ...result, operationId, stage: "live_verified" as const } : result;
		if (advance) {
			const { id: taskId, closureId } = b
				.catalog()
				.tasks.find((t: { parkedAt?: number; finishedAt?: number }) => !t.parkedAt && t.finishedAt);
			const receipt = { taskId, closureId, result: latest };
			const replaced = { ...receipt, result: { ...latest, operationId: "r".repeat(32) } };
			expect(recordHandoffResultReceipt(b.scope, replaced, { home: b.home }).status).toBe("stale");
			expect(recordHandoffResultReceipt(b.scope, receipt, { home: b.home }).status).toBe(
				"recorded",
			);
			expect(b.accept(next.message).state).toBe("ready");
		}
		const again = b.prepare(second.ref, a.offer(undefined, current));
		expect(again.message.nodes[1].result).toEqual(latest);
		expect(again.park().status).toBe("parked");
		const verified = latest.stage === "live_verified";
		expect(a.accept(again.message).state).toBe(verified ? "ready" : "blocked");
		expect(a.manager((_, store) => store.dependencyResult("c".repeat(32)))).toBe(verified);
		expect(a.manager((_, store) => store.pendingExternal(store.task(child.taskId)))).toEqual(
			verified ? null : pending,
		);
	});

	it("rechecks all revisions and reserves the destination before a competing root can park", () => {
		const { a, b, parent, child } = stores();
		const request = b.offer(parent.pin);
		const initial = a.prepare(parent.pin, request);
		const sibling = a.save(3);
		expect(() => a.prepare(sibling.pin, request)).toThrow("wrong-sender");
		const change = saveHandoff(
			a.scope,
			{
				sessionRef: child.sessionRef,
				taskId: child.taskId,
				expectedPin: child.pin,
				cursor: 1,
				checkpoint: { ...child.checkpoint, authored: { task: "Changed after review" } },
			},
			{ home: a.home },
		);
		expect(change.status).toBe("saved");
		expect(initial.park().status).toBe("stale");
		expect(a.ids()).toHaveLength(3);
		const current = a.prepare(parent.pin, request);
		expect(current.park().status).toBe("parked");
		expect(() => a.prepare(sibling.pin, request)).toThrow("wrong-sender");
		expect(a.ids()).toEqual([sibling.taskId]);
		expect(a.transaction({ action: "retry", pin: parent.pin })).toMatchObject({
			message: current.message,
		});
	});

	it("does not consume a request at capacity and prevents replay after retirement pruning", () => {
		const { a, b, parent } = stores();
		const existing = Array.from({ length: 15 }, (_, i) => b.save(10 + i));
		const transfer = a.prepare(parent.pin, b.offer(parent.pin));
		expect(transfer.park().status).toBe("parked");
		expect(b.accept(transfer.message).status).toBe("limit");
		expect(b.ids()).toEqual(existing.map((item) => item.taskId).sort());
		retireHandoff(b.scope, existing[0].pin, { home: b.home });
		expect(b.accept(transfer.message).status).toBe("accepted");
		expect(b.ids()).toHaveLength(16);
		for (const id of b.ids()) retireHandoff(b.scope, id, { home: b.home });
		for (let i = 0; i < 65; i++) retireHandoff(b.scope, b.save(i + 50).pin, { home: b.home });
		expect(b.accept(transfer.message)).toMatchObject({ status: "accepted", state: "retired" });
		expect(b.ids()).toEqual([]);
	}, 12_000);
}

if (process.platform !== "win32") {
	it.each(["move", "manage"])("can %s the recovered local task before the next edit", (action) => {
		const { a, b, head, edits } = stores();
		const seed = a.save(3, {}, true);
		const stopped = "5".repeat(64);
		const claim = { pin: seed.pin, sessionRef: stopped, turnRef: "6".repeat(64), explicit: true };
		expect(continueHandoff(a.scope, claim, { home: a.home }).status).toBe("continued");

		const { pin } = a.release(seed.pin);
		if (action === "move") {
			const challenge = b.offer(seed.pin);
			const request = a.transaction({ action: "prepare", pin, challenge, head, edits });
			expect(request.status).toBe("wrong-sender");
			const move = a.prepare(pin, b.offer(pin));
			expect(move.park().status).toBe("parked");
			expect(b.accept(move.message).status).toBe("accepted");
		} else {
			const opened = openHandoff(a.scope, { home: a.home, pin });
			if (opened.status !== "available") throw new Error("Missing head");
			const launch = { launchId: "fixture", generation: 0 };
			const assignment = { ...launch, id: seed.taskId, pin, writer: opened.writerRef };
			a.manager((ledger, store) => {
				const run = { id: "fixture", authority: store.authority, assignments: [assignment] };
				ledger.runs.push(run);
				expect(store.reserveWriter(run, assignment)).toBe(true);
				expect(store.expectSession(run, assignment, stopped)).toBe(false);
				expect(store.expectSession(run, assignment, "7".repeat(64))).toBe(true);
			}, true);
		}
		expect(a.catalog().version).toBe(6);
	});

	it.each([
		true,
		false,
	])("returns a recovered project and blocks the old holder (dirty %s)", (transferredEdit) => {
		const { a, b, head, edits, parent } = stores(transferredEdit);
		const transfer = a.prepare(parent.pin, b.offer(parent.pin));
		expect(transfer.park().status).toBe("parked");
		const accepted = b.accept(transfer.message);
		if (!accepted.pin || !accepted.ref) throw new Error("Missing import");
		const stopped = "5".repeat(64);

		const options = { home: b.home };
		const claim = (pin: string, sessionRef: string, turn: string) => {
			const input = { pin, sessionRef, turnRef: turn.repeat(64), claimImport: () => true };
			return continueHandoff(b.scope, input, options);
		};
		expect(claim(accepted.pin, stopped, "6").status).toBe("continued");
		const aged = b.catalog();
		for (const task of aged.tasks) task.progressAt = 1;
		writeFileSync(b.file, JSON.stringify(aged));
		const challenge = a.offer(undefined, parent.pin);
		expect(
			b.transaction({ action: "prepare", pin: accepted.ref, challenge, head, edits }).status,
		).toBe("in-flight");

		expect(b.catalog().version).toBe(5);
		b.release(accepted.pin, () => {
			// The v5 client replaces the catalog without changing the task.
			b.offer("x".repeat(32));
			expect(b.catalog().version).toBe(5);
		});
		const returned = b.prepare(accepted.ref, challenge);
		expect(returned.park().status).toBe("parked");
		expect(a.accept(returned.message).status).toBe("accepted");
		const current = handoffRetirementTarget(a.scope, parent.taskId, { home: a.home });
		if (!current) throw new Error("Missing returned task");
		const next = a.prepare(current.pin, b.offer(current.pin));
		expect(next.park().status).toBe("parked");
		const again = b.accept(next.message);
		if (!again.pin) throw new Error("Missing reimport");
		expect(b.catalog().tasks).toHaveLength(2);
		expect(b.accept(transfer.message).state).toBe("parked");
		expect(claim(again.pin, stopped, "7").status).toBe("stale");
		const nextOwner = claim(again.pin, "8".repeat(64), "9");
		if (nextOwner.status !== "continued") throw new Error("New claim refused");
		const close = closeHandoffTask(b.scope, nextOwner, { home: b.home });
		if (close.status !== "finished") throw new Error("New owner cannot close");

		const operationId = "a".repeat(32);
		const result = {
			summary: "Reviewed",
			reference: "PR #42",
			stage: "live_verified" as const,
			operationId,
		};
		const receipt = { taskId: nextOwner.taskId, closureId: close.closureId, result };
		expect(recordHandoffResultReceipt(b.scope, receipt, options).status).toBe("recorded");
		expect(b.catalog().version).toBe(6);
	});

	it("blocks a managed child at park, retry and return even while its running marker is absent", () => {
		const { a, b, parent, child, head, edits } = stores();
		const challenge = b.offer(parent.pin);
		const move = a.prepare(parent.pin, challenge);
		const launch = {
			id: child.taskId,
			parent: parent.taskId,
			pin: child.pin,
			generation: 0,
			launchId: "fixture",
		};
		const snapshot = a.catalog();
		expect(a.manager((_, store) => store.reserveWriter(store, launch), true)).toBe(true);
		expect(move.park().status).toBe("in-flight");
		const damaged = a.catalog();
		delete damaged.tasks[1].runningAt;
		writeFileSync(a.file, JSON.stringify(damaged));
		expect(move.park().status).toBe("in-flight");
		writeFileSync(a.file, JSON.stringify(snapshot));
		expect(move.park().status).toBe("parked");
		const { ref } = b.accept(move.message);
		if (!ref) throw new Error("Missing assignment");
		const back = b.prepare(ref, a.offer(undefined, parent.pin));
		expect(back.park().status).toBe("parked");
		const parked = a.catalog();
		parked.tasks[1].managerLaunch = "unsettled";
		writeFileSync(a.file, JSON.stringify(parked));
		expect(
			a.transaction({ action: "prepare", pin: parent.pin, challenge, head, edits }).status,
		).toBe("in-flight");
		expect(a.transaction({ action: "retry", pin: parent.pin }).status).toBe("in-flight");
		expect(a.transaction({ action: "challenge", pin: parent.pin }).status).toBe("in-flight");
		expect(a.accept(back.message).status).toBe("in-flight");
	});

	it("blocks a concurrent native reservation and recovers each publication boundary", () => {
		const { a, b, parent, child } = stores();
		const move = a.prepare(parent.pin, b.offer(parent.pin));
		const admission = {
			id: "e".repeat(64),
			origin: "f".repeat(64),
			turnRef: "d".repeat(64),
			sessionRef: child.sessionRef,
			expected: { pin: child.pin, taskId: child.taskId },
		};
		expect(reserveHandoffEdit(a.scope, admission, { home: a.home }).status).toBe("admitted");
		expect(move.park().status).toBe("in-flight");
		expect(settleHandoffEdit(a.scope, admission, { home: a.home }).status).toBe("settled");
		faults.rename = "before";
		expect(move.park().status).toBe("invalidated");
		expect(a.ids()).toHaveLength(2);
		faults.rename = "after";
		expect(move.park().status).toBe("parked");
		expect(a.ids()).toEqual([]);
		faults.sync = 2;
		expect(b.accept(move.message).status).toBe("invalidated");
		expect(faults.sync).toBe(0);
		const first = b.accept(move.message);
		expect(first).toMatchObject({ status: "accepted", state: "ready" });
		expect(b.accept(move.message)).toEqual(first);
		expect(b.ids()).toHaveLength(2);
	});

	it("only the selected sender can park work for the same receiving request", () => {
		const { a, b, parent, side, head, edits } = stores();
		const peer = side("source");
		const other = peer.save(1);
		const request = b.offer(parent.pin);
		expect(JSON.stringify(request)).not.toContain(parent.pin);
		expect(JSON.stringify(request)).not.toContain(other.pin);
		const denied = () =>
			peer.transaction({ action: "prepare", pin: other.pin, challenge: request, head, edits });
		expect(denied().status).toBe("wrong-sender");
		const transfer = a.prepare(parent.pin, request);
		expect(transfer.park().status).toBe("parked");
		expect(denied().status).toBe("wrong-sender");
		expect(peer.ids()).toEqual([other.taskId]);
		expect(b.accept(transfer.message).state).toBe("ready");
	});

	it("reissues lost files and accepts parked work after 140 abandoned requests", () => {
		const { a, b, parent } = stores();
		const first = b.offer(parent.pin);
		const move = a.prepare(parent.pin, first);
		expect(move.park().status).toBe("parked");
		const initial = b.catalog();
		for (let i = 0; i < 140; i++) b.offer(String(i).padStart(32, "z"));
		expect(b.catalog()).toEqual(initial);
		expect(b.offer(parent.pin)).toEqual(first);
		expect(b.accept(move.message).state).toBe("ready");
	}, 15000);

	it("compacts acknowledged returns, fences older writers and rejects spent generations", () => {
		const { a, b, parent } = stores();
		let pin = parent.pin;
		let initial: ReturnType<typeof a.prepare>["message"] | undefined;
		let lastRef: string | undefined;
		let highWater = 0;
		for (let i = 0; i < 12; i++) {
			const move = a.prepare(pin, b.offer(pin));
			if (i === 0) initial = move.message;
			expect(move.park().status).toBe("parked");
			if (lastRef) expect(b.transaction({ action: "retry", pin: lastRef }).status).toBe("parked");
			const accepted = b.accept(move.message);
			if (!accepted.ref) throw Error("transfer was not accepted");
			if (lastRef) expect(b.transaction({ action: "retry", pin: lastRef }).status).toBe("missing");
			expect(b.catalog().tasks).toHaveLength(2);
			expect(b.catalog().moves.sends).toHaveLength(0);
			const reply = b.prepare(accepted.ref, a.offer(undefined, pin));
			expect(reply.park().status).toBe("parked");
			expect(a.accept(reply.message).state).toBe("ready");
			lastRef = accepted.ref;
			const next = handoffRetirementTarget(a.scope, parent.taskId, { home: a.home })?.pin;
			if (!next) throw Error("returned parent is missing");
			pin = next;
			for (const store of [a, b]) {
				const state = store.catalog();
				expect(state.version).toBe(5);
				expect(state.moves.received).toHaveLength(1);
				expect(state.moves.sends).toHaveLength(store === a ? 0 : 1);
				expect(state.tasks).toHaveLength(2);
			}
			if (i === 1) highWater = JSON.stringify(b.catalog()).length;
			if (i > 1) expect(JSON.stringify(b.catalog()).length).toBeLessThan(highWater + 128);
		}
		if (!initial) throw Error("missing first transfer");
		expect(b.accept(initial).status).toBe("stale");
		expect(a.ids()).toHaveLength(2);
	}, 15000);

	it("refuses withdrawal by stable ID through the v4 reader after return and a manager write", () => {
		const { a, b, parent } = stores();
		const move = a.prepare(parent.pin, b.offer(parent.pin));
		expect(move.park().status).toBe("parked");
		const { ref } = b.accept(move.message);
		if (!ref) throw new Error("Missing project reference");
		const reply = b.prepare(ref, a.offer(undefined, parent.pin));
		expect(reply.park().status).toBe("parked");
		expect(a.accept(reply.message).status).toBe("accepted");
		const pin = handoffRetirementTarget(a.scope, parent.taskId, { home: a.home })?.pin;
		if (!pin) throw new Error("Missing returned task");
		expect(a.manager(() => true, true)).toBe(true);
		const saved = readFileSync(a.file);
		const catalog = a.catalog();
		expect(catalog.version).toBe(5);
		expect(() => withdrawWithV4(a.file, parent.taskId, parent.sessionRef)).toThrow(
			"Invalid Handoff catalog.",
		);
		expect(
			retireHandoff(a.scope, parent.taskId, { home: a.home, sessionRef: parent.sessionRef }).status,
		).toBe("stale");
		expect(readFileSync(a.file)).toEqual(saved);
		expect(openHandoff(a.scope, { home: a.home, pin })).toMatchObject({
			status: "available",
			taskId: parent.taskId,
		});
		// The same returned task, saved as v4, reproduces the erroneous retirement.
		const control = join(a.home, "made-up-v4-control.json");
		writeFileSync(control, JSON.stringify({ ...catalog, version: 4 }));
		expect(withdrawWithV4(control, parent.taskId, parent.sessionRef)).toBe("retired");
	});

	it("requires both prior key holders for return and rejects an expired replay", () => {
		const { a, b, parent, head, edits } = stores();
		const move = a.prepare(parent.pin, b.offer(parent.pin));
		expect(move.park().status).toBe("parked");
		const accepted = b.accept(move.message);
		if (!accepted.ref) throw new Error("Missing project reference");
		const challenge = a.offer(undefined, parent.pin);
		const { signer: _signer, signature: _signature, ...request } = challenge;
		const forgery = signProjectMove(request, generateKeyPairSync("ed25519").privateKey);
		if (forgery.kind !== "challenge") throw new Error("Expected challenge");
		expect(
			b.transaction({ action: "prepare", pin: accepted.ref, challenge: forgery, head, edits })
				.status,
		).toBe("stale");
		const reply = b.prepare(accepted.ref, challenge);
		const { signer: _holder, signature: _receipt, ...payload } = reply.message;
		const fake = signProjectMove(payload, generateKeyPairSync("ed25519").privateKey);
		if (fake.kind !== "project") throw new Error("Expected response");
		expect(a.accept(fake).status).toBe("stale");
		expect(reply.park().status).toBe("parked");
		expect(a.accept(reply.message).status).toBe("accepted");
		expect(
			a.transaction({
				action: "accept",
				message: reply.message,
				baseline: a.baseline,
				expiresAt: Date.now() - 1,
			}).status,
		).toBe("expired");
	});

	it("moves the same tree again and never revives an earlier generation", () => {
		const { a, b, parent } = stores();
		const move = a.prepare(parent.pin, b.offer(parent.pin));
		expect(move.park().status).toBe("parked");
		const claimed = b.accept(move.message);
		if (!claimed.ref) throw new Error("Missing reference");
		const back = b.prepare(claimed.ref, a.offer(undefined, parent.pin));
		expect(back.park().status).toBe("parked");
		a.accept(back.message);
		const current = handoffRetirementTarget(a.scope, parent.taskId, { home: a.home })?.pin;
		if (!current) throw new Error("Missing original task");
		const next = a.prepare(current, b.offer(current));
		expect(next.park().status).toBe("parked");
		const accepted = b.accept(next.message);
		if (!accepted.ref) throw new Error("Missing second reference");
		expect(a.accept(back.message).state).toBe("parked");
		const again = b.prepare(accepted.ref, a.offer(undefined, current));
		expect(again.park().status).toBe("parked");
		expect(a.accept(again.message).state).toBe("ready");
		expect(a.accept(back.message).state).toBe("parked");
		expect(a.ids()).toHaveLength(2);
	});

	it("races separate processes in two checkouts for one durable destination", async () => {
		const { a, b, parent, side, expiresAt } = stores();
		const other = side("alternate", b.home);
		const move = a.prepare(parent.pin, b.offer(parent.pin));
		expect(move.park().status).toBe("parked");
		const module = new URL("../project-memory/handoff-store.mjs", import.meta.url).href;
		const run = (store: typeof b) =>
			new Promise<{ status: string; pin?: string }>((resolve, reject) => {
				const child = execFile(
					process.execPath,
					[
						"--input-type=module",
						"-e",
						`
				import {readFileSync} from "node:fs";
				import {projectHandoff} from ${JSON.stringify(module)};
				const {scope,home,baseline,message,expiresAt}=JSON.parse(readFileSync(0,"utf8"));
				const result=projectHandoff(scope,{action:"accept",baseline,message,expiresAt},{home,current:()=>true});
				process.stdout.write(JSON.stringify(result));
			`,
					],
					(error, output) => (error ? reject(error) : resolve(JSON.parse(output))),
				);
				child.stdin?.end(
					JSON.stringify({
						scope: store.scope,
						home: store.home,
						baseline: store.baseline,
						message: move.message,
						expiresAt,
					}),
				);
			});
		const results = await Promise.all([run(b), run(other), run(b)]);
		expect(["busy", "wrong-destination"]).toContain(results[1].status);
		const accepted = b.accept(move.message);
		expect(accepted.status).toBe("accepted");
		for (const result of [results[0], results[2]])
			if (result.status !== "busy") expect(result).toEqual(accepted);
		expect(other.ids()).toEqual([]);
		expect(b.ids()).toHaveLength(2);
	});
}
