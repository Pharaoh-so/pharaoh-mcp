/** Prepare an exact-version runtime whose path survives npm cache eviction. */
import { type ExecFileSyncOptionsWithStringEncoding, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	type Stats,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { feedHash, privateFeedPath, readFeedJSON } from "../runtime/feed-io.mjs";
import { feedRootForCredentials, readFeedSignIn, readOpenedFile } from "../runtime/feed-signin.mjs";
import {
	LAUNCHER_NAME,
	newerVersion,
	PINNED_SIGNERS,
	packageRoot,
	RELEASE_LIMITS,
	RELEASE_MANIFEST,
	readPointer,
	releaseSigningRequired,
	removePointer,
	type SignerPins,
	stagedReleaseVerified,
	usableVersion,
	verifyRelease,
	withActivateLock,
	writePointer,
} from "../runtime/launcher-v1.mjs";
import { runtimeRefusal } from "../runtime/pharaoh-tls.mjs";
import { fetchReleaseEvidence, stagePackageJson } from "../runtime/release-evidence.mjs";
import {
	isProtectedDirectory,
	withProtectedDirectory,
	writableProfileDirectory,
} from "../runtime/update-notice.mjs";
import { holdVersion } from "./auto-update.js";
import {
	acquireCredentialsLock,
	CREDENTIALS_PATH,
	CREDENTIALS_READ_LIMIT,
	type CredentialSnapshot,
	type Credentials,
	isExpired,
	profileWrites,
	readCredentialSnapshot,
	writeCredentials,
} from "./credentials.js";
import type { LaunchConfig } from "./install-types.js";
import { localAnalyzerInstallStatus } from "./local/worker-host.js";
import {
	loadAndRefresh,
	matchesOrigin,
	type RefreshOutcome,
	sameCredentialSnapshot,
} from "./refresh.js";
import { getPackageVersion, PACKAGE_NAME } from "./version.js";

const RECOVERY = "npx @pharaoh-so/mcp@latest install";
/** The npm registry the updater installs from; a user's mirror or registry setting is never used. */
export const NPM_REGISTRY = "https://registry.npmjs.org/";
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LOCK_TIMEOUT_MS = 150_000;
/** All npm time for one runtime install, retry included; below LOCK_TIMEOUT_MS, so lock waiters outlast it. */
const INSTALL_TIMEOUT_MS = 120_000;
const pending = new Map<string, Promise<LaunchConfig>>();

/** An installer error whose message is safe to display without npm diagnostics. */
export class RuntimeSetupError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RuntimeSetupError";
	}
}

/** npm refused a package whose tarball is not on the registry, before downloading it. */
export class OffRegistryTarballError extends RuntimeSetupError {
	constructor(message: string) {
		super(message);
		this.name = "OffRegistryTarballError";
	}
}

/**
 * Whether npm stopped because a tarball lives outside the registry: npm 12 refuses
 * "remote" packages by default (EALLOWREMOTE) before fetching them, which is the verdict
 * the update's lockfile check reaches on older npm after the download.
 * @param error - What the npm process rejected with (its stderr is read, never shown).
 */
export function refusedRemoteTarball(error: unknown): boolean {
	const stderr = (error as { stderr?: unknown } | null | undefined)?.stderr;
	return typeof stderr === "string" && /\bEALLOWREMOTE\b/.test(stderr);
}

/** Process seam for fixtures; production always invokes an absolute executable. */
export type RuntimeRunner = (
	file: string,
	args: readonly string[],
	options: ExecFileSyncOptionsWithStringEncoding,
) => string;

export interface RuntimeOptions {
	home?: string;
	/** Reused sign-in's existing .pharaoh directory. Never create it or change its mode. */
	protectedParent?: string;
	env?: NodeJS.ProcessEnv;
	execPath?: string;
	platform?: NodeJS.Platform;
	version?: string;
	run?: RuntimeRunner;
	/** Atomic filesystem seam for publication failure fixtures. */
	rename?: (from: string, to: string) => void;
	onDiagnostic?: (message: string) => void;
	/** Called once, just before a fresh install or repair downloads `version`; never when the runtime is current. */
	onInstall?: (version: string) => void;
	lockTimeoutMs?: number;
	/** Stops a preparation the caller no longer needs: npm is killed, and the lock and stage are released. */
	signal?: AbortSignal;
	/** Preserve npm's relative TLS paths when installation moves to neutral staging. */
	sourceCwd?: string;
	/** Internal neutral directory used for npm's version probe. */
	cwd?: string;
	/** Fixtures: release keys to require instead of the pinned ones, and where evidence comes from. */
	releasePins?: SignerPins;
	fetchImpl?: typeof fetch;
}

function fail(message: string): never {
	throw new RuntimeSetupError(`${message} Run ${RECOVERY} to retry.`);
}

function isFile(file: string): boolean {
	try {
		return statSync(file).isFile();
	} catch {
		return false;
	}
}

