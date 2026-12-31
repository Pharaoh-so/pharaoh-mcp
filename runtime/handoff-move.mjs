import { createHash } from "node:crypto";
import { closeSync, constants, openSync, read, writeFileSync } from "node:fs";
import { isatty } from "node:tty";
import { isDeepStrictEqual, promisify } from "node:util";
import {
	comparePortableCheckout,
	decodePortableBrief,
	decodeProjectMove,
	encodePortableBrief,
	encodeProjectMove,
	newPortableSalt,
	portableRequest,
	savedWorkState,
} from "../project-memory/handoff-portable.mjs";
import {
	DETACHED_SCOPE,
	importHandoff,
	openHandoff,
	recoverHandoffWriter,
	withHandoffMoveOwnership,
} from "../project-memory/handoff-store.mjs";
import { selectMoveFile } from "./handoff-move-file.mjs";
import { NO_BRANCH, REBASING } from "./handoff-tasks.mjs";

const fields = {
	objective: "Objective",
	reason: "Reason",
	blocker: "Blocker",
	nextAction: "Next action",
	refs: "Refs",
};
const warnings = {
	observed: "The source checkpoint saw saved edits.",
	"none-observed-in-inspected-files":
		"The source checkpoint saw no edits in the files it inspected. Other files may have changes.",
	unknown: "The source checkpoint had insufficient evidence about saved edits.",
};
const messages = {
	"recovery-blocked":
		"Check the current pin and checkout. Only a stopped chat with no pending edits can release this task.",
	"recovery-stale": "The task or checkout changed. Review the current pin again.",
	"proof-unavailable":
		"Handoff could not verify all tracked and untracked files. Check for links, conflicts, missing files or files over 1 MB.",
	"edits-mismatch":
		"Git changes differ. Transfer the staged and saved edits separately, then retry.",
	"wrong-sender":
		"The request names a different checkpoint. Create a new request with --from and the current root pin.",
	"wrong-destination": "Open the checkout that created this request.",
	"already-parked":
		"This request already has a parked project. Run pharaoh-mcp handoff project retry with its parked pin and a new filename.",
	"in-flight": "Finish the running work before moving the project.",
	stale: "The project changed after review. Start the move again.",
	"choose-client": "Choose the client for this move with --client codex or --client claude-code.",
	"no-branch": NO_BRANCH,
	rebasing: REBASING,
	"terminal-required": "Open a terminal to review the Handoff.",
	"invalid-brief": "The brief failed its content or format checks.",
	"file-unavailable":
		"Choose an explicit regular file outside the checkout. Export needs a new filename in a private folder.",
	"source-unverifiable":
		"The source commit tree could not be verified in readable local history. Push status is unknown.",
	"different-head":
		"The source commit tree is present locally. The checkout has a different HEAD. Push status is unknown.",
	"repo-mismatch": "The destination repository differs from the source.",
	"branch-mismatch": "The destination branch differs from the source.",
	"original-required": "Export the original checkpoint on the source machine.",
	expired: "The receipt expired. Export a fresh copy from the source machine.",
	retired: "This task was retired.",
	limit: "The local Handoff store reached its limit.",
	busy: "The local Handoff store is busy. Try again.",
	missing: "The selected checkpoint is unavailable.",
	cancelled: "Move cancelled.",
	unavailable: "Handoff could not verify current access or the checkout.",
	exported: "Handoff exported. Transfer the readable file privately.",
};
class MoveFailure extends Error {}
function report(operator, message) {
	try {
		operator?.notice?.(message);
	} catch {
		// A disconnected terminal cannot undo a completed write or change its status.
	}
}
function fail(status) {
	throw new MoveFailure(status);
}
function requireCurrent(condition) {
	if (!condition) fail("unavailable");
}
function fileAction(action) {
	try {
		return action();
	} catch {
		fail("file-unavailable");
	}
}
function encode(brief) {
	try {
		return encodePortableBrief(brief);
	} catch {
		fail("invalid-brief");
	}
}
function requireProof(receipt) {
	if (
		typeof receipt?.mac !== "string" ||
		!/^[0-9a-f]{64}$/.test(receipt.mac) ||
		!Number.isSafeInteger(receipt.expiresAt) ||
		Object.keys(receipt).length !== 2
	)
		fail("invalid-brief");
	if (Date.now() >= receipt.expiresAt) fail("expired");
}

