import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, onTestFinished, type TestContext, vi } from "vitest";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import { portableRequest } from "../project-memory/handoff-portable.mjs";
import { saveHandoff } from "../project-memory/handoff-store.mjs";
import {
	createHandoffCatalogAccess,
	createHandoffMoveAccess,
	runHandoffTaskCommand,
} from "../runtime/handoff-move-command.mjs";
import {
	continuationRequest,
	extendRequest,
	isHandoffContinuation,
	pendingHandoffTurn,
	screenHandoffPrompt as screen,
} from "../runtime/handoff-pending.mjs";
import { pickHandoffTasks } from "../runtime/handoff-picker.mjs";
import {
	type HandoffTaskSummary,
	NO_BRANCH,
	REBASING,
	rememberHandoffPlan,
	runHandoffTasks,
} from "../runtime/handoff-tasks.mjs";
import { worktreeHookAnalysis } from "../src/local-host.js";
import { askEveryTime, checkoutFixture, temporaryHome } from "./fixtures/handoff-install.js";

const draftScope = {
	localInstallation: "a".repeat(64),
	tenantId: "fixture",
	installationId: 3,
	githubRepoId: 7,
	repoAccessEpoch: 1,
	actorId: 42,
	repo: "example/fixture",
	branch: "main",
	checkout: "b".repeat(64),
};

function startDraft(home: string, sessionRef: string, expiresAt: number) {
	return pendingHandoffTurn({
		home,
		scope: draftScope,
		sessionRef,
		epoch: "fixture-epoch",
		nativeTurn: "fixture-turn",
		expiresAt,
		current: () => true,
	});
}

const fingerprint = (digit: string, path = "target.ts") => [[path, digit.repeat(64)]];
const before = fingerprint("a");
const after = fingerprint("b");
const changedAgain = fingerprint("c");
const memoryFiles = (home: string, prefix = "handoff-turn-") => {
	const root = memoryClientRoot(home);
	return existsSync(root) ? readdirSync(root).filter((name) => name.startsWith(prefix)) : [];
};

it("seals independent session drafts and refuses expired receipts", () => {
	const home = temporaryHome();
	const clock = vi.spyOn(Date, "now");
	const now = Date.now();
	onTestFinished(() => clock.mockRestore());
	clock.mockReturnValue(now);
	const first = startDraft(home, `ab${"1".repeat(62)}`, now + 5_000);
	const second = startDraft(home, `ab${"2".repeat(62)}`, now + 300_000);
	const one = { task: "Fix the made-up first session task." };
	const two = { task: "Add the made-up second session task." };
	first.start(one, undefined);
	second.start(two, undefined);
	const root = memoryClientRoot(home);
	const drafts = memoryFiles(home);
	const retained = drafts.map((name) => readFileSync(join(root, name), "utf8")).join("\n");
	expect(retained).not.toContain(one.task);
	expect(retained).not.toContain(two.task);
	expect(first.read()?.authored).toEqual(one);
	expect(second.read()?.authored).toEqual(two);
	first.observe("call", before);
	const transcript = { gaps: ["card-evidence-unavailable"] };
	expect(first.verify("call", undefined, after, transcript)).toMatchObject({ after, transcript });
	const busy = { status: "busy" };
	expect(first.promote("call", undefined, after, () => ({ ...busy }))).toEqual(busy);
	const retry = first.verify("call", undefined, after, { gaps: ["transcript-unavailable"] });
	expect(retry).toMatchObject({ after, transcript });
	expect(first.verify("call", undefined, changedAgain)).toBe(false);
	const neverSave = vi.fn();
	expect(first.promote("call", undefined, after, neverSave)).toBeUndefined();
	expect(neverSave).not.toHaveBeenCalled();
	clock.mockReturnValue(now + 5_001);
	expect(first.read()).toBeUndefined();
	clock.mockReturnValue(now + 181_000);
	expect(second.read()?.authored).toEqual(two);
	second.observe("late", before);
	expect(second.verify("late", undefined, after)).toMatchObject({ after });
	const saved = { status: "saved", taskId: "fixture", pin: "at-181" };
	expect(second.promote("late", undefined, after, () => saved)).toEqual(saved);
	expect(second.read()?.expected).toEqual({ taskId: saved.taskId, pin: saved.pin });
	second.observe("expires", after);
	expect(second.verify("expires", saved, changedAgain)).toMatchObject({ after: changedAgain });
	clock.mockReturnValue(now + 300_000);
	expect(second.read()).toBeUndefined();
	expect(second.promote("expires", saved, changedAgain, neverSave)).toBeUndefined();
	expect(neverSave).not.toHaveBeenCalled();
});

it("advances a boundary while preserving each outstanding admission and rejecting duplicate callbacks", () => {
	const home = temporaryHome();
	const expires = Date.now() + 300_000;
	const other = startDraft(home, "a".repeat(64), expires);
	const turn = startDraft(home, "b".repeat(64), expires);
	const prior = { taskId: "fixture", pin: "before" };
	const next = { ...prior, pin: "after" };
	other.start({ task: "Fix another fixture." });
	other.observe("other", before);
	expect(other.verify("other", undefined, after)).toBeTruthy();
	turn.start(undefined, prior);
	for (let i = 0; i < 24; i++) turn.observe(String(i), before);
	expect(turn.verify("0", prior, after)).toBeTruthy();
	expect(turn.read().edits).toHaveLength(24);
	const boundary = vi.fn(() => ({ ...next, status: "saved" }));
	other.promote("other", undefined, after, () => {
		turn.advance(prior, boundary);
		return { taskId: "other", pin: "saved", status: "saved" };
	});
	expect(boundary).toHaveBeenCalledOnce();
	expect(turn.read().expected).toEqual(next);
	expect(turn.read().completed).toEqual([]);
	expect(turn.read().edits).toHaveLength(24);
	for (let i = 0; i < 24; i++) {
		const id = String(i);
		turn.observe(id, after);
		expect(turn.verify(id, prior, after)).toBe(false);
		expect(turn.verify(id, next, after)).toBeTruthy();
		turn.stale(id);
	}
	expect(turn.read().edits).toEqual([]);
	turn.observe("fresh", after);
	expect(turn.verify("fresh", next, before)).toBeTruthy();
	expect(turn.read().edits).toHaveLength(1);
	const saved = { ...next, pin: "fresh", status: "saved" };
	expect(turn.promote("fresh", next, before, () => saved)).toEqual(saved);
});

it.each([
	"saved",
	"unchanged files",
])("accepts edit 25 after 24 completed calls (%s), without admitting replays", (mode) => {
	const home = temporaryHome();
	const draft = startDraft(home, "a".repeat(64), Date.now() + 300_000);
	draft.start({ task: "Fix the made-up target." }, undefined);
	const files = (value: number) => [["target.ts", value.toString(16).padStart(64, "0")]];
	const id = (value: number) => String(value).padStart(128, "x");
	let expected: { taskId: string; pin: string } | undefined;
	for (let i = 1; i <= 25; i++) {
		const call = id(i);
		draft.observe(call, files(i - 1));
		if (mode === "unchanged files" && i <= 24) {
			draft.stale(call);
			continue;
		}
		const after = files(i);
		expect(draft.verify(call, expected, after), call).toMatchObject({ after });
		const next = { taskId: "fixture", pin: String(i) };
		expect(
			draft.promote(call, expected, after, () => ({ ...next, status: "saved" })),
		).toMatchObject(next);
		expected = next;
	}
	expect(draft.read()?.expected.pin).toBe("25");
	for (const call of [id(1), id(25)]) {
		draft.observe(call, files(25));
		expect(draft.verify(call, expected, files(26))).toBe(false);
	}
	for (let i = 26; i <= 50; i++) draft.observe(id(i), files(25));
	expect(draft.read()?.edits).toHaveLength(24);
	expect(draft.verify(id(50), expected, files(26))).toBe(false);
	expect(draft.verify(id(26), expected, files(26))).toBeTruthy();
	const saved = { status: "saved", taskId: "fixture", pin: "26" };
	expect(draft.promote(id(26), expected, files(26), () => saved)).toEqual(saved);
	draft.observe(id(51), files(26));
	expect(draft.verify(id(51), saved, files(27))).toBeTruthy();
});

// Pre-inline formats must still match the writer's 0.3.114 task.
function screenHandoffPrompt(prompt: string) {
	const result = screen(prompt);
	if (!result || !("task" in result)) return result;
	const { goalRef, ...authored } = result;
	const lines = prompt
		.split(/\r?\n/)
		.filter((line) => !/^\s*next action:/i.test(line))
		.map((line) => line.trim().replace(/\s+/g, " "))
		.filter(Boolean);
	expect(goalRef).toBe(createHash("sha256").update(JSON.stringify(lines)).digest("hex"));
	return authored;
}

const caution = "Part of this request was not saved. Ask before editing.";
const requests = [
	"Create a new endpoint for task archiving in the tasks router.",
	"Write a migration that adds a due_date column to tasks.",
	"Build a dashboard page that lists overdue tasks.",
	"Debug why the webhook dispatcher retries forever.",
	"Migrate the logger to pino.",
	"Delete the unused validators in shared/validators.ts.",
	"Improve error messages when the JWT is expired.",
	"Optimize the notification query, it is slow.",
	"Upgrade express to v5.",
	"Convert the auth middleware to async/await.",
	"Extend the user model with a timezone field.",
	"Rewrite the email sender to use SES.",
	"Investigate the 500 on POST /tasks and fix it.",
];

it.each([
	...requests,
	"Fix the status message when no changes are detected.",
	"Fix the login bug in src/auth/routes.ts, then run the auth tests.",
	"Add a test.",
	"Please refactor the parser.",
	"Can you add coverage?",
	"Can you fix the stale return value?",
	"We need to add coverage for the save path.",
])("keeps the authored objective and legacy identity (case %$)", (task) => {
	expect(screenHandoffPrompt(task)).toEqual({ task });
});

it("removes only one inline next step from task identity and keeps Git limits", () => {
	const task = "Fix the parser.";
	const nextAction = "Run the focused test.";
	const inline = `${task} Next action: ${nextAction}`;
	const limit = "Do not push.";
	const legacy = screen(`${task} ${limit}\nNext action: Check empty input.`);
	const saved = screen(`${inline} ${limit}`);
	const unpunctuated = "Fix the parser Next action: Test the fix.";
	expect(screen(`${unpunctuated} ${limit}`)?.task).toBe(`Fix the parser. ${limit}`);
	expect(screen(`${task}\n- Next action: ${nextAction}`)).toEqual(screen(inline));
	for (const extra of [
		"Do not store empty records.",
		"Do not store this field in the database.",
		"Do not save the contents of this field.",
		"Do not store the session ID in a cookie.",
		"Do not save any of these records.",
	])
		expect(screenHandoffPrompt(`${task} ${extra}`)).toEqual({ task: `${task} ${extra}` });
	expect(screenHandoffPrompt(`${task} If tests fail, next action: Run the fallback.`)).toEqual({
		task: `${task} ${caution}`,
	});
	expect(saved).toEqual({ ...legacy, task: `${task} ${limit}`, nextAction });
	expect(screen(`${task} ${limit} next action: ${nextAction}`)).toEqual(saved);
	expect(screen(`${inline} Also handle blanks.`)?.goalRef).not.toBe(screen(inline)?.goalRef);
	expect(screen(`${inline} If it fails, do not push.`)?.task).toBe(`${task} ${caution}`);
	const prefix = `${task} Do not push`;
	expect(screen(`${prefix} Next action: ${nextAction}`)?.task).toBe(prefix);
	for (const prompt of [
		`${inline} Next action: Do something else.`,
		`${inline}\nNext action: Do something else.`,
		"Fix the parser Next action: Run git push. Do not push.",
		`${task} Next action: Run git push. ${limit}`,
		`${task} Do not commit. Next action: Create a commit.`,
	])
		expect(screen(prompt)).toBeUndefined();
});

it("keeps only a reason for blocked edit requests, even outside the extracted task", () => {
	for (const prompt of [
		"Implement password reset by email.",
		"Add a password_reset field.",
		"Fix the login bug; run tests.",
		"Fix the bug where `tasks` and `cards` don't show up",
		"Fix the password check using made-up values.",
		"Change it to `return 2`.",
		"Fix the parser. Next action: Check the credential.",
		"Fix the parser. Next action: Test it.\n> Private password field",
		"Fix the parser.\nDo not commit.\nPassword: example",
		"Fix the parser.\n```\nDo not push.\n```",
		"Fix the parser.\n~~~\nDo not commit.\n~~~",
	])
		expect(screen(prompt)).toEqual({ reason: "unsafe_prompt" });
});