function entryExists(file: string): boolean {
	try {
		lstatSync(file);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function environmentValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
	return key ? env[key] : undefined;
}

function pathDirectories(options: RuntimeOptions): string[] {
	return (environmentValue(options.env ?? process.env, "PATH") ?? "")
		.split((options.platform ?? process.platform) === "win32" ? ";" : ":")
		.filter((directory) => isAbsolute(directory));
}

function temporaryPath(file: string): boolean {
	return /(?:^|[/\\])(?:_npx|tmp|temp|\.tmp)(?:[/\\]|$)|[/\\]var[/\\]folders[/\\]/i.test(file);
}

/**
 * Prefer a persistent PATH alias that resolves to the Node running this installer. Registrations
 * and hooks run this Node later, so one that can't make post-quantum connections is never pinned.
 */
export function resolveLaunchNode(options: RuntimeOptions = {}): string {
	const refusal = runtimeRefusal();
	if (refusal) throw new RuntimeSetupError(refusal);
	const executable = options.execPath ?? process.execPath;
	if (!isAbsolute(executable) || !isFile(executable)) {
		fail("Pharaoh could not find its Node.js executable.");
	}
	const target = realpathSync(executable);
	const name = (options.platform ?? process.platform) === "win32" ? "node.exe" : "node";
	for (const directory of pathDirectories(options)) {
		const candidate = join(directory, name);
		if (temporaryPath(candidate) || !isFile(candidate)) continue;
		if (realpathSync(candidate) === target) return candidate;
	}
	options.onDiagnostic?.(
		`Pharaoh will use the current Node.js installation. If it moves, run ${RECOVERY} again.`,
	);
	return target;
}

const execFileAsync = promisify(execFile);

/**
 * Run npm without blocking the event loop, so sign-in and the installer's progress line
 * keep running meanwhile. A fixture runner keeps its synchronous seam.
 * @returns npm's standard output
 */
async function runNpm(
	options: RuntimeOptions,
	file: string,
	args: readonly string[],
	settings: ExecFileSyncOptionsWithStringEncoding,
): Promise<string> {
	options.signal?.throwIfAborted();
	if (options.run) return options.run(file, args, settings);
	// execFile pipes every stream, so close stdin to match the synchronous "ignore":
	// an npm prompt then ends at once instead of waiting out the timeout.
	const { stdio: _pipes, ...asyncSettings } = settings;
	const run = execFileAsync(file, [...args], { ...asyncSettings, signal: options.signal });
	run.child.stdin?.end();
	return (await run).stdout;
}

/**
 * Whether an npm setting names a registry, proxy, TLS, credential or cache value a user
 * configures. The cache is the one npx just filled with this release.
 */
export function registryKey(key: string): boolean {
	return (
		/^(?:@[^:]+:)?registry$/i.test(key) ||
		/^(?:https?-proxy|proxy|noproxy|strict-ssl|cafile|ca(?:\[\])?|cert|key|certfile|keyfile|always-auth|_auth|_authtoken|username|_password|email|cache)$/i.test(
			key,
		) ||
		/^\/\/[^\s=]+:(?:_authToken|_auth|username|_password|certfile|keyfile|always-auth)$/i.test(key)
	);
}

/**
 * An npm setting for the network path (proxy, trust anchors, client certificates) rather than a
 * registry or a credential. strict-ssl is left out: the updater always checks TLS.
 */
function transportKey(key: string): boolean {
	return /^(?:https?-proxy|proxy|noproxy|cafile|ca(?:\[\])?|cert|key|certfile|keyfile)$/i.test(key);
}

/** Settings whose value is a file path, resolved before npm runs from the neutral stage. */
function tlsPathKey(key: string): boolean {
	return /(?:^|:)(?:cafile|certfile|keyfile|cache)$/i.test(key);
}

function tlsPath(value: string, options: RuntimeOptions): string {
	const env = options.env ?? process.env;
	const expanded = value.replace(/\$\{([^}]+)\}/g, (_match, name: string) => {
		const optional = name.endsWith("?");
		const replacement = env[optional ? name.slice(0, -1) : name];
		if (replacement === undefined && !optional)
			fail("Pharaoh could not resolve npm's TLS file path environment.");
		return replacement ?? "";
	});
	if (!expanded || expanded === "null") return expanded;
	if (/^~[/\\]/.test(expanded)) return resolve(options.home ?? homedir(), expanded.slice(2));
	return resolve(options.sourceCwd ?? process.cwd(), expanded);
}

/** A path setting's resolved value. A cache path that can't be resolved is dropped, so npm uses its default. */
function settingPath(key: string, value: string, options: RuntimeOptions): string | undefined {
	try {
		return tlsPath(value, options);
	} catch (error) {
		if (/(?:^|:)cache$/i.test(key)) return undefined;
		throw error;
	}
}

/**
 * Keep registry credentials while preventing inherited install or loader redirection.
 * `keep` narrows which npm settings pass (the updater keeps only the network path).
 */
function npmEnvironment(options: RuntimeOptions, keep = registryKey): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(options.env ?? process.env)) {
		// npmrc token interpolation uses ordinary variables such as NPM_TOKEN.
		if (/^npm_config_/i.test(key)) {
			const setting = key.replace(/^npm_config_/i, "");
			if (!keep(setting)) continue;
		}
		if (/^(?:NODE_OPTIONS|NODE_PATH|LD_PRELOAD|DYLD_.+)$/i.test(key)) continue;
		const setting = key.replace(/^npm_config_/i, "");
		if (value === undefined || !tlsPathKey(setting)) env[key] = value;
		else {
			const path = settingPath(setting, value, options);
			if (path !== undefined) env[key] = path;
		}
	}
	return env;
}

function npmSettings(
	options: RuntimeOptions,
	keep = registryKey,
): ExecFileSyncOptionsWithStringEncoding {
	return {
		cwd: options.cwd ?? options.home ?? homedir(),
		env: npmEnvironment(options, keep),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 15_000,
		maxBuffer: 1024 * 1024,
		windowsHide: true,
		shell: false,
	};
}

function npmEntry(candidate: string): string | null {
	if (!isAbsolute(candidate) || !isFile(candidate)) return null;
	const actual = realpathSync(candidate);
	const entry = basename(actual) === "npx-cli.js" ? join(dirname(actual), "npm-cli.js") : actual;
	if (basename(entry) !== "npm-cli.js" || !isFile(entry)) return null;
	try {
		const root = dirname(dirname(entry));
		const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		if (
			pkg.name === "npm" &&
			SEMVER.test(pkg.version) &&
			pkg.bin?.npm === "bin/npm-cli.js" &&
			realpathSync(entry) === realpathSync(join(root, "bin", "npm-cli.js"))
		) {
			return realpathSync(entry);
		}
	} catch {
		// Invalid discovery hints never become executable candidates.
	}
	return null;
}

