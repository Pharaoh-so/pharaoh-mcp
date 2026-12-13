import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withHandoffManagerState } from "../project-memory/handoff-store.mjs";
import { git, gitRaw } from "../project-memory/local.mjs";
import { handoffResultSummary, runHandoffTasks } from "./handoff-tasks.mjs";
import {
	assignedCheckout,
	clearReleasedBindings,
	handoffCheckoutDigest,
	matchingHandoffCheckout,
	observedLocalCommit,
	reconcilePendingExits,
	workerCommand,
} from "./handoff-workers.mjs";

import { ensurePrivateDirectory } from "./runtime-storage.mjs";

const capacity = 4;
function ownedRun(state, grant) {
	const run = state.runs.find(
		(item) => item.id === grant.runId && item.authority === grant.authority,
	);
	if (!run) throw new Error("unknown authorized run");
	return run;
}

function matchesResultHead(a, task) {
	return (
		task?.revisions?.[0]?.pin === a.currentPin &&
		(!a.resultClosure || a.resultClosure === task.closureId)
	);
}

// A local prerequisite is an explicit scheduling condition, separate from
// the task's own live release dependencies. Bind the exact reviewed closure.
function commitReady(run, a, catalog) {
	if (!a.afterCommit) return true;
	const before = run.assignments.find((other) => other.id === a.afterCommit);
	if (!before?.released || !before.resultClosure) return false;
	const source = catalog.task(before.id);
	if (!source?.finishedAt || !matchesResultHead(before, source)) return false;
	if (catalog.verifiedResult(source)) return true;
	const receipt = catalog.pendingExternal(source);
	return (
		receipt?.stage === "local_commit" &&
		receipt.operationId === before.resultClosure &&
		typeof receipt.reference === "string" &&
		/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.reference)
	);
}

function refreshAssignmentStatus(a, catalog, run) {
	const task = catalog.task(a.id);
	if (!task) return;
	a.title = catalog.title?.(task) ?? a.title;
	a.unresolvedDependencies = a.dependencies.filter(
		(id) =>
			!(catalog.dependencyResult
				? catalog.dependencyResult(id)
				: catalog.verifiedResult(catalog.task(id))),
	);
	if (!commitReady(run, a, catalog)) a.unresolvedDependencies.push(a.afterCommit);
	if (!matchesResultHead(a, task)) {
		delete a.proof;
		delete a.external;
		if (a.phase === "verified") a.phase = "awaiting_result";
		return;
	}
	const proof = catalog.verifiedResult(task);
	if (proof) {
		a.proof = proof;
		delete a.external;
		if (a.released || a.phase === "awaiting_result") a.phase = "verified";
	} else {
		const pending = catalog.pendingExternal(task);
		if (pending) {
			delete a.proof;
			if (a.phase === "verified") a.phase = "awaiting_result";
			a.external = pending;
		}
	}
}

function assignmentLine(run, a, number) {
	const notes = [];
	if (a.phase === "verified") notes.push("Verified live", a.proof?.summary, a.proof?.reference);
	if (a.phase === "awaiting_result")
		notes.push(
			a.external?.summary ?? a.external?.stage,
			a.external?.reference,
			"Task finished. External verification pending",
		);
	if (a.phase === "returned") notes.push("Writer returned");
	if (a.phase === "reserved" && a.afterCommit) {
		if (a.unresolvedDependencies?.includes(a.afterCommit))
			notes.push("Waiting for a verified local commit");
		else if (run.paused)
			notes.push("Local commit confirmed. Review the run and use recover to continue.");
	}
	if (a.phase === "reserved" && !(a.afterCommit && run.paused))
		notes.push(
			a.unresolvedDependencies?.length
				? "Waiting for prerequisite results"
				: "Waiting for a supervisor slot",
		);
	if (a.phase === "claimed")
		notes.push(
			a.exit
				? "Worker exited"
				: a.opened
					? "Opened the assigned checkpoint"
					: a.spawnAdmitted
						? "Waiting for the native checkpoint to open"
						: "Checking the installed client",
		);
	if (a.progressAt) notes.push("Checkpoint advanced");
	const unresolved = a.operations.filter((op) => !op.receipt).length;
	if (unresolved) notes.push(`${unresolved} unresolved operation(s)`);
	if (a.unresolvedDependencies?.length)
		notes.push(`${a.unresolvedDependencies.length} unfinished prerequisite(s)`);
	if (a.coverage === "partial" && !a.released) notes.push("External commands require review");
	if (a.failure === "preflight_failed")
		notes.push(
			`Check the client’s checkout and hook approvals, then send Pharaoh handoff manager retry ${run.id}.`,
		);
	else if (a.failure) notes.push(a.failure.replaceAll("_", " "));
	if (a.handbackReview && unresolved) {
		const paths = a.operations
			.filter((op) => !op.receipt)
			.flatMap((op) => op.before?.map(([path]) => path) ?? []);
		notes.push(
			"Check the incomplete edit in " +
				JSON.stringify(a.destination) +
				" for " +
				paths.map((path) => JSON.stringify(path)).join(", ") +
				".",
			`After inspecting the files and confirming all commands have stopped, send Pharaoh handoff manager handback ${run.id} ${a.currentPin}. This keeps the checkout and returns the last verified checkpoint without marking the edit complete.`,
		);
	} else if (a.handbackReview)
		notes.push(
			`After confirming all external effects have settled, send Pharaoh handoff manager handback ${run.id} ${a.currentPin} to return the writer, or Pharaoh handoff manager finish ${run.id} ${a.currentPin} to close the task.`,
		);
	else if (a.exit && !a.released)
		notes.push(
			run.paused
				? `Review this writer with Pharaoh handoff manager review ${run.id} ${a.currentPin}.`
				: `Pause this run with Pharaoh handoff manager pause ${run.id} before reviewing the writer.`,
		);
	return [
		`${number}. ${JSON.stringify(a.title ?? "Saved task")}`,
		`${a.role ?? a.provider} worker`,
		...notes,
	]
		.filter(Boolean)
		.join(" · ");
}

