/** Captures bounded saved worktree inputs through the confined native reader. */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, posix } from "node:path";
import type { VerifiedCheckout } from "./dispatch.js";
import {
	listLocalCheckoutPaths,
	listOneHopCheckoutPaths,
	type listSavedCheckoutPaths,
	sameLocalCheckout,
} from "./scope.js";

/** What one capture may hold. `omitted` counts the names of files it leaves out. */
const STANDARD_LIMITS = { files: 2_048, bytes: 32 * 1_024 * 1_024, omitted: 2_048 };
/** For an analyzer that reads on several threads. It takes 64 MiB, names of omitted files included. */
const LARGE_LIMITS = { files: 8_192, bytes: 60 * 1_024 * 1_024, omitted: 50_000 };
/** What the native reader returns from one run. */
const READER_FILES = 2_048;
const READER_BYTES = 32 * 1_024 * 1_024;
const MAX_PATH_BYTES = 4_096;
const MAX_FILE_BYTES = 1_000_000;
const MAX_EXTENDS_DEPTH = 16;
const MAX_EXTENDS_FILES = 32;
const FRAME_BYTES = 5;
/** The reader's status for a file over its size limit, or past what one run may return. */
const TOO_LARGE = 3;
const READER_TIMEOUT_MS = 10_000;
const SOURCE_EXTENSIONS = new Set([
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".vue",
	".py",
]);
const SKIP_DIRS = new Set([
	"node_modules",
	"dist",
	"build",
	"out",
	"coverage",
	"vendor",
	"compiled",
]);
const CONFIG_NAME =
	/^(?:tsconfig(?:\.[a-z\d_.-]+)?\.json|jsconfig\.json|package\.json|manifest\.json|pyproject\.toml|nuxt\.config\.[cm]?[jt]s)$/i;
const TS_CONFIG_NAME = /^(?:tsconfig(?:\.[a-z\d_.-]+)?|jsconfig)\.json$/i;
/** Paths that never ship: tests, fixtures, examples and generated files. */
export const nonProduction =
	/(?:^|\/)(?:tests?|__tests__|__mocks__|__fixtures__|fixtures?|examples?|stories|e2e|benchmarks?|node_modules|vendor|dist|build|generated|coverage)(?:\/|$)|\.(?:test|spec|stories|d|min)\.[a-z]+$/i;
/** Folders whose files the exact-caller analyzer reads as tests and skips. */
const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures|e2e)\//i;
const TEST_NAME = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
/** Whether the path is a test or its support. Shipped code may import generated or vendored files, but not these. */
export const isTestPath = (path: string) => TEST_FOLDER.test(path) || TEST_NAME.test(path);
const MINIFIED_NAME = /\.(?:min\.[cm]?js|bundle\.[m]?js)$/i;

interface Candidate {
	readonly path: string;
	readonly kind: "source" | "config";
}

/** Saved inputs and a fingerprint that never leaves the local process. */
export interface LocalSnapshot {
	/** Repository-relative source bytes. */
	readonly sources: ReadonlyMap<string, Uint8Array>;
	/** Repository-relative resolver inputs, decoded as inert text. */
	readonly configFiles: ReadonlyMap<string, string>;
	/** A read or content policy omitted one or more candidates. */
	readonly incomplete: boolean;
	/** One-hop source paths that exist but weren't read: left out of the inventory, or refused. */
	readonly omittedSources?: readonly string[];
	/** Paths past the file limit in an answer that carries no omitted-path list. */
	readonly leftOut?: readonly string[];
	/** A resolver config was refused, so what it says about imports is unknown. */
	readonly configReadRefused?: true;
	/** Comparison key for before-delivery revalidation. */
	readonly fingerprint: string;
	/** Capture completion time, for the local answer. */
	readonly capturedAt: number;
}

function eligibleName(path: string): string | undefined {
	const segments = path.split("/");
	if (
		path.includes("\\") ||
		path.includes("\ufffd") ||
		Buffer.byteLength(path) > MAX_PATH_BYTES ||
		segments.some((part) => !part || part === "." || part === ".." || part.startsWith(".")) ||
		segments.slice(0, -1).some((part) => SKIP_DIRS.has(part) || /[-_]dist$/.test(part))
	)
		return;
	return segments.at(-1);
}

function isSourceName(name: string): boolean {
	return SOURCE_EXTENSIONS.has(posix.extname(name)) && !MINIFIED_NAME.test(name);
}

/** Use the snapshot's same source eligibility rules for native save evidence. */
export function isLocalSourcePath(path: string): boolean {
	const name = eligibleName(path);
	return Boolean(name && !CONFIG_NAME.test(name) && isSourceName(name));
}