/** Locate and validate npm without executing a PATH shell wrapper. */
export async function resolveNpmCli(
	options: RuntimeOptions = {},
	keep = registryKey,
): Promise<string> {
	const executable = options.execPath ?? process.execPath;
	const node = resolveLaunchNode({ ...options, onDiagnostic: undefined });
	const nodeDirectory = dirname(realpathSync(executable));
	const candidates = [
		environmentValue(options.env ?? process.env, "npm_execpath"),
		join(nodeDirectory, "node_modules", "npm", "bin", "npm-cli.js"),
		join(nodeDirectory, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
		...pathDirectories(options).flatMap((directory) => [
			join(directory, "npm"),
			join(directory, "node_modules", "npm", "bin", "npm-cli.js"),
		]),
	];
	for (const candidate of new Set(candidates)) {
		if (!candidate) continue;
		const entry = npmEntry(candidate);
		if (!entry) continue;
		try {
			const version = (
				await runNpm(options, node, [entry, "--version"], npmSettings(options, keep))
			).trim();
			if (SEMVER.test(version)) return entry;
		} catch {
			// Continue to another validated npm installation, without exposing its output.
		}
	}
	fail(
		"Pharaoh could not find a working npm installation. Install Node.js 22.20 or later with npm.",
	);
}

function privateDirectory(directory: string, preserve = false): void {
	if (!preserve && !existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
	const stat = lstatSync(directory, { throwIfNoEntry: false });
	if (!stat?.isDirectory() || stat.isSymbolicLink()) fail("Pharaoh's runtime directory is unsafe.");
	if (process.getuid && stat.uid !== process.getuid())
		fail("Pharaoh's runtime directory has another owner.");
	if (preserve) {
		const mode = stat.mode & 0o777;
		if (!process.getuid || (mode !== 0o500 && mode !== 0o700))
			fail("Pharaoh's runtime directory is unsafe.");
		return;
	}
	if (process.platform !== "win32") chmodSync(directory, 0o700);
}

function runtimeRoot(home: string, protectedParent?: string): string {
	if (!isAbsolute(home) || !statSync(home).isDirectory())
		fail("Pharaoh could not access the home directory.");
	// Only the home may be aliased. Check .pharaoh itself before preparing any descendants.
	let directory = join(realpathSync(home), ".pharaoh");
	if (
		protectedParent !== undefined &&
		protectedParent !== directory &&
		protectedParent !== join(home, ".pharaoh")
	)
		fail("Pharaoh's runtime directory is unsafe.");
	privateDirectory(directory, protectedParent !== undefined);
	for (const name of ["runtimes", "mcp"]) {
		directory = join(directory, name);
		privateDirectory(directory);
	}
	return directory;
}

function contained(root: string, file: string): boolean {
	const path = relative(root, realpathSync(file));
	return (
		path !== ".." &&
		!path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
		!isAbsolute(path)
	);
}

function validateTree(root: string, directory = root): void {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const file = join(directory, entry.name);
		if (entry.isSymbolicLink()) {
			if (basename(directory) !== ".bin" || !contained(root, file) || !statSync(file).isFile()) {
				fail("Pharaoh's installed runtime contains an unexpected link.");
			}
		} else if (entry.isDirectory()) validateTree(root, file);
		else if (!entry.isFile()) fail("Pharaoh's installed runtime contains an unexpected file type.");
	}
}

function validateRuntime(root: string, version: string): string {
	const packageRoot = join(root, "node_modules", "@pharaoh-so", "mcp");
	const entry = join(packageRoot, "dist", "index.js");
	try {
		if (lstatSync(root).isSymbolicLink()) fail("Pharaoh's installed runtime is unsafe.");
		const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
		const marker = JSON.parse(readFileSync(join(root, ".pharaoh-runtime.json"), "utf8"));
		if (
			pkg.name !== PACKAGE_NAME ||
			pkg.version !== version ||
			pkg.bin?.["pharaoh-mcp"] !== "./dist/index.js" ||
			marker.package !== PACKAGE_NAME ||
			marker.version !== version ||
			!isFile(entry)
		)
			fail("Pharaoh's installed runtime could not be verified.");
		validateTree(root);
		const sdk = createRequire(entry).resolve("@modelcontextprotocol/sdk/client/index.js");
		if (!contained(root, sdk)) fail("Pharaoh's installed runtime is missing its own MCP SDK.");
		return entry;
	} catch (error) {
		if (error instanceof RuntimeSetupError) throw error;
		fail("Pharaoh's installed runtime could not be verified.");
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function lockOwner(directory: string): { pid: number; token: string } | null {
	try {
		const owner = JSON.parse(readFileSync(join(directory, "owner.json"), "utf8"));
		return Number.isInteger(owner.pid) && owner.pid > 0 && typeof owner.token === "string"
			? owner
			: null;
	} catch {
		return null;
	}
}

interface RuntimeLock {
	assertHeld(): void;
	release(): void;
}

async function acquireLock(
	root: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<RuntimeLock> {
	const directory = join(root, ".install-lock");
	const token = randomUUID();
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (signal?.aborted) fail("Pharaoh stopped preparing its runtime.");
		let created = false;
		try {
			mkdirSync(directory, { mode: 0o700 });
			created = true;
			writeFileSync(join(directory, "owner.json"), JSON.stringify({ pid: process.pid, token }), {
				mode: 0o600,
				flag: "wx",
			});
			return {
				assertHeld() {
					if (lockOwner(directory)?.token !== token) fail("Pharaoh's installation lock changed.");
				},
				release() {
					if (lockOwner(directory)?.token === token) {
						rmSync(directory, { recursive: true, force: true });
					}
				},
			};
		} catch (error) {
			if (created) {
				rmSync(directory, { recursive: true, force: true });
				fail("Pharaoh could not record its installation lock.");
			}
			if ((error as NodeJS.ErrnoException).code !== "EEXIST")
				fail("Pharaoh could not lock its runtime directory.");
		}
		let stat: Stats;
		try {
			stat = lstatSync(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			fail("Pharaoh could not inspect its runtime lock.");
		}
		if (!stat.isDirectory() || stat.isSymbolicLink()) fail("Pharaoh's runtime lock is unsafe.");
		const owner = lockOwner(directory);
		if (
			(owner && !processAlive(owner.pid)) ||
			(!owner && Date.now() - stat.mtimeMs > LOCK_TIMEOUT_MS)
		) {
			const stale = join(root, `.stale-lock-${randomUUID()}`);
			try {
				renameSync(directory, stale);
				rmSync(stale, { recursive: true, force: true });
			} catch {
				// Another installer may have reclaimed it first.
			}
			continue;
		}
		await new Promise((resolveWait) => setTimeout(resolveWait, 100));
	}
	fail("Another Pharaoh installation is still preparing the runtime.");
}

async function registryConfig(
	options: RuntimeOptions,
	npm: string,
	node: string,
	keep = registryKey,
): Promise<string> {
	const env = options.env ?? process.env;
	const home = options.home ?? homedir();
	let global = environmentValue(env, "npm_config_globalconfig");
	if (!global) {
		try {
			global = (
				await runNpm(
					options,
					node,
					[npm, "config", "get", "globalconfig"],
					npmSettings(options, keep),
				)
			).trim();
		} catch {
			fail("Pharaoh could not read npm's registry configuration.");
		}
	}
	const user = environmentValue(env, "npm_config_userconfig") ?? join(home, ".npmrc");
	const lines: string[] = [];
	for (const file of [global, user]) {
		if (!isAbsolute(file) || !existsSync(file)) continue;
		for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
			const match = /^\s*([^;#=][^=]*?)\s*=(.*)$/.exec(line);
			if (!match || !keep(match[1].trim())) continue;
			const key = match[1].trim();
			if (!tlsPathKey(key)) {
				lines.push(line);
				continue;
			}
			let value = match[2].trim();
			if (value.startsWith('"')) {
				try {
					value = JSON.parse(value);
				} catch {
					fail("Pharaoh could not read npm's TLS file path. Use an absolute path.");
				}
			} else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
			else value = value.replace(/\s+[;#].*$/, "").trim();
			if (typeof value !== "string") fail("Pharaoh could not read npm's TLS file path.");
			const path = settingPath(key, value, options);
			if (path !== undefined) lines.push(`${key}=${JSON.stringify(path)}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

function removeAbandonedStages(root: string): void {
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.name.startsWith(".stage-") || !entry.isDirectory()) continue;
		const directory = join(root, entry.name);
		const marker = join(directory, ".runtime-stage.json");
		if (!isFile(marker)) continue;
		try {
			const owner = JSON.parse(readFileSync(marker, "utf8"));
			if (Number.isInteger(owner.pid) && owner.pid > 0 && !processAlive(owner.pid)) {
				rmSync(directory, { recursive: true, force: true });
			}
		} catch {
			// An unrecognized directory is preserved rather than treated as installer output.
		}
	}
}

/**
 * npm args to install one exact version into a private prefix: no scripts, no audit, no
 * global config. With a signed release lockfile in the prefix it is `npm ci`, which installs
 * exactly that tree and checks every tarball against the lock's sha512.
 */
function installArgs(
	npm: string,
	version: string,
	staging: string,
	extra: readonly string[],
	npmrc: string,
	emptyConfig: string,
	fromLock = false,
): string[] {
	return [
		npm,
		...(fromLock ? ["ci"] : ["install", `${PACKAGE_NAME}@${version}`]),
		"--prefix",
		staging,
		"--global=false",
		"--workspaces=false",
		"--ignore-scripts",
		"--omit=dev",
		"--no-audit",
		"--no-fund",
		...extra,
		"--userconfig",
		npmrc,
		"--globalconfig",
		emptyConfig,
	];
}

/** Signed release evidence a stage installs from: the manifest and the lockfile it signs. */
export interface ReleaseEvidence {
	manifest: Buffer;
	lock: Buffer;
}

/** Write the release's project, signed lockfile and manifest into a stage, for npm ci. */
function writeEvidence(stage: string, version: string, evidence: ReleaseEvidence): void {
	writeFileSync(join(stage, "package.json"), stagePackageJson(version), { mode: 0o600 });
	writeFileSync(join(stage, "package-lock.json"), evidence.lock, { mode: 0o600 });
	writeFileSync(join(stage, RELEASE_MANIFEST), evidence.manifest, { mode: 0o600 });
}

/**
 * This release's evidence, verified under the pinned release keys, when they exist:
 * an install then runs only bytes the signed lockfile names. Null before keys are pinned.
 */
async function installEvidence(
	options: RuntimeOptions,
	version: string,
): Promise<ReleaseEvidence | null> {
	const pins = options.releasePins ?? PINNED_SIGNERS.release;
	if (!releaseSigningRequired(pins)) return null;
	try {
		const evidence = await fetchReleaseEvidence(version, { fetchImpl: options.fetchImpl });
		verifyRelease(evidence.manifest, evidence.lock, { version, pins });
		return evidence;
	} catch (error) {
		return fail(`Pharaoh ${version}'s signed release did not verify: ${(error as Error).message}.`);
	}
}

async function prepareRuntime(options: RuntimeOptions, version: string): Promise<LaunchConfig> {
	const root = runtimeRoot(options.home ?? homedir(), options.protectedParent);
	const command = resolveLaunchNode(options);
	const lock = await acquireLock(root, options.lockTimeoutMs ?? LOCK_TIMEOUT_MS, options.signal);
	let staging: string | undefined;
	let hostedFallback: LaunchConfig | undefined;
	try {
		removeAbandonedStages(root);
		const destination = join(root, version);
		const pins = options.releasePins ?? PINNED_SIGNERS.release;
		if (entryExists(destination)) {
			try {
				const entry = validateRuntime(destination, version);
				if (releaseSigningRequired(pins) && !stagedReleaseVerified(root, version, pins))
					fail("Pharaoh's installed runtime has no verified release signature.");
				const launch = { command, args: [entry] };
				if (localAnalyzerInstallStatus(dirname(dirname(entry))) !== "repair-needed") return launch;
				// An optional fetch can fail without invalidating the hosted runtime.
				hostedFallback = launch;
			} catch (error) {
				if (!(error instanceof RuntimeSetupError)) throw error;
				// Build a complete replacement before moving the damaged runtime aside.
			}
		}
		options.onInstall?.(version);
		staging = mkdtempSync(join(root, `.stage-${version}-`));
		privateDirectory(staging);
		writeFileSync(join(staging, ".runtime-stage.json"), JSON.stringify({ pid: process.pid }), {
			mode: 0o600,
		});
		const evidence = await installEvidence(options, version);
		if (evidence) writeEvidence(staging, version, evidence);
		else writeFileSync(join(staging, "package.json"), '{"private":true}\n', { mode: 0o600 });
		const npm = await resolveNpmCli({ ...options, cwd: staging });
		const npmrc = join(staging, ".npmrc");
		const emptyConfig = join(staging, ".empty-npmrc");
		writeFileSync(npmrc, await registryConfig({ ...options, cwd: staging }, npm, command), {
			mode: 0o600,
		});
		writeFileSync(emptyConfig, "", { mode: 0o600 });
		// npx has just cached this exact release and its dependencies, so prefer npm's cache: npm
		// still checks every tarball's integrity and fetches whatever isn't cached. Under
		// --prefer-offline npm never refreshes a cached version list, so one older than this
		// release fails (ETARGET) and one older than the analyzer's pin drops it; the same
		// install then runs once more with --prefer-online, which rechecks every cached list,
		// within the same time budget.
		const deadline = Date.now() + INSTALL_TIMEOUT_MS;
		const prefix = staging;
		const install = (extra: readonly string[]) =>
			runNpm(
				options,
				command,
				evidence
					? installArgs(npm, version, prefix, extra, npmrc, emptyConfig, true)
					: installArgs(
							npm,
							version,
							prefix,
							["--package-lock=false", ...extra],
							npmrc,
							emptyConfig,
						),
				{ ...npmSettings(options), cwd: prefix, timeout: deadline - Date.now() },
			);
		let cached = false;
		try {
			await install(["--prefer-offline"]);
			cached =
				localAnalyzerInstallStatus(join(staging, "node_modules", PACKAGE_NAME)) !== "repair-needed";
		} catch {
			// Retried online below.
		}
		if (!cached) {
			rmSync(join(staging, "node_modules"), { recursive: true, force: true });
			try {
				// A timeout of 0 would mean none at all.
				if (deadline - Date.now() < 1_000) throw new Error("No time left to install online.");
				await install(["--prefer-online"]);
			} catch {
				fail("Pharaoh could not install its exact-version runtime. Check npm registry access.");
			}
		}
		rmSync(npmrc, { force: true });
		rmSync(emptyConfig, { force: true });
		rmSync(join(staging, ".runtime-stage.json"), { force: true });
		writeFileSync(
			join(staging, ".pharaoh-runtime.json"),
			JSON.stringify({ package: PACKAGE_NAME, version }),
			{ mode: 0o600 },
		);
		const stagedEntry = validateRuntime(staging, version);
		if (hostedFallback && localAnalyzerInstallStatus(dirname(dirname(stagedEntry))) !== "ready")
			return hostedFallback;
		lock.assertHeld();
		const rename = options.rename ?? renameSync;
		const backup = entryExists(destination)
			? join(root, `.invalid-${version}-${randomUUID()}`)
			: undefined;
		if (backup) rename(destination, backup);
		try {
			rename(staging, destination);
		} catch (error) {
			if (backup && !entryExists(destination)) rename(backup, destination);
			throw error;
		}
		staging = undefined;
		return {
			command,
			args: [join(destination, "node_modules", "@pharaoh-so", "mcp", "dist", "index.js")],
		};
	} catch (error) {
		if (hostedFallback && isFile(hostedFallback.args[0])) return hostedFallback;
		if (error instanceof RuntimeSetupError) throw error;
		return fail("Pharaoh could not prepare its runtime safely.");
	} finally {
		if (staging) rmSync(staging, { recursive: true, force: true });
		lock.release();
	}
}

/** Stage a fresh install or repair privately, then atomically publish the verified runtime. */
export function ensureRuntime(options: RuntimeOptions = {}): Promise<LaunchConfig> {
	const version = options.version ?? getPackageVersion();
	if (!SEMVER.test(version) || version === "0.0.0") {
		return Promise.reject(
			new RuntimeSetupError(`Pharaoh could not read its package version. Run ${RECOVERY} again.`),
		);
	}
	const key = JSON.stringify([
		resolve(options.home ?? homedir()),
		version,
		options.protectedParent,
	]);
	const active = pending.get(key);
	if (active) return active;
	const preparation = prepareRuntime(
		{ ...options, sourceCwd: options.sourceCwd ?? process.cwd() },
		version,
	).finally(() => pending.delete(key));
	pending.set(key, preparation);
	return preparation;
}

/** An npm run's exit code and stdout; a non-zero exit is an answer, not an error. */
export interface NpmResult {
	code: number;
	stdout: string;
}

/** Process seam for the updater's asynchronous npm runs (fixtures). */
export type AsyncRuntimeRunner = (
	file: string,
	args: readonly string[],
	options: ExecFileSyncOptionsWithStringEncoding,
) => Promise<NpmResult>;

function runAsync(
	file: string,
	args: readonly string[],
	settings: ExecFileSyncOptionsWithStringEncoding,
): Promise<NpmResult> {
	return new Promise((resolveRun, reject) => {
		execFile(file, args, { ...settings, encoding: "utf8" }, (error, stdout) => {
			const code = (error as { code?: unknown } | null)?.code;
			// A spawn failure or a timeout has no exit code: that is an error, not an answer.
			if (error && typeof code !== "number") reject(error);
			else resolveRun({ code: error ? (code as number) : 0, stdout: String(stdout) });
		});
	});
}

/** What a verifier gets: the staged install and npm in it, under the same pinned settings. */
export interface VerifiedStage {
	/** The private staging directory: an npm prefix with its package-lock.json. */
	staging: string;
	/** Run npm in the stage. */
	npm: (args: readonly string[]) => Promise<NpmResult>;
}

/** Options for {@link stageVerifiedRuntime}; `registry` and `runAsync` exist for fixtures only. */
export interface VerifiedRuntimeOptions extends RuntimeOptions {
	version: string;
	registry?: string;
	runAsync?: AsyncRuntimeRunner;
	/** Verified release evidence: the stage installs exactly its lockfile (npm ci) and keeps its manifest. */
	evidence?: ReleaseEvidence;
	/** Leave a directory for this version that is already there, however it looks. */
	onlyNew?: boolean;
}

/** The updater reports these two lock failures separately from an installation failure. */
export class RegistryLockError extends RuntimeSetupError {
	constructor(
		readonly reason: "no-lockfile" | "off-registry",
		message: string,
	) {
		super(message);
	}
}

/**
 * Every package in the stage's lockfile came from the registry with an sha512
 * integrity value, and the root package is this exact version from its
 * canonical tarball URL.
 *
 * @returns The root package's integrity value
 */
export function registryLockIntegrity(
	bytes: Buffer,
	version: string,
	registry = NPM_REGISTRY,
): string {
	let lock: {
		packages?: Record<string, { resolved?: unknown; integrity?: unknown; link?: unknown }>;
	};
	try {
		lock = JSON.parse(bytes.toString("utf8"));
	} catch {
		throw new RegistryLockError("no-lockfile", "npm left no lockfile to check.");
	}
	const packages = Object.entries(lock.packages ?? {}).filter(([path]) => path !== "");
	if (!packages.length) throw new RegistryLockError("no-lockfile", "npm's lockfile lists nothing.");
	for (const [path, entry] of packages) {
		if (
			entry.link ||
			typeof entry.resolved !== "string" ||
			!entry.resolved.startsWith(registry) ||
			typeof entry.integrity !== "string" ||
			!entry.integrity.startsWith("sha512-")
		)
			throw new RegistryLockError("off-registry", `${path} did not come from ${registry}.`);
	}
	const root = lock.packages?.["node_modules/@pharaoh-so/mcp"];
	if (root?.resolved !== `${registry}@pharaoh-so/mcp/-/mcp-${version}.tgz`)
		throw new RegistryLockError(
			"off-registry",
			"The package did not come from its registry tarball.",
		);
	return root.integrity as string;
}

/** Materialize a fresh package under pinned npm settings without publishing it. */
async function installRegistryStage(
	options: VerifiedRuntimeOptions,
	stage: string,
	command: string,
	registry: string,
	keep = transportKey,
): Promise<VerifiedStage> {
	const { version } = options;
	writeFileSync(join(stage, ".runtime-stage.json"), JSON.stringify({ pid: process.pid }), {
		mode: 0o600,
	});
	if (options.evidence) writeEvidence(stage, version, options.evidence);
	else writeFileSync(join(stage, "package.json"), '{"private":true}\n', { mode: 0o600 });
	const settings = { ...options, cwd: stage, sourceCwd: options.sourceCwd ?? process.cwd() };
	const npm = await resolveNpmCli(settings, keep);
	const npmrc = join(stage, ".npmrc");
	const emptyConfig = join(stage, ".empty-npmrc");
	writeFileSync(
		npmrc,
		`${await registryConfig(settings, npm, command, keep)}registry=${registry}\n`,
		{ mode: 0o600 },
	);
	writeFileSync(emptyConfig, "", { mode: 0o600 });
	const pinned = ["--registry", registry, "--strict-ssl=true"];
	// A tarball that fails its integrity check fails again: retry the network briefly, not for minutes.
	const retries = [
		"--fetch-retries=1",
		"--fetch-retry-mintimeout=1000",
		"--fetch-retry-maxtimeout=5000",
	];
	const npmEnv = { ...npmSettings(settings, keep), cwd: stage, timeout: INSTALL_TIMEOUT_MS };
	options.onInstall?.(version);
	try {
		await runNpm(
			options,
			command,
			options.evidence
				? installArgs(npm, version, stage, [...pinned, ...retries], npmrc, emptyConfig, true)
				: installArgs(
						npm,
						version,
						stage,
						["--package-lock=true", ...pinned, ...retries],
						npmrc,
						emptyConfig,
					),
			npmEnv,
		);
	} catch (error) {
		if (refusedRemoteTarball(error))
			throw new OffRegistryTarballError("The package did not come from its registry tarball.");
		fail("Pharaoh could not install the update from npm's registry.");
	}
	const run = options.runAsync ?? runAsync;
	return {
		staging: stage,
		npm: (args) =>
			run(
				command,
				[npm, ...args, ...pinned, "--userconfig", npmrc, "--globalconfig", emptyConfig],
				npmEnv,
			),
	};
}

function releaseFile(path: string, limit: number): Buffer {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (stat.isFile() && stat.size <= limit) {
			const bytes = readOpenedFile(fd, stat.size, limit);
			if (bytes && bytes.length === stat.size) return bytes;
		}
		fail("Pharaoh's installed runtime could not be verified.");
	} finally {
		closeSync(fd);
	}
}

/**
 * Hash memory files from the authenticated tarball independently of the installed copy.
 * The caller releases its memory lock for npm and checks the same evidence again at activation.
 */
export async function verifyMemoryRelease(
	options: RuntimeOptions & { version: string; entry: string },
	digest: (packageRoot: URL) => string,
) {
	const { entry, version, signal } = options;
	const root = join(realpathSync(options.home ?? homedir()), ".pharaoh/runtimes/mcp");
	const readEvidence = () => {
		signal?.throwIfAborted();
		if (
			!SEMVER.test(version) ||
			version === "0.0.0" ||
			entry !== join(packageRoot(root, version), "dist/index.js") ||
			realpathSync(entry) !== entry ||
			!isFile(entry)
		)
			fail("Pharaoh's installed runtime could not be verified.");
		return {
			manifest: releaseFile(join(root, version, RELEASE_MANIFEST), RELEASE_LIMITS.manifest),
			lock: releaseFile(join(root, version, "package-lock.json"), RELEASE_LIMITS.lock),
		};
	};
	const evidence = readEvidence();
	const { integrity } = verifyRelease(evidence.manifest, evidence.lock, {
		version,
		pins: options.releasePins ?? PINNED_SIGNERS.release,
	});
	registryLockIntegrity(evidence.lock, version);
	const recheck = () => {
		const current = readEvidence();
		if (!current.manifest.equals(evidence.manifest) || !current.lock.equals(evidence.lock))
			fail("Pharaoh's installed runtime could not be verified.");
	};
	const stage = mkdtempSync(join(root, ".stage-memory-"));
	try {
		privateDirectory(stage);
		// Even "npm config" can check for npm updates on an empty cache. Disable
		// that probe while preserving npx's cache and offline policy.
		const env = { ...(options.env ?? process.env), npm_config_update_notifier: "false" };
		const keep = (key: string) =>
			transportKey(key) || /^(cache|offline)$/i.test(key) || key === "update_notifier";
		const timeout = AbortSignal.timeout(INSTALL_TIMEOUT_MS);
		const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
		await installRegistryStage(
			{ ...options, env, signal: deadline, evidence },
			stage,
			resolveLaunchNode(options),
			NPM_REGISTRY,
			keep,
		);
		deadline.throwIfAborted();
		const sha256 = digest(pathToFileURL(`${join(stage, "node_modules", PACKAGE_NAME)}/`));
		return { version, entry, integrity, sha256, recheck };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

/**
 * Install one exact version from npm's registry into a private stage, have
 * `verify` accept or reject it, and publish it as ~/.pharaoh/runtimes/mcp/<version>
 * only if no such directory exists: an existing version directory is never
 * replaced, so a running or active version is never touched. npm runs with the
 * registry pinned (the user's registry, mirror and credential settings are
 * dropped; proxy and TLS settings stay), scripts off, and a lockfile, which is
 * the record of where every package came from. Any rejection or failure removes
 * the stage.
 *
 * @param options - The version, plus runtime fixtures
 * @param verify - Throws to reject the stage; may write files into it (the receipt)
 * @returns The published version directory
 */
export async function stageVerifiedRuntime(
	options: VerifiedRuntimeOptions,
	verify: (stage: VerifiedStage) => Promise<void>,
): Promise<string> {
	const { version } = options;
	if (!SEMVER.test(version) || version === "0.0.0") fail("Pharaoh could not read the version.");
	const registry = options.registry ?? NPM_REGISTRY;
	const root = runtimeRoot(options.home ?? homedir(), options.protectedParent);
	const command = resolveLaunchNode(options);
	const lock = await acquireLock(root, options.lockTimeoutMs ?? LOCK_TIMEOUT_MS);
	const destination = join(root, version);
	let staging: string | undefined;
	try {
		removeAbandonedStages(root);
		// The version current.json runs, or falls back to, is never replaced.
		const protectedVersion = () => {
			const active = readPointer(root, "current.json");
			return version === active?.version || version === active?.previous;
		};
		if (entryExists(destination) && (options.onlyNew || protectedVersion()))
			fail("Pharaoh already has this version installed.");
		staging = mkdtempSync(join(root, `.stage-${version}-`));
		privateDirectory(staging);
		const stage = staging;
		await verify(await installRegistryStage(options, stage, command, registry));
		for (const name of [".npmrc", ".empty-npmrc", ".runtime-stage.json"])
			rmSync(join(stage, name), { force: true });
		writeFileSync(
			join(stage, ".pharaoh-runtime.json"),
			JSON.stringify({ package: PACKAGE_NAME, version }),
			{ mode: 0o600 },
		);
		validateRuntime(stage, version);
		lock.assertHeld();
		// An existing directory reached here only because it is damaged or unverified (install
		// made it, or its receipt changed): set it aside for this verified copy, as install does.
		const rename = options.rename ?? renameSync;
		let aside: string | undefined;
		if (entryExists(destination)) {
			if (protectedVersion()) fail("Pharaoh already has this version installed.");
			aside = join(root, `.invalid-${version}-${randomUUID()}`);
			rename(destination, aside);
		}
		try {
			rename(stage, destination);
		} catch (error) {
			if (aside && !entryExists(destination)) rename(aside, destination);
			throw error;
		}
		staging = undefined;
		if (aside) rmSync(aside, { recursive: true, force: true });
		return destination;
	} finally {
		if (staging) rmSync(staging, { recursive: true, force: true });
		lock.release();
	}
}

/** This package's own launcher-v1.mjs. */
function ownLauncher(): Buffer {
	return readFileSync(new URL(`../runtime/${LAUNCHER_NAME}`, import.meta.url));
}

/** Write `source` as the launcher beside the version directories when it differs; atomic. */
function placeLauncher(root: string, source: Uint8Array): string {
	const launcher = join(root, LAUNCHER_NAME);
	if (isFile(launcher) && readFileSync(launcher).equals(source)) return launcher;
	const temporary = join(root, `.${LAUNCHER_NAME}.${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, source, { mode: 0o600, flag: "wx" });
		renameSync(temporary, launcher);
	} finally {
		rmSync(temporary, { force: true });
	}
	return launcher;
}

/**
 * Refresh the stable launcher during an update, so an install that has only ever
 * self-updated gets this package's launcher: its release pins and its re-check of the
 * signed evidence before activation. Skipped when this package is older than the
 * active version (a fallback running), so the launcher never rolls back.
 *
 * @param root - The runtimes directory
 * @param activeVersion - The version current.json names
 * @param source - Fixtures only: the launcher bytes to place (default: this package's own)
 * @returns Whether the launcher there is now this package's
 */
export function refreshLauncher(
	root: string,
	activeVersion: string,
	source: Uint8Array = ownLauncher(),
): boolean {
	const running = getPackageVersion();
	if (running !== activeVersion && !newerVersion(running, activeVersion)) return false;
	placeLauncher(root, source);
	return true;
}

/** The exact version npx was asked to run, from the package.json it keeps beside node_modules. */
function requestedVersion(record: string): string | undefined {
	try {
		const spec = JSON.parse(readFileSync(record, "utf8"))._npx?.packages?.[0];
		return /^@pharaoh-so\/mcp@(\d+\.\d+\.\d+)$/.exec(spec)?.[1];
	} catch {
		return undefined;
	}
}

/**
 * Put a managed runtime behind the stable launcher: copy this package's
 * launcher-v1.mjs beside the version directories (when it differs) and point
 * current.json at the version, under .activate-lock. A staged update no newer
 * than it is dropped. Registrations and hooks then name the launcher, and later
 * updates only move current.json. POSIX only. An install asked for by exact version
 * (`npx @pharaoh-so/mcp@0.3.120 install`) holds that version.
 *
 * @param launch - The exact-version launch ensureRuntime returned
 * @param platform - Fixtures
 * @param requested - Fixtures: npx's record of what was asked for
 * @returns The launcher's path, or null (Windows, or not a managed runtime)
 */
export async function adoptLauncher(
	launch: LaunchConfig,
	platform: NodeJS.Platform = process.platform,
	requested = fileURLToPath(new URL("../../../../package.json", import.meta.url)),
): Promise<string | null> {
	if (platform === "win32") return null;
	const entry = launch.args[0];
	const versionDir = dirname(dirname(dirname(dirname(dirname(entry)))));
	const root = dirname(versionDir);
	const version = basename(versionDir);
	if (basename(root) !== "mcp" || usableVersion(root, version) !== entry) return null;
	const adopted = await withActivateLock(
		root,
		() => {
			// This package's own copy: install runs the version it installs, and older versions have none.
			placeLauncher(root, ownLauncher());
			// Only now is it safe from pruneVersions, which takes this lock too.
			if (!usableVersion(root, version)) fail("Pharaoh's runtime was removed. Run install again.");
			const current = readPointer(root, "current.json");
			// The last version that answered a client, which one still on trial has not.
			const last = current?.trial ? current.previous : current?.version;
			writePointer(root, "current.json", {
				version,
				previous:
					last !== version ? last : current?.version === version ? current?.previous : undefined,
				appliedAt: new Date().toISOString(),
				// Releases that didn't start here stay left out, whatever is installed in between.
				...(current?.failed ? { failed: current.failed } : {}),
			});
			// Asked for by exact version: stay on it. Any other install follows new releases.
			holdVersion(root, requestedVersion(requested) === version ? version : undefined);
			const pending = readPointer(root, "pending.json");
			if (pending && !newerVersion(pending.version, version)) removePointer(root, "pending.json");
		},
		{ waitMs: 5_000 },
	);
	if (!adopted.held) fail("Another Pharaoh update is being applied.");
	return join(root, LAUNCHER_NAME);
}

/**
 * Notice hooks and the pinned credential helpers each run independently of the CLI.
 * Supply the same directory check to both for the duration of this installation,
 * including work resumed after a network response or a deferred plugin check.
 */
export function withProtectedProfile<T>(directory: string | undefined, work: () => T): T {
	if (!directory) return work();
	return withProtectedDirectory(directory, () => profileWrites.run(checkProfileWrite, work));
}

function checkProfileWrite(directory: string, file?: string): boolean {
	if (!isProtectedDirectory(directory)) return false;
	if (file ? !writableCredentialProfile(file) : !writableProfileDirectory(directory))
		throw new Error("Saved profile is unavailable for writes.");
	return true;
}

/** Protect an existing native profile throughout setup, even when it needs no repair. */
export function markedProfileDirectory(
	creds: Credentials | null,
	path = CREDENTIALS_PATH,
): string | undefined {
	return process.platform !== "win32" &&
		creds?.native_feed_generation &&
		!creds.designScope &&
		basename(path) === "credentials.json"
		? dirname(path)
		: undefined;
}

/** Refuse less private files and owner-only files whose stricter mode would be lost on rename. */
export function writableCredentialProfile(path: string): boolean {
	try {
		return (
			writableProfileDirectory(dirname(path)) && (privateFeedPath(path).mode & 0o7777) === 0o600
		);
	} catch {
		return false;
	}
}

type FeedPublication = "active" | "unpublished" | "invalid";

/**
 * readFeedSignIn rejects oversized files before reaching their markers. Check the same
 * identity here, distinguishing a missing optional publication from a contradictory one.
 * A withdrawn lifecycle must still win when its sign-in marker has been removed.
 */
function feedPublication(creds: Credentials, path: string): FeedPublication {
	const generation = creds.native_feed_generation;
	if (
		typeof generation !== "string" ||
		!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(generation)
	)
		return "invalid";
	try {
		const root = feedRootForCredentials(path);
		if (!privateFeedPath(dirname(root), true, true) || !privateFeedPath(root, true, true))
			return "unpublished";
		const server = new URL(creds.sse_url).origin;
		const credentialPath = feedHash(resolve(path));
		let publication: FeedPublication = "active";
		for (const name of ["signin.json", "lifecycle.json"]) {
			const file = join(root, name);
			if (!privateFeedPath(file, false, true)) {
				publication = "unpublished";
				continue;
			}
			const record = readFeedJSON(file, 2048) as Record<string, unknown> | null;
			if (
				record?.version !== 1 ||
				record.generation !== generation ||
				record.server !== server ||
				record.credentialPath !== credentialPath
			)
				return "invalid";
			if (name === "lifecycle.json" && record.state !== "active") {
				if (record.state !== "pending") return "invalid";
				publication = "unpublished";
			}
		}
		return publication;
	} catch {
		return "invalid";
	}
}

interface UpgradeCandidate {
	creds: Credentials;
	publication: FeedPublication;
}

/** Older injected readers know the credentials but have no evidence of their size. */
export type CredentialReader = () => CredentialSnapshot | Credentials | null;
export interface CachedSignIn {
	read?: CredentialReader;
	expected?: UpgradeCandidate;
}

/** Preserve a missing result from the selected reader, including an injected one. */
export function observeSignIn(read: CredentialReader): CredentialSnapshot | null {
	const saved = read();
	return saved && "version" in saved ? { creds: saved } : saved;
}

/** Remember an oversized sign-in across setup. Ordinary sign-ins can still adopt a peer refresh. */
export function upgradeCandidate(
	snapshot: CredentialSnapshot | null,
	server: string,
	path = CREDENTIALS_PATH,
): UpgradeCandidate | undefined {
	if (!snapshot?.bytes || snapshot.bytes <= CREDENTIALS_READ_LIMIT) return;
	const { creds } = snapshot;
	if (markedProfileDirectory(creds, path) && matchesOrigin(creds, server) && !isExpired(creds))
		return {
			creds,
			publication: writableCredentialProfile(path) ? feedPublication(creds, path) : "invalid",
		};
}

function signInChanged(): RefreshOutcome {
	return {
		ok: false,
		action: "transient",
		message: "Could not verify the saved sign-in during upgrade. Try again.",
	};
}

function matchesUpgrade(
	snapshot: CredentialSnapshot | null,
	original: UpgradeCandidate,
	server: string,
	path: string,
): snapshot is CredentialSnapshot & { bytes: number } {
	if (!snapshot?.bytes || !writableCredentialProfile(path)) return false;
	const { creds } = snapshot;
	return (
		!!markedProfileDirectory(creds, path) &&
		sameCredentialSnapshot(creds, original.creds) &&
		creds.native_feed_generation === original.creds.native_feed_generation &&
		!isExpired(creds) &&
		matchesOrigin(creds, server) &&
		original.publication !== "invalid" &&
		feedPublication(creds, path) === original.publication
	);
}

/** A failed local write is optional only while the verified sign-in still exists. */
function survivingSignIn(
	read: CredentialReader,
	original: UpgradeCandidate,
	server: string,
	path: string,
): RefreshOutcome {
	const surviving = observeSignIn(read);
	return matchesUpgrade(surviving, original, server, path)
		? { ok: true, creds: surviving.creds }
		: signInChanged();
}

/** Compact only local hints. Never publish a generation, renew tokens or reauthorize here. */
async function repairSignIn(
	read: CredentialReader,
	original: UpgradeCandidate,
	server: string,
	path: string,
): Promise<RefreshOutcome> {
	let release: () => void;
	try {
		release = await acquireCredentialsLock(path, { existingOnly: true });
	} catch (error) {
		// A busy lock or failed guard gives no permission to proceed. A filesystem
		// error creating the lock leaves the read path available for verification.
		if (!(error as NodeJS.ErrnoException)?.code) return signInChanged();
		return survivingSignIn(read, original, server, path);
	}
	try {
		const current = observeSignIn(read);
		if (!matchesUpgrade(current, original, server, path)) return signInChanged();
		if (current.bytes > CREDENTIALS_READ_LIMIT) {
			try {
				writeCredentials(current.creds, path, () => {
					const latest = observeSignIn(read);
					return (
						matchesUpgrade(latest, original, server, path) &&
						JSON.stringify(latest.creds) === JSON.stringify(current.creds)
					);
				});
			} catch {
				return survivingSignIn(read, original, server, path);
			}
		}
		const saved = observeSignIn(read);
		const feed = readFeedSignIn(path);
		if (
			!matchesUpgrade(saved, original, server, path) ||
			feed?.generation !== original.creds.native_feed_generation ||
			feed?.server !== new URL(server).origin
		)
			return signInChanged();
		return { ok: true, creds: saved.creds };
	} catch {
		return signInChanged();
	} finally {
		release();
	}
}

/**
 * Both setup and ordinary proxy startup use the first verified snapshot. Only the CLI
 * owns upgrade policy. The standalone memory hook still uses the base refresh loader.
 */
export function loadStartupSignIn(
	server: string,
	path = CREDENTIALS_PATH,
	strictOrigin = false,
	{ read = () => readCredentialSnapshot(path), expected }: CachedSignIn = {},
): Promise<RefreshOutcome | null> {
	return loadAndRefresh(server, path, strictOrigin, () => {
		const snapshot = observeSignIn(read);
		const original = expected ?? upgradeCandidate(snapshot, server, path);
		if (!original) return { creds: snapshot?.creds ?? null };
		if (!matchesUpgrade(snapshot, original, server, path)) return { upgrade: signInChanged() };
		// Authorization succeeds even when publishing the optional feed fails.
		// Never turn a missing first marker into a new generation or a forced login.
		if (original.publication === "unpublished") return { creds: snapshot.creds };
		return {
			upgrade: withProtectedProfile(dirname(path), () =>
				repairSignIn(read, original, server, path),
			),
		};
	});
}