it("keeps the requested check, every limit and the rest of the request", () => {
	const task = "Fix parseCount in parcel.js so blank input returns zero.";
	const nextAction = "Then run node --test parcel-empty.test.js.";
	expect(screenHandoffPrompt(`${task} ${nextAction}`)).toEqual({ task, nextAction });
	expect(screenHandoffPrompt(`${task} ${nextAction}\nNext action: Test another input.`)).toEqual({
		task: `${task} ${nextAction}`,
		nextAction: "Test another input.",
	});
	for (const suffix of [
		"Then deploy the new version.",
		"Background. Then run the old check.",
		"Then run the check. Then verify another task.",
		"Change only the first place for now and leave the other places for later. Don't commit.",
		"Don't touch the tests. Keep the public API the same. Ask me before you delete anything.",
	])
		expect(screenHandoffPrompt(`${task} ${suffix}`)).toEqual({ task: `${task} ${suffix}` });
	for (const suffix of ["Then run `some code`.", "\n> Then run the quoted test."])
		expect(screenHandoffPrompt(`${task} ${suffix}`)).toEqual({ task: `${task} ${caution}` });
	const limit = "Leave the change uncommitted.";
	const context =
		"This is the disposable parcel fixture for the already approved plan-v2 trial. Edit the fixture directly in this checkout. The harness and release are managed by the parent.";
	const expected = { task: `${task} ${context} ${limit}`, nextAction };
	expect(screenHandoffPrompt(`${task} ${nextAction}\n\n${context} ${limit}`)).toEqual(expected);
	for (const guard of [
		limit,
		"Do not commit or push.",
		"Don't push.",
		"do not push.",
		"Do not commit. Do not push.",
	]) {
		const saved = { task: `${task} ${guard}`, nextAction };
		expect(screenHandoffPrompt(`${task} ${nextAction} ${guard}`)).toEqual(saved);
		expect(screenHandoffPrompt(`${task}\n${guard}\nNext action: ${nextAction}`)).toEqual(saved);
	}
	// Quoted, example and conditional text stays out, and the saved task says so.
	for (const [note, kept = ""] of [
		["> Do not push."],
		["    Do not commit."],
		["Example:\nDo not push."],
		["## Example\n\nDo not push."],
		["For example:\nDon't push."],
		['The label says "Do not commit."', ' The label says "…".'],
		['The label says "Start here. Do not push. End here."', ' The label says "…".'],
		["`Do not push.`"],
		["The sample is `Start here. Delete the fixture. End here.`"],
		["<log>\nStart here.\nDelete the fixture.\n</log>"],
		["<log>\n<log>\nStart here.\n</log>\nDelete the fixture.\n</log>"],
		["<log>\nStart here.\n</log>\nDelete the fixture.\n</log>"],
		["<log>\nStart here.\nDelete the fixture."],
		['<log cmd="a < b">\nStart here.\nDelete the fixture.\n</log>'],
		["See x<log>\nStart here.\nDelete the fixture.\n</log>"],
		["<log>\nStart here.\nDelete the fixture.\nDo not push.", " Do not push."],
		["The <Header> looks off. Keep the API.\nDo not push.", " Keep the API. Do not push."],
		["<log it's>\nStart here.\n</log>\nIt's odd.\nDelete the fixture.\n</log>"],
		["<log>\nx\n</log>\n<b>y</b>\nDelete the fixture.\n</log>"],
		["<log>\nx\n</log>\nDo not push.\n<log>\ny\n</log>", " Do not push."],
		["Here is the output: <log>\nStart here.\nDelete the fixture."],
		["<log> Start here.\nDelete the fixture."],
		...['""', "“”", "‘’", "``"].flatMap(([open, close]) =>
			["<log a=1> x", "<log>", "<b>x</b>\ny"].flatMap((tag) => [
				[
					`${open}Start here. Delete the fixture. ${tag} x${close}`,
					tag === "<log>" && open !== "`" ? ` ${open}…${close}.` : "",
				],
				[`${open}Start here. Delete the fixture. ${tag} x`],
				[
					`${open}Start here.\n\nDelete the fixture. ${tag} x${close}`,
					tag === "<log>" && open !== "`" ? ` ${open}…. …${close}.` : "",
				],
			]),
		),
		['See <log level="info"> Start here. Delete the fixture.'],
		["It says 'Start here. Don't push. End here.'", " It says '…'."],
		["If the test fails, do not commit."],
		["If the test fails:\nDo not commit."],
		["If the tests fail,\ndo not push."],
	])
		expect(screenHandoffPrompt(`${task}\n${note}`)).toEqual({ task: `${task}${kept} ${caution}` });
	for (const note of ["Do not commit unless the test passes.", "Do not push to staging."])
		expect(screenHandoffPrompt(`${task}\n${note}`)).toEqual({ task: `${task} ${note}` });
	for (const note of [
		"Do not commit. Actually, commit the fix.",
		"Do not push.\nNext action: Push the branch.",
		"Do not push.\nNext action: Run git push.",
		"Do not commit.\nNext action: After testing, commit the fix.",
		"Do not commit.\nNext action: Create a commit.",
		"Do not push.\nNext action: Force-push the branch.",
		"Do not push.\nNext action: Remember to push the branch.",
		"Do not commit.\nNext action: Be sure to commit.",
		"Do not push.\nNext action: Run tests. Force-push the branch.",
	])
		expect(screenHandoffPrompt(`${task}\n${note}`)).toBeUndefined();
	expect(screenHandoffPrompt(`${task.padEnd(360, "x")}\n${limit}`)).toBeUndefined();
	const docs = "Fix the git push documentation. Do not push.";
	expect(screenHandoffPrompt(docs)).toEqual({ task: docs });
	const examples = "Fix the parser.\n## Examples\n### Input\nDo not push.";
	expect(screenHandoffPrompt(examples)).toEqual({ task: `Fix the parser. ${caution}` });
	expect(screenHandoffPrompt(`${examples}\n## Instructions\nDo not commit.`)).toEqual({
		task: `Fix the parser. Do not commit. ${caution}`,
	});
});

it("joins separate points without changing them, and shortens only a request that is too long", () => {
	const point = "Keep this in mind while you work. ";
	const long = `Fix the parser. ${point.repeat(20)}`;
	for (const [prompt, task] of [
		[
			"Fix the parser so that\nblank rows work.\nDo not push.",
			"Fix the parser so that blank rows work. Do not push.",
		],
		[
			"Fix the parser:\n- handle blanks\n- only in target.ts",
			"Fix the parser: handle blanks. only in target.ts",
		],
		["Only touch target.ts\n\nFix the parser", "Only touch target.ts. Fix the parser"],
		["The parser is failing.\nfix the parser.", "The parser is failing. fix the parser."],
		[
			"The parser is failing, please\nfix the blank rows.\nDo not push.",
			"The parser is failing, please fix the blank rows. Do not push.",
		],
		[
			"The users' parser doesn't work. Fix the users' parser.",
			"The users' parser doesn't work. Fix the users' parser.",
		],
		['Fix the label that says "Do not push."', `Fix the label that says "…". ${caution}`],
		[
			`Fix the parser. ${point.repeat(13)}Do not push.`,
			`Fix the parser. ${point.repeat(13)}Do not push.`,
		],
		[`${long}Do not push.`, `Fix the parser. ${point.repeat(11)}Do not push. ${caution}`],
		[`${point.repeat(20)}Fix the parser.`, `${point.repeat(12)}Fix the parser. ${caution}`],
		[
			"Fix the parser so that\n{ x } works.\n\nDo not push.",
			`Fix the parser so that. Do not push. ${caution}`,
		],
	]) {
		expect(screen(prompt), prompt).toMatchObject({ task });
		expect(task.length).toBeLessThanOrEqual(480);
	}
	for (const notOwn of [
		'He said "Start here. Fix the parser now. End."',
		"`Go on. Delete the fixture. End.`\nFix the parser {1}.",
		"The <Header> looks off.\nFix the parser.\nKeep the <b>old</b> API.",
		"Start here.\nDelete the fixture.\n</log>",
	])
		expect(screen(notOwn), notOwn).toEqual({ reason: "unsafe_prompt" });
	expect(
		screen('Fix the parser. "Fix it now. Go." <log>\nDelete it.\n</log>\nKeep the API.'),
	).toMatchObject({ task: `Fix the parser. Keep the API. ${caution}` });
	expect(screen("do not commit\nfix the parser. keep the API.")).toMatchObject({
		task: "do not commit. fix the parser. keep the API.",
	});
	expect(screen("`Go on. Delete the fixture. End.`\nfix the parser.")).toMatchObject({
		task: `fix the parser. ${caution}`,
	});
	expect(screen("`Go on. Delete the fixture. End.`\nFix the parser.")).toMatchObject({
		task: `Fix the parser. ${caution}`,
	});
	expect(screen('Fix the parser. Next action: Open "Settings".')).toMatchObject({
		task: `Fix the parser. ${caution}`,
		nextAction: 'Open "…".',
	});
	const child = "Fix the parser. Keep the API.";
	expect(screen(child, child, { child: true })).toMatchObject({ task: "Fix the parser." });
	expect(screen(child)?.goalRef).toBe(screen(child, child, { child: true })?.goalRef);
});

it("adds a later message's limits to its task once, and declines one that contradicts it", () => {
	const add = (task: string, prompt: string, step?: string) =>
		extendRequest(task, continuationRequest(prompt) ?? "", step, prompt);
	const task = "Fix the parser. Do not push.";
	const only = "Continue, but only change the first caller.";
	for (const bare of ["Continue.", "Please continue the saved task", "resume this work!"])
		expect(continuationRequest(bare)).toBeUndefined();
	for (const [prompt, expected] of [
		[only, `${task} ${only}`],
		["Continue. Do not push.", task],
		["Continue. Change `x`.", `${task} ${caution}`],
		[
			"Continue. Do not change the first caller. Change the first caller.",
			`${task} Do not change the first caller. Change the first caller.`,
		],
	])
		expect(add(task, prompt), prompt).toBe(expected);
	expect(add(`${task} ${caution}`, only)).toBe(`${task} ${only} ${caution}`);
	const full = `Fix the parser. ${"Keep this in mind while you work. ".repeat(13)}`.trim();
	expect(add(full, "Continue. Do not push. Do not commit.")).toMatch(
		/ Do not push\. Do not commit\. Part of this request/,
	);
	for (const push of [
		"Continue. Actually, push the branch.",
		"Continue, but push the branch.",
		"Continue, but this time push it.",
		"Continue. Pushing is fine now.",
		"Continue and don't wait to push.",
		"Resume, just push when the tests pass.",
	])
		expect(add(task, push), push).toBeUndefined();
	for (const fine of [
		"Continue, but don't push yet.",
		"Continue without pushing or committing.",
		"Continue, but also fix the push button.",
		"Continue, but commit the fix.",
	])
		expect(add(task, fine), fine).toBe(`${task} ${fine}`);
	expect(add("Fix the parser. Do not commit.", "Continue, but commit the fix.")).toBeUndefined();
	expect(add("Fix the parser.", "Continue, but push the branch.")).toBe(
		"Fix the parser. Continue, but push the branch.",
	);
	expect(add("Fix the parser.", "Continue. Do not push.", "Push the branch.")).toBeUndefined();
});

it("exports only the sentences that may travel, and says when one stayed behind", () => {
	for (const [task, expected] of [
		["Fix the parser. Do not push.", "Fix the parser. Do not push."],
		["Fix the parser. Only change parseCount().", `Fix the parser. ${caution}`],
		["Fix parseCount(). Only change the first caller.", `Only change the first caller. ${caution}`],
		["Fix the import order. Read from one file only.", `Fix the import order. ${caution}`],
		["Fix parseCount().", caution],
	])
		expect(portableRequest(task)).toBe(expected);
});

it("keeps a short authored objective and an explicitly labeled next action", () => {
	expect(
		screenHandoffPrompt("Fix the target.\n\nSome background.\nNext action: Run the focused test."),
	).toEqual({ task: "Fix the target. Some background.", nextAction: "Run the focused test." });
	const background = "The checkout fixture is ready.";
	const add = "Could you add a focused regression?";
	const fix = "Can you fix the stale return value?";
	expect(screenHandoffPrompt(`# Save flow\n${background}\n${add}`)).toEqual({
		task: `${background} ${add} ${caution}`,
	});
	expect(screenHandoffPrompt(`${background} ${fix}`)).toEqual({ task: `${background} ${fix}` });
	for (const prompt of [
		"/compact",
		"Do not use project memory.",
		"Fix this in a read-only pass.",
		"Investigate the login issue.",
		"Write a summary of this issue.",
		"Create a plan for the migration.",
		"Debug the parser, but don't make edits.",
		"Investigate why the password check failed.",
		"Debug this in a read-only pass.",
		"Build a parser. Do not save this task.",
		"Fix the parser. Do not save any of this conversation.",
		"Fix the parser. Do not save the contents of this conversation.",
		"Do not save this\nFix the parser.",
		"Fix the parser. Do not save the contents of\nthis conversation.",
		"Fix the parser. Do not retain a summary of the last part of our chat.",
		"Fix the parser. Never record a copy of the contents of this.",
		"Fix the parser. Don't remember this.",
		"Fix the parser. Never store any part of our chat.",
		"Build the parser. No handoff.",
		"Build the parser. No edits.",
		"Can you fix this later? For now, do not edit any files.",
		"Can you fix the return value without editing?",
		"Read-only: Can you fix the stale return value?",
		"The checkout fixture is ready.\n> Can you fix the stale return value?",
		"The checkout fixture is ready.\nNext action: Fix the stale return value.",
	])
		expect(screenHandoffPrompt(prompt), prompt).toBeUndefined();
	expect(isHandoffContinuation("Please continue the saved task.")).toBe(true);
	expect(isHandoffContinuation("Continue without editing any files.")).toBe(false);
});

it("saves nothing when the person asks not to save the chat, but still saves work on an app's saving", () => {
	for (const ask of [
		"without saving this conversation, it has client names.",
		"without this chat being saved.",
		"and keep going. This one shouldn't be saved.",
		"soon. This chat shouldn’t be saved anywhere.",
		"soon. Leave this chat unsaved.",
		"soon. Turn off Handoff for this chat.",
		"soon. Leave this out of Pharaoh.",
		"soon. Keep Pharaoh out of this.",
		"soon. Keep this to yourself.",
		"soon. For your eyes only.",
		"soon. Forget this chat afterwards.",
		"soon. Save nothing.",
		"soon. Hold off on saving this.",
		"soon. Make sure this isn't saved.",
		"soon. Don't hand this off.",
		"soon. Pharaoh shouldn't see this.",
		"soon. This chat is confidential.",
		"soon. dont save this chat",
		"soon. Don't let Handoff save this.",
		"soon. I don't want this chat saved.",
		"soon. Keep this chat private.",
		"soon. Keep\nthis private.",
		"with Handoff off.",
		"soon. You don't need to save this chat.",
		"soon. Nothing in this conversation should be saved.",
	]) {
		expect(screen(`Fix the parser ${ask}`), ask).toBeUndefined();
		expect(isHandoffContinuation(`Continue ${ask}`), ask).toBe(false);
	}
	for (const work of [
		"Fix the form so it closes without saving the draft.",
		"Fix the form. It doesn't get saved.",
		"Fix the page. The chat isn't saved after a reload.",
		"Fix the login. This field shouldn't be saved.",
		"Fix the store. This shouldn't be stored in plain text.",
		"Add a delete this chat button.",
		"Add an option to pause saving drafts.",
		"Fix the cart. Nothing is saved after a reload.",
		"Add an endpoint to delete the conversation.",
		"Fix the back button so it closes without saving the conversation.",
		"Fix the bug where this session cannot be saved.",
		"Fix the settings page. The switch to turn off memory does nothing.",
		"Fix the bot so agents can turn off handoff.",
		"Refactor the import to stream the file and keep it out of memory.",
		"Fix the loader so it starts over when there is no checkpoint.",
		"Fix the drag handler. Don't hand it a null event.",
		"Add an off the record mode to the chat app.",
		"Fix the helper and make it private.",
		"Fix the tests. Forget what I said about the timeout.",
		"Fix the parser. Do not include tests in this conversation.",
		"Fix the crash with memory off.",
		"Fix the form. Save nothing if the title is empty.",
		"Fix the auth bug. This request should not be logged.",
		"Fix the sidebar. This chat isn't saved after a reload.",
		"Fix the bug where users can't save this chat.",
	])
		expect(screen(work), work).toEqual(expect.objectContaining({ task: work }));
});

