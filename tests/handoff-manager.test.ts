/// <reference types="./fixtures/handoff-supervision.d.ts" />

import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
	admitHandoffSpawn,
	claimHandoffWorker,
	createHandoffSupervisorService,
	recordHandoffEvent,
	recordHandoffSupervisorFailure,
	runHandoffManager,
	runInstalledHandoffManager,
	selectHandoffTasks,
} from "../runtime/handoff-manager.mjs";

it("requires service authorization even for status", async () => {
	await expect(
		runHandoffManager({ action: "status" }, { authorize: async () => null }),
	).rejects.toThrow("authorization");
});

const stateShape = { runs: [] };
const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "fictional-handoff-"));
	roots.push(root);
	const destination = join(root, "maple");
	mkdirSync(destination, { mode: 0o700 });
	const pin = "_R".repeat(16);
	const state = { runs: [] };
	const catalog = {
		currentGrant: () => true,
		bindWriter: () => true,
		reserveWriter: () => true,
		releaseUnstarted: () => true,
		task: (id: string) => ({ id, writer: { ref: "fictional" }, revisions: [{ pin }] }),
		validate: () => true,
		verifiedResult: () => null,
		pendingExternal: () => false,
		snoozed: () => false,
		canLaunch: () => true,
		verifyEvent: () => true,
		reviewedSettlement: () => false,
		settleOrigin: (a: { id: string; currentPin: string }) => ({
			taskId: a.id,
			previousPin: a.currentPin,
			pin: "X".repeat(32),
			baseline: "updated",
		}),
	};
	const starts: string[] = [];
	const entry = { id: "maple", pin, destination, generation: 1, dependencies: [] };
	const grant = {
		action: "dispatch",
		authority: "fictional-install",
		runId: "first",
		scopeDigest: "maple-scope",
		dispatchConsent: true,
		provider: "codex",
		selection: [entry],
	};
	const deps = {
		authorize: async (request: typeof grant) => request,
		transact: (update: (state: typeof stateShape, snapshot: typeof catalog) => unknown) =>
			update(state, catalog),
		read: (read: (value: typeof stateShape, snapshot: typeof catalog) => unknown) =>
			read(state, catalog),
		stop: async () => {},
		wake: async (_id: string, launch: string) => {
			const a = claimHandoffWorker(state, catalog, launch);
			if (a && admitHandoffSpawn(state, catalog, a)) starts.push(launch);
		},
	};
	return { state, catalog, grant, deps, starts };
}
type Fixture = ReturnType<typeof fixture>;
function competingGrant(grant: Fixture["grant"], sameTask: boolean) {
	const first = grant.selection[0];
	const second = sameTask ? { destination: join(first.destination, "other") } : { id: "birch" };
	return { ...grant, runId: "second", selection: [{ ...first, ...second }] };
}

