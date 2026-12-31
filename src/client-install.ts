/** Client discovery and guarded updates for the persistent local proxy installer. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseToml } from "smol-toml";
import {
	ensureLocalPrivatePaths,
	type InstallCheckout,
	installCheckout,
} from "../project-memory/install-scope.mjs";
import { shellWord } from "../project-memory/local.mjs";
import { nativeFeedRegistration, nativeFeedSettingsPath } from "../runtime/feed-hooks.mjs";
import {
	deriveFeedCohortKey,
	feedCheckoutIdentity,
	feedServerOrigin,
	readFeedRegistration,
} from "../runtime/feed-identity.mjs";
import {
	ensureFeedDirectory,
	feedHash,
	privateFeedPath,
	readFeedJSON,
	removeFeedFile,
	retryFeedLock,
	writeFeedJSON,
} from "../runtime/feed-io.mjs";
import { readFeedSignIn } from "../runtime/feed-signin.mjs";
import { createFeedStore, feedProofIdentity } from "../runtime/feed-store.mjs";
import {
	LAUNCHER_NAME,
	readPointer,
	selectVersion,
	stagedReleaseVerified,
	usableVersion,
	withActivateLockSync,
} from "../runtime/launcher-v1.mjs";
import { reconcileClaudeLinks } from "../runtime/runtime-hooks.mjs";
import { acquireCredentialsLock, readCredentials } from "./credentials.js";
import { DEFAULT_MCP_URL, DEFAULT_SERVER } from "./helpers.js";
import { gitWorktreeRoot } from "./install-scope.js";
import type {
	ClientId,
	ClientInstallOptions,
	ClientOutcome,
	ClientTarget,
	InstallScope,
	LaunchConfig,
	LegacyMigration,
} from "./install-types.js";
import { isNewerVersion, launcherInfo, PACKAGE_NAME } from "./version.js";

type Document = Record<string, unknown>;
interface Snapshot {
	text: string | null;
	identity: string | null;
}
interface Receipt {
	client: ClientId;
	path: string;
	entry: string;
	block?: string;
	scope?: InstallScope;
	checkoutId?: string;
}
interface Provenance {
	version: 1;
	registrations: Record<string, Receipt>;
	claude?: Record<string, ClaudeGroup>;
	pending?: Record<string, PendingClaude>;
}

// The shared command is never a receipt for main. A member points at its own
// exact receipt, including a displaced main launch, in this generation only.
interface ClaudeGroup {
	path: string;
	main: string;
	mainId: string;
	dispatch?: LaunchConfig;
	members: Record<string, { id: string; key: string }>;
	converted?: Record<string, true>;
}

interface RepairGuard {
	revision: string;
	check(): void;
}

interface PendingClaude {
	recovery?: string;
	root: string;
	id: string;
	revokedKey?: string;
	before: string;
	after: string;
	group: ClaudeGroup;
	receipts: Record<string, Receipt>;
}

export const CLAUDE_DISPATCH = "claude-worktree";
export const CLAUDE_GENERATION = "--pharaoh-claude-generation";
type LocalClaude = ClientTarget & { client: "claude-code"; scope: { kind: "local"; root: string } };

function localClaude(target: ClientTarget): target is LocalClaude {
	return target.client === "claude-code" && target.scope?.kind === "local";
}

const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const BLOCK_START = "# pharaoh-mcp managed registration\n";
const BLOCK_END = "# end pharaoh-mcp managed registration\n";
const RECOVERY = "npx @pharaoh-so/mcp@latest install --migrate-legacy";
/**
 * What an open Desktop lacks, and the way out. While it runs, it saves the settings it loaded
 * back over this change, and a restart then reads the reverted file: only a write made while
 * it's closed holds.
 */
const DESKTOP_OPEN = {
	created: "No Pharaoh until you quit it and run the install again.",
	updated: "Stays on an older Pharaoh until you quit it and run the install again.",
};
/** Claude Desktop's macOS bundle, which `osascript` asks to quit and `open` reopens. */
const DESKTOP_BUNDLE = "com.anthropic.claudefordesktop";
/** How long a restart waits for Desktop to close: it may ask the person to confirm. */
const DESKTOP_QUIT_MS = 30_000;

/** What the installer's and updater's summaries call each client. */
export const CLIENT_LABELS: Record<ClientId, string> = {
	"claude-code": "Claude Code",
	codex: "Codex",
	"claude-desktop": "Claude Desktop",
	cursor: "Cursor",
};

/** Clients that take a local stdio proxy launch (not a hosted URL). */
const STDIO_CLIENTS = new Set<ClientId>(["claude-code", "codex", "claude-desktop"]);

/** Whether this client registers a local stdio proxy rather than a remote MCP URL. */
function isStdioClient(client: ClientId): boolean {
	return STDIO_CLIENTS.has(client);
}

/** "Claude Code, Codex and Claude Desktop": the clients' names as a summary line lists them. */
export function listClients(outcomes: readonly { client: ClientId }[]): string {
	const names = outcomes.map((outcome) => CLIENT_LABELS[outcome.client]);
	return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
}

// Composed platform contract, rather than a scan of possibly stale package folders:
// Anthropic identifies its registered Windows app with Get-AppxPackage -Name Claude.
// Microsoft documents private AppData reads before the real APPDATA fallback and maps
// packaged APPDATA to Packages/<family>/LocalCache/Roaming. The current manifest can
// disable that mapping or exclude individual folders; only the two known whole-app
// policies are handled here. No package/customer scripts are loaded or executed.
// https://support.claude.com/en/articles/12622703-deploy-claude-desktop-for-windows
// https://learn.microsoft.com/en-us/windows/msix/desktop/flexible-virtualization
// https://learn.microsoft.com/en-us/windows/msix/psf/create-shortcut-with-script-package-support-framework
const WINDOWS_CLAUDE_QUERY = `
$ErrorActionPreference = 'Stop'
$result = @(Get-AppxPackage -Name Claude -PackageTypeFilter Main | ForEach-Object {
  $package = $_
  $policy = 'unknown'
  try {
    $manifest = $package | Get-AppxPackageManifest
    $settings = @($manifest.SelectNodes("/*[local-name()='Package']/*[local-name()='Properties']/*[local-name()='FileSystemWriteVirtualization']"))
    if ($settings.Count -eq 0) { $policy = 'default' }
    elseif ($settings.Count -eq 1 -and $settings[0].NamespaceURI -eq 'http://schemas.microsoft.com/appx/manifest/desktop/windows10/6' -and $settings[0].InnerText.Trim() -eq 'disabled') {
      $capabilities = @($manifest.SelectNodes("/*[local-name()='Package']/*[local-name()='Capabilities']/*[local-name()='Capability' and @Name='unvirtualizedResources']"))
      if ($capabilities.Count -eq 1 -and $capabilities[0].NamespaceURI -eq 'http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities') { $policy = 'disabled' }
    }
  } catch { $policy = 'unknown' }
  [pscustomobject]@{ Name = $package.Name; PackageFamilyName = $package.PackageFamilyName; Virtualization = $policy }
})
ConvertTo-Json -InputObject $result -Compress -Depth 3
`.trim();

// Both official ChatGPT Desktop Store packages retain this Codex package identity.
// The Windows app and native CLI share %USERPROFILE%\.codex.
// https://learn.chatgpt.com/docs/enterprise/windows-deployment
// https://learn.chatgpt.com/docs/windows/windows-app#share-config-auth-and-sessions-with-wsl
const WINDOWS_CODEX_PACKAGE = "OpenAI.Codex_2p2nqsd0c76g0";
const WINDOWS_CODEX_QUERY = `
$ErrorActionPreference = 'Stop'
$result = @(Get-AppxPackage -Name OpenAI.Codex -PackageTypeFilter Main | ForEach-Object {
  [pscustomobject]@{ Name = $_.Name; PackageFamilyName = $_.PackageFamilyName; SignatureKind = [string]$_.SignatureKind }
})
ConvertTo-Json -InputObject $result -Compress -Depth 3
`.trim();

class MissingRegistration extends Error {}

/** A command that ran and exited with `status`, which some commands use as their answer. */
class CommandExit extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

function object(value: unknown): value is Document {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function settings(options: ClientInstallOptions) {
	const home = resolve(options.home ?? homedir());
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	return { home, env, platform };
}

function execute(options: ClientInstallOptions, command: string, args: readonly string[]): string {
	const env = options.env ?? process.env;
	const cwd = options.scope?.kind === "local" ? options.scope.root : undefined;
	try {
		if (options.execute)
			return options.execute(command, args, { env, timeout: 30_000, ...(cwd ? { cwd } : {}) });
		return execFileSync(command, [...args], {
			env,
			timeout: 30_000,
			maxBuffer: MAX_CONFIG_BYTES,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			shell: false,
			...(cwd ? { cwd } : {}),
		});
	} catch (error) {
		const stderr = object(error) && "stderr" in error ? String(error.stderr) : "";
		if (
			args[0] === "mcp" &&
			args[1] === "get" &&
			stderr.includes("No MCP server named 'pharaoh' found.")
		)
			throw new MissingRegistration();
		const message =
			"The client command failed. Check that its CLI starts and can read its configuration.";
		// A status means it ran; none (a timeout, a signal, no such command) means it didn't.
		const status = object(error) && typeof error.status === "number" ? error.status : null;
		throw status === null ? new Error(message) : new CommandExit(message, status);
	}
}

function availableCli(options: ClientInstallOptions, command: string): boolean {
	return cliVersion(options, command) !== null;
}

function cliVersion(options: ClientInstallOptions, command: string): string | null {
	try {
		return (
			execute(options, command, ["--version"]).match(
				/\b\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?(?=\s|\)|$)/i,
			)?.[0] ?? null
		);
	} catch {
		return null;
	}
}

function configuredRoot(value: string | undefined, fallback: string): string {
	if (!value) return fallback;
	if (!isAbsolute(value)) throw new Error("The configured client directory must be absolute.");
	return resolve(value);
}

function desktopPath(options: ClientInstallOptions): string | null {
	const { home, env, platform } = settings(options);
	if (platform === "darwin")
		return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
	if (platform === "win32" && env.APPDATA && isAbsolute(env.APPDATA))
		return join(env.APPDATA, "Claude", "claude_desktop_config.json");
	// The MCP SDK follows XDG_CONFIG_HOME for the Linux desktop application.
	if (platform === "linux" && (!env.XDG_CONFIG_HOME || isAbsolute(env.XDG_CONFIG_HOME)))
		return join(
			env.XDG_CONFIG_HOME || join(home, ".config"),
			"Claude",
			"claude_desktop_config.json",
		);
	return null;
}

/** Inspect only regular directories below the provided platform configuration root. */
function safeDirectoryChain(root: string, names: readonly string[]): boolean {
	let path = root;
	for (const name of ["", ...names]) {
		if (name) path = join(path, name);
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (!info) return false;
		if (!info.isDirectory() || info.isSymbolicLink())
			throw new Error("The platform configuration path is not a regular directory.");
	}
	return true;
}

function windowsAppPackages(options: ClientInstallOptions, query: string): unknown[] {
	const { env } = settings(options);
	const systemRoot = env.SystemRoot || env.SYSTEMROOT;
	if (!systemRoot || !isAbsolute(systemRoot)) throw new Error("Windows PowerShell is unavailable.");
	const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	if (!safeDirectoryChain(systemRoot, ["System32", "WindowsPowerShell", "v1.0"]))
		throw new Error("Windows PowerShell is unavailable.");
	const executable = lstatSync(powershell, { throwIfNoEntry: false });
	if (!executable?.isFile() || executable.isSymbolicLink())
		throw new Error("Windows PowerShell is unavailable.");
	const raw: unknown = JSON.parse(
		execute(options, powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query]),
	);
	if (!Array.isArray(raw)) throw new Error("The package result is malformed.");
	return raw;
}

function windowsClaudePath(
	options: ClientInstallOptions,
	fallback: string | null,
	packageEvidence: boolean,
): { path: string | null; installed: boolean; ambiguousReason?: string } {
	const { env, home } = settings(options);
	const unknown = {
		path: fallback ?? join(home, "AppData", "Roaming", "Claude", "claude_desktop_config.json"),
		installed: packageEvidence,
		ambiguousReason:
			"The active Windows Claude Desktop configuration could not be verified. Its package registration or virtualization policy needs attention.",
	};
	let installed = packageEvidence;
	try {
		const raw = windowsAppPackages(options, WINDOWS_CLAUDE_QUERY);
		if (!raw.length) return { path: fallback, installed: false };
		installed = true;
		if (raw.length !== 1) return { ...unknown, installed: true };
		const item: unknown = raw[0];
		if (
			!object(item) ||
			item.Name !== "Claude" ||
			typeof item.PackageFamilyName !== "string" ||
			!/^Claude_[a-z0-9]{13}$/i.test(item.PackageFamilyName) ||
			(item.Virtualization !== "default" && item.Virtualization !== "disabled") ||
			!fallback
		)
			return { ...unknown, installed: true };
		if (item.Virtualization === "disabled") return { path: fallback, installed: true };
		if (!env.LOCALAPPDATA || !isAbsolute(env.LOCALAPPDATA)) return { ...unknown, installed: true };
		const names = ["Packages", item.PackageFamilyName, "LocalCache", "Roaming", "Claude"];
		if (safeDirectoryChain(env.LOCALAPPDATA, names)) {
			const path = join(env.LOCALAPPDATA, ...names, "claude_desktop_config.json");
			const privateFile = lstatSync(path, { throwIfNoEntry: false });
			if (privateFile) {
				if (
					!privateFile.isFile() ||
					privateFile.isSymbolicLink() ||
					privateFile.size > MAX_CONFIG_BYTES
				)
					return { ...unknown, installed: true };
				return { path, installed: true };
			}
		}
		return { path: fallback, installed: true };
	} catch {
		// Native errors or package output can contain private paths; never echo them.
		return installed ? { ...unknown, installed: true } : { path: fallback, installed: false };
	}
}

function packagedApp(options: ClientInstallOptions, matches: (entry: string) => boolean): boolean {
	const { env, platform } = settings(options);
	if (platform !== "win32" || !env.LOCALAPPDATA) return false;
	const packages = join(env.LOCALAPPDATA, "Packages");
	if (!existsSync(packages)) return false;
	try {
		return readdirSync(packages).some(matches);
	} catch {
		return true;
	}
}