it("reads one code name in backticks as if it were typed plain, and refuses any other code", () => {
	for (const name of ["parseCount", "parse_count", "count.js", "store.read()"]) {
		const request = `Fix \`${name}\` so blank input returns zero. Do not push.`;
		const plain = screen(request.replaceAll("`", ""));
		expect(plain?.task).toContain(`Fix ${name} so blank input returns zero. Do not push.`);
		expect(screen(request)).toEqual(plain);
		expect(screen(request, request, { child: true })).toEqual({ reason: "unsafe_prompt" });
		// Repeating the request of a task that already has a parent.
		const repeated = { child: true, names: true };
		expect(screen(request, request, repeated)?.goalRef).toBe(plain?.goalRef);
	}
	expect(screen("Fix the bug where `tasks` don't show up")).toMatchObject({
		task: "Fix the bug where tasks don't show up",
	});
	for (const refused of [
		"Fix `parseCount` and `parseTotal` so blank input returns zero.",
		"Fix `rm -rf build` so it runs once.",
		"Fix `src/count.js` so blank input returns zero.",
		"Fix the parser with ```parseCount```.",
		"Fix `parseCount so blank input returns zero.",
		"Fix `parseCount` so it hides the password.",
		"Fix the parser. Next action: run `parseCount` again.",
	])
		expect(screen(refused), refused).toEqual({ reason: "unsafe_prompt" });
	expect(screen("Fix `parseCount`. Don't save this chat.")).toBeUndefined();
});

const native = it.skipIf(process.platform === "win32");
const submission = (prompt: string) => ({ hook_event_name: "UserPromptSubmit", prompt });
const changes = [{ path: "target.ts", change: "modified" }];
const resume = "Pharaoh handoff resume";
const proSetup = "For Pro, open https://mcp.pharaoh.so/setup with the account that saved the work.";
const readerLock = (boundClient: string) => ({
	boundClient,
	readOnly: true,
	receipt: expect.any(String),
});
const turnId = (host: string, n: number) =>
	host === "codex" ? { turn_id: `turn-${n}` } : { prompt_id: `turn-${n}` };
const receipt = (rows: string) => `Success. Updated the following files:\n${rows}`;
const success = receipt("M target.ts");
const patch = (text: string, path = "target.ts") => ({
	command: `*** Begin Patch\n*** Update File: ${path}\n@@\n+${text}\n*** End Patch`,
});
const patchCall = (tool_use_id: string, tool_input = patch("fixture")) => ({
	tool_name: "apply_patch",
	tool_use_id,
	tool_input,
});
const beforeEdit = (call: object) => ({ ...call, hook_event_name: "PreToolUse" });
const afterEdit = (call: object, tool_response: unknown) => ({
	...call,
	hook_event_name: "PostToolUse",
	tool_response,
});
const reply = (result: { context: string }) => JSON.parse(result.context);
const replacement = (file_path: string, n: number) => ({
	file_path,
	old_string: `return ${n}`,
	new_string: `return ${n + 1}`,
});
function catalogFile(home: string, suffix = ".json") {
	const directory = join(memoryClientRoot(home), "handoff-v1");
	const filename = readdirSync(directory).find((name) => name.endsWith(suffix));
	if (!filename) throw new Error(`Missing fixture catalog ${suffix}`);
	return join(directory, filename);
}

function hookCheckout(mode: "linked" | "caller" = "linked", turnSpacingMs = 0, test?: TestContext) {
	const home = temporaryHome(test?.onTestFinished);
	const checkout = checkoutFixture(home, mode, turnSpacingMs, test);
	const catalog = () => JSON.parse(readFileSync(catalogFile(home), "utf8"));
	const session =
		(identity: object, options: object = {}) =>
		(input: object) =>
			checkout.send({ ...identity, ...input }, options);
	const claude = (session_id: string, prompt_id: string) =>
		session({ session_id, prompt_id }, { client: "claude-code", plan: "premium" });
	const editFile = (tool_use_id: string, file: string, n = 1) => ({
		tool_use_id,
		tool_name: "Edit",
		tool_input: replacement(join(checkout.cwd, file), n),
	});
	return { ...checkout, home, catalog, session, claude, editFile };
}

function expectSingleSave(catalog: ReturnType<typeof hookCheckout>["catalog"]) {
	expect(catalog().tasks).toHaveLength(1);
	expect(catalog().tasks[0].revisions).toHaveLength(1);
}

const MINUTE = 60_000;
/** One client session in a fresh checkout. `edit` returns the reply after a whole native edit. */
function longTurn(client: string) {
	const checkout = hookCheckout("caller");
	const { cwd, session, write, editFile, catalog } = checkout;
	const codex = client === "codex";
	let n = 1;
	const send = (
		input: object,
		later = 0,
		turn = 1,
		plan = "premium",
		session_id = "long-turn",
		hostedMode?: string,
		host = client,
	) =>
		session(
			{ session_id, ...turnId(host, turn) },
			{ client: host, plan, later, hostedMode },
		)(input);
	const begin = (later = 0, plan?: string) => {
		const value = ++n;
		const id = `long-edit-${value}`;
		const call = codex ? patchCall(id) : editFile(id, "target.ts");
		const pre = send(beforeEdit(call), later, 1, plan);
		const finish = (after = later, plan?: string, hostedMode?: string) => {
			write("target.ts", `export function target() { return ${value}; }\n`);
			const response = codex ? success : { filePath: join(cwd, "target.ts") };
			return send(afterEdit(call, response), after, 1, plan, undefined, hostedMode);
		};
		return { pre, finish };
	};
	const edit = (later = 0) => begin(later).finish();
	const compacted = () => send({ hook_event_name: "SessionStart", source: "compact" });
	const revisions = () => catalog().tasks[0]?.revisions.length ?? 0;
	send(submission("Fix the made-up parser."));
	return { ...checkout, codex, send, begin, edit, compacted, revisions };
}

native.each(["codex", "claude-code"])(
	"saves and reopens work in a checkout with no branch, apart from any branch's (%s)",
	(client) => {
		const { edit, git, revisions, send, catalog, cwd, codex, editFile, write } = longTurn(client);
		const other = codex ? "claude-code" : "codex";
		const command = (text: string, turn: number, host = client, plan = "premium") =>
			reply(
				hookSession(`ask-${host}-${turn}`, turn, host, plan)(submission(`Pharaoh handoff ${text}`)),
			);
		const hookSession =
			(session_id: string, turn: number, host = client, plan = "premium") =>
			(input: object) =>
				send(input, 0, turn, plan, session_id, undefined, host);
		edit();
		const onMain = catalog().tasks[0].id;
		// A message that began on a branch never moves to the checkout's other saved work.
		git("switch", "-q", "--detach");
		edit();
		expect(revisions()).toBe(1);
		expect(command("resume", 2).status).toBe("missing");
		expect(command("resume", 3, client, "rejected").message).toMatch(/sign-in|sign in/i);

		let n = 40;
		const change = (chat: string, turn: number) => {
			const value = ++n;
			const call = codex ? patchCall(`edit-${value}`) : editFile(`edit-${value}`, "target.ts");
			const chatSends = hookSession(chat, turn);
			chatSends(beforeEdit(call));
			write("target.ts", `export function target() { return ${value}; }\n`);
			const response = codex ? success : { filePath: join(cwd, "target.ts") };
			return chatSends(afterEdit(call, response));
		};
		hookSession("detached", 1)(submission("Fix the made-up lexer."));
		expect(reply(change("detached", 1)).status).toBe("saved");
		const saved = catalog().tasks.find((task: { id: string }) => task.id !== onMain);
		expect(catalog().tasks).toHaveLength(2);
		git("commit", "-qam", "Commit with no branch");
		expect(reply(change("detached", 1)).status).toBe("saved");
		expect(catalog().tasks).toHaveLength(2);
		git("commit", "-qam", "Commit once more");

		const list = command("tasks", 5);
		expect(list.tasks).toHaveLength(1);
		const { pin, title } = list.tasks[0];
		expect(command(`tasks select --version ${list.version} -- ${pin}`, 6)).toMatchObject({
			status: "ok",
			noBranch: true,
			tasks: [{ title, command: `Pharaoh handoff resume ${pin}` }],
		});
		const opened = command("resume", 4, other);
		expect(opened).toMatchObject({ status: "opened", task: "Fix the made-up lexer." });
		const prepare = `manager prepare codex ${list.version} ${list.tasks[0].pin}`;
		expect(command(prepare, 9).message).toBe(NO_BRANCH);
		if (codex) {
			const start = submission("Pick up all my Claude chats and finish them");
			expect(reply(hookSession("start-all", 6)(start)).message).toBe(NO_BRANCH);
		}

		// A rebase borrows the checkout. Nothing is saved or opened until it ends.
		const state = git("rev-parse", "--absolute-git-dir");
		mkdirSync(join(state, "rebase-merge"));
		const before = JSON.stringify(catalog().tasks);
		hookSession("rebase", 1)(submission("Fix the made-up printer."));
		expect(change("rebase", 1).context).toBe("");
		expect(command("resume", 7).message).toBe(REBASING);
		expect(command("tasks", 8).message).toBe(REBASING);
		if (codex) {
			const start = submission("Pick up all my Claude chats and finish them");
			expect(reply(hookSession("start-rebasing", 6)(start)).message).toBe(REBASING);
		}
		expect(JSON.stringify(catalog().tasks)).toBe(before);
		rmSync(join(state, "rebase-merge"), { recursive: true });

		git("checkout", "-q", "--", "target.ts");
		git("switch", "-q", "main");
		expect(command("resume", 9)).toMatchObject({ task: "Fix the made-up parser." });
		git("switch", "-q", "--detach");
		expect(command("resume", 10, other).task).toBe("Fix the made-up lexer.");
		expect(catalog().tasks.map((task: { id: string }) => task.id)).toContain(saved.id);
	},
	60_000,
);

native.each(["codex", "claude-code"])(
	"keeps saving for 30 minutes, through a compaction and a move inside the checkout (%s)",
	(client) => {
		const { cwd, codex, send, edit, compacted, catalog, revisions } = longTurn(client);
		expect(reply(edit(6 * MINUTE)).status).toBe("saved");
		compacted();
		compacted();
		expect(reply(edit(7 * MINUTE)).status).toBe("saved");
		if (!codex) {
			const inner = join(cwd, "inner");
			mkdirSync(inner);
			const move = (old_cwd: string, new_cwd: string) =>
				send({ hook_event_name: "CwdChanged", cwd: new_cwd, old_cwd, new_cwd }, 8 * MINUTE);
			move(cwd, inner);
			move(inner, cwd);
		}
		expect(reply(edit(29 * MINUTE)).status).toBe("saved");
		expect(catalog().tasks).toHaveLength(1);
		expect(revisions()).toBe(3);
		// Another chat's message clears old drafts. The late edit is still reported, and only once.
		send(submission("Fix the made-up lexer."), 31 * MINUTE, 1, "premium", "another-chat");
		expect(reply(edit(31 * MINUTE))).toEqual({
			status: "unsaved",
			message: expect.stringContaining("30 minutes after a message"),
		});
		expect(edit(32 * MINUTE).context).toBe("");
		expect(revisions()).toBe(3);
		expect(edit(48 * 60 * MINUTE).context).toBe("");
	},
	40000,
);

native.each(
	["codex", "claude-code"].flatMap((client) =>
		[
			["Stop"],
			["compact", "Stop"],
			["SessionEnd"],
			["startup"],
			["resume"],
			["clear"],
			["prompt"],
			...(client === "codex" ? [] : [["elsewhere"]]),
		].map((events) => ({ client, events })),
	),
)(
	"ends the turn for a later edit ($client, $events)",
	({ client, events }) => {
		const { home, cwd, send, begin, compacted, revisions } = longTurn(client);
		const { finish } = begin();
		const drafts = () =>
			readdirSync(join(home, ".pharaoh/project-memory-client")).filter((name) =>
				name.startsWith("handoff-turn-v2-"),
			);
		expect(drafts()).toHaveLength(1);
		for (const event of events) {
			if (event === "compact") compacted();
			else if (event === "prompt") send(submission("Explain the made-up parser."), 0, 2);
			else if (event === "elsewhere") {
				// The hook of a Local install can miss the move out. The way back still ends the turn.
				send({ hook_event_name: "CwdChanged", old_cwd: home, new_cwd: cwd });
			} else if (["Stop", "SessionEnd"].includes(event)) send({ hook_event_name: event });
			else send({ hook_event_name: "SessionStart", source: event });
		}
		// Ended turns leave no draft, so they can't fill the places an older client counts.
		expect(drafts()).toEqual([]);
		expect(finish().context).toBe("");
		expect(revisions()).toBe(0);
	},
	40000,
);

native.each(["codex", "claude-code"])(
	"saves for six hours on one access check, until Pharaoh refuses or the sign-in changes (%s)",
	(client) => {
		const { home, send, begin, revisions } = longTurn(client);
		const HOUR = 60 * MINUTE;
		const signIn = (access_token: string) => {
			const path = join(home, ".pharaoh", "credentials.json");
			const saved = JSON.parse(readFileSync(path, "utf8"));
			const expires_at = new Date(Date.now() + 24 * HOUR).toISOString();
			writeFileSync(path, JSON.stringify({ ...saved, access_token, expires_at }), { mode: 0o600 });
		};
		signIn("fixture-access");
		const asked = (later: number, plan?: string) => {
			const { pre, finish } = begin(later, plan);
			const post = finish(later, plan);
			return [pre.authorityRequests, post.authorityRequests, post.context.includes('"saved"')];
		};
		expect(asked(0)).toEqual([1, 0, true]);
		// Pharaoh would refuse now, but neither hook asks.
		expect(asked(0, "access-revoked")).toEqual([0, 0, true]);
		const next = (later: number, turn: number) =>
			send(submission("Please continue the made-up parser."), later, turn).authorityRequests;
		expect(next(6 * HOUR - 5 * MINUTE, 2)).toBe(0);
		expect(next(6 * HOUR, 3)).toBe(1);

		// Opening saved work asks every time.
		const reopened = send(submission(resume), 6 * HOUR, 1, "premium", "reader");
		expect(reopened.authorityRequests).toBeGreaterThan(0);

		send(submission("Fix the made-up parser again."), 0);
		signIn("fixture-access-renewed");
		const count = revisions();
		// The fixture's service knows only the first token, so asking also loses this save.
		expect(asked(0)).toEqual([1, 1, false]);
		signIn("fixture-access");
		expect(revisions()).toBe(count);
	},
	40000,
);

native.each(["codex", "claude-code"])(
	"asks again after a refused save, and saves once access is back (%s)",
	(client) => {
		const { begin, revisions } = longTurn(client);
		// The save is already on this device when Pharaoh refuses the task count.
		const saved = begin().finish(0, "premium", "mirror-denied");
		expect(saved).toMatchObject({ authorityRequests: 0, hostedRequests: ["mirror"] });
		expect(reply(saved).status).toBe("saved");
		const refused = begin(0, "access-revoked");
		expect(refused.pre.authorityRequests).toBe(1);
		expect(refused.finish(0, "access-revoked")).toMatchObject({
			authorityRequests: 1,
			context: "",
		});
		expect(revisions()).toBe(1);
		const back = begin();
		expect(back.pre.authorityRequests).toBe(1);
		expect(back.finish().authorityRequests).toBe(0);
	},
	40000,
);

