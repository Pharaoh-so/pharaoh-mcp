import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
	continueHandoff,
	DETACHED_SCOPE,
	openHandoff,
	retireHandoff,
	saveHandoff,
} from "../project-memory/handoff-store.mjs";
import { type MoveOperator, runHandoffMove } from "../runtime/handoff-move.mjs";
import type { MoveSession } from "../runtime/handoff-move-command.mjs";

const { saveImport } = vi.hoisted(() => ({ saveImport: vi.fn() }));
vi.mock("../project-memory/handoff-store.mjs", async (original) => ({
	...(await original<typeof import("../project-memory/handoff-store.mjs")>()),
	importHandoff: saveImport,
}));

const scope = {
	localInstallation: "1".repeat(64),
	actorId: 1,
	tenantId: 2,
	installationId: 3,
	githubRepoId: 42,
	repoAccessEpoch: 1,
	repo: "fixture/project",
	branch: "main",
	checkout: "fixture-source",
};
const identity = {
	repo: scope.repo,
	githubRepoId: 42,
	branch: "main",
	worktreeId: scope.checkout,
	head: "a".repeat(40),
	gaps: [] as string[],
};
const baseline = {
	version: 1 as const,
	capturedAt: 100,
	branch: "main",
	worktreeId: scope.checkout,
	head: identity.head,
	gaps: [],
	dirty: [],
};
const mac = "b".repeat(64);
const importedPin = "D".repeat(32);
let home: string, path: string, root: string, pin: string;
const receipt = vi.fn(async (_digest: string, _proof: unknown) => ({ expiresAt, mac }));
let expiresAt: number;
const approve = vi.fn<MoveOperator["approve"]>(async () => true);
const edit = vi.fn<MoveOperator["edit"]>(async (draft) => ({
	...draft,
	reason: "Fix the fixture",
	blocker: "None",
	refs: ["src/a.ts"],
}));
const notice = vi.fn();
const operator = { approve, edit, notice };
let session: MoveSession;
let access: () => Promise<MoveSession>;
const move = (operation: "import" | "export", file = path) =>
	runHandoffMove({
		...(operation === "export" ? { operation, pin } : { operation }),
		path: file,
		operator,
		access,
	});

