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
import { expect, it, onTestFinished, vi } from "vitest";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import {
	isHandoffContinuation,
	pendingHandoffTurn,
	screenHandoffPrompt as screen,
} from "../runtime/handoff-pending.mjs";
import { checkoutFixture, temporaryHome } from "./fixtures/handoff-install.js";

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

const before = [["target.ts", "a".repeat(64)]];
const after = [["target.ts", "b".repeat(64)]];
const changedAgain = [["target.ts", "c".repeat(64)]];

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
	const drafts = readdirSync(root).filter((name) => name.startsWith("handoff-turn-"));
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

it("advances a boundary while another session writes and fences all prior receipts", () => {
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
	expect(turn.read()).toMatchObject({ expected: next, edits: [] });
	// No post callbacks ever arrive. Neither the verified nor the unverified IDs may reopen.
	for (let i = 0; i < 24; i++) turn.observe(String(i), after);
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
	expect(screen(`${unpunctuated} ${limit}`)?.task).toBe(`Fix the parser ${limit}`);
	expect(screen(`${task}\n- Next action: ${nextAction}`)).toEqual(screen(inline));
	for (const extra of [
		"If tests fail, next action: Run the fallback.",
		"Do not store empty records.",
		"Do not store this field in the database.",
		"Do not save the contents of this field.",
		"Do not store the session ID in a cookie.",
		"Do not save any of these records.",
	])
		expect(screenHandoffPrompt(`${task} ${extra}`)).toEqual({ task });
	expect(saved).toEqual({ ...legacy, task: `${task} ${limit}`, nextAction });
	expect(screen(`${task} ${limit} next action: ${nextAction}`)).toEqual(saved);
	expect(screen(`${inline} Also handle blanks.`)?.goalRef).not.toBe(screen(inline)?.goalRef);
	expect(screen(`${inline} If it fails, do not push.`)?.task).toBe(task);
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
		"Fix the bug where `tasks` don't show up",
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

it("keeps the requested check and explicit Git limits without copying background text", () => {
	const task = "Fix parseCount in parcel.js so blank input returns zero.";
	const nextAction = "Then run node --test parcel-empty.test.js.";
	expect(screenHandoffPrompt(`${task} ${nextAction}`)).toEqual({ task, nextAction });
	expect(screenHandoffPrompt(`${task} ${nextAction}\nNext action: Test another input.`)).toEqual({
		task,
		nextAction: "Test another input.",
	});
	for (const suffix of [
		"Then deploy the new version.",
		"Background. Then run the old check.",
		"Then run the check. Then verify another task.",
		"Then run `some code`.",
		"\n> Then run the quoted test.",
	])
		expect(screenHandoffPrompt(`${task} ${suffix}`)).toEqual({ task });
	const limit = "Leave the change uncommitted.";
	const context =
		"This is the disposable parcel fixture for the already approved plan-v2 trial. Edit the fixture directly in this checkout. The harness and release are managed by the parent.";
	const expected = { task: `${task} ${limit}`, nextAction };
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
	for (const note of [
		"> Do not push.",
		"    Do not commit.",
		"Example:\nDo not push.",
		"## Example\n\nDo not push.",
		"For example:\nDon't push.",
		'The label says "Do not commit."',
		"`Do not push.`",
		"If the test fails, do not commit.",
		"If the test fails:\nDo not commit.",
		"If the tests fail,\ndo not push.",
		"Do not commit unless the test passes.",
		"Do not push to staging.",
	])
		expect(screenHandoffPrompt(`${task}\n${note}`)).toEqual({ task });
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
	expect(screenHandoffPrompt(examples)).toEqual({ task: "Fix the parser." });
	expect(screenHandoffPrompt(`${examples}\n## Instructions\nDo not commit.`)).toEqual({
		task: "Fix the parser. Do not commit.",
	});
});

it("keeps a short authored objective and an explicitly labeled next action", () => {
	expect(
		screenHandoffPrompt("Fix the target.\n\nSome background.\nNext action: Run the focused test."),
	).toEqual({ task: "Fix the target.", nextAction: "Run the focused test." });
	const background = "The checkout fixture is ready.";
	const add = "Could you add a focused regression?";
	const fix = "Can you fix the stale return value?";
	expect(screenHandoffPrompt(`# Save flow\n${background}\n${add}`)).toEqual({ task: add });
	expect(screenHandoffPrompt(`${background} ${fix}`)).toEqual({ task: fix });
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

const native = it.skipIf(process.platform === "win32");
native(
	"delivers visual guidance while the first Handoff authorization is slow",
	() => {
		const home = temporaryHome();
		const { send } = checkoutFixture(home, "linked");
		const input = {
			hook_event_name: "UserPromptSubmit",
			session_id: "visual",
			turn_id: "visual-turn",
			prompt: "Fix the pricing cards padding.",
		};
		const designCue = "Use the made-up design near ui/Pricing.tsx.";
		const response = send(input, { plan: "trial", authorityDelay: 2600, designCue });
		expect(response.authorityRequests).toBe(1);
		expect(response.context).toContain(designCue);
		expect(readdirSync(memoryClientRoot(home)).some((n) => n.startsWith("handoff-turn-"))).toBe(
			true,
		);
	},
	15_000,
);

const roundTrips = (example: string, revise = false) =>
	["codex", "claude-code"].map((client) => ({
		client,
		reader: client,
		tier: "premium",
		delay: 0,
		example,
		revise,
	}));
native.each([
	...requests.flatMap((task) => roundTrips(task)),
	...roundTrips("Fix the parser.", true),
	{ client: "codex", reader: "claude-code", tier: "expired-trial", delay: 0, fresh: true },
	{ client: "claude-code", reader: "codex", tier: "premium", delay: 0, fresh: true },
	{ client: "codex", reader: "claude-code", tier: "free", delay: 0 },
	{ client: "claude-code", reader: "codex", tier: "trial", delay: 0 },
	{ client: "codex", reader: "claude-code", tier: "free", delay: 1350 },
	{ client: "claude-code", reader: "codex", tier: "trial", delay: 1350 },
	{ client: "codex", reader: "codex", tier: "free", delay: 0, access: true },
	{ client: "codex", reader: "codex", tier: "free", delay: 0, access: false },
	{ client: "codex", reader: "codex", tier: "free", delay: 2_300 },
])(
	"recovers the first interrupted $tier edit from $client in $reader with $delay ms per check (case %$)",
	({ client, reader, tier, delay, access, fresh, example, revise }) => {
		const home = temporaryHome();
		const checkout = checkoutFixture(home, "linked");
		const { send, cwd, sibling, headA: captureHead } = checkout;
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
		const turnId = (host: string, n: number) =>
			host === "codex" ? { turn_id: `turn-${n}` } : { prompt_id: `turn-${n}` };
		const sender = "sender-ordinary";
		const receiver = "receiver-fresh";
		function prompt(
			session_id: string,
			prompt: string,
			plan?: string,
			mode?: string,
			cwd = checkout.cwd,
		) {
			const host = session_id === sender ? client : reader;
			const hook_event_name = "UserPromptSubmit";
			const input = { session_id, prompt, cwd, hook_event_name, ...turnId(host, ++turn) };
			return event(input, plan, 42, mode, host);
		}

		const atSibling = (text: string, mode = "ready", plan = "free") =>
			prompt("sibling-session", text, plan, mode, sibling);
		const enableSibling = () => {
			expect(atSibling("Pharaoh handoff setup").context).toContain("handoff consent");
			expect(JSON.parse(atSibling("Pharaoh handoff consent").context)).toEqual({
				status: "enabled",
			});
		};
		const resume = "Pharaoh handoff resume";
		const unavailable = {
			status: "unavailable",
			message: "Send the Handoff command again in a new turn.",
		};
		const empty = {
			status: "missing",
			count: 0,
			message: expect.stringContaining("No saved tasks here"),
		};
		const localLock = (count: number, pin: string) => ({
			status: "locked",
			count,
			pin,
			message: `With Pro or an active trial, send Pharaoh handoff resume ${pin} here.`,
		});
		const summary = () => JSON.parse(prompt(receiver, resume, "free").context);
		const hosted = (mode = "ready") => prompt(receiver, resume, "free", mode);
		const notice = event({ hook_event_name: "SessionStart", session_id: sender });
		expect(notice.authorityRequests).toBe(0);
		expect(notice.systemMessage).toContain(resume);
		expect(notice.systemMessage).not.toContain("Pharaoh handoff setup");
		const objective =
			fresh || (crossClient && delay)
				? "Implement sign-in recovery by email."
				: "Can you fix the target function's return value?";
		const excludedDetail = "Fixture background that must stay out of the checkpoint.";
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
			? `${objective}${separator}Next action: ${nextAction}\n${excludedDetail} Leave the change uncommitted.`
			: `## Task\n\n${excludedDetail}\n${objective}`;
		const bulleted = (step: string) => `${example}\n- Next action: ${step}`;
		const start = prompt(sender, revise ? bulleted(nextAction) : (example ?? goal));
		expect(start.authorityRequests).toBe(1);
		expect(start.context).not.toContain(example ?? objective);
		const file = join(cwd, "target.ts");
		const claude = client === "claude-code";
		const command =
			"*** Begin Patch\n*** Update File: target.ts\n@@\n+fixture patch text\n*** End Patch";
		const senderTurn = turn;
		const edit = {
			session_id: sender,
			...turnId(client, senderTurn),
			tool_name: claude ? "Edit" : "apply_patch",
			tool_input: claude
				? { file_path: file, old_string: "return 1", new_string: "return 2" }
				: { command },
		};
		const success = "Success. Updated the following files:\nM target.ts";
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
		if (!crossClient && !example) {
			expect(summary()).toEqual(empty);
			expect(runEdit("PostToolUse", "unmatched").context).toBe("");
			runEdit("PreToolUse", "noop");
			expect(runEdit("PostToolUse", "noop").context).toBe("");
			expect(summary()).toEqual(empty);
		}
		expect(runEdit("PreToolUse", "changed").authorityRequests).toBe(1);
		write(2);
		const changes = [{ path: "target.ts", change: "modified" }];
		const baseline = { head: captureHead, branch: "main" };
		const task =
			example ?? (crossClient ? `${objective} Leave the change uncommitted.` : objective);
		const recoveredTask = { task, observedChanges: changes, baseline, status: "opened" };
		if (crossClient || example) {
			const saved = JSON.parse(runEdit("PostToolUse", "changed").context);
			expect(saved).toMatchObject({ status: "saved", pin: expect.stringMatching(/^[\w-]{32}$/) });
			const { pin } = saved;
			if (example) {
				const open = (pin: string) => JSON.parse(prompt(receiver, `${resume} ${pin}`).context);
				const first = open(pin);
				expect(first).toMatchObject({ ...recoveredTask, pin });
				if (revise) {
					expect(first).toMatchObject({ taskId: expect.any(String), nextAction });
					const step = "Check the empty input.";
					prompt(sender, bulleted(step));
					const input = claude
						? { file_path: file, old_string: "return 2", new_string: "return 3" }
						: { command };
					const change = { ...turnId(client, turn), tool_input: input };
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
			event({ ...edit, hook_event_name: claude ? "StopFailure" : "Interrupt" });
			const request = delay || fresh ? `${resume} ${pin}` : resume;
			const reopened = JSON.parse(prompt("fresh-reader", request, readerPlan).context);
			const exact = { ...recoveredTask, pin, nextAction };
			expect(reopened).toMatchObject({ ...exact, nextActionSource: "authored" });
			expect(recall("fresh-reader", reader)).toContain("used local checkout analysis");
			if (readerPlan === "trial" && delay) {
				const pro = prompt("fresh-pro", `${resume} ${pin}`, "premium");
				expect(JSON.parse(pro.context)).toMatchObject(exact);
			}
			const session_id = "account-switch";
			const switched = (hook_event_name: string, prompt?: string) => {
				const input = { session_id, hook_event_name, prompt, ...turnId(client, ++turn) };
				return event(input, "premium", 43);
			};
			const startup = switched("SessionStart");
			expect(startup.authorityRequests).toBe(0);
			expect(startup.systemMessage).toContain("If this account has access");
			expect(startup.systemMessage).toContain(resume);
			expect(JSON.parse(switched("UserPromptSubmit", resume).context)).toEqual(unavailable);
			for (const tier of fresh ? ["free", "expired-trial"] : ["free"])
				expect(JSON.parse(prompt(receiver, resume, tier).context)).toEqual(localLock(1, pin));
			const other = prompt("sibling-reader", `${resume} ${pin}`, "premium", undefined, sibling);
			expect(JSON.parse(other.context)).toEqual({
				...empty,
				message: expect.stringContaining("pin"),
			});
			return;
		}
		expect(runEdit("PostToolUse", "changed", { turn_id: "other-turn" }).context).toBe("");
		expect(runEdit("PostToolUse", "changed", {}, 43).context).toBe("");
		const retry = (plan: string, mode?: string) =>
			runEdit("PostToolUse", "changed", {}, 42, plan, mode);
		const failedConfirmation = retry("confirmation-unavailable");
		expect(failedConfirmation).toEqual({ context: "", authorityRequests: 2 });
		expect(retry("confirmation-revoked", "ready")).toEqual({
			context: "",
			authorityRequests: 2,
			hostedRequests: [],
		});
		expect(summary()).toEqual(empty);
		const unavailableMirror = retry("free", "mirror-offline");
		expect(unavailableMirror.context).toMatch(/"status":"saved","pin":"[\w-]+"/);
		expect(unavailableMirror.hostedRequests).toEqual(["mirror"]);
		expect(unavailableMirror.authorityRequests).toBe(2);
		const hostedState = join(home, ".pharaoh", "fixture-handoff-hosted.json");
		expect(existsSync(hostedState)).toBe(false);
		const { pin } = JSON.parse(unavailableMirror.context);
		const resumePin = `${resume} ${pin}`;
		const openPin = () => JSON.parse(prompt(receiver, resumePin, "premium").context);
		expect(runEdit("PostToolUse", "changed").context).toBe("");
		expect(summary()).toEqual(localLock(1, pin));
		event({ ...edit, hook_event_name: "Interrupt" });
		if (delay) {
			const fresh = prompt("fresh-premium", resume, "premium", "ready");
			expect(fresh).toMatchObject({ authorityRequests: 3, hostedRequests: ["mirror"] });
			expect(JSON.parse(fresh.context)).toMatchObject({ ...recoveredTask, pin });
			return;
		}
		const replay = hosted();
		expect(replay.hostedRequests).toEqual(["mirror", "count"]);
		const locked = (count: number) => ({
			...localLock(count, pin),
			sources: { local: 1, hosted: count, overlap: 1 },
		});
		expect(JSON.parse(replay.context)).toEqual(locked(1));
		const readHosted = (): Record<string, { taskIds: string[] }> =>
			JSON.parse(readFileSync(hostedState, "utf8"));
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
		enableSibling();
		if (access) {
			for (const plan of ["free", "expired-trial", "trial", "premium"]) {
				const canOpen = plan === "premium" || plan === "trial";
				const remote = atSibling(resume, "ready", plan);
				expect(JSON.parse(remote.context)).toEqual({
					status: canOpen ? "missing" : "locked",
					count: 1,
					sources: { local: 0, hosted: 1, overlap: 0 },
					message: canOpen
						? "Send Pharaoh handoff resume in the original checkout where you saved the task."
						: "With Pro or an active trial, send Pharaoh handoff resume in the original checkout where you saved the task.",
				});
			}
		}
		const checkpoint = (task: string, nextAction: string) =>
			`Pharaoh handoff checkpoint\n${JSON.stringify({ task, nextAction, selector: "target.ts:target" })}`;
		const siblingTask = checkpoint("Fix a made-up sibling objective.", "Run its example.");
		const siblingSaved = JSON.parse(atSibling(siblingTask, "mirror-offline").context);
		expect(siblingSaved).toMatchObject({ status: "saved", taskId: expect.any(String) });
		expect(JSON.parse(atSibling("Pharaoh handoff off").context)).toEqual({ status: "disabled" });
		const afterOff = hosted();
		expect(afterOff.hostedRequests).toEqual(["mirror", "count"]);
		expect(JSON.parse(afterOff.context)).toMatchObject(localLock(1, pin));
		const hostedIds = Object.values(readHosted()).flatMap((manifest) => manifest.taskIds);
		expect(hostedIds).not.toContain(siblingSaved.taskId);

		if (access) {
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
			const catalog = join(memoryClientRoot(home), "handoff-v1");
			const key = readdirSync(catalog).find((name) => name.endsWith(".key"));
			if (!key) throw new Error("Expected a synthetic Handoff checkpoint key");
			chmodSync(join(catalog, key), 0o644);
			try {
				expect(openPin()).toEqual({ status: "invalidated" });
			} finally {
				chmodSync(join(catalog, key), 0o600);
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
		// After the refusal cases, the original task must still open intact.
		if (access) return;
		const done = prompt(receiver, `Pharaoh handoff done ${opened.pin}`, "free", "mirror-offline");
		expect(JSON.parse(done.context).status).toBe("retired");
		expect(openPin()).toMatchObject({ status: "retired", count: 0 });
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
		// A replay can receive a new grant epoch for the same native turn. Its durable origin stays retired.
		event({ ...edit, hook_event_name: "UserPromptSubmit", prompt: objective });
		runEdit("PreToolUse", "replayed-turn");
		write(3);
		expect(runEdit("PostToolUse", "replayed-turn").context).toBe("");
		expect(summary()).toEqual(empty);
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
		const mixedContext = prompt(receiver, resume, "premium").context;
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
		prompt(sender, "We need to add a made-up follow-up check.");
		const beforeOff = { turn_id: `turn-${turn}` };
		runEdit("PreToolUse", "before-off", beforeOff);
		write(5);
		const staleDrafts = files("handoff-turn-").map((name) => ({
			name,
			bytes: readFileSync(join(root, name)),
		}));
		expect(staleDrafts).toHaveLength(1);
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
				expect(admission.authorityRequests).toBe(1);
				expect(admission.context).not.toContain(objective);
			} else
				expect(JSON.parse(admission.context)).toMatchObject({ status: "opened", pin: revision });
			const nativeTurn = { session_id: continuing, turn_id: `turn-${turn}` };
			const previous = revision;
			for (let editNumber = 0; editNumber < 2; editNumber++) {
				const call = `continued-edit-${++value}`;
				const pre = runEdit("PreToolUse", call, nativeTurn, 42, "free", "ready");
				expect(pre).toMatchObject({ authorityRequests: 1, hostedRequests: [] });
				write(value);
				const post = runEdit("PostToolUse", call, nativeTurn, 42, "free", "ready");
				expect(post.context).toMatch(/"status":"saved"/);
				expect(post).toMatchObject({ authorityRequests: 2, hostedRequests: ["mirror"] });
				const next = JSON.parse(post.context).pin;
				expect(next).not.toBe(revision);
				revision = next;
			}
			event({ ...nativeTurn, hook_event_name: "Interrupt" });
			for (const pin of [previous, revision]) {
				const readback = prompt("fixture-pin-reader", `${resume} ${pin}`, "premium");
				const recovered = JSON.parse(readback.context);
				expect(recovered).toMatchObject({
					status: "opened",
					pin,
					taskId: authored.taskId,
					task: objective,
					nextActionSource: "authored",
					nextAction: "Run the focused test.",
					observedChanges: pin === authored.pin ? authored.observedChanges : changes,
				});
				expect(recovered.evidence.changedFunctions.includes("target.ts:target")).toBe(
					pin === previous,
				);
			}
		}
	},
	40_000,
);
