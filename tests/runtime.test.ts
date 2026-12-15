import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as launcher from "../runtime/launcher-v1.mjs";
import * as workerHost from "../src/local/worker-host.js";
import {
	ensureRuntime,
	type RuntimeOptions,
	type RuntimeRunner,
	RuntimeSetupError,
	refusedRemoteTarball,
	resolveLaunchNode,
	resolveNpmCli,
	verifyMemoryRelease,
} from "../src/runtime.js";
import { recoveryLauncher } from "../src/update.js";
import { getPackageVersion } from "../src/version.js";
import { memoryRelease } from "./fixtures/memory-release.js";
import { mlDsaKeys, releaseSigner, UNPINNED } from "./fixtures/release-signer.js";

const VERSION = "1.2.3";

function write(file: string, contents = ""): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, contents);
}

function writeJson(file: string, value: object): void {
	write(file, JSON.stringify(value));
}

function releaseLockfile(version: string, integrity: string): Buffer {
	const packages = { "": {}, "node_modules/@pharaoh-so/mcp": { version, integrity } };
	return Buffer.from(JSON.stringify({ lockfileVersion: 3, packages }));
}

function npmFixture(root: string): string {
	writeJson(join(root, "package.json"), {
		name: "npm",
		version: "10.9.0",
		bin: { npm: "bin/npm-cli.js", npx: "bin/npx-cli.js" },
	});
	write(join(root, "bin", "npm-cli.js"));
	write(join(root, "bin", "npx-cli.js"));
	return join(root, "bin", "npm-cli.js");
}

const packagePath = (prefix: string, file = "") =>
	join(prefix, "node_modules/@pharaoh-so/mcp", file);
const prefixFor = (args: readonly string[]) => args[args.indexOf("--prefix") + 1];
const npmConfig = (args: readonly string[]) =>
	readFileSync(args[args.indexOf("--userconfig") + 1], "utf8");

function installedFixture(prefix: string, version = VERSION, sdk = true): void {
	const root = packagePath(prefix);
	writeJson(join(root, "package.json"), {
		name: "@pharaoh-so/mcp",
		version,
		bin: { "pharaoh-mcp": "./dist/index.js" },
	});
	write(join(root, "dist", "index.js"), "// Fixture entry, never executed.\n");
	if (sdk) {
		const sdkRoot = join(prefix, "node_modules", "@modelcontextprotocol", "sdk");
		writeJson(join(sdkRoot, "package.json"), {
			name: "@modelcontextprotocol/sdk",
			version: "1.26.0",
			exports: { "./client/index.js": "./client.js" },
		});
		write(join(sdkRoot, "client.js"), "module.exports = {};\n");
	}
}

