/** Project memory runtimes on disk, as an install leaves them, for the checks that compare them. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { expect, onTestFinished } from "vitest";
import * as memory from "../../project-memory/client-settings.mjs";
import { memorySettingsPath, setMemoryInstallScope } from "../../project-memory/install-scope.mjs";
import * as hook from "../../runtime/local-worktree-hook.mjs";
import { syncLocalWorktreeHooks } from "../../runtime/runtime-hooks.mjs";
import { runtimeScopeArguments } from "../../runtime/runtime-scope.mjs";
import { configureClients } from "../../src/client-install.js";
import type { Credentials } from "../../src/credentials.js";
import { resolveLocalCheckout } from "../../src/local/scope.js";
import { installedLocalAnalyzer } from "../../src/local/worker-host.js";

/** This package's project-memory files, which the hook compares runtimes against. */
export const PACKAGE_MEMORY = new URL("../../project-memory/", import.meta.url);
const source = fileURLToPath(new URL("../../", import.meta.url));

/** A checked sign-in with the checkout at rank 850 and no legacy prefix. */
export function indexedSignIn(
	home: string,
	credentials: Credentials,
	repo: string,
	revision: string | null,
) {
	const path = join(home, ".pharaoh", "credentials.json");
	const rows = Array.from({ length: 851 }, (_, i) => ({ repo: `fixture/project-${i}`, revision }));
	rows[849] = { repo, revision };
	const profile = {
		...credentials,
		project_memory: [],
		project_memory_session: credentials.project_memory_session ?? randomUUID(),
		project_memory_checked_at: new Date().toISOString(),
	};
	const index = memory.bindMemoryIndex(path, profile, memory.stageMemoryIndex(path, rows));
	return { ...profile, project_memory_index: index };
}

/** Stage the workspace dependency as a regular npm installation for the production verifier. */
export function handoffFixtureAnalyzer(finish = onTestFinished) {
	let proxyRoot = process.env.PHARAOH_HANDOFF_FIXTURE_PROXY;
	if (!proxyRoot) {
		const directory = fs.mkdtempSync(join(tmpdir(), "pharaoh-handoff-proxy-"));
		finish(() => fs.rmSync(directory, { recursive: true, force: true }));
		proxyRoot = directory;
		const require = createRequire(import.meta.url);
		const manifest = require.resolve("@pharaoh-so/local-analyzer/package.json");
		fs.copyFileSync(join(source, "package.json"), join(directory, "package.json"));
		fs.cpSync(dirname(manifest), join(directory, "node_modules", "@pharaoh-so", "local-analyzer"), {
			recursive: true,
		});
	}
	const analyzer = installedLocalAnalyzer(proxyRoot);
	if (!analyzer)
		throw new Error("Handoff tests require the verified pinned analyzer and native reader");
	return { analyzer, proxyRoot };
}

// Suite-local build output only. The workers tests replace local-host.js on
// disk, so each home needs independent files and the CLI's executable mode.
let compiledHost: { name: string; bytes: Buffer; mode: number }[] | undefined;

export function buildHookHost(home: string) {
	const installed = join(home, "hook-fixture");
	const dist = join(installed, "dist");
	let files = compiledHost;
	if (files) {
		for (const { name, bytes, mode } of files) {
			const path = join(dist, name);
			fs.mkdirSync(dirname(path), { recursive: true });
			fs.writeFileSync(path, bytes, { flag: "wx", mode });
		}
	} else {
		const { metafile } = buildSync({
			metafile: true,
			absWorkingDir: source,
			entryPoints: ["src/**/*.ts"],
			outbase: "src",
			outdir: dist,
			format: "esm",
			platform: "node",
			target: "node22",
		});
		files = Object.keys(metafile.outputs).map((file) => {
			const path = resolve(source, file);
			const mode = fs.statSync(path).mode & 0o777;
			return { name: relative(dist, path), bytes: fs.readFileSync(path), mode };
		});
	}
	for (const name of ["package.json", "node_modules", "project-memory"]) {
		fs.symlinkSync(join(source, name), join(installed, name));
	}
	compiledHost = files;
	return { source, installed, dist };
}

/** Compile the current host once, then start a fresh Node process for each native event. */
export function handoffHookFixture(home: string, finish = onTestFinished) {
	const { analyzer, proxyRoot } = handoffFixtureAnalyzer(finish);
	const { source, installed, dist } = buildHookHost(home);
	fs.symlinkSync(join(source, "runtime"), join(installed, "runtime"));
	const runner = fileURLToPath(new URL("./handoff-hook-runner.mjs", import.meta.url));
	const run = (event: Record<string, unknown>) =>
		JSON.parse(
			execFileSync(process.execPath, [runner, join(dist, "local-host.js")], {
				cwd: dirname(runner),
				encoding: "utf8",
				timeout: event.authorityDelay ? 12_000 : 5_000,
				input: JSON.stringify({ ...event, home, proxyRoot }),
			}),
		);
	return { analyzer, run, proxyRoot, runner, host: join(dist, "local-host.js") };
}

