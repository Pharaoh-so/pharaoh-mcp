import * as processes from "node:child_process";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import {
	firstCodexSession,
	handoffCheckoutDigest,
	matchingHandoffCheckout,
	nativeExecutable,
	observedLocalCommit,
	standaloneCodexExecutable,
	superviseHandoffWorker,
	workerCommand,
} from "../runtime/handoff-workers.mjs";
import {
	handoffReleaseHost,
	trustedHandoffDestination,
	trustedHandoffProject,
} from "../src/local-host.js";

import { temporaryHome } from "./fixtures/handoff-install.js";

vi.mock("node:fs", async (load) => ({ ...(await load<object>()) }));
vi.mock("node:child_process", async (load) => ({ ...(await load<object>()) }));

it("verifies the project and registered hooks independently for a release host", async () => {
	const home = temporaryHome(),
		dest = join(home, "work");
	expect(handoffReleaseHost().analysis).toHaveProperty("readHandoffCheckout");
	mkdirSync(join(home, ".codex"), { mode: 0o700 });
	writeFileSync(
		join(home, ".codex", "config.toml"),
		'[projects."' + dest + '"]\ntrust_level = "trusted"\n',
		{ mode: 0o600 },
	);
	expect(trustedHandoffProject("codex", dest, home)).toBe(true);
	expect(trustedHandoffProject("codex", dest + "-other", home)).toBe(false);
	expect(trustedHandoffDestination("codex", dest, home)).toBe(false);
});
const git = (...args: string[]) =>
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
function commit(root: string, ...args: string[]) {
	const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
	git("-C", root, ...author, "-c", "commit.gpgsign=false", "commit", ...args);
}

function linkedCheckout(origin: string, destination: string, file?: [string, string]) {
	git("init", "-q", "-b", "main", origin);
	if (file) {
		writeFileSync(join(origin, file[0]), file[1]);
		git("-C", origin, "add", file[0]);
	}
	commit(origin, "--allow-empty", "-qm", "fixture");
	git("-C", origin, "worktree", "add", "--quiet", "--detach", destination);
	return git("-C", origin, "rev-parse", "HEAD");
}

async function workerCheckout() {
	const root = temporaryHome(),
		origin = join(root, "origin"),
		destination = join(root, "isolated");
	const head = linkedCheckout(origin, destination, ["file", "original"]);
	const identity = statSync(destination, { bigint: true });
	const assignment = {
		pin,
		provider: "claude",
		destination,
		origin,
		branch: "HEAD",
		head,
		baseline: await handoffCheckoutDigest(origin),
		destinationIdentity: identity.dev + ":" + identity.ino,
	};
	return { root, origin, destination, assignment };
}

it("checks the reviewed destination and the unchanged origin independently on continuation", async () => {
	const { origin, destination, assignment } = await workerCheckout();
	writeFileSync(join(destination, "file"), "reviewed first edit");
	const continuing = {
		...assignment,
		originBaseline: assignment.baseline,
		baseline: await handoffCheckoutDigest(destination),
	};
	expect(await matchingHandoffCheckout(continuing)).toBe(true);
	writeFileSync(join(origin, "file"), "reviewed first edit");
	expect(await matchingHandoffCheckout(continuing)).toBe(false);
	writeFileSync(join(origin, "file"), "original");
	writeFileSync(join(destination, "file"), "unreviewed second edit");
	expect(await matchingHandoffCheckout(continuing)).toBe(false);
});

it("only accepts a continued worker on the exact reviewed commit", async () => {
	const { assignment, origin, destination } = await workerCheckout();
	commit(destination, "--allow-empty", "-qm", "Fictional first attempt");
	const continued = {
		...assignment,
		originBaseline: assignment.baseline,
		destinationHead: git("-C", destination, "rev-parse", "HEAD"),
		baseline: await handoffCheckoutDigest(destination),
	};
	expect(continued.destinationHead).not.toBe(assignment.head);
	expect(await matchingHandoffCheckout(continued)).toBe(true);
	expect(await matchingHandoffCheckout({ ...continued, head: continued.destinationHead })).toBe(
		false,
	);
	const wrongCommit = { ...continued, destinationHead: assignment.head };
	expect(await matchingHandoffCheckout(wrongCommit)).toBe(false);
	expect(git("-C", origin, "rev-parse", "HEAD")).toBe(assignment.head);
});

it("treats an amended root as no local commit evidence but reports a real Git failure", async () => {
	const { assignment, destination } = await workerCheckout();
	expect(observedLocalCommit(assignment, assignment.head)).toBeUndefined();
	writeFileSync(join(destination, "file"), "amended");
	commit(destination, "--amend", "-qam", "amended");
	const tip = git("-C", destination, "rev-parse", "HEAD");
	expect(tip).not.toBe(assignment.head);
	const observed = {
		...assignment,
		spawnedAt: Date.now() - 5000,
		observedFiles: [["file", createHash("sha256").update("amended").digest("hex")]] as [
			string,
			string,
		][],
	};
	expect(observedLocalCommit(observed, tip)).toBeUndefined();
	expect(() => observedLocalCommit({ ...observed, head: "f".repeat(40) }, tip)).toThrow(
		"local commit inspection failed",
	);
	expect(() =>
		observedLocalCommit({ ...observed, destination: join(destination, "missing") }, tip),
	).toThrow("local commit inspection failed");
});