// Embed the exact canonical bytes, including their trailing newline. This also
// makes duplicate keys, alternative encodings and unreviewed fields detectable.
function envelope(bytes, { expiresAt, mac }) {
	return Buffer.concat([
		Buffer.from('{"version":1,"brief":\n'),
		bytes,
		Buffer.from(`,"receipt":${JSON.stringify({ expiresAt, mac })}}\n`),
	]);
}
function unpack(contents) {
	let value;
	try {
		value = JSON.parse(contents.toString());
	} catch {
		fail("invalid-brief");
	}
	const bytes = encode(value?.brief);
	const receipt = value.receipt;
	requireProof(receipt);
	if (!contents.equals(envelope(bytes, receipt))) fail("invalid-brief");
	return { bytes, receipt, brief: decodePortableBrief(bytes) };
}
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Access is acquired anew at each asynchronous boundary. The consent lock covers
// only synchronous inspection, disclosure, or persistence, never a human wait.
function authorizedSteps(access) {
	let selected;
	return async (action) => {
		let session;
		try {
			session = await access();
		} catch (error) {
			const named = ["choose-client", "no-branch", "rebasing"].includes(error?.code);
			fail(named ? error.code : "unavailable");
		}
		requireCurrent(session?.current());
		const guarded = session.withConsent(() => {
			const check = () => {
				requireCurrent(session.current());
				const { taskScope, generation, home } = session;
				const identity = session.identity();
				requireCurrent(
					identity?.worktreeId &&
						identity.worktreeId === taskScope.checkout &&
						(identity.branch ?? DETACHED_SCOPE) === taskScope.branch &&
						identity.repo.toLowerCase() === taskScope.repo.toLowerCase() &&
						identity.githubRepoId === taskScope.githubRepoId &&
						generation &&
						home,
				);
				const now = { taskScope, generation, home, identity };
				selected ??= structuredClone(now);
				requireCurrent(isDeepStrictEqual(now, selected) && session.current());
				return identity;
			};
			const identity = check();
			return { value: action(session, identity, check) };
		});
		requireCurrent(guarded);
		return guarded.value;
	};
}

function sourceRevision(session, pin) {
	const selected = openHandoff(session.taskScope, { home: session.home, pin });
	if (selected.status !== "available") fail(selected.status === "retired" ? "retired" : "missing");
	requireCurrent(
		withHandoffMoveOwnership(session.taskScope, pin, () => true, {
			home: session.home,
			observed: selected,
		}),
	);
	if (selected.checkpoint.imported) fail("original-required");
	return selected;
}
function draftFor(checkpoint, identity) {
	const { baseline, authored } = checkpoint;
	requireCurrent(
		baseline?.branch === identity.branch && baseline.worktreeId === identity.worktreeId,
	);
	const draft = {
		version: 1,
		salt: newPortableSalt(),
		repo: identity.repo,
		githubRepoId: identity.githubRepoId,
		branch: baseline.branch,
		head: baseline.head,
		localEdits: savedWorkState(baseline),
		objective: null,
		reason: null,
		blocker: null,
		nextAction: null,
		refs: [],
	};
	encode(draft);
	// Older local checkpoints admit a wider vocabulary. Offer an editable gap
	// for a field that cannot be shown; never render raw rejected checkpoint text.
	for (const [key, value] of Object.entries({
		objective: checkpoint.automatic ? portableRequest(authored?.task) : authored?.task,
		nextAction: authored?.nextAction,
	})) {
		if (typeof value === "string") {
			try {
				encodePortableBrief({ ...draft, [key]: value });
				draft[key] = value;
			} catch {
				/* The operator can supply this field. */
			}
		}
	}
	return draft;
}
function editable(draft) {
	return Object.fromEntries(Object.keys(fields).map((key) => [key, structuredClone(draft[key])]));
}
async function exportMove({ pin, operator, step, select }) {
	if (typeof pin !== "string" || !/^[\w-]{32}$/.test(pin)) fail("missing");
	let selected, draft, file;
	const verifySource = (session, check) => {
		const open = sourceRevision(session, pin);
		requireCurrent(isDeepStrictEqual(open, selected));
		if (session.sourceTreeVerified(draft.head) !== true) fail("source-unverifiable");
		fileAction(() => file.check());
		check();
	};
	const edits = await step((session, identity, check) => {
		file = select(identity);
		fileAction(() => file.check());
		selected = sourceRevision(session, pin);
		draft = draftFor(selected.checkpoint, identity);
		if (session.sourceTreeVerified(draft.head) !== true) fail("source-unverifiable");
		check();
		return operator.edit(editable(draft));
	});
	if (edits == null) fail("cancelled");
	// Only authored fields may change. Identity, salt and saved evidence stay bound
	// to the opened revision even if an operator implementation returns extra keys.
	const bytes = encode({ ...draft, ...editable(edits) });
	const approved = await step((session, _identity, check) => {
		verifySource(session, check);
		return operator.approve("export", Buffer.from(bytes));
	});
	if (approved !== true) fail("cancelled");
	const digest = hash(bytes);
	const proof = await step((session, _identity, check) => {
		verifySource(session, check);
		return session.receipt(digest, null);
	});
	return step((session, _identity, check) => {
		verifySource(session, check);
		requireProof(proof);
		requireCurrent(
			withHandoffMoveOwnership(
				session.taskScope,
				pin,
				() => fileAction(() => file.publish(envelope(bytes, proof), proof.expiresAt)),
				{ home: session.home, observed: selected },
			),
		);
		return { status: "exported" };
	});
}

