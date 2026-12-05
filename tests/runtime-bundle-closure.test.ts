/**
 * The installed runtime-observations hook must load without package-relative imports.
 * In-process tests of runtime-client missed ERR_MODULE_NOT_FOUND under bundles/<hash>/.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RUNTIME_BUNDLE_FILES, installRuntimeBundle } from "../runtime/runtime-bundle.mjs";
import { syncRuntimeHooks } from "../runtime/runtime-hook-settings.mjs";

const PACKAGE_ROOT = new URL("../", import.meta.url);
const RUNTIME_DIR = join(fileURLToPath(PACKAGE_ROOT), "runtime");
const RELATIVE_IMPORT = /from\s+["'](\.\/[^"']+)["']/g;

describe.skipIf(typeof process.getuid !== "function")("runtime observations bundle closure", () => {
	const homes: string[] = [];
	afterEach(() => {
		for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
	});

	function tempHome() {
		const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-runtime-bundle-")));
		homes.push(home);
		return home;
	}

	it("ships a closed import graph under the installed bundles hash", () => {
		const names = new Set(RUNTIME_BUNDLE_FILES);
		expect(names.has("runtime-hook-settings.mjs")).toBe(true);
		expect(names.has("runtime-hooks.mjs")).toBe(false);
		for (const name of RUNTIME_BUNDLE_FILES) {
			const source = readFileSync(join(RUNTIME_DIR, name), "utf8");
			expect(source).not.toMatch(/\.\.\/project-memory\//);
			for (const match of source.matchAll(RELATIVE_IMPORT)) {
				const resolved = match[1].replace(/^\.\//, "");
				expect(names.has(resolved), `${name} → ${match[1]}`).toBe(true);
			}
		}
	});

	it("loads the installed UserPromptSubmit hook without MODULE_NOT_FOUND", () => {
		const home = tempHome();
		const hook = installRuntimeBundle(home, PACKAGE_ROOT);
		const generation = randomUUID();
		const result = spawnSync(
			process.execPath,
			[hook, "claude-code", generation, "--pharaoh-runtime-v1"],
			{
				input: JSON.stringify({
					hook_event_name: "UserPromptSubmit",
					session_id: "session",
					cwd: home,
				}),
				encoding: "utf8",
				env: { ...process.env, HOME: home },
				timeout: 5_000,
			},
		);
		expect(result.stderr ?? "").not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);
		expect(result.status).toBe(0);
	});

	it("loads the installed --deliver entry without MODULE_NOT_FOUND", () => {
		const home = tempHome();
		const hook = installRuntimeBundle(home, PACKAGE_ROOT);
		const result = spawnSync(
			process.execPath,
			[hook, "claude-code", "--deliver", randomUUID(), randomUUID()],
			{
				encoding: "utf8",
				env: { ...process.env, HOME: home },
				timeout: 5_000,
			},
		);
		expect(result.stderr ?? "").not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);
		expect(result.status).toBe(0);
	});

	it("fails closed when Local-scope sync lacks the private-path guard", () => {
		const home = tempHome();
		const root = join(home, "repo");
		expect(() =>
			syncRuntimeHooks("claude-code", join(home, "hook.mjs"), {
				home,
				scope: { kind: "local", root },
				settingsPath: join(root, ".claude", "settings.local.json"),
				generation: randomUUID(),
			}),
		).toThrow(/private-path guard/);
	});

	it("calls the provided private-path guard for Local-scope sync", () => {
		const home = tempHome();
		const root = join(home, "repo");
		const seen: string[][] = [];
		expect(() =>
			syncRuntimeHooks("claude-code", join(home, "hook.mjs"), {
				home,
				scope: { kind: "local", root },
				settingsPath: join(root, ".claude", "settings.local.json"),
				generation: randomUUID(),
				privatePaths: (_scope, paths) => {
					seen.push(paths);
					throw new Error("guard-seen");
				},
			}),
		).toThrow(/guard-seen/);
		expect(seen).toHaveLength(1);
		expect(seen[0][0]).toContain("settings.local.json");
	});
});