describe("managed exact-version runtime", () => {
	let home: string;
	let node: string;
	let npm: string;
	let options: RuntimeOptions;
	let installs: number;
	let run: RuntimeRunner;

	function recoveryFixture(version = getPackageVersion(), cwd?: string) {
		const root = runtimes(home);
		const prefix = join(root, version);
		installedFixture(prefix, version);
		writeJson(join(prefix, ".pharaoh-runtime.json"), { package: "@pharaoh-so/mcp", version });
		const shipped = readFileSync(new URL("../runtime/launcher-v1.mjs", import.meta.url), "utf8");
		const path = join(root, launcher.LAUNCHER_NAME);
		const run = (...args: string[]) =>
			spawnSync(process.execPath, [path, ...args], { cwd, env: { HOME: home }, encoding: "utf8" });
		return { root, prefix, shipped, path, run, version };
	}
	it("refreshes the matching recovery launcher after activation elsewhere and refuses a failed refresh", async () => {
		const { root, prefix, shipped, path, version } = recoveryFixture();
		const source = packagePath(prefix, "runtime/launcher-v1.mjs");
		write(path, "old");
		writeJson(join(root, "current.json"), { version });
		const verified = vi.spyOn(launcher, "stagedReleaseVerified").mockReturnValue(true);
		try {
			write(source, "mismatch");
			expect(await recoveryLauncher(root)).toBeUndefined();
			expect(readFileSync(path, "utf8")).toBe("old");
			write(source, shipped);
			expect(await recoveryLauncher(root)).toBe(path);
			expect(readFileSync(path, "utf8")).toBe(shipped);
			writeJson(join(root, "current.json"), { version: "99.0.0" });
			expect(await recoveryLauncher(root)).toBeUndefined();
		} finally {
			verified.mockRestore();
		}
	});
	it.runIf(mlDsaKeys)(
		"activates a signed recovery release only outside hooks and retries after activation elsewhere",
		() => {
			const cwd = join(home, "link/src/lib");
			mkdirSync(cwd, { recursive: true });
			const { root, prefix, shipped, path, run, version } = recoveryFixture(
				getPackageVersion(),
				cwd,
			);
			write(packagePath(prefix, "dist/index.js"), 'console.log(process.argv.slice(2).join(" "))');
			const signer = releaseSigner(),
				integrity = `sha512-${"A".repeat(86)}==`;
			const lock = releaseLockfile(version, integrity);
			write(join(prefix, "package-lock.json"), lock.toString());
			write(
				join(prefix, launcher.RELEASE_MANIFEST),
				signer.sign({ version, integrity, lock, sourceRevision: "b".repeat(40) }).toString(),
			);
			writeJson(join(prefix, ".pharaoh-verified.json"), { version });
			// Only the throwaway launcher trusts the fixture's test keys.
			let source = shipped;
			for (const alg of ["ed25519", "mlDsa65"] as const)
				source = source.replace(launcher.PINNED_SIGNERS.release[alg][0], signer.pins[alg][0]);
			write(path, source);
			const checkout = join(home, "link");
			for (const elsewhere of [false, true]) {
				writeJson(join(root, "current.json"), { version: "0.3.124" });
				writeJson(join(root, "pending.json"), {
					version,
					receiptDigest: launcher.receiptDigest(root, version),
				});
				expect(run("hook", "local-worktree", "claude-code").stdout).toBe("");
				expect(launcher.readPointer(root, "current.json")?.version).toBe("0.3.124");
				if (elsewhere) expect(run("claude-worktree").status).toBe(0);
				const result = run("recover-claude", version, checkout);
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout.trim()).toBe(`recover-claude ${version} ${checkout}`);
				expect(launcher.readPointer(root, "current.json")?.version).toBe(version);
			}
		},
	);
	it("never imports an old or unsigned fallback for Claude recovery", () => {
		const { root, prefix, path, shipped, run: launch } = recoveryFixture(VERSION);
		write(packagePath(prefix, "dist/index.js"), 'console.log("imported")');
		writeJson(join(root, "current.json"), { version: VERSION });
		write(path, shipped);
		expect(launch().stdout.trim()).toBe("imported");
		for (const version of ["1.2.4", VERSION]) {
			const run = launch("recover-claude", version, home);
			expect(run.stdout).toBe("");
			expect(run.status).toBe(1);
		}
	});

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "pharaoh runtime spaces "));
		node = join(home, "Node installation", "node");
		write(node);
		npm = npmFixture(join(home, "Node installation", "node_modules", "npm"));
		installs = 0;
		run = vi.fn(
			mockInstall((prefix, version) => {
				installs++;
				installedFixture(prefix, version);
			}),
		);
		options = {
			home,
			execPath: node,
			env: { PATH: "", npm_execpath: npm },
			version: VERSION,
			run,
			// Pharaoh's real release keys can't sign fixtures: these tests take the unsigned path.
			releasePins: UNPINNED,
		};
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	const runtimes = (home: string) => join(realpathSync(home), ".pharaoh", "runtimes", "mcp");

	function installLock(token: string, pid = process.pid): string {
		const owner = join(runtimes(home), ".install-lock", "owner.json");
		writeJson(owner, { pid, token });
		return owner;
	}

	function mockInstall(install: (prefix: string, version: string) => void): RuntimeRunner {
		return (_file, args, settings) => {
			if (args[1] === "--version") return "10.9.0\n";
			if (args[1] === "config") return join(home, "global-npmrc");
			const prefix = prefixFor(args);
			expect(settings.cwd).toBe(prefix);
			install(prefix, args[1] === "ci" ? VERSION : args[2].slice("@pharaoh-so/mcp@".length));
			return "";
		};
	}

	async function inspectInstallConfig() {
		let config = "";
		let installEnv: NodeJS.ProcessEnv | undefined;
		options.run = (file, args, settings) => {
			if (args[1] === "install") {
				config = npmConfig(args);
				installEnv = settings.env;
			}
			return run(file, args, settings);
		};
		const launch = await ensureRuntime(options);
		return { launch, config, installEnv };
	}

	it("recognizes npm 12 refusing a tarball off the registry, and nothing else", () => {
		// Breaks if npm's refusal stops reading as off-registry: the update would report
		// install-failed for a foreign tarball on npm 12 (pharaoh-mcp #70, Nov 13).
		const refusal = Object.assign(new Error("Command failed"), {
			stderr:
				'npm error code EALLOWREMOTE\nnpm error Fetching packages of type "remote" have been disabled\n',
		});
		expect(refusedRemoteTarball(refusal)).toBe(true);
		expect(
			refusedRemoteTarball(Object.assign(new Error("x"), { stderr: "npm error code E404\n" })),
		).toBe(false);
		expect(refusedRemoteTarball(new Error("EALLOWREMOTE in a message, not npm's output"))).toBe(
			false,
		);
		expect(refusedRemoteTarball(null)).toBe(false);
	});

	it("prepares a cache-independent absolute entry with a GUI-like PATH", async () => {
		// The installer's progress line hangs on this: once for a download, never for a current runtime.
		const onInstall = vi.fn<(version: string) => void>();
		options.onInstall = onInstall;
		const launch = await ensureRuntime(options);
		expect(onInstall.mock.calls).toEqual([[VERSION]]);
		expect(launch).toEqual({
			command: realpathSync(node),
			args: [packagePath(join(runtimes(home), VERSION), "dist/index.js")],
		});
		expect(installs).toBe(1);
		expect(existsSync(launch.args[0])).toBe(true);
		expect(readdirSync(runtimes(home))).toEqual([VERSION]);
		if (process.platform !== "win32") expect(statSync(runtimes(home)).mode & 0o777).toBe(0o700);
		expect(await ensureRuntime(options)).toEqual(launch);
		expect(installs).toBe(1);
		expect(onInstall).toHaveBeenCalledTimes(1);
	});

	/** Breaks when: install stops defaulting to the pins it ships with, so a fresh install goes unsigned. */
	it("refuses to install without signed evidence under the pins it ships with", async () => {
		const fetchImpl = (async () => new Response("", { status: 404 })) as typeof fetch;
		await expect(ensureRuntime({ ...options, releasePins: undefined, fetchImpl })).rejects.toThrow(
			"signed release did not verify",
		);
		expect(installs).toBe(0);
	});

	/** Breaks when: with release keys pinned, install runs a release whose signatures fail, keeps an
	 * unsigned runtime, or installs anything but the signed lockfile (npm ci). */
	it.runIf(mlDsaKeys)(
		"installs a pinned release only from its verified, signed lockfile",
		async () => {
			const signer = releaseSigner();
			const integrity = `sha512-${"A".repeat(86)}==`;
			const lock = releaseLockfile(VERSION, integrity);
			const release = { version: VERSION, sourceRevision: "c".repeat(40), integrity, lock };
			const github = (manifest: Buffer) =>
				(async (url: string) =>
					new Response(
						String(url).endsWith(`pharaoh-release-${VERSION}.json`) ? manifest : lock,
					)) as typeof fetch;
			await ensureRuntime(options);
			const signed = { ...options, releasePins: signer.pins };
			await expect(
				ensureRuntime({ ...signed, fetchImpl: github(releaseSigner().sign(release)) }),
			).rejects.toThrow("signed release did not verify: Untrusted Ed25519 signing key");
			expect(installs).toBe(1);
			await ensureRuntime({ ...signed, fetchImpl: github(signer.sign(release)) });
			expect(vi.mocked(run).mock.calls.filter(([, args]) => args[1] === "ci")).toHaveLength(1);
			expect(readFileSync(join(runtimes(home), VERSION, "package-lock.json"))).toEqual(lock);
		},
	);

	it("verifies retained memory offline from the configured cache and cleans up a miss", async () => {
		const { entry, root, pkg, pins, cache, integrity, env } = memoryRelease(home, VERSION);
		const digest = (base: URL) =>
			hash("sha256", readFileSync(new URL("project-memory/local.mjs", base)));
		const sha256 = digest(pathToFileURL(`${pkg}/`));
		write(join(pkg, "project-memory/local.mjs"), "// changed fixture");
		const expected = readdirSync(root);
		const userConfig = join(home, ".npmrc");
		const privateRegistry = "@pharaoh-so:registry=https://mirror.invalid/\nstrict-ssl=false\n";
		write(userConfig, privateRegistry);
		const stages: string[] = [];
		const offline: RuntimeRunner = (file, args, settings) => {
			expect(settings.env).not.toHaveProperty("npm_config_registry");
			expect(settings.env?.npm_config_update_notifier).toBe("false");
			if (args[1] === "ci") {
				const config = npmConfig(args);
				expect(config).not.toContain("mirror.invalid");
				expect(args).toEqual(expect.arrayContaining(["--ignore-scripts", "--strict-ssl=true"]));
				const offlineMode =
					settings.env?.npm_config_offline === "true" || config.includes("offline=true");
				expect(offlineMode).toBe(true);
				stages.push(String(settings.cwd));
			}
			return execFileSync(file, args, settings);
		};
		const selection = { home, entry, version: VERSION, releasePins: pins, run: offline };
		const isolated = { ...env, npm_config_registry: "https://mirror.invalid/" };
		const verify = (env: NodeJS.ProcessEnv) => verifyMemoryRelease({ ...selection, env }, digest);
		const result = await verify(isolated);
		expect(result).toMatchObject({ entry, version: VERSION, integrity, sha256 });
		result.recheck();
		write(userConfig, `${privateRegistry}cache=~/fixture cache\noffline=true\n`);
		const userEnv = { HOME: env.HOME, PATH: env.PATH };
		expect((await verify(userEnv)).sha256).toBe(sha256);
		renameSync(cache, join(home, "removed cache"));
		await expect(verify(userEnv)).rejects.toThrow();
		expect(stages).toHaveLength(3);
		for (const stage of stages) expect(existsSync(stage)).toBe(false);
		expect(readdirSync(root)).toEqual(expected);
		write(join(root, VERSION, "package-lock.json"), "{}");
		expect(result.recheck).toThrow();
	});

	it("stops retained memory verification on cancellation or a signed foreign registry", async () => {
		const signer = releaseSigner();
		const { entry, root, lock, integrity } = memoryRelease(home, VERSION, signer);
		const controller = new AbortController();
		const digest = vi.fn();
		const cancel = vi.fn(mockInstall(() => controller.abort()));
		const release = { ...options, version: VERSION, entry, run: cancel, releasePins: signer.pins };
		const before = readdirSync(root);
		await expect(
			verifyMemoryRelease({ ...release, signal: controller.signal }, digest),
		).rejects.toThrow();
		expect(controller.signal.aborted).toBe(true);
		expect(readdirSync(root)).toEqual(before);
		const foreign = Buffer.from(lock.toString().replace("registry.npmjs.org", "mirror.invalid"));
		const claim = { version: VERSION, integrity, lock: foreign, sourceRevision: "c".repeat(40) };
		writeFileSync(join(root, VERSION, "package-lock.json"), foreign);
		writeFileSync(join(root, VERSION, launcher.RELEASE_MANIFEST), signer.sign(claim));
		expect(launcher.stagedReleaseVerified(root, VERSION, signer.pins)).toBe(true);
		cancel.mockClear();
		await expect(verifyMemoryRelease(release, digest)).rejects.toThrow();
		expect(cancel).not.toHaveBeenCalled();
		expect(digest).not.toHaveBeenCalled();
		expect(readdirSync(root)).toEqual(before);
	});

	it("uses exact registry installation in neutral staging and suppresses lifecycle scripts", async () => {
		write(
			join(home, "repository", "package.json"),
			'{"name":"@pharaoh-so/mcp","version":"1.2.3","scripts":{"preinstall":"do-not-run"}}',
		);
		await ensureRuntime(options);
		const call = vi.mocked(run).mock.calls.find(([, args]) => args[1] === "install");
		expect(call).toBeDefined();
		const [executable, args, settings] = call!;
		expect(executable).toBe(realpathSync(node));
		expect(args.slice(0, 3)).toEqual([realpathSync(npm), "install", "@pharaoh-so/mcp@1.2.3"]);
		expect(args).toEqual(
			expect.arrayContaining([
				"--ignore-scripts",
				"--omit=dev",
				"--global=false",
				"--workspaces=false",
				"--no-audit",
				"--no-fund",
				"--package-lock=false",
				"--prefer-offline",
			]),
		);
		expect(settings.shell).toBe(false);
		expect(settings.cwd).toContain(`${runtimes(home)}`);
		expect(settings.cwd).not.toContain("repository");
	});

	it("retains registry authentication while removing install and preload redirection", async () => {
		const secret = "fixture-registry-secret";
		const npmrc = join(home, "custom-npmrc");
		write(
			npmrc,
			`registry=https://registry.example/\n//registry.example/:_authToken=\${NPM_TOKEN}\n//private.example/:_authToken=\${NPM_PRIVATE_TOKEN}\nproxy=http://proxy.example/\ncafile=certs/company.pem\ncache=~/npm-cache\nprefix=/wrong\nscript-shell=/do-not-run\n`,
		);
		options.sourceCwd = join(home, "original repository");
		const stripped = {
			npm_config_userconfig: npmrc,
			npm_config_prefix: "/wrong",
			npm_config_global: "true",
			npm_config_workspace: "/repository",
			NPM_CONFIG_PREFIX: "/also-wrong",
			NPM_CONFIG_GLOBAL: "true",
			NPM_CONFIG_WORKSPACE: "/another-repository",
			NODE_OPTIONS: "--require do-not-load",
			NODE_PATH: "/do-not-resolve",
			LD_PRELOAD: "/do-not-preload",
			DYLD_INSERT_LIBRARIES: "/do-not-load-library",
		};
		const kept = {
			NPM_TOKEN: secret,
			NPM_AUTH_TOKEN: secret,
			NPM_PRIVATE_TOKEN: secret,
			npm_config_registry: "https://registry.example/",
		};
		options.env = { ...options.env, ...stripped, ...kept, npm_config_cache: "npx-cache" };
		const { launch, config, installEnv } = await inspectInstallConfig();
		expect(config).toContain(":_authToken=${NPM_TOKEN}");
		expect(config).toContain(":_authToken=${NPM_PRIVATE_TOKEN}");
		expect(config).toContain("proxy=http://proxy.example/");
		expect(config).toContain(
			JSON.stringify(join(home, "original repository", "certs", "company.pem")),
		);
		// The install reads the cache npx just filled: a relative path resolves where npx ran.
		expect(config).toContain(`cache=${JSON.stringify(join(home, "npm-cache"))}`);
		expect(config).not.toContain("script-shell");
		expect(config).not.toContain("prefix");
		expect(installEnv).toMatchObject({
			...kept,
			npm_config_cache: join(home, "original repository", "npx-cache"),
		});
		for (const key of Object.keys(stripped)) expect(installEnv).not.toHaveProperty(key);
		expect(existsSync(join(runtimes(home), VERSION, ".npmrc"))).toBe(false);
		expect(readFileSync(join(runtimes(home), VERSION, "package.json"), "utf8")).not.toContain(
			secret,
		);
		expect(launch.args[0]).not.toContain("_npx");
	});

	it("coalesces concurrent preparation of the same runtime", async () => {
		const first = ensureRuntime(options);
		const second = ensureRuntime(options);
		expect(first).toBe(second);
		expect(await first).toEqual(await second);
		expect(installs).toBe(1);
	});

	it("reuses the cached runtime through a home alias without widening a protected profile", async () => {
		const launch = await ensureRuntime(options);
		const parent = join(home, ".pharaoh");
		const file = join(parent, "credentials.json");
		const contents = JSON.stringify({ native_feed_generation: "fixture" });
		writeFileSync(file, contents, { mode: 0o600 });
		const alias = join(home, "home alias");
		symlinkSync(home, alias, "dir");
		chmodSync(parent, 0o500);
		try {
			// A temporary chmod followed by restoring 0500 would still change ctime.
			const before = statSync(parent, { bigint: true }).ctimeNs;
			for (const protectedParent of [join(alias, ".pharaoh"), realpathSync(parent)]) {
				expect(await ensureRuntime({ ...options, home: alias, protectedParent })).toEqual(launch);
				expect(statSync(parent).mode & 0o777).toBe(0o500);
				expect(statSync(parent, { bigint: true }).ctimeNs).toBe(before);
				expect(readFileSync(file, "utf8")).toBe(contents);
			}
			expect(installs).toBe(1);
		} finally {
			chmodSync(parent, 0o700);
		}
	});

	it("does not recreate, follow or normalize an unsafe protected profile", async () => {
		const parent = join(home, ".pharaoh");
		const guarded = { ...options, protectedParent: parent };
		await expect(ensureRuntime(guarded)).rejects.toThrow(RuntimeSetupError);
		expect(existsSync(parent)).toBe(false);
		mkdirSync(parent, { mode: 0o700 });
		chmodSync(parent, 0o755);
		await expect(ensureRuntime(guarded)).rejects.toThrow(RuntimeSetupError);
		expect(statSync(parent).mode & 0o777).toBe(0o755);
		const target = join(home, "other profile");
		renameSync(parent, target);
		chmodSync(target, 0o700);
		symlinkSync(target, parent, "dir");
		await expect(ensureRuntime(guarded)).rejects.toThrow(RuntimeSetupError);
		expect(readdirSync(target)).toEqual([]);
		expect(installs).toBe(0);
	});

	it("keeps concurrent runtime preparation separate by protected parent", async () => {
		const ordinary = ensureRuntime(options);
		const guarded = { ...options, protectedParent: join(home, ".pharaoh") };
		const protectedRun = ensureRuntime(guarded);
		expect(ensureRuntime(guarded)).toBe(protectedRun);
		const mismatch = ensureRuntime({ ...options, protectedParent: join(home, "other") });
		await expect(mismatch).rejects.toThrow(RuntimeSetupError);
		expect(await protectedRun).toEqual(await ordinary);
		expect(protectedRun).not.toBe(ordinary);
		expect(installs).toBe(1);
	});

	it("reclaims a dead install and deletes its marked credential staging", async () => {
		const root = runtimes(home);
		const abandoned = join(root, ".stage-old-interrupted");
		installLock("dead", 99_999_999);
		writeJson(join(abandoned, ".runtime-stage.json"), { pid: 99_999_999 });
		write(join(abandoned, ".npmrc"), "fixture-private-token");
		await ensureRuntime(options);
		expect(readdirSync(root)).toEqual([VERSION]);
	});

	it("does not disturb an installer whose process is alive", async () => {
		const owner = installLock("other");
		await expect(ensureRuntime({ ...options, lockTimeoutMs: 1 })).rejects.toThrow(
			"Another Pharaoh installation",
		);
		expect(JSON.parse(readFileSync(owner, "utf8")).token).toBe("other");
		expect(installs).toBe(0);
	});

	it("keeps earlier versions when preparing another version", async () => {
		const old = await ensureRuntime(options);
		const next = await ensureRuntime({ ...options, version: "1.2.4" });
		expect(existsSync(old.args[0])).toBe(true);
		expect(existsSync(next.args[0])).toBe(true);
		expect(readdirSync(runtimes(home)).sort()).toEqual(["1.2.3", "1.2.4"]);
	});

	it("removes credential staging and partial output on install failure", async () => {
		const old = await ensureRuntime(options);
		options.run = mockInstall(() => {
			throw new Error("do-not-display registry-password or private npm diagnostics");
		});
		const next = { ...options, version: "1.2.4" };
		await expect(ensureRuntime(next)).rejects.toThrow(RuntimeSetupError);
		await expect(ensureRuntime(next)).rejects.not.toThrow("registry-password");
		expect(existsSync(old.args[0])).toBe(true);
		expect(readdirSync(runtimes(home))).toEqual([VERSION]);
	});

	it("installs from npm's cache first, then online when the cache can't satisfy this exact version", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const online: { args: readonly string[]; timeout?: number }[] = [];
			options.run = (file, args, settings) => {
				if (args[1] !== "install") return run(file, args, settings);
				if (!args.includes("--prefer-offline")) {
					online.push({ args, timeout: settings.timeout });
					return run(file, args, settings);
				}
				installs++;
				write(join(prefixFor(args), "node_modules", "partial", "package.json"));
				vi.setSystemTime(Date.now() + 30_000);
				throw new Error("ETARGET: the cached version list predates this release");
			};
			const launch = await ensureRuntime(options);
			expect(installs).toBe(2);
			expect(existsSync(launch.args[0])).toBe(true);
			expect(existsSync(join(runtimes(home), VERSION, "node_modules", "partial"))).toBe(false);
			// The online run rechecks cached version lists and gets only what's left of 120 s.
			expect(online[0].args).toContain("--prefer-online");
			expect(online[0].timeout).toBeLessThanOrEqual(90_000);
		} finally {
			vi.useRealTimers();
		}
	});

	it("drops a cache path it can't resolve, so npm uses its default cache", async () => {
		const npmrc = join(home, "custom-npmrc");
		write(npmrc, "cache=${PHARAOH_FIXTURE_UNSET}/npm\nregistry=https://registry.example/\n");
		options.env = {
			...options.env,
			npm_config_userconfig: npmrc,
			npm_config_cache: "${PHARAOH_FIXTURE_UNSET}",
		};
		const { config, installEnv } = await inspectInstallConfig();
		expect(config).toBe("registry=https://registry.example/\n");
		expect(installEnv).not.toHaveProperty("npm_config_cache");
	});

	it("stops waiting for another installer's lock when the caller gives up", async () => {
		installLock("other installer");
		const preparation = new AbortController();
		setTimeout(() => preparation.abort(), 50);
		const started = Date.now();
		await expect(
			ensureRuntime({ ...options, lockTimeoutMs: 60_000, signal: preparation.signal }),
		).rejects.toThrow(RuntimeSetupError);
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(installs).toBe(0);
	});

	it("does not start the online install once the time budget is spent", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			options.run = mockInstall(() => {
				installs++;
				vi.setSystemTime(Date.now() + 119_500);
				throw new Error("npm timed out");
			});
			await expect(ensureRuntime(options)).rejects.toThrow(RuntimeSetupError);
			expect(installs).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		"wrong-version",
		"missing-sdk",
		"outside-entry",
	])("rejects %s before publishing", async (fault) => {
		options.run = mockInstall((prefix) => {
			const version = fault === "wrong-version" ? "9.9.9" : VERSION;
			installedFixture(prefix, version, fault !== "missing-sdk");
			if (fault === "outside-entry") {
				const entry = packagePath(prefix, "dist/index.js");
				rmSync(entry);
				write(join(home, "outside.js"));
				symlinkSync(join(home, "outside.js"), entry);
			}
		});
		await expect(ensureRuntime(options)).rejects.toThrow(RuntimeSetupError);
		expect(readdirSync(runtimes(home))).toEqual([]);
	});

	it("repairs a damaged runtime only after validating its replacement", async () => {
		const launch = await ensureRuntime(options);
		write(launch.args[0].replace(/dist[/\\]index\.js$/, "package.json"), '{"name":"different"}');
		expect(await ensureRuntime(options)).toEqual(launch);
		expect(installs).toBe(2);
		const quarantined = readdirSync(runtimes(home)).find((name) => name.startsWith(".invalid-"));
		expect(quarantined).toBeDefined();
		expect(
			readFileSync(packagePath(join(runtimes(home), quarantined!), "package.json"), "utf8"),
		).toBe('{"name":"different"}');
	});

	it("repairs an omitted optional analyzer on a later install and retains hosted fallback", async () => {
		const analyzerFile = (proxy: string) => join(proxy, "dist", "analyzer-fixture");
		const probe = vi
			.spyOn(workerHost, "localAnalyzerInstallStatus")
			.mockImplementation((proxy) => (existsSync(analyzerFile(proxy)) ? "ready" : "repair-needed"));
		let fetchFails = false;
		let includeAnalyzer = false;
		options.run = (file, args, settings) => {
			if (args[1] === "install" && fetchFails) {
				installs++;
				throw new Error("Optional registry fetch failed");
			}
			const output = run(file, args, settings);
			if (args[1] === "install" && includeAnalyzer)
				write(analyzerFile(packagePath(prefixFor(args))));
			return output;
		};
		try {
			const launch = await ensureRuntime(options);
			write(launch.args[0], "Original hosted entry");
			expect(await ensureRuntime(options)).toEqual(launch);
			expect(readFileSync(launch.args[0], "utf8")).toBe("Original hosted entry");
			fetchFails = true;
			expect(await ensureRuntime(options)).toEqual(launch);
			expect(readFileSync(launch.args[0], "utf8")).toBe("Original hosted entry");
			expect(readdirSync(runtimes(home))).toEqual([VERSION]);

			fetchFails = false;
			includeAnalyzer = true;
			expect(await ensureRuntime(options)).toEqual(launch);
			expect(existsSync(analyzerFile(dirname(dirname(launch.args[0]))))).toBe(true);
			// Each install that lacked the analyzer ran from the cache, then once online.
			expect(installs).toBe(7);
			expect(await ensureRuntime(options)).toEqual(launch);
			expect(installs).toBe(7);
		} finally {
			probe.mockRestore();
		}
	});

	it.each([
		["install", "damaged old entry"],
		["atomic replacement", "old entry retained"],
	])("keeps the damaged runtime when %s fails", async (failure, entry) => {
		const launch = await ensureRuntime(options);
		write(launch.args[0], entry);
		write(launch.args[0].replace(/dist[/\\]index\.js$/, "package.json"), '{"name":"different"}');
		if (failure === "install") {
			options.run = mockInstall(() => {
				throw new Error("install failed");
			});
		} else {
			options.rename = (from, to) => {
				if (from.includes(".stage-")) throw new Error("publication failure");
				renameSync(from, to);
			};
		}
		await expect(ensureRuntime(options)).rejects.toThrow(RuntimeSetupError);
		expect(readFileSync(launch.args[0], "utf8")).toBe(entry);
		expect(readdirSync(runtimes(home))).toEqual([VERSION]);
	});

	it("does not fall back to an unversioned package", async () => {
		await expect(ensureRuntime({ ...options, version: "0.0.0" })).rejects.toThrow(
			"package version",
		);
		expect(installs).toBe(0);
	});
});