native.each(["codex", "claude-code"])(
	"frees an edit that never finished after 5 minutes, and still saves a slow one before that (%s)",
	(client) => {
		const { send, begin, edit, revisions, catalog } = longTurn(client);
		const { pin } = reply(edit());
		const slow = begin(10 * MINUTE);
		expect(reply(slow.finish(14 * MINUTE)).status).toBe("saved");
		expect(revisions()).toBe(2);
		expect(reply(edit(15 * MINUTE)).status).toBe("saved");
		const latest = catalog().tasks[0].revisions[0].pin;
		expect(latest).not.toBe(pin);
		const abandoned = begin(20 * MINUTE);
		const open = (later: number, turn: number) =>
			reply(send(submission(`${resume} ${latest}`), later, turn, "premium", "reader")).message;
		expect(open(24 * MINUTE, 1)).toMatch(/completion receipt is still unresolved/i);
		expect(open(26 * MINUTE, 2)).toMatch(/time to confirm this edit expired/i);
		expect(reply(abandoned.finish(26 * MINUTE)).status).toBe("unsaved");
		expect(revisions()).toBe(3);
	},
	40000,
);

native.each(
	["codex", "claude-code"].flatMap((client) =>
		(
			[
				["pre", "flaky-1", 2, true],
				["pre", "flaky-1-2", 2, false],
				["post", "flaky-1", 3, true],
				["post", "flaky-2", 3, true],
				["post", "flaky-1-2", 2, false],
				["post", "flaky-1-3", 3, false],
				["post", "flaky-1-withdraw", 1, false],
				["post", "revoked", 1, false],
			] as const
		).map(([stage, plan, checks, saves]) => ({ client, stage, plan, checks, saves })),
	),
)(
	"repeats one refused access check per automatic edit ($client, $stage, $plan)",
	({ client, stage, plan, checks, saves }) => {
		const { home, begin, catalog } = longTurn(client);
		askEveryTime(home);
		const { pre, finish } = begin(0, stage === "pre" ? plan : "trial");
		const post = finish(0, stage === "post" ? plan : "trial");
		expect((stage === "pre" ? pre : post).authorityRequests).toBe(checks);
		if (saves) expect(reply(post).status).toBe("saved");
		// An outage says so. A refusal, or Handoff turned off, stays quiet.
		else if (/^flaky-1-\d$/.test(plan))
			expect(reply(post)).toEqual({
				status: "unsaved",
				message: expect.stringContaining("didn't save this edit"),
			});
		else expect(post.context).toBe("");
		expect(catalog().tasks).toHaveLength(saves ? 1 : 0);
	},
	20000,
);

native.each(["codex", "claude-code"])(
	"says when an outage keeps a message's edits from being saved (%s)",
	(client) => {
		const { home, send, begin } = longTurn(client);
		askEveryTime(home);
		const told = (prompt: string, turn: number, plan = "authority-unavailable") => {
			// Repeated failures share a growing pause. Start each message without one.
			rmSync(join(memoryClientRoot(home), "request-window.json"), { force: true });
			return send(submission(prompt), 0, turn, plan).context.includes(
				"won't save this message's edits",
			);
		};
		expect(told("Fix the made-up lexer.", 2)).toBe(true);
		expect(told("Please continue the saved task.", 3)).toBe(true);
		for (const plan of ["timeout", "limited", "incomplete"])
			expect(told("Fix the made-up lexer.", 4, plan), plan).toBe(true);
		expect(told("Explain the made-up lexer.", 5)).toBe(false);
		expect(told("Fix the made-up lexer.", 6, "access-revoked")).toBe(false);
		expect(told("Fix the made-up lexer.", 7, "premium")).toBe(false);
		// This turn's message was never to be saved, so an outage on its edit says nothing.
		expect(begin(0, "authority-unavailable").finish(0, "authority-unavailable").context).toBe("");
	},
	40000,
);

native(
	"still says so when the server outlasts the hook",
	async () => {
		const { home, session } = longTurn("codex");
		askEveryTime(home);
		const slow = session(
			{ session_id: "long-turn", turn_id: "turn-2" },
			{ client: "codex", plan: "premium", authorityDelay: 9_000 },
		);
		const { context } = await slow(submission("Fix the made-up lexer."));
		expect(context).toContain("won't save this message's edits");
	},
	20_000,
);

const privacyPrompts = [
	["Debug the parser. Please avoid saving this conversation.", false],
	["Debug the parser. Do not save this conversation.", false],
	["Debug the parser. Avoid saving this field in the database.", true],
	["Debug the parser.", true],
	["Build a parser. Stop saving this conversation.", false],
	["Build a parser. Do not save this turn.", false],
	["Build a parser. Avoid recording the contents of the current turn.", false],
	["Build a parser. Do not save this turn ID.", true],
	["Build a parser. Do not save the turn’s ID.", true],
	["Build a parser. Do not save the turn's ID.", true],
	["Build a parser. Do not save the turn’s ID. Do not save this turn.", false],
	["Build a parser. Do not save the turn's ID. Do not save this turn.", false],
	["Build a parser. Do not save the turn field.", true],
	[
		"Build a parser. Stop saving the field in the database, and do not save anything from this turn.",
		false,
	],
	["Build a parser. Stop saving this field in the database.", true],
	["Build a parser. Do not stop saving this conversation.", true],
	["Build a parser without saving this chat.", false],
	["Fix `parseCount` so blank input returns zero.", true],
	["Build a parser.", true],
] as const;
native.each(
	["codex", "claude-code"].flatMap((client) =>
		privacyPrompts.map(([prompt, capture]) => ({ client, prompt, capture })),
	),
)(
	"screens the entire automatic prompt before drafting ($client, $prompt)",
	({ client, prompt, capture }) => {
		const { home, cwd, session, write, editFile, catalog } = hookCheckout();
		const identity = { session_id: "privacy-fixture", ...turnId(client, 1) };
		const event = session(identity, { client, plan: "trial", hostedMode: "ready" });
		const directory = join(memoryClientRoot(home), "handoff-v1");
		const observe = (input: object, stage: "prompt" | "pre" | "post") => {
			const result = event(input);
			expect(result.hostedRequests).toBeInstanceOf(Array);
			if (!capture) expect(result.hostedRequests).not.toContain("mirror");
			expect(memoryFiles(home)).toHaveLength(capture ? 1 : 0);
			const exists =
				existsSync(directory) && readdirSync(directory).some((name) => name.endsWith(".json"));
			const state = exists ? catalog() : {};
			expect(state.tasks ?? []).toHaveLength(capture && stage === "post" ? 1 : 0);
			expect(state.reservations ?? []).toHaveLength(capture && stage === "pre" ? 1 : 0);
			return result;
		};
		observe(submission(prompt), "prompt");
		const codex = client === "codex";
		const edit = codex ? patchCall("privacy-edit") : editFile("privacy-edit", "target.ts");
		observe(beforeEdit(edit), "pre");
		write("target.ts", "export function target() { return 2; }\n");
		const response = codex ? success : { filePath: join(cwd, "target.ts") };
		const post = observe(afterEdit(edit, response), "post");
		if (capture) {
			expectSingleSave(catalog);
			expect(reply(post).status).toBe("saved");
			expect(post.hostedRequests).toEqual(["mirror"]);
		} else {
			expect(screen(prompt.split(".")[0] + ".", prompt)).toBeUndefined();
			expect(post.context).toBe("");
		}
	},
	20000,
);

it("keeps the newest answer about the plan, and drops it when access to the repo is gone", async () => {
	const home = temporaryHome();
	const id = "aaaaaaaa-0000-4000-8000-000000000000";
	const signIn = { sse_url: "https://mcp.pharaoh.so/sse", native_feed_generation: id };
	const { promise, resolve } = Promise.withResolvers<object>();
	const answers: unknown[] = [promise];
	const check = (async () => answers.shift()) as never;
	const ask = () => rememberHandoffPlan(check, "example/fixture", signIn as never, { home });
	const known = () => {
		const [name] = memoryFiles(home, "handoff-plan-");
		return JSON.parse(readFileSync(join(memoryClientRoot(home), name), "utf8")).canOpen;
	};
	const slow = ask();
	vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5);
	onTestFinished(() => void vi.restoreAllMocks());
	answers.push({ canOpen: true });
	await ask();
	resolve({ canOpen: false });
	expect(await slow).toEqual({ canOpen: false });
	expect(known()).toBe(true);
	for (const [status, kept] of [
		[503, true],
		[404, undefined],
		[401, undefined],
	]) {
		answers.push({ canOpen: true }, Promise.reject({ status }));
		await ask();
		await expect(ask()).rejects.toEqual({ status });
		expect(known()).toBe(kept);
	}
});

native.each(["codex", "claude-code"])(
	"tells a Free account once a week what Pro would open, and nobody else (%s)",
	async (client) => {
		const { home, cwd, codex, git, write, editFile, begin, send, session } = longTurn(client);
		const DAY = 1_440 * MINUTE;
		const root = memoryClientRoot(home);
		const save = (name: string, value: object) =>
			writeFileSync(name, JSON.stringify(value), { mode: 0o600 });
		const signIn = (digit: string, more = {}) => {
			const id = `${digit.repeat(8)}-0000-4000-8000-000000000000`;
			const path = join(home, ".pharaoh", "credentials.json");
			const saved = JSON.parse(readFileSync(path, "utf8"));
			const expires_at = new Date(Date.now() + 30 * DAY).toISOString();
			save(path, { ...saved, expires_at, native_feed_generation: id, ...more });
		};
		const planFile = () => join(root, memoryFiles(home, "handoff-plan-")[0]);
		const plan = () => JSON.parse(readFileSync(planFile(), "utf8"));
		const due = () => save(planFile(), { ...plan(), shownAt: undefined });
		let chat = 0;
		let reads = 0;
		const start = (later = 0, source = "startup", checkoutMs = 0) => {
			const event = session({ session_id: `chat-${++chat}` }, { client, later, checkoutMs });
			const { systemMessage, branchReads, ...rest } = event({
				hook_event_name: "SessionStart",
				source,
			}) as never as { systemMessage?: string; branchReads: number };
			expect(rest).toEqual({ context: expect.any(String), authorityRequests: 0 });
			reads = branchReads;
			return systemMessage;
		};
		const check = (tier: string, later = 0, actor = 42) =>
			session(
				{ session_id: "checks", ...turnId(client, ++chat) },
				{ client, plan: tier, later, actor },
			)(submission("Fix the made-up lexer."));
		const today = expect.stringMatching(/^If this account has access to Handoff/);
		const line = (tasks: string, them: string) =>
			`Pharaoh saved ${tasks} here. Open ${them} with Pro: https://mcp.pharaoh.so/setup?utm_source=npx&utm_campaign=handoff`;
		signIn("a");
		expect(start()).toEqual(today);
		const first = begin(0, "free");
		expect(start()).toEqual(today);
		expect(reply(first.finish(0, "free")).status).toBe("saved");
		for (const source of ["resume", "compact"]) {
			expect(start(0, source)).toBeUndefined();
			expect(reads).toBe(0);
		}
		// A checkout that already used the hook's 1.5 seconds leaves none for the branch.
		expect(start(0, "startup", 1_600)).toEqual(today);
		const checked = plan().at;
		expect(start(DAY - 5 * MINUTE)).toBe(line("1 task", "it"));
		expect(plan().at).toBe(checked);
		// Someone who upgrades after seeing it isn't told to buy Pro in the next chat.
		expect(start()).toBeUndefined();
		expect(reads).toBe(0);
		due();
		expect(start(0, "startup", 500)).toBe(line("1 task", "it"));
		due();
		expect(start(DAY + 5 * MINUTE)).toEqual(today);
		for (const tier of ["premium", "trial"]) {
			check(tier);
			expect(start()).toEqual(today);
		}
		for (const n of [1, 2]) {
			const event = session({ session_id: `more-${n}`, ...turnId(client, 1) }, { client });
			event(submission(`Fix made-up part ${n}.`));
			const edit = codex ? patchCall(`more-${n}`) : editFile(`more-${n}`, "target.ts");
			event(beforeEdit(edit));
			write("target.ts", `export function target() { return ${90 + n}; }\n`);
			const done = event(afterEdit(edit, codex ? success : { filePath: join(cwd, "target.ts") }));
			expect(reply(done).status).toBe("saved");
		}
		const three = line("3 tasks", "them");
		// A trial that ends is noticed once its last access check runs out.
		check("free", DAY / 4);
		expect(start(DAY / 4)).toBe(three);
		check("free", 6 * DAY);
		expect(start(6 * DAY)).toBeUndefined();
		check("free", 8 * DAY);
		expect(start(8 * DAY)).toBe(three);
		check("free");
		const quiet = (why: string, expected: unknown) => {
			due();
			expect(start(), why).toEqual(expected);
		};
		quiet("still due", three);
		git("switch", "-qc", "other");
		quiet("another branch", today);
		git("switch", "-q", "main");
		check("free", 0, 43);
		quiet("another account", today);
		check("free");
		signIn("b");
		quiet("a new sign-in", today);
		signIn("a", { project_memory_off: true });
		quiet("Memory off in settings", today);
		signIn("a", { project_memory_off: undefined });
		const preferences = join(root, "hook-preferences-v1.json");
		save(preferences, { version: 1, clients: { [client]: { memory: false } } });
		quiet("Memory off here", undefined);
		rmSync(preferences);
		quiet("Memory back on", three);
		due();
		expect(check("rejected").authorityRequests).toBe(1);
		quiet("sign-in refused", today);
		check("free");
		const signedIn = join(home, ".pharaoh", "credentials.json");
		const account = JSON.parse(readFileSync(signedIn, "utf8"));
		rmSync(signedIn);
		quiet("signed out", undefined);
		save(signedIn, account);
		quiet("signed back in", three);
		send(submission("Pharaoh handoff off"), 0, 9);
		quiet("Handoff off", undefined);
	},
	60_000,
);