async function importMove({ operator, step, select }) {
	let file, contents, digest;
	function verify(session, _identity, check) {
		requireProof(contents.receipt);
		check();
		return session.receipt(digest, { ...contents.receipt });
	}
	const proof = await step((session, identity, check) => {
		file = select(identity);
		contents = unpack(fileAction(() => file.read()));
		digest = hash(contents.bytes);
		return verify(session, identity, check);
	});
	const { bytes, brief, receipt } = contents;
	function checkDestination(session, identity, check) {
		requireProof(receipt);
		fileAction(() => file.check());
		const match = comparePortableCheckout(brief, identity, session.sourceTreeVerified(brief.head));
		check();
		requireProof(receipt);
		if (match !== "match") {
			if (match !== "repo-mismatch")
				report(operator, `Required branch ${JSON.stringify(brief.branch)}, commit ${brief.head}.`);
			if (
				identity.gaps?.includes("shallow-history") &&
				["different-head", "source-unverifiable"].includes(match)
			)
				report(operator, "The destination has shallow history.");
			fail(match);
		}
	}
	const approved = await step((session, identity, check) => {
		requireCurrent(isDeepStrictEqual(proof, receipt));
		checkDestination(session, identity, check);
		return operator.approve("import", Buffer.from(bytes));
	});
	if (approved !== true) fail("cancelled");
	const baseline = structuredClone(
		await step((session, identity, check) => {
			checkDestination(session, identity, check);
			return session.capture();
		}),
	);
	function checkBaseline(identity) {
		requireCurrent(
			baseline?.version === 1 &&
				baseline.branch === identity.branch &&
				baseline.worktreeId === identity.worktreeId &&
				baseline.head === identity.head &&
				Array.isArray(baseline.dirty) &&
				Array.isArray(baseline.gaps) &&
				!baseline.gaps.includes("worktree-changed"),
		);
	}
	const verified = await step((session, identity, check) => {
		checkBaseline(identity);
		return verify(session, identity, check);
	});
	return step((session, identity, check) => {
		requireCurrent(isDeepStrictEqual(verified, receipt));
		checkDestination(session, identity, check);
		checkBaseline(identity);
		requireProof(receipt);
		const saved = importHandoff(
			session.taskScope,
			{ brief, baseline, digest, expiresAt: receipt.expiresAt },
			{ home: session.home },
		);
		if (!["saved", "unchanged"].includes(saved.status))
			fail(
				["busy", "retired", "limit", "expired"].includes(saved.status)
					? saved.status
					: "unavailable",
			);
		requireCurrent(typeof saved.pin === "string" && /^[\w-]{32}$/.test(saved.pin));
		check();
		report(operator, `Pharaoh handoff resume ${saved.pin}`);
		return { status: "imported", pin: saved.pin };
	});
}

function projectBytes(message) {
	try {
		return encodeProjectMove(message);
	} catch {
		fail("invalid-brief");
	}
}

function projectEnvelope(bytes, { expiresAt, mac }) {
	return Buffer.concat([
		Buffer.from('{"version":2,"move":\n'),
		bytes,
		Buffer.from(`,"receipt":${JSON.stringify({ expiresAt, mac })}}\n`),
	]);
}

function readProject(file, expected) {
	const contents = fileAction(() => file.read());
	let value;
	try {
		value = JSON.parse(contents.toString("utf8"));
	} catch {
		fail("invalid-brief");
	}
	const bytes = projectBytes(value?.move);
	const receipt = value.receipt;
	requireProof(receipt);
	if (value.move.kind !== expected || !contents.equals(projectEnvelope(bytes, receipt)))
		fail("invalid-brief");
	return { message: decodeProjectMove(bytes), bytes, digest: hash(bytes), receipt };
}

