/** Starts the pinned analyzer with captured bytes and no checkout or credentials. */

import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { release } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type DesignQuery,
	type DesignResult,
	validDesignQuery,
	validDesignResult,
} from "../../runtime/design-contract.mjs";
import { safeFeedText } from "../../runtime/feed-store.mjs";
import { setWindowsPrivatePathHelper } from "../../runtime/runtime-storage.mjs";
import { UPDATE_COMMAND } from "../../runtime/update-notice.mjs";
import type { BlastRoute } from "./dispatch.js";
import type { LocalSnapshot } from "./snapshot.js";

const ANALYZER = "@pharaoh-so/local-analyzer";
const WORKER_DEADLINE_MS = 30_000;
/** The published worker refuses more: every file's bytes plus the omitted paths. */
const MAX_INPUT_BYTES = 32 * 1_024 * 1_024;
/** The same limit in an analyzer with `largeRepoCallersV1`. */
const MAX_LARGE_INPUT_BYTES = 64 * 1_024 * 1_024;
const MAX_ROWS = 2_048;
const MAX_TEXT = 1_024;
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?$/i;
const EXPORT_OPERATION = "savedExportInventoryV1";
const SHA256 = /^[a-f0-9]{64}$/;

/** One bounded pilot batch uses the same limits as the published worker. */
export const LOCAL_EXPORT_LIMITS = {
	files: 4,
	fileBytes: 128 * 1024,
	batchBytes: 256 * 1024,
	runMs: 750,
} as const;

type Query = Extract<BlastRoute, { kind: "local" }>["query"];

/** A pinned installed analyzer and its reader for this platform. */
export interface LocalAnalyzer {
	/** Trusted package directory used as the worker cwd. */
	readonly root: string;
	/** Shipped analyzer entry. */
	readonly entry: string;
	/** Shipped reader for the current platform and CPU. */
	readonly reader: string;
	/** Advertised by the installed package only after exact pin and asset verification. */
	readonly savedExportInventoryV1?: true;
	/** Deterministic design discovery and evaluation over captured bytes. */
	readonly designAnalysisV1?: true;
	/** Exact invocation evidence from the one-hop worker protocol. */
	readonly oneHopCallersV1?: true;
	/** One-hop answers list their proven callers even when others may be missing. */
	readonly partialCallersV1?: true;
	/** Caller questions take up to 8,192 files, list calls inside callbacks and shorten long results. */
	readonly largeRepoCallersV1?: true;
}

/** Transient confined bytes and the digest computed from those same bytes. */
export interface LocalExportInput {
	/** Normalized eligible checkout-relative file path. */
	path: string;
	/** SHA-256 of the captured bytes. */
	sha256: string;
	/** Source bytes passed only to the credential-free worker. */
	bytes: Uint8Array;
}

/** Finite data-only export metadata. */
export interface LocalExportSymbol {
	/** Plain identifier; excludes credential shapes. */
	name: string;
	/** AST-proven direct declaration kind. */
	kind: "function" | "interface";
}

/** Worker coverage for one verified saved-file capture. */
export interface LocalExportResult extends Omit<LocalExportInput, "bytes"> {
	/** Only complete results may be compared, including a complete empty set. */
	status: "complete" | "incomplete" | "unsupported";
	/** Empty for incomplete or unsupported results. */
	exports: LocalExportSymbol[];
}

interface Location {
	uid: string;
	name: string;
	file: string;
	module: string;
}

interface CallerLocation extends Location {
	depth: number;
	line?: number;
	callLines?: number[];
}