function windowsCodexPackage(options: ClientInstallOptions): "verified" | "ambiguous" | undefined {
	try {
		const registrations = windowsAppPackages(options, WINDOWS_CODEX_QUERY);
		if (!registrations.length) return;
		const record = registrations[0];
		return registrations.length === 1 &&
			object(record) &&
			record.Name === "OpenAI.Codex" &&
			record.PackageFamilyName === WINDOWS_CODEX_PACKAGE &&
			record.SignatureKind === "Store"
			? "verified"
			: "ambiguous";
	} catch {
		// A package data directory alone does not establish an active installation.
		return packagedApp(
			options,
			(entry) => entry.toLowerCase() === WINDOWS_CODEX_PACKAGE.toLowerCase(),
		)
			? "ambiguous"
			: undefined;
	}
}

function macApp(home: string, name: string, contents = ""): boolean {
	const location = join(`${name}.app`, contents);
	return (
		(home === homedir() && existsSync(join("/Applications", location))) ||
		existsSync(join(home, "Applications", location))
	);
}

function windowsApp(env: NodeJS.ProcessEnv, name: string): boolean {
	return Boolean(
		env.LOCALAPPDATA && existsSync(join(env.LOCALAPPDATA, "Programs", name, `${name}.exe`)),
	);
}

/** Find existing local clients without creating their configuration directories. */
export function discoverClients(options: ClientInstallOptions = {}): ClientTarget[] {
	const { home, env, platform } = settings(options);
	const targets: ClientTarget[] = [];
	const claudeVersion = cliVersion(options, "claude");
	const codexVersion = cliVersion(options, "codex");
	const claudeCli = claudeVersion !== null;
	const codexCli = codexVersion !== null;
	const packagedClaudeEvidence = packagedApp(options, (entry) => /claude|anthropic/i.test(entry));
	const windowsClaude =
		platform === "win32"
			? windowsClaudePath(options, desktopPath(options), packagedClaudeEvidence)
			: undefined;
	const chatPath = windowsClaude?.path ?? desktopPath(options);
	const invalidClaudeRoot = Boolean(env.CLAUDE_CONFIG_DIR && !isAbsolute(env.CLAUDE_CONFIG_DIR));
	const invalidCodexRoot = Boolean(env.CODEX_HOME && !isAbsolute(env.CODEX_HOME));
	const claudeRoot = configuredRoot(
		invalidClaudeRoot ? undefined : env.CLAUDE_CONFIG_DIR,
		join(home, ".claude"),
	);
	const codePath = env.CLAUDE_CONFIG_DIR
		? join(claudeRoot, ".claude.json")
		: join(home, ".claude.json");
	const codexRoot = configuredRoot(
		invalidCodexRoot ? undefined : env.CODEX_HOME,
		join(home, ".codex"),
	);
	const claudeDesktop =
		platform === "darwin"
			? macApp(home, "Claude")
			: platform === "win32"
				? windowsApp(env, "Claude") || windowsClaude?.installed === true
				: platform === "linux" && Boolean(chatPath && existsSync(dirname(chatPath)));
	// Current ChatGPT Desktop bundles the Codex host and uses the shared Codex config.
	const codexDesktop =
		platform === "darwin"
			? macApp(home, "Codex") ||
				macApp(home, "ChatGPT", "Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")
			: platform === "win32" && windowsApp(env, "Codex");
	const packagedClaude = windowsClaude?.installed === true;
	const existingCodex = codexCli || existsSync(codexRoot) || codexDesktop;
	const packagedCodex =
		platform === "win32" && !existingCodex && !invalidCodexRoot
			? windowsCodexPackage(options)
			: undefined;

	if (chatPath && (claudeDesktop || packagedClaude || existsSync(dirname(chatPath)))) {
		targets.push({
			client: "claude-desktop",
			path: chatPath,
			...(windowsClaude?.ambiguousReason
				? {
						ambiguousReason: windowsClaude.ambiguousReason,
					}
				: {}),
		});
	}
	if (
		claudeCli ||
		existsSync(codePath) ||
		existsSync(claudeRoot) ||
		claudeDesktop ||
		invalidClaudeRoot
	) {
		targets.push({
			client: "claude-code",
			path: codePath,
			...(claudeVersion ? { cli: "claude", version: claudeVersion } : {}),
			...(chatPath ? { shadowPath: chatPath } : {}),
			...(invalidClaudeRoot
				? {
						ambiguousReason: "CLAUDE_CONFIG_DIR must identify an absolute configuration directory.",
					}
				: {}),
		});
	}
	if (existingCodex || packagedCodex || invalidCodexRoot) {
		targets.push({
			client: "codex",
			path: join(codexRoot, "config.toml"),
			...(codexVersion ? { cli: "codex", version: codexVersion } : {}),
			...(invalidCodexRoot
				? { ambiguousReason: "CODEX_HOME must identify an absolute configuration directory." }
				: packagedCodex === "ambiguous"
					? {
							ambiguousReason:
								"The packaged Codex app's configuration directory could not be verified.",
						}
					: {}),
		});
	}
	// ~/.cursor appears after first launch; the app alone is enough to offer Cursor.
	const cursorInstalled =
		platform === "darwin"
			? macApp(home, "Cursor")
			: platform === "win32"
				? windowsApp(env, "Cursor")
				: false;
	if (existsSync(join(home, ".cursor")) || cursorInstalled)
		targets.push({ client: "cursor", path: join(home, ".cursor", "mcp.json") });
	return targets;
}

