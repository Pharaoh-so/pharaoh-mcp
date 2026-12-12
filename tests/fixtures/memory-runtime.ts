/** Project memory runtimes on disk, as an install leaves them, for the checks that compare them. */
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { onTestFinished } from "vitest";
import { memoryActivePath, memoryClientRoot } from "../../project-memory/client-settings.mjs";
import { installedLocalAnalyzer } from "../../src/local/worker-host.js";

/** This package's project-memory files, which the hook compares runtimes against. */
export const PACKAGE_MEMORY = new URL("../../project-memory/", import.meta.url);

/** Stage the workspace dependency as a regular npm installation for the production verifier. */
export function handoffFixtureAnalyzer() {
	let proxyRoot = process.env.PHARAOH_HANDOFF_FIXTURE_PROXY;
	if (!proxyRoot) {
		const directory = mkdtempSync(join(tmpdir(), "pharaoh-handoff-proxy-"));
		onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
		proxyRoot = directory;
		const require = createRequire(import.meta.url);
		const manifest = require.resolve("@pharaoh-so/local-analyzer/package.json");
		copyFileSync(new URL("../../package.json", import.meta.url), join(directory, "package.json"));
		cpSync(dirname(manifest), join(directory, "node_modules", "@pharaoh-so", "local-analyzer"), {
			recursive: true,
		});
	}
	const analyzer = installedLocalAnalyzer(proxyRoot);
	if (!analyzer)
		throw new Error("Handoff tests require the verified pinned analyzer and native reader");
	return { analyzer, proxyRoot };
}

/** Compile the current host once, then start a fresh Node process for each native event. */
export function handoffHookFixture(home: string) {
	const { analyzer, proxyRoot } = handoffFixtureAnalyzer();
	const source = fileURLToPath(new URL("../../", import.meta.url));
	const installed = join(home, "hook-fixture");
	const dist = join(installed, "dist");
	buildSync({
		absWorkingDir: source,
		entryPoints: ["src/**/*.ts"],
		outbase: "src",
		outdir: dist,
		format: "esm",
		platform: "node",
		target: "node22",
	});
	for (const name of ["package.json", "node_modules", "runtime", "project-memory"]) {
		symlinkSync(join(source, name), join(installed, name));
	}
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
	return { analyzer, run };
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
	const directory = join(memoryClientRoot(home), digest);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(source))
		if (name.endsWith(".mjs"))
			writeFileSync(
				join(directory, name),
				name === edited ? "// an older release\n" : readFileSync(new URL(name, source)),
				{ mode: 0o600 },
			);
}

/** Point each client at a runtime, globally or for one checkout's Local install. */
export function activate(
	home: string,
	clients: Record<string, string>,
	scope?: { kind: "local"; root: string },
) {
	writeFileSync(memoryActivePath(memoryClientRoot(home), scope), JSON.stringify(clients), {
		mode: 0o600,
	});
}