async function supervisorFixture() {
	const checkout = await workerCheckout();
	const { root, origin, destination, assignment } = checkout;
	const { saveHandoff } = await import("../project-memory/handoff-store.mjs");
	const { runHandoffTasks } = await import("../runtime/handoff-tasks.mjs");
	const { installedHandoffSupervisor, runInstalledHandoffManager } = await import(
		"../runtime/handoff-manager.mjs"
	);
	const taskScope = {
		localInstallation: "a".repeat(64),
		tenantId: "fixture",
		installationId: 17,
		githubRepoId: 44,
		repoAccessEpoch: 1,
		actorId: 67,
		repo: "made-up/fixture",
		branch: "main",
		checkout: "made-up",
	};
	const confirm = vi.fn(async () => true);
	const session = {
		home: root,
		root: origin,
		client: "claude-code" as const,
		taskScope,
		generation: "fixture",
		head: assignment.head,
		canOpen: true,
		current: () => true,
		confirm,
		reconcile: async () => true,
		withConsent: <T>(f: () => T) => f(),
	};
	const access = async () => session;
	const task = saveHandoff(
		taskScope,
		{
			sessionRef: "a".repeat(64),
			eventId: "b".repeat(64),
			cursor: 0,
			checkpoint: {
				objective: "Made-up task",
				baseline: {
					worktreeId: taskScope.checkout,
					branch: taskScope.branch,
					head: assignment.head,
				},
			},
		},
		{ home: root },
	);
	if (task.status !== "saved") throw Error("unsaved fixture");
	const { version } = await runHandoffTasks({ action: "list" }, { access });
	if (!version) throw Error("missing catalog version");
	const launches: string[] = [];
	const deps = {
		access,
		preflight: async () => true,
		wake: async (_run: string, launch: string) => {
			launches.push(launch);
		},
	};
	const runId = randomUUID();
	const dispatch = () =>
		runInstalledHandoffManager(
			{
				action: "dispatch",
				provider: "claude-code",
				version,
				runId,
				selection: [{ pin: task.pin, destination }],
			},
			deps,
		);
	const status = () => runInstalledHandoffManager({ action: "status", runId }, deps);
	const retry = () => runInstalledHandoffManager({ action: "retry", runId }, deps);

	const executable = join(root, "claude");
	const marker = join(root, "started");
	writeFileSync(
		executable,
		`#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)},"started")`,
		{ mode: 0o700 },
	);
	const supervisor = (launch: string, bind?: () => void) =>
		installedHandoffSupervisor(launch, access, {
			authorized: (id) => id === launch,
			verifyEvent: () => true,
			verifyInstallation: () => ({
				trustedCheckout: true,
				hooksVerified: true,
				binDirectory: root,
				verifiedExecutable: executable,
				bind,
			}),
			verifyBaseline: matchingHandoffCheckout,
			openLaunchChannel: () => ({ environment: {}, close() {} }),
		});
	const settle = (action: "review" | "handback") =>
		runInstalledHandoffManager({ action, runId, pin: task.pin }, deps);
	const signal = new AbortController().signal;
	const manager = { confirm, dispatch, launches, status, retry, settle };
	return { checkout, manager, supervisor, signal, marker, executable };
}

it.each([
	["tracked", "outside"],
	["ignored", "outside"],
	["tracked", "dangling"],
	["ignored", "dangling"],
])("blocks %s symlinks with %s targets after binding", async (kind, target) => {
	const { checkout, manager, supervisor, signal, marker } = await supervisorFixture();
	const { root, origin, destination } = checkout;
	const { dispatch, launches, status, retry } = manager;
	writeFileSync(join(origin, ".git/info/exclude"), "cache\n");
	const cache = join(destination, "cache");
	mkdirSync(cache);
	// For a tracked link, change its resolution outside the tree so its own bytes stay fixed.
	const tracked = kind === "tracked";
	const route = tracked ? join(root, "route") : join(cache, "link");
	if (tracked) {
		for (const tree of [origin, destination]) {
			symlinkSync(route, join(tree, "alias"));
			git("-C", tree, "add", "alias");
		}
	}
	const safe = join(cache, "safe");
	writeFileSync(safe, "fixture");
	symlinkSync(safe, route);
	expect((await dispatch()).status).toBe("ok");
	const bind = vi.fn(() => {
		if (target === "dangling") rmSync(safe);
		else {
			rmSync(route);
			symlinkSync(join(origin, "file"), route);
		}
	});
	const launch = launches[0];
	await expect(superviseHandoffWorker(launch, supervisor(launch, bind), signal)).rejects.toThrow(
		"checkout",
	);
	expect(bind).toHaveBeenCalledOnce();
	expect(await handoffCheckoutDigest(destination)).toBe(await handoffCheckoutDigest(origin));
	expect(existsSync(marker)).toBe(false);
	expect(readFileSync(join(origin, "file"), "utf8")).toBe("original");
	expect(await status()).toMatchObject({ tasks: [{ writerReleased: true, exited: false }] });
	rmSync(route);
	symlinkSync(join(destination, "file"), route);
	if (tracked && target === "outside") {
		// Valid internal links can exceed the old first-match buffer in aggregate.
		for (let i = 0; i < 400; i++) symlinkSync("../file", join(cache, "x".repeat(170) + "\n" + i));
	}
	expect((await retry()).status).toBe("ok");
	await superviseHandoffWorker(launches[1], supervisor(launches[1]), signal);
	expect(existsSync(marker)).toBe(true);
});

it("rejects an incomplete scan even if the hard link becomes an internal symlink", async () => {
	const { origin, destination, assignment } = await workerCheckout();
	const shared = join(destination, "shared");
	writeFileSync(join(origin, ".git/info/exclude"), "shared\n");
	linkSync(join(origin, "file"), shared);
	// Replace the entry only once find has reported it, before the consumer sees the bytes.
	const read = Readable.prototype.read;
	const spy = vi.spyOn(Readable.prototype, "read");
	onTestFinished(() => spy.mockRestore());
	spy.mockImplementation(function (this: Readable, size) {
		const bytes = read.call(this, size);
		if (Buffer.isBuffer(bytes) && bytes.includes("./shared")) {
			rmSync(shared);
			symlinkSync("file", shared);
		}
		return bytes;
	});
	const matches = await matchingHandoffCheckout(assignment);
	expect(realpathSync(shared)).toBe(join(destination, "file"));
	expect(matches).toBe(false);
});

it("permits retry after the OS rejects a worker before startup", async () => {
	const { manager, supervisor, signal, marker, executable } = await supervisorFixture();
	const { dispatch, launches, status, retry } = manager;
	const workerStarted = vi.fn();
	const run = (id: string) => {
		const service = { ...supervisor(id), workerStarted };
		return superviseHandoffWorker(id, service, signal);
	};
	expect((await dispatch()).status).toBe("ok");
	chmodSync(executable, 0o600);
	await expect(run(launches[0])).rejects.toMatchObject({ code: "EACCES" });
	expect(existsSync(marker)).toBe(false);
	expect(await status()).toMatchObject({
		tasks: [{ failure: "preflight_failed", writerReleased: true, exited: false }],
	});
	expect(workerStarted).not.toHaveBeenCalled();
	chmodSync(executable, 0o700);
	expect(await retry()).toMatchObject({ tasks: [{ phase: "reserved", writerReleased: false }] });
	expect(launches).toHaveLength(2);
	expect(launches[1]).not.toBe(launches[0]);
	await run(launches[1]);
	expect(workerStarted).toHaveBeenCalledOnce();
	expect(existsSync(marker)).toBe(true);
	expect(await status()).toMatchObject({ tasks: [{ exited: true, writerReleased: false }] });
});

