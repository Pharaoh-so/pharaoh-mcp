import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, onTestFinished, type TestContext } from "vitest";
import { syncLocalWorktreeHooks } from "../../runtime/runtime-hooks.mjs";
import { configureClients } from "../../src/client-install.js";
import { buildHookHost, handoffFixtureAnalyzer } from "./memory-runtime.js";

const runner = fileURLToPath(new URL("./handoff-hook-runner.mjs", import.meta.url));
export const { runEvent, runEventLater } = await import(pathToFileURL(runner).href);

type Finish = (clean: () => void) => void;
const leftovers: Array<() => void> = [];
/** Like onTestFinished, for what a whole file shares. */
export const afterFile: Finish = (clean) => void leftovers.push(clean);
afterAll(() => {
	for (const clean of leftovers) clean();
});

export function temporaryHome(finish: Finish = onTestFinished) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-handoff-")));
	finish(() => rmSync(home, { recursive: true, force: true }));
	return home;
}

let shared: ReturnType<typeof compileHost> | undefined;
function compileHost() {
	const { analyzer, proxyRoot } = handoffFixtureAnalyzer(afterFile);
	const { source, installed, dist } = buildHookHost(temporaryHome(afterFile));
	symlinkSync(join(source, "runtime"), join(installed, "runtime"));
	return { analyzer, proxyRoot, dist, host: join(dist, "local-host.js") };
}
/** One compiled host and verified analyzer for every home in a test file. Nothing writes to them. */
/** Make every hook ask Pharaoh, as when a passed check can't be kept. Returns the undo. */
export function askEveryTime(home: string) {
	const directory = join(home, ".pharaoh", "project-memory-client", "handoff-v1");
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const marker = join(directory, "denied-at");
	writeFileSync(marker, "unreadable", { mode: 0o600 });
	return () => rmSync(marker);
}

export function sharedHost() {
	shared ??= compileHost();
	return shared;
}

/** Made-up managed installation for both clients. No Handoff commands or checkout state. */
export function installHandoffFixture(
	home: string,
	machine?: "source" | "destination",
	check = expect,
	entry?: string,
) {
	const launcher = entry ?? join(home, ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs");
	mkdirSync(join(home, ".pharaoh", "runtimes", "mcp"), { recursive: true, mode: 0o700 });
	if (!entry) writeFileSync(launcher, "// Synthetic fixture launch identity.\n", { mode: 0o700 });
	const options = { home, env: {} };
	const clients = [
		{ client: "codex", path: join(home, ".codex", "config.toml") },
		{ client: "claude-code", path: join(home, ".claude.json") },
	] as const;
	const launch = { command: process.execPath, args: [launcher] };
	const configured = configureClients([...clients], launch, options);
	check(configured.map(({ status }) => status)).toEqual(["configured", "configured"]);
	const hook = entry ? join(dirname(entry), "../runtime/local-worktree-hook.mjs") : launcher;
	for (const { client } of clients)
		syncLocalWorktreeHooks(client, hook, { ...options, viaLauncher: !entry });
	const credentials = {
		access_token: machine === "source" ? "fixture-source-access" : "fixture-access",
		refresh_token: machine ? `fixture-${machine}-refresh` : "fixture-refresh",
		expires_at: new Date(Date.now() + 3_600_000).toISOString(),
		sse_url: "https://mcp.pharaoh.so/sse",
	};
	writeFileSync(join(home, ".pharaoh", "credentials.json"), JSON.stringify(credentials), {
		mode: 0o600,
	});
	return launcher;
}

/** Same made-up repo for a first edit in a linked tree or a later edit in the main checkout. */
export function checkoutFixture(
	home: string,
	mode: "linked" | "caller",
	turnSpacingMs = 0,
	test?: TestContext,
	entry?: string,
) {
	const shared = sharedHost();
	const launcher = installHandoffFixture(home, undefined, test?.expect, entry);
	const sibling = join(home, "checkout");
	const cwd = mode === "linked" ? join(home, "linked") : sibling;
	mkdirSync(sibling);
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: sibling, encoding: "utf8", stdio: "pipe" }).trim();
	git("init", "-q", "-b", "main");
	git("remote", "add", "origin", "https://github.com/example/handoff-fixture.git");
	git("config", "user.email", "made-up@example.invalid");
	git("config", "user.name", "Made-up Fixture");
	writeFileSync(join(sibling, "target.ts"), "export function target() { return 1; }\n");
	const write = (path: string, text: string) => writeFileSync(join(cwd, path), text);
	if (mode === "caller") write("caller.ts", "export function seededCaller() { return 1; }\n");
	git("add", ".");
	git("commit", "-m", "Start fixture");
	if (mode === "linked") {
		git("commit", "--allow-empty", "-m", "Keep a local-only commit");
		git("worktree", "add", "-q", "--force", cwd, "main");
	}
	const headA = git("rev-parse", "HEAD");
	const { proxyRoot } = shared;
	const defaults = { client: "codex", actor: 42, plan: "free", launcher, home, proxyRoot };
	// Compress the inter-turn pauses of long sessions without advancing a
	// single hook's deadline, ownership clock, or the interval between edits.
	let rateOffset = 0;
	const turns = new Set<string>();
	const rateClock = turnSpacingMs ? () => Date.now() + rateOffset : undefined;
	const nextTurn = () => {
		rateOffset += turnSpacingMs;
	};
	const send = (input: object, options: object) => {
		const event = input as Record<string, unknown>;
		if (turnSpacingMs && event.hook_event_name === "UserPromptSubmit") {
			const turn = JSON.stringify([event.session_id, event.turn_id ?? event.prompt]);
			if (!turns.has(turn)) nextTurn();
			turns.add(turn);
		}
		const sent = { ...defaults, ...options, rateOffset, input: { cwd, ...input } };
		// Await a slow event. Its own process gives the hook a full clock and lets other tests run.
		const slow = "authorityDelay" in options && options.authorityDelay;
		const limits = { cwd: dirname(runner), timeout: slow ? 12_000 : 5_000 };
		return (slow ? runEventLater : runEvent)([runner, shared.host], sent, limits);
	};
	return { ...shared, launcher, sibling, cwd, git, write, headA, send, rateClock, nextTurn };
}
