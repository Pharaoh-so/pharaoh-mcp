import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assert, expect, it, vi } from "vitest";
import {
	encodePortableBrief,
	newPortableSalt,
	type PortableBrief,
	savedWorkState,
} from "../project-memory/handoff-portable.mjs";
import {
	activeHandoffTask,
	describeHandoff,
	importHandoff,
	openHandoff,
} from "../project-memory/handoff-store.mjs";
import { writeHookPreferences } from "../project-memory/preferences.mjs";
import { handoffMoveConsent, runHandoff } from "../runtime/handoff.mjs";
import { syncLocalWorktreeHooks } from "../runtime/runtime-hooks.mjs";
import { configureClients } from "../src/client-install.js";
import { captureHandoffEvidence, type HandoffEvidence } from "../src/local/handoff-evidence.js";
import { resolveLocalCheckout } from "../src/local/scope.js";
import { handoffHookFixture } from "./fixtures/memory-runtime.js";

const authority = {
	actor: 42,
	tenantId: "fixture-tenant",
	installationId: 3,
	githubRepoId: 7,
	repoAccessEpoch: 1,
	canOpen: true,
} satisfies Parameters<typeof handoffMoveConsent>[0]["authority"];
const origin = "https://mcp.pharaoh.so";
const registration = {
	client: "codex",
	origin,
	scope: { kind: "global" },
	authority,
	branch: "main",
} as const;

function reviewedImport(
	repo: string,
	baseline: HandoffEvidence,
	localEdits: PortableBrief["localEdits"],
) {
	if (!baseline.head) throw new Error("Expected a full fixture commit");
	const brief: PortableBrief = {
		version: 1,
		salt: newPortableSalt(),
		repo,
		githubRepoId: authority.githubRepoId,
		branch: "main",
		head: baseline.head,
		localEdits,
		objective: "Finish the made-up color fixture",
		reason: "The edited sample uses amber",
		blocker: "Await the made-up swatch",
		nextAction: "Inspect the amber sample",
		refs: ["target.ts"],
	};
	return {
		brief,
		baseline,
		digest: createHash("sha256").update(encodePortableBrief(brief)).digest("hex"),
		expiresAt: Date.now() + 3_600_000,
	};
}