describe("Node and npm discovery", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("uses the matching persistent Node path without depending on shell initialization", () => {
		expect(resolveLaunchNode({ env: { PATH: dirname(process.execPath) } })).toBe(
			join(dirname(process.execPath), process.platform === "win32" ? "node.exe" : "node"),
		);
	});

	it("falls back to the running Node and provides reinstall recovery", () => {
		const diagnostic = vi.fn();
		expect(resolveLaunchNode({ env: { PATH: "" }, onDiagnostic: diagnostic })).toBe(
			realpathSync(process.execPath),
		);
		expect(diagnostic).toHaveBeenCalledWith(
			expect.stringContaining("npx @pharaoh-so/mcp@latest install"),
		);
	});

	it("normalizes npx-cli.js to its validated npm sibling", async () => {
		const root = mkdtempSync(join(tmpdir(), "pharaoh-npm-"));
		roots.push(root);
		const npm = npmFixture(join(root, "npm"));
		const run = vi.fn(() => "10.9.0\n");
		await expect(
			resolveNpmCli({ env: { PATH: "", npm_execpath: join(dirname(npm), "npx-cli.js") }, run }),
		).resolves.toBe(realpathSync(npm));
		expect(run).toHaveBeenCalledWith(
			expect.any(String),
			[realpathSync(npm), "--version"],
			expect.objectContaining({ timeout: 15_000, shell: false }),
		);
	});

	it("finds the npm layout beside Windows Node without reading npm.cmd", async () => {
		const root = mkdtempSync(join(tmpdir(), "pharaoh Windows layout "));
		roots.push(root);
		write(join(root, "node.exe"));
		write(join(root, "npm.cmd"), "do not execute or interpret this command file");
		const npm = npmFixture(join(root, "node_modules", "npm"));
		await expect(
			resolveNpmCli({
				platform: "win32",
				execPath: join(root, "node.exe"),
				env: { Path: root },
				run: () => "10.9.0",
			}),
		).resolves.toBe(realpathSync(npm));
	});

	it("rejects invalid package hints without executing them", async () => {
		const root = mkdtempSync(join(tmpdir(), "pharaoh-invalid-npm-"));
		roots.push(root);
		const hint = npmFixture(join(root, "not-npm"));
		write(join(root, "not-npm", "package.json"), '{"name":"not-npm","version":"10.9.0"}');
		write(join(root, "node"));
		const run = vi.fn(() => "10.9.0");
		await expect(
			resolveNpmCli({ execPath: join(root, "node"), env: { PATH: "", npm_execpath: hint }, run }),
		).rejects.toThrow("working npm installation");
		expect(run).not.toHaveBeenCalled();
	});
});