native.each([
	{ combined: false, rows: "M after.ts", valid: true },
	{ combined: true, rows: "M after.ts\nM two.ts", valid: true },
	{ combined: true, rows: "M after.ts", valid: false },
	{ combined: false, rows: "M after.ts\nM outside.md", valid: false },
	{ combined: false, rows: "M after.ts\n\nD before.ts", valid: false },
	{ combined: true, rows: "M after.ts\nM after.ts", valid: false },
	{ combined: false, rows: "M before.ts", valid: false },
	{ combined: false, rows: "D after.ts", valid: false },
	{ combined: true, rows: "M after.ts\nA two.ts", valid: false },
])(
	"checks the complete Codex move receipt (case %$)",
	({ combined, rows, valid }) => {
		const { cwd, session, write, git, catalog } = hookCheckout("caller");
		write("before.ts", "export const a = 1;\n");
		write("two.ts", "export const b = 1;\n");
		git("add", "before.ts", "two.ts");
		git("commit", "-m", "Add made-up move sources");
		const event = session(
			{ session_id: "move-fixture", turn_id: "move-turn" },
			{ plan: "premium" },
		);
		event(submission("Fix the made-up parser."));
		const command =
			"*** Begin Patch\n*** Update File: before.ts\n*** Move to: after.ts\n@@\n-export const a = 1;\n+export const a = 2;\n" +
			(combined
				? "*** Update File: two.ts\n@@\n-export const b = 1;\n+export const b = 2;\n"
				: "") +
			"*** End Patch\n";
		const edit = patchCall("move-edit", { command });
		event(beforeEdit(edit));
		expect(catalog().reservations).toHaveLength(1);
		rmSync(join(cwd, "before.ts"));
		write("after.ts", "export const a = 2;\n");
		if (combined) write("two.ts", "export const b = 2;\n");
		const post = afterEdit(edit, receipt(`${rows}\n`));
		const saved = event(post);
		if (!valid) {
			expect(saved.context).toBe("");
			expect(catalog().tasks).toEqual([]);
			return;
		}
		expect(saved.context).toContain('"saved"');
		const { pin } = reply(saved);
		expect(event(post).context).toBe("");
		expectSingleSave(catalog);
		const opened = event({
			...submission(`${resume} ${pin}`),
			session_id: "move-reader",
			turn_id: "move-review",
		});
		expect(reply(opened).observedChanges).toEqual([
			{ path: "after.ts", change: "added" },
			{ path: "before.ts", change: "removed" },
			...(combined ? [{ path: "two.ts", change: "modified" }] : []),
		]);
	},
	20000,
);

native.each(["reuse", "expired", "success", "error", "noop"])(
	"binds Codex moves before filtering paths (%s)",
	(mode) => {
		const { cwd, home, write, catalog, session } = hookCheckout("caller");
		const event = session({ session_id: "move-writer", turn_id: "turn" }, { plan: "premium" });
		const reuse = mode === "reuse";
		const source = reuse ? "old.ts" : "one.ts";
		write(source, "export const n = 1;\n");
		event(submission("Fix the made-up parser."));
		const seed = patchCall("seed");
		event(beforeEdit(seed));
		write("target.ts", "export const changed = true;\n");
		const { pin } = reply(event(afterEdit(seed, success)));
		const move = (to: string) =>
			patchCall("move", {
				command:
					`*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${to}\n@@\n-export const n = 1;\n+export const n = 2;\n` +
					(reuse ? "*** Add File: old.ts\n+export const replacement = true;\n" : "") +
					"*** End Patch\n",
			});
		const edit = move(reuse ? "new.ts" : "notes-a.md");
		event(beforeEdit(edit));
		const state = catalog();
		expect(state.reservations).toMatchObject([{ taskId: state.tasks[0].id }]);
		if (reuse || mode === "expired") {
			if (!reuse) {
				state.reservations[0].expiresAt = Date.now() - 1;
				writeFileSync(catalogFile(home), JSON.stringify(state));
				event({
					...submission("Fix another made-up issue."),
					session_id: "other",
					turn_id: "compact",
				});
				expect(catalog().unresolved).toHaveLength(1);
				expect(catalog().reservations).toEqual([]);
			}
			const reader = session({ session_id: "move-reader" }, { plan: "premium" });
			let turn = 0;
			const prompt = (command: string) =>
				reader({ ...submission(`Pharaoh handoff ${command}`), turn_id: `read-${++turn}` });
			const opened = reply(prompt(`resume ${pin}`));
			expect(opened).toMatchObject({ status: "opened", readOnly: true, pin });
			if (reuse) expect(opened).toMatchObject(readerLock("codex"));
			else {
				expect(opened.message).toMatch(/expired.*Pharaoh handoff off.*Pharaoh handoff setup/i);
				expect(opened.message).not.toMatch(/legacy/i);
				expect(reply(prompt("off")).status).toBe("disabled");
				expect(catalog().unresolved).toEqual([]);
				expect(prompt("setup").context).toContain("Pharaoh handoff consent");
				expect(reply(prompt("consent")).status).toBe("enabled");
				const resumed = reply(prompt(`resume ${pin}`));
				expect(resumed.pin).toBe(pin);
				expect(resumed.readOnly).toBeUndefined();
			}
			return;
		}
		if (mode === "success") rmSync(join(cwd, source));
		const response = mode === "error" ? { success: false } : receipt("M notes-b.md");
		const wrong = afterEdit(move("notes-b.md"), response);
		expect(event(wrong).context).toBe("");
		expect(catalog().reservations).toEqual(state.reservations);
		expectSingleSave(catalog);
		if (mode !== "success") rmSync(join(cwd, source));
		write("notes-a.md", "export const n = 2;\n");
		expect(reply(event(afterEdit(edit, receipt("M notes-a.md")))).status).toBe("saved");
		expect(catalog().reservations).toEqual([]);
	},
	30_000,
);

native.each([
	{ hook_event_name: "PostToolUse", tool_response: { success: false } },
	{ hook_event_name: "PostToolUse", tool_response: { is_error: true } },
	{ hook_event_name: "PostToolUse", tool_response: { isError: true } },
	{ hook_event_name: "PostToolUseFailure", error: "Made-up edit failed." },
])(
	"leaves a different path pending after an error callback (case %$)",
	(failure) => {
		const { cwd, write, claude, catalog, editFile } = hookCheckout();
		for (const file of ["one.ts", "two.ts"]) write(file, "export function test() { return 1; }\n");
		const event = claude("callback-fixture", "callback-turn");
		event(submission("Fix the made-up parser."));
		const edit = editFile("first-edit", "one.ts");
		const other = editFile("other-edit", "two.ts");
		event(beforeEdit(edit));
		const first = catalog().reservations;
		expect(first).toHaveLength(1);
		event(beforeEdit(other));
		const both = catalog().reservations;
		expect(both).toHaveLength(2);
		expect(event({ ...edit, ...failure, tool_input: other.tool_input }).context).toBe("");
		expect(catalog().reservations).toEqual(both);
		expect(event({ ...other, ...failure }).context).toBe("");
		expect(catalog().reservations).toEqual(first);
		write("one.ts", "export function test() { return 2; }\n");
		const post = afterEdit(edit, { filePath: join(cwd, "one.ts") });
		expect(reply(event(post)).status).toBe("saved");
		expect(event(post).context).toBe("");
		expect(catalog().reservations).toEqual([]);
		expectSingleSave(catalog);
	},
	30000,
);

const roundTrips = (example: string, revise = false) => {
	const task = { tier: "premium", delay: 0, example, revise };
	return ["codex", "claude-code"].map((client) => ({ ...task, client, reader: client }));
};
type RoundTrip = {
	client: string;
	reader: string;
	tier: string;
	delay: number;
	scenario?: "access" | "continuation";
	example?: string;
	fresh?: boolean;
	revise?: boolean;
};
const interrupted: RoundTrip[] = [
	...requests.flatMap((task) => roundTrips(task)),
	...roundTrips("Fix the parser.", true),
	{ client: "codex", reader: "claude-code", tier: "expired-trial", delay: 0, fresh: true },
	{ client: "claude-code", reader: "codex", tier: "premium", delay: 0, fresh: true },
	{ client: "codex", reader: "claude-code", tier: "free", delay: 0 },
	{ client: "claude-code", reader: "codex", tier: "trial", delay: 0 },
	{ client: "codex", reader: "claude-code", tier: "free", delay: 1350 },
	{ client: "claude-code", reader: "codex", tier: "trial", delay: 1350 },
	{ client: "codex", reader: "codex", tier: "free", delay: 0, scenario: "access" },
	{ client: "codex", reader: "codex", tier: "free", delay: 0, scenario: "continuation" },
	{ client: "codex", reader: "codex", tier: "free", delay: 2_300 },
];
const title =
	"recovers the first interrupted $tier edit from $client in $reader with $delay ms per check (case $n)";