it("checks consent generation, preferences and the live checkout through native protection", async () => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-import-guard-")));
	try {
		const checkout = {
			root: home,
			repoSlug: "fixture/project",
			worktreeId: "made-up-checkout",
			device: "1",
			inode: "2",
		};
		const move = { ...registration, home, entry: "fixture-launcher", checkout };
		const baseline = {
			head: "a".repeat(40),
			branch: "main",
			worktreeId: checkout.worktreeId,
			version: 1 as const,
			dirty: [],
			gaps: [],
			capturedAt: Date.now(),
		};
		let identity = { ...baseline };
		const binding = { client: registration.client, sessionRef: "c".repeat(64) };
		const protect = vi.fn(() => true);
		const verifySource = vi.fn(() => false);
		const gaps = ["caller-analysis-unavailable"] as const;
		const options = {
			...move,
			binding,
			current: () => true,
			protect,
			credentials: {
				access_token: "fixture-access",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				sse_url: origin,
			},
			deadline: performance.now() + 15_000,
			turnRef: "fixture-turn",
			nativeTurn: "fixture-turn",
			epoch: "fixture-epoch",
			expiresAt: Date.now() + 60_000,
			analysis: {
				captureHandoffEvidence: async () => ({ ...identity, worktreeId: "switched-checkout" }),
				handoffAuthority: async () => authority,
				readHandoffCheckout: () => identity,
				verifyHandoffSourceTree: verifySource,
				resumeHandoffEvidence: async (
					_checkout,
					_analyzer,
					_baseline,
					_selector,
					_signal,
					confirm,
				) => {
					assert.isDefined(confirm);
					await confirm();
					return {
						head: identity.head,
						baselineHead: baseline.head,
						capturedAt: baseline.capturedAt,
						changedFunctions: [],
						removedFunctions: [],
						fileChanges: [],
						callers: [],
						gaps,
					};
				},
			},
		} satisfies Parameters<typeof runHandoff>[1];
		const prompt = async (command: string) => {
			const response = await runHandoff(
				{ hook_event_name: "UserPromptSubmit", prompt: `Pharaoh handoff ${command}` },
				options,
			);
			assert.isDefined(response, "Expected native output for the Handoff command");
			return response;
		};
		expect(handoffMoveConsent(move)).toBeUndefined();
		await prompt("setup");
		await prompt("consent");
		const grant = handoffMoveConsent(move);
		assert.isDefined(grant);
		expect(grant.current()).toBe(true);
		expect(handoffMoveConsent({ ...move, authority: { ...authority, actor: 43 } })).toBeUndefined();
		const action = vi.fn(() => 42);
		writeHookPreferences({ codex: { capture: false } }, home);
		expect(grant.current()).toBe(false);
		grant.withConsent(action);
		expect(action).not.toHaveBeenCalled();
		expect(handoffMoveConsent({ ...move, client: "claude-code" })?.current()).toBe(true);
		writeHookPreferences({}, home);
		expect(grant.withConsent(action)).toBe(42);
		grant.withConsent(() => grant.withConsent(action));
		expect(action).toHaveBeenCalledTimes(1);
		const input = reviewedImport(checkout.repoSlug, baseline, "unknown");
		const saved = grant.withConsent(() => importHandoff(grant.taskScope, input, { home }));
		assert(saved?.status === "saved", "Expected a saved import under the active consent");
		const resume = `resume ${saved.pin}`;
		expect(await prompt(resume)).toBe('{"status":"unavailable"}');
		expect(verifySource).toHaveBeenCalledWith(
			checkout,
			undefined,
			baseline.head,
			expect.any(AbortSignal),
		);
		verifySource.mockReturnValue(true);
		identity = { ...baseline, head: "d".repeat(40) };
		expect(await prompt(resume)).toBe('{"status":"unavailable"}');
		identity = { ...baseline };
		protect.mockReturnValueOnce(false);
		expect(await prompt(resume)).toBe('{"status":"unavailable"}');
		for (const change of [{ head: "e".repeat(40) }, { worktreeId: "other-worktree" }]) {
			identity = { ...baseline };
			protect.mockImplementationOnce(() => {
				identity = { ...baseline, ...change };
				return true;
			});
			expect(await prompt(resume)).toBe('{"status":"unavailable"}');
			expect(activeHandoffTask(grant.taskScope, binding.sessionRef, { home })).toBeUndefined();
		}
		identity = { ...baseline };
		expect(JSON.parse(await prompt(resume))).toMatchObject({
			status: "opened",
			commitComparison: "match",
			evidence: { gaps },
		});
		verifySource.mockReturnValue(false);
		identity = { ...baseline, head: "f".repeat(40) };
		expect(JSON.parse(await prompt(resume))).toMatchObject({
			status: "opened",
			commitComparison: "source-unverifiable",
			destinationHead: identity.head,
			evidence: { gaps },
		});
		const update = {
			task: "Review the fixture",
			nextAction: "Check its sample",
			selector: "target.ts:target",
		};
		expect(await prompt(`checkpoint ${saved.taskId}\n${JSON.stringify(update)}`)).toBe(
			'{"status":"unavailable"}',
		);
		expect(activeHandoffTask(grant.taskScope, binding.sessionRef, { home })?.pin).toBe(saved.pin);
		await prompt("off");
		await prompt("setup");
		await prompt("consent");
		expect(grant.current()).toBe(false);
		grant.withConsent(action);
		expect(action).toHaveBeenCalledTimes(1);
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

function nativeFixture(home: string) {
	const { analyzer, run } = handoffHookFixture(home);
	const cwd = join(home, "checkout");
	const launcher = join(home, ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs");
	mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
	writeFileSync(launcher, "// Synthetic fixture launch identity.\n", { mode: 0o700 });
	const launch = { command: process.execPath, args: [launcher] };
	const options = { home, env: {} };
	const configured = configureClients(
		[
			{ client: "codex", path: join(home, ".codex", "config.toml") },
			{ client: "claude-code", path: join(home, ".claude.json") },
		],
		launch,
		options,
	);
	expect(configured.map(({ status }) => status)).toEqual(["configured", "configured"]);
	const incumbent = join(home, "incumbent.sh");
	writeFileSync(incumbent, "#!/bin/sh\ncat\nexit 7\n", { mode: 0o700 });
	const claudeSettings = join(home, ".claude", "settings.json");
	mkdirSync(dirname(claudeSettings), { recursive: true, mode: 0o700 });
	writeFileSync(
		claudeSettings,
		JSON.stringify({ statusLine: { type: "command", command: incumbent } }),
	);
	for (const client of ["codex", "claude-code"] as const)
		syncLocalWorktreeHooks(client, launcher, { ...options, viaLauncher: true });
	const installedClaude = readFileSync(claudeSettings, "utf8");
	const installedClaudeSettings = JSON.parse(installedClaude);
	expect(installedClaudeSettings.statusLine.command).toContain("--handoff-quota");
	expect(installedClaudeSettings.hooks.SessionStart[0].hooks[0].command).toContain(
		"hook' 'local-worktree' 'claude-code",
	);
	const hooks = JSON.parse(readFileSync(join(home, ".codex", "hooks.json"), "utf8")).hooks;
	for (const name of ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "PostCompact"])
		expect(hooks[name]?.[0]?.hooks[0]?.command).toContain("hook' 'local-worktree' 'codex");
	expect(hooks.PostToolUse).toEqual([
		{
			matcher: "^apply_patch$",
			hooks: [
				expect.objectContaining({
					command: expect.stringContaining("hook' 'local-worktree' 'codex"),
				}),
			],
		},
	]);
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
	const write = (path: string, text: string) => writeFileSync(join(cwd, path), text);
	git("init", "-q", "-b", "main");
	git("remote", "add", "origin", "https://github.com/example/handoff-fixture.git");
	git("config", "user.email", "made-up@example.invalid");
	git("config", "user.name", "Made-up Fixture");
	write("target.ts", "export function target() { return 1; }\n");
	write("caller.ts", "export function seededCaller() { return 1; }\n");
	git("add", ".");
	git("commit", "-m", "Start fixture");
	const headA = git("rev-parse", "HEAD");
	let turn = 0;
	let repoAccessEpoch = 1;
	function event(
		input: Record<string, unknown>,
		plan = "free",
		actor = 42,
		client = "codex",
		quota = false,
	) {
		return run({
			input: { cwd, ...input },
			launcher,
			plan,
			actor,
			client,
			quota,
			repoAccessEpoch,
		});
	}
	function prompt(
		session_id: string,
		prompt: string,
		plan?: string,
		actor?: number,
		client?: string,
	) {
		const id = `turn-${++turn}`;
		return event(
			{ hook_event_name: "UserPromptSubmit", session_id, turn_id: id, prompt_id: id, prompt },
			plan,
			actor,
			client,
		);
	}
	return {
		analyzer,
		cwd,
		launcher,
		headA,
		git,
		write,
		prompt,
		event,
		claudeSettings,
		installedClaude,
		advanceAccessEpoch: () => {
			repoAccessEpoch++;
		},
		lastTurn: () => `turn-${turn}`,
	};
}

const nativeTest = it.skipIf(process.platform === "win32");

nativeTest(
	"delivers the reviewed import in both native clients and advances only its claimed task",
	async () => {
		const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-runtime-")));
		try {
			const { analyzer, cwd, launcher, headA, git, write, prompt, event, lastTurn } =
				nativeFixture(home);
			prompt("sender", "Pharaoh handoff setup");
			prompt("sender", "Pharaoh handoff consent");
			const local = resolveLocalCheckout(cwd, analyzer.reader);
			if (local.kind !== "checkout") throw new Error("Missing fixture checkout");
			const grant = handoffMoveConsent({
				...registration,
				home,
				entry: launcher,
				checkout: local.checkout,
			});
			assert.isDefined(grant);
			const source = join(home, "made-up-source");
			git("clone", "-q", cwd, source);
			git(
				"-C",
				source,
				"remote",
				"set-url",
				"origin",
				"https://github.com/example/handoff-fixture.git",
			);
			writeFileSync(join(source, "sample.json"), '{"color":"amber"}');
			const otherCheckout = resolveLocalCheckout(source, analyzer.reader);
			if (otherCheckout.kind !== "checkout") throw new Error("Missing fixture source");
			const capture = (checkout: typeof local.checkout) =>
				captureHandoffEvidence(checkout, analyzer, AbortSignal.timeout(3000));
			const sourceBaseline = await capture(otherCheckout.checkout);
			const baseline = await capture(local.checkout);
			expect(sourceBaseline.worktreeId).not.toBe(baseline.worktreeId);
			expect(sourceBaseline.head).toBe(headA);
			const state = savedWorkState(sourceBaseline);
			expect(state).toBe("none-observed-in-inspected-files");
			const input = reviewedImport(local.checkout.repoSlug, baseline, state);
			const moved = grant.withConsent(() => importHandoff(grant.taskScope, input, { home }));
			assert(moved?.status === "saved", "Expected a saved import under the active consent");
			const requested = JSON.parse(prompt("new-chat", "Pharaoh handoff resume", "premium").context);
			expect(requested).toMatchObject({ status: "pin_required", pin: moved.pin });
			expect(JSON.stringify(requested)).not.toContain(input.brief.reason);
			const task = {
				task: "Made-up task about a handler",
				nextAction: "Inspect the saved caller before editing",
				selector: "target.ts:target",
			};
			write("target.ts", "export function target() { return 2; }\n");
			const first = JSON.parse(
				prompt("sender", `Pharaoh handoff checkpoint\n${JSON.stringify(task)}`).context,
			);
			expect(first).toMatchObject({ status: "saved", pin: expect.any(String) });
			for (const client of ["codex", "claude-code"]) {
				const result = prompt(
					`new-${client}`,
					`Pharaoh handoff resume ${moved.pin}`,
					"premium",
					42,
					client,
				);
				const { salt, ...approved } = input.brief;
				expect(JSON.parse(result.context)).toMatchObject({
					status: "opened",
					pin: moved.pin,
					taskId: moved.taskId,
					imported: approved,
					commitComparison: "match",
					destinationHead: headA,
					sourceWorkWarning: expect.stringMatching(/inspected files/i),
				});
				expect(result.context).not.toContain(salt);
				expect(result.context).not.toContain(task.task);
			}
			write(
				"caller.ts",
				'import { target } from "./target";\nexport function seededCaller() { return target(); }\n',
			);
			git("add", "caller.ts");
			git("commit", "--only", "caller.ts", "-m", "Add the saved caller");
			const headB = git("rev-parse", "HEAD");
			const resumed = JSON.parse(
				prompt(
					"new-claude-code",
					`Pharaoh handoff resume ${moved.pin}`,
					"premium",
					42,
					"claude-code",
				).context,
			);
			expect(resumed).toMatchObject({
				status: "opened",
				commitComparison: "different-head",
				destinationHead: headB,
			});
			const path = join(cwd, "target.ts");
			const editImport = {
				session_id: "new-claude-code",
				prompt_id: lastTurn(),
				tool_use_id: "imported-edit",
				tool_name: "Edit",
				tool_input: { file_path: path, old_string: "return 2", new_string: "return 12" },
			};
			event({ ...editImport, hook_event_name: "PreToolUse" }, "premium", 42, "claude-code");
			write("target.ts", "export function target() { return 12; }\n");
			const advanced = JSON.parse(
				event(
					{ ...editImport, hook_event_name: "PostToolUse", tool_response: { filePath: path } },
					"premium",
					42,
					"claude-code",
				).context,
			);
			expect(advanced.status).toBe("saved");
			expect(advanced.pin).not.toBe(moved.pin);
			expect(openHandoff(grant.taskScope, { home, pin: advanced.pin })).toMatchObject({
				taskId: moved.taskId,
				checkpoint: {
					imported: { reason: input.brief.reason, localEdits: state },
					baseline: { head: headB },
				},
			});
			expect(openHandoff(grant.taskScope, { home, pin: first.pin })).toMatchObject({
				taskId: first.taskId,
				checkpoint: { baseline: { head: headA } },
			});
			expect(
				JSON.parse(prompt("old-pin", `Pharaoh handoff resume ${moved.pin}`, "premium").context),
			).toEqual({ status: "unavailable" });
			expect(
				JSON.parse(prompt("retire-import", `Pharaoh handoff done ${advanced.pin}`).context),
			).toEqual({ status: "retired" });
			expect(describeHandoff(grant.taskScope, { home })).toMatchObject({
				count: 1,
				pin: first.pin,
			});
		} finally {
			rmSync(home, { force: true, recursive: true });
		}
	},
	55_000,
);

nativeTest(
	"resumes an exact authored checkpoint after the sender exits",
	() => {
		const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-runtime-")));
		try {
			const {
				analyzer,
				advanceAccessEpoch,
				cwd,
				headA,
				git,
				write,
				prompt,
				event,
				claudeSettings,
				installedClaude,
				lastTurn,
			} = nativeFixture(home);
			expect(prompt("sender", "Pharaoh handoff consent").context).toBe(
				'{"status":"notice_required"}',
			);
			expect(prompt("sender", "Pharaoh handoff setup")).toMatchObject({
				context: expect.stringContaining("Pharaoh handoff consent"),
				authorityRequests: 0,
			});
			expect(prompt("sender", "Pharaoh handoff consent").context).toBe('{"status":"enabled"}');
			expect(prompt("sender", "Pharaoh handoff setup", "authority-unavailable")).toEqual({
				context: '{"status":"unavailable"}',
				authorityRequests: 1,
			});
			expect(prompt("sender", "Pharaoh handoff setup")).toEqual({
				context: '{"status":"enabled"}',
				authorityRequests: 1,
			});
			const task = {
				task: "Made-up task about a handler",
				nextAction: "Inspect the saved caller before editing",
				selector: "target.ts:target",
			};
			write("target.ts", "export function target() { return 2; }\n");
			const first = JSON.parse(
				prompt("sender", `Pharaoh handoff checkpoint\n${JSON.stringify(task)}`).context,
			);
			expect(first).toMatchObject({ status: "saved", pin: expect.any(String) });
			write(
				"caller.ts",
				'import { target } from "./target";\nexport function seededCaller() { return target(); }\n',
			);
			git("add", "caller.ts");
			git("commit", "--only", "caller.ts", "-m", "Add the saved caller");
			const headB = git("rev-parse", "HEAD");
			write("target.ts", "export function target() { return 3; }\n");
			const edit = {
				hook_event_name: "PostToolUse",
				session_id: "sender",
				turn_id: lastTurn(),
				tool_use_id: "edit-one",
				tool_name: "apply_patch",
				tool_input: { command: "*** Begin Patch\n*** Update File: target.ts\n*** End Patch" },
				tool_response: "Success. Updated the following files:\nM target.ts",
			};
			const editStarted = Date.now();
			const refreshed = JSON.parse(event(edit).context);
			const editFinished = Date.now();
			expect(refreshed).toMatchObject({ status: "saved", pin: expect.any(String) });
			expect(refreshed.pin).not.toBe(first.pin);
			expect(event(edit).context).toBe("");
			expect(event({ ...edit, tool_use_id: "no-op" }).context).toBe("");
			event({ hook_event_name: "Stop", session_id: "sender", turn_id: lastTurn() });
			write("target.ts", "export function target() { return 4; }\n");
			expect(event({ ...edit, tool_use_id: "late" }).context).toBe("");
			for (const plan of ["free", "trial"])
				expect(JSON.parse(prompt("locked", "Pharaoh handoff resume", plan).context)).toEqual({
					status: "locked",
					count: 1,
					pin: refreshed.pin,
				});
			for (const [plan, actor] of [
				["revoked", 42],
				["premium", 43],
			] as const)
				expect(
					JSON.parse(prompt("refused", "Pharaoh handoff resume", plan, actor).context),
				).toEqual({ status: "unavailable" });

			for (const mode of [
				"changed-during-analysis",
				"changed-after-analysis",
				"new-head-after-analysis",
			]) {
				const refusal = prompt("racing-receiver", "Pharaoh handoff resume", mode);
				if (mode === "changed-after-analysis") git("switch", "-q", "main");
				if (mode === "new-head-after-analysis") {
					const rival = JSON.parse(prompt("locked", "Pharaoh handoff resume").context);
					expect(rival.pin).not.toBe(refreshed.pin);
					expect(JSON.parse(prompt("locked", `Pharaoh handoff done ${rival.pin}`).context)).toEqual(
						{ status: "retired" },
					);
				}
				expect(JSON.parse(refusal.context), mode).toEqual({ status: "unavailable" });
			}
			const resumeStarted = Date.now();
			const received = prompt("receiver", "Pharaoh handoff resume", "premium");
			expect(received.authorityRequests).toBe(2);
			const opened = JSON.parse(received.context);
			expect(opened).toMatchObject({
				status: "opened",
				...task,
				pin: refreshed.pin,
				baseline: { head: headB, branch: "main", gaps: [], capturedAt: expect.any(String) },
				evidence: {
					baselineHead: headB,
					changedFunctions: ["target.ts:target"],
					callers: [
						{
							name: "seededCaller",
							file: "caller.ts",
							...(analyzer.oneHopCallersV1 && { callLines: [2] }),
						},
					],
					scope: "local",
				},
			});
			expect(Date.parse(opened.baseline.capturedAt)).toBeGreaterThanOrEqual(editStarted);
			expect(Date.parse(opened.baseline.capturedAt)).toBeLessThanOrEqual(editFinished);
			if (received.callerSnapshotTime == null) {
				expect(opened.evidence).toMatchObject({
					capturedAt: null,
					coverage: "incomplete",
					gaps: ["caller-snapshot-time-unavailable"],
				});
			} else {
				expect(opened.evidence).toMatchObject({
					capturedAt: new Date(received.callerSnapshotTime).toISOString(),
					coverage: "complete",
					gaps: [],
				});
				expect(received.callerSnapshotTime).toBeGreaterThanOrEqual(resumeStarted);
				expect(received.callerSnapshotTime).toBeLessThanOrEqual(Date.now());
			}
			if (!analyzer.oneHopCallersV1)
				expect(opened.evidence.callers[0]).not.toHaveProperty("callLines");
			const pinned = JSON.parse(
				prompt(
					"claude-receiver",
					`Pharaoh handoff resume ${first.pin}`,
					"fixture-timestamp-analysis",
					42,
					"claude-code",
				).context,
			);
			expect(pinned).toMatchObject({
				status: "opened",
				pin: first.pin,
				baseline: { head: headA },
				evidence: { scope: "local", capturedAt: "2030-01-01T00:00:00.000Z" },
			});
			expect(Date.parse(pinned.baseline.capturedAt)).toBeLessThan(editStarted);
			prompt("receiver", "Continue the made-up task.");
			const compact = { session_id: "receiver", turn_id: lastTurn(), trigger: "auto" };
			event({ ...compact, hook_event_name: "PreCompact" });
			event({ ...compact, hook_event_name: "PostCompact" });
			const afterCompact = JSON.parse(prompt("locked", "Pharaoh handoff resume").context);
			expect(afterCompact).toMatchObject({ status: "locked", count: 1 });
			expect(afterCompact.pin).not.toBe(refreshed.pin);
			expect(
				event({ ...compact, hook_event_name: "StopFailure" }, "revoked").authorityRequests,
			).toBe(0);
			expect(JSON.parse(prompt("locked", "Pharaoh handoff resume").context).pin).toBe(
				afterCompact.pin,
			);
			const transcriptPath = join(home, ".claude", "projects", "fixture", "claude-sender.jsonl");
			mkdirSync(dirname(transcriptPath), { recursive: true });
			writeFileSync(
				transcriptPath,
				`${JSON.stringify({ type: "user", sessionId: "claude-sender", cwd })}\n`,
			);
			const claudeTurn = {
				session_id: "claude-sender",
				prompt_id: "compact-turn",
				transcript_path: transcriptPath,
			};
			const other = JSON.parse(
				event(
					{
						...claudeTurn,
						hook_event_name: "UserPromptSubmit",
						prompt: `Pharaoh handoff checkpoint\n${JSON.stringify(task)}`,
					},
					"free",
					42,
					"claude-code",
				).context,
			);
			const summary = "Made-up compaction text stays in the local revision.";
			appendFileSync(
				transcriptPath,
				`${JSON.stringify({ type: "summary", sessionId: "claude-sender", cwd })}\n`,
			);
			event(
				{
					...claudeTurn,
					hook_event_name: "PostCompact",
					trigger: "auto",
					compact_summary: summary,
				},
				"free",
				42,
				"claude-code",
			);
			const compacted = prompt("compacted", "Pharaoh handoff resume", "premium").context;
			expect(JSON.parse(compacted)).toMatchObject({
				status: "opened",
				taskId: other.taskId,
				transcript: { captured: true, compacted: true, gaps: ["card-evidence-unavailable"] },
			});
			expect(compacted).not.toContain(summary);
			expect(
				event({ ...claudeTurn, hook_event_name: "StopFailure" }, "revoked", 42, "claude-code")
					.authorityRequests,
			).toBe(0);
			const retired = JSON.parse(
				prompt("compacted", `Pharaoh handoff done ${other.taskId}`).context,
			);
			expect(retired.status).toBe("retired");
			expect(
				JSON.parse(prompt("locked", `Pharaoh handoff resume ${JSON.parse(compacted).pin}`).context),
			).toEqual({ status: "retired", count: 1 });
			const automaticLog = join(dirname(transcriptPath), "claude-ordinary.jsonl");
			const appendRow = (row: object) =>
				appendFileSync(
					automaticLog,
					`${JSON.stringify({ sessionId: "claude-ordinary", cwd, ...row })}\n`,
				);
			appendRow({ type: "user" });
			const automaticClaude = {
				session_id: "claude-ordinary",
				prompt_id: "claude-edit-turn",
				transcript_path: automaticLog,
			};
			const claudePrompt = "Can you fix the made-up target behavior?";
			event(
				{ ...automaticClaude, hook_event_name: "UserPromptSubmit", prompt: claudePrompt },
				"free",
				42,
				"claude-code",
			);
			const editByClaude = {
				...automaticClaude,
				tool_name: "Edit",
				tool_use_id: "claude-edit",
				tool_input: {
					file_path: join(cwd, "target.ts"),
					old_string: "return 4",
					new_string: "return 5",
				},
			};
			event({ ...editByClaude, hook_event_name: "PreToolUse" }, "free", 42, "claude-code");
			write("target.ts", "export function target() { return 5; }\n");
			const claudePost = {
				...editByClaude,
				hook_event_name: "PostToolUse",
				tool_response: { filePath: join(cwd, "target.ts") },
			};
			appendRow({
				type: "user",
				message: {
					content: [
						{
							type: "tool_result",
							tool_use_id: "claude-edit",
							content: "Synthetic edit output stays local.",
						},
					],
				},
			});
			for (const ignored of [
				{ agent_id: "fixture-subagent" },
				{ permission_mode: "plan" },
				{ prompt_id: "another-prompt" },
			])
				expect(event({ ...claudePost, ...ignored }, "free", 42, "claude-code").context).toBe("");
			const automatic = event(claudePost, "free", 42, "claude-code").context;
			expect(automatic).toMatch(/"status":"saved","pin":"[\w-]+"/);
			const compactAutomatically = (trigger: string, compact_summary?: string) =>
				event(
					{ ...automaticClaude, hook_event_name: "PostCompact", trigger, compact_summary },
					"free",
					42,
					"claude-code",
				);
			const latestClaudePin = () =>
				JSON.parse(prompt("claude-locked", "Pharaoh handoff resume", "free").context).pin;
			appendRow({ type: "summary", summary: "Synthetic A transcript row." });
			compactAutomatically("auto", "Synthetic summary A stays local.");
			const revisionA = latestClaudePin();
			expect(revisionA).not.toBe(JSON.parse(automatic).pin);
			const priorLog = readFileSync(automaticLog);
			appendRow({ type: "summary", summary: "Synthetic B transcript row." });
			compactAutomatically("manual", "Synthetic summary B stays local.");
			const revisionB = latestClaudePin();
			expect(revisionB).not.toBe(revisionA);
			const newerLog = readFileSync(automaticLog);
			writeFileSync(automaticLog, priorLog);
			compactAutomatically("auto", "Synthetic stale transcript summary.");
			expect(latestClaudePin()).toBe(revisionB);
			writeFileSync(automaticLog, newerLog);
			appendRow({ type: "summary" });
			compactAutomatically("auto");
			const missingSummary = latestClaudePin();
			expect(missingSummary).not.toBe(revisionB);
			event(
				{ ...automaticClaude, hook_event_name: "StopFailure", error: "rate_limit" },
				"free",
				42,
				"claude-code",
			);
			const fromClaude = JSON.parse(
				prompt("fresh-codex-after-claude", "Pharaoh handoff resume", "premium").context,
			);
			expect(fromClaude).toMatchObject({
				status: "opened",
				pin: missingSummary,
				task: claudePrompt,
				observedChanges: [{ path: "target.ts", change: "modified" }],
				nextActionSource: "inferred",
				transcript: {
					captured: true,
					compacted: true,
					gaps: expect.arrayContaining([
						"compaction-summary-unavailable",
						"card-evidence-unavailable",
					]),
				},
			});
			for (const [pin, trigger] of [
				[revisionA, "auto"],
				[revisionB, "manual"],
			]) {
				const context = prompt(
					"fresh-codex-pinned",
					`Pharaoh handoff resume ${pin}`,
					"premium",
				).context;
				expect(JSON.parse(context)).toMatchObject({
					status: "opened",
					pin,
					task: claudePrompt,
					baseline: fromClaude.baseline,
					transcript: { captured: true, compacted: true, compactionTrigger: trigger },
				});
				expect(context).not.toContain("Synthetic");
			}
			const quotaPrompt = "We need to update the made-up fallback.";
			const quotaTurn = { session_id: "claude-quota", prompt_id: "quota-turn" };
			const quotaEdit = { ...editByClaude, ...quotaTurn, tool_use_id: "quota-edit" };
			event(
				{ ...quotaTurn, hook_event_name: "UserPromptSubmit", prompt: quotaPrompt },
				"free",
				42,
				"claude-code",
			);
			event({ ...quotaEdit, hook_event_name: "PreToolUse" }, "free", 42, "claude-code");
			write("target.ts", "export function target() { return 6; }\n");
			const now = Math.floor(Date.now() / 1000);
			const usage = {
				session_id: quotaTurn.session_id,
				rate_limits: { five_hour: { used_percentage: 97, resets_at: now + 1800 } },
			};
			const statusLine = (status: object) => event(status, "free", 42, "claude-code", true);
			statusLine(usage);
			expect(latestClaudePin()).toBe(missingSummary);
			const quotaPost = { ...claudePost, ...quotaTurn, tool_use_id: "quota-edit" };
			expect(event(quotaPost, "confirmation-unavailable", 42, "claude-code")).toMatchObject({
				context: "",
				authorityRequests: 2,
			});
			statusLine({ ...usage, session_id: "claude-quota-other" });
			statusLine({ ...usage, prompt_id: "different-quota-turn" });
			statusLine({ ...usage, prompt_id: { invalid: true } });
			statusLine({
				...usage,
				rate_limits: { five_hour: { used_percentage: 99, resets_at: now - 1 } },
			});
			statusLine({ ...usage, rate_limits: undefined });
			expect(latestClaudePin()).toBe(missingSummary);
			const overridden = JSON.parse(installedClaude);
			overridden.statusLine.command = "printf 'other status line'";
			writeFileSync(claudeSettings, JSON.stringify(overridden));
			expect(statusLine(usage)).toMatchObject({ context: "", authorityRequests: 0 });
			expect(latestClaudePin()).toBe(missingSummary);
			writeFileSync(claudeSettings, installedClaude);
			expect(statusLine(usage).context).toBe("");
			const quotaPin = latestClaudePin();
			expect(quotaPin).not.toBe(missingSummary);
			statusLine(usage);
			expect(event(quotaPost, "free", 42, "claude-code").context).toBe("");
			expect(latestClaudePin()).toBe(quotaPin);
			expect(
				JSON.parse(prompt("fresh-quota-codex", "Pharaoh handoff resume", "premium").context),
			).toMatchObject({
				status: "opened",
				pin: quotaPin,
				task: quotaPrompt,
				observedChanges: [{ path: "target.ts", change: "modified" }],
			});
			for (const client of ["codex", "claude-code"] as const) {
				const startup = event(
					{ hook_event_name: "SessionStart", session_id: `notice-${client}` },
					"free",
					42,
					client,
				);
				expect(startup).toMatchObject({
					authorityRequests: 0,
					systemMessage: expect.stringContaining("Pharaoh handoff resume"),
				});
				expect(startup.systemMessage).toContain("Pharaoh handoff setup");
			}
			const label = "Made-up card for the target function";
			const cardA = JSON.parse(
				prompt("fresh-quota-codex", `Pharaoh handoff suggest-card ${quotaPin}\n${label}`, "premium")
					.context,
			);
			expect(cardA).toMatchObject({
				status: "saved",
				cardId: expect.any(String),
				pin: expect.any(String),
			});
			const unrelated = JSON.parse(
				prompt("unrelated-author", `Pharaoh handoff checkpoint\n${JSON.stringify(task)}`, "premium")
					.context,
			);
			const outside = JSON.parse(
				prompt(
					"unrelated-author",
					`Pharaoh handoff suggest-card ${unrelated.pin}\nUnrelated fixture card`,
					"premium",
				).context,
			);
			expect(outside.status).toBe("saved");
			const cardB = JSON.parse(
				prompt(
					"fresh-quota-codex",
					`Pharaoh handoff withdraw-card ${cardA.pin}\n${cardA.cardId}`,
					"premium",
				).context,
			);
			expect(cardB).toMatchObject({ status: "saved", taskId: cardA.taskId, cardId: cardA.cardId });
			for (const [pin, state] of [
				[cardA.pin, "suggested"],
				[cardB.pin, "withdrawn"],
			]) {
				const revision = JSON.parse(
					prompt("card-reader", `Pharaoh handoff resume ${pin}`, "premium").context,
				);
				expect(revision).toMatchObject({
					status: "opened",
					taskId: cardA.taskId,
					cards: [{ id: cardA.cardId, state, label }],
				});
				expect(revision.cards).toHaveLength(1);
				expect(revision.transcript.gaps).not.toContain("card-evidence-unavailable");
			}
			const cardLock = prompt("card-lock", `Pharaoh handoff resume ${cardB.pin}`, "trial").context;
			expect(JSON.parse(cardLock)).toMatchObject({ status: "locked", pin: cardB.pin });
			expect(cardLock).not.toContain(label);
			expect(cardLock).not.toContain(cardA.cardId);
			const nativeTaskLog = join(dirname(transcriptPath), "claude-native-cards.jsonl");
			const nativeTaskTurn = {
				session_id: "claude-native-cards",
				prompt_id: "native-card-turn",
				transcript_path: nativeTaskLog,
			};
			const taskRow = (row: object) =>
				`${JSON.stringify({ sessionId: nativeTaskTurn.session_id, cwd, ...row })}\n`;
			writeFileSync(nativeTaskLog, taskRow({ type: "user" }));
			const taskTool = (
				id: string,
				name: "TaskCreate" | "TaskUpdate",
				input: object,
				output: object,
				isError = false,
			) => {
				const use = taskRow({
					type: "assistant",
					message: { content: [{ type: "tool_use", id, name, input }] },
				});
				const result = taskRow({
					type: "user",
					toolUseResult: output,
					message: {
						content: [
							{
								type: "tool_result",
								tool_use_id: id,
								is_error: isError,
								content: "Private native task result",
							},
						],
					},
				});
				const toolPosition = readFileSync(nativeTaskLog).length + Buffer.byteLength(use);
				appendFileSync(nativeTaskLog, use + result);
				return { id, name, toolPosition, resultPosition: toolPosition + Buffer.byteLength(result) };
			};
			const createNative = (toolId: string, id: string, subject: string) =>
				taskTool(
					toolId,
					"TaskCreate",
					{ subject, description: "Private native task description" },
					{ task: { id, subject } },
				);
			const taskPost = ({ id, name }: { id: string; name: string }, overrides = {}) =>
				event(
					{
						...nativeTaskTurn,
						hook_event_name: "PostToolUse",
						tool_name: name,
						tool_use_id: id,
						...overrides,
					},
					"premium",
					42,
					"claude-code",
				);
			const preAdmission = createNative("task-outside", "77", "Outside the admitted parent");
			const nativeParent = JSON.parse(
				event(
					{
						...nativeTaskTurn,
						hook_event_name: "UserPromptSubmit",
						prompt: `Pharaoh handoff checkpoint\n${JSON.stringify(task)}`,
					},
					"premium",
					42,
					"claude-code",
				).context,
			);
			expect(nativeParent.status).toBe("saved");
			taskPost(preAdmission);
			expect(latestClaudePin()).toBe(nativeParent.pin);
			const subject = "Run the made-up native check";
			const blocker = "Wait for the made-up fixture";
			const created = createNative("task-child", "1", subject);
			taskPost(created, { prompt_id: "outside-the-native-turn" });
			taskPost(created, { agent_id: "native-child" });
			expect(latestClaudePin()).toBe(nativeParent.pin);
			taskPost(created);
			taskPost(createNative("task-blocking-child", "2", blocker));
			const denied = taskTool(
				"task-failed",
				"TaskUpdate",
				{ taskId: "1", status: "in_progress" },
				{
					taskId: "1",
					success: true,
					updatedFields: ["status"],
					statusChange: { from: "pending", to: "in_progress" },
				},
				true,
			);
			taskPost(denied);
			const beforeStart = JSON.parse(
				prompt("native-card-reader", `Pharaoh handoff resume ${latestClaudePin()}`, "premium")
					.context,
			);
			expect(beforeStart.cards).toEqual(
				expect.arrayContaining([expect.objectContaining({ label: subject, state: "suggested" })]),
			);
			expect(beforeStart.transcript.gaps).toContain("card-evidence-pair-unavailable");
			const started = taskTool(
				"task-start",
				"TaskUpdate",
				{ taskId: "1", status: "in_progress" },
				{
					taskId: "1",
					success: true,
					updatedFields: ["status"],
					statusChange: { from: "pending", to: "in_progress" },
				},
			);
			taskPost(started);
			const nativeA = latestClaudePin();
			const blocked = taskTool(
				"task-block",
				"TaskUpdate",
				{ taskId: "1", addBlockedBy: ["2", "77"] },
				{
					taskId: "1",
					success: true,
					updatedFields: ["blockedBy"],
				},
			);
			taskPost(blocked);
			const nativeB = latestClaudePin();
			expect(nativeB).not.toBe(nativeA);
			for (const [pin, state, positions] of [
				[nativeA, "started", started],
				[nativeB, "blocked", blocked],
			] as const) {
				const response = prompt(
					"native-card-reader",
					`Pharaoh handoff resume ${pin}`,
					"premium",
				).context;
				expect(JSON.parse(response)).toMatchObject({
					status: "opened",
					taskId: nativeParent.taskId,
					pin,
					cards: [
						{
							label: subject,
							state,
							evidence: {
								source: "claude-task",
								toolPosition: positions.toolPosition,
								resultPosition: positions.resultPosition,
							},
						},
						{ label: blocker, state: "suggested" },
					],
				});
				expect(response).not.toMatch(
					/Outside the admitted parent|Private native task|task-start|task-block/,
				);
			}
			const nativeLock = prompt(
				"native-card-lock",
				`Pharaoh handoff resume ${nativeB}`,
				"free",
			).context;
			expect(JSON.parse(nativeLock)).toMatchObject({ status: "locked", pin: nativeB });
			expect(nativeLock).not.toMatch(/cards|resultPosition|native check/);
			taskPost(
				taskTool(
					"task-withdraw",
					"TaskUpdate",
					{ taskId: "1", status: "deleted" },
					{
						taskId: "1",
						success: true,
						updatedFields: ["status"],
						statusChange: { from: "in_progress", to: "deleted" },
					},
				),
			);
			expect(
				JSON.parse(
					prompt("native-card-reader", `Pharaoh handoff resume ${latestClaudePin()}`, "premium")
						.context,
				),
			).toMatchObject({
				status: "opened",
				taskId: nativeParent.taskId,
				cards: [
					{ label: subject, state: "withdrawn" },
					{ label: blocker, state: "suggested" },
				],
			});
			for (const name of ["feature/fix+docs", "bugfix/user@host"]) {
				git("switch", "-qc", name);
				const branchCheckpoint = JSON.parse(
					prompt("branch-author", `Pharaoh handoff checkpoint\n${JSON.stringify(task)}`).context,
				);
				expect(branchCheckpoint.status).toBe("saved");
				expect(
					JSON.parse(prompt("branch-reader", "Pharaoh handoff resume", "premium").context),
				).toMatchObject({
					status: "opened",
					pin: branchCheckpoint.pin,
					baseline: { branch: name },
				});
			}
			git("switch", "-q", "main");
			advanceAccessEpoch();
			const reset = (body: string, plan = "premium", actor = 42) =>
				prompt("epoch-recovery", `Pharaoh handoff ${body}`, plan, actor).context;
			expect(reset(`resume ${first.pin}`)).toBe('{"status":"unavailable"}');
			const notice = reset("setup");
			expect(notice).toContain("Pharaoh handoff consent");
			expect(notice).not.toContain(first.pin);
			expect(reset("consent", "premium", 43)).toBe('{"status":"notice_required"}');
			expect(reset("consent", "authority-unavailable")).toBe('{"status":"unavailable"}');
			expect(reset("consent")).toBe('{"status":"enabled"}');
			expect(JSON.parse(reset(`resume ${first.pin}`))).toEqual({ status: "missing", count: 0 });
			expect(JSON.parse(reset("resume", "trial"))).toEqual({ status: "missing", count: 0 });
			const recovered = JSON.parse(reset(`checkpoint\n${JSON.stringify(task)}`));
			expect(recovered.status).toBe("saved");
			expect(JSON.parse(reset(`resume ${recovered.pin}`))).toMatchObject({
				status: "opened",
				pin: recovered.pin,
				...task,
			});
			const settingsPath = join(home, ".codex", "hooks.json");
			const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
			delete settings.hooks.PostToolUse;
			writeFileSync(settingsPath, JSON.stringify(settings));
			expect(prompt("unverified", "Pharaoh handoff resume", "premium")).toEqual({
				context: '{"status":"unavailable"}',
				authorityRequests: 0,
			});
			console.log(
				JSON.stringify({
					fixture: "made-up",
					sender: first.status,
					postToolUse: refreshed.status,
					separateProcess: opened.status,
					freeCount: 1,
					capturedHead: opened.baseline.head,
					changedFunctions: opened.evidence.changedFunctions,
					caller: opened.evidence.callers[0].name,
					nextAction: opened.nextAction,
				}),
			);
		} finally {
			rmSync(home, { force: true, recursive: true });
		}
	},
	55_000,
);
