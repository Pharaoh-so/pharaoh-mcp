/** Resolves a worktree only from a native hook directory or the shell invocation directory. */

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	opendirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { privateStorageRefusal } from "../../runtime/runtime-storage.mjs";
import type { CheckoutEvidence, VerifiedCheckout } from "./dispatch.js";
import { installedLocalAnalyzer } from "./worker-host.js";

// Apple's /usr/bin/git is an Xcode shim. Prefer an installed Git on macOS
// so a cold developer-tools lookup cannot consume the native hook budget.
const GIT_LOCATIONS =
	process.platform === "darwin"
		? ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/usr/bin/git"]
		: ["/usr/bin/git", "/usr/local/bin/git"];
const GIT_TIMEOUT_MS = 1_500;
const SCOPE_TIMEOUT_MS = 2_250;
const WINDOWS_COMMAND_TIMEOUT_MS = 2_500;
const WINDOWS_SNAPSHOT_SCOPE_TIMEOUT_MS = 5_000;
const MAX_GIT_METADATA = 8_192;
const MAX_GIT_CONFIG = 64 * 1_024;
const MAX_GIT_INVENTORY = 4 * 1_024 * 1_024;
const MAX_CONFINED_METADATA = 8 * 1_024 * 1_024;
const MAX_METADATA_RECORDS = 2_048;
const INVENTORY_TIMEOUT_MS = 8_000;
const MAX_POSIX_INVENTORY_ENTRIES = 25_000;
const SKIP_INVENTORY_DIRECTORIES = new Set([
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"vendor",
	"compiled",
]);
const GITHUB_ORIGIN =
	/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100})$/i;
const WINDOWS_ABSOLUTE = /^[a-z]:[\\/][^\0\r\n]*$/i;
const WINDOWS_IDENTITY = /^(\d{1,20}) ([0-9a-f]{32})$/;
const unavailable = { kind: "unverified" } as const;
const hostedOnly = { kind: "hosted-only" } as const;

interface WindowsGit {
	executable: string;
	systemRoot: string;
}

interface GitLayout {
	root: string;
	gitDir: string;
	commonDir: string;
	rootIdentity: string;
	gitIdentity: string;
	commonIdentity: string;
}

function boundedTimeout(deadline: number, commandTimeout = GIT_TIMEOUT_MS): number {
	return Math.max(1, Math.min(commandTimeout, Math.ceil(deadline - performance.now())));
}

function posixGit(
	executable: string,
	cwd: string,
	args: readonly string[],
	maxBuffer = MAX_GIT_METADATA,
	deadline = performance.now() + GIT_TIMEOUT_MS,
	input?: Buffer,
	encoding: BufferEncoding = "utf8",
) {
	return spawnSync(
		executable,
		["--no-optional-locks", "--no-replace-objects", "--no-pager", ...args],
		{
			cwd,
			env: {
				PATH: "/usr/bin:/bin",
				LC_ALL: "C",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_NO_LAZY_FETCH: "1",
				GIT_ALLOW_PROTOCOL: "",
				GIT_TERMINAL_PROMPT: "0",
			},
			input,
			encoding,
			stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
			timeout: boundedTimeout(deadline),
			killSignal: "SIGKILL",
			maxBuffer,
		},
	);
}

function runWindowsReader(
	reader: string,
	args: readonly string[],
	deadline: number,
	maxBuffer = 64 * 1_024,
) {
	return spawnSync(reader, args, {
		cwd: dirname(reader),
		env: {},
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
		timeout: boundedTimeout(deadline, WINDOWS_COMMAND_TIMEOUT_MS),
		killSignal: "SIGKILL",
		maxBuffer,
	});
}

function windowsGit(
	git: WindowsGit,
	args: readonly string[],
	deadline: number,
	maxBuffer: number,
	input?: Buffer,
) {
	return spawnSync(
		git.executable,
		["--no-optional-locks", "--no-replace-objects", "--no-pager", ...args],
		{
			cwd: dirname(git.executable),
			env: {
				SystemRoot: git.systemRoot,
				PATH: [dirname(git.executable), join(git.systemRoot, "System32")].join(";"),
				LC_ALL: "C",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_NO_LAZY_FETCH: "1",
				GIT_ALLOW_PROTOCOL: "",
				GIT_TERMINAL_PROMPT: "0",
			},
			input,
			encoding: "utf8",
			stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
			windowsHide: true,
			timeout: boundedTimeout(deadline, WINDOWS_COMMAND_TIMEOUT_MS),
			killSignal: "SIGKILL",
			maxBuffer,
		},
	);
}

function resolveTrustedGitWin(reader: string, deadline: number) {
	const result = runWindowsReader(reader, ["git-path"], deadline);
	if (result.error || result.status !== 0) return;
	const [executable, systemRoot, end, ...extra] = result.stdout.split("\n");
	if (
		end === "" &&
		extra.length === 0 &&
		WINDOWS_ABSOLUTE.test(executable) &&
		/\\git\.exe$/i.test(executable) &&
		WINDOWS_ABSOLUTE.test(systemRoot) &&
		!result.stdout.includes("\ufffd")
	)
		return { executable, systemRoot };
}

function windowsLayout(
	cwd: string,
	reader: string,
	deadline: number,
): GitLayout | null | undefined {
	if (!WINDOWS_ABSOLUTE.test(cwd) || !isAbsolute(reader)) return;
	// Native validation checks the literal path before Git can follow .git indirection.
	const normalized = cwd.replaceAll("/", "\\");
	const path =
		normalized.length > 3 && normalized.endsWith("\\") ? normalized.slice(0, -1) : normalized;
	const result = runWindowsReader(reader, ["git-layout", path], deadline);
	if (result.error) return;
	if (result.status === 3) return null;
	if (result.status !== 0) return;
	const [root, gitDir, commonDir, rootIdentity, gitIdentity, end, ...extra] =
		result.stdout.split("\n");
	if (
		end === "" &&
		extra.length === 0 &&
		[root, gitDir, commonDir].every((directory) => WINDOWS_ABSOLUTE.test(directory)) &&
		WINDOWS_IDENTITY.test(rootIdentity) &&
		WINDOWS_IDENTITY.test(gitIdentity) &&
		!result.stdout.includes("\ufffd") &&
		isWithin(root, path)
	) {
		let commonIdentity = gitIdentity;
		if (gitDir.toLowerCase() !== commonDir.toLowerCase()) {
			const identified = runWindowsReader(reader, ["identify", commonDir], deadline);
			if (identified.error || identified.status !== 0) return;
			commonIdentity = identified.stdout.replace(/\n$/, "");
			if (!WINDOWS_IDENTITY.test(commonIdentity)) return;
		}
		return { root, gitDir, commonDir, rootIdentity, gitIdentity, commonIdentity };
	}
}

function githubHost(value: string): boolean {
	const hostname = value.toLowerCase().replace(/\.+$/, "");
	return hostname === "github.com" || hostname.endsWith(".github.com");
}

/** A null origin means positively hosted; malformed or ambiguous data stays unverified. */
function classifyOrigin(value: string): string | null | undefined {
	if (!value || value.trim() !== value || /[\0\r\n]/.test(value)) return;
	const slug = GITHUB_ORIGIN.exec(value.replace(/\.git$/i, ""))?.[1].toLowerCase();
	if (slug && !slug.endsWith("/.") && !slug.endsWith("/..")) return slug;
	if (/^(?:https?|ssh|git|file):\/\//i.test(value) && !value.includes("\\")) {
		try {
			const url = new URL(value);
			if ((url.protocol === "file:" || url.hostname) && url.pathname && !githubHost(url.hostname)) {
				return null;
			}
		} catch {
			// A malformed URI is not evidence of a hosted-only checkout.
		}
		return;
	}
	if (/^(?:https?|ssh|git|file):/i.test(value)) return;
	if (/^(?:[a-z]:[\\/]|\/[^/]|\.\.?[\\/])/i.test(value)) return null;
	const host = /^(?:[^@\s/:]+@)?([a-z\d.-]+):[^\s:][^\r\n]*$/i.exec(value)?.[1];
	if (host && !githubHost(host)) return null;
}

