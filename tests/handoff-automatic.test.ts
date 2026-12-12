import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import {
	isHandoffContinuation,
	pendingHandoffTurn,
	screenHandoffPrompt,
} from "../runtime/handoff-pending.mjs";
import { syncLocalWorktreeHooks } from "../runtime/runtime-hooks.mjs";
import { configureClients } from "../src/client-install.js";
import { handoffHookFixture } from "./fixtures/memory-runtime.js";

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

it("seals independent session drafts and refuses expired receipts", () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-drafts-")));
	const clock = vi.spyOn(Date, "now");
	const now = Date.now();
	clock.mockReturnValue(now);
	try {
		const first = startDraft(home, `ab${"1".repeat(62)}`, now + 5_000);
		const second = startDraft(home, `ab${"2".repeat(62)}`, now + 300_000);
		const one = { task: "Fix the made-up first session task." };
		const two = { task: "Add the made-up second session task." };
		first.start(one, undefined);
		second.start(two, undefined);
		const drafts = readdirSync(memoryClientRoot(home)).filter((name) =>
			name.startsWith("handoff-turn-"),
		);
		const retained = drafts
			.map((name) => readFileSync(join(memoryClientRoot(home), name), "utf8"))
			.join("\n");
		expect(retained).not.toContain(one.task);
		expect(retained).not.toContain(two.task);
		expect(first.read()?.authored).toEqual(one);
		expect(second.read()?.authored).toEqual(two);
		const before = [["target.ts", "a".repeat(64)]];
		const after = [["target.ts", "b".repeat(64)]];
		const changedAgain = [["target.ts", "c".repeat(64)]];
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
	} finally {
		clock.mockRestore();
		rmSync(home, { force: true, recursive: true });
	}
});