const cases = interrupted.map((trip, i) => ({ n: i + 1, ...trip }));
const quick = cases.filter(({ delay }) => !delay);
const slow = cases.filter(({ delay }) => delay);
recoverEdits(native, quick);
// Events with slow checks spend most of their time waiting, so these tests overlap.
recoverEdits(native.concurrent, slow);
native.concurrent(
	"delivers visual guidance while the first Handoff authorization is slow",
	async (test) => {
		const { expect } = test;
		const { home, send } = hookCheckout("linked", 0, test);
		const input = {
			...submission("Fix the pricing cards padding."),
			session_id: "visual",
			turn_id: "visual-turn",
		};
		const designCue = "Use the made-up design near ui/Pricing.tsx.";
		const response = await send(input, { plan: "trial", authorityDelay: 2600, designCue });
		expect(response.authorityRequests).toBe(1);
		expect(response.context).toContain(designCue);
		expect(memoryFiles(home).length).toBeGreaterThan(0);
	},
	15_000,
);
function recoverEdits(run: typeof native, rows: typeof cases) {
	run.for(rows)(title, { timeout: 40_000 }, async (row, test) => {
		const { client, reader, tier, delay, scenario, fresh, example, revise } = row;
		const { expect } = test;
		// Exercise refusals and offline replay on one checkout, online continuation on another.
		const continuingTask = scenario === "continuation";
		const checkout = hookCheckout("linked", 15_000, test);
		const { home, send, cwd, sibling, headA: captureHead } = checkout;
		const write = (value: number) =>
			checkout.write("target.ts", `export function target() { return ${value}; }\n`);
		const crossClient = client !== reader;
		// The existing trusted registrations can save before an upgrade adds compaction hooks.
		if (!fresh && !example) {
			const hookSettings = join(home, ".codex", "hooks.json");
			const settings = JSON.parse(readFileSync(hookSettings, "utf8"));
			delete settings.hooks.PreCompact;
			delete settings.hooks.PostCompact;
			writeFileSync(hookSettings, JSON.stringify(settings));
		}
		const event = (input: object, plan = tier, actor = 42, hostedMode?: string, host = client) => {
			// Delay the denied and accepted saves and recovery. Keep the local probes fast.
			const authorityDelay = hostedMode || crossClient ? delay : 0;
			return send(input, { client: host, plan, actor, hostedMode, authorityDelay });
		};
		let turn = 0;
		const sender = "sender-ordinary";
		const receiver = "receiver-fresh";
		function prompt(
			session_id: string,
			prompt: string,
			plan?: string,
			mode?: string,
			path = cwd,
			readOnly = false,
		) {
			const host = session_id === sender ? client : reader;
			const input = { session_id, ...submission(prompt), cwd: path, ...turnId(host, ++turn) };
			const permission = readOnly ? { permission_mode: "read-only" } : {};
			return event({ ...input, ...permission }, plan, 42, mode, host);
		}
		const inspect = (session: string, request: string, plan?: string, readOnly = true) =>
			prompt(session, request, plan, undefined, cwd, readOnly).context;
		const atSibling = (text: string, mode = "ready", plan = "free") =>
			prompt("sibling-session", text, plan, mode, sibling);
		const enableSibling = () => {
			expect(atSibling("Pharaoh handoff setup").context).toContain("handoff consent");
			expect(JSON.parse(atSibling("Pharaoh handoff consent").context)).toEqual({
				status: "enabled",
			});
		};
		const unavailable = {
			status: "unavailable",
			message: "Send the Handoff command again in a new turn.",
		};
		const empty = {
			status: "missing",
			count: 0,
			message:
				"No saved tasks here. Check the original checkout or make a verified edit to save a task.",
		};
		const localLock = (count: number, pin: string) => ({
			status: "locked",
			count,
			pin,
			message: `${proSetup} With Pro or an active trial, send Pharaoh handoff resume ${pin} here.`,
		});
		const summary = () => JSON.parse(prompt(receiver, resume, "free").context);
		const hosted = (mode = "ready") => prompt(receiver, resume, "free", mode);
		const notice = await event({ hook_event_name: "SessionStart", session_id: sender });
		expect(notice.authorityRequests).toBe(0);
		expect(notice.systemMessage).toBe(
			"If this account has access to Handoff in this checkout, Pharaoh can save progress on this device after verified edits. To reopen a saved task with Pro or an active trial, send Pharaoh handoff resume. Send Pharaoh handoff tasks to choose saved work.",
		);
		const objective =
			fresh || (crossClient && delay)
				? "Implement sign-in recovery by email."
				: "Can you fix the target function's return value?";
		const background = "The made-up fixture is ready.";
		const excludedDetail = "Fixture quote that must stay out of the checkpoint.";
		const root = memoryClientRoot(home);
		const files = (prefix: string) =>
			existsSync(root) ? readdirSync(root).filter((n) => n.startsWith(prefix)) : [];
		expect(files("handoff-choice-")).toEqual([]);
		if (fresh) {
			const installed = files("handoff-");
			const rejected = prompt(sender, "Implement password reset by email.");
			expect(rejected.context).toMatch(/Handoff.*didn.t save.*restate.*verified edit/i);
			expect(rejected.context).not.toMatch(/password|email|status.*saved/i);
			expect(rejected.authorityRequests).toBeGreaterThan(0);
			expect(files("handoff-")).toEqual(installed);
		}
		const nextAction = "Run the focused test.";
		const separator = fresh || delay ? " " : "\n";
		const goal = crossClient
			? `${objective}${separator}Next action: ${nextAction}\n${background} Leave the change uncommitted.\n> ${excludedDetail}`
			: `## Task\n\n${background}\n${objective}`;
		const bulleted = (step: string) => `${example}\n- Next action: ${step}`;
		const start = await prompt(sender, revise ? bulleted(nextAction) : (example ?? goal));
		expect(start.authorityRequests).toBe(1);
		expect(start.context).not.toContain(example ?? objective);
		const file = join(cwd, "target.ts");
		const claude = client === "claude-code";
		const targetEdit = (value: number) =>
			claude ? replacement(file, value) : patch("fixture patch text");
		const senderTurn = turn;
		const edit = {
			session_id: sender,
			...turnId(client, senderTurn),
			tool_name: claude ? "Edit" : "apply_patch",
			tool_input: targetEdit(1),
		};
		function runEdit(
			hook_event_name: string,
			tool_use_id: string,
			overrides = {},
			actor = 42,
			plan = tier,
			hostedMode?: string,
		) {
			const input = { ...edit, hook_event_name, tool_use_id };
			const tool_response = claude ? { filePath: file } : `${success}\nfixture output detail`;
			const response = hook_event_name === "PostToolUse" ? { tool_response } : {};
			return event({ ...input, ...response, ...overrides }, plan, actor, hostedMode);
		}
		if (fresh) {
			const failed = claude ? { is_error: true } : "Patch failed";
			const negative = { success: false, content: [{ type: "text", text: success }] };
			const wrong = "other.ts";
			const mismatch = claude
				? { filePath: join(cwd, wrong) }
				: success.replace("target.ts", wrong);
			const invalid = { failed, negative, missing: undefined, mismatch };
			for (const [call, tool_response] of Object.entries(invalid)) {
				runEdit("PreToolUse", call);
				write(3);
				expect(runEdit("PostToolUse", call, { tool_response }).context).toBe("");
				expect(runEdit("PostToolUse", call).context).toBe("");
				write(1);
			}
			expect(summary()).toEqual(empty);
		}
		if (!crossClient && !example && !continuingTask) {
			expect(summary()).toEqual(empty);
			// Nothing recorded this file first, so Handoff can't tell whether it changed.
			expect(runEdit("PostToolUse", "unmatched").context).toContain("can't confirm what changed");
			expect(summary()).toEqual(empty);
			runEdit("PreToolUse", "noop");
			expect(runEdit("PostToolUse", "noop").context).toBe("");
			expect(summary()).toEqual(empty);
		}
		// An earlier edit's check covers this one. The very first edit has none yet.
		const checked = fresh || (!crossClient && !example && !continuingTask);
		expect((await runEdit("PreToolUse", "changed")).authorityRequests).toBe(checked ? 0 : 1);
		write(2);
		const baseline = { head: captureHead, branch: "main" };
		const task =
			example ??
			(crossClient
				? `${objective} ${background} Leave the change uncommitted. ${caution}`
				: `${background} ${objective}`);
		const recoveredTask = { task, observedChanges: changes, baseline, status: "opened" };
		if (crossClient || example) {
			const saved = reply(await runEdit("PostToolUse", "changed"));
			expect(saved).toMatchObject({ status: "saved", pin: expect.stringMatching(/^[\w-]{32}$/) });
			const { pin } = saved;
			if (example) {
				const open = (pin: string) =>
					JSON.parse(inspect(receiver, `${resume} ${pin}`, tier, Boolean(revise)));
				const first = open(pin);
				expect(first).toMatchObject({ ...recoveredTask, pin });
				if (revise) {
					expect(first).toMatchObject({ taskId: expect.any(String), nextAction });
					// Inspection keeps the sender in charge. Claim the same pin and return it.
					expect(first.readOnly).toBe(true);
					const taken = JSON.parse(prompt(receiver, `${resume} ${pin}`).context);
					expect(taken).toMatchObject({ taskId: first.taskId, pin });
					expect(taken.handbackCommand).toMatch(
						new RegExp("^Pharaoh handoff resume " + pin + " [A-Za-z0-9_-]{32}$"),
					);
					expect(JSON.parse(prompt(sender, taken.handbackCommand).context)).toMatchObject({
						status: "opened",
						taskId: first.taskId,
						pin,
					});
					const step = "Check the empty input.";
					prompt(sender, bulleted(step));
					const change = { ...turnId(client, turn), tool_input: targetEdit(2) };
					runEdit("PreToolUse", "revised", change);
					write(3);
					const second = JSON.parse(runEdit("PostToolUse", "revised", change).context);
					expect(second.status).toBe("saved");
					expect(second.pin).not.toBe(pin);
					expect(open(second.pin)).toMatchObject({
						...recoveredTask,
						taskId: first.taskId,
						nextAction: step,
					});
				}
				return;
			}
			const memory = {
				hook_event_name: "PreToolUse",
				tool_name: "mcp__pharaoh__pharaoh_memory_recall",
				tool_use_id: "memory-recall",
				mcp_server: { name: "pharaoh", source: "user" },
				tool_input: { repo: "example/handoff-fixture", terms: ["target"] },
			};
			const readerPlan = tier === "trial" ? "trial" : "premium";
			const recall = (session_id: string, client: string, id = turn) =>
				send({ ...memory, session_id, ...turnId(client, id) }, { client, plan: readerPlan }).denied;
			expect(recall(sender, client, senderTurn)).toBeUndefined();
			await event({ ...edit, hook_event_name: claude ? "StopFailure" : "Interrupt" });
			const pinned = `${resume} ${pin}`;
			const request = delay || fresh ? pinned : resume;
			const reopened = reply(await prompt("fresh-reader", request, readerPlan));
			if (fresh) {
				// The file changed before the malformed callbacks. None proved the edit was a no-op.
				expect(reopened).toMatchObject(readerLock(client));
			}
			const exact = { ...recoveredTask, pin, nextAction };
			expect(reopened).toMatchObject({ ...exact, nextActionSource: "authored" });
			expect(recall("fresh-reader", reader)).toContain("used local checkout analysis");
			if (readerPlan === "trial" && delay)
				expect(reply(await prompt("fresh-pro", pinned, "premium"))).toMatchObject(exact);
			const session_id = "account-switch";
			const switched = (hook_event_name: string, prompt?: string) => {
				const input = { session_id, hook_event_name, prompt, ...turnId(client, ++turn) };
				return event(input, "premium", 43);
			};
			const startup = await switched("SessionStart");
			expect(startup.authorityRequests).toBe(0);
			expect(startup.systemMessage).toContain("If this account has access");
			expect(startup.systemMessage).toContain(resume);
			expect(reply(await switched("UserPromptSubmit", resume))).toEqual(unavailable);
			for (const tier of fresh ? ["free", "expired-trial"] : ["free"])
				expect(reply(await prompt(receiver, resume, tier))).toEqual(localLock(1, pin));
			const other = await prompt("sibling-reader", pinned, "premium", undefined, sibling);
			expect(reply(other)).toEqual({ ...empty, message: expect.stringContaining("pin") });
			return;
		}
		const hostedState = join(home, ".pharaoh", "fixture-handoff-hosted.json");
		const readHosted = (): Record<string, { taskIds: string[] }> =>
			JSON.parse(readFileSync(hostedState, "utf8"));
		const retry = (plan: string, mode?: string) =>
			runEdit("PostToolUse", "changed", {}, 42, plan, mode);
		const saveInterrupted = async () => {
			if (continuingTask) {
				const saved = JSON.parse(retry("free", "ready").context);
				expect(saved.status).toBe("saved");
				return saved.pin;
			}
			expect(runEdit("PostToolUse", "changed", { turn_id: "other-turn" }).context).toBe("");
			askEveryTime(home);
			expect(runEdit("PostToolUse", "changed", {}, 43).context).toBe("");
			const failedConfirmation = retry("confirmation-unavailable");
			// An automatic edit asks once more before it gives up.
			expect(failedConfirmation).toEqual({
				context: expect.stringContaining("didn't save this edit"),
				authorityRequests: 3,
			});
			// The outage is over. Its pause would hold the next edit back.
			rmSync(join(memoryClientRoot(home), "request-window.json"));
			expect(await retry("confirmation-revoked", "ready")).toEqual({
				context: "",
				authorityRequests: 2,
				hostedRequests: [],
			});
			expect(summary()).toEqual(empty);
			const unavailableMirror = await retry("free", "mirror-offline");
			expect(unavailableMirror.context).toMatch(/"status":"saved","pin":"[\w-]+"/);
			expect(unavailableMirror.hostedRequests).toEqual(["mirror"]);
			// Pharaoh's refusal ended the earlier check. This hook asks once and keeps the answer.
			expect(unavailableMirror.authorityRequests).toBe(1);
			expect(existsSync(hostedState)).toBe(false);
			const { pin } = JSON.parse(unavailableMirror.context);
			expect(runEdit("PostToolUse", "changed").context).toBe("");
			expect(summary()).toEqual(localLock(1, pin));
			return pin;
		};
		const pin = await saveInterrupted();
		const resumePin = `${resume} ${pin}`;
		const openPin = () => JSON.parse(prompt(receiver, resumePin, "premium").context);
		event({ ...edit, hook_event_name: "Interrupt" });
		if (delay) {
			const fresh = await prompt("fresh-premium", resume, "premium", "ready");
			expect(fresh).toMatchObject({ authorityRequests: 3, hostedRequests: ["mirror"] });
			expect(reply(fresh)).toMatchObject({ ...recoveredTask, pin });
			return;
		}
		enableSibling();
		if (!continuingTask) {
			const replay = hosted();
			expect(replay.hostedRequests).toEqual(["mirror", "count"]);
			const locked = (count: number) => ({
				...localLock(count, pin),
				sources: { local: 1, hosted: count, overlap: 1 },
			});
			expect(JSON.parse(replay.context)).toEqual(locked(1));
			const recorded = readHosted();
			expect(Object.values(recorded)).toEqual([
				{ sequence: 1, taskIds: [expect.stringMatching(/^[\w-]{32}$/)] },
			]);
			const otherInstallation = "z".repeat(32);
			writeFileSync(
				hostedState,
				JSON.stringify({
					...recorded,
					[otherInstallation]: { sequence: 1, taskIds: ["y".repeat(32)] },
				}),
			);
			const combined = hosted();
			expect(combined.hostedRequests).toContain("count");
			expect(JSON.parse(combined.context)).toEqual(locked(2));
			writeFileSync(hostedState, JSON.stringify(recorded));

			for (const plan of ["free", "expired-trial", "trial", "premium"]) {
				const canOpen = plan === "premium" || plan === "trial";
				const remote = atSibling(resume, "ready", plan);
				expect(JSON.parse(remote.context)).toEqual({
					status: canOpen ? "missing" : "locked",
					count: 1,
					sources: { local: 0, hosted: 1, overlap: 0 },
					message: canOpen
						? "Send Pharaoh handoff resume in the original checkout where you saved the task."
						: `${proSetup} With Pro or an active trial, send Pharaoh handoff resume in the original checkout where you saved the task.`,
				});
			}
		}
		const checkpoint = (task: string, nextAction: string) =>
			`Pharaoh handoff checkpoint\n${JSON.stringify({ task, nextAction, selector: "target.ts:target" })}`;
		const siblingTask = checkpoint("Fix a made-up sibling objective.", "Run its example.");
		const siblingSaved = JSON.parse(atSibling(siblingTask, "mirror-offline").context);
		expect(siblingSaved).toMatchObject({ status: "saved", taskId: expect.any(String) });
		expect(JSON.parse(atSibling("Pharaoh handoff off").context)).toEqual({ status: "disabled" });
		if (!continuingTask) {
			const afterOff = hosted();
			expect(afterOff.hostedRequests).toEqual(["mirror", "count"]);
			expect(JSON.parse(afterOff.context)).toMatchObject(localLock(1, pin));
			const hostedIds = Object.values(readHosted()).flatMap((manifest) => manifest.taskIds);
			expect(hostedIds).not.toContain(siblingSaved.taskId);

			const preferenceFile = join(memoryClientRoot(home), "hook-preferences-v1.json");
			for (const preference of [{ memory: false }, { capture: false }]) {
				writeFileSync(
					preferenceFile,
					JSON.stringify({ version: 1, clients: { codex: preference } }),
					{ mode: 0o600 },
				);
				for (const command of [
					checkpoint("Made-up disabled update.", "Check the fixture."),
					`Pharaoh handoff done ${pin}`,
					resume,
				]) {
					expect(prompt(receiver, command, "premium", "ready")).toMatchObject({
						context: JSON.stringify(unavailable),
						authorityRequests: 0,
						hostedRequests: [],
					});
				}
			}
			rmSync(preferenceFile);
			const revoked = { status: "revoked", message: expect.stringContaining("revoked") };
			for (const revision of [pin, "x".repeat(32)]) {
				const read = (plan: string) =>
					JSON.parse(prompt(receiver, `${resume} ${revision}`, plan).context);
				expect(read("authority-unavailable")).toEqual(unavailable);
				expect(read("revoked")).toEqual({
					status: "unavailable",
					message: expect.stringContaining("account and access"),
				});
				expect(read("access-revoked")).toEqual(revoked);
			}
			for (const hostedMode of [undefined, "ready"]) {
				const deniedDuringResume = prompt(receiver, resumePin, "confirmation-revoked", hostedMode);
				expect(deniedDuringResume.authorityRequests).toBe(2);
				expect(JSON.parse(deniedDuringResume.context)).toEqual(revoked);
				if (hostedMode) expect(deniedDuringResume.hostedRequests).toEqual([]);
			}
			const key = catalogFile(home, ".key");
			chmodSync(key, 0o644);
			try {
				expect(openPin()).toEqual({ status: "invalidated" });
			} finally {
				chmodSync(key, 0o600);
			}
		}
		const context = prompt(receiver, resume, "premium").context;
		const opened = JSON.parse(context);
		expect(opened).toMatchObject({
			...recoveredTask,
			pin,
			nextActionSource: "inferred",
			nextAction: "Review the saved changes and affected callers before making another edit.",
			baseline: { ...baseline, capturedAt: expect.any(String) },
			evidence: { scope: "local", capturedAt: expect.any(String) },
		});
		for (const excluded of [
			excludedDetail,
			"fixture patch text",
			"fixture output detail",
			"return 2",
			"digest",
			"fingerprint",
		])
			expect(context).not.toContain(excluded);
		const catalogPath = catalogFile(home);
		const initial = readFileSync(catalogPath, "utf8");
		expect(JSON.parse(initial).version).toBe(2);
		const submit = (command: string) => prompt(receiver, command, "free", "mirror-offline");
		const preview = JSON.parse(submit(`Pharaoh handoff withdraw ${opened.pin}`).context);
		expect(preview.status).toBe("confirm");
		expect(readFileSync(catalogPath, "utf8")).toBe(initial);
		const lines = preview.message.split("\n");
		expect(lines).toEqual([
			"Older clients won’t be able to read saved tasks on this device after this change. Update those clients first. To continue, send this command.",
			expect.stringMatching(
				new RegExp(`^Pharaoh handoff withdraw ${opened.pin} --upgrade [\\w-]{32}$`),
			),
		]);
		const withdrawal = submit(lines[1]);
		expect(JSON.parse(withdrawal.context).status).toBe("retired");
		expect(JSON.parse(readFileSync(catalogPath, "utf8")).version).toBe(3);
		expect(openPin()).toMatchObject({ status: "retired", count: 0 });
		if (!continuingTask) {
			const staleHosted = hosted("mirror-offline");
			expect(staleHosted.hostedRequests).toEqual(["mirror", "count"]);
			expect(staleHosted.hostedCount).toBe(1);
			expect(JSON.parse(staleHosted.context)).toEqual(empty);
			const recoveredHosted = hosted();
			expect(JSON.parse(recoveredHosted.context)).toMatchObject({
				status: "missing",
				count: 0,
				sources: { local: 0, hosted: 0, overlap: 0 },
			});
			expect(Object.values(readHosted())).toEqual([{ sequence: 3, taskIds: [] }]);
			expect(runEdit("PostToolUse", "changed").context).toBe("");
			expect(summary()).toEqual(empty);
		} else expect(JSON.parse(hosted().context)).toMatchObject({ status: "missing", count: 0 });
		// A replay can receive a new grant epoch for the same native turn. Its durable origin stays retired.
		event({ ...edit, hook_event_name: "UserPromptSubmit", prompt: objective });
		runEdit("PreToolUse", "replayed-turn");
		write(3);
		expect(runEdit("PostToolUse", "replayed-turn").context).toBe("");
		expect(summary()).toEqual(empty);
		if (!continuingTask) return;
		prompt(sender, `${objective}\nNext action: Run the focused test.`);
		const routes = ["app/(admin)/page.tsx", "app/users/[id]/page.tsx"];
		for (const path of routes) mkdirSync(dirname(join(cwd, path)), { recursive: true });
		const outside = "../outside-fixture.ts";
		const routeBody = 'export default function Page() { return "made-up route contents"; }';
		const nextTurn = {
			turn_id: `turn-${turn}`,
			tool_input: {
				command: [
					"*** Begin Patch",
					"*** Update File: target.ts\n@@\n-export function target() { return 3; }\n+export function target() { return 4; }",
					...routes.map((path) => `*** Add File: ${path}\n+${routeBody}`),
					`*** Add File: ${outside}\n+// made-up outside contents`,
					"*** End Patch",
				].join("\n"),
			},
		};
		runEdit("PreToolUse", "new-turn", nextTurn);
		write(4);
		for (const path of routes) writeFileSync(join(cwd, path), `${routeBody}\n`);
		writeFileSync(join(cwd, outside), "// made-up outside contents\n");
		const additions = [...routes, outside].map((path) => `A ${path}`);
		const response = { ...nextTurn, tool_response: [success, ...additions].join("\n") };
		const saved = runEdit("PostToolUse", "new-turn", response, 42, "free", "ready");
		expect(JSON.parse(saved.context).status).toBe("saved");
		const mixedContext = inspect(receiver, resume, "premium");
		const authored = JSON.parse(mixedContext);
		expect(Object.values(readHosted())).toEqual([
			expect.objectContaining({ taskIds: [authored.taskId] }),
		]);
		expect(authored).toMatchObject({
			nextActionSource: "authored",
			nextAction: "Run the focused test.",
			observedChanges: [
				...routes.map((path) => ({ path, change: "added" })),
				{ path: "target.ts", change: "modified" },
			],
		});
		for (const excluded of [outside, "made-up outside contents", "made-up route contents"])
			expect(mixedContext).not.toContain(excluded);
		const secondObjective = `${objective} Also add the alternate synthetic behavior.`;
		prompt(sender, secondObjective);
		const otherTurn = { turn_id: `turn-${turn}` };
		runEdit("PreToolUse", "second-goal", otherTurn);
		write(5);
		const second = JSON.parse(runEdit("PostToolUse", "second-goal", otherTurn).context);
		expect(second.status).toBe("saved");
		expect(summary()).toEqual(localLock(2, second.pin));
		expect(JSON.parse(prompt(sender, `Pharaoh handoff withdraw ${second.pin}`).context)).toEqual({
			status: "retired",
		});
		event({ hook_event_name: "Stop", session_id: sender, turn_id: `turn-${turn}` });
		event({
			...edit,
			...otherTurn,
			hook_event_name: "UserPromptSubmit",
			prompt: secondObjective,
		});
		runEdit("PreToolUse", "delayed-second", otherTurn);
		write(6);
		expect(runEdit("PostToolUse", "delayed-second", otherTurn).context).toBe("");
		expect(summary()).toEqual(localLock(1, authored.pin));
		const earlierDrafts = new Set(files("handoff-turn-"));
		prompt(sender, "We need to add a made-up follow-up check.");
		const beforeOff = { turn_id: `turn-${turn}` };
		runEdit("PreToolUse", "before-off", beforeOff);
		write(5);
		const staleDrafts = files("handoff-turn-").map((name) => ({
			name,
			bytes: readFileSync(join(root, name)),
		}));
		// Prior turns can retain independent edit evidence. This prompt owns one new draft.
		expect(staleDrafts.filter(({ name }) => !earlierDrafts.has(name))).toHaveLength(1);
		expect(prompt(receiver, "Pharaoh handoff off").context).toBe('{"status":"disabled"}');
		expect(files("handoff-turn-")).toEqual([]);
		prompt(receiver, "Pharaoh handoff setup");
		expect(prompt(receiver, "Pharaoh handoff consent").context).toBe('{"status":"enabled"}');
		// A retained draft from before opt-out must stay invalid after fresh consent.
		for (const { name, bytes } of staleDrafts)
			writeFileSync(join(root, name), bytes, { mode: 0o600 });
		expect(runEdit("PostToolUse", "before-off", beforeOff).context).toBe("");
		expect(summary()).toMatchObject({ status: "locked", count: 1 });
		enableSibling();
		const siblingReplay = atSibling(resume);
		// A sibling's successful mirror cannot reconcile this checkout's pending retirement.
		const siblingSummary = localLock(1, siblingSaved.pin);
		expect(JSON.parse(siblingReplay.context)).toEqual(siblingSummary);
		const multiCheckout = hosted();
		expect(JSON.parse(multiCheckout.context)).toMatchObject({
			status: "locked",
			count: 2,
			sources: { local: 1, hosted: 2, overlap: 1 },
		});
		const continuing = "fixture-continuing-writer";
		let revision = authored.pin;
		let value = 10;
		for (const command of [resume, "Please continue"]) {
			const admission = prompt(continuing, command, "premium");
			if (command === "Please continue") {
				expect(admission.authorityRequests).toBe(0);
				expect(admission.context).not.toContain(objective);
			} else
				expect(JSON.parse(admission.context)).toMatchObject({ status: "opened", pin: revision });
			const nativeTurn = { session_id: continuing, turn_id: `turn-${turn}` };
			const previous = revision;
			for (let editNumber = 0; editNumber < 2; editNumber++) {
				const call = `continued-edit-${++value}`;
				const pre = runEdit("PreToolUse", call, nativeTurn, 42, "free", "ready");
				expect(pre).toMatchObject({ authorityRequests: 0, hostedRequests: [] });
				write(value);
				const post = runEdit("PostToolUse", call, nativeTurn, 42, "free", "ready");
				expect(post.context).toMatch(/"status":"saved"/);
				// One earlier check covers these saves, and an unchanged task list is sent once.
				const sent = command === resume && editNumber === 0 ? ["mirror"] : [];
				expect(post).toMatchObject({ authorityRequests: 0, hostedRequests: sent });
				const next = JSON.parse(post.context).pin;
				expect(next).not.toBe(revision);
				revision = next;
			}
			event({ ...nativeTurn, hook_event_name: "Interrupt" });
			for (const pin of [previous, revision]) {
				const readback = inspect("fixture-pin-reader", `${resume} ${pin}`, "premium");
				const recovered = JSON.parse(readback);
				expect(recovered).toMatchObject({
					status: "opened",
					pin,
					taskId: authored.taskId,
					task: objective,
					nextActionSource: "authored",
					nextAction: "Run the focused test.",
					observedChanges:
						pin === authored.pin
							? authored.observedChanges
							: [...changes, ...routes.map((path) => ({ path, change: "added" }))],
				});
				expect(recovered.evidence.changedFunctions.includes("target.ts:target")).toBe(
					pin === previous,
				);
			}
		}
	});
}