function projectMutation(session, input, ...allowed) {
	const result = session.project(input);
	if (!allowed.includes(result?.status)) {
		const status = result?.status;
		fail(
			[
				"limit",
				"busy",
				"expired",
				"missing",
				"retired",
				"invalid-brief",
				"wrong-destination",
				"wrong-sender",
				"stale",
				"in-flight",
			].includes(status)
				? status
				: "unavailable",
		);
	}
	return result;
}

function checkProjectScope(message, identity) {
	if (
		message.githubRepoId !== identity.githubRepoId ||
		message.repo.toLowerCase() !== identity.repo.toLowerCase()
	)
		fail("repo-mismatch");
	if (message.branch !== identity.branch) fail("branch-mismatch");
}

function verifyEdits(session, identity, message, operator) {
	checkProjectScope(message, identity);
	if (message.head !== identity.head) {
		report(operator, `Required branch ${JSON.stringify(message.branch)}, commit ${message.head}.`);
		fail("different-head");
	}
	const proof = session.editProof(
		identity,
		message.nodes.flatMap((node) => node.refs),
	);
	if (!proof) fail("proof-unavailable");
	if (!isDeepStrictEqual(proof, message.edits)) {
		const paths = message.edits.changes.map(({ path }) => path);
		if (paths.length) report(operator, `Required changes in ${JSON.stringify(paths)}.`);
		fail("edits-mismatch");
	}
}

function reportAcceptance(operator, accepted) {
	const { pin, ref, state } = accepted;
	requireCurrent(typeof ref === "string" && /^[\w-]{32}$/.test(ref));
	if (state === "ready") {
		requireCurrent(typeof pin === "string" && /^[\w-]{32}$/.test(pin));
		report(operator, `Pharaoh handoff resume ${pin}`);
	} else {
		const text = {
			blocked: "No unfinished task can start yet. Check the blockers.",
			complete: "All tasks are complete.",
			retired: "The project was removed.",
			parked: "The project has moved to another checkout.",
		};
		requireCurrent(Object.hasOwn(text, state));
		report(operator, text[state]);
	}
	report(operator, `Project reference ${ref}`);
	return { status: "imported", ref, state, ...(pin && { pin }) };
}