// transact supplies the installation-wide manager state and authorized
// catalog snapshot under one lock. Returning commits before supervisor wakeup.
export async function runHandoffManager(request, deps) {
	const grant = await deps.authorize(request);
	if (
		!grant?.authority ||
		(!grant.runId && grant.action !== "status") ||
		grant.action !== request.action
	)
		throw new Error("manager authorization required");
	if (grant.action === "status")
		return deps.read((state, catalog) => {
			if (catalog.currentGrant(grant) !== true) throw new Error("manager authorization expired");
			if (!grant.runId)
				return state.runs.filter((run) => run.authority === grant.authority).map((run) => run.id);
			const run = structuredClone(ownedRun(state, grant));
			if (grant.selectionMode) {
				const explicit =
					grant.selectionMode === "all"
						? { kind: "all" }
						: {
								kind: "leaves",
								ids: grant.pins.map((pin) => {
									const row = run.assignments.find((a) => a.currentPin === pin);
									if (!row) throw new Error("stale selection");
									return row.id;
								}),
							};
				const ids = selectHandoffTasks(
					run.assignments,
					explicit,
					run.memberCount === run.assignments.length,
				);
				run.assignments = run.assignments.filter((a) => ids.includes(a.id));
			}
			for (const a of run.assignments) refreshAssignmentStatus(a, catalog, ownedRun(state, grant));
			return run;
		});
	const { run, wake } = await deps.transact((state, catalog) => {
		if (catalog.currentGrant(grant) !== true) throw new Error("manager authorization expired");
		if (grant.action === "dispatch") reserveRun(state, catalog, grant);
		const current = ownedRun(state, grant);

		switch (grant.action) {
			case "pause":
				pauseRun(current, catalog);
				break;
			case "retry": {
				if (!current.paused) break;
				const retryable = current.assignments.filter(
					(a) =>
						a.failure === "preflight_failed" &&
						a.phase === "cancelled" &&
						a.released &&
						!a.spawnAdmitted,
				);
				if (!retryable.length || current.assignments.some((a) => a.spawnAdmitted && !a.released))
					throw new Error("uncertain writer cannot retry");
				for (const a of retryable) {
					if (
						!grant.retryLaunches?.includes(a.launchId) ||
						state.runs.some((r) =>
							r.assignments.some(
								(other) =>
									!other.released &&
									(other.id === a.id || other.destinationIdentity === a.destinationIdentity),
							),
						)
					)
						throw new Error("retry selection changed");
					a.previousLaunch = a.launchId;
					a.launchId = randomUUID();
					a.phase = "reserved";
					a.released = false;
					delete a.failure;
					if (!catalog.reserveWriter(current, a)) throw new Error("retry writer unavailable");
				}
				current.paused = false;
				break;
			}
			case "review":
			case "finish":
			case "handback": {
				const a = current.assignments.find((a) => a.currentPin === grant.pin);
				if (!a) throw new Error("unknown writer");
				if (
					grant.action === "handback" &&
					current.paused &&
					a.phase === "reserved" &&
					a.afterCommit &&
					!a.spawnAdmitted
				) {
					if (catalog.releaseUnstarted(current, a) !== true)
						throw new Error("writer reservation unresolved");
					a.released = true;
					a.phase = "returned";
					break;
				}
				if (a.released && a.finishedByManager && grant.action === "finish") {
					recoverRun(current, catalog);
					break;
				}
				if (a.phase === "returned" && a.released && grant.action !== "finish") break;
				const unresolved = a.operations.filter((op) => !op.receipt);
				// Only a reviewed native edit with a fresh checkout digest is eligible
				// for handback. Uncertain external effects still block all transfers.
				if (
					!current.paused ||
					!a.exit ||
					(unresolved.length &&
						(grant.action === "finish" ||
							!/^[a-f0-9]{64}$/.test(grant.reviewEvidence ?? "") ||
							!grant.reviewHead ||
							unresolved.some(
								(op) =>
									!op.before?.length ||
									op.session !== a.session ||
									op.pin !== a.currentPin ||
									op.baseline !== a.baseline,
							))) ||
					catalog.pendingExternal(catalog.task(a.id))
				)
					throw new Error("worker settlement pending");
				const snapshot = createHash("sha256")
					.update(
						JSON.stringify([
							a.launchId,
							a.generation,
							a.currentPin,
							a.exit,
							a.operations,
							a.external,
							grant.reviewEvidence,
							grant.reviewHead,
						]),
					)
					.digest("hex");
				if (grant.action === "review") {
					a.handbackReview = snapshot;
					break;
				}
				if (a.handbackReview !== snapshot) throw new Error("review this writer first");
				for (const op of unresolved) {
					op.receipt = snapshot;
					op.outcome = "reviewed_incomplete";
					delete op.before;
				}
				delete a.handbackReview;
				recordHandoffEvent(state, catalog, {
					kind: "handback",
					finish: grant.action === "finish",
					launchId: a.launchId,
					taskId: a.id,
					generation: a.generation,
					destination: a.destination,
					observedAt: Date.now(),
				});
				break;
			}
			case "recover":
				recoverRun(current, catalog);
				// Only the explicit recovery action resumes queued local dependencies.
				// Wait until every admitted process has returned its writer after review.
				if (
					current.paused &&
					current.assignments.every((a) => a.released || !a.spawnAdmitted) &&
					current.assignments.some(
						(a) => a.phase === "reserved" && a.afterCommit && eligible(current, a, catalog),
					)
				)
					current.paused = false;
				break;
			case "dispatch":
				break;
			default:
				throw new Error("unknown manager action");
		}
		const wake = current.paused
			? []
			: current.assignments
					.filter((a) => a.phase === "reserved" && eligible(current, a, catalog))
					.slice(0, availableSlots(state))
					.map((a) => a.launchId);
		const run = structuredClone(current);
		for (const a of run.assignments) refreshAssignmentStatus(a, catalog, ownedRun(state, grant));
		return { run, wake };
	});
	if (run.paused) await deps.stop(run);
	else for (const launchId of wake) await deps.wake(run.id, launchId);
	return run;
}

function reserveRun(state, catalog, grant) {
	if (grant.dispatchConsent !== true || !grant.selection?.length)
		throw new Error("explicit dispatch selection required");
	const existing = state.runs.find((item) => item.id === grant.runId);
	if (existing) {
		const prior = ownedRun(state, grant);
		if (
			prior.provider !== grant.provider ||
			prior.scope !== grant.scopeDigest ||
			!grant.scopeDigest
		)
			throw new Error("run scope changed");
		return;
	}
	if (!grant.scopeDigest) throw new Error("missing scope digest");
	const assignments = [];
	const active = state.runs.flatMap((item) =>
		item.assignments.filter((a) => !a.released && a.phase !== "awaiting_result"),
	);
	for (const entry of grant.selection) {
		const task = catalog.task(entry.id);
		const pin = task?.revisions?.[0]?.pin;
		workerCommand(grant.provider, pin);
		if (pin !== entry.pin || catalog.validate(entry, grant) !== true)
			throw new Error("stale selection");
		const proof = catalog.verifiedResult(task);
		const external = catalog.pendingExternal(task);
		const assignment = {
			id: entry.id,
			pin,
			currentPin: pin,
			resultClosure: task.closureId,
			proof,
			external,
			destination: entry.destination,
			destinationIdentity: entry.destinationIdentity,
			generation: entry.generation,
			writer: task.writer?.ref,
			provider: grant.provider,
			launchId: randomUUID(),
			dependencies: entry.dependencies ?? [],
			afterCommit: entry.afterCommit,
			origin: entry.origin,
			originIdentity: entry.originIdentity,
			branch: entry.branch,
			head: entry.head,
			repo: entry.repo,
			installation: grant.installation,
			epoch: grant.epoch,
			baseline: entry.baseline,
			parent: entry.parent,
			logicalId: entry.logicalId,
			groupId: entry.groupId,
			interruptionId: entry.interruptionId,
			role: entry.role ?? grant.provider,
			title: catalog.title?.(task),
			released: Boolean(proof || external),
			phase: proof ? "verified" : external ? "awaiting_result" : "reserved",
			operations: [],
		};
		if (assignments.some((a) => a.id === entry.id)) throw new Error("duplicate task");
		if (
			!proof &&
			!external &&
			(task.archivedAt || task.finishedAt || task.protection?.waiting || catalog.snoozed(task))
		)
			throw new Error("task unavailable");
		if (
			!proof &&
			!external &&
			[...active, ...assignments].some(
				(a) =>
					!a.released &&
					(a.id === entry.id ||
						(entry.destinationIdentity && a.destinationIdentity === entry.destinationIdentity) ||
						(entry.destination && a.destination === entry.destination)),
			)
		)
			throw new Error("assignment conflict");
		assignments.push(assignment);
	}
	const created = {
		id: grant.runId,
		authority: grant.authority,
		scope: grant.scopeDigest,
		provider: grant.provider,
		paused: false,
		memberCount: assignments.length,
		assignments,
	};
	for (const assignment of assignments) {
		if (assignment.phase === "reserved" && catalog.reserveWriter(created, assignment) !== true)
			throw new Error("origin writer unavailable");
	}
	state.runs.push(created);
}