native(
	"saves twice to each selected automatic task across fresh client sessions",
	() => {
		const {
			home,
			cwd,
			send,
			write,
			editFile,
			session: bindSession,
		} = hookCheckout("linked", 15_000);
		let value = 1;
		let serial = 0;
		function turn(session: string, client: string, prompt: string, tier?: string) {
			const plan = tier ?? (client === "codex" ? "trial" : "premium");
			const number = ++serial;
			const native = { session_id: session, ...turnId(client, number) };
			const codex = client === "codex";
			const event = bindSession(native, { client, plan });
			const opened = event(submission(prompt));
			return {
				context: opened.context,
				read: () => reply(opened),
				save(afterAdmission?: () => void, status: "saved" | "unsaved" = "saved", retryAck = false) {
					const callId = `edit-turn-${number}`;
					const edit = codex ? patchCall(callId) : editFile(callId, "target.ts", value);
					const tool_response = codex ? success : { filePath: join(cwd, "target.ts") };
					event(beforeEdit({ ...edit, tool_response }));
					afterAdmission?.();
					write("target.ts", `export function target() { return ${++value}; }\n`);
					const completion = afterEdit(edit, tool_response);
					let verifiedDraft: { path: string; bytes: Buffer } | undefined;
					if (retryAck) {
						const root = memoryClientRoot(home);
						const drafts = memoryFiles(home, "handoff-turn-v2-").map((name) => join(root, name));
						const before = drafts.map((path) => readFileSync(path));
						const askOnce = askEveryTime(home);
						send({ ...native, ...completion }, { client, plan: "confirmation-unavailable" });
						askOnce();
						const changed = drafts.filter(
							(path, index) => !before[index].equals(readFileSync(path)),
						);
						expect(changed).toHaveLength(1);
						verifiedDraft = { path: changed[0], bytes: readFileSync(changed[0]) };
					}
					const post = reply(event(completion));
					if (verifiedDraft) {
						writeFileSync(verifiedDraft.path, verifiedDraft.bytes);
						expect(reply(event(completion))).toEqual(post);
						expect(event(completion).context).toBe("");
					}
					expect(post.status).toBe(status);
					if (status === "unsaved") expect(post.message).toContain("storage is full");
					const hook_event_name = codex ? "Interrupt" : "StopFailure";
					event({ hook_event_name, error: "rate_limit" });
					return post.pin;
				},
			};
		}
		const sender = (i: number, prompt = `Fix the made-up target for sample ${i}.`) =>
			turn(`sender-${i - 1}`, "codex", prompt);
		const pins = Array.from({ length: 10 }, (_, i) => sender(i + 1).save());
		const catalog = catalogFile(home);
		const tasks = (): { id: string; revisions: { pin: string }[] }[] =>
			JSON.parse(readFileSync(catalog, "utf8")).tasks;
		const original = tasks();
		for (const i of [2, 5, 8]) {
			const task = original.find((task) => task.revisions[0].pin === pins[i - 1]);
			if (!task) throw new Error(`Missing original task ${i}`);
			let pin = pins[i - 1];
			const taskId = task.id;
			const current = () => tasks().find((t) => t.id === taskId);
			const handback = (command: string, pin: string) => {
				const restored = sender(i, command);
				const opened = { status: "opened", taskId, pin, handbackCommand: expect.any(String) };
				expect(restored.read()).toMatchObject(opened);
				return restored;
			};
			for (const client of ["claude-code", "codex"]) {
				const session = `receiver-${client}-task-${i}`;
				const request = `${resume} ${pin}`;
				const claude = client === "claude-code";
				const first = i === 2 && claude;
				const rejected = (session: string, plan?: string) =>
					expect(turn(session, client, request, plan).read().status).toBe("unavailable");
				if (first) {
					const busy = join(memoryClientRoot(home), "handoff-drafts.lock");
					mkdirSync(busy, { mode: 0o700 });
					try {
						rejected("failed-claimant");
					} finally {
						rmSync(busy, { recursive: true });
					}
					expect(current()).toEqual(task);
					rejected("unconfirmed-claimant", "superseded-analysis");
					expect(current()).toEqual(task);
				}
				let receiver = turn(session, client, request);
				if (i === 5 && claude) {
					const command = receiver.read().handbackCommand;
					const returned = handback(command, pin);
					receiver = turn(session, client, returned.read().handbackCommand);
					expect(receiver.read().handbackCommand).not.toBe(command);
					expect(sender(i, command).read()).not.toHaveProperty("handbackCommand");
				}
				if (claude) {
					expect(sender(i).context).toContain("Another session holds the saved checkpoint");
					expect(tasks()).toHaveLength(10);
				}
				expect(receiver.read()).toMatchObject({ taskId, pin, observedChanges: changes });
				const edit = claude ? turn(session, client, "Please continue the saved task.") : receiver;
				const checkLock = () => {
					const competing = turn("competing-reader", "codex", request);
					expect(competing.read()).toMatchObject({ ...readerLock(client), taskId, pin });
				};
				const successor = edit.save(checkLock, "saved", first);
				const revisions = current()?.revisions;
				const latest = revisions?.slice(0, 2).map((r) => r.pin);
				expect(latest).toEqual([successor, pin]);
				if (i === 8 && claude) {
					const reopened = turn(session, client, `${resume} ${successor}`);
					const command = reopened.read().handbackCommand;
					expect(command).toEqual(expect.any(String));
					// Release this claim by advancing the handed-back head before the next receiver.
					pin = handback(command, successor).save();
				} else pin = successor;
			}
		}
		expect(tasks()).toHaveLength(10);
		for (const task of original.filter(
			(t) => ![2, 5, 8].some((i) => pins[i - 1] === t.revisions[0].pin),
		))
			expect(tasks().find((t) => t.id === task.id)).toEqual(task);
		for (let i = 11; i <= 16; i++)
			turn(`sender-${i}`, "codex", `Fix the made-up capacity sample ${i}.`).save();
		const full = tasks();
		expect(full).toHaveLength(16);
		const overflow = turn("capacity-limit", "codex", "Fix the made-up seventeenth sample.");
		overflow.save(undefined, "unsaved");
		expect(tasks()).toEqual(full);
	},
	180_000,
);