function candidates(paths: readonly string[], design: boolean): Candidate[] {
	const selected: Candidate[] = [];
	for (const path of paths) {
		const name = eligibleName(path);
		if (!name) continue;
		if (CONFIG_NAME.test(name)) selected.push({ path, kind: "config" });
		else if (isSourceName(name) || (design && name.endsWith(".css") && !name.endsWith(".min.css")))
			selected.push({ path, kind: "source" });
	}
	return selected;
}

/**
 * The files one capture reads, most useful first: the asked-for files, then configs, then
 * production sources, then the rest with tests last. Files nearest the asked-for ones go first.
 * @param files - Every eligible file, in inventory order
 * @param first - Files the question names
 * @param limit - The most files one capture may hold
 * @returns What to read, in inventory order and by usefulness, and what the limit left out
 */
function withinLimit(files: readonly Candidate[], first: ReadonlySet<string>, limit: number) {
	const folderOf = (path: string) => path.split("/").slice(0, -1).join("/");
	const asked = [...new Set([...first].map(folderOf))].map((folder) => folder.split("/"));
	const steps = new Map<string, number>();
	// Folder steps up and back down to the closest asked-for file.
	const distance = (path: string) => {
		const folder = folderOf(path);
		const known = steps.get(folder);
		if (known !== undefined) return known;
		const parts = folder.split("/").filter(Boolean);
		let nearest = Number.POSITIVE_INFINITY;
		for (const target of asked) {
			const names = target.filter(Boolean);
			let shared = 0;
			while (shared < names.length && names[shared] === parts[shared]) shared++;
			nearest = Math.min(nearest, names.length + parts.length - 2 * shared);
		}
		steps.set(folder, nearest);
		return nearest;
	};
	const rank = ({ path, kind }: Candidate) => {
		if (first.has(path)) return 0;
		if (kind === "config") return 1;
		if (isTestPath(path)) return 4;
		return nonProduction.test(path) ? 3 : 2;
	};
	const byUse = files
		.map((file) => ({ file, rank: rank(file), distance: distance(file.path) }))
		.sort((a, b) => a.rank - b.rank || (a.distance < b.distance ? -1 : +(a.distance > b.distance)))
		.map(({ file }) => file);
	if (files.length <= limit) return { read: files, byUse, leftOut: [] };
	// Leave room for the configs that other configs extend.
	const kept = new Set(byUse.slice(0, limit - MAX_EXTENDS_FILES));
	return {
		read: files.filter((file) => kept.has(file)),
		byUse: [...kept],
		leftOut: files.filter((file) => !kept.has(file)),
	};
}

function encode(items: readonly Candidate[]): Buffer {
	return Buffer.concat(
		items.flatMap(({ path }) => {
			const bytes = Buffer.from(path, "utf8");
			const length = Buffer.alloc(2);
			length.writeUInt16BE(bytes.length);
			return [length, bytes];
		}),
	);
}

async function readConfined(
	reader: string,
	checkout: VerifiedCheckout,
	items: readonly Candidate[],
	signal: AbortSignal,
	maxBytes = READER_BYTES,
): Promise<Buffer> {
	if (!isAbsolute(reader)) throw new Error("Local reader unavailable");
	signal.throwIfAborted();
	return await new Promise<Buffer>((resolve, reject) => {
		const output: Buffer[] = [];
		let size = 0;
		let failed = false;
		const child = spawn(reader, [checkout.root, checkout.device, checkout.inode], {
			cwd: dirname(reader),
			env: {},
			stdio: ["pipe", "pipe", "ignore"],
			signal,
			killSignal: "SIGKILL",
			timeout: READER_TIMEOUT_MS,
			windowsHide: true,
		});
		child.on("error", () => {
			failed = true;
		});
		child.stdin.on("error", () => {
			failed = true;
			child.kill("SIGKILL");
		});
		child.stdout.on("data", (chunk: Buffer) => {
			if (failed) return;
			size += chunk.length;
			if (size > maxBytes + FRAME_BYTES * items.length) {
				failed = true;
				child.kill("SIGKILL");
				return;
			}
			output.push(chunk);
		});
		child.once("close", (code) => {
			if (failed || code !== 0 || signal.aborted) reject(new Error("Local snapshot unavailable"));
			else resolve(Buffer.concat(output, size));
		});
		child.stdin.end(encode(items));
	});
}

/** One file as the native reader answered it. */
interface Frame {
	readonly status: number;
	readonly bytes: Buffer;
}