/** Run Claude's registered command with its real argv, stdin and checkout, in a made-up home. */
export function claudeHookFixture(
	home: string,
	local: boolean,
	credentials: { refresh_token: string; sse_url: string },
) {
	const client = "claude-code";
	const { analyzer } = handoffFixtureAnalyzer();
	const { source, installed, dist } = buildHookHost(home);
	// Node resolves the hook's analysis module relative to the real script path.
	fs.cpSync(join(source, "runtime"), join(installed, "runtime"), { recursive: true });
	fs.cpSync(analyzer.root, join(home, "local-analyzer"), { recursive: true });
	const root = join(home, "checkout");
	const sibling = join(home, "sibling");
	const env = { HOME: home, PATH: process.env.PATH };
	for (const cwd of [root, sibling]) {
		fs.mkdirSync(cwd);
		const git = (...args: string[]) => execFileSync("git", args, { cwd, env });
		git("init", "-q");
		git("remote", "add", "origin", "https://github.com/example/work.git");
	}
	const scopeFor = (root: string) =>
		local ? { kind: "local" as const, root } : { kind: "global" as const };
	const scope = scopeFor(root);
	const entry = join(dist, "index.js");
	const path = join(home, ".claude.json");
	const launch = { command: process.execPath, args: [entry, ...runtimeScopeArguments(scope)] };
	const options = { home, env, scope };
	const [registration] = configureClients([{ client, path, cli: "claude" }], launch, options);
	expect(registration.status).toBe("configured");
	fs.writeFileSync(join(home, ".pharaoh", "credentials.json"), JSON.stringify(credentials), {
		mode: 0o600,
	});
	syncLocalWorktreeHooks(client, join(installed, "runtime/local-worktree-hook.mjs"), options);
	const settings = memorySettingsPath(client, home, env, scope);
	const { hooks } = JSON.parse(fs.readFileSync(settings, "utf8"));
	function run(input: Record<string, unknown>, cwd = root) {
		const groups = hooks[String(input.hook_event_name)];
		const group = groups.find(
			({ matcher }: { matcher?: string }) =>
				!matcher || new RegExp(matcher).test(String(input.tool_name)),
		);
		return execFileSync("/bin/sh", ["-c", group.hooks[0].command], {
			cwd,
			env,
			encoding: "utf8",
			timeout: 5_000,
			input: JSON.stringify(input),
		});
	}
	function connect(cwd = root) {
		const scope = scopeFor(cwd);
		setMemoryInstallScope(scope);
		const resolveCheckout = (path: string) => resolveLocalCheckout(path, analyzer.reader);
		const evidence = resolveCheckout(cwd);
		if (evidence.kind !== "checkout") throw new Error("Unverified fixture checkout");
		const binding = hook.localWorktreeBinding(client, entry, credentials, scope);
		const memoryRuntime = hook.nativeMemoryRuntimeBinding(client, entry, scope);
		const options = { home, resolveCheckout, memoryRuntime };
		const generation = hook.observeRuntimeGeneration(client, binding, evidence.checkout, options);
		if (!generation) throw new Error("Unverified fixture connection");
		onTestFinished(() => hook.releaseRuntimeGeneration(generation));
		return { ...options, client, binding, generation, scope } as const;
	}
	return { root, sibling, profile: path, run, connect };
}

/**
 * Write one memory runtime (owner-private, as installMemoryBundle makes it) from `source`'s files.
 * @param edited - A file written as an older release's copy instead, so the runtime is stale
 */
export function memoryRuntime(
	home: string,
	digest: string,
	source = PACKAGE_MEMORY,
	edited?: string,
) {
	const directory = join(memory.memoryClientRoot(home), digest);
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	for (const name of fs.readdirSync(source))
		if (name.endsWith(".mjs"))
			fs.writeFileSync(
				join(directory, name),
				name === edited ? "// an older release\n" : fs.readFileSync(new URL(name, source)),
				{ mode: 0o600 },
			);
}

/** Point each client at a runtime, globally or for one checkout's Local install. */
export function activate(
	home: string,
	clients: Record<string, string>,
	scope?: { kind: "local"; root: string },
) {
	const path = memory.memoryActivePath(memory.memoryClientRoot(home), scope);
	fs.writeFileSync(path, JSON.stringify(clients), { mode: 0o600 });
}