function recoverRun(current, catalog) {
	for (const assignment of current.assignments) {
		if (assignment.phase === "awaiting_result") assignment.released = true;
		if (assignment.released && !["returned", "awaiting_result"].includes(assignment.phase))
			continue;
		const task = catalog.task(assignment.id);
		if (!matchesResultHead(assignment, task)) continue;
		const proof = catalog.verifiedResult(task);
		const external = catalog.pendingExternal(task);
		if (external) {
			assignment.external = external;
			if (assignment.phase === "reserved") {
				if (catalog.releaseUnstarted(current, assignment) !== true)
					throw new Error("writer reservation unresolved");
				assignment.phase = "awaiting_result";
				assignment.released = true;
			}
		}
		if (proof) {
			assignment.proof = proof;
			delete assignment.external;
			if (["reserved", "awaiting_result", "returned"].includes(assignment.phase)) {
				if (
					assignment.phase === "reserved" &&
					catalog.releaseUnstarted(current, assignment) !== true
				)
					throw new Error("writer reservation unresolved");
				assignment.phase = "verified";
				assignment.released = true;
			}
		}
	}
}

function pauseRun(run, catalog) {
	run.paused = true;
	for (const assignment of run.assignments) {
		if (
			assignment.released ||
			assignment.spawnAdmitted ||
			(assignment.phase === "reserved" && assignment.afterCommit) ||
			!["reserved", "claimed"].includes(assignment.phase)
		)
			continue;
		if (catalog.releaseUnstarted(run, assignment) !== true)
			throw new Error("writer reservation unresolved");
		assignment.phase = "cancelled";
		assignment.released = true;
	}
}

function availableSlots(state) {
	const claimed = state.runs
		.flatMap((run) => run.assignments)
		.filter((a) => a.phase === "claimed" && !a.released && !a.exit);
	return Math.max(0, capacity - claimed.length);
}

function eligible(run, assignment, catalog) {
	const task = catalog.task(assignment.id);
	return (
		catalog.canLaunch(run, assignment) === true &&
		commitReady(run, assignment, catalog) &&
		!task?.protection?.waiting &&
		!catalog.pendingExternal(task) &&
		!catalog.verifiedResult(task) &&
		assignment.dependencies.every((id) =>
			catalog.dependencyResult
				? catalog.dependencyResult(id)
				: catalog.verifiedResult(catalog.task(id)),
		)
	);
}

// Independent supervisors race on this transaction, including after a lost
// wakeup response. A claimed launch cannot be retried on silence alone.
export function claimHandoffWorker(state, catalog, launchId) {
	if (!availableSlots(state)) return;
	for (const run of state.runs) {
		const assignment = run.assignments.find((a) => a.launchId === launchId);
		if (!assignment || run.paused || assignment.phase !== "reserved") continue;
		if (!eligible(run, assignment, catalog)) return;
		assignment.coverage = "partial";
		assignment.phase = "claimed";
		return structuredClone(assignment);
	}
}

// Called inside the same transaction as dispatch and pause. The installation
// authenticates the channel and verifies receipts independently of worker text.
export function recordHandoffEvent(state, catalog, event) {
	const run = state.runs.find((candidate) =>
		candidate.assignments.some((a) => a.launchId === event.launchId),
	);
	const a = run?.assignments.find((item) => item.launchId === event.launchId);
	if (!a || a.released || a.phase !== "claimed" || catalog.verifyEvent(run, a, event) !== true)
		throw new Error("unverified worker event");
	if (
		event.generation !== a.generation ||
		event.destination !== a.destination ||
		event.taskId !== a.id
	)
		throw new Error("stale assignment binding");
	switch (event.kind) {
		case "bind":
			if (
				run.paused ||
				!a.spawnAdmitted ||
				a.exit ||
				(a.session && a.session !== event.session) ||
				!event.session ||
				a.pin !== event.pin
			)
				throw new Error("session binding denied");
			if (catalog.bindWriter(run, a, event) !== true)
				throw new Error("origin writer binding denied");
			a.session = event.session;
			a.runningAt ??= event.observedAt;
			break;
		case "opened":
			if (run.paused || a.exit || !a.session || a.session !== event.session || a.pin !== event.pin)
				throw new Error("unexpected exact-open receipt");
			a.opened = true;
			break;
		case "admit": {
			if (
				run.paused ||
				a.exit ||
				!a.opened ||
				a.session !== event.session ||
				!event.operationId ||
				!event.digest ||
				a.operations.some((op) => op.id === event.operationId || !op.receipt)
			)
				throw new Error("operation admission denied");
			a.operations.push({
				id: event.operationId,
				digest: event.digest,
				pin: a.currentPin,
				baseline: a.baseline,
				session: a.session,
			});
			break;
		}
		case "settle": {
			const op = a.operations.find(
				(op) => op.id === event.operationId && op.digest === event.digest,
			);
			if (
				!op ||
				op.session !== event.session ||
				!event.receipt ||
				(op.receipt && op.receipt !== event.receipt)
			)
				throw new Error("unmatched operation receipt");
			if (op.receipt) return structuredClone(a);
			if (event.noChange) {
				if (
					!op.before?.length ||
					op.pin !== a.currentPin ||
					op.baseline !== a.baseline ||
					event.afterBaseline !== op.baseline ||
					event.checkpoint
				)
					throw new Error("unverified unchanged edit");
				op.receipt = event.receipt;
				op.outcome = "unchanged";
				break;
			}
			// The writer reads the admitted delta and advances only this origin.
			// Its idempotency key is shared with the pending hook and receipt.
			const saved = catalog.settleOrigin(a, op, event);
			if (!saved || saved.taskId !== a.id || saved.previousPin !== a.currentPin || !saved.baseline)
				throw new Error("origin settlement unverified");
			workerCommand(a.provider, saved.pin);
			a.currentPin = saved.pin;
			a.baseline = saved.baseline;
			op.receipt = event.receipt;
			a.progressAt = event.observedAt;
			break;
		}
		case "provider_failure":
			catalog.recordInterruption?.(run, a);
			a.failure = event.reason;
			pauseRun(run, catalog);
			break;
		case "exit":
			a.exit ??= { code: event.code, signal: event.signal };
			if (event.signal || (event.code !== undefined && event.code !== 0) || !a.opened) {
				a.failure ??= a.opened ? "native_exit" : "no_verified_open";
				pauseRun(run, catalog);
			}
			break;
		case "handback":
			if (
				!run.paused ||
				!a.exit ||
				a.operations.some((op) => !op.receipt) ||
				catalog.reviewedSettlement(run, a, event) !== true
			)
				throw new Error("worker ownership unresolved");
			if (catalog.transferWriter(run, a, event) !== true) throw new Error("writer transfer failed");
			a.parkedAt = event.observedAt;
			a.phase = event.finish ? "awaiting_result" : "returned";
			if (event.finish) {
				a.finishedByManager = true;
				a.external = catalog.pendingExternal(catalog.task(a.id));
			}
			a.released = true;
			break;
		default:
			throw new Error("unsupported worker event");
	}
	return structuredClone(a);
}