it.each([
	"tracked",
	"ignored",
])("releases a rejected %s hard link before spawn and fences a real attempt until handback", async (kind) => {
	const { checkout, manager, supervisor, signal, marker } = await supervisorFixture();
	const { origin, destination, assignment } = checkout;
	const { confirm, dispatch, launches, status, retry, settle } = manager;
	const name = kind === "tracked" ? "file" : "node_modules/.cache/ignored";
	if (kind === "ignored") {
		writeFileSync(join(origin, ".git/info/exclude"), "node_modules/\n");
		for (const dir of [origin, destination])
			mkdirSync(join(dir, "node_modules/.cache"), { recursive: true });
		writeFileSync(join(origin, name), "original");
		writeFileSync(join(destination, name), "isolated");
	}
	const share = () => {
		rmSync(join(destination, name));
		linkSync(join(origin, name), join(destination, name));
	};
	const isolate = () => {
		rmSync(join(destination, name));
		copyFileSync(join(origin, name), join(destination, name));
	};
	expect(await matchingHandoffCheckout(assignment)).toBe(true);
	share();
	expect(await handoffCheckoutDigest(destination)).toBe(assignment.baseline);
	expect(await dispatch()).toMatchObject({ status: "stale" });
	expect(launches).toEqual([]);
	isolate();
	expect(await dispatch()).toMatchObject({ status: "ok", tasks: [{ phase: "reserved" }] });
	const rejected = supervisor(launches[0]);
	await expect(
		superviseHandoffWorker(
			launches[0],
			{
				...rejected,
				async admitSpawn(...args) {
					const admitted = await rejected.admitSpawn(...args);
					if (admitted) {
						const watcher = rejected as typeof rejected & {
							continueSupervision(): Promise<boolean>;
						};
						const count = confirm.mock.calls.length;
						const now = performance.now();
						const clock = vi.spyOn(performance, "now");
						try {
							// Four processes at 1.5 s per tick must leave room for management
							// and edit traffic within the tenant's 100 units per minute.
							for (let i = 1; i <= 40; i++) {
								clock.mockReturnValue(now + i * 1500);
								expect(await watcher.continueSupervision()).toBe(true);
							}
							expect(confirm.mock.calls.length - count).toBeLessThanOrEqual(4);
							expect(confirm.mock.calls.length).toBeGreaterThan(count);
							clock.mockReturnValue(now + 90000);
							const overQuota = Object.assign(new Error("busy"), {
								status: 429,
								retryAfterMs: 90_000,
							});
							confirm.mockRejectedValueOnce(overQuota);
							await expect(watcher.continueSupervision()).rejects.toBe(overQuota);
							// A refused check invalidates the last confirmation immediately.
							confirm.mockResolvedValueOnce(false);
							await expect(watcher.continueSupervision()).rejects.toThrow("authority");
						} finally {
							clock.mockRestore();
						}
						share();
					}
					return admitted;
				},
			},
			signal,
		),
	).rejects.toThrow("checkout");
	expect(existsSync(marker)).toBe(false);
	expect(readFileSync(join(origin, name), "utf8")).toBe("original");
	expect(await status()).toMatchObject({
		paused: true,
		tasks: [
			{ phase: "cancelled", failure: "preflight_failed", writerReleased: true, exited: false },
		],
	});
	expect((await retry()).status).not.toBe("ok");
	expect(launches).toHaveLength(1);
	isolate();
	expect(await retry()).toMatchObject({
		paused: false,
		tasks: [{ phase: "reserved", writerReleased: false }],
	});
	expect(launches).toHaveLength(2);
	expect(launches[1]).not.toBe(launches[0]);
	const attempted = supervisor(launches[1]);
	let deliverExit: (() => unknown) | undefined;
	await expect(
		superviseHandoffWorker(
			launches[1],
			{
				...attempted,
				recordExit(...args) {
					deliverExit = () => attempted.recordExit(...args);
					throw Error("deferred exit");
				},
			},
			signal,
		),
	).rejects.toThrow("deferred exit");
	expect(existsSync(marker)).toBe(true);
	expect(await status()).toMatchObject({
		paused: true,
		tasks: [
			{ phase: "claimed", failure: "supervision_uncertain", writerReleased: false, exited: false },
		],
	});
	expect((await retry()).status).not.toBe("ok");
	expect(launches).toHaveLength(2);
	if (!deliverExit) throw Error("missing exit");
	await deliverExit();
	expect((await settle("handback")).status).not.toBe("ok");
	expect((await settle("review")).status).toBe("ok");
	// Let the entry check pass, then edit after hashing but before the transfer.
	const tree = kind === "tracked" ? destination : origin;
	const changed = join(tree, "file");
	confirm.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
		writeFileSync(changed, "changed during confirmation");
		return true;
	});
	const stale = await settle("handback");
	expect(readFileSync(changed, "utf8")).toBe("changed during confirmation");
	expect(git("-C", tree, "rev-parse", "HEAD")).toBe(assignment.head);
	expect(stale.status).toBe("blocked");
	expect(await status()).toMatchObject({ tasks: [{ writerReleased: false, phase: "claimed" }] });
	writeFileSync(changed, "original");
	expect(await settle("handback")).toMatchObject({
		tasks: [{ phase: "returned", writerReleased: true, exited: true }],
	});
}, 15000);

it.each([
	["0.177.1-aarch64-apple-darwin/bin/codex", true],
	["0.177.3-aarch64-apple-darwin/bin/codex", true],
	["0.177.3-aarch64-apple-darwin/bin/other", false],
	["0.177.3-x86_64-apple-darwin/bin/codex", false],
	["0.177.3-aarch64-unknown-linux-gnu/bin/codex", false],
	["0.177.3-aarch64-apple-darwin/extra/bin/codex", false],
	["0.177.3-aarch64-apple-darwin-extra/bin/codex", false],
	["../other/0.177.3-aarch64-apple-darwin/bin/codex", false],
] as const)("checks the resolved standalone installation %s", (suffix, valid) => {
	const home = temporaryHome();
	const executable = join(home, ".codex/packages/standalone/releases", suffix);
	mkdirSync(join(executable, ".."), { recursive: true });
	writeFileSync(executable, "fictional", { mode: 0o755 });
	const binDirectory = join(home, ".local/bin");
	mkdirSync(binDirectory, { recursive: true });
	symlinkSync(executable, join(binDirectory, "codex"));
	expect(standaloneCodexExecutable(home, "darwin", "arm64")).toEqual(
		valid ? { binDirectory, verifiedExecutable: executable } : undefined,
	);
});