/** Validated worker result for local presentation only. */
export interface LocalAnalysisResult {
	/** Distinguishes missing and incomplete from a known empty result. */
	status: "answered" | "empty" | "missing" | "ambiguous" | "incomplete";
	/** Completeness of the covered call graph. */
	coverage: "complete" | "incomplete";
	/** Maximum number of caller hops queried. */
	depth: number;
	/** Selected targets, or the candidates for an ambiguous selector. */
	targets: Location[];
	/** Known callers and their shortest positive distances. */
	callers: CallerLocation[];
	/** Functions with a callback that calls the target. Nothing proves the callback runs. */
	callbacks?: CallerLocation[];
	/** How many rows, and lines within them, didn't fit in the result. */
	cut?: { targets?: number; callers?: number; callbacks?: number; callLines?: number };
	/** Files there was no time to read. */
	unread?: number;
}

const CUT_KEYS = ["targets", "callers", "callbacks", "callLines"];

function regular(path: string): boolean {
	const metadata = lstatSync(path, { throwIfNoEntry: false });
	return metadata?.isFile() === true && !metadata.isSymbolicLink();
}

function object(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function exactRecord(value: unknown, keys: string[]): value is Record<string, unknown> {
	return (
		object(value) &&
		Object.keys(value).length === keys.length &&
		keys.every((key) => Object.hasOwn(value, key))
	);
}

/** Validate output names and kinds again before retaining any analyzer output. */
function validLocalExportSymbols(value: unknown): value is LocalExportSymbol[] {
	if (!Array.isArray(value) || value.length > 16) return false;
	const names = new Set<string>();
	for (const row of value) {
		if (
			!exactRecord(row, ["name", "kind"]) ||
			!safeFeedText(row.name) ||
			!/^[A-Za-z_$][\w$]{0,63}$/.test(row.name) ||
			(row.kind !== "function" && row.kind !== "interface") ||
			names.has(row.name)
		)
			return false;
		names.add(row.name);
	}
	return true;
}

/** Validate one export receipt without retaining a malformed worker frame. */
export function validLocalExportResult(value: unknown): value is LocalExportResult {
	return (
		exactRecord(value, ["path", "sha256", "status", "exports"]) &&
		typeof value.path === "string" &&
		typeof value.sha256 === "string" &&
		SHA256.test(value.sha256) &&
		(value.status === "complete" ||
			value.status === "incomplete" ||
			value.status === "unsupported") &&
		validLocalExportSymbols(value.exports) &&
		(value.status === "complete" || value.exports.length === 0)
	);
}

function location(value: unknown): value is Location & Record<string, unknown> {
	if (!object(value)) return false;
	return ["uid", "name", "file", "module"].every((key) => {
		const part = value[key];
		return typeof part === "string" && part.length > 0 && part.length <= MAX_TEXT;
	});
}

function validCallers(rows: unknown, depth: number): rows is CallerLocation[] {
	return (
		Array.isArray(rows) &&
		rows.length <= MAX_ROWS &&
		rows.every(
			(row: unknown) =>
				location(row) &&
				typeof row.depth === "number" &&
				Number.isInteger(row.depth) &&
				row.depth >= 1 &&
				row.depth <= depth,
		)
	);
}

function validCount(value: unknown): boolean {
	return Number.isSafeInteger(value) && Number(value) > 0;
}

function validResult(value: unknown): value is LocalAnalysisResult {
	if (!object(value)) return false;
	const { status, coverage, depth, targets, callers, callbacks, cut, unread } = value;
	return (
		typeof status === "string" &&
		["answered", "empty", "missing", "ambiguous", "incomplete"].includes(status) &&
		(coverage === "complete" || coverage === "incomplete") &&
		typeof depth === "number" &&
		Number.isInteger(depth) &&
		depth >= 1 &&
		depth <= 5 &&
		Array.isArray(targets) &&
		targets.length <= MAX_ROWS &&
		targets.every(location) &&
		validCallers(callers, depth) &&
		(callbacks === undefined || validCallers(callbacks, depth)) &&
		(cut === undefined ||
			(object(cut) &&
				Object.entries(cut).every(
					([key, count]) => CUT_KEYS.includes(key) && validCount(count),
				))) &&
		(unread === undefined || validCount(unread)) &&
		// An answer with anything but targets cut, or with files unread, can't claim to be complete.
		(coverage === "incomplete" ||
			(unread === undefined &&
				(!object(cut) || Object.keys(cut).every((key) => key === "targets"))))
	);
}

function countLines(bytes: Uint8Array): number {
	let lines = 1;
	for (const byte of bytes) if (byte === 10) lines++;
	return lines;
}

function validOneHopResult(
	value: unknown,
	snapshot: LocalSnapshot,
	repoName: string,
	entity: string,
	partialRows: boolean,
): value is LocalAnalysisResult {
	if (!validResult(value) || value.depth !== 1) return false;
	const { status, coverage, callers, callbacks = [] } = value;
	// Complete coverage is a claim about every file, so an incomplete capture can't carry it.
	const settled = status === "answered" || status === "empty" || status === "missing";
	if (settled !== (coverage === "complete") || (settled && snapshot.incomplete)) return false;
	// Nothing proves a callback runs, so a list with one is never complete.
	if (status !== "incomplete" && callbacks.length > 0) return false;
	if (status === "missing" || status === "ambiguous") return callers.length === 0;
	if (status === "incomplete" && callers.length + callbacks.length === 0) return true;
	if (status === "incomplete" && !partialRows) return false;
	const target = value.targets[0];
	if (
		value.targets.length !== 1 ||
		!target ||
		!snapshot.sources.has(target.file) ||
		target.uid !== `${repoName}:${target.file}:${target.name}` ||
		(target.uid !== entity && target.uid !== `${repoName}:${entity}`) ||
		(status !== "incomplete" && (status === "empty") !== (callers.length === 0))
	) {
		return false;
	}
	const lineCounts = new Map<string, number>();
	return [callers, callbacks].every((rows) => capturedRows(rows, snapshot, repoName, lineCounts));
}

/** Whether each row names one function in the capture, with call lines that exist there. */
function capturedRows(
	rows: readonly CallerLocation[],
	snapshot: LocalSnapshot,
	repoName: string,
	lineCounts: Map<string, number>,
): boolean {
	const identities = new Set<string>();
	for (const { uid, file, name, line, callLines } of rows) {
		const bytes = snapshot.sources.get(file);
		if (!bytes || uid !== `${repoName}:${file}:${name}` || identities.has(uid)) return false;
		identities.add(uid);
		let maxLine = lineCounts.get(file);
		if (maxLine === undefined) {
			maxLine = countLines(bytes);
			lineCounts.set(file, maxLine);
		}
		if (
			typeof line !== "number" ||
			!Number.isSafeInteger(line) ||
			line < 1 ||
			line > maxLine ||
			!Array.isArray(callLines) ||
			callLines.length === 0
		) {
			return false;
		}
		let last = 0;
		for (const callLine of callLines) {
			if (!Number.isSafeInteger(callLine) || callLine <= last || callLine > maxLine) return false;
			last = callLine;
		}
	}
	return true;
}

function linuxReaderSupported(): boolean {
	// The pinned Linux readers link against GLIBC_2.34. Node reports the
	// loaded runtime version and omits it on musl.
	const report = process.report?.getReport() as
		| { header?: { glibcVersionRuntime?: unknown } }
		| undefined;
	const version = report?.header?.glibcVersionRuntime;
	const match = typeof version === "string" && /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(version);
	if (!match) return false;
	const major = Number(match[1]);
	return major > 2 || (major === 2 && Number(match[2]) >= 34);
}

function expectedAnalyzer(root = fileURLToPath(new URL("../../", import.meta.url))) {
	if (
		!["darwin", "linux", "win32"].includes(process.platform) ||
		!["x64", "arm64"].includes(process.arch)
	)
		return undefined;
	// macOS 15 is the oldest macOS major verified for the published readers.
	if (process.platform === "darwin" && !(Number(release().split(".")[0]) >= 24)) return undefined;
	try {
		const proxyRoot = realpathSync(root);
		const proxyManifest = JSON.parse(readFileSync(join(proxyRoot, "package.json"), "utf8"));
		const version: unknown =
			proxyManifest.optionalDependencies?.[ANALYZER] ?? proxyManifest.dependencies?.[ANALYZER];
		if (typeof version !== "string" || !EXACT_VERSION.test(version)) return undefined;
		// A pin without its hashes is a packaging fault a reinstall can't fix: never load, never repair.
		const files = pinnedFiles(proxyManifest, version);
		if (!files) return undefined;
		if (process.platform === "linux" && !linuxReaderSupported()) return undefined;
		return { proxyRoot, version, files };
	} catch {
		// No verified pin, so this install does not advertise local analysis.
	}
	return undefined;
}

/**
 * Distinguish an eligible install with damaged assets from a hosted-only build.
 * @returns Whether this proxy declares an exact analyzer pin on a supported platform
 */
export function localAnalyzerExpected(): boolean {
	return expectedAnalyzer() !== undefined;
}

/** pnpm links dependencies between exact package entries within the same virtual store. */
function analyzerPackageRoot(candidate: string, proxyRoot: string, version: string) {
	const stat = lstatSync(candidate, { throwIfNoEntry: false });
	if (!stat) return;
	const root = realpathSync(candidate);
	if (stat.isDirectory() && root === candidate) return root;
	if (!stat.isSymbolicLink() || candidate !== join(dirname(proxyRoot), "local-analyzer")) return;
	const proxyRecord = dirname(dirname(dirname(proxyRoot))),
		store = dirname(proxyRecord);
	if (
		basename(store) !== ".pnpm" ||
		basename(dirname(store)) !== "node_modules" ||
		!basename(proxyRecord).startsWith("@pharaoh-so+mcp@") ||
		proxyRoot !== join(proxyRecord, "node_modules", "@pharaoh-so", "mcp")
	)
		return;
	const expected = join(
		store,
		`@pharaoh-so+local-analyzer@${version}`,
		"node_modules",
		"@pharaoh-so",
		"local-analyzer",
	);
	if (root === expected && lstatSync(root).isDirectory()) return root;
}

/** One analyzer file and the SHA-256 the proxy pinned for it. */
interface PinnedFile {
	path: string;
	sha256: string;
}

/** Analyzer roots whose pinned files hashed clean, keyed by root, version and each file's size and mtime. */
const verifiedAnalyzers = new Set<string>();
/** Roots already reported as refused, so the notice prints once. */
const refusedAnalyzers = new Set<string>();

/**
 * The analyzer's per-file SHA-256 list from the proxy's own manifest (the trusted,
 * provenance-signed package), never from the analyzer package it vouches for. The
 * release reconciler writes it beside the pin (scripts/npx-release-metadata.mjs).
 */
function pinnedFiles(manifest: Record<string, unknown>, version: string): PinnedFile[] | undefined {
	const pins = manifest.pharaohLocalAnalyzer;
	if (!object(pins) || pins.version !== version || !Array.isArray(pins.files)) return undefined;
	const files = pins.files as unknown[];
	const valid = files.every(
		(file) =>
			object(file) &&
			typeof file.path === "string" &&
			file.path !== "" &&
			!isAbsolute(file.path) &&
			!file.path.split(/[\\/]/).includes("..") &&
			typeof file.sha256 === "string" &&
			SHA256.test(file.sha256),
	);
	return valid && files.length > 0 ? (files as PinnedFile[]) : undefined;
}

/**
 * The first analyzer file that breaks the pins: a loaded file (manifest, entry,
 * reader) the list leaves out, or a listed file that is missing, not a regular
 * file, or not the pinned bytes. Null when every one matches. Hash pins need no
 * signature, so there's nothing for a quantum computer to forge.
 */
function unpinnedAnalyzerFile(
	root: string,
	version: string,
	files: PinnedFile[],
	loaded: string[],
): string | null {
	const listed = new Set(files.map((file) => join(root, file.path)));
	const unlisted = loaded.find((path) => !listed.has(path));
	if (unlisted) return relative(root, unlisted);
	const stats: string[] = [];
	for (const file of files) {
		const metadata = lstatSync(join(root, file.path), { throwIfNoEntry: false });
		if (!metadata?.isFile()) return file.path;
		stats.push(`${file.path}:${metadata.size}:${metadata.mtimeMs}`);
	}
	const key = JSON.stringify([root, version, stats]);
	if (verifiedAnalyzers.has(key)) return null;
	for (const file of files) {
		const bytes = readFileSync(join(root, file.path));
		if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) return file.path;
	}
	verifiedAnalyzers.add(key);
	return null;
}

