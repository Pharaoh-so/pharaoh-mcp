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

it("seals independent session drafts and refuses expired receipts", () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-drafts-")));
	const scope = {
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
	const clock = vi.spyOn(Date, "now");
	const now = Date.now();
	clock.mockReturnValue(now);
	try {
		const draft = (sessionRef: string, expiresAt: number) =>
			pendingHandoffTurn({
				home,
				scope,
				sessionRef,
				epoch: "fixture-epoch",
				nativeTurn: "fixture-turn",
				expiresAt,
				current: () => true,
			});
		const first = draft(`ab${"1".repeat(62)}`, now + 5_000);
		const second = draft(`ab${"2".repeat(62)}`, now + 60_000);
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
		expect(first.promote("call", undefined, after, () => ({ status: "busy" }))).toEqual({
			status: "busy",
		});
		expect(
			first.verify("call", undefined, after, { gaps: ["transcript-unavailable"] }),
		).toMatchObject({
			after,
			transcript,
		});
		expect(first.verify("call", undefined, changedAgain)).toBe(false);
		const neverSave = vi.fn();
		expect(first.promote("call", undefined, after, neverSave)).toBeUndefined();
		expect(neverSave).not.toHaveBeenCalled();
		clock.mockReturnValue(now + 5_001);
		expect(first.read()).toBeUndefined();
		expect(second.read()?.authored).toEqual(two);
	} finally {
		clock.mockRestore();
		rmSync(home, { force: true, recursive: true });
	}
});