function worktreeIdentity(layout: GitLayout): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				layout.root,
				layout.gitDir,
				layout.commonDir,
				layout.rootIdentity,
				layout.gitIdentity,
				layout.commonIdentity,
			]),
		)
		.digest("hex");
}

interface CapturedMetadata {
	status: number;
	bytes: Buffer;
}

/** Read a bounded batch of repository-relative paths through the native reader. */
function confinedMetadata(
	reader: string,
	root: string,
	identity: string,
	paths: readonly string[],
	deadline: number,
	maxBuffer = MAX_CONFINED_METADATA,
	maxStatus = 2,
): Map<string, CapturedMetadata> | undefined {
	const entries = new Map<string, CapturedMetadata>();
	if (paths.length === 0) return entries;
	if (paths.length > MAX_METADATA_RECORDS) return;
	const input: Buffer[] = [];
	for (const path of paths) {
		const bytes = Buffer.from(path);
		if (bytes.length === 0 || bytes.length > 4096) return;
		const length = Buffer.alloc(2);
		length.writeUInt16BE(bytes.length);
		input.push(length, bytes);
	}
	const result = spawnSync(reader, [root, ...identity.split(" ")], {
		cwd: dirname(reader),
		env: {},
		input: Buffer.concat(input),
		stdio: ["pipe", "pipe", "ignore"],
		windowsHide: true,
		timeout: boundedTimeout(
			deadline,
			process.platform === "win32" ? WINDOWS_COMMAND_TIMEOUT_MS : undefined,
		),
		killSignal: "SIGKILL",
		maxBuffer,
	});
	if (result.error || result.status !== 0) return;
	let offset = 0;
	for (const path of paths) {
		if (offset + 5 > result.stdout.length) return;
		const status = result.stdout.readUInt8(offset);
		const size = result.stdout.readUInt32BE(offset + 1);
		offset += 5;
		if (status > maxStatus || (status !== 0 && size !== 0) || offset + size > result.stdout.length)
			return;
		entries.set(path, { status, bytes: result.stdout.subarray(offset, offset + size) });
		offset += size;
	}
	return offset === result.stdout.length ? entries : undefined;
}

/** Fingerprint a small batch of eligible source paths without releasing their bytes. */
export function fingerprintLocalSources(
	checkout: VerifiedCheckout,
	reader: string,
	paths: readonly string[],
	deadline: number,
	visit?: (path: string, bytes: Buffer, sha256: string) => void,
): Map<string, string | null> | undefined {
	if (paths.length > 4 || performance.now() >= deadline) return;
	const entries = confinedMetadata(
		reader,
		checkout.root,
		`${checkout.device} ${checkout.inode}`,
		paths,
		deadline,
		4 * 1_000_005,
		5,
	);
	if (!entries) return;
	const fingerprints = new Map<string, string | null>();
	for (const [path, { status, bytes }] of entries) {
		if (status === 0) {
			const sha256 = createHash("sha256").update(bytes).digest("hex");
			fingerprints.set(path, sha256);
			visit?.(path, bytes, sha256);
		} else if (status === 1) fingerprints.set(path, null);
		// Other native statuses are individually uncertain, not evidence of absence.
	}
	return fingerprints;
}

/** Read a bounded project batch under the same native identity and file checks as snapshots.
 * Keep both the Git blob name (detect local edits) and SHA-256 (compare actual saved bytes).
 */
export function fingerprintProjectBatch(
	checkout: VerifiedCheckout,
	reader: string,
	paths: readonly string[],
	algorithm: "sha1" | "sha256",
	deadline: number,
): Map<string, { digest: string; blob: string } | null> | undefined {
	if (performance.now() >= deadline) return;
	const entries = confinedMetadata(
		reader,
		checkout.root,
		`${checkout.device} ${checkout.inode}`,
		paths,
		deadline,
		MAX_CONFINED_METADATA,
		1,
	);
	if (!entries) return;
	const result = new Map<string, { digest: string; blob: string } | null>();
	for (const [path, { status, bytes }] of entries) {
		result.set(
			path,
			status === 1
				? null
				: {
						digest: createHash("sha256").update(bytes).digest("hex"),
						blob: createHash(algorithm)
							.update(`blob ${bytes.length}\0`)
							.update(bytes)
							.digest("hex"),
					},
		);
	}
	return result;
}

interface RepoSettings {
	bare: boolean;
	worktreeConfig: boolean;
	repoSlug: string | null;
	ignoreCase: boolean;
	objectFormat: "sha1" | "sha256";
}

function windowsRepoSettings(
	windows: WindowsGit,
	config: CapturedMetadata | undefined,
	deadline: number,
): RepoSettings | undefined {
	if (config?.status !== 0 || config.bytes.length > MAX_GIT_CONFIG) return;
	const result = windowsGit(
		windows,
		["config", "--file", "-", "--no-includes", "--null", "--list"],
		deadline,
		MAX_GIT_CONFIG,
		config.bytes,
	);
	return result.error || result.status !== 0 ? undefined : parseRepoSettings(result.stdout);
}

function parseRepoSettings(output: string): RepoSettings | undefined {
	if (output && !output.endsWith("\0")) return;
	const urls: string[] = [];
	let bare: boolean | undefined;
	let worktreeConfig = false;
	let ignoreCase = false;
	let objectFormat: RepoSettings["objectFormat"] = "sha1";
	for (const entry of output.slice(0, -1).split("\0")) {
		const separator = entry.indexOf("\n");
		const key = (separator < 0 ? entry : entry.slice(0, separator)).toLowerCase();
		const value = separator < 0 ? "" : entry.slice(separator + 1);
		// Only finite index and case settings enter the private Git scaffold.
		// Refuse unsupported external or checkout-specific ignore policies.
		if (
			/^include(?:if)?\./.test(key) ||
			key === "core.excludesfile" ||
			key === "core.attributesfile"
		)
			return;
		if (key === "core.bare") {
			// Conflicting or malformed declarations cannot establish bare storage.
			bare = bare !== false && (separator < 0 || /^(?:true|yes|on|1)$/i.test(value));
		}
		if (key === "extensions.worktreeconfig") {
			if (separator < 0 || /^(?:true|yes|on|1)$/i.test(value)) worktreeConfig = true;
			else if (/^(?:false|no|off|0)?$/i.test(value)) worktreeConfig = false;
			else return;
		}
		if (key === "remote.origin.url") urls.push(value);
		if (key === "core.ignorecase") {
			if (separator < 0 || /^(?:true|yes|on|1)$/i.test(value)) ignoreCase = true;
			else if (/^(?:false|no|off|0)?$/i.test(value)) ignoreCase = false;
			else return;
		}
		if (key === "extensions.objectformat") {
			if (value !== "sha1" && value !== "sha256") return;
			objectFormat = value;
		}
	}
	const repoSlug =
		urls.length === 0 ? null : urls.length === 1 ? classifyOrigin(urls[0]) : undefined;
	return repoSlug === undefined
		? undefined
		: { repoSlug, ignoreCase, objectFormat, worktreeConfig, bare: bare === true };
}