// Membership records are supplied by the authenticated catalog. In particular,
// local timestamps are never a reason to include another task in a group.
export function selectHandoffTasks(members, selection, completeMembership) {
	const byId = new Map(members.map((member) => [member.id, member]));
	if (byId.size !== members.length) throw new Error("ambiguous membership");
	if (selection.kind === "leaves") {
		const ids = [...new Set(selection.ids)];
		if (ids.some((id) => !byId.has(id))) throw new Error("unknown task selection");
		return ids;
	}
	if (completeMembership !== true) return [];
	if (selection.kind === "all") return [...byId.keys()];
	if (selection.kind !== "subtree" || !byId.has(selection.id)) throw new Error("unknown subtree");
	return members
		.filter((member) => {
			const visited = new Set();
			let cursor = member;
			while (cursor) {
				if (visited.has(cursor.id)) throw new Error("cyclic task tree");
				if (cursor.id === selection.id) return true;
				visited.add(cursor.id);
				cursor = byId.get(cursor.parent);
			}
			return false;
		})
		.map((member) => member.id);
}

// The supervisor calls this under the same installation lock as pause. Once
// admitted, a missing spawn acknowledgement is an uncertain external effect.
export function admitHandoffSpawn(state, catalog, assignment) {
	const run = state.runs.find((candidate) =>
		candidate.assignments.some((a) => a.launchId === assignment.launchId),
	);
	const current = run?.assignments.find((a) => a.launchId === assignment.launchId);
	if (
		!current ||
		run.paused ||
		current.released ||
		current.phase !== "claimed" ||
		current.spawnAdmitted ||
		!eligible(run, current, catalog)
	)
		return false;
	current.spawnAdmitted = true;
	current.spawnedAt = Date.now();
	return true;
}

export function recordHandoffSupervisorFailure(state, catalog, launchId) {
	const run = state.runs.find((item) => item.assignments.some((a) => a.launchId === launchId));
	const assignment = run?.assignments.find((a) => a.launchId === launchId);
	if (!assignment || assignment.phase !== "claimed" || assignment.exit) return;
	assignment.failure = assignment.spawnAdmitted ? "supervision_uncertain" : "preflight_failed";
	pauseRun(run, catalog);
}

// The installed runtime constructs these dependencies for the independent
// process. They never come from the CLI request or from client output.
export function createHandoffSupervisorService(launchId, deps) {
	let claimed;
	function authorized(state, catalog) {
		if (catalog.supervisorAuthorized(launchId) !== true)
			throw new Error("supervisor authorization required");
		const run = state.runs.find((item) => item.assignments.some((a) => a.launchId === launchId));
		const assignment = run?.assignments.find((a) => a.launchId === launchId);
		if (!assignment) throw new Error("unknown launch");
		return { run, assignment };
	}
	return {
		verifyInstallation: deps.verifyInstallation,
		verifyBaseline: deps.verifyBaseline,
		openLaunchChannel: deps.openLaunchChannel,
		continueSupervision: () =>
			deps.read((state, catalog) => {
				const { run, assignment } = authorized(state, catalog);
				return !run.paused && !assignment.released && !assignment.exit;
			}),
		claim: async () => {
			if (claimed) throw new Error("supervisor already claimed a launch");
			const result = await deps.transact((state, catalog) => {
				authorized(state, catalog);
				return claimHandoffWorker(state, catalog, launchId);
			});
			if (result) claimed = result;
			return result;
		},
		expectSession: (_assignment, sessionRef) =>
			deps.transact((state, catalog) => {
				const { run, assignment } = authorized(state, catalog);
				return Boolean(
					claimed &&
						assignment.provider === "codex" &&
						assignment.spawnAdmitted &&
						catalog.expectSession(run, assignment, sessionRef),
				);
			}),
		admitSpawn: (_assignment, sessionRef) =>
			deps.transact((state, catalog) => {
				const { run, assignment } = authorized(state, catalog);
				if (!claimed || !admitHandoffSpawn(state, catalog, claimed)) return false;
				if (assignment.provider === "claude" && !catalog.expectSession(run, assignment, sessionRef))
					throw new Error("cannot bind native session");
				return true;
			}),
		recordExit: async (_assignment, result) => {
			const { saved, wake } = await deps.transact((state, catalog) => {
				const { run, assignment } = authorized(state, catalog);
				const hadExit = Boolean(assignment.exit);
				if (!claimed) throw new Error("missing supervisor claim");
				const saved = recordHandoffEvent(state, catalog, {
					kind: "exit",
					launchId,
					taskId: claimed.id,
					destination: claimed.destination,
					generation: claimed.generation,
					code: result.code,
					signal: result.exitSignal,
					observedAt: Date.now(),
				});
				// The claimed writer remains fenced. Only the live process uses a
				// scheduler slot. A duplicate wake is harmless at the locked claim.
				const wake = [];
				if (!hadExit && !run.paused && deps.wake && availableSlots(state)) {
					for (const candidate of state.runs) {
						if (candidate.paused || candidate.authority !== run.authority) continue;
						const next = candidate.assignments.find(
							(other) => other.phase === "reserved" && eligible(candidate, other, catalog),
						);
						if (next) {
							wake.push(candidate.id, next.launchId);
							break;
						}
					}
				}
				return { saved, wake };
			});
			if (wake.length) await deps.wake(...wake);
			return saved;
		},
		recordFailure: (worker, beforeSpawn) =>
			deps.transact((state, catalog) => {
				const { assignment } = authorized(state, catalog);
				if (!claimed) return;
				// A rejected final isolation check can follow the durable admission
				// and Claude's session reservation. Only the claiming supervisor may
				// unwind it. Any evidence of worker activity keeps the writer fenced.
				if (
					beforeSpawn === true &&
					worker === claimed &&
					assignment.phase === "claimed" &&
					!assignment.session &&
					!assignment.opened &&
					!assignment.exit &&
					!assignment.operations.length
				) {
					delete assignment.spawnAdmitted;
					delete assignment.spawnedAt;
					delete assignment.expectedSession;
				}
				recordHandoffSupervisorFailure(state, catalog, launchId);
			}),
	};
}