native.each(["codex", "claude-code"])(
	"reopens with the whole request, later limits and every changed file (%s)",
	(client) => {
		const { cwd, write, editFile, session } = hookCheckout("caller", 20_000);
		const request = "Fix the made-up target. Change only the first place for now.";
		const more = "Continue, but leave the made-up docs alone.";
		const codex = client === "codex";
		const paid = { client, plan: "premium" };
		let turn = 0;
		const say = (prompt: string, paths: string[], session_id = "sender") => {
			const event = session({ session_id, ...turnId(client, ++turn) }, paid);
			event(submission(prompt));
			const id = `edit-${turn}`;
			const command = `*** Begin Patch\n${paths.map((path) => `*** Update File: ${path}\n@@\n+fixture\n`).join("")}*** End Patch`;
			const edit = codex ? patchCall(id, { command }) : editFile(id, paths[0], turn);
			event(beforeEdit(edit));
			for (const path of paths) write(path, `export const sample = ${turn + 1};\n`);
			const done = codex
				? receipt(paths.map((path) => `M ${path}`).join("\n"))
				: { filePath: join(cwd, paths[0]) };
			const saved = reply(event(afterEdit(edit, done)));
			expect(saved).toMatchObject({ status: "saved" });
			event({ hook_event_name: "Stop" });
			return saved.pin;
		};
		const read = (pin: string) => {
			const reader = session({ session_id: `reader-${++turn}`, ...turnId(client, turn) }, paid);
			return reply(reader(submission(`${resume} ${pin}`)));
		};
		const modified = (paths: string[]) => paths.map((path) => ({ path, change: "modified" }));
		const extra = Array.from({ length: 7 }, (_, i) => `extra-${i}.ts`);
		for (const path of ["other.ts", ...extra]) write(path, "export const sample = 1;\n");
		say(request, ["target.ts"]);
		say(more, ["other.ts"]);
		// Asking again keeps the limit that the second message added.
		let pin = say(request, ["target.ts"]);
		const task = `${request} ${more}`;
		let changed = ["target.ts", "other.ts"];
		if (codex) {
			// Two Codex edits of several files. The oldest file drops off the list.
			say("Continue.", extra.slice(3));
			pin = say("Continue.", extra.slice(0, 3));
			changed = [...extra, "target.ts"];
		}

		// A child keeps the one sentence and the latest files, also after "Continue".
		say(`Pharaoh handoff child ${pin}\n${request}`, ["target.ts"], "child");
		const childPin = say(more, ["other.ts"], "child");
		const opened = read(pin);
		expect(opened).toMatchObject({ status: "opened", task });
		expect(opened.observedChanges).toEqual(modified(changed));
		const child = read(childPin);
		expect(child).toMatchObject({ status: "opened", task: "Fix the made-up target." });
		expect(child.observedChanges).toEqual(modified(["other.ts"]));
	},
	60_000,
);

it("rechecks a paused native callback after a different file advances its receipt", () => {
	const turn = startDraft(temporaryHome(), "b".repeat(64), Date.now() + 300_000);
	const initial = { taskId: "task", writerRef: "original-writer", pin: "P" };
	const successor = { ...initial, pin: "Q" };
	const final = { ...successor, pin: "R" };
	const otherBefore = fingerprint("d", "other.ts");
	const otherAfter = fingerprint("e", "other.ts");
	turn.start(undefined, initial);
	turn.observe("first", before);
	turn.observe("paused", otherBefore);
	const paused = turn.read().edits.find((edit: { call: string }) => edit.call === "paused");
	expect(paused.expected).toEqual(initial);
	expect(turn.verify("first", initial, after)).toBeTruthy();
	turn.promote("first", initial, after, () => ({ ...successor, status: "saved" }));
	const refreshed = turn.currentReceipt("paused", () => successor);
	expect(refreshed.receipt.expected).toEqual(successor);
	expect(turn.verify("paused", refreshed.receipt.expected, otherAfter)).toBeTruthy();
	expect(
		turn.promote("paused", successor, otherAfter, () => ({ ...final, status: "saved" })),
	).toMatchObject(final);
	expect(turn.read().edits).toEqual([]);
	turn.observe("late", otherAfter);
	expect(
		turn.currentReceipt("late", () => ({ ...final, writerRef: "other-writer" })),
	).toBeUndefined();
	expect(turn.read().edits[0].conflicted).toBe(true);
});

native(
	"settles only Claude's unchanged failed edit from the matching call, tool and grant",
	() => {
		const { home, cwd, write, catalog, claude, editFile } = hookCheckout();
		const event = claude("failure-sender", "fixture-prompt");
		event(submission("Fix the made-up target file."));
		const path = join(cwd, "target.ts");
		const edit = editFile("edit-success", "target.ts");
		event(beforeEdit(edit));
		write("target.ts", "export function target() { return 2; }\n");
		const post = { hook_event_name: "PostToolUse", tool_response: { filePath: path } };
		const { pin } = reply(event({ ...edit, ...post }));
		expect(pin).toBeTruthy();
		const failed = { ...edit, tool_use_id: "edit-missing-text" };
		event(beforeEdit(failed));
		const catalogPath = catalogFile(home);
		const before = catalog();
		expect(before.reservations).toHaveLength(1);
		const failure = {
			...failed,
			hook_event_name: "PostToolUseFailure",
			error: "String to replace not found in file.",
			is_interrupt: false,
		};
		for (const mismatch of [
			{ tool_use_id: "edit-other" },
			{ tool_name: "Write" },
			{ prompt_id: "another-prompt" },
			{ session_id: "another-session" },
			{ tool_input: { ...edit.tool_input, file_path: join(cwd, "other.ts") } },
			{ error: "" },
			{ tool_response: { success: true } },
		]) {
			expect(event({ ...failure, ...mismatch }).context).toBe("");
			expect(catalog().reservations).toEqual(before.reservations);
		}
		const stale = structuredClone(before);
		stale.reservations[0].grantRef = createHash("sha256").update("old grant").digest("hex");
		writeFileSync(catalogPath, JSON.stringify(stale));
		expect(event(failure).context).toBe("");
		expect(catalog().reservations).toEqual(stale.reservations);
		writeFileSync(catalogPath, JSON.stringify(before));
		expect(event(failure).context).toBe("");
		expect(catalog().reservations).toHaveLength(0);
		expect(event(failure).context).toBe("");
		expect(event({ ...failed, ...post }).context).toBe("");
		expect(catalog().tasks).toEqual(before.tasks);

		const receiver = { session_id: "failure-receiver", prompt_id: "receiver-prompt" };
		const opened = event({ ...receiver, ...submission(`${resume} ${pin}`) });
		expect(reply(opened)).toMatchObject({ status: "opened", pin });
		const partial = { ...receiver, tool_use_id: "partial-edit" };
		event(beforeEdit({ ...edit, ...partial }));
		const reserved = catalog().reservations;
		expect(reserved).toHaveLength(1);
		write("target.ts", "export function target() { return 3; }\n");
		expect(event({ ...failure, ...partial }).context).toBe("");
		expect(catalog().reservations).toEqual(reserved);
	},
	30_000,
);

native(
	"lists ten interrupted edits, prepares 2, 5 and 8, and permits Free removal through real adapters",
	async () => {
		const { home, cwd, analyzer, launcher, session, git, write, rateClock, nextTurn } =
			hookCheckout("caller", 20_000);
		let serial = 0;
		const query = (args: string, plan: string) => {
			const reader = session(
				{ session_id: "catalog-reader", turn_id: `reader-${++serial}` },
				{ plan },
			);
			const response = reader(submission("Pharaoh handoff tasks" + args));
			expect(response.context).not.toContain("SENTINEL");
			return reply(response);
		};
		const child = (pin: string) => `Pharaoh handoff child ${pin}\n`;
		const parcel = (n: number) => `parcel-${n}.ts`;
		const fixture = (n: number, parent?: string) => {
			const path = parcel(n);
			const event = session({ session_id: `sender-${n}`, turn_id: `write-${n}` });
			write(path, "export const parcel = 1;\n");
			const prefix = parent ? child(parent) : "";
			const promptReply = event(submission(`${prefix}Fix the made-up SENTINEL parcel ${n}.`));
			if (parent) expect(reply(promptReply)).toMatchObject({ status: "pending" });
			return (attempt: number) => {
				const call = patchCall(`save-${n}-${attempt}`, patch("fixture", path));
				event(beforeEdit(call));
				write(path, `export const parcel = ${attempt + 1};\n`);
				return event(afterEdit(call, receipt(`M ${path}`)));
			};
		};
		const invalid = session({ session_id: "invalid-parent", turn_id: "incorrect-pin" });
		const missingParent = invalid(
			submission(child("X".repeat(32)) + "Fix the made-up invalid parent."),
		);
		expect(reply(missingParent)).toMatchObject({ status: "unavailable" });
		const pins: string[] = [];
		for (let n = 1; n <= 10; n++) {
			const post = fixture(n, n === 10 ? pins[8] : undefined)(1);
			expect(post.context).toContain('"saved"');
			pins.push(reply(post).pin);
		}
		const path = catalogFile(home);
		const snapshot = () => readFileSync(path, "utf8");
		const initial = snapshot();
		expect(initial).not.toMatch(/SENTINEL|parcel-/);
		let tier = "free";
		let offline = false;
		const mirrored: unknown[] = [];
		const fetcher: typeof fetch = async (url, request) => {
			if (String(url).endsWith("/authority"))
				return Response.json({
					actor: 42,
					tenantId: "fixture-tenant",
					installationId: 3,
					githubRepoId: 7,
					repoAccessEpoch: 1,
					canOpen: tier === "trial" || tier === "premium",
				});
			expect(String(url)).toMatch(/\/mirror$/);
			mirrored.push(JSON.parse(String(request?.body)));
			return offline ? new Response(null, { status: 503 }) : Response.json({ status: "mirrored" });
		};
		const deps = {
			analysis: { ...worktreeHookAnalysis, installedLocalAnalyzer: () => analyzer },
			rateClock,
			home,
			cwd,
			entry: launcher,
			env: {},
			viaLauncher: true,
			fetcher,
		};
		const obtain = createHandoffCatalogAccess(deps);
		// CLI and picker actions consume the same window as native prompt turns.
		const access = () => {
			nextTurn();
			return obtain();
		};
		const cli = async (args: string[]) => {
			nextTurn();
			const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
			try {
				const status = await runHandoffTaskCommand(["--client", "codex", ...args], deps);
				const text = out.mock.calls.map((call) => call[0]).join("");
				expect(text).not.toContain("SENTINEL");
				return { text, status };
			} finally {
				out.mockRestore();
			}
		};
		const free = query("", "free");
		expect(free).toMatchObject({ status: "ok", counts: { ready: 10 }, canOpen: false });
		expect(free.tasks).toBeUndefined();
		expect((await cli(["list"])).text).not.toContain("parcel-");
		await expect(createHandoffMoveAccess(deps)()).rejects.toThrow("Premium");
		for (tier of ["trial", "premium"]) {
			const page = query("", tier);
			expect(page.status).toBe("ok");
			const tasks: HandoffTaskSummary[] = page.tasks;
			const selected = [2, 5, 8].map((n) => {
				const task = tasks.find((t) => t.title.includes(parcel(n)));
				if (!task) throw new Error(`Missing task for ${parcel(n)}`);
				return task.pin;
			});
			expect(selected).toEqual([pins[1], pins[4], pins[7]]);
			expect(query(" detail " + selected[0], tier).tasks[0].sourceClient).toBe("codex");
			const commands = selected.map((pin) => `${resume} ${pin}`);
			const args = ["select", "--version", page.version, "--", ...selected];
			const chosen: HandoffTaskSummary[] = query(" " + args.join(" "), tier).tasks;
			expect(chosen.map((t) => t.command)).toEqual(commands);
			const detail = await cli(["detail", selected[0]]);
			expect(detail.text).toContain("parcel-2.ts");
			const output = await cli(args);
			expect(output.text.split("\n").filter((line) => line.startsWith(resume + " "))).toEqual(
				commands,
			);
			expect(snapshot()).toBe(initial);
		}
		const run = (request: Parameters<typeof runHandoffTasks>[0]) =>
			runHandoffTasks(request, { access });
		const list = () => run({ action: "list" });
		const previous = await list();
		// The last save was a child of task 9. The first visible root is 9, not 10.
		const input = Object.assign(new PassThrough(), {
			isTTY: true,
			isRaw: false,
			setRawMode: vi.fn(),
		});
		const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80, rows: 20 });
		output.resume();
		const picked = pickHandoffTasks(previous, run, { input, output });
		for (const name of ["space", "return"]) input.emit("keypress", name, { name });
		expect((await picked)?.tasks?.map((t) => t.pin).sort()).toEqual(pins.slice(8).sort());
		git("commit", "--allow-empty", "-m", "Advance made-up HEAD");
		const sends = mirrored.length;
		const stale = await run({ action: "select", version: previous.version, pins: [pins[0]] });
		expect(stale.status).toBe("stale");
		expect(mirrored).toHaveLength(sends);
		// With Memory off a sign-in has no memory session. The one for parallel work stands in.
		const signInPath = join(home, ".pharaoh/credentials.json");
		const native_feed_generation = "5a0f3d1e-6c2b-4e8a-9f71-0b3c2d4e5f60";
		const signIn = { ...JSON.parse(readFileSync(signInPath, "utf8")), native_feed_generation };
		writeFileSync(signInPath, JSON.stringify(signIn));
		const { taskScope, pendingSignIn } = await access();
		expect(pendingSignIn?.()).toBe(native_feed_generation);
		const filler = [];
		for (let i = 10; i < 16; i++) {
			const receipt = saveHandoff(
				taskScope,
				{ sessionRef: String(i).padStart(64, "f"), cursor: 0, checkpoint: { madeUp: i } },
				{ home },
			);
			if (receipt.status !== "saved") throw new Error("Expected a made-up slot.");
			filler.push(receipt.pin);
		}
		const full = fixture(17);
		const failure = full(1);
		expect(failure.context).toContain("unsaved");
		expect(JSON.parse(snapshot()).reservations).toEqual([]);
		const all = await list();
		expect(all.counts?.ready).toBe(16);
		const archive = await run({ action: "archive", pins: filler, version: all.version });
		expect(archive.status).toBe("ok");
		const retried = full(2);
		expect(retried.context).toContain('"saved"');
		expect(JSON.parse(snapshot()).reservations).toEqual([]);
		const recovered = await list();
		expect(recovered.tasks?.filter((task) => task.title.includes("parcel-17.ts"))).toHaveLength(1);
		tier = "free";
		const fresh = query("", "free");
		const deletion = " delete --version " + fresh.version;
		const preview = query(deletion + " -- " + pins[0], "free");
		expect(preview.status).toBe("confirm");
		const confirm = `${deletion} --confirm ${preview.confirmation} -- ${pins[0]}`;
		expect(query(confirm, "free").counts.ready).toBe(10);
		const { version } = await list();
		const remove = { action: "delete" as const, purge: true as const, version };
		const { confirmation } = await run(remove);
		offline = true;
		expect((await run({ ...remove, confirmation })).counts?.ready).toBe(0);
		const pending = mirrored.at(-1);
		expect(pending).toMatchObject({ taskIds: [] });
		offline = false;
		expect((await cli(["list"])).status).toBe(0);
		expect(mirrored.at(-1)).toEqual(pending);
		expect(JSON.stringify(mirrored)).not.toMatch(/SENTINEL|parcel-|codex/);
	},
	180_000,
);