/** Git's own boolean words; a key without a value stays unsupported. */
const WORKTREE_BOOLEAN = /^(?:true|yes|on|1|false|no|off|0)$/i;
/** A hooks path as Git writes it (each backslash doubled), or fully quoted. Never followed. */
const WORKTREE_HOOKS_PATH =
	/^(?:(?:[^\p{Cc}\ufffd;#"\\]|\\\\)+|"(?:[^\p{Cc}\ufffd"\\]|\\[\\"])+")$/u;

/**
 * The Claude desktop app pins these keys in each worktree it creates. None changes what this
 * proxy reads: its Git calls run no hooks and set their own path-length and cache options.
 * One [core] section with nothing else; any other section, key or syntax is unsupported.
 */
function inertCoreSettings(text: string): boolean {
	const [header, ...lines] = text.replace(/\r?\n$/, "").split(/\r?\n/);
	if (!/^\[core\]$/i.test(header)) return false;
	const seen = new Set<string>();
	return lines.every((line) => {
		const setting = /^[\t ]*([a-z]+)[\t ]*=((?:\t|\P{Cc})*)$/iu.exec(line);
		if (!setting) return false;
		const key = setting[1].toLowerCase();
		const value = setting[2].trim();
		if (seen.has(key)) return false;
		seen.add(key);
		if (key === "hookspath") return WORKTREE_HOOKS_PATH.test(value);
		return (key === "longpaths" || key === "untrackedcache") && WORKTREE_BOOLEAN.test(value);
	});
}

/** Coding apps keep inert preferences beside the Git worktree. Other Git overrides stay unsupported. */
function supportedWorktreeConfig(
	settings: RepoSettings,
	layout: GitLayout,
	reader: string,
	deadline: number,
) {
	if (!settings.worktreeConfig) return true;
	const local = confinedMetadata(
		reader,
		layout.gitDir,
		layout.gitIdentity,
		["config.worktree"],
		deadline,
		MAX_GIT_CONFIG + 5,
	)?.get("config.worktree");
	if (local?.status === 1) return true;
	if (local?.status !== 0) return false;
	const saved = local.bytes.toString("utf8");
	const text = saved.trim();
	return (
		!text ||
		inertCoreSettings(saved) ||
		/^\[codex\][\t ]*\r?\n[\t ]*localEnvironmentConfigPath[\t ]*=[\t ]*[^\r\n\\;#]+$/i.test(text)
	);
}

function resolveWindowsCheckout(cwd: string, reader: string, deadline: number): CheckoutEvidence {
	if (performance.now() >= deadline) return unavailable;
	const layout = windowsLayout(cwd, reader, deadline);
	if (layout === null) return hostedOnly;
	if (!layout) return unavailable;
	const windows = resolveTrustedGitWin(reader, deadline);
	if (!windows) return unavailable;
	const metadata = confinedMetadata(
		reader,
		layout.commonDir,
		layout.commonIdentity,
		["config"],
		deadline,
		MAX_GIT_CONFIG + 5,
	);
	const settings = windowsRepoSettings(windows, metadata?.get("config"), deadline);
	if (!settings || !supportedWorktreeConfig(settings, layout, reader, deadline)) return unavailable;
	if (settings.repoSlug === null) return hostedOnly;
	const [device, inode] = layout.rootIdentity.split(" ");
	return {
		kind: "checkout",
		checkout: {
			root: layout.root,
			repoSlug: settings.repoSlug,
			worktreeId: worktreeIdentity(layout),
			device,
			inode,
		},
	};
}

function isWithin(root: string, cwd: string): boolean {
	const location = relative(root, cwd);
	return !isAbsolute(location) && location !== ".." && !location.startsWith(`..${sep}`);
}

function posixDirectoryIdentity(path: string): string | undefined {
	if (realpathSync(path) !== path) return;
	const metadata = lstatSync(path, { bigint: true });
	if (metadata.isDirectory()) return `${metadata.dev} ${metadata.ino}`;
}

function gitMarker(metadata: CapturedMetadata | undefined, prefix = ""): string | undefined {
	if (metadata?.status !== 0 || metadata.bytes.length > 4096) return;
	const text = metadata.bytes.toString("utf8").replace(/\r?\n$/, "");
	if (!text.startsWith(prefix) || /[\0\r\n\ufffd]/.test(text)) return;
	const path = text.slice(prefix.length);
	if (path && path.trim() === path) return path;
}

/** Git storage nested inside a checkout must never inherit the enclosing registration. */
function storageBoundary(root: string, reader: string, deadline: number) {
	const head = lstatSync(join(root, "HEAD"), { throwIfNoEntry: false });
	if (!head || !(head.isFile() || head.isSymbolicLink())) return false;
	const objects = lstatSync(join(root, "objects"), { throwIfNoEntry: false });
	if (!objects || !(objects.isDirectory() || objects.isSymbolicLink())) return false;
	const refs = lstatSync(join(root, "refs"), { throwIfNoEntry: false });
	if (!refs || !(refs.isDirectory() || refs.isSymbolicLink())) return false;
	if (head.isSymbolicLink() || objects.isSymbolicLink() || refs.isSymbolicLink()) return;
	const identity = posixDirectoryIdentity(root);
	const executable = GIT_LOCATIONS.find(existsSync);
	if (!identity || !executable) return;
	const metadata = confinedMetadata(
		reader,
		root,
		identity,
		["HEAD", "config"],
		deadline,
		MAX_GIT_CONFIG + 4106,
	);
	if (!gitMarker(metadata?.get("HEAD"))) return;
	if (posixRepoSettings(executable, metadata?.get("config"), deadline)?.bare) return true;
}

/** Resolve only standard Git layouts, with marker bytes confined by the openat reader. */
function posixLayout(cwd: string, reader: string, deadline: number): GitLayout | null | undefined {
	let root = realpathSync(cwd);
	while (performance.now() < deadline) {
		const markerPath = join(root, ".git");
		const marker = lstatSync(markerPath, { throwIfNoEntry: false });
		if (!marker) {
			const storage = storageBoundary(root, reader, deadline);
			if (storage !== false) return storage ? null : undefined;
			const parent = dirname(root);
			if (parent === root) return null;
			root = parent;
			continue;
		}
		const rootIdentity = posixDirectoryIdentity(root);
		if (!rootIdentity) return;
		if (marker.isDirectory()) {
			const gitIdentity = posixDirectoryIdentity(markerPath);
			if (!gitIdentity) return;
			const common = confinedMetadata(reader, markerPath, gitIdentity, ["commondir"], deadline);
			if (common?.get("commondir")?.status !== 1) return;
			return {
				root,
				gitDir: markerPath,
				commonDir: markerPath,
				rootIdentity,
				gitIdentity,
				commonIdentity: gitIdentity,
			};
		}
		if (!marker.isFile()) return;
		const link = confinedMetadata(reader, root, rootIdentity, [".git"], deadline, 4101);
		const target = gitMarker(link?.get(".git"), "gitdir: ");
		if (!target) return;
		const gitDir = realpathSync(resolve(root, target));
		const worktrees = dirname(gitDir);
		const commonDir = dirname(worktrees);
		if (basename(worktrees) !== "worktrees") return;
		const gitIdentity = posixDirectoryIdentity(gitDir);
		const commonIdentity = posixDirectoryIdentity(commonDir);
		if (!gitIdentity || !commonIdentity) return;
		const reverse = confinedMetadata(
			reader,
			gitDir,
			gitIdentity,
			["gitdir", "commondir"],
			deadline,
			8202,
		);
		const gitdir = gitMarker(reverse?.get("gitdir"));
		const commondir = gitMarker(reverse?.get("commondir"));
		if (
			!gitdir ||
			!commondir ||
			realpathSync(resolve(gitDir, gitdir)) !== markerPath ||
			resolve(gitDir, commondir) !== commonDir
		)
			return;
		return { root, gitDir, commonDir, rootIdentity, gitIdentity, commonIdentity };
	}
}

function posixRepoSettings(
	executable: string,
	config: CapturedMetadata | undefined,
	deadline: number,
) {
	if (config?.status !== 0 || config.bytes.length > MAX_GIT_CONFIG) return;
	const result = posixGit(
		executable,
		dirname(executable),
		["config", "--file", "-", "--no-includes", "--null", "--list"],
		MAX_GIT_CONFIG,
		deadline,
		config.bytes,
	);
	return result.error || result.status !== 0 ? undefined : parseRepoSettings(result.stdout);
}

/** Origin and bare status must come from the same bounded config read. */
function posixCheckoutSettings(layout: GitLayout, reader: string, deadline: number) {
	const executable = GIT_LOCATIONS.find(existsSync);
	if (!executable) return;
	const config = confinedMetadata(
		reader,
		layout.commonDir,
		layout.commonIdentity,
		["config"],
		deadline,
		MAX_GIT_CONFIG + 5,
	);
	const settings = posixRepoSettings(executable, config?.get("config"), deadline);
	if (settings && supportedPosixSettings(settings, layout, reader, deadline)) return settings;
}

function supportedPosixSettings(
	settings: RepoSettings,
	layout: GitLayout,
	reader: string,
	deadline: number,
) {
	return (
		(basename(layout.commonDir) === ".git" || settings.bare) &&
		supportedWorktreeConfig(settings, layout, reader, deadline)
	);
}

/** Direct object and history reads have no inventory pass to recheck the bare parent. */
function verifiedObjectLayout(checkout: VerifiedCheckout, reader: string, deadline: number) {
	const layout = posixLayout(checkout.root, reader, deadline);
	if (!layout || worktreeIdentity(layout) !== checkout.worktreeId) return;
	if (
		basename(layout.commonDir) !== ".git" &&
		posixCheckoutSettings(layout, reader, deadline)?.repoSlug !== checkout.repoSlug
	)
		return;
	return layout;
}

/**
 * Identify the worktree and its single GitHub origin without invoking repository commands.
 * @param cwd - The directory provided by the native host, or the CLI's own process cwd
 * @param reader - Verified packed reader supplied by the snapshot coordinator or CI fixture
 * @param until - Optional same-process monotonic deadline for background work
 * @returns Verified checkout, confirmed non-repository, or unverified scope
 */
export function resolveLocalCheckout(
	cwd: string,
	reader?: string,
	until = Infinity,
): CheckoutEvidence {
	if (!isAbsolute(cwd) || performance.now() >= until) return unavailable;
	const packaged = reader ?? installedLocalAnalyzer()?.reader;
	if (!packaged) return unavailable;
	const deadline = Math.min(until, performance.now() + SCOPE_TIMEOUT_MS);
	if (process.platform === "win32") return resolveWindowsCheckout(cwd, packaged, deadline);
	try {
		const layout = posixLayout(cwd, packaged, deadline);
		if (layout === null) return hostedOnly;
		if (!layout) return unavailable;
		const settings = posixCheckoutSettings(layout, packaged, deadline);
		if (!settings) return unavailable;
		if (settings.repoSlug === null) return hostedOnly;
		const [device, inode] = layout.rootIdentity.split(" ");
		return {
			kind: "checkout",
			checkout: {
				root: layout.root,
				repoSlug: settings.repoSlug,
				worktreeId: worktreeIdentity(layout),
				device,
				inode,
			},
		};
	} catch {
		// Git, filesystem and configuration errors do not establish a hosted route.
		return unavailable;
	}
}

/** The most MCP roots a lookup reads. Clients list a handful: the session folder and added ones. */
const MAX_CLIENT_ROOTS = 16;

/**
 * The distinct checkouts an MCP client's roots name, read within one shared time limit.
 * @param uris - The client's root URIs (`roots/list`); only file: roots name folders
 * @param reader - Verified packed reader supplied by the installed analyzer
 * @param known - Folders whose checkout is already verified, read without a lookup
 * @returns The verified checkouts by root, and whether every file root could be read: false for
 *   a root that can't be decoded or verified, roots past the cap, or the time limit
 */
export function rootCheckouts(
	uris: readonly string[],
	reader: string,
	known?: { directories: readonly string[]; checkout: VerifiedCheckout },
): { checkouts: VerifiedCheckout[]; complete: boolean } {
	const until = performance.now() + SCOPE_TIMEOUT_MS;
	const found = new Map<string, VerifiedCheckout>();
	let complete = uris.length <= MAX_CLIENT_ROOTS;
	for (const uri of uris.slice(0, MAX_CLIENT_ROOTS)) {
		if (!URL.canParse(uri) || new URL(uri).protocol !== "file:") continue;
		let directory: string;
		try {
			directory = fileURLToPath(uri);
		} catch {
			// A file root on another host or with an invalid path names no folder here.
			complete = false;
			continue;
		}
		if (known?.directories.includes(directory)) {
			found.set(known.checkout.root, known.checkout);
			continue;
		}
		const evidence = resolveLocalCheckout(directory, reader, until);
		if (evidence.kind === "checkout") found.set(evidence.checkout.root, evidence.checkout);
		// A folder outside Git (or without one GitHub origin) holds no saved worktree files.
		else if (evidence.kind !== "hosted-only") complete = false;
	}
	return { checkouts: [...found.values()], complete };
}

/** Verify that the same checkout identity still owns the selected root.
 * @param checkout - Checkout previously authorized by the native caller
 * @param reader - Verified packed reader supplied by the snapshot coordinator
 * @param until - Latest time the recheck may run to, on the `performance.now()` clock
 * @returns Whether its current root, origin and worktree still match
 */
export function sameLocalCheckout(
	checkout: VerifiedCheckout,
	reader?: string,
	until = Infinity,
): boolean {
	// Snapshot rechecks can wait longer than a native hook for Windows Git startup.
	const current =
		process.platform === "win32" && reader
			? resolveWindowsCheckout(
					checkout.root,
					reader,
					Math.min(until, performance.now() + WINDOWS_SNAPSHOT_SCOPE_TIMEOUT_MS),
				)
			: resolveLocalCheckout(checkout.root, reader, until);
	return (
		current.kind === "checkout" &&
		current.checkout.worktreeId === checkout.worktreeId &&
		current.checkout.repoSlug === checkout.repoSlug
	);
}

function trackedPaths(output: string, rejectSparse = false) {
	const files = new Set<string>();
	const nonRegular = new Set<string>();
	const gitlinks = new Set<string>();
	const entries = new Map<string, string>();
	for (const row of output.split("\0")) {
		if (!row) continue;
		const match = /^(\d{6}) ([a-f\d]+) ([0-3])\t([\s\S]+)$/.exec(row);
		if (match?.[3] !== "0" || (rejectSparse && match[1] === "040000")) return;
		const [, mode, sha, , path] = match;
		entries.set(path, `${mode} ${sha}`);
		if (mode === "100644" || mode === "100755") files.add(path);
		else nonRegular.add(path);
		if (mode === "160000") gitlinks.add(path);
	}
	return { files, nonRegular, gitlinks, entries };
}

function windowsInventoryNames(
	reader: string,
	layout: GitLayout,
	deadline: number,
	savedNames: boolean,
) {
	const result = runWindowsReader(
		reader,
		[savedNames ? "saved-inventory" : "inventory", layout.root, ...layout.rootIdentity.split(" ")],
		deadline,
		MAX_GIT_INVENTORY,
	);
	if (result.error || result.status !== 0 || (result.stdout && !result.stdout.endsWith("\0")))
		return;
	const paths = result.stdout.split("\0");
	paths.pop();
	const spelling = new Map<string, string>();
	for (const path of paths) {
		if (path.includes("\ufffd") || Buffer.byteLength(path) > 4096) return;
		let prefix = "";
		const name = savedNames && path.endsWith("/") ? path.slice(0, -1) : path;
		for (const part of name.split("/")) {
			if (
				!part ||
				/[\\:<>"|?*]|[ .]$/.test(part) ||
				[...part].some((char) => char.charCodeAt(0) < 32) ||
				part.toLowerCase() === ".git"
			)
				return;
			prefix = prefix ? `${prefix}/${part}` : part;
			const key = prefix.toLowerCase();
			const prior = spelling.get(key);
			if (prior !== undefined && prior !== prefix) return;
			spelling.set(key, prefix);
		}
	}
	return paths;
}

function untrackedPaths(
	paths: readonly string[],
	tracked: NonNullable<ReturnType<typeof trackedPaths>>,
	ignoreCase: boolean,
) {
	const key = (path: string) => (ignoreCase ? path.toLowerCase() : path);
	const known = new Set([...tracked.files, ...tracked.nonRegular].map(key));
	const submodules = new Set([...tracked.gitlinks].map(key));
	return paths.filter((path) => {
		if (known.has(key(path))) return false;
		for (let end = path.lastIndexOf("/"); end >= 0; end = path.lastIndexOf("/", end - 1)) {
			if (submodules.has(key(path.slice(0, end)))) return false;
		}
		return true;
	});
}

/** Run Git only against private projected metadata and an empty worktree scaffold. */
function windowsInventory(
	checkout: VerifiedCheckout,
	reader: string,
	deadline: number,
	savedNames: boolean,
): CheckoutInventory | undefined {
	const layout = windowsLayout(checkout.root, reader, deadline);
	if (!layout || worktreeIdentity(layout) !== checkout.worktreeId) return;
	const windows = resolveTrustedGitWin(reader, deadline);
	if (!windows) return;
	const sameGitDirectory = layout.gitIdentity === layout.commonIdentity;
	const commonPaths = ["config", "info/exclude", ...(sameGitDirectory ? ["index"] : [])];
	const common = confinedMetadata(
		reader,
		layout.commonDir,
		layout.commonIdentity,
		commonPaths,
		deadline,
	);
	const index = (
		sameGitDirectory
			? common
			: confinedMetadata(reader, layout.gitDir, layout.gitIdentity, ["index"], deadline)
	)?.get("index");
	const exclude = common?.get("info/exclude");
	const settings = windowsRepoSettings(windows, common?.get("config"), deadline);
	if (
		!settings ||
		!supportedWorktreeConfig(settings, layout, reader, deadline) ||
		settings.repoSlug !== checkout.repoSlug ||
		!index ||
		index.status > 1 ||
		!exclude ||
		exclude.status > 1
	)
		return;
	const paths = windowsInventoryNames(reader, layout, deadline, savedNames);
	if (!paths) return;
	const ignoreNames = paths.filter(
		(path) => path.split("/").at(-1)?.toLowerCase() === ".gitignore",
	);
	const ignores = confinedMetadata(reader, layout.root, layout.rootIdentity, ignoreNames, deadline);
	// The native inventory omits direct ignore symlinks. A listed ignore file
	// that disappeared or became unsafe cannot be treated as a removed rule.
	if (!ignores || [...ignores.values()].some((metadata) => metadata.status !== 0)) return;

	const privateParent = join(homedir(), ".pharaoh");
	const parentCheck = runWindowsReader(
		reader,
		["private-path", "ensure-directory", privateParent],
		deadline,
	);
	if (parentCheck.status === 1 && !parentCheck.error) throw privateStorageRefusal(privateParent);
	if (parentCheck.error || parentCheck.status !== 0) return;
	const scratch = join(privateParent, `local-inventory-${randomUUID()}`);
	try {
		// The reader creates it so the user owns it. In an elevated session, a folder that Node
		// creates belongs to the Administrators group, and the private-path check refuses it.
		const created = runWindowsReader(
			reader,
			["private-path", "ensure-directory", scratch],
			deadline,
		);
		if (created.error || created.status !== 0) return;
		return projectedInventory(
			scratch,
			settings,
			index,
			exclude,
			paths,
			ignores,
			deadline,
			(args, input) => windowsGit(windows, args, deadline, MAX_GIT_INVENTORY, input),
			savedNames,
		);
	} catch {
		// A private projection failure cannot make the original paths available to Git.
		return undefined;
	} finally {
		rmSync(scratch, { force: true, recursive: true, maxRetries: 2, retryDelay: 20 });
	}
}

interface CheckoutInventory {
	paths: string[];
	omitted: string[];
	indexEntries: ReadonlyMap<string, string>;
}

interface InventoryWalk {
	/** Project proofs require staged entries, regular ignore files and ignored nested checkouts. */
	projectProof: boolean;
	/** Record dependency directories on the first pass. A full retry walks into them. */
	deferDependencies: boolean;
	/** Directory names without a trailing slash, for Git's directory-level ignore check. */
	verifyIgnored: string[];
}

function underSkippedDirectory(path: string, skipped: ReadonlySet<string>): boolean {
	for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
		if (skipped.has(path.slice(0, end))) return true;
	}
	return false;
}

/**
 * Preserve tracked names hidden by nested checkouts or symlinks without reading through
 * either boundary. A deferred dependency is different: a full walk can establish the
 * actual presence and spelling of its tracked files, so one-hop must retry in that case.
 */
function trackedOmissions(
	trackedFiles: readonly string[],
	skipped: ReadonlySet<string>,
	key: (path: string) => string,
	walk?: InventoryWalk,
): string[] | undefined {
	if (!skipped.size) return [];
	const dependencies =
		walk && !walk.projectProof ? new Set(walk.verifyIgnored.map(key)) : undefined;
	const omitted: string[] = [];
	for (const path of trackedFiles) {
		const normalized = key(path);
		if (!underSkippedDirectory(normalized, skipped)) continue;
		if (dependencies && underSkippedDirectory(normalized, dependencies)) return;
		omitted.push(path);
	}
	return omitted.sort();
}

function projectedInventory(
	scratch: string,
	settings: RepoSettings,
	index: CapturedMetadata,
	exclude: CapturedMetadata,
	paths: readonly string[],
	ignores: ReadonlyMap<string, CapturedMetadata>,
	deadline: number,
	runGit: (args: readonly string[], input?: Buffer) => ReturnType<typeof windowsGit>,
	savedNames: boolean,
	walk?: InventoryWalk,
): CheckoutInventory | undefined {
	const gitDir = join(scratch, "git");
	const worktree = join(scratch, "worktree");
	const empty = join(scratch, "empty-excludes");
	for (const directory of [
		worktree,
		join(gitDir, "objects"),
		join(gitDir, "refs"),
		join(gitDir, "info"),
	]) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
	}
	const write = (path: string, contents: string | Buffer) =>
		writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
	write(empty, "");
	write(join(gitDir, "HEAD"), "ref: refs/heads/inventory\n");
	const sha256 = settings.objectFormat === "sha256";
	write(
		join(gitDir, "config"),
		`[core]\nrepositoryformatversion=${sha256 ? 1 : 0}\nbare=false\nignorecase=${settings.ignoreCase}\n${sha256 ? "[extensions]\nobjectformat=sha256\n" : ""}`,
	);
	if (index.status === 0) write(join(gitDir, "index"), index.bytes);
	if (exclude.status === 0) write(join(gitDir, "info", "exclude"), exclude.bytes);
	const flags = [
		"-C",
		worktree,
		`--git-dir=${gitDir}`,
		`--work-tree=${worktree}`,
		"-c",
		"core.fsmonitor=false",
		"-c",
		"core.untrackedCache=false",
		"-c",
		"core.longpaths=true",
		"-c",
		`core.excludesFile=${empty}`,
	];
	// A split index cannot resolve its shared file in this empty repository.
	// Do not expand sparse directories via repository object storage.
	const listing = runGit([...flags, "ls-files", "--stage", "--sparse", "-z"]);
	if (listing.error || listing.status !== 0) return;
	const tracked = trackedPaths(listing.stdout, true);
	if (!tracked) return;
	if (walk?.projectProof) {
		// The projection has an unborn HEAD. All index entries must appear in
		// its staged diff except intent-to-add, which ls-files reports as empty blobs.
		const staged = runGit([
			...flags,
			"diff",
			"--cached",
			"--ita-invisible-in-index",
			"--name-only",
			"--no-renames",
			"--no-ext-diff",
			"--no-textconv",
			"-z",
		]);
		if (staged.error || staged.status !== 0) return;
		const names = staged.stdout.split("\0");
		if (names.pop() !== "" || names.length !== tracked.entries.size) return;
		for (const name of names) if (!tracked.entries.has(name)) return;
	}
	const deferred = walk?.verifyIgnored ?? [];
	const key = (path: string) => (settings.ignoreCase ? path.toLowerCase() : path);
	const skipped = new Set(
		paths.filter((path) => path.endsWith("/")).map((path) => key(path.slice(0, -1))),
	);
	const observed = skipped.size > 0 ? paths.filter((path) => !path.endsWith("/")) : paths;
	const trackedFiles = [...tracked.files, ...tracked.nonRegular].filter(
		(path) => !tracked.gitlinks.has(path),
	);
	const trackedNames = savedNames ? new Set(trackedFiles.map(key)) : undefined;
	// In a complete name inventory, index membership alone cannot establish that a
	// saved path exists. Use the actual spelling and keep unsafe nonregular entries
	// so the confined reader can flag them.
	const presentTracked = trackedNames
		? observed.filter((path) => trackedNames.has(key(path)))
		: [...tracked.files];
	const omitted = trackedOmissions(trackedFiles, skipped, key, walk);
	if (!omitted) return;
	const untracked = untrackedPaths(observed, tracked, settings.ignoreCase);
	if (!untracked.length && !deferred.length)
		return { paths: presentTracked.sort(), omitted, indexEntries: tracked.entries };
	const directories = new Set(untracked.map((path) => dirname(join(worktree, ...path.split("/")))));
	// Probe the directory itself in the projection. A trailing slash also
	// matches "node_modules/*", which can explicitly include an individual file.
	for (const directory of deferred) directories.add(join(worktree, directory));
	for (const path of directories) {
		if (performance.now() >= deadline) return;
		mkdirSync(path, { recursive: true, mode: 0o700 });
	}
	for (const [path, metadata] of ignores) {
		if (performance.now() >= deadline) return;
		const target = join(worktree, ...path.split("/"));
		mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
		write(target, metadata.bytes);
	}
	const input = Buffer.from(`${[...untracked, ...deferred].join("\0")}\0`);
	const ignored = runGit([...flags, "check-ignore", "--no-index", "-z", "--stdin"], input);
	if (
		ignored.error ||
		(ignored.status !== 0 && ignored.status !== 1) ||
		(ignored.stdout && !ignored.stdout.endsWith("\0"))
	)
		return;
	const excluded = new Set(ignored.stdout.split("\0"));
	if (deferred.some((path) => !excluded.has(path))) return;
	return {
		paths: [...presentTracked, ...untracked.filter((path) => !excluded.has(path))].sort(),
		omitted,
		indexEntries: tracked.entries,
	};
}

/** Enumerate candidate names only. All selected bytes are still read by openat. */
function posixInventoryNames(
	layout: GitLayout,
	deadline: number,
	savedNames: boolean,
	walk?: InventoryWalk,
): string[] | undefined {
	const paths: string[] = [];
	let entries = 0;
	let bytes = 0;
	const device = layout.rootIdentity.split(" ")[0];
	const directories = [""];
	const remember = (name: string) => {
		const length = Buffer.byteLength(name);
		bytes += length + 1;
		if (length > 4096 || bytes > MAX_GIT_INVENTORY) return false;
		paths.push(name);
		return true;
	};
	for (;;) {
		const prefix = directories.pop();
		if (prefix === undefined) return paths;
		const path = join(layout.root, prefix);
		const identity = posixDirectoryIdentity(path);
		if (!identity?.startsWith(`${device} `)) return;
		if (!prefix && identity !== layout.rootIdentity) return;
		if (prefix && lstatSync(join(path, ".git"), { throwIfNoEntry: false })) {
			if (savedNames && !remember(`${prefix}/`)) return;
			if (walk?.projectProof) walk.verifyIgnored.push(prefix);
			continue;
		}
		const directory = opendirSync(path);
		try {
			for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
				if (++entries > MAX_POSIX_INVENTORY_ENTRIES || performance.now() >= deadline) return;
				const name = entry.name;
				if (name.toLowerCase() === ".git") continue;
				const relative = prefix ? `${prefix}/${name}` : name;
				if (
					relative.includes("\ufffd") ||
					relative.includes("\\") ||
					Buffer.byteLength(relative) > 4096
				)
					return;
				if (entry.isDirectory()) {
					if (walk?.deferDependencies && name === "node_modules") {
						if (!remember(`${relative}/`)) return;
						walk.verifyIgnored.push(relative);
						continue;
					}
					if (
						savedNames ||
						(!name.startsWith(".") &&
							!SKIP_INVENTORY_DIRECTORIES.has(name) &&
							!/[-_]dist$/.test(name))
					)
						directories.push(relative);
				} else if (walk?.projectProof && name === ".gitignore" && !entry.isFile()) {
					// Git does not read a symlink as ignore rules, but can list it as untracked.
					return;
				} else if (
					entry.isFile() ||
					(name !== ".gitignore" && (savedNames || entry.isSymbolicLink()))
				) {
					if (!remember(relative)) return;
					if (savedNames && entry.isSymbolicLink() && !remember(`${relative}/`)) return;
				}
			}
		} finally {
			directory.closeSync();
		}
		if (posixDirectoryIdentity(path) !== identity) return;
	}
}

function posixInventory(
	checkout: VerifiedCheckout,
	reader: string,
	deadline: number,
	savedNames: boolean,
	walk?: InventoryWalk,
): CheckoutInventory | undefined {
	const executable = GIT_LOCATIONS.find(existsSync);
	if (!executable) return;
	let scratch: string | undefined;
	try {
		const layout = posixLayout(checkout.root, reader, deadline);
		if (!layout || worktreeIdentity(layout) !== checkout.worktreeId) return;
		const common = confinedMetadata(
			reader,
			layout.commonDir,
			layout.commonIdentity,
			["config", "info/exclude"],
			deadline,
		);
		const index = confinedMetadata(
			reader,
			layout.gitDir,
			layout.gitIdentity,
			["index"],
			deadline,
		)?.get("index");
		const exclude = common?.get("info/exclude");
		const settings = posixRepoSettings(executable, common?.get("config"), deadline);
		if (
			!settings ||
			!supportedPosixSettings(settings, layout, reader, deadline) ||
			settings.repoSlug !== checkout.repoSlug ||
			!index ||
			index.status > 1 ||
			!exclude ||
			exclude.status > 1
		)
			return;
		const paths = posixInventoryNames(layout, deadline, savedNames, walk);
		if (!paths) return;
		const ignoreNames = paths.filter((path) => basename(path) === ".gitignore");
		const ignores = confinedMetadata(
			reader,
			layout.root,
			layout.rootIdentity,
			ignoreNames,
			deadline,
		);
		if (!ignores || [...ignores.values()].some((metadata) => metadata.status !== 0)) return;
		const privateRoot = mkdtempSync(join(realpathSync(tmpdir()), "pharaoh-local-inventory-"));
		scratch = privateRoot;
		return projectedInventory(
			scratch,
			settings,
			index,
			exclude,
			paths,
			ignores,
			deadline,
			(args, input) => posixGit(executable, privateRoot, args, MAX_GIT_INVENTORY, deadline, input),
			savedNames,
			walk,
		);
	} catch {
		// Never recover from an unverified metadata projection by pointing Git at the checkout.
		return undefined;
	} finally {
		if (scratch) rmSync(scratch, { force: true, recursive: true });
	}
}

/** Newest commits read for one path, merges excluded. */
const HISTORY_COMMITS = 30;
/** Git's own default capture (8 KiB) holds a few messages; thirty fit here or the read fails. */
const MAX_HISTORY_OUTPUT = 256 * 1_024;
const MAX_REF_BYTES = 1_024 * 1_024;
/** The default branch, in order: the remote's HEAD, then main, then master. */
const DEFAULT_REFS = ["refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"];
const OBJECT_NAME = /^([0-9a-f]{40}|[0-9a-f]{64})\n?$/;
const REF_NAME = /^refs\/(?:heads|remotes\/origin)(?:\/[\w+@-][\w.+@-]{0,99}){1,8}$/;

/** The checked-out ref, separate from the default-branch history ref. */
export interface HandoffGitHead {
	readonly branch: string | null;
	readonly head: string | null;
	readonly shallow: boolean;
	/** HEAD has no branch because a rebase is under way, so its work belongs to that branch. */
	readonly rebasing?: true;
}

function readPackedRefs(contents: string): ReadonlyMap<string, string> {
	const packed = new Map<string, string>();
	for (const line of contents.split("\n")) {
		const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (refs\/\S+)$/.exec(line);
		if (match) packed.set(match[2], match[1]);
	}
	return packed;
}

/** Read worktree HEAD and its branch through the identity-checked reader. */
export function readHandoffGitHead(
	checkout: VerifiedCheckout,
	reader: string,
	budget: number,
	until = Infinity,
): HandoffGitHead | undefined {
	// `until` also stops the checkout recheck, which otherwise keeps its own longer limit.
	const deadline = Math.min(budget, until);
	if (performance.now() >= deadline || !sameLocalCheckout(checkout, reader, until)) return;
	try {
		const layout =
			process.platform === "win32"
				? windowsLayout(checkout.root, reader, deadline)
				: posixLayout(checkout.root, reader, deadline);
		if (!layout || worktreeIdentity(layout) !== checkout.worktreeId) return;
		const rebase = ["rebase-merge", "rebase-apply"];
		const own = ["HEAD", ...rebase];
		const state = confinedMetadata(reader, layout.gitDir, layout.gitIdentity, own, deadline);
		const marker = gitMarker(state?.get("HEAD"));
		if (!marker) return;
		const detached = OBJECT_NAME.exec(marker)?.[1];
		const ref = /^ref: (refs\/heads\/.+)$/.exec(marker)?.[1];
		if (!detached && (!ref || !REF_NAME.test(ref) || ref.includes(".."))) return;
		const entries = confinedMetadata(
			reader,
			layout.commonDir,
			layout.commonIdentity,
			ref ? ["shallow", "packed-refs", ref] : ["shallow"],
			deadline,
			MAX_REF_BYTES * 2,
		);
		if (!entries || [...entries.values()].some(({ status }) => status > 1)) return;
		const shallow = entries.get("shallow")?.status === 0;
		if (!ref) {
			// Status 1 means absent. Anything else is a rebase, or a state that can't rule one out.
			const rebasing = rebase.some((path) => state?.get(path)?.status !== 1);
			return { branch: null, head: detached ?? null, shallow, ...(rebasing && { rebasing }) };
		}
		const loose = entries.get(ref);
		const packed = entries.get("packed-refs");
		if (!loose || !packed) return;
		const head =
			loose.status === 0
				? OBJECT_NAME.exec(loose.bytes.toString("utf8"))?.[1]
				: (readPackedRefs(packed.bytes.toString("utf8")).get(ref) ?? null);
		if (head === undefined) return;
		return { branch: ref.slice("refs/heads/".length), head, shallow };
	} catch {
		// A changing or unreadable ref cannot prove a checkout branch.
		return undefined;
	}
}

function withLocalObjects<T>(
	objects: string,
	head: string,
	read: (scratch: string, gitDir: string) => T,
): T | undefined {
	if (/[\r\n]/.test(objects)) return;
	const scratch = mkdtempSync(join(realpathSync(tmpdir()), "pharaoh-local-history-"));
	try {
		const gitDir = join(scratch, "git");
		mkdirSync(join(gitDir, "objects", "info"), { recursive: true, mode: 0o700 });
		mkdirSync(join(gitDir, "refs"), { mode: 0o700 });
		const write = (name: string, contents: string) =>
			writeFileSync(join(gitDir, name), contents, { flag: "wx", mode: 0o600 });
		const sha256 = head.length === 64;
		write("HEAD", "ref: refs/heads/history\n");
		write(
			"config",
			`[core]\nrepositoryformatversion=${sha256 ? 1 : 0}\nbare=true\n${sha256 ? "[extensions]\nobjectformat=sha256\n" : ""}`,
		);
		write(join("objects", "info", "alternates"), `${objects}\n`);
		return read(scratch, gitDir);
	} finally {
		rmSync(scratch, { force: true, recursive: true });
	}
}

/** Compare Git's immutable tree to the confined index and saved source bytes. */
export function readHandoffCommitTree(
	checkout: VerifiedCheckout,
	reader: string,
	head: string,
	deadline: number,
): ReadonlyMap<string, string> | undefined {
	const executable = GIT_LOCATIONS.find(existsSync);
	if (!executable || !OBJECT_NAME.test(head) || performance.now() >= deadline) return;
	try {
		const layout = verifiedObjectLayout(checkout, reader, deadline);
		if (!layout) return;
		return withLocalObjects(join(layout.commonDir, "objects"), head, (scratch, gitDir) => {
			const result = posixGit(
				executable,
				scratch,
				[`--git-dir=${gitDir}`, "ls-tree", "-r", "-z", head],
				MAX_GIT_INVENTORY,
				deadline,
			);
			if (result.error || result.status !== 0 || (result.stdout && !result.stdout.endsWith("\0")))
				return;
			const entries = new Map<string, string>();
			for (const entry of result.stdout.split("\0")) {
				if (!entry) continue;
				const match = /^(\d{6}) (?:blob|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/.exec(
					entry,
				);
				if (!match || match[3].includes("\ufffd")) return;
				entries.set(match[3], `${match[1]} ${match[2]}`);
			}
			return entries;
		});
	} catch {
		// Missing objects or an unsupported layout yield an explicit history gap.
		return undefined;
	}
}

/** Read only selected, bounded blobs from the same isolated object store as the tree reader. */
export function readHandoffBlobs(
	checkout: VerifiedCheckout,
	reader: string,
	objectIds: ReadonlySet<string>,
	maxBlobBytes: number,
	deadline: number,
): ReadonlyMap<string, Buffer> | undefined {
	if (!objectIds.size) return new Map();
	const ids = [...objectIds];
	const first = ids[0];
	const executable = GIT_LOCATIONS.find(existsSync);
	if (
		!executable ||
		performance.now() >= deadline ||
		ids.some((id) => id.length !== first.length || OBJECT_NAME.exec(id)?.[1] !== id)
	)
		return;
	try {
		const layout = verifiedObjectLayout(checkout, reader, deadline);
		if (!layout) return;
		return withLocalObjects(join(layout.commonDir, "objects"), first, (scratch, gitDir) => {
			const read = (mode: string, names: readonly string[], encoding: BufferEncoding) =>
				posixGit(
					executable,
					scratch,
					[`--git-dir=${gitDir}`, "cat-file", mode],
					MAX_CONFINED_METADATA,
					deadline,
					Buffer.from(`${names.join("\n")}\n`),
					encoding,
				);
			const check = read("--batch-check", ids, "utf8");
			if (check.error || check.status !== 0) return;
			const headers = check.stdout.split("\n");
			if (headers.length !== ids.length + 1 || headers.at(-1) !== "") return;
			const accepted = new Map<string, number>();
			let total = 0;
			for (const [i, id] of ids.entries()) {
				const match = /^([0-9a-f]+) blob (\d+)$/.exec(headers[i]);
				if (match?.[1] !== id) continue;
				const size = Number(match[2]);
				const frameBytes = headers[i].length + size + 2;
				if (size > maxBlobBytes || total + frameBytes > MAX_CONFINED_METADATA) continue;
				accepted.set(id, size);
				total += frameBytes;
			}
			const blobs = new Map<string, Buffer>();
			if (!accepted.size || performance.now() >= deadline) return blobs;
			// Latin-1 carries each byte intact through the bounded Git runner.
			const batch = read("--batch", [...accepted.keys()], "latin1");
			if (batch.error || batch.status !== 0 || batch.stdout.length !== total) return;
			let offset = 0;
			for (const [id, size] of accepted) {
				const header = `${id} blob ${size}\n`;
				if (!batch.stdout.startsWith(header, offset)) return;
				const start = offset + header.length;
				offset = start + size + 1;
				if (batch.stdout[offset - 1] !== "\n") return;
				blobs.set(id, Buffer.from(batch.stdout.slice(start, offset - 1), "latin1"));
			}
			return blobs;
		});
	} catch {
		return undefined;
	}
}

/** One default-branch commit that touched the requested path. */
interface LocalCommit {
	/** Full object name. */
	sha: string;
	/** Committer date, YYYY-MM-DD. */
	date: string;
	/** The message as committed: subject paragraph, then body. Unverified author text. */
	message: string;
}

/** Recent default-branch history for one path, read from the checkout's object store. */
export interface LocalHistory {
	/** The branch read, e.g. "origin/main". */
	ref: string;
	/** Its commit when read. A later `localHistoryHead` that differs means the branch moved. */
	head: string;
	/** Newest first. */
	commits: LocalCommit[];
}

/** Why a checkout has no default-branch history to read: a shallow clone, or none of `DEFAULT_REFS`. */
export type HistoryGap = "shallow" | "no-default-branch";

/**
 * Resolve the default branch from refs the native reader returns. A shallow clone, a reference
 * it cannot read, or a symbolic ref outside the branch namespaces resolves to nothing. `gap`
 * hears which of the two definite causes it was.
 */
function defaultBranch(
	checkout: VerifiedCheckout,
	reader: string,
	deadline: number,
	gap?: (why: HistoryGap) => void,
) {
	// POSIX only, like the first-prompt hook that reads it.
	if (process.platform === "win32") return;
	const layout = verifiedObjectLayout(checkout, reader, deadline);
	if (!layout) return;
	const read = (paths: string[]) =>
		confinedMetadata(
			reader,
			layout.commonDir,
			layout.commonIdentity,
			paths,
			deadline,
			MAX_REF_BYTES * 2,
		);
	const refs = read(["shallow", "packed-refs", ...DEFAULT_REFS]);
	const packedFile = refs?.get("packed-refs");
	if (refs?.get("shallow")?.status === 0) gap?.("shallow");
	if (refs?.get("shallow")?.status !== 1 || !packedFile || packedFile.status > 1) return;
	const packed = readPackedRefs(packedFile.bytes.toString("utf8"));
	const objects = join(layout.commonDir, "objects");
	if (/[\r\n]/.test(objects)) return;
	const branch = (name: string, sha: string) => ({
		ref: name.replace(/^refs\/(?:heads|remotes)\//, ""),
		head: sha,
		objects,
	});
	for (const name of DEFAULT_REFS) {
		const loose = refs.get(name);
		if (!loose || loose.status > 1) return;
		if (loose.status === 1) {
			const sha = packed.get(name);
			if (sha) return branch(name, sha);
			continue;
		}
		const text = loose.bytes.toString("utf8");
		const sha = OBJECT_NAME.exec(text)?.[1];
		if (sha) return branch(name, sha);
		const target = /^ref: (\S+)\n?$/.exec(text)?.[1];
		if (!target || !REF_NAME.test(target) || target.endsWith("/HEAD")) return;
		const pointed = read([target])?.get(target);
		if (!pointed || pointed.status > 1) return;
		const resolved =
			pointed.status === 0
				? OBJECT_NAME.exec(pointed.bytes.toString("utf8"))?.[1]
				: packed.get(target);
		if (resolved) return branch(target, resolved);
	}
	gap?.("no-default-branch");
}

/**
 * The default branch's current commit, for checking that history read earlier is still current.
 * @returns The commit, or undefined when it cannot be resolved by `deadline`
 */
export function localHistoryHead(
	checkout: VerifiedCheckout,
	reader: string,
	deadline: number,
): string | undefined {
	try {
		return performance.now() < deadline
			? defaultBranch(checkout, reader, deadline)?.head
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Read the newest default-branch commits that touched `path`. Git runs against a private
 * scaffold whose only link to the checkout is its object store, so no repository config,
 * hook, replacement or lazy fetch applies.
 * @param checkout - Current verified checkout
 * @param reader - Verified packed reader supplied by the snapshot coordinator
 * @param path - Repository-relative path, matched literally
 * @param deadline - The read ends by this time or yields nothing
 * @param gap - Hears why a checkout has no history to read (shallow clone, no default branch)
 * @returns Newest first, or undefined for a shallow clone, missing branch, timeout or oversized output
 */
export function readLocalHistory(
	checkout: VerifiedCheckout,
	reader: string,
	path: string,
	deadline: number,
	gap?: (why: HistoryGap) => void,
): LocalHistory | undefined {
	const executable = GIT_LOCATIONS.find(existsSync);
	if (!executable || performance.now() >= deadline || /[\0\r\n]/.test(path)) return;
	try {
		const branch = defaultBranch(checkout, reader, deadline, gap);
		if (!branch) return;
		const result = withLocalObjects(branch.objects, branch.head, (scratch, gitDir) =>
			posixGit(
				executable,
				scratch,
				[
					`--git-dir=${gitDir}`,
					"--literal-pathspecs",
					"log",
					"--no-merges",
					`-n${HISTORY_COMMITS}`,
					"-z",
					"--format=%H%x1f%cs%x1f%B",
					branch.head,
					"--",
					path,
				],
				MAX_HISTORY_OUTPUT,
				deadline,
			),
		);
		if (!result || result.error || result.status !== 0 || performance.now() >= deadline) return;
		const commits: LocalCommit[] = [];
		for (const record of result.stdout.split("\0")) {
			if (!record) continue;
			// Git's own fields come first; the message is the remainder, separators and all.
			const [sha, date] = record.split("\x1f", 2);
			if (!OBJECT_NAME.test(sha) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
			commits.push({ sha, date, message: record.slice(sha.length + date.length + 2) });
		}
		return { ref: branch.ref, head: branch.head, commits };
	} catch {
		// Missing objects, a partial clone or a failed scaffold leave no history, never a guess.
		return undefined;
	}
}

/**
 * List saved worktree candidates without checking out files or invoking Git filters.
 * @param checkout - Current verified checkout
 * @param reader - Verified packed reader supplied by the snapshot coordinator
 * @param deadline - Optional tighter limit for best-effort hook checks
 * @returns Repository-relative regular index and nonignored untracked paths, or undefined on failure
 */
export function listLocalCheckoutPaths(
	checkout: VerifiedCheckout,
	reader?: string,
	deadline = performance.now() + INVENTORY_TIMEOUT_MS,
): string[] | undefined {
	if (!reader || performance.now() >= deadline) return;
	return process.platform === "win32"
		? windowsInventory(checkout, reader, deadline, false)?.paths
		: posixInventory(checkout, reader, deadline, false)?.paths;
}

/** Enumerate saved names and tracked paths hidden by a separate-repository boundary. */
export function listSavedCheckoutPaths(
	checkout: VerifiedCheckout,
	reader: string,
	deadline = performance.now() + INVENTORY_TIMEOUT_MS,
): CheckoutInventory | undefined {
	if (performance.now() >= deadline) return;
	return process.platform === "win32"
		? windowsInventory(checkout, reader, deadline, true)
		: posixInventory(checkout, reader, deadline, true);
}

/**
 * Inventory for direct one-hop calls. Git must ignore each deferred directory itself.
 * If the projection cannot prove that skipping them preserves saved names, use the
 * remaining time for the full saved walk. Handoff supplies its own inventory.
 * @param checkout - Verified worktree for the local request
 * @param reader - Packaged native reader for confined metadata reads
 * @param deadline - Absolute deadline shared by both attempts
 * @returns Saved paths and omissions, or undefined if the inventory is unavailable
 */
export function listOneHopCheckoutPaths(
	checkout: VerifiedCheckout,
	reader: string,
	deadline = performance.now() + INVENTORY_TIMEOUT_MS,
): CheckoutInventory | undefined {
	if (performance.now() >= deadline) return;
	if (process.platform === "win32") return listSavedCheckoutPaths(checkout, reader, deadline);
	const walk: InventoryWalk = { projectProof: false, deferDependencies: true, verifyIgnored: [] };
	const inventory = posixInventory(checkout, reader, deadline, true, walk);
	if (inventory || !walk.verifyIgnored.length) return inventory;
	return listSavedCheckoutPaths(checkout, reader, deadline);
}

/** Project proofs cover every tracked path even in an ignored directory.
 * Fall back to the full walk if a dependency directory could hide an untracked file.
 */
export function listProjectCheckoutPaths(
	checkout: VerifiedCheckout,
	reader: string,
	deadline: number,
) {
	if (process.platform === "win32" || performance.now() >= deadline) return;
	const walk: InventoryWalk = { projectProof: true, deferDependencies: true, verifyIgnored: [] };
	const inventory = posixInventory(checkout, reader, deadline, true, walk);
	if (!walk.verifyIgnored.length || (inventory && !inventory.omitted.length)) return inventory;
	return posixInventory(checkout, reader, deadline, true, {
		projectProof: true,
		deferDependencies: false,
		verifyIgnored: [],
	});
}