const handleFormat = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const pinFormat = /^[A-Za-z0-9_-]{32}$/;
function preparedId(authority, provider, version, pins, parents, afterCommit) {
	const hex = createHash("sha256")
		.update(
			JSON.stringify([
				authority,
				provider,
				version,
				pins,
				...(parents ? [parents] : []),
				...(afterCommit ? [{ afterCommit }] : []),
			]),
		)
		.digest("hex");
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		hex.slice(12, 16),
		hex.slice(16, 20),
		hex.slice(20, 32),
	].join("-");
}

function checkoutUsesFilter(origin, configKeys) {
	if (!configKeys.some((key) => /^filter\..*\.(process|smudge|clean)$/i.test(key))) return false;
	const files = gitRaw(origin, 8 << 20, "ls-files", "-z")
		.split("\0")
		.filter(Boolean);
	for (let i = 0; i < files.length; i += 64) {
		const attributes = gitRaw(
			origin,
			1 << 20,
			"check-attr",
			"--cached",
			"-z",
			"filter",
			"--",
			...files.slice(i, i + 64),
		).split("\0");
		for (let j = 2; j < attributes.length; j += 3)
			if (!["unspecified", "unset"].includes(attributes[j])) return true;
	}
	return false;
}

async function requiresPreparedCheckout(origin) {
	const keys = gitRaw(origin, 1 << 20, "config", "--name-only", "--list").split("\n");
	if (
		keys.some((key) => key.toLowerCase() === "core.hookspath") ||
		checkoutUsesFilter(origin, keys)
	)
		return true;
	const hooks = git(origin, "rev-parse", "--path-format=absolute", "--git-path", "hooks");
	for (const event of ["post-checkout", "post-index-change", "reference-transaction"]) {
		try {
			if ((await stat(join(hooks, event))).mode & 0o111) return true;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	return false;
}

async function selectedCatalogTasks(pins, version, session, transaction, parents, afterCommit) {
	// A selected pin is never a request to expand a subtree. Read this exact
	// ordered set under one version, even for a parent with many archived children.
	const detail = await runHandoffTasks(
		{ action: "detail", pins, version },
		{ access: async () => session },
	);
	if (detail.status !== "ok" || !detail.canOpen)
		return { status: detail.status === "ok" ? "denied" : detail.status };
	const tasks = detail.tasks;
	if (tasks?.length !== pins.length || tasks.some((task, i) => task.pin !== pins[i]))
		return { status: "stale" };
	const commits = new Map();
	for (const edge of afterCommit ?? []) {
		const child = tasks[edge.child - 1],
			prerequisite = tasks[edge.prerequisite - 1];
		if (child.state === "finished")
			return { status: "blocked", message: "A finished task cannot wait on a new prerequisite." };
		commits.set(child.taskId, prerequisite.taskId);
	}
	const explicitParents = new Map();
	for (const edge of parents ?? []) {
		const child = tasks[edge.child - 1],
			parent = tasks[edge.parent - 1];
		const parentId = parent.logicalId ?? parent.taskId;
		if (child.state === "finished" || (child.parentId && child.parentId !== parentId))
			return {
				status: "blocked",
				message: "The selected relationship conflicts with the saved task tree.",
			};
		explicitParents.set(child.taskId, parentId);
	}
	const ready = tasks.filter((task) => task.state !== "finished");
	if (ready.length) {
		if (
			transaction(false, (_, store) => ready.some((t) => store.task(t.taskId)?.protection?.waiting))
		)
			return {
				status: "blocked",
				message: "An unresolved native task card is blocking this selection.",
			};
		const selected = await runHandoffTasks(
			{ action: "select", pins: ready.map((t) => t.pin), version },
			{ access: async () => session },
		);
		if (selected.status !== "ok" || !selected.canOpen)
			return { status: selected.status === "ok" ? "denied" : selected.status };
	}
	return { status: "ok", tasks, ready, explicitParents, commits };
}

async function prepareSelection(request, session, authority, transaction) {
	const selected = await selectedCatalogTasks(
		request.pins,
		request.version,
		session,
		transaction,
		request.parents,
		request.afterCommit,
	);
	if (selected.status !== "ok") return selected;
	const runId = preparedId(
		authority,
		request.provider,
		request.version,
		request.pins,
		request.parents,
		request.afterCommit,
	);
	const origin = await realpath(session.root);
	const baseline = selected.ready.length && (await handoffCheckoutDigest(origin));
	const base = join(session.home, ".pharaoh");
	const parent = join(base, "worktrees");
	if (
		selected.ready.length &&
		((await realpath(session.home)) !== session.home ||
			origin === parent ||
			parent.startsWith(origin + "/"))
	)
		return { status: "blocked" };
	if (selected.ready.length)
		for (const directory of [base, parent]) ensurePrivateDirectory(directory);
	const selection = [];
	const rows = [];
	for (const [i, pin] of request.pins.entries()) {
		const task = selected.tasks.find((t) => t.pin === pin);
		if (!task || !session.current()) return { status: "stale" };
		const destination = join(parent, `handoff-${runId}-${i + 1}`);
		if (task.state === "finished") {
			selection.push({ pin, destination });
			rows.push({
				title: task.title,
				role: request.provider,
				blockedBy: task.blockedBy,
				state: "finished",
				verification: task.verification,
			});
			continue;
		}
		const existing = await lstat(destination).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (!existing) {
			// Checkout filters can execute external commands. Use an existing checkout
			// for repositories requiring filters or post-checkout hooks.
			if (await requiresPreparedCheckout(origin))
				return {
					status: "blocked",
					message:
						"Prepare a matching checkout using the repository’s checkout hooks and filters, then select that checkout for dispatch.",
				};
			if (
				git(origin, "status", "--porcelain=v1", "--untracked-files=all") ||
				git(origin, "rev-parse", "HEAD") !== session.head
			)
				return {
					status: "blocked",
					message:
						"Prepare a matching isolated checkout for the source edits and use explicit dispatch.",
				};
			if (!(await session.confirm()) || !session.current()) return { status: "denied" };
			try {
				git(
					origin,
					"-c",
					"submodule.recurse=false",
					"worktree",
					"add",
					"--quiet",
					"--detach",
					destination,
					session.head,
				);
			} catch (error) {
				if (!(await lstat(destination).catch(() => undefined))?.isDirectory()) throw error;
			}
		} else if (!existing.isDirectory()) return { status: "blocked" };
		if (
			!(await matchingHandoffCheckout({
				origin,
				destination,
				head: session.head,
				baseline,
				branch: "HEAD",
			}))
		)
			return { status: "stale" };
		selection.push({ pin, destination });
		rows.push({
			title: task.title,
			role: request.provider,
			destination,
			blockedBy: task.blockedBy,
		});
	}
	if (!(await session.confirm()) || !session.current()) return { status: "denied" };
	const dispatch = {
		action: "dispatch",
		runId,
		provider: request.provider,
		version: request.version,
		...(request.parents && { parents: request.parents }),
		...(request.afterCommit && { afterCommit: request.afterCommit }),
		selection,
	};
	transaction(true, (state, store) => {
		if (store.authority !== authority) throw new Error("changed authority");
		state.prepared ??= [];
		const existing = state.prepared.find((plan) => plan.runId === runId);
		if (existing && existing.authority !== authority) throw new Error("changed selection");
		if (!existing) {
			if (state.prepared.length >= 64) state.prepared.shift();
			state.prepared.push({
				authority,
				runId,
				dispatch,
				taskIds: selected.tasks.map((t) => t.taskId),
			});
		}
	});
	return {
		status: "ok",
		runId,
		planned: rows,
		message:
			rows
				.map((r, i) =>
					r.state === "finished"
						? `${i + 1}. ${JSON.stringify(r.title)} · finished · ${r.verification}`
						: `${i + 1}. ${JSON.stringify(r.title)} · ${r.role} worker · prepared · ${JSON.stringify(r.destination)}${request.afterCommit?.some((e) => e.child === i + 1) ? " · waits for a verified local commit from selection " + request.afterCommit.find((e) => e.child === i + 1).prerequisite : ""}${request.parents?.some((edge) => edge.child === i + 1) ? " · child of selection " + request.parents.find((edge) => edge.child === i + 1).parent : ""}`,
				)
				.join("\n") +
			`\nAfter reviewing these destinations, send Pharaoh handoff manager start ${runId}.`,
	};
}

export function parseManagerArgs(args) {
	const start = args.findIndex((v) => v === "--parent" || v === "--after-commit");
	if (start >= 0) {
		const base = parseManagerArgs(args.slice(0, start));
		if (!base || !["prepare", "dispatch"].includes(base.action)) return;
		const size = (base.pins ?? base.selection).length;
		if (args.length - start > 6 * (size - 1)) return;
		const parents = new Map(),
			commits = new Map();
		for (let i = start; i < args.length; i += 3) {
			const links =
				args[i] === "--parent" ? parents : args[i] === "--after-commit" ? commits : null;
			if (
				!links ||
				!/^(?:[1-9]|1[0-6])$/.test(args[i + 1]) ||
				!/^(?:[1-9]|1[0-6])$/.test(args[i + 2])
			)
				return;
			const child = Number(args[i + 1]),
				other = Number(args[i + 2]);
			if (child > size || other > size || child === other || links.has(child)) return;
			links.set(child, other);
			for (let ancestor = other; ancestor; ancestor = links.get(ancestor))
				if (ancestor === child) return;
		}
		if (parents.size) base.parents = Array.from(parents, ([child, parent]) => ({ child, parent }));
		if (commits.size)
			base.afterCommit = Array.from(commits, ([child, prerequisite]) => ({ child, prerequisite }));
		return base;
	}
	const [action, runId, provider, version, ...pairs] = args;
	if (action === "prepare") {
		const [_, client, version, ...pins] = args;
		if (
			!["codex", "claude-code"].includes(client) ||
			typeof version !== "string" ||
			!pinFormat.test(version) ||
			!pins.length ||
			pins.length > 16 ||
			pins.some((p) => typeof p !== "string" || !pinFormat.test(p)) ||
			new Set(pins).size !== pins.length
		)
			return;
		return { action, provider: client, version, pins };
	}
	if (action === "status" && args.length === 1) return { action };
	if (typeof runId !== "string" || runId.length !== 36 || !handleFormat.test(runId)) return;
	if (action === "status" && args.length > 2) {
		if (provider === "all" && args.length === 3) return { action, runId, selectionMode: "all" };
		const pins = args.slice(3);
		if (
			provider === "selected" &&
			pins.length &&
			pins.length <= 16 &&
			pins.every((pin) => pinFormat.test(pin)) &&
			new Set(pins).size === pins.length
		)
			return { action, runId, selectionMode: "selected", pins };
		return;
	}
	if (["pause", "status", "recover", "retry", "start"].includes(action) && args.length === 2)
		return { action, runId };
	if (
		["review", "handback", "finish"].includes(action) &&
		args.length === 3 &&
		pinFormat.test(provider)
	)
		return { action, runId, pin: provider };
	if (
		action !== "dispatch" ||
		!["codex", "claude-code"].includes(provider) ||
		typeof version !== "string" ||
		version.length !== 32 ||
		!pinFormat.test(version) ||
		!pairs.length ||
		pairs.length % 2 ||
		pairs.length > 32
	)
		return;
	const selection = [];
	for (let i = 0; i < pairs.length; i += 2) {
		if (
			typeof pairs[i] !== "string" ||
			pairs[i].length !== 32 ||
			!pinFormat.test(pairs[i]) ||
			typeof pairs[i + 1] !== "string" ||
			!isAbsolute(pairs[i + 1]) ||
			/[\p{Cc}\p{Cf}]/u.test(pairs[i + 1])
		)
			return;
		selection.push({ pin: pairs[i], destination: pairs[i + 1] });
	}
	if (new Set(selection.map((item) => item.pin)).size !== selection.length) return;
	return { action, runId, provider, version, selection };
}

function preflightFailure(provider, destination) {
	return {
		status: "unavailable",
		message: `Open ${JSON.stringify(destination)} in ${provider} and check the account, checkout trust, and registered Pharaoh hooks. Retry this selection or use a separately prepared matching checkout.`,
	};
}

export async function runInstalledHandoffManager(input, deps) {
	try {
		const request = structuredClone(input);
		if (
			!request ||
			typeof request !== "object" ||
			(request.action === "dispatch" &&
				(!Array.isArray(request.selection) ||
					request.selection.length > 16 ||
					request.selection.some(
						(row) => !row || Object.keys(row).some((k) => !["pin", "destination"].includes(k)),
					)))
		)
			return { status: "invalid" };
		const args =
			request.action === "prepare" && Array.isArray(request.pins)
				? [request.action, request.provider, request.version, ...request.pins]
				: request.action === "dispatch"
					? [
							request.action,
							request.runId,
							request.provider,
							request.version,
							...request.selection.flatMap((row) => [row.pin, row.destination]),
						]
					: [
							request.action,
							...(request.runId ? [request.runId] : []),
							...(request.action === "status" && request.selectionMode
								? [request.selectionMode, ...(request.pins ?? [])]
								: []),
							...(["review", "handback", "finish"].includes(request.action) ? [request.pin] : []),
						];
		for (const [edges, flag, key] of [
			[request.parents, "--parent", "parent"],
			[request.afterCommit, "--after-commit", "prerequisite"],
		]) {
			if (edges === undefined) continue;
			if (
				!Array.isArray(edges) ||
				edges.length > 15 ||
				edges.some(
					(edge) =>
						!edge ||
						!Number.isSafeInteger(edge.child) ||
						!Number.isSafeInteger(edge[key]) ||
						Object.keys(edge).some((k) => k !== "child" && k !== key),
				)
			)
				return { status: "invalid" };
			for (const edge of edges) args.push(flag, String(edge.child), String(edge[key]));
		}
		const parsed = parseManagerArgs(args);
		if (!parsed || Object.keys(request).some((k) => !Object.hasOwn(parsed, k)))
			return { status: "invalid" };
		const session = await deps.access();
		if (session.canOpen !== true || !(await session.confirm()) || !session.current())
			return { status: "denied" };
		// Preparation can exceed the prompt deadline. Only the terminal can
		// verify both project-local registrations when launching workers.
		if (
			session.nativePrompt &&
			(parsed.action === "prepare" ||
				(session.projectLocal && ["start", "retry"].includes(parsed.action)))
		) {
			if (
				!["codex", "claude-code"].includes(session.client) ||
				args.some((token) => typeof token !== "string" || !/^[\w-]+$/.test(token))
			)
				return { status: "invalid" };
			const cli =
				session.nativePrompt === "launcher"
					? 'node "$HOME/.pharaoh/runtimes/mcp/launcher-v1.mjs"'
					: "pharaoh-mcp";
			const instructions =
				parsed.action === "prepare"
					? "Run this in the original checkout, then review the destinations before starting."
					: "After reviewing the destinations, run this in the original checkout to verify both project registrations and launch the selected workers.";
			return {
				status: "terminal_required",
				message: `No workers started. ${instructions}\n${cli} handoff manager --client ${session.client} ${args.join(" ")}`,
			};
		}
		let reviewedHead;
		const transaction = (write, callback) => {
			const result = session.withConsent(() => ({
				value: withHandoffManagerState(
					session.taskScope,
					["handback", "finish"].includes(parsed.action)
						? {
								...session,
								verifyEvent: (a, e) => e.kind === "handback" && a.currentPin === parsed.pin,
								reviewedSettlement: (a, e) =>
									e.kind === "handback" &&
									a.currentPin === parsed.pin &&
									assignedCheckout(a) &&
									git(a.destination, "rev-parse", "HEAD") === reviewedHead,
								localCommit: (a) => observedLocalCommit(a, reviewedHead),
							}
						: session,
					write,
					callback,
				),
			}));
			if (!result) throw new Error("checkout consent expired");
			return result.value;
		};
		let authority;
		try {
			authority = transaction(false, (_s, store) => store.authority);
		} catch (error) {
			if (
				error.code === "ENOENT" &&
				parsed.action === "status" &&
				!parsed.runId &&
				session.current()
			)
				return { status: "ok", runs: [] };
			throw error;
		}
		if (
			["status", "pause", "retry", "recover", "review", "handback", "finish"].includes(
				parsed.action,
			)
		)
			await reconcilePendingExits(session, recordHandoffEvent);
		if (parsed.action === "prepare")
			return await prepareSelection(parsed, session, authority, transaction);
		if (parsed.action === "start") {
			const plan = transaction(false, (state) =>
				state.prepared?.find((p) => p.authority === authority && p.runId === parsed.runId),
			);
			if (!plan) return { status: "stale" };
			// The stable handle names exactly the private plan the root user reviewed.
			return runInstalledHandoffManager(plan.dispatch, {
				...deps,
				access: async () => {
					const fresh = await deps.access();
					if (
						fresh.root !== session.root ||
						fresh.generation !== session.generation ||
						JSON.stringify(fresh.taskScope) !== JSON.stringify(session.taskScope)
					)
						throw new Error("checkout changed");
					return fresh;
				},
			});
		}
		const grant = {
			selectionMode: parsed.selectionMode,
			pins: parsed.pins,
			action: parsed.action,
			runId: parsed.runId,
			authority,
			installation: session.taskScope.localInstallation,
			epoch: session.taskScope.repoAccessEpoch,
		};
		if (["review", "handback", "finish"].includes(parsed.action)) {
			grant.pin = parsed.pin;
			const row = transaction(false, (state) =>
				ownedRun(state, grant).assignments.find((a) => a.currentPin === parsed.pin),
			);
			if (!row) return { status: "stale" };
			if (!row.released) {
				if (
					!assignedCheckout(row) ||
					row.origin !== session.root ||
					row.head !== session.head ||
					(await handoffCheckoutDigest(row.origin)) !== row.originBaseline
				)
					return {
						status: "blocked",
						message:
							"The assigned checkout or source changed. Review both checkouts before returning the writer.",
					};
				grant.reviewEvidence = await handoffCheckoutDigest(row.destination);
				reviewedHead = git(row.destination, "rev-parse", "--verify", "HEAD");
				grant.reviewHead = reviewedHead;
			}
		}
		if (parsed.action === "retry") {
			const run = transaction(false, (state) => structuredClone(ownedRun(state, grant)));
			grant.retryLaunches = [];
			for (const a of run.assignments.filter(
				(a) => a.failure === "preflight_failed" && !a.spawnAdmitted,
			)) {
				if (
					!deps.wake ||
					!deps.preflight ||
					!(await matchingHandoffCheckout(a)) ||
					(await deps.preflight(a.provider === "claude" ? "claude-code" : "codex", a, session)) !==
						true
				)
					return preflightFailure(a.provider, a.destination);
				grant.retryLaunches.push(a.launchId);
			}
		}
		if (parsed.action === "dispatch") {
			const scopeDigest = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
			const existing = transaction(false, (state) =>
				state.runs.find((run) => run.authority === authority && run.id === parsed.runId),
			);
			if (existing && existing.scope !== scopeDigest) return { status: "stale" };
			if (existing) {
				const installed = Boolean(deps.wake && deps.preflight);
				if (!installed && existing.assignments.some((a) => a.phase === "reserved"))
					return { status: "unavailable" };
				Object.assign(grant, {
					dispatchConsent: true,
					provider: existing.provider,
					selection: existing.assignments,
					scopeDigest,
				});
			} else {
				const selected = await selectedCatalogTasks(
					parsed.selection.map((row) => row.pin),
					parsed.version,
					session,
					transaction,
					parsed.parents,
					parsed.afterCommit,
				);
				if (selected.status !== "ok") return selected;
				const { tasks, ready, explicitParents } = selected;
				if (ready.length) {
					if (!deps.preflight || !deps.wake)
						return {
							status: "unavailable",
							message:
								"Check that the selected client trusts the isolated checkout and its registered Pharaoh hooks, then retry with a matching prepared checkout.",
						};
				}
				const origin = ready.length ? await realpath(session.root) : undefined;
				const originStat = origin && (await stat(origin, { bigint: true }));
				const baseline = origin && (await handoffCheckoutDigest(origin));
				const selection = [];
				for (const row of parsed.selection) {
					const task = tasks.find((t) => t.pin === row.pin);
					if (!task) return { status: "stale" };
					if (task.state === "finished") {
						selection.push({ id: task.taskId, pin: row.pin, generation: session.generation });
						continue;
					}
					const destination = await realpath(row.destination);
					const identity = await stat(destination, { bigint: true });
					const head = git(destination, "rev-parse", "HEAD");
					const branch = git(destination, "rev-parse", "--abbrev-ref", "HEAD");
					const assignment = {
						id: task.taskId,
						pin: row.pin,
						destination,
						destinationIdentity: `${identity.dev}:${identity.ino}`,
						originIdentity: `${originStat.dev}:${originStat.ino}`,
						origin,
						head,
						branch,
						baseline,
						repo: session.taskScope.repo,
						generation: session.generation,
						dependencies: task.blockedBy,
						afterCommit: selected.commits.get(task.taskId),
						parent: explicitParents.get(task.taskId) ?? task.parentId,
						logicalId: task.logicalId,
						groupId: task.groupId,
						interruptionId: task.interruptionId,
					};
					if (head !== session.head || !(await matchingHandoffCheckout(assignment)))
						return { status: "stale" };
					if ((await deps.preflight(parsed.provider, assignment, session)) !== true)
						return preflightFailure(parsed.provider, destination);
					selection.push(assignment);
				}
				Object.assign(grant, {
					version: parsed.version,
					dispatchConsent: true,
					provider: parsed.provider === "codex" ? "codex" : "claude",
					scopeDigest,
					selection,
				});
			}
		}
		if (!(await session.confirm()) || !session.current()) return { status: "denied" };
		let result = await runHandoffManager(parsed, {
			authorize: () => grant,
			read: (callback) => transaction(false, callback),
			transact: (callback) => transaction(true, callback),
			wake: (id, launch) => {
				if (!deps.wake) throw new Error("native supervisor unavailable");
				return deps.wake(id, launch, session);
			},
			stop: () => {}, // The detached supervisor observes the committed pause.
		});
		if (!session.current() || !(await session.confirm()) || !session.current())
			return { status: "denied" };
		if (["finish", "handback", "pause", "recover"].includes(parsed.action))
			await clearReleasedBindings(session, result);
		if (parsed.action === "finish") {
			await session.reconcile();
			if (!(await session.confirm()) || !session.current()) return { status: "denied" };
			const read = { ...grant, action: "status" };
			result = await runHandoffManager(read, {
				authorize: () => read,
				read: (callback) => transaction(false, callback),
			});
		}
		if (Array.isArray(result)) {
			if (!result.length) return { status: "ok", runs: result };
			const message = transaction(false, (state, store) =>
				state.runs
					.filter((run) => run.authority === authority)
					.flatMap((run, i) => {
						const rows = structuredClone(run.assignments);
						for (const row of rows) refreshAssignmentStatus(row, store, run);
						const phase = rows.every((a) => a.released)
							? "settled"
							: run.paused
								? "paused"
								: "active";
						return [
							`${i + 1}. ${run.provider} workers · ${phase} · ${run.id}`,
							...rows.map((a, j) => assignmentLine(run, a, `${i + 1}.${j + 1}`)),
						];
					})
					.join("\n"),
			);
			if (!session.current()) return { status: "denied" };
			return { status: "ok", runs: result, message };
		}
		return {
			status: "ok",
			runId: result.id,
			paused: result.paused,
			message: result.assignments.length
				? result.assignments.map((a, i) => assignmentLine(result, a, i + 1)).join("\n")
				: "The full run membership is unavailable. Select the saved tasks to inspect.",
			tasks: result.assignments.map((a) => ({
				title: a.title,
				role: a.role,
				failure: a.failure,
				exited: Boolean(a.exit),
				unresolvedOperations: a.operations.filter((op) => !op.receipt).length,
				taskId: a.id,
				pin: a.currentPin,
				phase: a.phase,
				writerReleased: Boolean(a.released),
				terminal: ["verified", "awaiting_result"].includes(a.phase),
				provider: a.provider,
				coverage: a.coverage,
				parentId: a.parent,
				logicalId: a.logicalId,
				groupId: a.groupId,
				interruptionId: a.interruptionId,
				blockedBy: a.dependencies,
				...(a.afterCommit && { afterCommit: a.afterCommit }),
				unresolvedDependencies: a.unresolvedDependencies,
				opened: Boolean(a.opened),
				progressAt: a.progressAt,
				proof: a.proof && handoffResultSummary(a.proof),
				external: a.external && { stage: "finished", ...handoffResultSummary(a.external) },
			})),
		};
	} catch (error) {
		const messages = {
			"local commit inspection failed":
				"Could not verify the checkout's Git history or files. Check Git and disk access and retry finish. The task remains open.",
			"review this writer first":
				"The checkout or assignment changed. Review the current writer and its external effects before confirming.",
			"worker settlement pending":
				"Pause the run, wait for the worker to exit, and reconcile every outstanding operation before reviewing the writer.",
			"uncertain writer cannot retry":
				"The supervisor may already have started this worker. Check its status and reconcile its work before returning the writer.",
			"assignment conflict":
				"This task or destination already has a writer. Check manager status for its run.",
			"origin writer unavailable":
				"The selected task already has a writer or an open edit. Review the current task list.",
			"unknown authorized run":
				"This run is unavailable in the current checkout. Open manager status here to see its runs.",
		};
		return Object.hasOwn(messages, error.message)
			? { status: "blocked", message: messages[error.message] }
			: { status: "unavailable" };
	}
}

/** Compose the independent supervisor against the same consent and installation
 * locks as CLI actions. The adapter supplies first-party launch evidence. */
export function installedHandoffSupervisor(launchId, access, adapter) {
	async function transaction(write, callback) {
		const session = await access();
		if (
			session.canOpen !== true ||
			!session.current() ||
			!(await session.confirm()) ||
			!session.current()
		)
			throw new Error("supervisor authority expired");
		const options = {
			...session,
			supervisorAuthorized: (id) => adapter.authorized(id, session) === true,
			verifyEvent: (assignment, event) => adapter.verifyEvent(assignment, event, session) === true,
		};
		const lock = session.tryWithConsent ?? session.withConsent;
		const until = performance.now() + 2500;
		do {
			try {
				const result = lock(() => ({
					value: withHandoffManagerState(session.taskScope, options, write, callback),
				}));
				if (result) return result.value;
				if (result !== null) throw new Error("supervisor consent expired");
			} catch (error) {
				if (error.code !== "HANDOFF_STORE_BUSY") throw error;
			}
			await delay(20);
		} while (performance.now() < until);
		throw new Error("supervisor store busy");
	}
	return createHandoffSupervisorService(launchId, {
		read: (callback) => transaction(false, callback),
		transact: (callback) => transaction(true, callback),
		wake:
			adapter.wake &&
			(async (id, next) => {
				const session = await access();
				if (
					!session.canOpen ||
					!session.current() ||
					!(await session.confirm()) ||
					!session.current() ||
					!adapter.authorized(launchId, session)
				)
					throw new Error("supervisor authority expired");
				return adapter.wake(id, next, session);
			}),
		verifyInstallation: (assignment, cwd) => adapter.verifyInstallation(assignment, cwd),
		verifyBaseline: (assignment) => adapter.verifyBaseline(assignment),
		openLaunchChannel: (assignment) => adapter.openLaunchChannel(assignment),
	});
}