function findInstalledAnalyzer(
	proxyRoot: string,
	version: string,
	files: PinnedFile[],
): LocalAnalyzer | undefined {
	try {
		// npm installs the pinned dependency next to the scoped proxy or below it.
		for (const candidate of [
			join(dirname(proxyRoot), "local-analyzer"),
			join(proxyRoot, "node_modules", "@pharaoh-so", "local-analyzer"),
		]) {
			const root = analyzerPackageRoot(candidate, proxyRoot, version);
			if (!root) continue;
			const manifest = join(root, "package.json");
			const entry = join(root, "dist", "analyzer.mjs");
			const reader = join(
				root,
				"dist",
				"bin",
				`${process.platform}-${process.arch}`,
				process.platform === "win32" ? "capture.exe" : "capture",
			);
			if (![manifest, entry, reader].every((path) => regular(path) && realpathSync(path) === path))
				continue;
			// Every pinned file, before anything from the package is read or run.
			const unpinned = unpinnedAnalyzerFile(root, version, files, [manifest, entry, reader]);
			if (unpinned) {
				const notice = `Pharaoh: local analyzer ${version} doesn't match the SHA-256 list this proxy ships (${unpinned}), so it won't run; answers stay hosted. Run ${UPDATE_COMMAND} to reinstall it.`;
				if (!refusedAnalyzers.has(root)) process.stderr.write(`${notice}\n`);
				refusedAnalyzers.add(root);
				return undefined;
			}
			const installed = JSON.parse(readFileSync(manifest, "utf8"));
			if (installed.name === ANALYZER && installed.version === version)
				return {
					root,
					entry,
					reader,
					...(installed.pharaohCapabilities?.designAnalysisV1 === true
						? { designAnalysisV1: true as const }
						: {}),
					...(installed.pharaohCapabilities?.savedExportInventoryV1 === true
						? { savedExportInventoryV1: true as const }
						: {}),
					...(installed.pharaohCapabilities?.oneHopCallersV1 === true
						? { oneHopCallersV1: true as const }
						: {}),
					...(installed.pharaohCapabilities?.partialCallersV1 === true
						? { partialCallersV1: true as const }
						: {}),
					...(installed.pharaohCapabilities?.largeRepoCallersV1 === true
						? { largeRepoCallersV1: true as const }
						: {}),
				};
		}
	} catch {
		// Missing, broken and mismatched packages are all unavailable.
	}
	return undefined;
}