/** Open a regular configuration file without following a replaced symlink. */
function snapshot(path: string): Snapshot {
	let fd: number;
	try {
		const before = lstatSync(path);
		if (!before.isFile() || before.isSymbolicLink())
			throw new Error("The configuration is not a regular file.");
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: null, identity: null };
		throw new Error("The configuration could not be read safely.");
	}
	try {
		const stat = fstatSync(fd);
		const current = lstatSync(path);
		if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES)
			throw new Error("The configuration must be a regular file smaller than 4 MiB.");
		if (current.isSymbolicLink() || current.dev !== stat.dev || current.ino !== stat.ino)
			throw new Error("The configuration changed while it was being read.");
		return {
			text: readFileSync(fd, "utf8"),
			identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`,
		};
	} finally {
		closeSync(fd);
	}
}

function unchanged(path: string, before: Snapshot): boolean {
	const current = snapshot(path);
	return current.text === before.text && current.identity === before.identity;
}

function json(text: string | null): Document {
	try {
		const parsed: unknown = text === null ? {} : JSON.parse(text);
		if (object(parsed)) return parsed;
	} catch {
		// Parser diagnostics can include a configuration value, including credentials.
	}
	throw new Error("The client configuration must contain a valid JSON object.");
}

function toml(text: string | null): Document {
	try {
		return parseToml(text ?? "") as Document;
	} catch {
		throw new Error("The Codex configuration could not be parsed as TOML.");
	}
}

function entries(document: Document, client: ClientId): Document {
	const key = client === "codex" ? "mcp_servers" : "mcpServers";
	const value = document[key];
	if (value === undefined) return {};
	if (!object(value)) throw new Error("The MCP server configuration is malformed.");
	return value;
}

function entry(document: Document, client: ClientId): unknown {
	const servers = entries(document, client);
	const key = client === "cursor" ? pharaohServerKey(servers) : "pharaoh";
	return key ? servers[key] : undefined;
}

/** The portion of Claude's shared JSON belonging to one explicitly selected checkout. */
function targetDocument(document: Document, target: ClientTarget, create = false): Document {
	if (target.client !== "claude-code" || target.scope?.kind !== "local") return document;
	if (document.projects !== undefined && !object(document.projects))
		throw new Error("The Claude project configuration is malformed.");
	const projects = object(document.projects) ? document.projects : {};
	const value = projects[target.scope.root];
	if (value !== undefined && !object(value))
		throw new Error("The Claude project entry is malformed.");
	const project = object(value) ? value : {};
	if (create) {
		projects[target.scope.root] = project;
		document.projects = projects;
	}
	return project;
}

function targetEntry(document: Document, target: ClientTarget): unknown {
	return entry(targetDocument(document, target), target.client);
}

function trackedProjectSettings(target: ClientTarget): boolean {
	if (target.scope?.kind !== "local" || target.client !== "codex" || !existsSync(target.path))
		return false;
	try {
		execFileSync(
			"git",
			[
				"--no-optional-locks",
				"--no-replace-objects",
				"-c",
				"core.fsmonitor=false",
				"-C",
				target.scope.root,
				"ls-files",
				"--error-unmatch",
				"--",
				relative(target.scope.root, target.path),
			],
			{
				env: {
					...Object.fromEntries(
						Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
					),
					GIT_NO_LAZY_FETCH: "1",
					GIT_ALLOW_PROTOCOL: "",
				},
				timeout: 5_000,
				maxBuffer: 16_384,
				stdio: ["ignore", "ignore", "ignore"],
			},
		);
		return true;
	} catch (error) {
		if ((error as { status?: number }).status === 1) return false;
		throw new Error("The project settings could not be checked for tracked files.");
	}
}

function targetUnrelated(document: Document, target: ClientTarget): string {
	if (target.client !== "claude-code" || target.scope?.kind !== "local")
		return unrelated(document, target.client);
	const copy = structuredClone(document);
	const project = targetDocument(copy, target);
	if (object(project.mcpServers)) {
		delete project.mcpServers.pharaoh;
		if (!Object.keys(project.mcpServers).length) delete project.mcpServers;
	}
	if (!Object.keys(project).length && object(copy.projects)) {
		delete copy.projects[target.scope.root];
		if (!Object.keys(copy.projects).length) delete copy.projects;
	}
	return canonical(copy);
}

/** Why a client cannot activate in a Local checkout, if any. */
function localUnavailableReason(target: ClientTarget): string | undefined {
	if (target.client === "claude-desktop")
		return "Claude Desktop does not support checkout-local installation.";
	if (target.client === "cursor") return "Cursor does not support checkout-local installation.";
	if (!target.cli) return "Local installation requires this client's CLI.";
	if (
		target.client === "codex" &&
		(!target.version ||
			(target.version !== "0.166.0" && !isNewerVersion(target.version, "0.166.0")))
	)
		return "Local installation requires Codex CLI 0.166.0 or newer for project hooks.";
}

/** Bind discovered clients to the selected checkout without changing shared client discovery. */
export function scopeInstallTargets(
	targets: readonly ClientTarget[],
	scope: InstallScope,
): ClientTarget[] {
	if (scope.kind === "global") return targets.map((target) => ({ ...target, scope }));
	return targets.map((target) => {
		const unavailableReason = localUnavailableReason(target);
		return {
			...target,
			scope,
			...(target.client === "codex" ? { path: join(scope.root, ".codex", "config.toml") } : {}),
			...(unavailableReason ? { unavailableReason } : {}),
		};
	});
}

function disabled(document: Document, value: unknown): boolean {
	const disabledNames = Array.isArray(document.disabledMcpServers)
		? document.disabledMcpServers
		: [];
	return (
		(object(value) && (value.enabled === false || value.disabled === true)) ||
		disabledNames.includes("pharaoh") ||
		disabledNames.includes("Pharaoh")
	);
}

/** Cursor docs historically used `Pharaoh`; the Marketplace plugin and installer use `pharaoh`. */
function pharaohServerKey(servers: Document): "pharaoh" | "Pharaoh" | undefined {
	if ("pharaoh" in servers) return "pharaoh";
	if ("Pharaoh" in servers) return "Pharaoh";
	return undefined;
}

/** A Cursor-style remote entry: only a URL string (optional type), nothing else. */
function remoteUrlEntry(value: unknown): value is { url: string } {
	if (!object(value) || typeof value.url !== "string" || !value.url) return false;
	return Object.keys(value).every(
		(key) => key === "url" || (key === "type" && (value.type === "http" || value.type === "sse")),
	);
}

function legacy(value: unknown): value is LaunchConfig {
	return (
		object(value) &&
		value.command === "npx" &&
		Array.isArray(value.args) &&
		value.args.length === 1 &&
		typeof value.args[0] === "string" &&
		/^@pharaoh-so\/mcp@\d+\.\d+\.\d+$/.test(value.args[0]) &&
		Object.keys(value).every(
			(key) =>
				key === "command" ||
				key === "args" ||
				(key === "type" && value.type === "stdio") ||
				// `claude mcp add` writes an empty env; an env with variables in it stays the person's.
				(key === "env" && object(value.env) && Object.keys(value.env).length === 0),
		)
	);
}

/** The runtimes folder and version of an exact-version entry: <root>/<x.y.z>/node_modules/@pharaoh-so/mcp/dist/index.js. */
function versionEntry(entry: string): { root: string; version: string } | undefined {
	const versionDir = dirname(dirname(dirname(dirname(dirname(entry)))));
	const version = basename(versionDir);
	const root = dirname(versionDir);
	return /^\d+\.\d+\.\d+$/.test(version) &&
		entry === join(root, version, "node_modules", PACKAGE_NAME, "dist", "index.js")
		? { root, version }
		: undefined;
}

/**
 * A registration that runs one of install's own exact-version runtimes from the runtimes
 * folder `launch` runs from, through Node, with `launch`'s server arguments and nothing
 * added. Only install writes into that folder, so the entry is install's even when its
 * receipt is missing (a check after `codex mcp add` failed, say). Left alone, it never
 * updates. Node may have moved since (another nvm version), but a wrapper stays the user's.
 */
function managedPin(value: unknown, launch: LaunchConfig): boolean {
	if (
		!persistentLaunch(value) ||
		Object.keys(value).some((key) => key !== "command" && key !== "args") ||
		basename(value.command) !== basename(launch.command)
	)
		return false;
	const actual = proxyLaunchOptions(value.args);
	const wanted = proxyLaunchOptions(launch.args);
	if (!actual || !wanted) return false;
	const target = launch.args[0];
	const root = basename(target) === LAUNCHER_NAME ? dirname(target) : versionEntry(target)?.root;
	return (
		root !== undefined &&
		versionEntry(value.args[0])?.root === root &&
		canonical(actual.baseArgs.slice(1)) === canonical(wanted.baseArgs.slice(1))
	);
}

/** Whether install may replace the current entry: none yet, its receipt, a consented legacy pin or a managed pin. */
function replaceable(
	current: unknown,
	receipt: Receipt | undefined,
	launch: LaunchConfig,
	options: { migrateLegacy?: boolean },
): boolean {
	return (
		current === undefined ||
		receipt !== undefined ||
		(options.migrateLegacy === true && legacy(current)) ||
		managedPin(current, launch)
	);
}

/**
 * Claude Desktop's process IDs (macOS); none when it's closed. An open Desktop writes the
 * settings it loaded at launch back over its config file, `mcpServers` included, so a
 * registration changed meanwhile reverts at its next save (seen in Desktop's "Config file
 * written" log minutes after each install). `-a`: install often runs in Desktop's own
 * terminal, and pgrep otherwise skips its ancestors.
 * @returns The IDs; none when it's closed; null when pgrep couldn't tell (it failed or timed out).
 */
function desktopPids(options: ClientInstallOptions): number[] | null {
	if (settings(options).platform !== "darwin") return [];
	try {
		return execute(options, "/usr/bin/pgrep", ["-a", "-x", "Claude"])
			.split("\n")
			.filter((line) => /^\d+$/.test(line.trim()))
			.map(Number);
	} catch (error) {
		// pgrep exits 1 when nothing matches: closed. Any other failure says nothing either way.
		return error instanceof CommandExit && error.status === 1 ? [] : null;
	}
}

function parse(target: ClientTarget, contents: string | null): Document {
	return target.client === "codex" ? toml(contents) : json(contents);
}

/** List only enabled plain NPX registrations eligible for explicit migration consent. */
export function legacyMigrations(
	targets: readonly ClientTarget[],
	_options: ClientInstallOptions = {},
): LegacyMigration[] {
	return targets.flatMap((target) => {
		// Cursor uses a remote URL; an NPX pin there stays custom (configureCursor never migrates it).
		if (target.client === "cursor" || target.ambiguousReason || target.unavailableReason) return [];
		try {
			const document = targetDocument(parse(target, snapshot(target.path).text), target);
			const value = entry(document, target.client);
			return !disabled(document, value) && legacy(value)
				? [
						{
							client: target.client,
							path: target.path,
							launch: { command: value.command, args: [...value.args] },
						},
					]
				: [];
		} catch {
			return [];
		}
	});
}

/** Read-only preflight before asking the device grant for enrollment tickets. */
export function freshRuntimeClients(
	targets: readonly ClientTarget[],
	options: ClientInstallOptions = {},
): Array<"claude-code" | "codex"> {
	const { platform } = settings(options);
	if (platform !== "darwin" && platform !== "linux") return [];
	const { data } = readProvenance(options);
	const records = Object.values(data.registrations);
	return (options.scope ? scopeInstallTargets(targets, options.scope) : targets).flatMap(
		(target) => {
			const { client } = target;
			if (client !== "claude-code" && client !== "codex") return [];
			if (target.unavailableReason || target.ambiguousReason) return [];
			try {
				const profile = parse(target, snapshot(target.path).text);
				const document = targetDocument(profile, target);
				const view = localClaude(target) ? claudeRegistration(target, profile, data) : undefined;
				if (view && (view.pending || view.blocked || claudeConflict(view))) return [];
				if (
					(view ? view.current : entry(document, client)) !== undefined ||
					disabled(document, undefined) ||
					records.some(
						(record) =>
							record?.client === client &&
							record.path === resolve(target.path) &&
							(record.scope?.kind === "local" ? record.scope.root : undefined) ===
								(target.scope?.kind === "local" ? target.scope.root : undefined),
					)
				)
					return [];
				if (
					client === "claude-code" &&
					target.scope?.kind !== "local" &&
					projectOverrides(document)
				)
					return [];
				return [client];
			} catch {
				// Unreadable or ambiguous local settings cannot authorize automatic enrollment.
				return [];
			}
		},
	);
}

function provenancePath(options: ClientInstallOptions): string {
	return join(settings(options).home, ".pharaoh", "client-installations.json");
}

function readProvenance(options: ClientInstallOptions): { before: Snapshot; data: Provenance } {
	const before = snapshot(provenancePath(options));
	if (before.text === null) return { before, data: { version: 1, registrations: {} } };
	const data: unknown = json(before.text);
	if (!object(data) || data.version !== 1 || !object(data.registrations))
		throw new Error("The private installation record is malformed.");
	return { before, data: data as unknown as Provenance };
}

/** Known checkout roots, retained so cleanup and overlap checks cover inactive registrations too. */
export function recordedLocalRoots(options: ClientInstallOptions = {}): string[] {
	const { data } = readProvenance(options);
	return [
		...new Set([
			...Object.values(data.pending ?? {}).map((pending) => pending.root),
			...Object.values(data.registrations).flatMap((receipt) =>
				receipt.scope?.kind === "local" ? [receipt.scope.root] : [],
			),
		]),
	];
}

function globalTarget(target: ClientTarget, options: ClientInstallOptions): ClientTarget {
	const { home, env } = settings(options);
	return {
		...target,
		scope: { kind: "global" },
		path:
			target.client === "codex"
				? join(configuredRoot(env.CODEX_HOME, join(home, ".codex")), "config.toml")
				: target.path,
	};
}

function localCleanupRecovery(
	target: ClientTarget & { scope: { kind: "local"; root: string } },
): string {
	if (gitWorktreeRoot(target.scope.root) === target.scope.root)
		return `npx @pharaoh-so/mcp@latest cleanup --client ${target.client} --scope local --path ${shellWord(target.scope.root)}`;
	const project =
		target.client === "claude-code" ? ` (project key ${JSON.stringify(target.scope.root)})` : "";
	return `The recorded checkout is missing or no longer a Git root: ${target.scope.root}. Remove only its Pharaoh registration from ${target.path}${project}, then retry Global setup.`;
}

/** Read-only overlap check; custom and owned activation both require explicit cleanup first. */
export function preflightInstallScope(
	targets: readonly ClientTarget[],
	options: ClientInstallOptions = {},
): ClientOutcome[] {
	const scope = options.scope ?? { kind: "global" };
	const data = readProvenance(options).data;
	return targets.flatMap((candidate) => {
		try {
			if (trackedProjectSettings(candidate))
				return [
					result(
						candidate,
						"ambiguous",
						"Local setup preserves tracked Codex configuration. Use Global or an untracked project config.",
					),
				];
			const global = globalTarget(candidate, options);
			if (scope.kind === "local") {
				const before = snapshot(global.path);
				const globalDocument = parse(global, before.text);
				const value = entry(globalDocument, global.client);
				if (value === undefined || disabled(globalDocument, value)) {
					if (candidate.client !== "claude-code") return [];
					const view = claudeRegistration(
						claudeTarget(candidate.path, scope.root),
						globalDocument,
						data,
						undefined,
						true,
					);
					const conflict = claudeConflict(view);
					return conflict ? [conflict] : [];
				}
				const managed = owned(global, value, data) !== undefined;
				return [
					result(
						candidate,
						"ambiguous",
						"Global Pharaoh activation is still enabled. Local setup made no changes.",
						managed
							? `npx @pharaoh-so/mcp@latest cleanup --client ${candidate.client} --scope global`
							: "Remove or disable the existing global Pharaoh registration, then retry Local setup.",
					),
				];
			}
			const localTargets = Object.values(data.registrations).flatMap((receipt) =>
				receipt.client === candidate.client && receipt.scope?.kind === "local"
					? [
							{
								client: receipt.client,
								path: receipt.path,
								scope: receipt.scope,
							} satisfies ClientTarget,
						]
					: [],
			);
			if (candidate.client === "claude-code") {
				let globalDocument: Document;
				try {
					globalDocument = parse(global, snapshot(global.path).text);
				} catch {
					// This client's guarded writer will report its malformed configuration
					// without changing it. Other Global clients can still be installed.
					return [];
				}
				if (object(globalDocument.projects))
					for (const root of Object.keys(globalDocument.projects))
						localTargets.push({ ...global, scope: { kind: "local", root } });
			}
			for (const local of localTargets) {
				const document = parse(local, snapshot(local.path).text);
				const selected = targetDocument(document, local);
				const value = entry(selected, local.client);
				if (value === undefined || disabled(selected, value)) continue;
				if (localClaude(local)) {
					const group = data.claude?.[claudeKey(local.path, local.scope.root)];
					if (group && discoveryMatches(group, value)) {
						const root = Object.keys(group.members).find((root) => root !== group.main);
						if (root)
							return [
								result(
									candidate,
									"ambiguous",
									"A Local Claude installation uses shared discovery.",
									localCleanupRecovery(claudeTarget(local.path, root)),
								),
							];
					}
				}
				const managed = owned(local, value, data) !== undefined;
				return [
					result(
						candidate,
						"ambiguous",
						"A Local Pharaoh installation would overlap this Global setup. No changes were made.",
						managed && local.scope?.kind === "local"
							? localCleanupRecovery({ ...local, scope: local.scope })
							: "Remove or disable the existing Local Pharaoh registration, then retry Global setup.",
					),
				];
			}
			return [];
		} catch {
			return [
				result(
					candidate,
					"ambiguous",
					"Existing activation could not be checked safely. Review the client configuration before changing scope.",
				),
			];
		}
	});
}

function receiptKey(target: ClientTarget, value: unknown): string {
	return createHash("sha256")
		.update(
			`${target.client}\0${resolve(target.path)}\0${JSON.stringify(value)}${target.scope?.kind === "local" ? `\0local\0${target.scope.root}` : ""}`,
		)
		.digest("hex");
}

function owned(target: ClientTarget, value: unknown, data: Provenance): Receipt | undefined {
	const receipt = data.registrations[receiptKey(target, value)];
	return receipt?.client === target.client &&
		receipt.path === resolve(target.path) &&
		(receipt.scope?.kind === "local" ? receipt.scope.root : undefined) ===
			(target.scope?.kind === "local" ? target.scope.root : undefined) &&
		receipt.entry === JSON.stringify(value)
		? receipt
		: undefined;
}

/** Replace a validated file only while its read version remains current. */
function atomicReplace(
	path: string,
	before: Snapshot,
	next: string,
	scope?: InstallScope,
	check?: () => void,
): void {
	if (Buffer.byteLength(next) > MAX_CONFIG_BYTES) throw new Error("Configuration is too large.");
	const parent = dirname(path);
	mkdirSync(parent, { recursive: true, mode: 0o700 });
	if (lstatSync(parent).isSymbolicLink() || !lstatSync(parent).isDirectory())
		throw new Error("The configuration directory is not a regular directory.");
	const temporary = join(parent, `.pharaoh-${randomUUID()}.tmp`);
	ensureLocalPrivatePaths(scope, [path, temporary]);
	try {
		const fd = openSync(
			temporary,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			writeFileSync(fd, next, "utf8");
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		check?.();
		if (!unchanged(path, before))
			throw new Error("The configuration changed during installation. Run install again.");
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

function remember(
	target: ClientTarget,
	value: unknown,
	options: ClientInstallOptions,
	block?: string,
): void {
	const { before, data } = readProvenance(options);
	const path = provenancePath(options);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	data.registrations[receiptKey(target, value)] = {
		client: target.client,
		path: resolve(target.path),
		entry: JSON.stringify(value),
		...(block ? { block } : {}),
		...(target.scope?.kind === "local" ? { scope: target.scope } : {}),
	};
	atomicReplace(path, before, `${JSON.stringify(data, null, "\t")}\n`);
}

/** Serialize changes to the shared record and to a Claude profile shared by different homes. */
function withClientLocks<T>(
	target: ClientTarget,
	options: ClientInstallOptions,
	work: () => T,
	wait = 2_000,
): T {
	const directories = [dirname(provenancePath(options))];
	if (target.client === "claude-code") directories.push(join(dirname(target.path), ".pharaoh"));
	const roots = [
		...new Set(
			directories.map((directory) => {
				mkdirSync(directory, { recursive: true, mode: 0o700 });
				if (!lstatSync(directory).isDirectory()) throw new Error("Invalid installation directory.");
				return realpathSync(directory);
			}),
		),
	].sort();
	const until = performance.now() + wait;
	function lock(index: number): T {
		if (index === roots.length) return work();
		for (;;) {
			const result = withActivateLockSync(roots[index], () => lock(index + 1));
			if (result.held) return result.value;
			if (performance.now() >= until)
				throw new Error("Another installation is in progress. Retry shortly.");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		}
	}
	return lock(0);
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function claudeKey(path: string, main: string) {
	return digest([resolve(path), main]);
}

function claudeTarget(path: string, root: string): LocalClaude {
	return { client: "claude-code", path, scope: { kind: "local", root } };
}

function claudeProfile(options: ClientInstallOptions) {
	const { home, env } = settings(options);
	return join(configuredRoot(env.CLAUDE_CONFIG_DIR, home), ".claude.json");
}

function scopedClaudeLaunch(value: unknown, root: string): value is LaunchConfig {
	if (
		!persistentLaunch(value) ||
		Object.keys(value).some((key) => key !== "args" && key !== "command")
	)
		return false;
	const parsed = proxyLaunchOptions(value.args);
	return (
		!!parsed &&
		(!parsed.client || parsed.client === "claude-code") &&
		canonical(parsed.baseArgs) ===
			canonical([
				value.args[0],
				...parsed.serverArgv,
				"--install-scope",
				"local",
				"--install-root",
				root,
			])
	);
}

function memberLaunch(group: ClaudeGroup, root: string, id: string, data: Provenance) {
	const member = group.members[root];
	if (!member || member.id !== id) return;
	const receipt = data.registrations[member.key];
	if (receipt?.checkoutId !== id) return;
	const value: unknown = JSON.parse(receipt.entry);
	const target = claudeTarget(group.path, root);
	if (scopedClaudeLaunch(value, root) && owned(target, value, data) === receipt) return value;
}

function discoveryMatches(group: ClaudeGroup | undefined, value: unknown): boolean {
	return !!group?.dispatch && JSON.stringify(group.dispatch) === JSON.stringify(value);
}

/** Only the affected Pharaoh entries and their disable choices belong to the transaction. */
function claudeEntries(
	document: Document,
	pending: Pick<PendingClaude, "root" | "group" | "receipts">,
) {
	const { group, root, receipts } = pending;
	const roots = new Set([group.main, root, ...Object.keys(receipts)]);
	const state = (project: Document) => {
		const value = entry(project, "claude-code");
		return [JSON.stringify(value), disabled(project, value)];
	};
	return digest([
		state(document),
		...Array.from(roots, (path) => [
			path,
			state(targetDocument(document, claudeTarget(group.path, path))),
		]),
	]);
}

function publishClaude(data: Provenance, key: string, pending: PendingClaude) {
	data.claude ??= {};
	data.claude[key] = pending.group;
	for (const [root, receipt] of Object.entries(pending.receipts))
		data.registrations[pending.group.members[root].key] = receipt;
}

function verifyMember(group: ClaudeGroup, root: string) {
	const checkout = installCheckout(root);
	if (
		checkout.root !== root ||
		checkout.id !== group.members[root]?.id ||
		checkout.main !== group.main ||
		checkout.mainId !== group.mainId
	)
		throw new Error("The original Claude checkout is unavailable.");
}

function retryClaude(
	data: Provenance,
	key: string,
	pending: PendingClaude,
	document: Document,
	checkout: InstallCheckout,
) {
	const { group, root, id } = pending;
	if (
		group.mainId !== checkout.mainId ||
		group.main !== checkout.main ||
		claudeKey(group.path, group.main) !== key ||
		(root === checkout.root && id !== checkout.id)
	)
		throw new Error("The interrupted Claude installation belongs to a different checkout.");
	const current = claudeEntries(document, pending);
	if (current === pending.after) {
		for (const [path, receipt] of Object.entries(pending.receipts)) {
			const member = group.members[path];
			const target = claudeTarget(group.path, path);
			if (
				!member ||
				member.id !== receipt.checkoutId ||
				(path === checkout.root && member.id !== checkout.id) ||
				member.key !== receiptKey(target, JSON.parse(receipt.entry)) ||
				(path === group.main && group.dispatch
					? !discoveryMatches(group, targetEntry(document, target))
					: receipt.entry !== JSON.stringify(targetEntry(document, target)))
			)
				throw new Error("The staged Claude registration could not be verified.");
			if (path !== checkout.root) verifyMember(group, path);
		}
		if (
			!group.dispatch &&
			group.members[group.main] &&
			group.main !== checkout.root &&
			targetEntry(document, claudeTarget(group.path, group.main)) !== undefined
		)
			verifyMember(group, group.main);
		publishClaude(data, key, pending);
		return true;
	} else if (current !== pending.before) {
		throw new Error("Claude settings changed during an interrupted installation.");
	} else if (root !== checkout.root && !pending.receipts[root]) {
		throw new Error("Retry the interrupted Claude setup or cleanup in its original checkout.");
	}
	return false;
}

/** Read the two project keys together. Only an explicit retry can see staged ownership. */
function claudeRegistration(
	target: LocalClaude,
	document: Document,
	data: Provenance,
	checkout: InstallCheckout = installCheckout(target.scope.root),
	retry = false,
) {
	const { root, main, id, mainId } = checkout;
	if (root !== target.scope.root)
		throw new Error("Local setup requires the canonical checkout root.");
	const key = claudeKey(target.path, main);
	const pending = data.pending?.[key];
	const resumed = pending && retry && retryClaude(data, key, pending, document, checkout);
	const group = data.claude?.[key];
	if (
		group &&
		(group.path !== resolve(target.path) || group.main !== main || !object(group.members))
	)
		throw new Error("Invalid Claude installation record.");
	const mainTarget = claudeTarget(target.path, main);
	const project = targetDocument(document, target);
	const primary = targetDocument(document, mainTarget);
	const discovery = entry(primary, "claude-code");
	const shared = discoveryMatches(group, discovery);
	const linked = root !== main;
	const mainLaunch = group?.mainId === mainId ? memberLaunch(group, main, mainId, data) : undefined;
	const current = shared && !linked ? mainLaunch : entry(project, "claude-code");
	const receipt = owned(target, current, data);
	const mainDisabled = disabled(primary, discovery);
	const blocked = mainDisabled || disabled(project, current);
	const global = entry(document, "claude-code");
	const overlap = (linked || shared) && global !== undefined && !disabled(document, global);
	const member = group?.members[root];
	const selected =
		!!receipt &&
		(!group
			? receipt.checkoutId === undefined && !linked && scopedClaudeLaunch(current, root)
			: group.mainId === mainId &&
				receipt.checkoutId === id &&
				member?.id === id &&
				member.key === receiptKey(target, current) &&
				(group.dispatch ? shared : !linked));
	return {
		target,
		checkout,
		key,
		group,
		mainTarget,
		mainLaunch,
		discovery,
		shared,
		linked,
		current,
		receipt,
		mainDisabled,
		blocked,
		overlap,
		pending,
		resumed,
		active: selected && !blocked && !overlap && pending?.root !== root && !pending?.receipts[root],
	};
}

type ClaudeRegistration = ReturnType<typeof claudeRegistration>;

function claudeConflict(view: ClaudeRegistration) {
	const { target, linked, mainDisabled, discovery, group, shared, mainLaunch, checkout, overlap } =
		view;
	if (overlap) return result(target, "ambiguous", "Global Pharaoh activation is still enabled.");
	if (linked && mainDisabled)
		return result(
			target,
			"preserved-disabled",
			"Pharaoh is disabled in the main Claude project. Linked checkouts inherit that choice.",
		);
	if (shared && group?.mainId !== checkout.mainId)
		return result(
			target,
			"ambiguous",
			"The main checkout has changed. Review its Claude registration before setup.",
		);
	if (!linked || shared || discovery === undefined) return;
	if (mainLaunch && !group?.dispatch && JSON.stringify(discovery) === JSON.stringify(mainLaunch))
		return;
	return result(
		target,
		"ambiguous",
		"The main Claude registration cannot be verified. No settings changed.",
		`Review the main registration and run npx @pharaoh-so/mcp@latest install --scope local --path ${shellWord(checkout.main)} before retrying.`,
	);
}

function putProject(document: Document, target: LocalClaude, value?: LaunchConfig) {
	const project = targetDocument(document, target, !!value);
	const servers = entries(project, "claude-code");
	if (value) {
		servers.pharaoh = value;
		project.mcpServers = servers;
	} else delete servers.pharaoh;
}

function settingsText(data: unknown) {
	return `${JSON.stringify(data, null, "\t")}\n`;
}

function saveProvenance(
	options: ClientInstallOptions,
	before: Snapshot,
	data: Provenance,
	check?: () => void,
) {
	const path = provenancePath(options);
	const text = settingsText(data);
	atomicReplace(path, before, text, undefined, check);
	const saved = snapshot(path);
	if (saved.text !== text) throw new Error("The installation record changed during setup.");
	return saved;
}

function finishClaude(
	options: ClientInstallOptions,
	before: Snapshot,
	data: Provenance,
	key: string,
	pending: PendingClaude,
	check?: () => void,
) {
	if (claudeEntries(json(snapshot(pending.group.path).text), pending) !== pending.after)
		throw new Error("Claude settings changed during installation.");
	delete data.pending?.[key];
	publishClaude(data, key, pending);
	return saveProvenance(options, before, data, check);
}

/** Publish only after read-back. Keep exact entry fingerprints for recovery across unrelated edits. */
function commitClaude(
	view: ClaudeRegistration,
	options: ClientInstallOptions,
	record: ReturnType<typeof readProvenance>,
	before: Snapshot,
	document: Document,
	group: ClaudeGroup,
	updates = new Map<string, LaunchConfig>(),
	repair?: RepairGuard,
) {
	const {
		key,
		checkout: { root, id },
		target,
	} = view;
	const { data } = record;
	// Finish the entire interrupted write before staging any new changes, even
	// when this retry concerns just one member of a migrated group.
	if (view.resumed && view.pending) {
		record.before = finishClaude(options, record.before, data, key, view.pending);
		if (
			view.pending.root === root &&
			view.pending.receipts[root]?.entry === JSON.stringify(updates.get(root))
		)
			return;
	}
	const receipts: Record<string, Receipt> = {};
	for (const [path, launch] of updates) {
		const member = claudeTarget(group.path, path);
		const checkoutId = path === root ? id : group.members[path].id;
		group.members[path] = { id: checkoutId, key: receiptKey(member, launch) };
		receipts[path] = {
			client: member.client,
			path: group.path,
			scope: member.scope,
			checkoutId,
			entry: JSON.stringify(launch),
		};
	}
	const revokedKey = updates.size
		? undefined
		: (view.group?.members[root]?.key ??
			(view.pending?.root === root ? view.pending.revokedKey : undefined));
	const change = { root, id, group, receipts, revokedKey };
	const pending = {
		...change,
		recovery: repair?.revision,
		before: claudeEntries(json(before.text), change),
		after: claudeEntries(document, change),
	};
	data.pending ??= {};
	data.pending[key] = pending;
	// A pending record cannot authorize a launch. Revoke even if the config write fails.
	if (!updates.size && data.claude?.[key]) delete data.claude[key].members[root];
	const staged = saveProvenance(options, record.before, data, repair?.check);
	if (pending.before !== pending.after)
		atomicReplace(
			target.path,
			before,
			settingsText(document),
			undefined,
			repair &&
				(() => {
					repair.check();
					requireRecovery(unchanged(provenancePath(options), staged));
				}),
		);
	finishClaude(options, staged, data, key, pending, repair?.check);
}

function newGroup(view: ClaudeRegistration): ClaudeGroup {
	const {
		target,
		checkout: { main, mainId },
	} = view;
	if (view.group?.mainId === mainId && (!view.group.dispatch || view.shared))
		return structuredClone(view.group);
	return {
		path: resolve(target.path),
		main,
		mainId,
		members: {},
		converted: view.group?.converted,
	};
}

/** Only explicit setup can move a shared launch. Retain each member's own server,
 * scope and feed arguments, including the displaced ordinary main command. */
function migrateClaudeRuntime(
	group: ClaudeGroup,
	previous: LaunchConfig,
	launch: LaunchConfig,
	document: Document,
	data: Provenance,
	home: string,
	updates: Map<string, LaunchConfig>,
) {
	const managed = join(realpathSync(home), ".pharaoh", "runtimes", "mcp");
	for (const entry of [previous.args[0], launch.args[0]])
		if (entry !== join(managed, LAUNCHER_NAME) && versionEntry(entry)?.root !== managed)
			throw new Error("Cannot verify the shared Claude runtime.");
	if (realpathSync(launch.command) !== realpathSync(process.execPath))
		throw new Error("Cannot verify the installed Node executable.");
	for (const [root, member] of Object.entries(group.members)) {
		const current = memberLaunch(group, root, member.id, data);
		const target = claudeTarget(group.path, root);
		const project = targetDocument(document, target);
		const value = entry(project, "claude-code");
		if (
			!current ||
			current.command !== previous.command ||
			current.args[0] !== previous.args[0] ||
			disabled(project, value) ||
			JSON.stringify(value) !==
				JSON.stringify(root === group.main && group.dispatch ? group.dispatch : current)
		)
			throw new Error("Cannot verify every Claude registration for the runtime change.");
		verifyMember(group, root);
		if (updates.has(root)) continue;
		const migrated = { command: launch.command, args: [launch.args[0], ...current.args.slice(1)] };
		updates.set(root, migrated);
		if (root !== group.main) putProject(document, target, migrated);
	}
	delete group.dispatch;
}

function configureClaude(
	target: LocalClaude,
	launch: LaunchConfig,
	options: ClientInstallOptions & { migrateLegacy?: boolean },
	repair?: RepairGuard,
) {
	const before = snapshot(target.path);
	const document = json(before.text);
	const record = readProvenance(options);
	const checkout = installCheckout(target.scope.root, repair ? performance.now() + 750 : undefined);
	const view = claudeRegistration(target, document, record.data, checkout, !repair);
	const {
		current,
		receipt,
		checkout: { root, main },
		linked,
		mainTarget,
	} = view;
	const conflict = claudeConflict(view);
	if (conflict) return conflict;
	if (view.blocked)
		return result(target, "preserved-disabled", "The disabled registration was kept.");
	if (!replaceable(current, receipt, launch, options) && !adoptableLocal(target, current, launch))
		return result(
			target,
			"preserved-custom",
			"The existing registration was kept.",
			legacy(current) ? RECOVERY : undefined,
		);
	const group = newGroup(view);
	const updates = new Map([[root, launch]]);
	if (linked || group.dispatch) {
		if (!scopedClaudeLaunch(launch, root)) throw new Error("Invalid scoped Claude launch.");
		if (!group.dispatch && view.discovery === undefined) delete group.members[main];
		const previous = group.dispatch ?? (group.members[main] && view.mainLaunch);
		if (previous && (previous.command !== launch.command || previous.args[0] !== launch.args[0])) {
			if (repair) return result(target, "unavailable");
			migrateClaudeRuntime(
				group,
				previous,
				launch,
				document,
				record.data,
				settings(options).home,
				updates,
			);
		}
		if (!group.dispatch) {
			group.dispatch = {
				command: launch.command,
				args: [launch.args[0], CLAUDE_DISPATCH, CLAUDE_GENERATION, randomUUID()],
			};
		}
		if (linked) {
			group.converted ??= {};
			group.converted[root] = true;
		}
		if (!sameRunningRuntime(group.dispatch, launch))
			throw new Error("Claude worktrees need the same installed Node and launcher.");
		putProject(document, mainTarget, group.dispatch);
	}
	if (linked || !group.dispatch) putProject(document, target, launch);
	const same = JSON.stringify(current) === JSON.stringify(launch);
	if (!same || !view.active || !view.group || view.pending)
		commitClaude(view, options, record, before, document, group, updates, repair);
	return result(
		target,
		same && view.active ? "already-configured" : "configured",
		undefined,
		undefined,
		current === undefined,
	);
}

/** The launcher selects a release for both hooks and the proxy. Repair requires its signed evidence. */
export function verifiedRepairLauncher(home: string, entry: string) {
	const launcher = launcherInfo();
	if (!launcher) return;
	const root = join(realpathSync(home), ".pharaoh", "runtimes", "mcp");
	if (launcher.root !== root || launcher.path !== join(root, LAUNCHER_NAME)) return;
	const selected = selectVersion(root, { log: false });
	if (
		selected?.entry === entry &&
		selected.version === launcher.version &&
		realpathSync(entry) === entry &&
		realpathSync(launcher.path) === launcher.path &&
		lstatSync(launcher.path).isFile() &&
		stagedReleaseVerified(root, selected.version)
	)
		return launcher;
}

function currentFeed(launch: LaunchConfig, home: string) {
	const parsed = proxyLaunchOptions(launch.args);
	return (
		!!parsed &&
		(!parsed.client ||
			(parsed.client === "claude-code" &&
				readFeedRegistration({ home, client: "claude-code" }) === parsed.registration))
	);
}

function requireRecovery(valid: unknown): asserts valid {
	if (!valid) throw new Error("Claude recovery evidence changed.");
}

const cohortName = /^[a-f0-9]{64}$/;
function privateNames(path: string, limit = 1024) {
	if (!privateFeedPath(path, true, true)) return [];
	const dir = opendirSync(path);
	const names: string[] = [];
	try {
		for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
			requireRecovery(names.length < limit);
			names.push(entry.name);
		}
		return names.sort();
	} finally {
		dir.closeSync();
	}
}

// readScopeRevision in .124 persists this state before a proof or a root exists. Versions
// with the retired preview notices also wrote their empty fields.
function revisionOnly(state: Document) {
	const lists = ["events", "recipients", "observations", "receipts"];
	const retiredLists = ["previewEvents", "hostedWatches"];
	const required = [
		"version",
		"cohort",
		"revision",
		"updatedAt",
		"sequence",
		"eviction",
		"producer",
		...lists,
	];
	const known = new Set([...required, "previewEviction", ...retiredLists]);
	return (
		Object.keys(state).every((key) => known.has(key)) &&
		required.every((key) => Object.hasOwn(state, key)) &&
		state.version === 1 &&
		typeof state.revision === "string" &&
		/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(state.revision) &&
		Number.isSafeInteger(state.updatedAt) &&
		Number(state.updatedAt) > 0 &&
		state.sequence === 0 &&
		state.eviction === 0 &&
		(state.previewEviction ?? 0) === 0 &&
		object(state.producer) &&
		!Object.keys(state.producer).length &&
		lists.every((key) => Array.isArray(state[key]) && !state[key].length) &&
		retiredLists.every((key) => {
			const list = state[key] ?? [];
			return Array.isArray(list) && !list.length;
		})
	);
}

type RecoveryScope = Parameters<typeof deriveFeedCohortKey>[0];

/** A Codex proof can coexist with Claude's, but only its own installed launch
 * identifies it. The feed hashes the literal --server arguments, including a slash. */
function codexRecoveryCohorts(home: string, scope: RecoveryScope, data: Provenance) {
	const keys = new Set<string>();
	const registration = readFeedRegistration({ home, client: "codex" });
	if (!registration) return keys;
	const root = scope.checkout;
	const targets: ClientTarget[] = [
		{ client: "codex", path: join(root, ".codex", "config.toml"), scope: { kind: "local", root } },
	];
	const profile = process.env.CODEX_HOME || join(home, ".codex");
	if (isAbsolute(profile))
		targets.push({
			client: "codex",
			path: join(profile, "config.toml"),
			scope: { kind: "global" },
		});
	for (const target of targets) {
		try {
			if (!lstatSync(dirname(target.path), { throwIfNoEntry: false })?.isDirectory()) continue;
			const document = toml(snapshot(target.path).text);
			const launch = entry(document, "codex");
			if (!persistentLaunch(launch) || disabled(document, launch) || !owned(target, launch, data))
				continue;
			const parsed = proxyLaunchOptions(launch.args);
			if (parsed?.client !== "codex" || parsed.registration !== registration) continue;
			const server = parsed.serverArgv[1] ?? DEFAULT_SERVER;
			const local =
				target.scope?.kind === "local" ? ["--install-scope", "local", "--install-root", root] : [];
			if (
				feedServerOrigin(server) !== feedServerOrigin(scope.server) ||
				canonical(parsed.baseArgs) !== canonical([launch.args[0], ...parsed.serverArgv, ...local])
			)
				continue;
			const key = deriveFeedCohortKey({
				...scope,
				client: "codex",
				registration,
				server,
				serverArgv: parsed.serverArgv,
			});
			if (key) keys.add(key);
		} catch {
			// An unreadable installation cannot explain any proof for this checkout.
		}
	}
	return keys;
}

/** The active proof reader deliberately hides expired and retired generations.
 * Recovery also needs their negative evidence before trusting a path-only receipt. */
function recoveryHistory(home: string, dir: string, scope: RecoveryScope, data: Provenance) {
	const current = deriveFeedCohortKey(scope);
	const identity = feedCheckoutIdentity(scope.checkout);
	requireRecovery(current && identity);
	const siblings = codexRecoveryCohorts(home, scope, data);
	const relevant = new Set([current]);
	const history = new Map<string, boolean>();
	const evidence: unknown[] = [identity];
	let budget = 8 * 1024 * 1024,
		remaining = 4096;
	function read(path: string, limit = 4096) {
		const stat = privateFeedPath(path);
		budget -= stat.size;
		requireRecovery(--remaining >= 0 && budget >= 0 && stat.nlink === 1);
		const value = readFeedJSON(path, limit);
		requireRecovery(object(value) && value.version === 1);
		return value;
	}
	function attribute(cohort: string, value: unknown) {
		requireRecovery(
			object(value) &&
				typeof value.checkout === "string" &&
				isAbsolute(value.checkout) &&
				typeof value.signIn === "string" &&
				typeof value.checkoutIdentity === "string" &&
				cohortName.test(value.checkoutIdentity),
		);
		// A second adapter may share the checkout, never the authority to repair Claude.
		if (siblings.has(cohort)) {
			requireRecovery(
				value.checkout === scope.checkout &&
					value.signIn === scope.signIn &&
					value.checkoutIdentity === identity,
			);
			history.set(cohort, false);
			return false;
		}
		const expected = deriveFeedCohortKey({ ...scope, signIn: value.signIn });
		const here = value.checkout === scope.checkout;
		requireRecovery(expected && (cohort === expected) === here && (here || cohort !== current));
		requireRecovery(!history.has(cohort) || history.get(cohort) === here);
		history.set(cohort, here);
		if (here) {
			requireRecovery(value.checkoutIdentity === identity);
			relevant.add(cohort);
			evidence.push(value);
		}
		return here;
	}
	let proofIdentity: string | undefined;
	const proofs = join(dir, "proofs"),
		roots = join(dir, "roots"),
		states = join(dir, "state");
	for (const name of privateNames(proofs)) {
		const cohort = name.slice(0, -5);
		requireRecovery(cohortName.test(cohort) && name.endsWith(".json"));
		if (!attribute(cohort, read(join(proofs, name)))) continue;
		const proof = createFeedStore({ home }).readAccessProof({ cohort });
		requireRecovery(
			cohort === current &&
				proof?.checkout === scope.checkout &&
				proof.issuer === feedServerOrigin(scope.server),
		);
		proofIdentity = feedProofIdentity(proof);
	}
	for (const cohort of privateNames(roots)) {
		requireRecovery(cohortName.test(cohort));
		for (const name of privateNames(join(roots, cohort), 64)) {
			const root = read(join(roots, cohort, name));
			requireRecovery(
				root.cohort === cohort &&
					typeof root.rootId === "string" &&
					name === feedHash(root.rootId) + ".json",
			);
			attribute(cohort, root);
		}
	}
	for (const name of privateNames(states, 2048)) {
		const cohort = name.slice(0, -5);
		if (name.endsWith(".lock") && cohortName.test(cohort)) continue;
		requireRecovery(name.endsWith(".json") && cohortName.test(cohort));
		const state = read(join(states, name), 262144);
		requireRecovery(state.cohort === cohort);
		if (state.dormantHostedProof !== undefined)
			requireRecovery(!attribute(cohort, state.dormantHostedProof));
		if (history.get(cohort) === false) continue;
		if (cohort !== current || !proofIdentity) requireRecovery(revisionOnly(state));
		else requireRecovery(state.proofIdentity && !state.dormantHostedProof);
		relevant.add(cohort);
		evidence.push(state);
	}
	requireRecovery(relevant.size <= 64);
	const authority = (proof?: string) => digest([current, identity, proof]);
	return {
		automatic: !!proofIdentity,
		authority: authority(proofIdentity),
		pathOnly: authority(),
		cohorts: [...relevant].sort(),
		evidence: digest(evidence),
	};
}

function assessRecovery(root: string, running?: LaunchConfig) {
	const home = homedir(),
		path = claudeProfile({});
	const target = claudeTarget(path, root);
	const document = json(snapshot(path).text);
	const launch = targetEntry(document, target);
	requireRecovery(scopedClaudeLaunch(launch, root) && currentFeed(launch, home));
	const record = readProvenance({});
	const receipt = owned(target, launch, record.data);
	requireRecovery(receipt && receipt.checkoutId === undefined);
	const parsed = proxyLaunchOptions(launch.args);
	const launcher = join(realpathSync(home), ".pharaoh", "runtimes", "mcp", LAUNCHER_NAME);
	requireRecovery(
		parsed?.registration &&
			launch.args[0] === launcher &&
			sameRunningRuntime(launch, running ?? { command: process.execPath, args: [launcher] }) &&
			(!running || sameLocalLaunch(launch, running, "claude-code")),
	);
	const view = claudeRegistration(target, document, record.data);
	const { pending, checkout, group } = view;
	requireRecovery(
		view.linked &&
			!view.blocked &&
			!view.overlap &&
			!group?.members[root] &&
			(!group?.converted || view.shared) &&
			(!group || (group.mainId === checkout.mainId && (!group.dispatch || view.shared))) &&
			!Object.values(record.data.claude ?? {}).some(
				(g) => g.path === path && (g.main === root || g.converted?.[root]),
			),
	);
	let replaced = false;
	if (pending) {
		requireRecovery(
			pending.recovery &&
				pending.id === checkout.id &&
				pending.root === root &&
				pending.group.mainId === checkout.mainId &&
				pending.receipts[root]?.entry === receipt.entry &&
				Object.keys(pending.receipts).length === 1,
		);
		const fingerprint = claudeEntries(document, pending);
		replaced = fingerprint === pending.after;
		requireRecovery(
			replaced ? discoveryMatches(pending.group, view.discovery) : fingerprint === pending.before,
		);
	}
	requireRecovery(replaced || !claudeConflict(view));
	const credentials = join(home, ".pharaoh", "credentials.json");
	const signIn = readFeedSignIn(credentials);
	const server = parsed.serverArgv[1] ?? DEFAULT_SERVER;
	requireRecovery(signIn && signIn.server === feedServerOrigin(server));
	const saved = readCredentials(credentials);
	requireRecovery(saved && new URL(saved.sse_url).origin === signIn.server);
	const history = recoveryHistory(
		home,
		signIn.root,
		{
			client: "claude-code",
			registration: parsed.registration,
			server,
			serverArgv: parsed.serverArgv,
			signIn: signIn.generation,
			checkout: root,
		},
		record.data,
	);
	const key = digest([checkout, path, signIn.generation, receipt]);
	// Persist only stable authority across attempts. Within an attempt every write
	// still requires the same full snapshot under the current set of cohort locks.
	const stamp = (evidence: string) => digest([key, group, evidence]);
	const authority = stamp(history.authority);
	// A confirmed path-only repair can gain its first proof between attempts.
	// A proof-backed repair must still match the identity it started with.
	if (pending && pending.recovery !== authority)
		requireRecovery(
			history.automatic &&
				pending.recovery === stamp(history.pathOnly) &&
				decision({ dir: signIn.root, key }) === "accepted",
		);
	const revision = digest([key, group, history]);
	return {
		target,
		record,
		view,
		document,
		launch,
		credentials,
		dir: signIn.root,
		history,
		key,
		authority,
		revision,
		replaced,
		server: parsed.serverArgv[1],
	};
}

type Recovery = { dir: string; key: string };
type Confirm = (root: string) => Promise<boolean | null | undefined>;

// Serialize the claim, never the human interaction. A process that exits without
// answering leaves no decision and a dead owner can be reclaimed on retry.
function decision({ dir, key }: Recovery, action?: "claim" | "accept" | "decline" | "release") {
	const name = `claude-recovery-${key}.json`;
	const path = join(dir, name);
	const inspect = () => {
		const saved = privateFeedPath(path, false, true) ? readFeedJSON(path, 1024) : undefined;
		if (saved === undefined) return "open";
		requireRecovery(object(saved));
		if (saved.answer === true) return "accepted";
		if (saved.answer === false) return "declined";
		requireRecovery(
			typeof saved.pid === "number" && Number.isSafeInteger(saved.pid) && saved.pid > 0,
		);
		if (saved.pid === process.pid) return "owned";
		try {
			process.kill(saved.pid, 0);
			return "busy";
		} catch (error) {
			requireRecovery((error as NodeJS.ErrnoException).code === "ESRCH");
			return "open";
		}
	};
	if (!action) return inspect();
	return retryFeedLock(
		dir,
		() => {
			const status = inspect();
			if (action === "claim") {
				if (status !== "open") return status;
				writeFeedJSON(dir, name, { pid: process.pid });
				return "claimed";
			}
			requireRecovery(status === "owned");
			if (action === "release") removeFeedFile(path);
			else writeFeedJSON(dir, name, { answer: action === "accept" });
			return action === "accept" ? "accepted" : "declined";
		},
		`${name}.lock`,
		Date.now,
		() => false,
	);
}

/** Only an explicit retry may finish profile setup for an already restored registration. */
function restoredClaude(root: string) {
	const home = homedir();
	const target = claudeTarget(claudeProfile({}), root);
	const { data } = readProvenance({});
	const view = claudeRegistration(target, json(snapshot(target.path).text), data);
	const launch = view.current;
	if (
		!view.active ||
		!view.linked ||
		!view.shared ||
		view.pending ||
		!scopedClaudeLaunch(launch, root)
	)
		return;
	const parsed = proxyLaunchOptions(launch.args);
	const launcher = join(realpathSync(home), ".pharaoh", "runtimes", "mcp", LAUNCHER_NAME);
	if (
		!parsed?.registration ||
		!currentFeed(launch, home) ||
		!sameRunningRuntime(launch, { command: process.execPath, args: [launcher] })
	)
		return;
	const credentials = join(home, ".pharaoh", "credentials.json");
	const saved = readCredentials(credentials);
	const server = parsed.serverArgv[1];
	const signIn = readFeedSignIn(credentials);
	if (
		!signIn ||
		!saved ||
		signIn.server !== feedServerOrigin(server ?? DEFAULT_SERVER) ||
		new URL(saved.sse_url).origin !== signIn.server
	)
		return;
	return { launch, server };
}

async function finishClaudeProfile(entry: string, root: string) {
	let release: (() => void) | undefined;
	try {
		release = await acquireCredentialsLock(join(homedir(), ".pharaoh", "credentials.json"));
		const target = claudeTarget(claudeProfile({}), root);
		return withClientLocks(
			target,
			{},
			() => {
				const active = restoredClaude(root);
				const launcher = verifiedRepairLauncher(homedir(), entry);
				if (
					!active ||
					!launcher ||
					launcher.path !== active.launch.args[0] ||
					readPointer(launcher.root, "current.json")?.version !== launcher.version
				)
					return false;
				return reconcileClaudeLinks(launcher.path, {
					scope: target.scope,
					node: active.launch.command,
					viaLauncher: true,
					server: active.server,
				});
			},
			250,
		);
	} catch {
		return "failed" as const;
	} finally {
		release?.();
	}
}

/** Read-only eligibility check for the interactive updater. */
export function claudeRecoveryRoot(cwd: string, retry = false) {
	try {
		const { root } = installCheckout(cwd);
		if (retry && restoredClaude(root)) return root;
		const candidate = assessRecovery(root);
		const status = decision(candidate);
		if (status === "accepted" || status === "open") return root;
	} catch {
		// No instruction for ambiguous, unowned or already converted launches.
	}
}

async function repairDiscovery(
	entry: string,
	root: string,
	running?: LaunchConfig,
	confirm?: Confirm,
) {
	try {
		if (confirm && restoredClaude(root)) return await finishClaudeProfile(entry, root);
		const initial = assessRecovery(root, running);
		const { target, dir, history, revision, credentials } = initial;
		const verify = () => {
			const launcher = verifiedRepairLauncher(homedir(), entry);
			requireRecovery(
				launcher &&
					launcher.path === initial.launch.args[0] &&
					readPointer(launcher.root, "current.json")?.version === launcher.version,
			);
		};
		verify();
		let status = decision(initial);
		if (status === "open" && !history.automatic && confirm) {
			status = decision(initial, "claim");
			if (status === "claimed") {
				let answer: boolean | null | undefined;
				try {
					answer = await confirm(root);
				} finally {
					status = decision(initial, answer == null ? "release" : answer ? "accept" : "decline");
				}
			}
		}
		if (status !== "accepted" && !(status === "open" && history.automatic)) return false;
		// Credentials, installation, feed registry, then sorted cohort locks.
		const release = await acquireCredentialsLock(credentials);
		let committed = false;
		try {
			const state = ensureFeedDirectory(join(dir, "state"));
			const check = () => {
				verify();
				const next = assessRecovery(root, running);
				requireRecovery(decision(initial) === status && next.revision === revision);
				return next;
			};
			const commit = () => {
				const { view, record, document, replaced, launch } = check();
				if (replaced && view.pending) {
					requireRecovery(
						retryClaude(record.data, view.key, view.pending, document, view.checkout),
					);
					finishClaude({}, record.before, record.data, view.key, view.pending, check);
					return true;
				}
				return (
					configureClaude(target, launch, {}, { revision: initial.authority, check }).status ===
					"configured"
				);
			};
			const deadline = performance.now() + 250;
			const late = () => performance.now() >= deadline;
			const lock = (index: number): boolean | null =>
				index === history.cohorts.length
					? commit()
					: retryFeedLock(
							state,
							() => lock(index + 1),
							`${history.cohorts[index]}.lock`,
							Date.now,
							late,
						);
			committed =
				withClientLocks(
					target,
					{},
					() => retryFeedLock(dir, () => lock(0), "registry.lock", Date.now, late),
					250,
				) === true;
		} finally {
			release();
		}
		if (!committed) return false;
		return await finishClaudeProfile(entry, root);
	} catch {
		return false;
	}
}

/** Native SessionStart may use live proof but can never claim an interactive prompt. */
export async function repairClaudeDiscovery(
	entry: string,
	scope: InstallScope | undefined,
	running: LaunchConfig,
) {
	if (scope?.kind === "local") await repairDiscovery(entry, scope.root, running);
}

/** Called only by the signed launcher's terminal dispatch. */
export function recoverClaudeDiscovery(entry: string, root: string, confirm: Confirm) {
	return repairDiscovery(entry, root, undefined, confirm);
}

/** Resolve only the invoking Claude checkout, before starting any proxy services. */
export function resolveClaudeDispatch(
	args: string[],
	entry: string,
	cwd = process.cwd(),
	options: ClientInstallOptions = {},
): string[] | undefined {
	if (
		args.length !== 3 ||
		args[0] !== CLAUDE_DISPATCH ||
		args[1] !== CLAUDE_GENERATION ||
		!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(args[2])
	)
		return;
	try {
		const checkout = installCheckout(cwd);
		const target = claudeTarget(claudeProfile(options), checkout.root);
		const { data } = readProvenance(options);
		const view = claudeRegistration(target, json(snapshot(target.path).text), data, checkout);
		const { current, group } = view;
		const running = { command: process.execPath, args: [entry, ...args] };
		if (
			!view.active ||
			!view.shared ||
			!group?.dispatch ||
			!sameRunningRuntime(group.dispatch, running) ||
			canonical(group.dispatch.args) !== canonical(running.args) ||
			!scopedClaudeLaunch(current, checkout.root) ||
			!sameRunningRuntime(current, running) ||
			!currentFeed(current, settings(options).home)
		)
			return;
		return current.args.slice(1);
	} catch {
		return;
	}
}

function cleanupClaude(
	target: LocalClaude,
	options: ClientInstallOptions,
	before: Snapshot,
	document: Document,
) {
	const record = readProvenance(options);
	// Logout can outlive the checkout. Its pending revocation can also outlive
	// the published membership. Neither is authority to restore a main launch.
	const { root: requested } = target.scope;
	let checkout: InstallCheckout | undefined;
	if (!lstatSync(requested, { throwIfNoEntry: false })) {
		const path = resolve(target.path);
		const matches = new Map<string, InstallCheckout>();
		for (const [key, group] of Object.entries(record.data.claude ?? {})) {
			const member = group.members[requested];
			if (group.path === path && member)
				matches.set(key, {
					root: requested,
					id: member.id,
					main: group.main,
					mainId: group.mainId,
				});
		}
		for (const [key, { root, id, group }] of Object.entries(record.data.pending ?? {}))
			if (group.path === path && root === requested)
				matches.set(key, { root, id, main: group.main, mainId: group.mainId });
		// A pre-upgrade installation has only an exact receipt. Use ordinary JSON removal.
		if (!matches.size) return;
		const [key, removed] = [...matches][0];
		if (matches.size !== 1 || key !== claudeKey(path, removed.main))
			return result(target, "ambiguous", "The original Claude checkout is unavailable.");
		checkout = removed;
	}
	const view = claudeRegistration(target, document, record.data, checkout, true);
	const {
		current,
		receipt,
		checkout: { root, main },
		mainTarget,
		shared,
		linked,
		mainLaunch,
	} = view;
	if (view.group && view.group.mainId !== view.checkout.mainId)
		return result(
			target,
			"ambiguous",
			"The main checkout has changed. Review its Claude settings.",
		);
	const group = view.group ? structuredClone(view.group) : newGroup(view);
	const member = group.members[root];
	const expected =
		member?.key ?? (view.pending?.root === root ? view.pending.revokedKey : undefined);
	const edited =
		current !== undefined && (!receipt || (expected && expected !== receiptKey(target, current)));
	if (!member && !view.pending && current === undefined)
		return result(target, "already-configured", "The selected registration is already absent.");
	if (edited && !member && !view.pending)
		return result(target, "preserved-custom", "The existing registration was kept.");
	delete group.members[root];
	if (!edited && receipt && (linked || !shared)) putProject(document, target);
	if (group.dispatch && !Object.keys(group.members).some((path) => path !== main)) {
		if (shared) {
			let restore =
				linked && !view.overlap && mainLaunch && currentFeed(mainLaunch, settings(options).home)
					? mainLaunch
					: undefined;
			if (restore && checkout) {
				// Provenance can revoke a vanished link but cannot restore a vanished main.
				if (lstatSync(main, { throwIfNoEntry: false })) verifyMember(group, main);
				else restore = undefined;
			}
			putProject(document, mainTarget, restore);
		}
		delete group.dispatch;
	}
	commitClaude(view, options, record, before, document, group);
	return edited
		? result(target, "preserved-custom", "The edited registration was kept.")
		: result(target, "configured", "Removed the managed registration.");
}

function result(
	target: ClientTarget,
	status: ClientOutcome["status"],
	detail?: string,
	recovery?: string,
	created = false,
): ClientOutcome {
	return {
		client: target.client,
		path: target.path,
		status,
		...(created ? { created: true } : {}),
		...(detail ? { detail } : {}),
		...(recovery ? { recovery } : {}),
	};
}

function canonical(value: unknown): string {
	if (value instanceof Date) return `date:${value.toISOString()}`;
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (object(value))
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(",")}}`;
	return JSON.stringify(value) ?? "undefined";
}