beforeEach(() => {
	vi.clearAllMocks();
	home = mkdtempSync(join(realpathSync(tmpdir()), "move-fixture-"));
	root = join(home, "checkout");
	mkdirSync(root);
	path = join(home, "brief.json");
	expiresAt = Date.now() + 3600000;
	session = {
		taskScope: { ...scope },
		home,
		generation: "first",
		current: () => true,
		identity: () => ({ ...identity, root, gaps: [] }),
		sourceTreeVerified: () => true,
		capture: async () => structuredClone(baseline),
		receipt,
		withConsent: (action) => action(),
	};
	access = async () => ({ ...session });
	saveImport.mockReturnValue({ status: "saved", pin: importedPin, taskId: "private-task" });
	const saved = saveHandoff(
		scope,
		{
			sessionRef: "5".repeat(64),
			cursor: 0,
			checkpoint: {
				authored: { task: "Review the fixture", nextAction: "Run the checks" },
				baseline,
				cards: ["private card marker"],
			},
		},
		{ home },
	);
	if (saved.status !== "saved") throw new Error("Fixture setup failed");
	pin = saved.pin;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const unavailable = ["actor", "generation", "head", "consent", "offline"];
const statuses = {
	...Object.fromEntries(unavailable.map((name) => [name, "unavailable"])),
	success: "recovered",
	detached: "recovered",
	cancel: "cancelled",
	proof: "recovery-stale",
	missing: "proof-unavailable",
	sibling: "recovery-stale",
	terminal: "terminal-required",
};
it.each(Object.entries(statuses))("reviews a stopped writer (%s)", async (test, expected) => {
	const branch = test === "detached" ? null : baseline.branch;
	const at = { ...scope, branch: branch ?? DETACHED_SCOPE };
	Object.assign(session, {
		taskScope: { ...at },
		identity: () => ({ ...identity, branch, root }),
	});
	const checkpoint = {
		baseline: { ...baseline, branch },
		automatic: true,
		authored: { task: "Private task detail" },
	};
	const input = { sessionRef: "2".repeat(64), cursor: 0, checkpoint };
	const seed = saveHandoff(at, input, { home });
	if (seed.status !== "saved") throw new Error("Fixture seed");
	const holder = "f".repeat(64);

	const claim = { sessionRef: holder, explicit: true, pin: seed.pin, turnRef: "e".repeat(64) };
	const selected = continueHandoff(at, claim, { home });
	if (selected.status !== "continued") throw new Error("Fixture claim");
	const edits = { digest: "d".repeat(64), paths: 2, changes: [] };
	session.editProof = () => (test === "missing" ? undefined : edits);
	if (test === "offline") access = vi.fn().mockRejectedValue(new Error("Private diagnostic"));
	const approveRecovery = vi.fn(async () => {
		if (test === "actor") session.taskScope.actorId = 2;
		if (test === "generation") session.generation = "revoked";
		if (test === "head") session.identity = () => ({ ...identity, head: "c".repeat(40), root });
		if (test === "proof") edits.digest = "1".repeat(64);
		if (test === "consent") session.current = () => false;

		if (test === "sibling") {
			const other = { ...at, checkout: "made-up-other" };
			expect(saveHandoff(other, input, { home }).status).toBe("saved");
		}
		return test !== "cancel";
	});

	const { pin, taskId } = seed;
	const before = openHandoff(at, { home, pin });
	const terminal = { ...operator, approveRecovery, available: test !== "terminal" };
	const result = await runHandoffMove({ operation: "recover", pin, operator: terminal, access });
	const denied = ["terminal", "missing", "offline"].includes(test);
	expect(approveRecovery).toHaveBeenCalledTimes(denied ? 0 : 1);
	const output = JSON.stringify([notice.mock.calls, approveRecovery.mock.calls]);
	for (const hidden of [holder, selected.writerRef, "Private task detail", "Private diagnostic"])
		expect(output).not.toContain(hidden);
	if (expected === "recovered") {
		if (result.status !== "recovered") throw new Error("No recovery receipt");
		expect(result.pin).not.toBe(pin);
		expect(output).toContain(`Pharaoh handoff resume ${result.pin}`);
		expect(openHandoff(at, { home, pin: result.pin })).toMatchObject({ taskId });
	} else {
		expect(result.status).toBe(expected);
		expect(openHandoff(at, { home, pin })).toEqual(before);
	}
});

it("signs only the exact reviewed bytes, publishes exclusively at 0600 and verifies twice to import", async () => {
	expect(await move("export")).toEqual({ status: "exported" });
	const bytes = readFileSync(path);
	expect(statSync(path).mode & 0o777).toBe(0o600);
	const envelope = JSON.parse(bytes.toString());
	expect(envelope.brief.reason).toBe("Fix the fixture");
	expect(envelope.brief.localEdits).toBe("none-observed-in-inspected-files");
	for (const secret of [home, scope.checkout, pin, "private card marker"])
		expect(bytes.toString()).not.toContain(secret);
	const review = approve.mock.calls[0][1];
	expect(bytes.includes(review)).toBe(true);
	const digest = createHash("sha256").update(review).digest("hex");
	expect(receipt.mock.calls).toEqual([[digest, null]]);
	expect(await move("export")).toEqual({ status: "file-unavailable" });
	expect(readFileSync(path)).toEqual(bytes);
	expect(await move("import")).toEqual({ status: "imported", pin: importedPin });
	expect(receipt.mock.calls.slice(1)).toEqual([
		[digest, envelope.receipt],
		[digest, envelope.receipt],
	]);
	expect(approve.mock.calls[1][1]).toEqual(review);
	expect(saveImport).toHaveBeenCalledExactlyOnceWith(
		scope,
		{ brief: envelope.brief, baseline, digest, expiresAt },
		{ home },
	);
});

it.each([
	"reason",
	"nextAction",
	"refs",
] as const)("refuses a prohibited %s before issue and after file tampering", async (field) => {
	const bad = field === "refs" ? ["../private"] : "Read /private/synthetic";
	edit.mockImplementationOnce(async (draft) => ({ ...draft, [field]: bad }));
	expect(await move("export")).toEqual({ status: "invalid-brief" });
	expect(receipt).not.toHaveBeenCalled();
	expect(approve).not.toHaveBeenCalled();
	expect(await move("export")).toEqual({ status: "exported" });
	const text = readFileSync(path, "utf8");
	const brief = JSON.parse(text).brief;
	writeFileSync(
		path,
		text.replace(
			JSON.stringify(brief, null, 2),
			JSON.stringify({ ...brief, [field]: bad }, null, 2),
		),
	);
	expect(await move("import")).toEqual({ status: "invalid-brief" });
	expect(approve).toHaveBeenCalledTimes(1);
	expect(saveImport).not.toHaveBeenCalled();
});

it.each([
	"generation",
	"worktree",
	"scope",
	"head",
	"root",
	"gaps",
	"consent",
] as const)("rejects changed %s after review", async (change) => {
	expect(await move("export")).toEqual({ status: "exported" });
	approve.mockImplementationOnce(async () => {
		if (change === "generation") session = { ...session, generation: "second" };
		if (change === "scope") session.taskScope.actorId = 5;
		if (change === "consent") session.current = () => false;
		if (change === "worktree")
			session.identity = () => ({ ...identity, gaps: [], worktreeId: "different", root });
		if (change === "head")
			session.identity = () => ({ ...identity, gaps: [], head: "b".repeat(40), root });
		if (change === "root") session.identity = () => ({ ...identity, gaps: [], root: home });
		if (change === "gaps")
			session.identity = () => ({ ...identity, gaps: ["shallow-history"], root });
		return true;
	});
	expect((await move("import")).status).toBe("unavailable");
	expect(saveImport).not.toHaveBeenCalled();
});

it("compares the captured destination baseline even when the live checkout switches back", async () => {
	expect(await move("export")).toEqual({ status: "exported" });
	session.capture = async () => ({ ...baseline, worktreeId: "other" });
	expect(await move("import")).toEqual({ status: "unavailable" });
	expect(saveImport).not.toHaveBeenCalled();
});

it("rechecks authority and expiry after verification and before saving", async () => {
	expect(await move("export")).toEqual({ status: "exported" });
	receipt
		.mockImplementationOnce(async () => ({ expiresAt, mac }))
		.mockImplementationOnce(async () => {
			vi.spyOn(Date, "now").mockReturnValue(expiresAt + 1);
			return { expiresAt, mac };
		});
	onTestFinished(() => vi.restoreAllMocks());
	expect(await move("import")).toEqual({ status: "expired" });
	expect(saveImport).not.toHaveBeenCalled();
});

it.each([
	"different-head",
	"source-unverifiable",
] as const)("withholds brief until checkout classification succeeds (%s)", async (status) => {
	expect(await move("export")).toEqual({ status: "exported" });
	session.identity = () => ({ ...identity, gaps: [], head: "c".repeat(40), root });
	session.sourceTreeVerified = () => status === "different-head";
	expect(await move("import")).toEqual({ status });
	expect(approve).toHaveBeenCalledTimes(1);
	expect(notice.mock.calls.flat().join(" ")).toMatch(/push status is unknown/i);
	const shown = notice.mock.calls.flat().join(" ");
	expect(shown).toContain(identity.head);
	expect(shown).toContain(identity.branch);
	expect(shown).not.toContain("Fix the fixture");
});

it("rejects redirected paths, regular-file replacement and checkout-local output", async () => {
	const dir = join(home, "transfer");
	mkdirSync(dir);
	const file = join(dir, "move");
	symlinkSync(dir, join(home, "alias"));
	for (const name of [join(home, "alias", "move"), join(root, "move")]) {
		expect(await move("export", name)).toEqual({ status: "file-unavailable" });
	}
	approve.mockImplementationOnce(async () => {
		renameSync(dir, `${dir}-old`);
		symlinkSync(root, dir);
		return true;
	});
	expect(await move("export", file)).toEqual({ status: "file-unavailable" });
	expect(existsSync(file)).toBe(false);
	expect(await move("export")).toEqual({ status: "exported" });
	approve.mockImplementationOnce(async () => {
		renameSync(path, `${path}-old`);
		writeFileSync(path, "changed");
		return true;
	});
	expect(await move("import")).toEqual({ status: "file-unavailable" });
	expect(saveImport).not.toHaveBeenCalled();
});

it("declines a retired source after approval without signing or writing", async () => {
	approve.mockImplementationOnce(async () => {
		retireHandoff(scope, pin, { home });
		return true;
	});
	expect(await move("export")).toEqual({ status: "retired" });
	expect(receipt).not.toHaveBeenCalled();
	expect(existsSync(path)).toBe(false);
});

it("does not disclose a tampered but structurally valid payload or a changed verification reply", async () => {
	expect(await move("export")).toEqual({ status: "exported" });
	writeFileSync(path, readFileSync(path, "utf8").replace("Fix the fixture", "New fixture reason"));
	receipt.mockRejectedValueOnce(new Error("private remote detail"));
	expect(await move("import")).toEqual({ status: "unavailable" });
	receipt.mockResolvedValueOnce({ expiresAt, mac: "e".repeat(64) });
	expect(await move("import")).toEqual({ status: "unavailable" });
	expect(approve).toHaveBeenCalledTimes(1);
	expect(notice.mock.calls.flat().join(" ")).not.toMatch(
		/New fixture reason|private remote detail/,
	);
	expect(notice.mock.calls.flat().join(" ")).not.toContain(identity.head);
});

it.each([
	"repo-mismatch",
	"branch-mismatch",
] as const)("limits the checkout hint on %s", async (status) => {
	expect(await move("export")).toEqual({ status: "exported" });
	const branch = status === "branch-mismatch" ? "work/other" : scope.branch;
	const githubRepoId = status === "repo-mismatch" ? 43 : scope.githubRepoId;
	session.taskScope = { ...scope, branch, githubRepoId };
	session.identity = () => ({ ...identity, root, branch, githubRepoId, gaps: [] });
	expect(await move("import")).toEqual({ status });
	const shown = notice.mock.calls.flat().join(" ");
	expect(shown.includes(identity.head)).toBe(status === "branch-mismatch");
	expect(shown).not.toContain("Fix the fixture");
	expect(approve).toHaveBeenCalledTimes(1);
});

it("preserves the completed result if the terminal disconnects during the final notice", async () => {
	notice.mockImplementationOnce(() => {
		throw new Error("terminal closed");
	});
	expect(await move("export")).toEqual({ status: "exported" });
	notice.mockImplementationOnce(() => {
		throw new Error("terminal closed");
	});
	expect(await move("import")).toEqual({ status: "imported", pin: importedPin });
});

it("keeps the signed bytes separate from a mutable review buffer", async () => {
	approve.mockImplementationOnce(async (_operation, preview) => {
		preview.fill(0);
		return true;
	});
	expect(await move("export")).toEqual({ status: "exported" });
	expect(JSON.parse(readFileSync(path, "utf8")).brief.reason).toBe("Fix the fixture");
});

it("uses fresh access after receipt issuance and each verification", async () => {
	const original = access;
	let revoked = false;
	access = async () => {
		if (revoked) throw new Error("revoked");
		return original();
	};
	receipt.mockImplementationOnce(async () => {
		revoked = true;
		return { expiresAt, mac };
	});
	expect(await move("export")).toEqual({ status: "unavailable" });
	expect(existsSync(path)).toBe(false);
	revoked = false;
	expect(await move("export")).toEqual({ status: "exported" });
	for (const after of [1, 2]) {
		revoked = false;
		if (after === 2) receipt.mockResolvedValueOnce({ expiresAt, mac });
		receipt.mockImplementationOnce(async () => {
			revoked = true;
			return { expiresAt, mac };
		});
		expect(await move("import")).toEqual({ status: "unavailable" });
		expect(saveImport).not.toHaveBeenCalled();
	}
});

it("refuses cancelled review, a late exclusive-create collision, FIFO, symlink and oversized input", async () => {
	approve.mockResolvedValueOnce(false);
	expect(await move("export")).toEqual({ status: "cancelled" });
	expect(receipt).not.toHaveBeenCalled();
	receipt.mockImplementationOnce(async () => {
		writeFileSync(path, "original");
		return { expiresAt, mac };
	});
	expect(await move("export")).toEqual({ status: "file-unavailable" });
	expect(readFileSync(path, "utf8")).toBe("original");
	expect(spawnSync("mkfifo", [`${path}.fifo`]).status).toBe(0);
	symlinkSync(path, `${path}.link`);
	writeFileSync(`${path}.large`, Buffer.alloc(65536));
	for (const f of [`${path}.fifo`, `${path}.link`, `${path}.large`, root]) {
		expect(await move("import", f)).toEqual({ status: "file-unavailable" });
	}
	expect(saveImport).not.toHaveBeenCalled();
});

it("keeps private facts off stdout and refuses redirected terminal approval before access", () => {
	const module = new URL("../runtime/handoff-move.mjs", import.meta.url).href;
	const child = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import { createMoveOperator, runHandoffMove } from ${JSON.stringify(module)};
		const operator = await createMoveOperator();
		const result = await runHandoffMove({ operation: "export", path: "/private/synthetic", operator,
			access() { throw Error("should not run") } });
		process.exitCode = result.status === "terminal-required" ? 0 : 1;
		operator.close?.();
	`,
		],
		{ input: "EXPORT\n", encoding: "utf8" },
	);
	expect(child.status).toBe(0);
	expect(child.stdout).toBe("");
	expect(child.stderr).toBe("Open a terminal to review the Handoff.\n");
});

it("reports only the trusted client-selection code from access", async () => {
	access = async () => {
		throw Object.assign(new Error("private failure detail"), { code: "choose-client" });
	};
	expect(await move("export")).toEqual({ status: "choose-client" });
	expect(notice.mock.calls.flat().join(" ")).toMatch(/--client codex or --client claude-code/);
	expect(notice.mock.calls.flat().join(" ")).not.toContain("private failure detail");
});

it("drives every terminal field and both case-sensitive confirmations on a simulated terminal", async () => {
	expect(await move("export")).toEqual({ status: "exported" });
	const reviewed = Buffer.from(approve.mock.calls[0][1]);
	const replies = [
		"",
		"A new reason",
		"-",
		"A new next action",
		"src/a.ts, src/b.ts",
		"export",
		"EXPORT",
		"IMPORT",
		"yes",
		"STOPPED",
	];
	const writes: Buffer[] = [];
	const fd = 773;
	const close = vi.fn();
	vi.resetModules();
	vi.doMock("node:tty", async (original) => ({
		...(await original<typeof import("node:tty")>()),
		isatty: (value: number) => value === 0 || value === fd,
	}));
	vi.doMock("node:fs", async (original) => ({
		...(await original<typeof import("node:fs")>()),
		openSync: (device: string) => {
			expect(device).toBe("/dev/tty");
			return fd;
		},
		closeSync: close,
		writeFileSync: (device: number, bytes: string | Buffer) => {
			expect(device).toBe(fd);
			writes.push(Buffer.from(bytes));
		},
		read: Object.assign(vi.fn(), {
			[promisify.custom]: async (device: number, buffer: Buffer) => {
				expect(device).toBe(fd);
				const reply = replies.shift();
				if (reply === undefined) throw new Error("Unexpected terminal read");
				return { bytesRead: buffer.write(`${reply}\n`) };
			},
		}),
	}));
	try {
		const terminal = (await import("../runtime/handoff-move.mjs")).createMoveOperator();
		if (!("edit" in terminal)) throw new Error("Missing terminal");
		const input = {
			objective: "Review the fixture",
			reason: null,
			blocker: "Waiting",
			nextAction: null,
			refs: [],
		};
		expect(await terminal.edit(input)).toEqual({
			...input,
			reason: "A new reason",
			blocker: null,
			nextAction: "A new next action",
			refs: ["src/a.ts", "src/b.ts"],
		});
		expect(await terminal.approve("export", reviewed)).toBe(false);
		expect(await terminal.approve("export", reviewed)).toBe(true);
		expect(await terminal.approve("import", reviewed)).toBe(true);
		const summary = { pin, repo: scope.repo, head: identity.head, branch: scope.branch };
		expect(await terminal.approveRecovery?.(summary)).toBe(false);
		expect(await terminal.approveRecovery?.(summary)).toBe(true);
		terminal.close?.();
		expect(close).toHaveBeenCalledExactlyOnceWith(fd);
		expect(replies).toEqual([]);
		expect(writes.filter((bytes) => bytes.equals(reviewed))).toHaveLength(3);
		const shown = Buffer.concat(writes).toString();
		expect(shown).toContain(pin);
		expect(shown).toContain("STOPPED");
		expect(shown).toContain("commands");
		expect(shown).toContain("even after the one-hour receipt expires");
		expect(shown).toContain("same authorized person can reuse");
		expect(shown).toContain("Other files may have changes");
		expect(shown).toContain("destination HEAD matches");
	} finally {
		vi.doUnmock("node:tty");
		vi.doUnmock("node:fs");
		vi.resetModules();
	}
});