it("advances a boundary while another session writes and fences all prior receipts", () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-boundary-")));
	try {
		const expires = Date.now() + 300_000;
		const other = startDraft(home, "a".repeat(64), expires);
		const turn = startDraft(home, "b".repeat(64), expires);
		const prior = { taskId: "fixture", pin: "before" };
		const next = { ...prior, pin: "after" };
		const before = [["target.ts", "a".repeat(64)]];
		const after = [["target.ts", "b".repeat(64)]];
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
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it.each([
	"saved",
	"unchanged files",
])("accepts edit 25 after 24 completed calls (%s), without admitting replays", (mode) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-calls-")));
	try {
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
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it("keeps an adjacent requested check without inferring an action from background text", () => {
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
});

it("keeps a short authored objective and an explicitly labeled next action", () => {
	expect(
		screenHandoffPrompt("Fix the target.\n\nSome background.\nNext action: Run the focused test."),
	).toEqual({ task: "Fix the target.", nextAction: "Run the focused test." });
	for (const [prompt, task] of [
		["Can you fix the stale return value?", "Can you fix the stale return value?"],
		["We need to add coverage for the save path.", "We need to add coverage for the save path."],
		[
			"# Save flow\nThe checkout fixture is ready.\nCould you add a focused regression?",
			"Could you add a focused regression?",
		],
		[
			"The checkout fixture is ready. Can you fix the stale return value?",
			"Can you fix the stale return value?",
		],
	])
		expect(screenHandoffPrompt(prompt), prompt).toEqual({ task });
	for (const prompt of [
		"/compact",
		"Do not use project memory.",
		"Fix this in a read-only pass.",
		"Fix the password check using made-up values.",
		"Change it to `return 2`.",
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

it.skipIf(process.platform === "win32").each([0, 2_300])(
	"recovers an automatic Codex save after interruption with %i ms per access check",
	(delay) => {
		const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-auto-")));
		try {
			const { run } = handoffHookFixture(home);
			const cwd = join(home, "checkout");
			const launcher = join(home, ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs");
			mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
			writeFileSync(launcher, "// Synthetic fixture launch identity.\n", { mode: 0o700 });
			const options = { home, env: {} };
			expect(
				configureClients(
					[{ client: "codex", path: join(home, ".codex", "config.toml") }],
					{ command: process.execPath, args: [launcher] },
					options,
				)[0].status,
			).toBe("configured");
			syncLocalWorktreeHooks("codex", launcher, { ...options, viaLauncher: true });
			// The existing trusted registrations can save before an upgrade adds compaction hooks.
			const hookSettings = join(home, ".codex", "hooks.json");
			const settings = JSON.parse(readFileSync(hookSettings, "utf8"));
			delete settings.hooks.PreCompact;
			delete settings.hooks.PostCompact;
			writeFileSync(hookSettings, JSON.stringify(settings));
			writeFileSync(
				join(home, ".pharaoh", "credentials.json"),
				JSON.stringify({
					access_token: "fixture-access",
					refresh_token: "fixture-refresh",
					expires_at: new Date(Date.now() + 60_000).toISOString(),
					sse_url: "https://mcp.pharaoh.so/sse",
				}),
				{ mode: 0o600 },
			);
			mkdirSync(cwd);
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
			const write = (body: string) => writeFileSync(join(cwd, "target.ts"), body);
			git("init", "-q", "-b", "main");
			git("remote", "add", "origin", "https://github.com/example/handoff-fixture.git");
			git("config", "user.email", "made-up@example.invalid");
			git("config", "user.name", "Made-up Fixture");
			write("export function target() { return 1; }\n");
			git("add", "target.ts");
			git("commit", "-m", "Start fixture");
			git("commit", "--allow-empty", "-m", "Keep a local-only commit");
			const captureHead = git("rev-parse", "HEAD");
			const event = (input: object, plan = "free", actor = 42, hostedMode?: string) => {
				// Delay the denied and accepted saves and recovery. Keep the local probes fast.
				const authorityDelay = hostedMode ? delay : 0;
				const args = { client: "codex", launcher, plan, actor, hostedMode, authorityDelay };
				return run({ ...args, input: { cwd, ...input } });
			};
			let turn = 0;
			const sender = "sender-ordinary";
			const receiver = "receiver-fresh";
			function prompt(session: string, text: string, plan?: string, mode?: string, path = cwd) {
				const turn_id = `turn-${++turn}`;
				const input = { session_id: session, turn_id, prompt: text, cwd: path };
				return event({ ...input, hook_event_name: "UserPromptSubmit" }, plan, 42, mode);
			}
			const sibling = join(home, "sibling");
			git("worktree", "add", "-q", "--detach", sibling);
			execFileSync("git", ["switch", "-qc", "sibling-branch"], { cwd: sibling });
			const atSibling = (text: string, mode = "ready") =>
				prompt("sibling-session", text, "free", mode, sibling);
			const enableSibling = () => {
				expect(atSibling("Pharaoh handoff setup").context).toContain("handoff consent");
				expect(JSON.parse(atSibling("Pharaoh handoff consent").context)).toEqual({
					status: "enabled",
				});
			};
			const resume = "Pharaoh handoff resume";
			const summary = () => JSON.parse(prompt(receiver, resume).context);
			const hosted = (mode = "ready") => prompt(receiver, resume, "trial", mode);
			const notice = event({ hook_event_name: "SessionStart", session_id: sender });
			expect(notice).toMatchObject({
				authorityRequests: 0,
				systemMessage: expect.stringContaining("Pharaoh handoff setup"),
			});
			expect(notice.systemMessage).toContain("Pharaoh handoff resume");
			prompt(sender, "Pharaoh handoff setup");
			expect(prompt(sender, "Pharaoh handoff consent").context).toBe('{"status":"enabled"}');
			const objective = "Can you fix the target function's return value?";
			const excludedDetail = "Fixture background that must stay out of the checkpoint.";
			const start = prompt(sender, `## Task\n\n${excludedDetail}\n${objective}`);
			expect(start.authorityRequests).toBe(1);
			expect(start.context).not.toContain(objective);
			const edit = {
				session_id: sender,
				turn_id: `turn-${turn}`,
				tool_name: "apply_patch",
				tool_input: {
					command:
						"*** Begin Patch\n*** Update File: target.ts\n@@\n+fixture patch text\n*** End Patch",
				},
			};
			const success = "Success. Updated the following files:\nM target.ts";
			function runEdit(
				hook_event_name: string,
				tool_use_id: string,
				overrides = {},
				actor = 42,
				plan = "free",
				hostedMode?: string,
			) {
				const input = { ...edit, hook_event_name, tool_use_id };
				const response =
					hook_event_name === "PostToolUse"
						? { tool_response: `${success}\nfixture output detail` }
						: {};
				return event({ ...input, ...response, ...overrides }, plan, actor, hostedMode);
			}
			expect(summary()).toEqual({ status: "missing", count: 0 });
			expect(runEdit("PostToolUse", "unmatched").context).toBe("");
			runEdit("PreToolUse", "noop");
			expect(runEdit("PostToolUse", "noop").context).toBe("");
			expect(summary()).toEqual({ status: "missing", count: 0 });
			expect(runEdit("PreToolUse", "changed").authorityRequests).toBe(1);
			write("export function target() { return 2; }\n");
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
			expect(summary()).toEqual({ status: "missing", count: 0 });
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
			expect(summary()).toEqual({ status: "locked", count: 1, pin });
			event({ ...edit, hook_event_name: "Interrupt" });
			if (delay) {
				const fresh = prompt("fresh-premium", resume, "premium", "ready");
				expect(fresh).toMatchObject({ authorityRequests: 3, hostedRequests: ["mirror"] });
				expect(JSON.parse(fresh.context)).toMatchObject({
					status: "opened",
					pin,
					task: objective,
					observedChanges: [{ path: "target.ts", change: "modified" }],
				});
				return;
			}
			const replay = hosted();
			expect(replay.hostedRequests).toEqual(["mirror", "count"]);
			const locked = (count: number) => ({
				status: "locked",
				count,
				pin,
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
			const checkpoint = (task: string, nextAction: string) =>
				`Pharaoh handoff checkpoint\n${JSON.stringify({ task, nextAction, selector: "target.ts:target" })}`;
			const siblingTask = checkpoint("Fix a made-up sibling objective.", "Run its example.");
			const siblingSaved = JSON.parse(atSibling(siblingTask, "mirror-offline").context);
			expect(siblingSaved).toMatchObject({ status: "saved", taskId: expect.any(String) });
			expect(JSON.parse(atSibling("Pharaoh handoff off").context)).toEqual({ status: "disabled" });
			const afterOff = hosted();
			expect(afterOff.hostedRequests).toEqual(["mirror", "count"]);
			expect(JSON.parse(afterOff.context)).toMatchObject({ status: "locked", count: 1, pin });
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
						context: '{"status":"unavailable"}',
						authorityRequests: 0,
						hostedRequests: [],
					});
				}
			}
			rmSync(preferenceFile);
			for (const revision of [pin, "x".repeat(32)]) {
				const read = (plan: string) =>
					JSON.parse(prompt(receiver, `${resume} ${revision}`, plan).context);
				for (const plan of ["authority-unavailable", "revoked"])
					expect(read(plan)).toEqual({ status: "unavailable" });
				expect(read("access-revoked")).toEqual({ status: "revoked" });
			}
			for (const hostedMode of [undefined, "ready"]) {
				const deniedDuringResume = prompt(receiver, resumePin, "confirmation-revoked", hostedMode);
				expect(deniedDuringResume.authorityRequests).toBe(2);
				expect(JSON.parse(deniedDuringResume.context)).toEqual({ status: "revoked" });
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
			const context = prompt(receiver, resume, "premium").context;
			const opened = JSON.parse(context);
			expect(opened).toMatchObject({
				status: "opened",
				pin,
				task: objective,
				nextActionSource: "inferred",
				nextAction: "Review the saved changes and affected callers before making another edit.",
				observedChanges: [{ path: "target.ts", change: "modified" }],
				baseline: { head: captureHead, branch: "main", capturedAt: expect.any(String) },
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
			const done = prompt(receiver, `Pharaoh handoff done ${opened.pin}`, "free", "mirror-offline");
			expect(JSON.parse(done.context).status).toBe("retired");
			expect(openPin()).toMatchObject({ status: "retired", count: 0 });
			const staleHosted = hosted("mirror-offline");
			expect(staleHosted.hostedRequests).toEqual(["mirror", "count"]);
			expect(staleHosted.hostedCount).toBe(1);
			expect(JSON.parse(staleHosted.context)).toEqual({ status: "missing", count: 0 });
			const recoveredHosted = hosted();
			expect(JSON.parse(recoveredHosted.context)).toMatchObject({
				status: "missing",
				count: 0,
				sources: { local: 0, hosted: 0, overlap: 0 },
			});
			expect(Object.values(readHosted())).toEqual([{ sequence: 3, taskIds: [] }]);
			expect(runEdit("PostToolUse", "changed").context).toBe("");
			expect(summary()).toEqual({ status: "missing", count: 0 });
			// A replay can receive a new grant epoch for the same native turn. Its durable origin stays retired.
			event({ ...edit, hook_event_name: "UserPromptSubmit", prompt: objective });
			runEdit("PreToolUse", "replayed-turn");
			write("export function target() { return 3; }\n");
			expect(runEdit("PostToolUse", "replayed-turn").context).toBe("");
			expect(summary()).toEqual({ status: "missing", count: 0 });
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
			write("export function target() { return 4; }\n");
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
			write("export function target() { return 5; }\n");
			const second = JSON.parse(runEdit("PostToolUse", "second-goal", otherTurn).context);
			expect(second.status).toBe("saved");
			expect(summary()).toEqual({ status: "locked", count: 2, pin: second.pin });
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
			write("export function target() { return 6; }\n");
			expect(runEdit("PostToolUse", "delayed-second", otherTurn).context).toBe("");
			expect(summary()).toEqual({ status: "locked", count: 1, pin: authored.pin });
			prompt(sender, "We need to add a made-up follow-up check.");
			const beforeOff = { turn_id: `turn-${turn}` };
			runEdit("PreToolUse", "before-off", beforeOff);
			write("export function target() { return 5; }\n");
			const pendingDir = memoryClientRoot(home);
			const staleDrafts = readdirSync(pendingDir)
				.filter((name) => name.startsWith("handoff-turn-"))
				.map((name) => ({ name, bytes: readFileSync(join(pendingDir, name)) }));
			expect(staleDrafts).toHaveLength(1);
			expect(prompt(receiver, "Pharaoh handoff off").context).toBe('{"status":"disabled"}');
			expect(
				readdirSync(memoryClientRoot(home)).filter((name) => name.startsWith("handoff-turn-")),
			).toEqual([]);
			prompt(receiver, "Pharaoh handoff setup");
			expect(prompt(receiver, "Pharaoh handoff consent").context).toBe('{"status":"enabled"}');
			// A retained draft from before opt-out must stay invalid after fresh consent.
			for (const { name, bytes } of staleDrafts)
				writeFileSync(join(pendingDir, name), bytes, { mode: 0o600 });
			expect(runEdit("PostToolUse", "before-off", beforeOff).context).toBe("");
			expect(summary()).toMatchObject({ status: "locked", count: 1 });
			enableSibling();
			const siblingReplay = atSibling(resume);
			// A sibling's successful mirror cannot reconcile this checkout's pending retirement.
			const siblingSummary = { status: "locked", count: 1, pin: siblingSaved.pin };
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
					write(`export function target() { return ${value}; }\n`);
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
						observedChanges:
							pin === authored.pin
								? authored.observedChanges
								: [{ path: "target.ts", change: "modified" }],
					});
					expect(recovered.evidence.changedFunctions.includes("target.ts:target")).toBe(
						pin === previous,
					);
				}
			}
			console.log(
				JSON.stringify({
					fixture: "made-up",
					trigger: "ordinary-prompt+verified-edit",
					interrupted: true,
					pin,
					capturedHead: opened.baseline.head,
					freeCount: 1,
					task: opened.task,
					observedChanges: opened.observedChanges,
					nextActionSource: opened.nextActionSource,
				}),
			);
		} finally {
			rmSync(home, { force: true, recursive: true });
		}
	},
	40_000,
);