it("keeps only a short authored objective and an explicitly labeled next action", () => {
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

it.skipIf(process.platform === "win32")(
	"creates the first Handoff from an ordinary Codex prompt and a matched successful edit before interruption",
	() => {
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
			function event(
				input: Record<string, unknown>,
				plan = "free",
				actor = 42,
				hostedMode?: string,
			) {
				return run({
					input: { cwd, ...input },
					launcher,
					plan,
					actor,
					hostedMode,
					client: "codex",
				});
			}
			let turn = 0;
			const sender = "sender-ordinary";
			const receiver = "receiver-fresh";
			function prompt(session_id: string, prompt: string, plan?: string, hostedMode?: string) {
				return event(
					{ hook_event_name: "UserPromptSubmit", session_id, turn_id: `turn-${++turn}`, prompt },
					plan,
					42,
					hostedMode,
				);
			}
			const sibling = join(home, "sibling");
			git("worktree", "add", "-q", "--detach", sibling);
			execFileSync("git", ["switch", "-qc", "sibling-branch"], { cwd: sibling });
			const atSibling = (prompt: string, mode = "ready") =>
				event(
					{
						hook_event_name: "UserPromptSubmit",
						session_id: "sibling-session",
						turn_id: `turn-${++turn}`,
						prompt,
						cwd: sibling,
					},
					"free",
					42,
					mode,
				);
			const summary = () => JSON.parse(prompt(receiver, "Pharaoh handoff resume").context);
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
			const runEdit = (
				hook_event_name: string,
				tool_use_id: string,
				overrides = {},
				actor = 42,
				plan = "free",
				hostedMode?: string,
			) =>
				event(
					{
						...edit,
						hook_event_name,
						tool_use_id,
						...(hook_event_name === "PostToolUse" && {
							tool_response:
								"Success. Updated the following files:\nM target.ts\nfixture output detail",
						}),
						...overrides,
					},
					plan,
					actor,
					hostedMode,
				);
			expect(summary()).toEqual({ status: "missing", count: 0 });
			expect(runEdit("PostToolUse", "unmatched").context).toBe("");
			runEdit("PreToolUse", "noop");
			expect(runEdit("PostToolUse", "noop").context).toBe("");
			expect(summary()).toEqual({ status: "missing", count: 0 });
			expect(runEdit("PreToolUse", "changed").authorityRequests).toBe(1);
			write("export function target() { return 2; }\n");
			expect(runEdit("PostToolUse", "changed", { turn_id: "other-turn" }).context).toBe("");
			expect(runEdit("PostToolUse", "changed", {}, 43).context).toBe("");
			const failedConfirmation = runEdit(
				"PostToolUse",
				"changed",
				{},
				42,
				"confirmation-unavailable",
			);
			expect(failedConfirmation).toEqual({ context: "", authorityRequests: 2 });
			expect(runEdit("PostToolUse", "changed", {}, 42, "confirmation-revoked", "ready")).toEqual({
				context: "",
				authorityRequests: 2,
				hostedRequests: [],
			});
			expect(summary()).toEqual({ status: "missing", count: 0 });
			const unavailableMirror = runEdit("PostToolUse", "changed", {}, 42, "free", "mirror-offline");
			expect(unavailableMirror.context).toMatch(/"status":"saved","pin":"[\w-]+"/);
			expect(unavailableMirror.hostedRequests).toEqual(["mirror"]);
			expect(unavailableMirror.authorityRequests).toBe(2);
			const hostedState = join(home, ".pharaoh", "fixture-handoff-hosted.json");
			expect(existsSync(hostedState)).toBe(false);
			const { pin } = JSON.parse(unavailableMirror.context);
			expect(runEdit("PostToolUse", "changed").context).toBe("");
			expect(summary()).toEqual({ status: "locked", count: 1, pin });
			event({ ...edit, hook_event_name: "Interrupt" });
			const replay = prompt(receiver, "Pharaoh handoff resume", "trial", "ready");
			expect(replay.hostedRequests).toEqual(["mirror", "count"]);
			const trial = JSON.parse(replay.context);
			expect(trial).toEqual({
				status: "locked",
				count: 1,
				pin,
				sources: { local: 1, hosted: 1, overlap: 1 },
			});
			const recorded = JSON.parse(readFileSync(hostedState, "utf8"));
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
			const combined = prompt(receiver, "Pharaoh handoff resume", "trial", "ready");
			expect(combined.hostedRequests).toContain("count");
			expect(JSON.parse(combined.context)).toEqual({
				status: "locked",
				count: 2,
				pin,
				sources: { local: 1, hosted: 2, overlap: 1 },
			});
			writeFileSync(hostedState, JSON.stringify(recorded));
			expect(atSibling("Pharaoh handoff setup").context).toContain("handoff consent");
			expect(JSON.parse(atSibling("Pharaoh handoff consent").context)).toEqual({
				status: "enabled",
			});
			const siblingTask = {
				task: "Fix a made-up sibling objective.",
				nextAction: "Run its example.",
				selector: "target.ts:target",
			};
			const siblingSaved = JSON.parse(
				atSibling(`Pharaoh handoff checkpoint\n${JSON.stringify(siblingTask)}`, "mirror-offline")
					.context,
			);
			expect(siblingSaved).toMatchObject({ status: "saved", taskId: expect.any(String) });
			expect(JSON.parse(atSibling("Pharaoh handoff off").context)).toEqual({ status: "disabled" });
			const afterOff = prompt(receiver, "Pharaoh handoff resume", "trial", "ready");
			expect(afterOff.hostedRequests).toEqual(["mirror", "count"]);
			expect(JSON.parse(afterOff.context)).toMatchObject({ status: "locked", count: 1, pin });
			expect(
				Object.values(JSON.parse(readFileSync(hostedState, "utf8"))).flatMap(
					(manifest) => (manifest as { taskIds: string[] }).taskIds,
				),
			).not.toContain(siblingSaved.taskId);

			const preferenceFile = join(memoryClientRoot(home), "hook-preferences-v1.json");
			for (const preference of [{ memory: false }, { capture: false }]) {
				writeFileSync(
					preferenceFile,
					JSON.stringify({ version: 1, clients: { codex: preference } }),
					{ mode: 0o600 },
				);
				const checkpoint = {
					task: "Made-up disabled update.",
					nextAction: "Check the fixture.",
					selector: "target.ts:target",
				};
				for (const command of [
					`Pharaoh handoff checkpoint\n${JSON.stringify(checkpoint)}`,
					`Pharaoh handoff done ${pin}`,
					"Pharaoh handoff resume",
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
				const command = `Pharaoh handoff resume ${revision}`;
				for (const plan of ["authority-unavailable", "revoked"])
					expect(JSON.parse(prompt(receiver, command, plan).context)).toEqual({
						status: "unavailable",
					});
				expect(JSON.parse(prompt(receiver, command, "access-revoked").context)).toEqual({
					status: "revoked",
				});
			}
			for (const hostedMode of [undefined, "ready"]) {
				const deniedDuringResume = prompt(
					receiver,
					`Pharaoh handoff resume ${pin}`,
					"confirmation-revoked",
					hostedMode,
				);
				expect(deniedDuringResume.authorityRequests).toBe(2);
				expect(JSON.parse(deniedDuringResume.context)).toEqual({ status: "revoked" });
				if (hostedMode) expect(deniedDuringResume.hostedRequests).toEqual([]);
			}
			const catalog = join(memoryClientRoot(home), "handoff-v1");
			const key = readdirSync(catalog).find((name) => name.endsWith(".key"));
			if (!key) throw new Error("Expected a synthetic Handoff checkpoint key");
			chmodSync(join(catalog, key), 0o644);
			try {
				expect(
					JSON.parse(prompt(receiver, `Pharaoh handoff resume ${pin}`, "premium").context),
				).toEqual({ status: "invalidated" });
			} finally {
				chmodSync(join(catalog, key), 0o600);
			}
			const context = prompt(receiver, "Pharaoh handoff resume", "premium").context;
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
			expect(
				JSON.parse(
					prompt(receiver, `Pharaoh handoff done ${opened.pin}`, "free", "mirror-offline").context,
				).status,
			).toBe("retired");
			expect(
				JSON.parse(prompt(receiver, `Pharaoh handoff resume ${pin}`, "premium").context),
			).toMatchObject({ status: "retired", count: 0 });
			const staleHosted = prompt(receiver, "Pharaoh handoff resume", "trial", "mirror-offline");
			expect(staleHosted.hostedRequests).toEqual(["mirror", "count"]);
			expect(staleHosted.hostedCount).toBe(1);
			expect(JSON.parse(staleHosted.context)).toEqual({ status: "missing", count: 0 });
			const recoveredHosted = prompt(receiver, "Pharaoh handoff resume", "trial", "ready");
			expect(JSON.parse(recoveredHosted.context)).toMatchObject({
				status: "missing",
				count: 0,
				sources: { local: 0, hosted: 0, overlap: 0 },
			});
			expect(Object.values(JSON.parse(readFileSync(hostedState, "utf8")))).toEqual([
				{ sequence: 3, taskIds: [] },
			]);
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
			const saved = runEdit(
				"PostToolUse",
				"new-turn",
				{
					...nextTurn,
					tool_response: [
						"Success. Updated the following files:",
						"M target.ts",
						...routes.map((path) => `A ${path}`),
						`A ${outside}`,
					].join("\n"),
				},
				42,
				"free",
				"ready",
			);
			expect(JSON.parse(saved.context).status).toBe("saved");
			const mixedContext = prompt(receiver, "Pharaoh handoff resume", "premium").context;
			const authored = JSON.parse(mixedContext);
			expect(Object.values(JSON.parse(readFileSync(hostedState, "utf8")))).toEqual([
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
			expect(atSibling("Pharaoh handoff setup").context).toContain("handoff consent");
			expect(JSON.parse(atSibling("Pharaoh handoff consent").context)).toEqual({
				status: "enabled",
			});
			const siblingReplay = atSibling("Pharaoh handoff resume");
			// A sibling's successful mirror cannot reconcile this checkout's pending retirement.
			expect(JSON.parse(siblingReplay.context)).toEqual({
				status: "locked",
				count: 1,
				pin: siblingSaved.pin,
			});
			const multiCheckout = prompt(receiver, "Pharaoh handoff resume", "trial", "ready");
			expect(JSON.parse(multiCheckout.context)).toMatchObject({
				status: "locked",
				count: 2,
				sources: { local: 1, hosted: 2, overlap: 1 },
			});
			const continuing = "fixture-continuing-writer";
			let revision = authored.pin;
			let value = 10;
			for (const command of ["Pharaoh handoff resume", "Please continue"]) {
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
					const readback = prompt("fixture-pin-reader", `Pharaoh handoff resume ${pin}`, "premium");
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