function unrelated(document: Document, client: ClientId): string {
	const copy = structuredClone(document);
	const key = client === "codex" ? "mcp_servers" : "mcpServers";
	if (object(copy[key])) {
		delete copy[key].pharaoh;
		if (client === "cursor") delete copy[key].Pharaoh;
		if (!Object.keys(copy[key]).length) delete copy[key];
	}
	return canonical(copy);
}

function desktopPrecedence(
	target: ClientTarget,
	launch: LaunchConfig,
	options: ClientInstallOptions,
): NonNullable<ClientOutcome["notices"]>[number] | undefined {
	if (!target.shadowPath || !existsSync(target.shadowPath)) return;
	const shadow: ClientTarget = { client: "claude-desktop", path: target.shadowPath };
	try {
		const document = json(snapshot(shadow.path).text);
		const value = entry(document, shadow.client);
		if (disabled(document, value))
			return {
				kind: "action",
				text: "Desktop Code keeps its disabled Desktop registration. The Claude Code CLI uses this user registration.",
			};
		if (value === undefined) return;
		const data = readProvenance(options).data;
		if (!owned(shadow, value, data))
			return {
				kind: "action",
				text: "Desktop Code uses its retained custom Desktop registration. The Claude Code CLI uses this user registration.",
			};
		if (canonical(value) !== canonical(launch))
			return {
				kind: "desktop-review",
				text: "Desktop Code may use its previous Desktop registration; review the separate Desktop installation result.",
			};
	} catch {
		return {
			kind: "desktop-review",
			text: "Desktop Code could not be verified; review the separate Desktop installation result.",
		};
	}
}