/**
 * Check an installed proxy without launching the reader or changing process state.
 * @param proxyRoot - Package root of the managed proxy installation
 * @returns Whether local is unsupported, its pinned assets need repair, or they are ready
 */
export function localAnalyzerInstallStatus(
	proxyRoot: string,
): "hosted-only" | "repair-needed" | "ready" {
	const expected = expectedAnalyzer(proxyRoot);
	if (!expected) return "hosted-only";
	return findInstalledAnalyzer(expected.proxyRoot, expected.version, expected.files)
		? "ready"
		: "repair-needed";
}

/**
 * Locate only the version pinned by a trusted installed proxy, without using NODE_PATH or the checkout.
 * @param proxyRoot - Optional managed proxy package root, defaulting to this running package
 * @returns Installed and supported analyzer, or undefined when local is unavailable
 */
export function installedLocalAnalyzer(proxyRoot?: string): LocalAnalyzer | undefined {
	const expected = expectedAnalyzer(proxyRoot);
	if (!expected) return undefined;
	const analyzer = findInstalledAnalyzer(expected.proxyRoot, expected.version, expected.files);
	if (analyzer && process.platform === "win32") setWindowsPrivatePathHelper(analyzer.reader);
	return analyzer;
}

/**
 * Run a single query in a credential-free worker and return only a bounded graph result.
 * @param analyzer - Verified installed analyzer package
 * @param snapshot - Saved files already captured by the confined reader
 * @param repoName - Authorized canonical repository slug
 * @param query - Local tool selector
 * @param signal - Cancellation from the local request
 * @returns Validated result from one worker
 */