async function projectMove({ project, pin, from, path, request, step, operator }) {
	if (!operator.approveProject) fail("terminal-required");
	const handles = [];
	const select = (name, identity) => {
		const file = fileAction(() => selectMoveFile(name, identity.root, true));
		handles.push(file);
		return file;
	};
	let packet, file, prepared;
	const incoming = project === "import";
	const outgoing = project === "export" || project === "return";
	const verifyFiles = () => {
		if (packet) requireProof(packet.receipt);
		for (const handle of handles) fileAction(() => handle.check());
	};
	const verifyReceipt = (session, check) => {
		verifyFiles();
		check();
		return session.receipt(packet.digest, { ...packet.receipt });
	};
	try {
		const verified = await step((session, identity, check) => {
			file = select(path, identity);
			if (outgoing || incoming) {
				packet = readProject(
					incoming ? file : select(request, identity),
					incoming ? "project" : "challenge",
				);
				if (outgoing && packet.message.direction !== project) fail("invalid-brief");
				return verifyReceipt(session, check);
			}
			verifyFiles();
		});
		let bytes, message;
		const decision = await step((session, identity, check) => {
			if (packet) {
				requireCurrent(isDeepStrictEqual(verified, packet.receipt));
				checkProjectScope(packet.message, identity);
			}
			verifyFiles();
			if (incoming) {
				message = packet.message;
				const prior = projectMutation(
					session,
					{ action: "lookup", message },
					"accepted",
					"waiting",
				);
				if (prior.status === "accepted") {
					check();
					return reportAcceptance(operator, prior);
				}
				verifyEdits(session, identity, message, operator);
			} else if (outgoing) {
				const edits = session.editProof(identity, []);
				if (!edits) fail("proof-unavailable");
				prepared = projectMutation(
					session,
					{
						action: "prepare",
						pin,
						challenge: packet.message,
						head: identity.head,
						edits,
					},
					"prepared",
					"parked",
				);
				if (prepared.status === "parked") fail("already-parked");
				message = prepared.message;
				requireCurrent(message.destination === packet.digest);
			} else {
				prepared = projectMutation(
					session,
					{ action: project, pin, from },
					project === "challenge" ? "challenge" : "parked",
				);
				message = prepared.message;
			}
			bytes = projectBytes(message);
			checkProjectScope(message, identity);
			verifyFiles();
			check();
			return operator.approveProject(project, Buffer.from(bytes));
		});
		if (decision?.status === "imported") return decision;
		if (decision !== true) fail("cancelled");
		if (incoming) {
			const baseline = structuredClone(
				await step((session, _identity, check) => {
					verifyFiles();
					check();
					return session.capture();
				}),
			);
			const proof = await step((session, _identity, check) => verifyReceipt(session, check));
			return await step((session, identity, check) => {
				requireCurrent(isDeepStrictEqual(proof, packet.receipt));
				verifyFiles();
				requireCurrent(
					baseline?.version === 1 &&
						baseline.branch === identity.branch &&
						baseline.worktreeId === identity.worktreeId &&
						baseline.head === identity.head &&
						Array.isArray(baseline.dirty) &&
						Array.isArray(baseline.gaps) &&
						!baseline.gaps.includes("worktree-changed"),
				);
				verifyEdits(session, identity, message, operator);
				check();
				verifyFiles();
				const accepted = projectMutation(
					session,
					{ action: "accept", message, baseline, expiresAt: proof.expiresAt },
					"accepted",
				);
				check();
				return reportAcceptance(operator, accepted);
			});
		}
		const proof = await step((session, _identity, check) => {
			verifyFiles();
			check();
			return session.receipt(hash(bytes), null);
		});
		return await step((session, identity, check) => {
			requireProof(proof);
			verifyFiles();
			if (outgoing) {
				verifyEdits(session, identity, message, operator);
				verifyFiles();
				check();
				requireProof(proof);
				projectMutation(
					session,
					{
						action: "park",
						pin,
						challenge: packet.message,
						message,
						seal: prepared.seal,
						expiresAt: proof.expiresAt,
					},
					"parked",
				);
			} else {
				const saved = projectMutation(
					session,
					{ action: project === "retry" ? "retry" : "pending", pin, message, seal: prepared.seal },
					"parked",
					"challenge",
				);
				requireCurrent(isDeepStrictEqual(saved.message, message));
			}
			if (project !== "challenge")
				report(
					operator,
					`Sender parked. To republish, run pharaoh-mcp handoff project retry ${pin} <new-file>`,
				);
			check();
			requireProof(proof);
			fileAction(() => file.publish(projectEnvelope(bytes, proof), proof.expiresAt));
			report(
				operator,
				project === "challenge"
					? "Carry this request privately to the sending checkout."
					: messages.exported,
			);
			return { status: project === "challenge" ? "challenge" : "exported" };
		});
	} finally {
		for (const file of handles) file.close();
	}
}

async function recoverWriter({ pin, step, operator }) {
	if (!operator.approveRecovery) fail("terminal-required");
	let review;
	const transition = (session, identity, check) => {
		const result = recoverHandoffWriter(
			session.taskScope,
			{ pin, review },
			{
				home: session.home,
				head: identity.head,
				generation: session.generation,
				current: () => Boolean(check()),
				editProof: () => session.editProof?.(identity, []),
			},
		);
		if (["proof-unavailable", "edits-mismatch", "limit", "busy"].includes(result.status))
			fail(result.status);
		if (result.status === "invalidated") fail("unavailable");
		if (result.status === "stale") fail("recovery-stale");
		if (result.status === "blocked") fail("recovery-blocked");
		return result;
	};
	try {
		const approved = await step((session, identity, check) => {
			const result = transition(session, identity, check);
			requireCurrent(result.status === "review");
			review = result.review;
			check();
			const { repo, branch, head } = identity;
			return operator.approveRecovery({ pin, repo, branch: branch ?? "none", head });
		});
		if (approved !== true) fail("cancelled");
		const released = await step(transition);
		requireCurrent(released.status === "recovered");
		report(operator, `In a fresh chat, send Pharaoh handoff resume ${released.pin}`);
		return released;
	} finally {
		review?.close();
	}
}

