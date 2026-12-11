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
	handoffHooksRegistered,
	repairLocalWorktreeHooks,
	syncLocalWorktreeHooks,
} from "../runtime/runtime-hooks.mjs";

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

			syncLocalWorktreeHooks("claude-code", null, options);
			const matcher = "^(?:TaskCreate|TaskUpdate)$";
			const hooks = {
				...installed.hooks,
				PostToolUse: installed.hooks.PostToolUse.filter(
					(group: { matcher: string }) => group.matcher !== matcher,
				),
			};
			delete hooks.PreCompact;
			delete hooks.PostCompact;
			save({ hooks, statusLine });
			expect(handoffHooksRegistered("claude-code", hook, { ...options, taskCard: true })).toBe(
				false,
			);
			repairLocalWorktreeHooks("claude-code", hook, options);
			expect(read().hooks.PostCompact[0].hooks[0].command).toBe(command);
			expect(
				read().hooks.PostToolUse.find((group: { matcher: string }) => group.matcher === matcher)
					.hooks[0].command,
			).toBe(command);
			expect(handoffHooksRegistered("claude-code", hook, { ...options, taskCard: true })).toBe(
				true,
			);
			expect(read().statusLine.command).toBe(installed.statusLine.command);
			const removed = { ...read(), hooks: { ...read().hooks, PostToolUse: hooks.PostToolUse } };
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