const bin = dirname(process.execPath);
const prefix = dirname(bin);
const home = "/fixture-home";
const app = "/Applications/Codex.app/Contents/Resources/codex";
const standalone = join(
	home,
	".codex/packages/standalone/releases/0.177.3-aarch64-apple-darwin/bin/codex",
);
const claude = join(home, ".local/share/claude/versions/1.2.3");
const npm = join(prefix, "lib/node_modules/@openai/codex/bin/codex.js");
it.each([
	[join(home, ".local/bin/codex"), standalone, home],
	[app, app, "/"],
	[join(bin, "codex"), npm, "/"],
	[join(bin, "codex"), npm, prefix],
	[join(home, ".local/bin/claude"), claude, home],
])("checks the full resolved installation %s → %s through %s", (command, executable, anchor) => {
	vi.stubEnv("HOME", anchor === prefix ? prefix : home);
	const resolve = () =>
		executable === standalone
			? standaloneCodexExecutable(home, "darwin", "arm64")
			: nativeExecutable(executable === claude ? "claude-code" : "codex", "darwin");
	let target = executable;
	const paths = vi.spyOn(fs, "realpathSync").mockImplementation(((path: string) => {
		if (path === command) return target;
		if (path === anchor) return path;
		throw Error("No other fixture candidate");
	}) as typeof realpathSync);
	let unsafe = "";
	let foreign = false;
	const metadata = { gid: 0, mode: 0o775, ino: 1 };
	const stats = vi.spyOn(fs, "statSync").mockImplementation(((path: string) => ({
		isFile: () => path === target,
		isDirectory: () => path !== target,
		...metadata,
		uid: path === unsafe && foreign ? (process.getuid?.() ?? 0) + 1 : 0,
		mode: path === unsafe && !foreign ? metadata.mode : 0o755,
	})) as unknown as typeof statSync);
	try {
		expect(resolve()).toEqual({
			binDirectory: dirname(command),
			verifiedExecutable: executable,
			...(command === app && { currentExecutable: expect.any(Function) }),
		});
		target += "-wrong";
		expect(resolve()).toBeUndefined();
		target = executable;
		for (unsafe = executable; ; unsafe = dirname(unsafe)) {
			foreign = false;
			expect(resolve(), `writable ${unsafe}`).toBeUndefined();
			foreign = true;
			expect(resolve(), `foreign ${unsafe}`).toBeUndefined();
			if (unsafe === anchor) break;
			expect(dirname(unsafe)).not.toBe(unsafe);
		}
		if (command === app) {
			unsafe = "/Applications";
			foreign = false;
			metadata.gid = 80;
			const installed = resolve();
			expect(installed?.verifiedExecutable).toBe(app);
			expect(installed?.currentExecutable?.()).toBe(true);
			const opened = statSync(app, { bigint: true });
			expect(installed?.currentExecutable?.(opened)).toBe(true);
			expect(installed?.currentExecutable?.({ ...opened, ino: 0n })).toBe(false);
			expect(nativeExecutable("codex", "linux")).toBeUndefined();
			metadata.mode = 0o777;
			expect(resolve()).toBeUndefined();
			expect(installed?.currentExecutable?.()).toBe(false);
			metadata.mode = 0o775;
			metadata.ino++;
			expect(installed?.currentExecutable?.()).toBe(false);
			unsafe = "/Applications/Codex.app";
			expect(resolve()).toBeUndefined();
		}
	} finally {
		stats.mockRestore();
		paths.mockRestore();
		vi.unstubAllEnvs();
	}
});

const fixtureThread = "c31ae5b5-0769-45b4-a2ce-3012d23fc7e0";
const startEvent = JSON.stringify({ type: "thread.started", thread_id: fixtureThread });
it.each([
	"",
	"garbage",
	"x".repeat(4097),
	'{"type":"thread.started","thread_id":3}',
	'{"type":"message","type":"thread.started","thread_id":"' + fixtureThread + '"}',
	'{"type":"message"}\n' + startEvent,
])("rejects unverified first control record %#", async (first) => {
	await expect(firstCodexSession(Readable.from([Buffer.from(first + "\n")]))).rejects.toThrow(
		"unverified native startup",
	);
});
it("accepts a split first control event and discards subsequent output", async () => {
	expect(
		await firstCodexSession(
			Readable.from([
				Buffer.from(startEvent.slice(0, 3)),
				Buffer.from(startEvent.slice(3) + "\nprivate output"),
			]),
		),
	).toBe(fixtureThread);
});
const pin = "ab".repeat(16);
it.each(["claude", "codex"])("opens the exact revision on the first %s prompt", (provider) => {
	const command = workerCommand(provider, pin);
	expect(command.args.at(-1)).toBe(`Pharaoh handoff resume ${pin}`);
	expect(command.file).toBe(provider);
});
it("rejects custom commands and malformed pins", () => {
	expect(() => workerCommand("/bin/sh", pin)).toThrow();
	expect(() => workerCommand("codex", `${pin.slice(1)}\n`)).toThrow();
});