function writerEvents(
	{ state, catalog, grant, starts }: Pick<Fixture, "state" | "catalog" | "grant" | "starts">,
	defaults: object,
) {
	const { id: taskId, destination, generation, pin } = grant.selection[0];
	const base = {
		launchId: starts[0],
		taskId,
		destination,
		generation,
		pin,
		session: "fictional-session",
		...defaults,
	};
	return (kind: string, more: object = {}) =>
		recordHandoffEvent(state, catalog, { kind, ...base, ...more });
}
it.each([
	"task",
	"destination",
])("allows one start when separate requests race on %s", async (conflict) => {
	const { grant, deps, starts } = fixture();
	const other = competingGrant(grant, conflict === "task");
	const replies = await Promise.allSettled([
		runHandoffManager(grant, deps),
		runHandoffManager(other, deps),
	]);
	expect(replies.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
	expect(starts).toHaveLength(1);
});
it("keeps uncertain ownership across pause, exit and recovery", async () => {
	const { grant, deps, starts, state, catalog } = fixture();
	await runHandoffManager(grant, deps);
	await runHandoffManager({ ...grant, action: "recover" }, deps);
	expect(starts).toHaveLength(1);
	const event = writerEvents(
		{ state, catalog, grant, starts },
		{ operationId: "first-edit", digest: "edit", receipt: "saved" },
	);
	event("bind");
	event("opened");
	event("admit");
	await runHandoffManager({ ...grant, action: "pause" }, deps);
	expect(() => event("admit")).toThrow();
	event("exit");
	expect(() => event("handback")).toThrow();
	event("settle");
	expect(() => event("handback")).toThrow();
	await runHandoffManager({ ...grant, action: "recover" }, deps);
	expect(starts).toHaveLength(1);
});

function leaves(grant: ReturnType<typeof fixture>["grant"], length: number) {
	const first = grant.selection[0];
	return Array.from({ length }, (_, i) => ({
		...first,
		id: "leaf-" + i,
		destination: join(first.destination, String(i)),
	}));
}

it("keeps ten batch reservations queued until the worker budget can cover a launch", async () => {
	const { grant, deps, starts, state, catalog } = fixture();
	const batch = { ...grant, selection: leaves(grant, 10), batch: { input: { op: "start" } } };
	let ready = false;
	const reserve = vi.fn(() => ready);
	const scheduled = { ...deps, window: { reserve } };
	const deferred = await runHandoffManager(batch, scheduled);
	expect(starts).toEqual([]);
	expect(deferred.assignments.every((a) => a.phase === "reserved")).toBe(true);
	ready = true;
	const recover = { ...batch, action: "recover" };
	const wakes: string[] = [];
	const pending = {
		...scheduled,
		wake: async (_id: string, launch: string) => {
			wakes.push(launch);
		},
	};
	await runHandoffManager(recover, pending);
	await runHandoffManager(recover, pending);
	expect(wakes).toEqual([deferred.assignments[0].launchId]);
	await deps.wake(grant.runId, wakes[0]);
	await runHandoffManager(recover, scheduled);
	expect(starts).toEqual(wakes);
	expect(claimHandoffWorker(state, catalog, deferred.assignments[1].launchId)).toBeUndefined();
});

it("keeps the same writer through two transient pre-spawn windows, never replays an uncertain spawn", async () => {
	const { grant, state, catalog, deps } = fixture();
	const observed = { ...catalog, supervisorAuthorized: () => true };
	const batch = { ...grant, batch: { input: { op: "start" } } };
	const launches: string[] = [];
	const admitted: string[] = [];
	const runtime = {
		...deps,
		window: { reserve: () => true },
		transact: (op: (s: typeof state, c: typeof observed) => unknown) => op(state, observed),
		wake: async (_run: string, id: string) => {
			launches.push(id);
			const supervisor = createHandoffSupervisorService(id, runtime);
			const assignment = await supervisor.claim();
			expect(assignment).toBeDefined();
			const transient = Object.assign(new Error("busy"), { status: 503 });
			if (launches.length < 3) {
				await supervisor.recordFailure(assignment, true, transient);
				return;
			}
			expect(await supervisor.admitSpawn()).toBe(true);
			admitted.push(id);
			await supervisor.recordFailure(assignment, false, transient);
		},
	};
	await runHandoffManager(batch, runtime);
	const recover = { ...batch, action: "recover" };
	await runHandoffManager(recover, runtime);
	await runHandoffManager(recover, runtime);
	const result = await runHandoffManager(recover, runtime);
	expect(launches).toHaveLength(3);
	expect(new Set(launches).size).toBe(1);
	expect(admitted).toEqual([launches[0]]);
	expect(result.assignments[0]).toMatchObject({
		spawnAdmitted: true,
		failure: "supervision_uncertain",
	});
	expect(result.assignments[0].released).toBeFalsy();
});

it.each([
	"revoked",
	"cancelled",
])("checks for %s access after waiting and before revealing work", async (reason) => {
	let budget = 60000;
	const access = vi.fn(async () => {
		throw new Error(reason);
	});
	const wake = vi.fn();
	const wait = vi.fn(async () => {});
	const current = vi.fn(() => true);
	const services = {
		access,
		wake,
		preflight: vi.fn(),
		nativeSessionRef: "a".repeat(64),
		window: { delay: () => budget, wait },
		current,
	};
	const request = { action: "batch", op: "wait", grant: "w".repeat(32) } as const;
	const cooling = await runInstalledHandoffManager(request, services);
	expect(cooling.status).toBe("waiting");
	expect(cooling.tasks).toBeUndefined();
	expect(access).not.toHaveBeenCalled();
	wait.mockImplementationOnce(async () => {
		budget = 0;
		if (reason === "cancelled") current.mockReturnValue(false);
	});
	const result = await runInstalledHandoffManager(request, services);
	expect(result.tasks).toBeUndefined();
	expect(wake).not.toHaveBeenCalled();
	expect(access).toHaveBeenCalledTimes(reason === "revoked" ? 1 : 0);
});

it("recovers after four starts and leaves a fifth queued", async () => {
	const { grant, deps, starts } = fixture();
	const selection = leaves(grant, 5);
	await expect(
		runHandoffManager(
			{ ...grant, selection },
			{
				...deps,
				wake: async (id: string, launch: string) => {
					await deps.wake(id, launch);
					if (starts.length === 4) throw new Error("coordinator interrupted");
				},
			},
		),
	).rejects.toThrow("interrupted");
	await runHandoffManager({ ...grant, action: "recover" }, deps);
	expect(new Set(starts).size).toBe(4);
	expect(starts.length).toBe(4);
});
it("wakes the fifth worker after a confirmed exit while retaining all writer fences", async () => {
	const { grant, state, catalog, deps } = fixture();
	const selection = leaves(grant, 5);
	const observed = { ...catalog, supervisorAuthorized: () => true };
	const owners = new Map<string, ReturnType<typeof createHandoffSupervisorService>>();
	const runtime = {
		...deps,
		transact: (op: (s: typeof state, c: typeof observed) => unknown) => op(state, observed),
		read: (op: (s: typeof state, c: typeof observed) => unknown) => op(state, observed),
		wake: async (_run: string, launchId: string) => {
			const owner = createHandoffSupervisorService(launchId, runtime);
			const a = await owner.claim();
			if (!a) return;
			expect(await owner.admitSpawn()).toBe(true);
			const row = selection.find((entry) => entry.id === a.id);
			if (!row) throw new Error("Unexpected manager task");
			const base = {
				launchId,
				taskId: a.id,
				destination: row.destination,
				generation: 1,
				pin: a.pin,
				session: launchId,
			};
			recordHandoffEvent(state, observed, { ...base, kind: "bind" });
			recordHandoffEvent(state, observed, { ...base, kind: "opened" });
			owners.set(a.id, owner);
		},
	};
	await runHandoffManager({ ...grant, selection }, runtime);
	expect([...owners.keys()]).toEqual(selection.slice(0, 4).map((a) => a.id));
	const first = owners.get("leaf-0");
	if (!first) throw Error("Missing first worker");
	await first.recordExit(null, { code: 0, exitSignal: null });
	expect([...owners.keys()]).toEqual(selection.map((a) => a.id));
	const report = await runHandoffManager({ ...grant, action: "status" }, runtime);
	expect(report.assignments.every((a) => !a.released)).toBe(true);
	expect(report.assignments[0]).toMatchObject({ exit: { code: 0, signal: null } });
	await expect(
		runHandoffManager({ ...grant, runId: "competing", selection: [selection[0]] }, runtime),
	).rejects.toThrow("assignment conflict");
});
it("reopens the original verified proof on replay", async () => {
	const { grant, deps, starts, catalog } = fixture();
	const proof = { taskId: grant.selection[0].id, liveReceipt: "fictional-receipt" };
	const verified = { ...catalog, verifiedResult: () => proof };
	const state = { runs: [] };
	const adapter = {
		...deps,
		transact: (update: (state: typeof stateShape, snapshot: typeof verified) => unknown) =>
			update(state, verified),
		read: (read: (value: typeof stateShape, snapshot: typeof catalog) => unknown) =>
			read(state, catalog),
	};
	await runHandoffManager(grant, adapter);
	await runHandoffManager(grant, adapter);
	const result = await runHandoffManager({ ...grant, action: "status" }, adapter);
	expect(result.assignments[0].proof).toEqual(proof);
	expect(starts).toEqual([]);
});

const execute = promisify(execFile);

it.each([
	"origin",
	"destination",
])("serializes independent manager processes competing for one %s", async (conflict) => {
	const { grant } = fixture();
	const root = grant.selection[0].destination;
	const ledger = join(root, "state.json");
	const starts = join(root, "starts.log");
	const script = join(root, "dispatcher.mjs");
	writeFileSync(ledger, JSON.stringify({ runs: [] }));
	writeFileSync(starts, "");
	const manager = new URL("../runtime/handoff-manager.mjs", import.meta.url).href;
	const local = new URL("../project-memory/local.mjs", import.meta.url).href;
	writeFileSync(
		script,
		`
		import {runHandoffManager,claimHandoffWorker} from ${JSON.stringify(manager)};
		import {withLocalStateLock,atomicWrite} from ${JSON.stringify(local)};
		import {readFileSync} from "node:fs";
		import {execFileSync} from "node:child_process";
		const [root,ledger,starts,encoded]=process.argv.slice(2);
		const grant=JSON.parse(encoded);
		const catalog={currentGrant:()=>true,reserveWriter:()=>true,releaseUnstarted:()=>true,task:id=>({id,revisions:[{pin:grant.selection[0].pin}],writer:{ref:"fictional"}}),
			validate:()=>true,canLaunch:()=>true,verifiedResult:()=>null,pendingExternal:()=>false,snoozed:()=>false};
		function transact(fn) {
			for(let i=0;i<100;i++){
				const result=withLocalStateLock(root,"fixture",()=>{
					const state=JSON.parse(readFileSync(ledger,"utf8"));
					const value=fn(state,catalog);
					atomicWrite(ledger,JSON.stringify(state));
					return {value};
				});
				if(result)return result.value;
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5);
			}
			throw new Error("fixture lock timed out");
		}
		try {
			await runHandoffManager(grant,{authorize:async()=>grant,transact,
				wake:async (_,launch)=>{if(transact((s,c)=>claimHandoffWorker(s,c,launch))) execFileSync(process.execPath,["-e","require('node:fs').appendFileSync(process.argv[1],process.argv[2]+String.fromCharCode(10))",starts,launch],{cwd:root});}
			});
		} catch(error){if(error.message!=="assignment conflict")throw error;}
	`,
	);
	const second = competingGrant(grant, conflict === "origin");
	await Promise.all(
		[grant, second].map((request) =>
			execute(process.execPath, [script, root, ledger, starts, JSON.stringify(request)]),
		),
	);
	expect(JSON.parse(readFileSync(ledger, "utf8")).runs).toHaveLength(1);
	expect(readFileSync(starts, "utf8").trim()).toMatch(/^[a-f0-9-]{36}$/);
});

it("keeps an unresolved external operation pending until independent live proof", async () => {
	const { grant, deps, catalog, starts } = fixture();
	const state = { runs: [] };
	const external = { operationId: "fictional-release", stage: "merged" };
	const receipts = new Map<string, typeof external>();
	let publications = 0;
	function existingReleaseHarness() {
		publications++;
		receipts.set(external.operationId, external);
		throw new Error("lost external response");
	}
	expect(existingReleaseHarness).toThrow("lost external response");
	let proof: { id: string; live: string } | null = null;
	const observed = {
		...catalog,
		pendingExternal: () => receipts.get(external.operationId),
		verifiedResult: () => proof,
	};
	const service = {
		...deps,
		transact: (fn: (s: typeof state, c: typeof observed) => unknown) => fn(state, observed),
	};
	const selection = ["maple", "cedar"].map((id) => ({
		...grant.selection[0],
		id,
		destination: undefined,
	}));
	const request = { ...grant, selection };
	const pending = await runHandoffManager(request, service);
	expect(pending.assignments.map((a: { phase: string }) => a.phase)).toEqual([
		"awaiting_result",
		"awaiting_result",
	]);
	await runHandoffManager({ ...request, runId: "second" }, service);
	expect(pending.assignments[0]).toMatchObject({ phase: "awaiting_result", external });
	await runHandoffManager({ ...grant, action: "recover" }, service);
	proof = { id: "maple", live: "independent receipt" };
	const recovered = await runHandoffManager({ ...grant, action: "recover" }, service);
	expect(recovered.assignments[0]).toMatchObject({ phase: "verified", proof });
	expect(publications).toBe(1);
	expect(starts).toHaveLength(0);
});

it("completes reviewed handback once after two exact origin saves", async () => {
	const { grant, deps, starts, state, catalog } = fixture();
	await runHandoffManager(grant, deps);
	let transfers = 0;
	const service = {
		...catalog,
		reviewedSettlement: () => true,
		transferWriter: () => {
			transfers++;
			return true;
		},
	};
	const event = writerEvents({ state, catalog: service, grant, starts }, { observedAt: 1 });
	event("bind");
	event("opened");
	for (const id of ["one", "two"]) {
		const edit = { operationId: id, digest: `digest-${id}`, receipt: `receipt-${id}` };
		event("admit", edit);
		const first = event("settle", edit);
		expect(event("settle", edit)).toEqual(first);
	}
	event("provider_failure", { reason: "verified-usage-limit" });
	expect(() => event("handback")).toThrow();
	event("exit", { code: 1 });
	expect(event("handback").phase).toBe("returned");
	expect(() => event("handback")).toThrow();
	expect(transfers).toBe(1);
});

it("uses recorded membership for group recovery and preserves explicit leaves", () => {
	const members = [{ id: "maple" }, { id: "birch", parent: "maple" }, { id: "cedar" }];
	expect(selectHandoffTasks(members, { kind: "all" }, false)).toEqual([]);
	expect(selectHandoffTasks(members, { kind: "subtree", id: "maple" }, true)).toEqual([
		"maple",
		"birch",
	]);
	expect(selectHandoffTasks(members, { kind: "leaves", ids: ["birch"] }, false)).toEqual(["birch"]);
});

it("races recovery of a selected dependent without starting its outside prerequisite", async () => {
	const { grant, deps, state, catalog, starts } = fixture();
	const selection = [{ ...grant.selection[0], dependencies: ["cedar"] }];
	let proved = false;
	const snapshot = {
		...catalog,
		verifiedResult: (task: { id: string }) =>
			task.id === "cedar" && proved ? { taskId: "cedar" } : null,
	};
	const svc = {
		...deps,
		transact: (op: (s: typeof state, c: typeof snapshot) => unknown) => op(state, snapshot),
		wake: async (_run: string, id: string) => {
			const a = claimHandoffWorker(state, snapshot, id);
			if (a && admitHandoffSpawn(state, snapshot, a)) starts.push(a.id);
		},
	};
	await runHandoffManager({ ...grant, selection }, svc);
	expect(starts).toEqual([]);
	proved = true;
	await Promise.all(
		[1, 2].map((requestId) => runHandoffManager({ ...grant, action: "recover", requestId }, svc)),
	);
	expect(starts).toEqual(["maple"]);
});

it("denies a third checkout, a stale generation and a different session before edit admission", async () => {
	const { grant, deps, state, starts, catalog } = fixture();
	await runHandoffManager(grant, deps);
	const event = writerEvents({ state, catalog, grant, starts }, { session: "fictional-owner" });
	event("bind");
	event("opened");
	for (const change of [
		{ session: "fictional-other" },
		{ generation: 0 },
		{ destination: join(grant.selection[0].destination, "third") },
	]) {
		const edit = { digest: "fake-edit", operationId: "never-admitted" };
		expect(() => event("admit", { ...edit, ...change })).toThrow();
	}
	const status = await runHandoffManager({ ...grant, action: "status" }, deps);
	expect(status.assignments[0].operations).toEqual([]);
});

it("allows only the claiming supervisor to admit a spawn and record its exit", async () => {
	const { grant, deps, state, catalog } = fixture();
	const observed = { ...catalog, supervisorAuthorized: () => true };
	const runtime = {
		...deps,
		transact: (op: (s: typeof state, c: typeof observed) => unknown) => op(state, observed),
		read: (op: (s: typeof state, c: typeof observed) => unknown) => op(state, observed),
		wake: async () => {},
	};
	const run = await runHandoffManager(grant, runtime);
	const id = run.assignments[0].launchId;
	const owner = createHandoffSupervisorService(id, runtime);
	const observer = createHandoffSupervisorService(id, runtime);
	expect(await owner.claim()).toBeTruthy();
	expect(await observer.claim()).toBeUndefined();
	expect(await observer.admitSpawn()).toBe(false);
	expect(await owner.admitSpawn()).toBe(true);
	await owner.recordExit(null, { code: 0, exitSignal: null });
	expect(await owner.continueSupervision()).toBe(false);
	const status = await runHandoffManager({ ...grant, action: "status" }, runtime);
	expect(status.assignments[0]).toMatchObject({ released: false, exit: { code: 0, signal: null } });
});

it("retries a reviewed preflight failure once and retains an admitted launch across retries", async () => {
	const { catalog, state, grant, deps, starts } = fixture();
	let failedLaunch = "";
	const { recordHandoffSupervisorFailure } = await import("../runtime/handoff-manager.mjs");
	await runHandoffManager(grant, {
		...deps,
		wake: async (_: string, launch: string) => {
			failedLaunch = launch;
			expect(claimHandoffWorker(state, catalog, launch)).toBeDefined();
			recordHandoffSupervisorFailure(state, catalog, launch);
		},
	});
	expect(starts).toEqual([]);
	expect(claimHandoffWorker(state, catalog, failedLaunch)).toBeUndefined();
	const retry = { ...grant, action: "retry", retryLaunches: [failedLaunch] };
	await runHandoffManager(retry, deps);
	await runHandoffManager(retry, deps);
	expect(starts).toHaveLength(1);
	expect(starts[0]).not.toBe(failedLaunch);
	expect(claimHandoffWorker(state, catalog, failedLaunch)).toBeUndefined();
	recordHandoffSupervisorFailure(state, catalog, starts[0]);
	await expect(runHandoffManager(retry, deps)).rejects.toThrow("uncertain writer cannot retry");
	expect(starts).toHaveLength(1);
});

it("fences one failed batch worker, advances the queue and respects a deliberate pause", async () => {
	const { deps, state, catalog, starts, grant } = fixture();
	const selection = leaves(grant, 6);
	const batch = { ...grant, selection, batch: "fictional" };
	await runHandoffManager(batch, deps);
	expect(starts).toHaveLength(4);
	const event = (kind: string) =>
		recordHandoffEvent(state, catalog, {
			kind,
			launchId: starts[0],
			taskId: selection[0].id,
			generation: 1,
			destination: selection[0].destination,
			reason: "provider_limit",
			code: 1,
		});
	event("provider_failure");
	recordHandoffSupervisorFailure(state, catalog, starts[1]);
	await runHandoffManager({ ...batch, action: "recover" }, deps);
	expect(starts).toHaveLength(4);
	event("exit");
	const run = await runHandoffManager({ ...batch, action: "recover" }, deps);
	expect(starts).toHaveLength(5);
	expect(run.assignments.slice(0, 4).every((a) => !a.released)).toBe(true);
	expect(run.assignments[5].phase).toBe("reserved");
	const paused = await runHandoffManager({ ...batch, action: "pause" }, deps);
	expect(paused.assignments[5].phase).toBe("cancelled");
	expect(paused.assignments[1].released).toBe(false);
});

it("releases dependent reservations when a prerequisite exhausts retries without stopping its sibling", async () => {
	const { deps, state, catalog, grant, starts } = fixture();
	const [child, parent, sibling, grandchild] = leaves(grant, 4);
	const selection = [
		{ ...child, dependencies: ["upstream"] },
		{ ...parent, logicalId: "upstream" },
		sibling,
		{ ...grandchild, dependencies: [child.id] },
	];
	const batch = { ...grant, selection, batch: { input: { op: "start" } } };
	const queue = { ...deps, wake: async () => {} };
	let run = await runHandoffManager(batch, queue);
	await deps.wake(batch.runId, run.assignments[2].launchId);
	const wait = { ...batch, action: "recover" };
	for (let i = 0; i < 3; i++) {
		const launch = run.assignments[1].launchId;
		expect(claimHandoffWorker(state, catalog, launch)).toBeDefined();
		recordHandoffSupervisorFailure(state, catalog, launch);
		run = await runHandoffManager(wait, queue);
	}
	const blocked = { phase: "cancelled", failure: "prerequisite_failed", released: true };
	expect((await runHandoffManager(wait, deps)).assignments).toMatchObject([
		blocked,
		{ failure: "startup_retries_exhausted", released: true },
		{ phase: "claimed", released: false },
		blocked,
	]);
	expect(starts).toEqual([run.assignments[2].launchId]);
});

it("recovers a lost wake and fences the old preflight while a sibling is admitted", async () => {
	const { deps, state, catalog, starts, grant } = fixture();
	const selection = [
		grant.selection[0],
		{ ...grant.selection[0], id: "elm", destination: join(grant.selection[0].destination, "two") },
	];
	const batch = { ...grant, selection, batch: { input: { op: "start" } } };
	const reserved = await runHandoffManager(batch, { ...deps, wake: async () => {} });
	expect(starts).toHaveLength(0);
	const old = claimHandoffWorker(state, catalog, reserved.assignments[0].launchId);
	if (!old) throw new Error("missing claim");
	recordHandoffSupervisorFailure(state, catalog, old.launchId);
	await deps.wake(batch.runId, reserved.assignments[1].launchId);
	const retry = await runHandoffManager({ ...batch, action: "recover" }, deps);
	expect(starts).toHaveLength(2);
	expect(starts[0]).toBe(reserved.assignments[1].launchId);
	expect(starts[1]).toBe(retry.assignments[0].launchId);
	expect(admitHandoffSpawn(state, catalog, old)).toBe(false);
	expect(starts).not.toContain(old.launchId);
	await runHandoffManager({ ...batch, action: "recover" }, deps);
	expect(starts).toHaveLength(2);
});

it("waits out a pending supervisor before replaying a lost wake", async () => {
	const { grant, starts, deps } = fixture();
	const batch = { ...grant, batch: { input: { op: "start" } } };
	const clock = vi.spyOn(Date, "now").mockReturnValue(100);
	onTestFinished(() => clock.mockRestore());
	await runHandoffManager(batch, { ...deps, wake: async () => {} });
	const wait = { ...batch, action: "recover" };
	await runHandoffManager(wait, deps);
	expect(starts).toHaveLength(0);
	clock.mockReturnValue(66_000);
	await runHandoffManager(wait, deps);
	await runHandoffManager(wait, deps);
	expect(starts).toHaveLength(1);
});