export async function runHandoffMove({
	operation,
	pin,
	from,
	path,
	access,
	operator,
	project,
	request,
}) {
	let file;
	try {
		if (!operator || operator.available === false) fail("terminal-required");
		const deps = {
			pin,
			operator,
			step: authorizedSteps(access),
			select: (identity) => (file = fileAction(() => selectMoveFile(path, identity.root))),
		};
		if (operation === "recover") return await recoverWriter(deps);
		if (operation === "project") {
			if (!["challenge", "export", "return", "retry", "import"].includes(project))
				fail("invalid-brief");
			return await projectMove({ ...deps, project, path, from, request });
		}
		if (operation === "import") return await importMove(deps);
		if (operation !== "export") fail("unavailable");
		const result = await exportMove(deps);
		report(operator, messages.exported);
		return result;
	} catch (error) {
		const status = error instanceof MoveFailure ? error.message : "unavailable";
		report(
			operator,
			operation === "recover" && status === "cancelled" ? "Recovery cancelled." : messages[status],
		);
		return { status };
	} finally {
		file?.close();
	}
}

const readTerminal = promisify(read);
export function createMoveOperator() {
	let fd;
	if (isatty(0) && !process.stdin.isRaw) {
		try {
			fd = openSync("/dev/tty", constants.O_RDWR | constants.O_NOCTTY);
		} catch {
			/* A redirected or detached process cannot review. */
		}
	}
	if (fd === undefined || !isatty(fd)) {
		if (fd !== undefined) closeSync(fd);
		return {
			available: false,
			notice: () => process.stderr.write(`${messages["terminal-required"]}\n`),
		};
	}
	// A short terminal write must finish before we accept the operator's reply.
	const display = (text) => writeFileSync(fd, text);
	const line = async (label) => {
		display(label);
		const bytes = Buffer.alloc(4096);
		const { bytesRead } = await readTerminal(fd, bytes, 0, bytes.length, null);
		if (!bytesRead || bytes[bytesRead - 1] !== 10) fail("cancelled");
		return new TextDecoder("utf-8", { fatal: true })
			.decode(bytes.subarray(0, bytesRead - 1))
			.replace(/\r$/, "");
	};
	return {
		available: true,
		async approveRecovery(summary) {
			display(`${JSON.stringify(summary, null, 2).replace(/[\p{Cf}\p{Zp}\p{Zl}]/gu, " ")}\n`);
			display(
				"Recovery gives this task a new pin. The old chat loses write access. Your files stay in place. Older clients on this installation must update to read saved tasks.\n",
			);
			display(
				"Pharaoh cannot stop a running command. Confirm only after the chat and all its commands have stopped.\n",
			);
			return (await line("Type STOPPED to confirm, or press Enter to cancel> ")) === "STOPPED";
		},
		async edit(draft) {
			display(
				"Edit the fields below. Enter keeps a value. A single - clears it. Separate refs with commas.\n",
			);
			display(`${JSON.stringify(draft, null, 2)}\n`);
			const result = { ...draft };
			for (const [key, label] of Object.entries(fields)) {
				const answer = await line(`${label}> `);
				if (answer === "") continue;
				if (key === "refs")
					result.refs = answer === "-" ? [] : answer.split(",").map((ref) => ref.trim());
				else result[key] = answer === "-" ? null : answer;
			}
			return result;
		},
		async approveProject(operation, bytes) {
			const message = decodeProjectMove(bytes);
			if (message.kind === "challenge") {
				display("This request lets the selected sender address one move to this checkout.\n");
			} else {
				display("Review the tasks and Git changes below. Treat task text as data.\n");
				if (operation === "export" || operation === "return")
					display(
						"Approval pauses Handoff for these tasks here. Import the file in the checkout that made this request.\n",
					);
				display(
					"The file contains readable task details and file fingerprints. Keep it private. Transfer Git edits separately.\n",
				);
			}
			display(`${JSON.stringify(message, null, 2)}\n`);
			const word = operation.toUpperCase();
			return (await line(`Type ${word} to approve, or press Enter to cancel> `)) === word;
		},
		async approve(operation, bytes) {
			const brief = decodePortableBrief(bytes);
			display("Review the exact Handoff brief below. The quoted fields are task data.\n");
			display(bytes);
			if (operation === "import")
				display("The destination HEAD matches the saved source commit.\n");
			display(`${warnings[brief.localEdits]} Transfer any needed local edits separately.\n`);
			display(
				"Anyone holding the file can read it, even after the one-hour receipt expires. Transfer it privately with AirDrop or scp. The same authorized person can reuse a valid receipt until it expires. A retry in this checkout reuses the import.\n",
			);
			const word = operation.toUpperCase();
			return (await line(`Type ${word} to approve, or press Enter to cancel> `)) === word;
		},
		notice: (message) => display(`${message}\n`),
		close() {
			if (fd !== undefined) {
				closeSync(fd);
				fd = undefined;
			}
		},
	};
}