function frames(output: Buffer, count: number): Frame[] {
	const found: Frame[] = [];
	let offset = 0;
	while (found.length < count) {
		if (offset + FRAME_BYTES > output.length) throw new Error("Incomplete local snapshot frame");
		const status = output.readUInt8(offset);
		const size = output.readUInt32BE(offset + 1);
		offset += FRAME_BYTES;
		if (
			status > 5 ||
			(status !== 0 && size !== 0) ||
			size > MAX_FILE_BYTES ||
			offset + size > output.length
		)
			throw new Error("Invalid local snapshot frame");
		found.push({ status, bytes: output.subarray(offset, offset + size) });
		offset += size;
	}
	if (offset !== output.length) throw new Error("Unexpected local snapshot frame");
	return found;
}

/**
 * Read more files than one run of the native reader returns. An edit between two runs can mix old
 * and new files here, so callers capture again and compare fingerprints before they answer.
 * @param byUse - What to read, most useful first
 * @param maxBytes - The most bytes to keep. Files past it are refused, least useful first
 * @param read - One run of the reader
 * @returns The reader's answer for each file
 */
async function readBatches(
	byUse: readonly Candidate[],
	maxBytes: number,
	read: (items: readonly Candidate[]) => Promise<Frame[]>,
): Promise<Map<Candidate, Frame>> {
	const found = new Map<Candidate, Frame>();
	// Files a nearly full run refused. They may be small enough for the next one.
	const refused = new Set<Candidate>();
	// Two rounds at most: a file refused twice has two full runs of more useful files before it.
	for (let next = byUse; next.length > 0; ) {
		const batches: (readonly Candidate[])[] = [];
		for (let at = 0; at < next.length; at += READER_FILES)
			batches.push(next.slice(at, at + READER_FILES));
		await Promise.all(
			batches.map(async (batch) => {
				let left = READER_BYTES;
				for (const [index, answer] of (await read(batch)).entries()) {
					found.set(batch[index], answer);
					if (answer.status === TOO_LARGE && left < MAX_FILE_BYTES) refused.add(batch[index]);
					else refused.delete(batch[index]);
					left -= answer.bytes.length;
				}
			}),
		);
		let kept = 0;
		next = byUse.filter((item) => {
			const size = found.get(item)?.bytes.length ?? 0;
			if (kept + size > maxBytes) found.set(item, { status: TOO_LARGE, bytes: Buffer.alloc(0) });
			else kept += size;
			// Ask again only where any file would fit after the more useful ones.
			return refused.has(item) && maxBytes - kept >= MAX_FILE_BYTES;
		});
	}
	return found;
}

interface DecodedSnapshot extends LocalSnapshot {
	readonly refusedSources: readonly string[];
}

function decode(answers: readonly Frame[], items: readonly Candidate[]): DecodedSnapshot {
	const refusedSources: string[] = [];
	let configReadRefused = false;
	const sources = new Map<string, Uint8Array>();
	const configFiles = new Map<string, string>();
	const fingerprint = createHash("sha256");
	let incomplete = false;
	for (const [index, { path, kind }] of items.entries()) {
		const { status, bytes } = answers[index];
		if (status === 4) throw new Error("Worktree changed while reading");
		fingerprint.update(JSON.stringify([path, kind, status, bytes.length])).update(bytes);
		if (status !== 0) {
			// A tracked file can be deleted in the working tree; absence is authoritative.
			if (status !== 1) {
				incomplete = true;
				if (kind === "source") refusedSources.push(path);
				// A test folder's TypeScript config only steers test files, unless a config outside extends it.
				else if (!TS_CONFIG_NAME.test(posix.basename(path)) || !TEST_FOLDER.test(path))
					configReadRefused = true;
			}
		} else if (kind === "source") sources.set(path, bytes);
		else configFiles.set(path, bytes.toString("utf8"));
	}
	return {
		sources,
		configFiles,
		incomplete,
		refusedSources,
		...(configReadRefused && { configReadRefused }),
		fingerprint: fingerprint.digest("hex"),
		capturedAt: Date.now(),
	};
}

