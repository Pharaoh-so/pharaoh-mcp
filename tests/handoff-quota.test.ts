import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { conversationMemoryBinding } from "../project-memory/local.mjs";
import {
	advanceClaudeQuota,
	composeClaudeQuotaStatusLine,
	freshClaudeQuota,
	runClaudeQuotaStatusLine,
} from "../runtime/handoff-quota.mjs";
import {
	claudeQuotaEntryOwned,
	handoffDeadline,
	handoffHooksRegistered,
	repairLocalWorktreeHooks,
	syncLocalWorktreeHooks,
} from "../runtime/runtime-hooks.mjs";
import { handoffFixtureAnalyzer } from "./fixtures/memory-runtime.js";

const fixture = () => mkdtempSync(join(realpathSync(tmpdir()), "pharaoh-quota-fixture-"));
const NOW = 1_797_000_000_000;
const session = "made-up-claude-quota-session";
const sessionRef = conversationMemoryBinding("claude-code", session)?.sessionRef;
const usage = (usedPercentage: number, resetsAt = (NOW + 60_000) / 1000) => ({
	session_id: session,
	prompt_id: "550e8400-e29b-41d4-a716-446655440000",
	cwd: "/made-up-checkout",
	rate_limits: { five_hour: { used_percentage: usedPercentage, resets_at: resetsAt } },
});

it("reserves analysis time for explicit Handoff resume only", () => {
	const deadline = (prompt: string, hook_event_name = "UserPromptSubmit") =>
		handoffDeadline({ hook_event_name, prompt });
	expect(deadline("Pharaoh handoff resume")).toBe(19_000);
	expect(deadline("Pharaoh handoff resume selected-pin-1234")).toBe(19_000);
	expect(deadline("Fix the parcel counter.")).toBe(8_400);
	expect(deadline("Pharaoh handoff resume later")).toBe(8_400);
	expect(deadline("Pharaoh handoff resume", "PostToolUse")).toBe(8_400);
});