export async function runLocalAnalyzer(
	analyzer: LocalAnalyzer,
	snapshot: LocalSnapshot,
	repoName: string,
	query: Query,
	signal: AbortSignal,
): Promise<LocalAnalysisResult> {
	if (query.oneHop && analyzer.oneHopCallersV1 !== true)
		throw new Error("The installed analyzer does not support one-hop caller rows.");
	// The reader refuses every file past its budget, and their paths then have no room left.
	const maxBytes = analyzer.largeRepoCallersV1 ? MAX_LARGE_INPUT_BYTES : MAX_INPUT_BYTES;
	if (query.oneHop && inputBytes(snapshot) > maxBytes)
		return { status: "incomplete", coverage: "incomplete", depth: 1, targets: [], callers: [] };
	return runBoundedWorker(
		analyzer,
		{
			input: {
				...savedInput(snapshot, repoName),
				// Sent only where it is understood. It also says this proxy labels partial rows.
				...(query.oneHop &&
					analyzer.partialCallersV1 && {
						configReadRefused: snapshot.configReadRefused ?? false,
					}),
			},
			query,
		},
		query.oneHop
			? (value): value is LocalAnalysisResult =>
					validOneHopResult(
						value,
						snapshot,
						repoName,
						query.entity,
						analyzer.partialCallersV1 === true,
					)
			: validResult,
		signal,
	);
}