function configDependencies(path: string, text: string): { paths: string[]; incomplete: boolean } {
	// Comments and trailing commas are allowed. Preserve both inside quoted values.
	const uncommented = text.replace(
		/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
		(token) => (token.startsWith('"') ? token : " "),
	);
	const json = JSON.parse(
		uncommented
			.trim()
			.replace(/"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[}\]])/g, (token) => (token === "," ? "" : token)),
	);
	if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("Invalid config");
	const directory = posix.dirname(path);
	const paths: string[] = [];
	const normalize = (value: unknown): string | undefined => {
		if (typeof value !== "string" || posix.isAbsolute(value) || /[\\:]/.test(value)) return;
		const target = posix.normalize(posix.join(directory, value));
		if (eligibleName(target) && posix.extname(target).toLowerCase() === ".json") return target;
	};
	const parent =
		typeof json.extends === "string" && /^\.\.?\//.test(json.extends) && normalize(json.extends);
	if (parent) paths.push(parent);
	// A solution config can inherit app aliases from an adjacent referenced file.
	const solution =
		json.include === undefined &&
		(json.files === undefined || (Array.isArray(json.files) && json.files.length === 0));
	if (solution && Array.isArray(json.references)) {
		for (const reference of json.references) {
			const target = normalize(reference?.path);
			if (target && posix.dirname(target) === directory) paths.push(target);
		}
	}
	return { paths, incomplete: json.extends !== undefined && !parent };
}

async function captureInheritedConfigs(
	snapshot: DecodedSnapshot,
	files: readonly Candidate[],
	inventory: readonly string[],
	limits: typeof STANDARD_LIMITS,
	read: (items: readonly Candidate[]) => Promise<Frame[]>,
): Promise<DecodedSnapshot> {
	const configFiles = new Map(snapshot.configFiles);
	let bytes = 0;
	for (const content of [...snapshot.sources.values(), ...configFiles.values()])
		bytes += Buffer.byteLength(content);
	const available = new Set(inventory);
	const visiting = new Set<string>();
	const visited = new Set<string>();
	const fingerprint = createHash("sha256").update(snapshot.fingerprint);
	let { incomplete, configReadRefused } = snapshot;
	let additional = 0;
	const visit = async (path: string, depth: number, root = path): Promise<void> => {
		if (visited.has(path)) return;
		if (visiting.has(path) || depth > MAX_EXTENDS_DEPTH) {
			incomplete = true;
			return;
		}
		let content = configFiles.get(path);
		if (content === undefined) {
			if (
				!available.has(path) ||
				additional >= MAX_EXTENDS_FILES ||
				files.length + additional >= limits.files ||
				limits.bytes - bytes < MAX_FILE_BYTES
			) {
				incomplete = true;
				return;
			}
			const item: Candidate = { path, kind: "config" };
			const answers = await read([item]);
			const parent = decode(answers, [item]);
			additional++;
			bytes += answers[0].bytes.length;
			fingerprint.update(parent.fingerprint);
			if (parent.incomplete && !TEST_FOLDER.test(root)) configReadRefused = true;
			content = parent.configFiles.get(path);
			if (content === undefined) {
				incomplete = true;
				return;
			}
			configFiles.set(path, content);
		}
		let dependencies: ReturnType<typeof configDependencies> | undefined;
		try {
			dependencies = configDependencies(path, content);
		} catch {
			incomplete = true;
		}
		visiting.add(path);
		if (dependencies) {
			incomplete ||= dependencies.incomplete;
			for (const dependency of dependencies.paths) await visit(dependency, depth + 1, root);
		}
		visiting.delete(path);
		visited.add(path);
	};
	// Test folders last: a config both sides extend is then judged for the production side.
	const roots = [...snapshot.configFiles.keys()].filter((path) =>
		TS_CONFIG_NAME.test(posix.basename(path)),
	);
	for (const inTests of [false, true])
		for (const path of roots) if (TEST_FOLDER.test(path) === inTests) await visit(path, 0);
	return {
		...snapshot,
		configFiles,
		incomplete,
		...(configReadRefused && { configReadRefused }),
		fingerprint: fingerprint.update(incomplete ? "1" : "0").digest("hex"),
		capturedAt: Date.now(),
	};
}

/**
 * Read the selected checkout without repository-supplied commands or symlink traversal.
 * @param checkout - Verified worktree from the native hook or CLI invocation
 * @param reader - Trusted absolute path to the packaged native reader
 * @param signal - Cancellation for the reader subprocess
 * @param mode - Which files count, and how the answer says some were left out
 * @param savedInventory - Paths the caller already listed
 * @param first - Files the question names, read before any other when the repo is over the limit.
 *   Anything that isn't a source path is ignored
 * @param large - Read up to 8,192 files, for an analyzer that takes them
 * @returns Saved-file capture used for one local query
 */
export async function captureLocalSnapshot(
	checkout: VerifiedCheckout,
	reader: string,
	signal: AbortSignal,
	mode?: "design" | "one-hop",
	savedInventory?: ReturnType<typeof listSavedCheckoutPaths>,
	first: Iterable<string> = [],
	large = false,
): Promise<LocalSnapshot> {
	if (!sameLocalCheckout(checkout, reader)) throw new Error("Worktree identity changed");
	const saved =
		mode === "one-hop" ? (savedInventory ?? listOneHopCheckoutPaths(checkout, reader)) : undefined;
	const inventory = mode === "one-hop" ? saved?.paths : listLocalCheckoutPaths(checkout, reader);
	if (!inventory) throw new Error("Worktree inventory unavailable");
	const limits = large ? LARGE_LIMITS : STANDARD_LIMITS;
	const {
		read: files,
		byUse,
		leftOut,
	} = withinLimit(
		candidates(inventory, mode === "design"),
		new Set(candidates([...first], true).map(({ path }) => path)),
		limits.files,
	);
	const read = async (items: readonly Candidate[]) =>
		frames(await readConfined(reader, checkout, items, signal), items.length);
	const answers = await readBatches(byUse, limits.bytes, read);
	const { refusedSources, ...captured } = await captureInheritedConfigs(
		decode(
			files.map((file) => answers.get(file) ?? { status: TOO_LARGE, bytes: Buffer.alloc(0) }),
			files,
		),
		files,
		inventory,
		limits,
		read,
	);
	if (!sameLocalCheckout(checkout, reader)) throw new Error("Worktree identity changed");
	const omitted = saved
		? [
				...new Set([
					...saved.omitted.filter((path) => SOURCE_EXTENSIONS.has(posix.extname(path))),
					...inventory.filter(
						(path) => SOURCE_EXTENSIONS.has(posix.extname(path)) && !isLocalSourcePath(path),
					),
					...refusedSources,
					...leftOut.filter(({ kind }) => kind === "source").map(({ path }) => path),
				]),
			].sort()
		: [];
	const snapshot: LocalSnapshot = leftOut.some(({ kind }) => kind === "config")
		? { ...captured, incomplete: true, configReadRefused: true }
		: captured;
	if (!saved && leftOut.length > 0) {
		const paths = leftOut.map(({ path }) => path);
		const fingerprint = createHash("sha256").update(snapshot.fingerprint);
		return {
			...snapshot,
			incomplete: true,
			leftOut: paths,
			fingerprint: fingerprint.update(JSON.stringify(paths)).digest("hex"),
		};
	}
	if (omitted.length === 0) return snapshot;
	if (omitted.length > limits.omitted) throw new Error("Worktree exceeds the local file limit");
	return {
		...snapshot,
		omittedSources: omitted,
		fingerprint: createHash("sha256")
			.update(snapshot.fingerprint)
			.update(JSON.stringify(omitted))
			.digest("hex"),
	};
}

/** Capture the small, inventory-selected neighborhood for a native design cue.
 * Omitted files deliberately make this evidence partial. The caller revalidates the
 * same selection, worker result and checkout before emitting any evidence.
 */
export async function capturePromptDesignSnapshot(
	checkout: VerifiedCheckout,
	reader: string,
	paths: readonly string[],
	signal: AbortSignal,
): Promise<LocalSnapshot> {
	if (paths.length > 24) throw new Error("Design neighborhood too large");
	const selected = candidates(paths, true);
	const frame = await readConfined(reader, checkout, selected, signal, 2 * 1024 * 1024);
	const { refusedSources: _, ...snapshot } = decode(frames(frame, selected.length), selected);
	return { ...snapshot, incomplete: true };
}

/** Read the root vision through the same identity-bound no-follow handle as source capture. */
export async function readDesignVision(
	checkout: VerifiedCheckout,
	reader: string,
	signal: AbortSignal,
): Promise<
	| { status: "present"; bytes: Uint8Array }
	| { status: "absent" | "oversized" | "unreadable" | "invalid-utf8" }
> {
	if (!sameLocalCheckout(checkout, reader)) return { status: "unreadable" };
	const frame = await readConfined(
		reader,
		checkout,
		[{ path: "VISION.md", kind: "source" }],
		signal,
	);
	if (frame.length < FRAME_BYTES || !sameLocalCheckout(checkout, reader))
		return { status: "unreadable" };
	const size = frame.readUInt32BE(1);
	if (size !== frame.length - FRAME_BYTES) return { status: "unreadable" };
	if (frame[0] === 1 && size === 0) return { status: "absent" };
	if (frame[0] === 3 || size > 64 * 1024) return { status: "oversized" };
	if (frame[0] !== 0) return { status: "unreadable" };
	const bytes = frame.subarray(FRAME_BYTES);
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return { status: "invalid-utf8" };
	}
	return { status: "present", bytes };
}