it.each([
	"claude",
	"codex",
])("supervises a disposable %s executable and records its observed exit", async (provider) => {
	// Stage in the checkout's private fixture, outside shared temporary directories.
	const root = realpathSync(mkdtempSync(join(process.cwd(), ".fictional-worker-")));
	const users = join(root, "Users");
	const home = join(users, "fixture");
	vi.stubEnv("HOME", home);
	try {
		writeFileSync(join(root, "package.json"), '{"type":"commonjs"}');
		mkdirSync(users, { mode: 0o755 });
		mkdirSync(home, { mode: 0o700 });
		const destination = join(root, "willow");
		const origin = join(root, "origin");
		const head = linkedCheckout(origin, destination, ["fixture.txt", "made-up data"]);
		const baseline = await handoffCheckoutDigest(origin);
		const binDirectory = join(root, "clients");
		mkdirSync(binDirectory);
		const verifiedExecutable = join(binDirectory, provider);
		writeFileSync(
			verifiedExecutable,
			`#!${process.execPath}\nrequire("node:fs").writeFileSync("argv.json", JSON.stringify(process.argv.slice(2)));
console.log(${JSON.stringify(startEvent)});
const descendant = require("node:child_process").spawn("/bin/sh", ["-c", "sleep 0.15 && touch descendant-finished"], {stdio:"ignore", detached:true});
descendant.unref();process.exitCode = 7;\n`,
			{ mode: 0o700 },
		);
		let exit: unknown;
		const currentExecutable = vi.fn(() => true);
		const flags = { trustedCheckout: true, hooksVerified: true, currentExecutable };
		const service = {
			claim: async () => ({ provider, pin, destination, origin, baseline, head, branch: "HEAD" }),
			verifyInstallation: async () => ({ ...flags, binDirectory, verifiedExecutable }),
			verifyBaseline: async () => true,
			expectSession: async () => true,
			admitSpawn: async () => true,
			recordFailure: async () => {},
			openLaunchChannel: async () => ({ environment: {}, close: async () => {} }),
			recordExit: async (_assignment: unknown, result: unknown, coverage: unknown) => {
				exit = { result, coverage };
			},
		};
		const signal = new AbortController().signal;
		const run = (deps = service) => superviseHandoffWorker("fictional", deps, signal);
		await expect(run({ ...service, verifyBaseline: async () => false })).rejects.toThrow(
			"preflight",
		);
		currentExecutable.mockReturnValueOnce(false);
		await expect(run()).rejects.toThrow("unverified native client");
		expect(existsSync(join(destination, "argv.json"))).toBe(false);
		const staged = () => readdirSync(home).filter((name) => name.startsWith(".pharaoh-worker-"));
		expect(staged()).toEqual([]);
		if (provider === "codex") {
			// Swap the fixture at the spawn boundary. Let the normal checkout checks run.
			const original = readFileSync(verifiedExecutable);
			const spawn = processes.spawn;
			let invoked = "";
			let bytes: Buffer | undefined;
			const intercepted = vi.spyOn(processes, "spawn").mockImplementation((command, ...args) => {
				if (!command.startsWith(root + "/")) return spawn(command, ...args);
				rmSync(verifiedExecutable);
				writeFileSync(verifiedExecutable, "inert replacement");
				invoked = command;
				bytes = readFileSync(command);
				expect(statSync(dirname(command)).mode & 0o077).toBe(0);
				expect(statSync(command).mode & 0o777).toBe(0o500);
				throw Error("mock launch");
			});
			const create = vi.spyOn(fs, "mkdtempSync");
			try {
				// A private home does not protect its own entry in a writable parent.
				chmodSync(users, 0o775);
				await expect(run()).rejects.toThrow("unverified native client");
				expect(create).not.toHaveBeenCalled();
				chmodSync(users, 0o755);
				currentExecutable.mockImplementationOnce(() => {
					chmodSync(users, 0o775);
					return true;
				});
				await expect(run()).rejects.toThrow("unverified native client");
				expect(create).toHaveBeenCalledOnce();
				expect(staged()).toEqual([]);
				expect(invoked).toBe("");
				chmodSync(users, 0o755);
				chmodSync(home, 0o750);
				await expect(run()).rejects.toThrow("mock launch");
				expect(bytes).toEqual(original);
				expect(invoked).not.toBe(verifiedExecutable);
				expect(existsSync(dirname(invoked))).toBe(false);
			} finally {
				create.mockRestore();
				intercepted.mockRestore();
				rmSync(verifiedExecutable);
				writeFileSync(verifiedExecutable, original, { mode: 0o700 });
			}
		}
		writeFileSync(join(destination, "untracked-note.txt"), "fictional");
		await expect(run()).rejects.toThrow("checkout mismatch");
		rmSync(join(destination, "untracked-note.txt"));
		writeFileSync(join(destination, "fixture.txt"), "staged only");
		execFileSync("git", ["-C", destination, "add", "fixture.txt"]);
		writeFileSync(join(destination, "fixture.txt"), "made-up data");
		await expect(run()).rejects.toThrow("checkout mismatch");
		execFileSync("git", ["-C", destination, "restore", "--staged", "fixture.txt"]);
		await run();
		expect(staged()).toEqual([]);
		const argv = JSON.parse(readFileSync(join(destination, "argv.json"), "utf8"));
		expect(argv).toEqual(workerCommand(provider, pin, argv[1]).args);
		for (let i = 0; i < 100 && !existsSync(join(destination, "descendant-finished")); i++)
			await delay(10);
		expect(existsSync(join(destination, "descendant-finished"))).toBe(true);
		expect(exit).toEqual({
			result: { code: 7, exitSignal: null },
			coverage: { coverage: "partial" },
		});
	} finally {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
});

it("a detached supervisor completes after coordinator death and ignores a repeated wake", async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "fictional-supervisor-")));
	try {
		const origin = join(root, "source");
		const destination = join(root, "willow");
		const head = linkedCheckout(origin, destination);
		const assignment = {
			origin,
			destination,
			pin,
			provider: "codex",
			baseline: await handoffCheckoutDigest(origin),
			branch: "HEAD",
			head,
		};
		const runtime = join(root, "runtime");
		mkdirSync(runtime);
		copyFileSync(
			new URL("../runtime/handoff-workers.mjs", import.meta.url),
			join(runtime, "handoff-workers.mjs"),
		);
		symlinkSync(
			fileURLToPath(new URL("../project-memory", import.meta.url)),
			join(root, "project-memory"),
			"dir",
		);
		const marker = join(root, "exit.json");
		const starts = join(root, "starts");
		const handle = randomUUID();
		const executable = join(root, "codex");
		writeFileSync(
			executable,
			`#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(starts)},"started\\n");console.log(${JSON.stringify(startEvent)});\n`,
			{ mode: 0o700 },
		);
		copyFileSync(
			new URL("../runtime/runtime-scope.mjs", import.meta.url),
			join(runtime, "runtime-scope.mjs"),
		);
		mkdirSync(join(root, "dist"));
		writeFileSync(
			join(root, "dist", "index.js"),
			`
			import {writeFileSync,renameSync} from "node:fs";
			import {monitorHandoffWorker} from "../runtime/handoff-workers.mjs";
			const [, , command, mode, id] = process.argv;
			if(command!=="handoff" || mode!=="--supervise") throw Error("wrong command");
			function publish(exit) {
				const file = ${JSON.stringify(marker)};
				const temp = file + "." + process.pid;
				writeFileSync(temp,JSON.stringify(exit),{flag:"wx"});
				renameSync(temp,file);
			}
			await monitorHandoffWorker(id, fixtureService(id));
			function fixtureService(id){
				if(id!==${JSON.stringify(handle)})throw new Error("wrong launch");
				return {
					continueSupervision:()=>true,
					claim:()=>{try{writeFileSync(${JSON.stringify(join(root, "claim"))},id,{flag:"wx"});}
						catch(e){if(e.code==="EEXIST")return; throw e;}return ${JSON.stringify(assignment)};},
					verifyInstallation:()=>({trustedCheckout:true,hooksVerified:true,binDirectory:${JSON.stringify(root)},verifiedExecutable:${JSON.stringify(executable)}}),
					verifyBaseline:()=>true,expectSession:()=>true,admitSpawn:()=>true,openLaunchChannel:()=>({environment:{},close:()=>{}}),
					recordExit:(_,exit)=>publish(exit),
					recordFailure:()=>publish({failed:true})
				};
			}
		`,
		);
		const entry = pathToFileURL(join(runtime, "handoff-workers.mjs")).href;
		const coordinator = `import {wakeHandoffSupervisor as wake} from ${JSON.stringify(entry)};await wake("run",${JSON.stringify(handle)});`;
		const lost = spawnSync(
			process.execPath,
			["--input-type=module", "-e", `${coordinator}process.kill(process.pid,"SIGKILL");`],
			{ cwd: root },
		);
		expect(lost.signal).toBe("SIGKILL");
		execFileSync(process.execPath, ["--input-type=module", "-e", coordinator], { cwd: root });
		for (let i = 0; i < 200 && !existsSync(marker); i++) await delay(10);
		expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({ code: 0, exitSignal: null });
		expect(readFileSync(starts, "utf8")).toBe("started\n");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

it.each(["codex", "claude-code"] as const)(
	"dispatches through release registration and detached supervision for %s",
	(client) => installedWorker(client, "global"),
	30000,
);

it.each([
	["claude-code", "local"],
	["codex", "refresh"],
	["codex", "delayed binding"],
	["claude-code", "outage"],
] as const)(
	"recovers an installed %s worker across %s",
	(client, scenario) => installedWorker(client, scenario),
	60000,
);

async function installedWorker(
	client: "codex" | "claude-code",
	scenario: "global" | "local" | "refresh" | "outage" | "delayed binding",
) {
	const local = scenario === "local";
	const delayed = scenario === "delayed binding";
	const checkRefusal = client === "codex" && scenario === "global";
	const refresh = scenario === "refresh" || scenario === "outage";
	const { buildHookHost, handoffFixtureAnalyzer } = await import("./fixtures/memory-runtime.js");
	const { configureClients, scopeInstallTargets } = await import("../src/client-install.js");
	const { syncLocalWorktreeHooks } = await import("../runtime/runtime-hooks.mjs");
	const { cpSync, renameSync } = await import("node:fs");
	const { parse, stringify } = await import("smol-toml");
	const home = temporaryHome();
	const { source, installed, dist } = buildHookHost(home);
	const { proxyRoot } = handoffFixtureAnalyzer();
	cpSync(join(source, "runtime"), join(installed, "runtime"), { recursive: true });
	const entry = join(dist, "index.js");
	const profile =
		client === "codex" ? join(home, ".codex", "config.toml") : join(home, ".claude.json");
	const settings = { home, env: {} };
	const hook = join(installed, "runtime/local-worktree-hook.mjs");
	function register(folder?: string) {
		const scope = folder ? { kind: "local" as const, root: folder } : undefined;
		const target = { client, path: profile };
		const targets = scope ? scopeInstallTargets([{ ...target, cli: "claude" }], scope) : [target];
		const args = scope
			? [entry, "--install-scope", "local", "--install-root", scope.root]
			: [entry];
		const launch = { command: process.execPath, args };
		expect(configureClients(targets, launch, settings)[0].status).toBe("configured");
		syncLocalWorktreeHooks(client, hook, { ...settings, scope });
	}
	if (!local) register();
	const root = join(home, "fictional-root"),
		dest = join(home, "fictional-destination");
	linkedCheckout(root, dest);
	git("-C", root, "remote", "add", "origin", "https://github.com/example/handoff-fixture.git");
	if (local) {
		writeFileSync(join(root, ".git/info/exclude"), ".claude/\n");
		for (const folder of [root, dest]) register(folder);
	}
	const target =
		(process.arch === "arm64" ? "aarch64" : "x86_64") +
		(process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-gnu");
	const executable =
		client === "codex"
			? join(home, `.codex/packages/standalone/releases/0.177.1-${target}/bin/codex`)
			: join(home, ".local/share/claude/versions/0.0.1");
	mkdirSync(dirname(executable), { recursive: true });
	mkdirSync(join(home, ".local/bin"), { recursive: true });
	symlinkSync(executable, join(home, ".local/bin", client === "codex" ? "codex" : "claude"));
	const marker = join(home, "fictional-invocations");
	writeFileSync(
		executable,
		`#!${process.execPath}
		(async()=>{
			const fs=require("node:fs"), args=process.argv.slice(2);
			const client=${JSON.stringify(client)};
			const editing=args[0]==="--fixture-hook";
			const session_id=client==="codex"?require("node:crypto").randomUUID():args[1];
			if(!editing) fs.appendFileSync(${JSON.stringify(marker)},JSON.stringify(args)+"\\n");
			if(!editing && client==="codex") console.log(JSON.stringify({type:"thread.started",thread_id:session_id}));
			const {runHook}=await import(${JSON.stringify(pathToFileURL(join(installed, "runtime/local-worktree-hook.mjs")).href)});
			const {handoffReleaseHost}=await import(${JSON.stringify(pathToFileURL(join(dist, "local-host.js")).href)});
			const release=handoffReleaseHost();
			const input=editing?JSON.parse(args[1]):{cwd:process.cwd(),session_id,turn_id:"made-up-turn",prompt_id:"made-up-turn",hook_event_name:"UserPromptSubmit",prompt:args.at(-1)};
			const open=(handoffFetch=release.fetcher)=>runHook(client,async()=>release.analysis,{handoffFetch,home:process.env.HOME,env:{},argv:${JSON.stringify(local ? ["--install-scope", "local", "--install-root", dest] : [])},readInput:async()=>input});
			if(editing){
				if(${checkRefusal}){
					const decision=async(fetcher)=> (await open(fetcher))?.hookSpecificOutput?.permissionDecision;
					const refused=await decision(async()=>new Response(null,{status:404}));
					// The assigned session is still running when its five-minute turn grant expires.
					const now=Date.now;
					Date.now=()=>now()+6*60000;
					const expired=await decision();
					const root=input.cwd;
					input.cwd=require("node:path").join(root,"d/".repeat(36));
					fs.mkdirSync(input.cwd,{recursive:true});
					const {resolveFeedCheckout}=await import(${JSON.stringify(pathToFileURL(join(installed, "runtime/feed-identity.mjs")).href)});
					const walked=resolveFeedCheckout(input.cwd);
					const resolved=release.analysis.resolveLocalCheckout(input.cwd,release.analysis.installedLocalAnalyzer().reader).checkout?.root===root;
					const deep=await decision();
					delete input.turn_id;
					const missing=await decision();
					const tool=input.tool_input;
					delete input.tool_input;
					const malformed=await decision();
					input.tool_input=tool;
					input.session_id=require("node:crypto").randomUUID();
					const unrelated=await decision();
					fs.writeFileSync(${JSON.stringify(marker + "-refusal")},JSON.stringify({refused,expired,walked,resolved,deep,missing,malformed,unrelated}));
					return;
				}
				if((await open())?.hookSpecificOutput?.permissionDecision==="deny") throw Error("edit not admitted");
				return;
			}
			if (${local}) {
				const dir=${JSON.stringify(join(home, ".pharaoh/project-memory-client/handoff-v1"))};
				const file=require("node:path").join(dir,fs.readdirSync(dir).find(n=>n.startsWith("route-")));
				const raw=fs.readFileSync(file,"utf8");
				fs.writeFileSync(file,JSON.stringify({...JSON.parse(raw),installation:"f".repeat(64)}));
				const denied=await open();
				if(JSON.parse(denied?.hookSpecificOutput?.additionalContext || "null")?.status!=="unavailable") throw Error("altered route accepted");
				fs.writeFileSync(file,raw);
			}
			const result=await open();
			const outcome=JSON.parse(result?.hookSpecificOutput?.additionalContext || "null");
			fs.writeFileSync(${JSON.stringify(marker + "-opened")},outcome?.status==="available"?"opened":outcome?.status==="unavailable"?"unavailable":"missing");
			if(${delayed || checkRefusal}&&outcome?.status==="available"){
				// Native hooks run in separate processes. Give each its actual process deadline.
				const edit=()=>require("node:child_process").execFileSync(process.execPath,[__filename,"--fixture-hook",JSON.stringify(input)],{timeout:9000});
				if(${delayed}){
					input.cwd=require("node:path").join(input.cwd,"d/".repeat(36));
					fs.mkdirSync(input.cwd,{recursive:true});
					process.chdir(input.cwd);
				}
				delete input.prompt;
				Object.assign(input,{hook_event_name:"PreToolUse", tool_name:"apply_patch", tool_use_id:"fictional-patch",tool_input:{command:"*** Begin Patch\\n*** Add File: target.ts\\n+export const example = 1;\\n*** End Patch"}});
				edit();
				if(${checkRefusal}) return;
				fs.writeFileSync("target.ts","export const example = 1;\\n");
				Object.assign(input,{hook_event_name:"PostToolUse",tool_response:"Success. Updated the following files:\\nA target.ts"});
				edit();
			}
			if(${refresh}&&outcome?.status==="available"){
				const file=${JSON.stringify(join(home, ".pharaoh/credentials.json"))};
				fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file)),access_token:"made-up-new"}));
				if(${scenario === "outage"}) fs.writeFileSync(${JSON.stringify(marker + "-offline")},"offline");
			}
		})().catch(()=>{process.exitCode=1});
		`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(home, ".pharaoh/credentials.json"),
		JSON.stringify({
			access_token: "fixture-access",
			refresh_token: "fixture-refresh",
			expires_at: new Date(Date.now() + (checkRefusal ? 600000 : 300000)).toISOString(),
			sse_url: "https://mcp.pharaoh.so/sse",
		}),
		{ mode: 0o600 },
	);
	// The disposable installation uses its real registration, native trust and safe
	// executable resolver. Only the external account endpoint and analyzer install
	// location are replaced in this copy of the release host.
	renameSync(join(dist, "local-host.js"), join(dist, "fixture-release.js"));
	writeFileSync(
		join(dist, "local-host.js"),
		`
		import {handoffReleaseHost as actual} from "./fixture-release.js";
        import {existsSync,writeFileSync} from "node:fs";
        if (process.argv[2] === "handoff" && process.argv[3] === "--supervise") {
            process.once("exit", () => writeFileSync(${JSON.stringify(marker + "-supervisor-exited")}, "exited"));
        }
		export * from "./fixture-release.js";
		let delayedBinding=false, backgroundRequests=0;
		export function handoffReleaseHost(){
			const host=actual();
			return {...host,analysis:{...host.analysis,installedLocalAnalyzer:()=>host.analysis.installedLocalAnalyzer(${JSON.stringify(proxyRoot)})},fetcher:async(url,request)=>{
				if(String(url)!=="https://mcp.pharaoh.so/api/project-memory/handoff/authority" || JSON.parse(request.body).repo!=="example/handoff-fixture") throw Error("unexpected fixture request");
				if(existsSync(${JSON.stringify(marker + "-offline")})) throw Error("fixture offline");
				if(${delayed} && process.argv[3]==="--supervise" && !delayedBinding && existsSync(${JSON.stringify(marker)})){
					delayedBinding=true;
					await new Promise(resolve=>setTimeout(resolve,3400));
				}
				if(${delayed} && request.headers["X-Pharaoh-Handoff-Priority"]==="background" && ++backgroundRequests===(process.argv[3].includes("PreToolUse")?1:2)){
					writeFileSync(${JSON.stringify(marker + "-transient")},String(backgroundRequests));
					return new Response(null,{status:503});
				}
				return Response.json({actor:42,tenantId:"fixture",installationId:3,githubRepoId:7,repoAccessEpoch:1,canOpen:true});
			}};
		}
	`,
	);
	const moduleUrl = (name: string) => JSON.stringify(pathToFileURL(join(installed, name)).href);
	const changed = join(dest, "edit-during-finish");
	const runner = `
		import {handoffReleaseHost} from ${moduleUrl("dist/local-host.js")};
		import {createHandoffCatalogAccess} from ${moduleUrl("runtime/handoff-move-command.mjs")};
		import {runAuthorizedHandoffManager} from ${moduleUrl("runtime/handoff.mjs")};
		import {runHandoffTasks} from ${moduleUrl("runtime/handoff-tasks.mjs")};
		import {saveHandoff} from ${moduleUrl("project-memory/handoff-store.mjs")};
		import {readFileSync,writeFileSync} from "node:fs";
		const client=${JSON.stringify(client)}, home=${JSON.stringify(home)};
		const obtain=createHandoffCatalogAccess({...handoffReleaseHost(),client,rateClock:()=>Date.now()+Number(process.argv[2])});
		const access=process.argv[1]!=="finish" ? obtain : async()=>{
			const session=await obtain();
			let checks=0;
			return {...session,confirm:async()=>{
				if(++checks===2) writeFileSync(${JSON.stringify(changed)},"unreviewed");
				return session.confirm();
			}};
		};
		let request;
		const path=${JSON.stringify(join(home, "fixture-selection.json"))};
		if(process.argv[1]==="prepare"){
			const session=await access();
			const task=saveHandoff(session.taskScope,{sessionRef:"c".repeat(64),eventId:"d".repeat(64),cursor:0, checkpoint:{objective:"Fictional task",baseline:{worktreeId:session.taskScope.checkout,branch:"main",head:session.head}}},{home});
			const {version}=await runHandoffTasks({action:"list"},{access});
			request={action:"dispatch",runId:${JSON.stringify(randomUUID())},provider:client,version,selection:[{pin:task.pin,destination:${JSON.stringify(dest)}}]};
			writeFileSync(path,JSON.stringify(request));
		}else request=JSON.parse(readFileSync(path));
		if(["status","pause"].includes(process.argv[1])) request={action:process.argv[1],runId:request.runId};
		if(["review","handback","finish"].includes(process.argv[1])) request={action:process.argv[1],runId:request.runId,pin:request.selection[0].pin};
		const result=await runAuthorizedHandoffManager(request,{access,rootIntent:()=>request});
		console.log(JSON.stringify(result));
	`;
	// Trust review, live dispatch, and the later operator checks occur in
	// distinct windows. The complete supervisor and all installed hook
	// processes share the real dispatch window, including injected retries.
	let inspection = -1;
	const invoke = (action: string) =>
		JSON.parse(
			execFileSync(
				process.execPath,
				["--input-type=module", "-e", runner, action, String(61000 * inspection++)],
				{
					cwd: root,
					env: {
						HOME: home,
						PATH: dirname(process.execPath) + ":/usr/bin:/bin",
						...(delayed && { CODEX_HOME: join(home, ".codex") }),
					},
					encoding: "utf8",
					timeout: 10000,
				},
			),
		);
	expect(invoke("prepare").status).toBe("unavailable");
	expect(existsSync(marker)).toBe(false);
	if (client === "codex") {
		const config = parse(readFileSync(profile, "utf8"));
		config.projects = { [dest]: { trust_level: "trusted" } };
		const hooksPath = join(home, ".codex/hooks.json"),
			state: Record<string, { trusted_hash: string }> = {};
		type Group = { matcher?: string; hooks: { command: string; timeout: number }[] };
		const hooks: Record<string, Group[]> = JSON.parse(readFileSync(hooksPath, "utf8")).hooks;
		for (const [event, groups] of Object.entries(hooks)) {
			const event_name = event.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
			for (const [i, g] of groups.entries()) {
				for (const [j, { command, timeout }] of g.hooks.entries()) {
					const item = { async: false, command, timeout, type: "command" };
					const data = JSON.stringify({ event_name, hooks: [item], matcher: g.matcher });
					state[`${hooksPath}:${event_name}:${i}:${j}`] = {
						trusted_hash: "sha256:" + createHash("sha256").update(data).digest("hex"),
					};
				}
			}
		}
		config.hooks = { state };
		const first = Object.keys(state)[0];
		const valid = state[first];
		state[first] = { trusted_hash: "sha256:" + "0".repeat(64) };
		writeFileSync(profile, stringify(config));
		const { trustedHandoffDestination } = await import(
			pathToFileURL(join(dist, "fixture-release.js")).href
		);
		expect(trustedHandoffDestination(client, dest, home, hooksPath)).toBe(false);
		expect(existsSync(marker)).toBe(false);
		state[first] = valid;
		writeFileSync(profile, stringify(config));
	} else {
		const config = JSON.parse(readFileSync(profile, "utf8"));
		config.projects = {
			...config.projects,
			[dest]: { ...config.projects?.[dest], hasTrustDialogAccepted: true },
		};
		writeFileSync(profile, JSON.stringify(config));
	}
	const hookFile = local
		? join(dest, ".claude/settings.local.json")
		: join(home, client === "codex" ? ".codex/hooks.json" : ".claude/settings.json");
	const registered = readFileSync(hookFile, "utf8");
	const modified = JSON.parse(registered);
	modified.hooks.PostCompact[0].hooks[0].command = "echo --pharaoh-local-worktree-v1";
	writeFileSync(hookFile, JSON.stringify(modified));
	const { handoffHooksRegistered } = await import(
		pathToFileURL(join(installed, "runtime/runtime-hooks.mjs")).href
	);
	expect(
		handoffHooksRegistered(client, hook, {
			...settings,
			managedDestination: true,
			...(local ? { scope: { kind: "local" as const, root: dest } } : {}),
		}),
	).toBe(false);
	expect(existsSync(marker)).toBe(false);
	writeFileSync(hookFile, registered);
	expect(invoke("start")).toMatchObject({ status: "ok", tasks: [{ phase: "reserved" }] });
	const waitForMarker = (suffix: string, timeout: number) =>
		vi.waitFor(() => expect(existsSync(marker + suffix)).toBe(true), { timeout, interval: 100 });
	await waitForMarker("", 12000);
	await waitForMarker("-opened", 10000);
	expect(readFileSync(marker + "-opened", "utf8")).toBe("opened");
	const journal = join(home, ".pharaoh", "project-memory-client", "handoff-v1");
	if (scenario !== "outage") await waitForMarker("-supervisor-exited", 16000);
	else {
		const pending = () => readdirSync(journal).find((n) => n.startsWith("exit-"));
		await vi.waitFor(() => expect(pending()).toBeTruthy(), { timeout: 6500, interval: 100 });
		// A journal entry precedes the supervisor's final write. Keep the
		// service offline through that write, even on a heavily loaded host.
		await waitForMarker("-supervisor-exited", 10000);
		expect(invoke("status").status).not.toBe("ok");
		rmSync(marker + "-offline");
		const file = join(journal, pending() ?? "missing");
		const sealed = readFileSync(file, "utf8");
		expect(sealed).not.toContain(dest);
		writeFileSync(file, JSON.stringify("invalid"));
		expect(invoke("status").status).not.toBe("ok");
		expect(readFileSync(file, "utf8")).toBe(JSON.stringify("invalid"));
		writeFileSync(file, sealed);
	}
	if (checkRefusal)
		expect(JSON.parse(readFileSync(marker + "-refusal", "utf8"))).toEqual({
			refused: "deny",
			expired: "deny",
			walked: null,
			resolved: true,
			deep: "deny",
			missing: "deny",
			malformed: "deny",
		});
	await vi.waitFor(
		() =>
			expect(invoke("status")).toMatchObject({
				tasks: [{ phase: "claimed", exited: true, opened: true, coverage: "partial" }],
			}),
		{ timeout: 12000, interval: 300 },
	);
	if (delayed) {
		expect(readFileSync(marker + "-transient", "utf8")).toBe("2");
		expect(invoke("status").tasks).toMatchObject([
			{ progressAt: expect.any(Number), unresolvedOperations: 0 },
		]);
	}
	expect(invoke("start").status).toBe("ok");
	if (refresh || local) {
		expect(invoke("pause").status).toBe("ok");
		expect(invoke("review").status).toBe("ok");
		if (local) {
			const head = git("-C", dest, "rev-parse", "HEAD");
			const stale = invoke("finish");
			expect(readFileSync(changed, "utf8")).toBe("unreviewed");
			expect(git("-C", dest, "rev-parse", "HEAD")).toBe(head);
			expect(stale.status).toBe("blocked");
			expect(invoke("status").tasks).toMatchObject([{ writerReleased: false, phase: "claimed" }]);
			rmSync(changed);
		}
		expect(invoke("handback")).toMatchObject({
			status: "ok",
			tasks: [{ writerReleased: true, phase: "returned" }],
		});
		const active = readdirSync(journal).filter(
			(n) => n.startsWith("exit-") || n.startsWith("route-"),
		);
		expect(active).toEqual([]);
	}
	const starts = readFileSync(marker, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	expect(starts).toHaveLength(1);
	expect(starts[0].at(-1)).toMatch(/^Pharaoh handoff resume [\w-]{32}$/);
	if (client === "claude-code")
		expect(starts[0]).toEqual([
			"--session-id",
			expect.stringMatching(/^[\da-f-]{36}$/),
			"-p",
			starts[0].at(-1),
		]);
}