function inputBytes({ sources, configFiles, omittedSources = [] }: LocalSnapshot): number {
	let bytes = 0;
	for (const part of [...sources.values(), ...configFiles.values(), ...omittedSources])
		bytes += Buffer.byteLength(part);
	return bytes;
}

function savedInput(snapshot: LocalSnapshot, repoName: string) {
	return {
		repoName,
		sources: snapshot.sources,
		configFiles: snapshot.configFiles,
		incomplete: snapshot.incomplete,
		...(snapshot.omittedSources && { omittedSources: snapshot.omittedSources }),
	};
}

/**
 * Dispatch the same worker operation used by CLI lint, CI, and the installed MCP context tool.
 * `sent`, when given, is called once the worker holds the whole request.
 */
export async function runDesignAnalysis<Q extends DesignQuery>(
	analyzer: LocalAnalyzer,
	snapshot: LocalSnapshot,
	query: Q,
	signal: AbortSignal,
	sent?: () => void,
): Promise<Extract<DesignResult, { kind: Q["kind"] }>> {
	if (!analyzer.designAnalysisV1 || !validDesignQuery(query))
		throw new Error("Local design analysis unavailable");
	const validator = (v: unknown): v is Extract<DesignResult, { kind: Q["kind"] }> =>
		validDesignResult(v) && v.kind === query.kind;
	return runBoundedWorker(
		analyzer,
		{ operation: "designAnalysisV1", input: savedInput(snapshot, "local/design"), query },
		validator,
		signal,
		sent,
	);
}