it.each([
	"removed",
	"disabled",
	"customized",
	"memory matcher",
	"memory timeout",
])("keeps the %s choice when reinstalling Claude hooks", (choice) => {
	const home = fixture();
	try {
		const env = { CLAUDE_CONFIG_DIR: join(home, "shared") };
		const path = join(env.CLAUDE_CONFIG_DIR, "settings.json");
		const read = () => JSON.parse(readFileSync(path, "utf8"));
		const save = (value: object) => writeFileSync(path, JSON.stringify(value));
		const windows = process.platform === "win32";
		const guard = !windows && !choice.startsWith("memory ");
		const install = (home: string, portable = true) => {
			mkdirSync(home, { recursive: true, mode: 0o700 });
			const script = join(
				home,
				".pharaoh",
				windows ? "local-worktree-hook.mjs" : "launcher-v1.mjs",
			);
			syncLocalWorktreeHooks("claude-code", script, { home, env, viaLauncher: !windows, portable });
		};
		const origin = join(home, "first");
		if (windows) handoffFixtureAnalyzer();
		if (guard) {
			install(origin, false);
			const old = read().hooks.Stop[0].hooks[0];
			const peer = { ...old, command: old.command.replace(origin, join(home, "peer")) };
			const user = { type: "command", command: "user-hook" };
			save({ hooks: { Stop: [{ hooks: [old, user, peer] }] } });
			install(join(home, "bridge"));
		} else install(origin);
		const expected = read();
		const { Stop, SessionStart, PostToolUse } = expected.hooks;
		if (guard) {
			expect(Stop[0].hooks[0].command).toContain("[ -f ");
			expect(Stop[0].hooks[2].command).toContain("[ -f ");
		}
		if (windows) {
			const entry = Stop[0].hooks[0];
			expect(entry.command).toBe(process.execPath);
			expect(entry.args[0]).toBe(join(origin, ".pharaoh", "local-worktree-hook.mjs"));
			entry.timeout = 3;
			Stop.push({ hooks: [{ ...entry, args: [join(origin, "other-script.mjs")] }] });
		}
		if (choice === "removed") delete expected.hooks.SessionStart;
		if (choice === "disabled") SessionStart[0].hooks[0].enabled = false;
		if (choice === "customized") PostToolUse[0].hooks[0].timeout = 6;
		if (choice.startsWith("memory ")) {
			// Freeze the installed 0.3.113 group so a change to the factory cannot mask an upgrade bug.
			const graph = {
				matcher: "^(?:Edit|Write|MultiEdit)$",
				hooks: [
					{
						type: "command",
						command:
							"[ -x \"$HOME/.pharaoh/bin/pharaoh-hook\" ] || exec cat >/dev/null; \"$HOME/.pharaoh/bin/pharaoh-hook\" 'memory' 'claude-code' '--graph' # pharaoh-project-memory:user-v1",
						timeout: 3,
					},
				],
			};
			if (choice === "memory matcher") graph.matcher = "^Edit$";
			else graph.hooks[0].timeout = 17;
			PostToolUse.push(graph);
		}
		save(expected);
		if (guard) Stop[0].hooks.shift();
		if (windows) Stop[0].hooks[0].timeout = 9;
		install(origin);
		expect(read()).toEqual(expected);
		install(origin);
		expect(read()).toEqual(expected);
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it.skipIf(process.platform === "win32")(
	"retains the installer's stable Node alias while verifying and repairing owned Local hooks",
	() => {
		const home = fixture();
		try {
			const root = join(home, "checkout");
			const node = join(home, "node-current");
			const hook = join(home, "launcher-v1.mjs");
			const settings = join(root, ".claude", "settings.local.json");
			const incumbent = join(home, "incumbent.sh");
			mkdirSync(dirname(settings), { recursive: true, mode: 0o700 });
			execFileSync("git", ["init", "-q", root]);
			symlinkSync(process.execPath, node);
			writeFileSync(incumbent, "#!/bin/sh\ncat\n", { mode: 0o700 });
			const statusLine = { type: "command", command: incumbent };
			const options = { home, env: {}, scope: { kind: "local" as const, root }, viaLauncher: true };
			const read = () => JSON.parse(readFileSync(settings, "utf8"));
			const save = (value: object) => writeFileSync(settings, JSON.stringify(value));
			save({ statusLine });
			syncLocalWorktreeHooks("claude-code", hook, { ...options, node });
			const installed = read();
			const command = installed.hooks.UserPromptSubmit[0].hooks[0].command;
			expect(command).toContain(node);
			expect(installed.statusLine.command).toContain(node);
			expect(handoffHooksRegistered("claude-code", hook, options)).toBe(true);
			expect(claudeQuotaEntryOwned(hook, incumbent, options)).toBe(true);
			repairLocalWorktreeHooks("claude-code", hook, options);
			expect(read()).toEqual(installed);
			const legacy = read();
			const { UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionStart } = legacy.hooks;
			expect(SessionStart[0].hooks[0].timeout).toBe(3);
			expect(PreToolUse[0].hooks[0].timeout).toBe(3);
			expect(UserPromptSubmit[0].hooks[0].timeout).toBe(20);
			UserPromptSubmit[0].hooks[0].timeout = 3;
			for (const group of [PreToolUse[1], ...PostToolUse, Stop[0]]) {
				expect(group.hooks[0].timeout).toBe(9);
				group.hooks[0].timeout = 3;
			}
			// Claude on Windows uses the same executable and matcher for distinct script arguments.
			const siblings = ["audit.mjs", "format.mjs"].map((script) => {
				const group = structuredClone(PostToolUse[0]);
				group.hooks[0].args = [join(home, script)];
				return group;
			});
			PostToolUse.unshift(...siblings);
			save(legacy);
			repairLocalWorktreeHooks("claude-code", hook, options);
			const upgraded = read();
			expect(upgraded.hooks.PostToolUse.splice(0, siblings.length)).toEqual(siblings);
			expect(upgraded).toEqual(installed);
			save(installed);
			const custom = read();
			const edited = custom.hooks;
			edited.UserPromptSubmit[0].hooks[0].timeout = 5;
			Object.assign(edited.PostToolUse[1].hooks[0], { enabled: false, timeout: 3 });
			Object.assign(edited.Stop[0].hooks[0], { statusMessage: "Custom message", timeout: 3 });
			edited.PreCompact[0].hooks[0].timeout = 3;
			edited.PreCompact.push(structuredClone(edited.PreCompact[0]));
			save(custom);
			repairLocalWorktreeHooks("claude-code", hook, options);
			expect(read()).toEqual(custom);

			syncLocalWorktreeHooks("claude-code", null, options);
			const taskCards = () =>
				handoffHooksRegistered("claude-code", hook, { ...options, taskCard: true });
			const failure = () =>
				handoffHooksRegistered("claude-code", hook, { ...options, event: "PostToolUseFailure" });
			const hooks = structuredClone(installed.hooks);
			expect(hooks.PostToolUseFailure).toEqual([hooks.PostToolUse[0]]);
			hooks.PostToolUse.pop();
			delete hooks.PostToolUseFailure;
			delete hooks.PreCompact;
			delete hooks.PostCompact;
			save({ hooks, statusLine });
			expect(taskCards()).toBe(false);
			expect(failure()).toBe(false);
			repairLocalWorktreeHooks("claude-code", hook, options);
			const restored = read();
			expect(restored.hooks.PostCompact[0].hooks[0]).toMatchObject({ command, timeout: 9 });
			expect(restored).toEqual(installed);
			expect(taskCards()).toBe(true);
			expect(failure()).toBe(true);
			repairLocalWorktreeHooks("claude-code", hook, options);
			expect(read()).toEqual(restored);
			const removed = { ...restored, hooks: { ...restored.hooks, PostToolUse: hooks.PostToolUse } };
			delete removed.hooks.PostToolUseFailure;
			save(removed);
			repairLocalWorktreeHooks("claude-code", hook, options);
			expect(read()).toEqual(removed);
		} finally {
			rmSync(home, { force: true, recursive: true });
		}
	},
);

it.skipIf(process.platform === "win32")(
	"matches direct incumbent bytes and SIGPIPE through the full quota command",
	() => {
		const home = fixture();
		try {
			const adapter = join(home, "adapter.mjs");
			const incumbent = join(home, "incumbent.sh");
			const runtime = new URL("../runtime/local-worktree-hook.mjs", import.meta.url);
			const quota = new URL("../runtime/handoff-quota.mjs", import.meta.url);
			writeFileSync(incumbent, '#!/bin/sh\ncat\nprintf "before SIGPIPE\\n"\nkill -s PIPE "$$"\n', {
				mode: 0o700,
			});
			// Advertise the source runtime from a temp launcher without depending on a built dist directory.
			writeFileSync(
				adapter,
				`import { fileURLToPath } from "node:url";
import { QUOTA_PROBE, QUOTA_READY } from ${JSON.stringify(quota.href)};
if (process.argv[3] === QUOTA_PROBE) process.stdout.write(QUOTA_READY);
else {
  process.argv[1] = fileURLToPath(${JSON.stringify(runtime.href)});
  await import(${JSON.stringify(runtime.href)});
}
`,
			);
			const wrapped = composeClaudeQuotaStatusLine(
				{ type: "command", command: incumbent },
				{
					node: process.execPath,
					adapter,
					home,
					entryArgs: ["claude-code"],
				},
			);
			if (!wrapped) throw new Error("Expected a composed quota wrapper");
			const input = Buffer.from('{"fixture":"temporary"}\r\n');
			const direct = spawnSync(incumbent, { input });
			const through = spawnSync("/bin/sh", ["-c", wrapped.command], { input });
			expect(direct.signal).toBe("SIGPIPE");
			expect(through.signal).toBe(direct.signal);
			expect(through.status).toBe(direct.status);
			expect(through.stdout).toEqual(direct.stdout);
			expect(through.stderr).toEqual(direct.stderr);
		} finally {
			rmSync(home, { force: true, recursive: true });
		}
	},
);

it("installs the status observer and repairs a legacy registration without overriding the incumbent", () => {
	const home = fixture();
	try {
		const node = process.execPath;
		const hook = join(home, "launcher-v1.mjs");
		const settings = join(home, ".claude", "settings.json");
		const incumbent = join(home, "incumbent.sh");
		const read = () => JSON.parse(readFileSync(settings, "utf8"));
		const save = (value: object) => writeFileSync(settings, JSON.stringify(value));
		mkdirSync(join(home, ".claude"), { mode: 0o700 });
		writeFileSync(incumbent, "#!/bin/sh\ncat\nexit 7\n", { mode: 0o700 });
		// An old or unavailable active runtime cannot advertise the status adapter.
		writeFileSync(hook, "process.exitCode = 1;\n");
		const options = { home, env: {}, node, projectRoot: home, viaLauncher: true };
		const statusLine = { type: "command", command: incumbent, padding: 4 };
		save({ statusLine });
		syncLocalWorktreeHooks("claude-code", hook, options);
		const installed = read();
		expect(installed.statusLine).toEqual({
			...statusLine,
			command: expect.stringContaining("--handoff-quota"),
		});
		const bytes = Buffer.from('{"extra":"fixture"}\r\n');
		const fallback = spawnSync("/bin/sh", ["-c", installed.statusLine.command], { input: bytes });
		expect(fallback.status).toBe(7);
		expect(fallback.stdout).toEqual(bytes);
		expect(claudeQuotaEntryOwned(hook, incumbent, options)).toBe(true);
		expect(claudeQuotaEntryOwned(hook, join(home, "other.sh"), options)).toBe(false);
		const adapter = new URL("../runtime/handoff-quota.mjs", import.meta.url);
		const observed = join(home, "observed.json");
		writeFileSync(
			hook,
			`import { writeFileSync } from 'node:fs';
import { QUOTA_MARKER, QUOTA_PROBE, QUOTA_READY, runClaudeHandoffQuotaEntry } from ${JSON.stringify(adapter.href)};
const [, , hook, family, client, mode, ...args] = process.argv;
if (hook !== 'hook' || family !== 'local-worktree') process.exit(1);
if (client === 'claude-code' && mode === QUOTA_PROBE) process.stdout.write(QUOTA_READY);
if (client === 'claude-code' && mode === QUOTA_MARKER) {
  const result = await runClaudeHandoffQuotaEntry(args, { observe(value) {
    writeFileSync(${JSON.stringify(observed)}, JSON.stringify(value));
  }});
  process.exitCode = result.code;
}`,
		);
		const privateInput = Buffer.from(
			`${JSON.stringify({ ...usage(95), objective: "made-up local text" })}\r\n`,
		);
		const active = spawnSync("/bin/sh", ["-c", installed.statusLine.command], {
			input: privateInput,
		});
		expect(active.status).toBe(7);
		expect(active.stdout).toEqual(privateInput);
		expect(JSON.parse(readFileSync(observed, "utf8"))).toEqual(usage(95));
		save({ ...installed, statusLine: { ...installed.statusLine, padding: 8 } });
		syncLocalWorktreeHooks("claude-code", null, options);
		expect(read().statusLine).toEqual({ ...statusLine, padding: 8 });
		// A legacy profile has trusted ordinary edit hooks and no Handoff compaction handlers.
		const hooks = { ...installed.hooks };
		delete hooks.PreCompact;
		delete hooks.PostCompact;
		save({ hooks, statusLine });
		repairLocalWorktreeHooks("claude-code", hook, options);
		expect(read().hooks).toMatchObject({
			...hooks,
			PreCompact: expect.any(Array),
			PostCompact: expect.any(Array),
		});
		expect(read().statusLine.command).toBe(installed.statusLine.command);
		save({ ...read(), hooks });
		repairLocalWorktreeHooks("claude-code", hook, options);
		expect(read().hooks).toEqual(hooks);
		const override = join(home, "override.sh");
		writeFileSync(override, "#!/bin/sh\ncat\n", { mode: 0o700 });
		save({ ...read(), statusLine: { ...statusLine, command: override } });
		expect(claudeQuotaEntryOwned(hook, incumbent, options)).toBe(false);
		repairLocalWorktreeHooks("claude-code", hook, options);
		syncLocalWorktreeHooks("claude-code", hook, options);
		syncLocalWorktreeHooks("claude-code", null, options);
		expect(read().statusLine).toEqual({ ...statusLine, command: override });
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it("leaves a higher-precedence Claude status line alone", () => {
	const home = fixture();
	try {
		const projectRoot = join(home, "fixture-project");
		const settings = join(home, ".claude", "settings.json");
		const projectSettings = join(projectRoot, ".claude", "settings.local.json");
		const incumbent = join(home, "incumbent.sh");
		mkdirSync(join(home, ".claude"), { mode: 0o700 });
		mkdirSync(join(projectRoot, ".claude"), { recursive: true, mode: 0o700 });
		writeFileSync(incumbent, "#!/bin/sh\ncat\n", { mode: 0o700 });
		const statusLine = { type: "command", command: incumbent };
		const override = { statusLine: { type: "command", command: "printf 'local'" } };
		writeFileSync(settings, JSON.stringify({ statusLine }));
		writeFileSync(projectSettings, JSON.stringify(override));
		syncLocalWorktreeHooks("claude-code", join(home, "local-worktree-hook.mjs"), {
			home,
			env: {},
			projectRoot,
		});
		expect(JSON.parse(readFileSync(settings, "utf8")).statusLine).toEqual(statusLine);
		expect(JSON.parse(readFileSync(projectSettings, "utf8"))).toEqual(override);
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it("honors Claude's primary directory and Git-root overrides after a Local quota install", () => {
	const home = fixture();
	try {
		const root = join(home, "checkout");
		const primaryCwd = join(root, "nested");
		const settings = join(root, ".claude", "settings.local.json");
		const incumbent = join(home, "incumbent.sh");
		const hook = join(home, "launcher-v1.mjs");
		mkdirSync(dirname(settings), { recursive: true, mode: 0o700 });
		mkdirSync(join(primaryCwd, ".claude"), { recursive: true, mode: 0o700 });
		execFileSync("git", ["init", "-q", root]);
		writeFileSync(incumbent, "#!/bin/sh\ncat\n", { mode: 0o700 });
		writeFileSync(
			settings,
			JSON.stringify({ statusLine: { type: "command", command: incumbent } }),
		);
		const options = {
			home,
			env: {},
			scope: { kind: "local" as const, root },
			projectRoot: root,
			primaryCwd,
			viaLauncher: true,
		};
		syncLocalWorktreeHooks("claude-code", hook, options);
		const installed = readFileSync(settings, "utf8");
		expect(claudeQuotaEntryOwned(hook, incumbent, options)).toBe(true);
		const override = JSON.stringify({ statusLine: { type: "command", command: "printf 'local'" } });
		for (const file of [
			join(primaryCwd, ".claude", "settings.local.json"),
			join(root, ".claude", "settings.json"),
		]) {
			writeFileSync(file, override);
			expect(claudeQuotaEntryOwned(hook, incumbent, options)).toBe(false);
			repairLocalWorktreeHooks("claude-code", hook, options);
			expect(readFileSync(file, "utf8")).toBe(override);
			expect(readFileSync(settings, "utf8")).toBe(installed);
			rmSync(file);
		}
		const primarySettings = join(primaryCwd, ".claude", "settings.local.json");
		writeFileSync(primarySettings, override);
		syncLocalWorktreeHooks("claude-code", null, options);
		syncLocalWorktreeHooks("claude-code", hook, options);
		expect(JSON.parse(readFileSync(settings, "utf8")).statusLine.command).toBe(incumbent);
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it("wraps an executable status script and preserves the original bytes and Claude settings", async () => {
	const home = fixture();
	try {
		const script = join(home, "incumbent.sh");
		writeFileSync(script, "#!/bin/sh\ncat\nprintf '\\033[32moriginal\\033[0m\\n'\nexit 7\n", {
			mode: 0o700,
		});
		const settings = {
			type: "command",
			command: "~/incumbent.sh",
			padding: 4,
			refreshInterval: 8,
			hideVimModeIndicator: true,
		};
		const adapter = join(home, "quota.mjs");
		const wrapper = composeClaudeQuotaStatusLine(settings, {
			node: process.execPath,
			adapter,
			home,
			scopeArgs: ["--global"],
		});
		expect(wrapper).toEqual({ ...settings, command: expect.stringContaining("--handoff-quota") });
		expect(wrapper?.command).toContain(script);
		expect(
			composeClaudeQuotaStatusLine(
				{ ...settings, command: "printf original" },
				{ node: process.execPath, adapter, home },
			),
		).toBeUndefined();
		const workspace = { project_dir: home };
		const original = Buffer.from(
			`  ${JSON.stringify({ ...usage(95), workspace, private_text: "made-up private text" })}\r\n`,
		);
		const chunks: Buffer[] = [];
		const observe = vi.fn();
		const output = new Writable({
			write(chunk, _encoding, callback) {
				chunks.push(chunk);
				callback();
			},
		});
		await expect(
			runClaudeQuotaStatusLine(script, {
				input: Readable.from([original.subarray(0, 7), original.subarray(7)]),
				output,
				observe,
			}),
		).resolves.toMatchObject({ code: 7 });
		expect(Buffer.concat(chunks)).toEqual(
			Buffer.concat([original, Buffer.from("\u001b[32moriginal\u001b[0m\n")]),
		);
		expect(observe).toHaveBeenCalledOnce();
		expect(observe).toHaveBeenCalledWith({ ...usage(95), workspace });
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it("advances one verified low quota window and fences replay, stale or mismatched callbacks", async () => {
	const home = fixture();
	try {
		const checkpoint = vi.fn(async () => true);
		const options = { home, sessionRef, scopeRef: "a".repeat(64), now: () => NOW, checkpoint };
		expect(freshClaudeQuota(usage(95), NOW)).toBe(true);
		expect(freshClaudeQuota(usage(89), NOW)).toBe(false);
		expect(freshClaudeQuota(usage(95, NOW / 1_000), NOW)).toBe(false);
		expect(freshClaudeQuota({ ...usage(95), rate_limits: undefined }, NOW)).toBe(false);
		await expect(advanceClaudeQuota(usage(89), options)).resolves.toBeUndefined();
		await expect(
			advanceClaudeQuota({ ...usage(95), session_id: "different-session" }, options),
		).resolves.toBeUndefined();
		await expect(advanceClaudeQuota(usage(95, NOW / 1000), options)).resolves.toBeUndefined();
		expect(checkpoint).not.toHaveBeenCalled();
		await expect(advanceClaudeQuota(usage(95), options)).resolves.toMatchObject({
			window: "five_hour",
			expiresAt: NOW + 60_000,
		});
		await advanceClaudeQuota(usage(97), options);
		expect(checkpoint).toHaveBeenCalledOnce();
		const replayCheckpoint = vi.fn(async () => true);
		await advanceClaudeQuota(usage(98), {
			...options,
			now: () => NOW + 20_000,
			checkpoint: replayCheckpoint,
		});
		expect(replayCheckpoint).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});

it("retries one failed capture with the same event ID only while the first observation is fresh", async () => {
	const home = fixture();
	try {
		let clock = NOW;
		const now = () => clock;
		const checkpoint = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		const options = { home, sessionRef, scopeRef: "b".repeat(64), now, checkpoint };
		const hourReset = (NOW + 3_600_000) / 1000;
		await expect(advanceClaudeQuota(usage(93, hourReset), options)).resolves.toBeUndefined();
		clock += 30_000;
		const unrelated = vi.fn(async () => true);
		await expect(
			advanceClaudeQuota(usage(94, hourReset), {
				...options,
				receiptId: "c".repeat(64),
				checkpoint: unrelated,
			}),
		).resolves.toBeUndefined();
		expect(unrelated).not.toHaveBeenCalled();
		await expect(advanceClaudeQuota(usage(94, hourReset), options)).resolves.toMatchObject({
			window: "five_hour",
			observedAt: NOW,
			expiresAt: NOW + 120_000,
		});
		expect(checkpoint.mock.calls[0][0]).toEqual(checkpoint.mock.calls[1][0]);
		const weekly = {
			session_id: session,
			cwd: "/made-up-checkout",
			rate_limits: { seven_day: { used_percentage: 99, resets_at: (NOW + 86_400_000) / 1000 } },
		};
		const failedWeekly = vi.fn(async () => false);
		await advanceClaudeQuota(weekly, { ...options, checkpoint: failedWeekly });
		clock += 120_000;
		const expiredRetry = vi.fn(async () => true);
		await expect(
			advanceClaudeQuota(weekly, { ...options, checkpoint: expiredRetry }),
		).resolves.toBeUndefined();
		expect(failedWeekly).toHaveBeenCalledOnce();
		expect(expiredRetry).not.toHaveBeenCalled();
	} finally {
		rmSync(home, { force: true, recursive: true });
	}
});