function projectOverrides(document: Document, currentRoot?: string): string | undefined {
	if (!object(document.projects)) return;
	const retained = Object.entries(document.projects).some(
		([root, project]) =>
			(!currentRoot || (isAbsolute(root) && withinProject(root, currentRoot))) &&
			object(project) &&
			(disabled(project, undefined) ||
				(object(project.mcpServers) && project.mcpServers.pharaoh !== undefined)),
	);
	return retained
		? "The user registration is configured. Project-specific connections and disabled choices were kept."
		: undefined;
}

function withinProject(root: string, cwd: string): boolean {
	// Match the active checkout (including subdirectories), never a sibling's override.
	const canonical = (path: string) => {
		try {
			return realpathSync(path);
		} catch {
			return resolve(path);
		}
	};
	const path = relative(canonical(root), canonical(cwd));
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** Legacy callers registered a standalone launcher in an ordinary project directory.
 * Prove that case before Git discovery. A failed checkout check never authorizes it. */
function plainClaudeProject(target: LocalClaude, value: unknown, options: ClientInstallOptions) {
	// Only cleanup can encounter an already absent entry.
	if (
		value !== undefined &&
		(!persistentLaunch(value) ||
			value.args.length !== 1 ||
			basename(value.args[0]) !== LAUNCHER_NAME ||
			Object.keys(value).length !== 2)
	)
		return false;
	const { root } = target.scope;
	if (
		resolve(root) !== root ||
		dirname(root) === root ||
		/[\r\n\0]/.test(root) ||
		!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()
	)
		return false;
	const { home } = settings(options);
	// The home itself may have a platform alias (for example /var on macOS).
	const physical = realpathSync(root);
	if (
		physical !==
		(root.startsWith(home + sep) ? join(realpathSync(home), relative(home, root)) : root)
	)
		return false;
	for (let dir = physical; ; dir = dirname(dir)) {
		// Include malformed markers, gitfiles, nested directories and bare repositories.
		if (
			[".git", "HEAD", "commondir", "objects", "refs"].some((name) =>
				lstatSync(join(dir, name), { throwIfNoEntry: false }),
			)
		)
			return false;
		if (dirname(dir) === dir) break;
	}
	const { data } = readProvenance(options);
	const known = (group: ClaudeGroup) =>
		group.main === root || group.members[root] || group.converted?.[root];
	return (
		!Object.values(data.claude ?? {}).some(known) &&
		!Object.values(data.pending ?? {}).some(
			(pending) => pending.root === root || known(pending.group),
		)
	);
}

interface ConfigureOptions extends ClientInstallOptions {
	migrateLegacy?: boolean;
	/** Explicit install can refresh an existing bundle without taking over a kept registration. */
	onPreservedClaudeMemory?: (recheck: () => void, home: string) => void;
}

/** A key-order change loses the raw receipt. Prove the writer's exact entry for memory only. */
function retainedClaudeMemory(
	target: ClientTarget,
	current: unknown,
	launch: LaunchConfig,
	data: Provenance,
	options: ConfigureOptions,
) {
	if (
		!options.onPreservedClaudeMemory ||
		target.client !== "claude-code" ||
		target.scope?.kind === "local" ||
		target.path !== claudeProfile(options) ||
		!persistentLaunch(current)
	)
		return;
	const home = realpathSync(settings(options).home);
	const expected = { command: launch.command, args: [...launch.args] };
	const matches = (records: Provenance) => {
		const receipt = owned(target, expected, records);
		return receipt && !Object.hasOwn(receipt, "scope") && currentFeed(expected, home);
	};
	if (
		expected.args[0] !== join(home, ".pharaoh", "runtimes", "mcp", LAUNCHER_NAME) ||
		canonical(current) !== canonical(expected) ||
		!matches(data)
	)
		return;
	options.onPreservedClaudeMemory(() => {
		const profile = json(snapshot(target.path).text);
		const saved = entry(profile, target.client);
		if (
			target.path !== claudeProfile(options) ||
			disabled(profile, saved) ||
			JSON.stringify(saved) !== JSON.stringify(current) ||
			!matches(readProvenance(options).data)
		)
			throw new Error("The Claude registration changed.");
	}, home);
}

function configureJson(
	target: ClientTarget,
	launch: LaunchConfig,
	options: ConfigureOptions,
): ClientOutcome {
	if (localClaude(target) && !plainClaudeProject(target, launch, options))
		return configureClaude(target, launch, options);
	const before = snapshot(target.path);
	const document = json(before.text);
	const selected = targetDocument(document, target);
	const current = entry(selected, target.client);
	if (disabled(selected, current))
		return result(target, "preserved-disabled", "The disabled registration was kept.");
	if (localClaude(target) && current !== undefined && canonical(current) !== canonical(launch))
		return result(target, "preserved-custom", "The existing project registration was kept.");
	const { data } = readProvenance(options);
	const receipt = owned(target, current, data);
	if (!replaceable(current, receipt, launch, options) && !adoptableLocal(target, current, launch)) {
		retainedClaudeMemory(target, current, launch, data, options);
		return result(
			target,
			"preserved-custom",
			"The existing registration was kept.",
			legacy(current) ? RECOVERY : undefined,
		);
	}
	const notices: NonNullable<ClientOutcome["notices"]> = [];
	if (target.scope?.kind !== "local") {
		const overrides = projectOverrides(document);
		if (overrides) notices.push({ kind: "action", text: overrides });
		const desktop = desktopPrecedence(target, launch, options);
		if (desktop) notices.push(desktop);
	}
	const connected = (status: "configured" | "already-configured") => {
		const outcome = result(
			target,
			status,
			notices.map((note) => note.text).join(" "),
			undefined,
			current === undefined,
		);
		return notices.length ? { ...outcome, notices } : outcome;
	};
	if (current !== undefined && canonical(current) === canonical(launch)) {
		if (target.scope?.kind === "local" && !receipt) remember(target, current, options);
		return connected("already-configured");
	}
	// A pgrep that couldn't tell adds no note: the install can't say Desktop is open.
	const desktopOpen = target.client === "claude-desktop" && (desktopPids(options)?.length ?? 0) > 0;
	if (desktopOpen)
		notices.push({
			kind: "action",
			text: current === undefined ? DESKTOP_OPEN.created : DESKTOP_OPEN.updated,
		});
	const destination = targetDocument(document, target, true);
	const servers = entries(destination, target.client);
	servers.pharaoh = { command: launch.command, args: [...launch.args] };
	destination.mcpServers = servers;
	const next = `${JSON.stringify(document, null, "\t")}\n`;
	const verified = json(next);
	if (targetUnrelated(verified, target) !== targetUnrelated(parse(target, before.text), target))
		throw new Error("The configuration update changed unrelated settings.");
	remember(target, servers.pharaoh, options);
	atomicReplace(target.path, before, next);
	const outcome = connected("configured");
	return desktopOpen ? { ...outcome, desktopOpen: true } : outcome;
}

/** Explicit Local install may adopt the same plain stable launcher, with no custom arguments. */
function adoptableLocal(target: ClientTarget, current: unknown, launch: LaunchConfig): boolean {
	if (target.scope?.kind !== "local" || !persistentLaunch(current)) return false;
	if (
		Object.keys(current).some(
			(key) =>
				key !== "command" &&
				key !== "args" &&
				!(key === "type" && "type" in current && current.type === "stdio"),
		)
	)
		return false;
	const scopeIndex = launch.args.indexOf("--install-scope");
	const base = scopeIndex < 0 ? launch.args : launch.args.slice(0, scopeIndex);
	return (
		basename(base[0] ?? "") === LAUNCHER_NAME &&
		current.command === launch.command &&
		(canonical(current.args) === canonical(base) ||
			canonical(current.args) === canonical(launch.args))
	);
}

function tomlBlock(launch: LaunchConfig): string {
	return `${BLOCK_START}[mcp_servers.pharaoh]\ncommand = ${JSON.stringify(launch.command)}\nargs = ${JSON.stringify(launch.args)}\n${BLOCK_END}`;
}

function readCodex(target: ClientTarget, options: ClientInstallOptions): Document | null {
	try {
		return json(execute(options, target.cli ?? "codex", ["mcp", "get", "pharaoh", "--json"]));
	} catch (error) {
		if (error instanceof MissingRegistration) return null;
		throw error;
	}
}

function cliLaunch(raw: Document): Document | null {
	if (!object(raw.transport) || raw.transport.type !== "stdio") return null;
	const transport = raw.transport;
	if (transport.env && Object.keys(transport.env as object).length) return null;
	if (Array.isArray(transport.env_vars) && transport.env_vars.length) return null;
	if (transport.cwd) return null;
	return { command: transport.command, args: transport.args };
}

function configureCodex(
	target: ClientTarget,
	launch: LaunchConfig,
	options: ClientInstallOptions & { migrateLegacy?: boolean },
): ClientOutcome {
	if (trackedProjectSettings(target))
		return result(target, "preserved-custom", "The tracked Codex project configuration was kept.");
	const before = snapshot(target.path);
	const document = toml(before.text);
	const current = entry(document, target.client);
	if (disabled(document, current))
		return result(target, "preserved-disabled", "The disabled Codex registration was kept.");
	const receipt = owned(target, current, readProvenance(options).data);
	if (!replaceable(current, receipt, launch, options) && !adoptableLocal(target, current, launch))
		return result(
			target,
			"preserved-custom",
			"The existing Codex registration was kept.",
			legacy(current) ? RECOVERY : undefined,
		);
	if (target.cli && target.scope?.kind !== "local") {
		const effective = readCodex(target, options);
		if (effective?.enabled === false)
			return result(target, "preserved-disabled", "The effective Codex registration is disabled.");
		if (
			effective &&
			(current === undefined || canonical(cliLaunch(effective)) !== canonical(current))
		)
			return result(
				target,
				"preserved-custom",
				"A project or custom Codex registration takes precedence over this user configuration.",
			);
		if (current !== undefined && !effective)
			return result(
				target,
				"ambiguous",
				"The Codex CLI did not find the registration in the selected configuration directory.",
			);
		if (current !== undefined && canonical(current) === canonical(launch))
			return result(target, "already-configured");
		if (!unchanged(target.path, before))
			throw new Error("The Codex configuration changed during installation.");
		execute(options, target.cli, ["mcp", "add", "pharaoh", "--", launch.command, ...launch.args]);
		const after = toml(snapshot(target.path).text);
		const added = entry(after, target.client);
		// The entry reads back as install wrote it, so it is install's even if a check below
		// fails; without this receipt, later installs would keep it as the user's forever.
		if (canonical(added) === canonical(launch)) remember(target, added, options);
		if (
			canonical(added) !== canonical(launch) ||
			unrelated(after, target.client) !== unrelated(document, target.client)
		)
			throw new Error(
				"Codex registration read-back did not match the requested update. Review config.toml before retrying.",
			);
		const raw = readCodex(target, options);
		if (!raw || canonical(cliLaunch(raw)) !== canonical(launch) || raw.enabled === false)
			throw new Error("Codex did not report an enabled matching stdio registration.");
		return result(target, "configured", undefined, undefined, current === undefined);
	}
	if (current !== undefined && canonical(current) === canonical(launch)) {
		ensureLocalPrivatePaths(target.scope, [target.path]);
		if (target.scope?.kind === "local" && !receipt) remember(target, current, options);
		return result(target, "already-configured");
	}
	const block = tomlBlock(launch);
	let next: string;
	if (current === undefined) {
		next = `${before.text ?? ""}${before.text && !before.text.endsWith("\n") ? "\n" : ""}\n${block}`;
	} else {
		if (!receipt?.block || !before.text || before.text.split(receipt.block).length !== 2)
			return result(
				target,
				"preserved-custom",
				"This Codex table needs its CLI for a safe migration.",
				"Install the Codex CLI, then rerun the install command.",
			);
		next = before.text.replace(receipt.block, block);
	}
	const verified = toml(next);
	if (
		canonical(entry(verified, target.client)) !== canonical(launch) ||
		unrelated(verified, target.client) !== unrelated(document, target.client)
	)
		throw new Error("The Codex table could not be appended without changing unrelated settings.");
	ensureLocalPrivatePaths(target.scope, [target.path]);
	remember(target, entry(verified, target.client), options, block);
	atomicReplace(target.path, before, next, target.scope);
	return result(target, "configured", undefined, undefined, current === undefined);
}

/**
 * Register Pharaoh's hosted MCP URL in Cursor's user mcp.json (remote HTTP, not stdio).
 * Preserves custom and disabled entries; keeps an existing `Pharaoh` key name when present.
 */
function configureCursor(
	target: ClientTarget,
	options: ClientInstallOptions & { migrateLegacy?: boolean },
): ClientOutcome {
	const wanted = { url: options.remoteMcpUrl ?? DEFAULT_MCP_URL };
	const before = snapshot(target.path);
	const document = json(before.text);
	const servers = entries(document, target.client);
	const existingKey = pharaohServerKey(servers);
	const current = existingKey ? servers[existingKey] : undefined;
	if (disabled(document, current))
		return result(target, "preserved-disabled", "The disabled registration was kept.");
	const receipt = owned(target, current, readProvenance(options).data);
	const matching = remoteUrlEntry(current) && current.url === wanted.url;
	if (current !== undefined && !receipt) {
		// Unowned: adopt a matching hand-written remote URL; leave anything else alone.
		if (matching) {
			remember(target, wanted, options);
			return result(target, "already-configured");
		}
		return result(target, "preserved-custom", "The existing registration was kept.");
	}
	if (matching) return result(target, "already-configured");
	const key = existingKey ?? "pharaoh";
	servers[key] = wanted;
	document.mcpServers = servers;
	const next = `${JSON.stringify(document, null, "\t")}\n`;
	const verified = json(next);
	if (targetUnrelated(verified, target) !== targetUnrelated(parse(target, before.text), target))
		throw new Error("The configuration update changed unrelated settings.");
	remember(target, wanted, options);
	atomicReplace(target.path, before, next);
	return result(target, "configured", undefined, undefined, current === undefined);
}

/** Independently configure each discovered client, preserving custom and disabled entries. */
export function configureClients(
	targets: readonly ClientTarget[],
	launch: LaunchConfig,
	options: ConfigureOptions = {},
): ClientOutcome[] {
	const scoped = options.scope ? scopeInstallTargets(targets, options.scope) : targets;
	const needsLaunch = scoped.some(
		(target) =>
			isStdioClient(target.client) && !target.unavailableReason && !target.ambiguousReason,
	);
	if (
		needsLaunch &&
		(!isAbsolute(launch.command) || !launch.args.length || !isAbsolute(launch.args[0]))
	)
		throw new Error("Client registration requires an absolute persistent runtime launch.");
	return scoped.map((target) => {
		if (target.unavailableReason) return result(target, "unavailable", target.unavailableReason);
		if (target.ambiguousReason) return result(target, "ambiguous", target.ambiguousReason);
		try {
			if (target.client === "cursor")
				return withClientLocks(target, options, () => configureCursor(target, options));
			let configured = launch;
			let nativeFeed: ClientOutcome["nativeFeed"];
			if (
				options.nativeFeed &&
				(target.client === "claude-code" || target.client === "codex") &&
				settings(options).platform !== "win32"
			) {
				const { home } = settings(options);
				const parsed = proxyLaunchOptions(launch.args);
				if (!parsed) throw new Error("Invalid managed proxy arguments.");
				const feedClient = target.client;
				try {
					const registration = nativeFeedRegistration(feedClient, { home });
					configured = {
						...launch,
						args: [
							...parsed.baseArgs,
							"--feed-client",
							feedClient,
							"--feed-registration",
							registration,
						],
					};
					const settingsOptions = { ...options, scope: target.scope ?? options.scope };
					nativeFeed = {
						registration,
						home,
						serverArgv: parsed.serverArgv,
						settingsPath: nativeFeedSettingsPath(feedClient, settingsOptions),
					};
				} catch {
					// Optional feed state must not prevent a normal hosted tool registration.
				}
			}
			const outcome = withClientLocks(target, options, () =>
				target.client === "codex"
					? configureCodex(target, configured, options)
					: configureJson(target, configured, options),
			);
			return nativeFeed &&
				(outcome.status === "configured" || outcome.status === "already-configured")
				? { ...outcome, nativeFeed }
				: outcome;
		} catch (error) {
			return result(
				target,
				"failed",
				error instanceof Error ? error.message : "The client configuration could not be updated.",
				"Review the client configuration and run install again.",
			);
		}
	});
}

/**
 * Move each Pharaoh registration that still runs one exact version from `launcher`'s
 * runtimes folder onto `launcher`, keeping its Node and server arguments, under the
 * rules install uses: its receipt, or a managed pin. Custom and disabled entries stay as
 * they are, and a client without a Pharaoh registration gets none. `update` runs this, so
 * every client follows later updates through the launcher.
 *
 * @param launcher - The stable launcher (<runtimes>/launcher-v1.mjs)
 * @param options - Fixtures
 * @returns An outcome for each pinned registration found
 */
export function moveToLauncher(
	launcher: string,
	options: ClientInstallOptions = {},
): ClientOutcome[] {
	return discoverClients(options).flatMap((target) => {
		let current: unknown;
		try {
			current = entry(parse(target, snapshot(target.path).text), target.client);
		} catch {
			// Unreadable settings are install's to report; update leaves them alone.
			return [];
		}
		if (!persistentLaunch(current) || versionEntry(current.args[0])?.root !== dirname(launcher))
			return [];
		let receipt: Receipt | undefined;
		try {
			receipt = owned(target, current, readProvenance(options).data);
		} catch {
			return [];
		}
		// Without a receipt, the entry is install's only as install writes it: Node and the
		// default server. A wrapper or another server stays the user's.
		if (!receipt && !managedPin(current, { command: process.execPath, args: [launcher] }))
			return [result(target, "preserved-custom", "The existing registration was kept.")];
		const launch = { command: current.command, args: [launcher, ...current.args.slice(1)] };
		return configureClients([target], launch, options);
	});
}

/**
 * Whether install can restart Claude Desktop: it is open, and this process doesn't run
 * inside it. From Desktop's own terminal, quitting Desktop would end this install too.
 *
 * @param options - Fixtures
 */
export function desktopRestartable(options: ClientInstallOptions = {}): boolean {
	const pids = desktopPids(options);
	// Closed, or pgrep couldn't tell: no restart to offer.
	if (!pids?.length) return false;
	let parents: Map<number, number>;
	try {
		const table = execute(options, "/bin/ps", ["-A", "-o", "pid=,ppid="]);
		parents = new Map(
			table
				.trim()
				.split("\n")
				.map((line) => line.trim().split(/\s+/).map(Number) as [number, number]),
		);
	} catch {
		return false;
	}
	for (let pid = process.pid, hops = 0; pid > 1 && hops < 64; hops++) {
		if (pids.includes(pid)) return false;
		pid = parents.get(pid) ?? 0;
	}
	return true;
}

/**
 * Restart Claude Desktop onto `launch`: ask macOS to quit it (as ⌘Q does, so Desktop may
 * ask the person to confirm), register while it's closed, then open it again. It then
 * starts on this registration and saves this one from then on.
 *
 * The quit request returns before Desktop decides, and a "no" to its confirmation leaves it
 * just as it was while asking, so only the person can end the wait early: `signal`.
 *
 * @param target - Claude Desktop's configuration
 * @param launch - The registration to keep
 * @param options - The install's consent to migrate a legacy pin, which Desktop may write
 *   back as it quits; `signal`, which stops waiting for Desktop to close; fixtures
 * @returns The registration's outcome, or null when Desktop didn't quit
 */
export async function restartDesktop(
	target: ClientTarget,
	launch: LaunchConfig,
	options: ClientInstallOptions & { migrateLegacy?: boolean; signal?: AbortSignal } = {},
): Promise<ClientOutcome | null> {
	try {
		execute(options, "/usr/bin/osascript", [
			"-e",
			`tell application id "${DESKTOP_BUNDLE}" to quit`,
		]);
	} catch {
		// macOS refused (the terminal may not control other apps): the person quits it.
		return null;
	}
	// Registers only once Desktop is seen closed: a pgrep that couldn't tell keeps the wait going.
	for (let waited = 0; desktopPids(options)?.length !== 0; waited += 250) {
		if (waited >= DESKTOP_QUIT_MS || options.signal?.aborted) return null;
		await new Promise((resolveWait) => setTimeout(resolveWait, 250));
	}
	const [outcome] = configureClients([target], launch, options);
	try {
		execute(options, "/usr/bin/open", ["-b", DESKTOP_BUNDLE]);
		return outcome;
	} catch {
		// Its registration is saved; the person opens Desktop themselves.
		return {
			...outcome,
			notices: outcome.notices && [
				...outcome.notices,
				{ kind: "action", text: "Open Claude Desktop again." },
			],
			detail: [outcome.detail, "Open Claude Desktop again."].filter(Boolean).join(" "),
		};
	}
}

function persistentLaunch(value: unknown): value is LaunchConfig {
	return (
		object(value) &&
		typeof value.command === "string" &&
		isAbsolute(value.command) &&
		Array.isArray(value.args) &&
		value.args.length > 0 &&
		value.args.every((arg) => typeof arg === "string") &&
		isAbsolute(value.args[0])
	);
}

function sameRunningRuntime(configured: LaunchConfig, running: LaunchConfig): boolean {
	if (!persistentLaunch(running) || resolve(configured.args[0]) !== resolve(running.args[0]))
		return false;
	// Node may have been registered through its persistent PATH alias, while
	// process.execPath reports the alias's resolved executable. Never execute it.
	return realpathSync(configured.command) === realpathSync(running.command);
}

/** Parse only installer-owned options while preserving local activation and literal server tokens. */
function proxyLaunchOptions(args: readonly string[]): {
	baseArgs: string[];
	serverArgv: string[];
	client?: string;
	registration?: string;
} | null {
	const parsed: {
		baseArgs: string[];
		serverArgv: string[];
		client?: string;
		registration?: string;
	} = {
		baseArgs: [args[0]],
		serverArgv: [],
	};
	const seen = new Set<string>();
	for (let index = 1; index < args.length; index += 2) {
		const key = args[index];
		const value = args[index + 1];
		if (!value || seen.has(key)) return null;
		seen.add(key);
		if (key === "--server") {
			parsed.serverArgv = [key, value];
			parsed.baseArgs.push(key, value);
		} else if (key === "--install-scope" && value === "local") parsed.baseArgs.push(key, value);
		else if (key === "--install-root" && isAbsolute(value)) parsed.baseArgs.push(key, value);
		else if (key === "--feed-client" && ["claude-code", "codex"].includes(value))
			parsed.client = value;
		else if (
			key === "--feed-registration" &&
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
		)
			parsed.registration = value;
		else return null;
	}
	if (seen.has("--install-scope") !== seen.has("--install-root")) return null;
	return Boolean(parsed.client) === Boolean(parsed.registration) ? parsed : null;
}

/** Compare activation scope while allowing a common install launch to omit adapter-specific feed flags. */
function sameLocalLaunch(
	configured: LaunchConfig,
	running: LaunchConfig,
	client: "claude-code" | "codex",
): boolean {
	const actual = proxyLaunchOptions(configured.args);
	const expected = proxyLaunchOptions(running.args);
	return (
		!!actual &&
		!!expected &&
		canonical(actual.baseArgs) === canonical(expected.baseArgs) &&
		(!actual.client || actual.client === client) &&
		(!expected.client ||
			(actual.client === expected.client && actual.registration === expected.registration))
	);
}

function supportsRegisteredProxy(
	launch: LaunchConfig,
	home: string,
	required: { minimumVersion: string; server: string },
): boolean {
	const [registered] = launch.args;
	const parsed = proxyLaunchOptions(launch.args);
	if (!parsed) return false;
	const configuredServer = parsed.serverArgv[1];
	if (new URL(configuredServer ?? DEFAULT_SERVER).origin !== new URL(required.server).origin)
		return false;
	// A registration through the stable launcher runs the version current.json names.
	const runtimes = join(realpathSync(home), ".pharaoh", "runtimes", "mcp");
	const entry =
		registered === join(runtimes, LAUNCHER_NAME)
			? (usableVersion(runtimes, readPointer(runtimes, "current.json")?.version) ?? "")
			: registered;
	if (!entry) return false;
	const packageRoot = dirname(dirname(entry));
	const pkg = json(snapshot(join(packageRoot, "package.json")).text);
	const version = pkg.version;
	return (
		pkg.name === PACKAGE_NAME &&
		typeof version === "string" &&
		/^\d+\.\d+\.\d+$/.test(version) &&
		(version === required.minimumVersion || isNewerVersion(version, required.minimumVersion)) &&
		entry ===
			join(
				realpathSync(home),
				".pharaoh",
				"runtimes",
				"mcp",
				version,
				"node_modules",
				PACKAGE_NAME,
				"dist",
				"index.js",
			) &&
		lstatSync(entry).isFile() &&
		lstatSync(join(packageRoot, "runtime", "runtime-client.mjs")).isFile()
	);
}

/**
 * A checkout inherits the user's Codex hook choices. Do not treat the absence
 * of either feature in the checkout as consent to override a disabled profile.
 * Only the parent layer may be missing. Unreadable layers are never eligible.
 */
function codexHooksAllowed(path: string, userPath = path): boolean {
	try {
		for (const layer of new Set([userPath, path])) {
			const { text } = snapshot(layer);
			if (text === null && layer !== path) continue;
			if (text === null || Buffer.byteLength(text) > 262_144) return false;
			const { features } = toml(text);
			if (features === undefined) continue;
			if (!object(features) || features.hooks === false || features.codex_hooks === false)
				return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Read-only eligibility for automatic startup asset updates. Historical receipts,
 * mere client directories and another running package version do not authorize
 * changes. This deliberately avoids discoverClients and all executable probes.
 */
export function verifiedCodingClients(
	options: ClientInstallOptions & {
		runningLaunch?: LaunchConfig;
		/** A launch without feed flags cannot stand in for one registered with them. */
		requireExactArgs?: boolean;
		requiredProxy?: { minimumVersion: string; server: string };
		/** Require the managed launch to carry this native feed registration. */
		requiredFeedRegistration?: string;
		requireCurrentFeed?: boolean;
		/** Only worktree-hook writers need native hook consent. */
		requireWorktreeHooks?: boolean;
		rejectProjectOverrides?: boolean;
		/** Checkout whose project override can suppress automatic repair. */
		projectRoot?: string;
	} = {},
): Array<"claude-code" | "codex"> {
	let data: Provenance;
	try {
		data = readProvenance(options).data;
	} catch {
		return [];
	}
	const { home, env } = settings(options);
	const targets: Array<ClientTarget & { client: "claude-code" | "codex" }> = [];
	if (!env.CLAUDE_CONFIG_DIR || isAbsolute(env.CLAUDE_CONFIG_DIR)) {
		targets.push({
			client: "claude-code",
			path: claudeProfile(options),
		});
	}
	const codexProfile = join(resolve(env.CODEX_HOME || join(home, ".codex")), "config.toml");
	if (!env.CODEX_HOME || isAbsolute(env.CODEX_HOME))
		targets.push({ client: "codex", path: codexProfile });
	return scopeInstallTargets(targets, options.scope ?? { kind: "global" }).flatMap((target) => {
		if (target.client !== "claude-code" && target.client !== "codex") return [];
		const client = target.client;
		try {
			const directory = lstatSync(dirname(target.path), { throwIfNoEntry: false });
			if (!directory?.isDirectory() || directory.isSymbolicLink()) return [];
			const profile = parse(target, snapshot(target.path).text);
			const document = targetDocument(profile, target);
			if (entry(document, client) === undefined) return [];
			const view = localClaude(target) ? claudeRegistration(target, profile, data) : undefined;
			if (view && !view.active) return [];
			const value = view ? view.current : entry(document, client);
			if (
				disabled(document, value) ||
				(client === "codex" &&
					options.requireWorktreeHooks &&
					!codexHooksAllowed(target.path, codexProfile)) ||
				(target.scope?.kind !== "local" &&
					options.rejectProjectOverrides &&
					client === "claude-code" &&
					projectOverrides(document, options.projectRoot)) ||
				!persistentLaunch(value) ||
				!owned(target, value, data) ||
				(options.requireCurrentFeed && !currentFeed(value, home)) ||
				(options.requiredFeedRegistration &&
					proxyLaunchOptions(value.args)?.registration !== options.requiredFeedRegistration) ||
				(options.runningLaunch && !sameRunningRuntime(value, options.runningLaunch)) ||
				(options.requireExactArgs &&
					(!options.runningLaunch ||
						canonical(value.args) !== canonical(options.runningLaunch.args))) ||
				(target.scope?.kind === "local" &&
					options.runningLaunch &&
					!sameLocalLaunch(value, options.runningLaunch, client)) ||
				(options.requiredProxy && !supportsRegisteredProxy(value, home, options.requiredProxy))
			)
				return [];
			return [client];
		} catch {
			// Optional asset setup must preserve unreadable, malformed or changed choices.
			return [];
		}
	});
}

/** Remove only exact registrations whose private provenance still matches their current contents. */
export function cleanupManagedClients(options: ClientInstallOptions = {}): ClientOutcome[] {
	const { data } = readProvenance(options);
	const targets = new Map<string, ClientTarget>();
	const requested = options.scope ?? { kind: "global" };
	const key = (target: ClientTarget) =>
		`${target.client}:${target.path}:${target.scope?.kind === "local" ? target.scope.root : "global"}`;
	for (const value of Object.values(data.registrations)) {
		if (
			object(value) &&
			typeof value.path === "string" &&
			isAbsolute(value.path) &&
			["claude-code", "codex", "claude-desktop", "cursor"].includes(value.client)
		) {
			if (options.client && value.client !== options.client) continue;
			const scope: InstallScope = value.scope ?? { kind: "global" };
			if (
				scope.kind !== requested.kind ||
				(scope.kind === "local" && requested.kind === "local" && scope.root !== requested.root)
			)
				continue;
			const target = { client: value.client, path: value.path, scope };
			targets.set(key(target), target);
		}
	}
	// An active custom registration without a receipt must be reported, not silently
	// treated as removed. These paths are known; cleanup does not execute client discovery.
	const { home, env } = settings(options);
	const known: ClientTarget[] = [
		{
			client: "claude-code",
			path: claudeProfile(options),
			scope: requested,
		},
		{
			client: "codex",
			path:
				requested.kind === "local"
					? join(requested.root, ".codex", "config.toml")
					: join(configuredRoot(env.CODEX_HOME, join(home, ".codex")), "config.toml"),
			scope: requested,
		},
	];
	const desktop = requested.kind === "global" ? desktopPath(options) : null;
	if (desktop) known.push({ client: "claude-desktop", path: desktop, scope: requested });
	if (requested.kind === "global")
		known.push({ client: "cursor", path: join(home, ".cursor", "mcp.json"), scope: requested });
	for (const pending of Object.values(data.pending ?? {}))
		if (requested.kind === "local" && pending.root === requested.root)
			known.push(claudeTarget(pending.group.path, pending.root));
	for (const target of known) {
		if (options.client && target.client !== options.client) continue;
		if (targets.has(key(target))) continue;
		try {
			if (
				targetEntry(parse(target, snapshot(target.path).text), target) !== undefined ||
				(localClaude(target) &&
					Object.values(data.pending ?? {}).some(
						(pending) => pending.root === target.scope.root && pending.group.path === target.path,
					))
			)
				targets.set(key(target), target);
		} catch {
			targets.set(key(target), target);
		}
	}
	const remove = (target: ClientTarget) => {
		try {
			if (trackedProjectSettings(target))
				return result(
					target,
					"preserved-custom",
					"The tracked Codex project configuration was kept.",
				);
			const before = snapshot(target.path);
			const document = parse(target, before.text);
			const current = targetEntry(document, target);
			if (localClaude(target) && !plainClaudeProject(target, current, options)) {
				const outcome = cleanupClaude(target, options, before, document);
				if (outcome) return outcome;
			}
			if (current === undefined)
				return result(target, "already-configured", "The selected registration is already absent.");
			const receipt = owned(target, current, readProvenance(options).data);
			if (!receipt)
				return result(
					target,
					"preserved-custom",
					"The current registration does not match the installation record.",
				);
			let next: string;
			if (target.client === "codex") {
				if (receipt.block && before.text?.split(receipt.block).length === 2)
					next = before.text.replace(receipt.block, "");
				else if (target.scope?.kind !== "local" && availableCli(options, "codex")) {
					if (!unchanged(target.path, before))
						throw new Error("The Codex configuration changed during cleanup.");
					// A receipt may refer to a profile different from the current CODEX_HOME.
					// Direct the CLI at the exact configuration whose ownership was verified.
					execute(
						{
							...options,
							env: { ...(options.env ?? process.env), CODEX_HOME: dirname(target.path) },
						},
						"codex",
						["mcp", "remove", "pharaoh"],
					);
					const after = parse(target, snapshot(target.path).text);
					if (
						entry(after, target.client) !== undefined ||
						unrelated(after, target.client) !== unrelated(document, target.client)
					)
						throw new Error("Codex cleanup read-back failed.");
					return result(target, "configured", "Removed the managed registration.");
				} else
					return result(
						target,
						"unavailable",
						"The managed Codex registration needs its CLI for removal.",
					);
			} else {
				const servers = entries(targetDocument(document, target), target.client);
				delete servers[
					target.client === "cursor" ? (pharaohServerKey(servers) ?? "pharaoh") : "pharaoh"
				];
				next = `${JSON.stringify(document, null, "\t")}\n`;
			}
			parse(target, next);
			atomicReplace(
				target.path,
				before,
				next,
				target.client === "codex" ? target.scope : undefined,
			);
			return result(target, "configured", "Removed the managed registration.");
		} catch (error) {
			return result(
				target,
				"failed",
				error instanceof Error ? error.message : "Managed registration cleanup failed.",
			);
		}
	};
	return [...targets.values()].map((target) => {
		try {
			return withClientLocks(target, options, () => remove(target));
		} catch {
			return result(target, "failed", "Unable to lock the installation record. Retry cleanup.");
		}
	});
}