async function runBoundedWorker<T>(
	analyzer: LocalAnalyzer,
	request: Record<string, unknown>,
	valid: (v: unknown) => v is T,
	signal: AbortSignal,
	/** Called once the worker holds the whole request. */
	sent?: () => void,
): Promise<T> {
	signal.throwIfAborted();
	return await new Promise<T>((resolve, reject) => {
		const child = fork(analyzer.entry, [], {
			cwd: analyzer.root,
			env: {},
			execArgv: ["--max-old-space-size=384"],
			serialization: "advanced",
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			signal,
			killSignal: "SIGKILL",
		});
		let result: T | undefined;
		let failed = false;
		const deadline = setTimeout(() => {
			failed = true;
			child.kill("SIGKILL");
		}, WORKER_DEADLINE_MS);
		child.once("error", () => {
			failed = true;
		});
		child.on("message", (packet: unknown) => {
			if (result || !object(packet) || !exactRecord(packet, ["result"]) || !valid(packet.result)) {
				failed = true;
				child.kill("SIGKILL");
				return;
			}
			result = packet.result;
		});
		child.once("close", (code) => {
			clearTimeout(deadline);
			if (!failed && code === 0 && result && !signal.aborted) resolve(result);
			else reject(new Error("Local analysis unavailable"));
		});
		child.send(request, (error) => {
			if (!error) sent?.();
			if (error) {
				failed = true;
				child.kill("SIGKILL");
			}
		});
	});
}

/** Run one bounded analyzer batch. A missing, timed-out or malformed reply carries no evidence. */
export async function runLocalExportInventory(
	analyzer: LocalAnalyzer,
	files: LocalExportInput[],
	signal: AbortSignal,
): Promise<LocalExportResult[] | undefined> {
	if (
		analyzer.savedExportInventoryV1 !== true ||
		signal.aborted ||
		files.length === 0 ||
		files.length > LOCAL_EXPORT_LIMITS.files ||
		files.reduce((bytes, file) => bytes + file.bytes.byteLength, 0) > LOCAL_EXPORT_LIMITS.batchBytes
	)
		return;
	const expected = new Map(files.map(({ path, sha256 }) => [path, sha256]));
	if (
		expected.size !== files.length ||
		files.some(
			({ path, sha256, bytes }) =>
				!safeFeedText(path) ||
				Buffer.byteLength(path, "utf8") > 240 ||
				/[\\:\p{Cc}]/u.test(path) ||
				path.split("/").some((part) => !part || part === "." || part === "..") ||
				!SHA256.test(sha256) ||
				bytes.byteLength > LOCAL_EXPORT_LIMITS.fileBytes,
		)
	)
		return;
	return await new Promise<LocalExportResult[] | undefined>((resolve) => {
		const child = fork(analyzer.entry, [], {
			cwd: analyzer.root,
			env: {},
			execArgv: ["--max-old-space-size=128"],
			serialization: "advanced",
			stdio: ["ignore", "ignore", "ignore", "ipc"],
		});
		let result: LocalExportResult[] | undefined;
		let failed = false;
		const cancel = () => {
			failed = true;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(cancel, LOCAL_EXPORT_LIMITS.runMs);
		signal.addEventListener("abort", cancel, { once: true });
		child.once("error", cancel);
		child.on("message", (packet: unknown) => {
			if (
				result ||
				!exactRecord(packet, ["operation", "files"]) ||
				packet.operation !== EXPORT_OPERATION ||
				!Array.isArray(packet.files) ||
				packet.files.length !== expected.size
			) {
				cancel();
				return;
			}
			const unique = new Set<string>();
			for (const row of packet.files) {
				if (
					!validLocalExportResult(row) ||
					expected.get(row.path) !== row.sha256 ||
					unique.has(row.path)
				) {
					cancel();
					return;
				}
				unique.add(row.path);
			}
			result = packet.files;
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			signal.removeEventListener("abort", cancel);
			resolve(!failed && code === 0 && !signal.aborted ? result : undefined);
		});
		if (signal.aborted) cancel();
		else
			child.send({ operation: EXPORT_OPERATION, files }, (error) => {
				if (error) cancel();
			});
	}).catch(() => undefined);
}
