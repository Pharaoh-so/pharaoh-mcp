/** Local-only capture and comparison for one verified Handoff revision. */
import { createHash } from "node:crypto";
import type { ParserPlugin, parse } from "@babel/parser";
import type { VerifiedCheckout } from "./dispatch.js";
import {
	listSavedCheckoutPaths,
	readHandoffBlobs,
	readHandoffCommitTree,
	readHandoffGitHead,
} from "./scope.js";
import { captureLocalSnapshot, isLocalSourcePath, type LocalSnapshot } from "./snapshot.js";
import { type LocalAnalysisResult, type LocalAnalyzer, runLocalAnalyzer } from "./worker-host.js";

const MAX_DIRTY_FILES = 24;
const MAX_FUNCTIONS_PER_FILE = 24;
const MAX_FUNCTION_SOURCE_BYTES = 256 * 1024;
const MAX_EVIDENCE_PATH_LENGTH = 384;
const MAX_DIRTY_EVIDENCE_BYTES = 54 * 1024;
const FALLBACK_SOURCE_FILES = 32;
const GIT_READ_MS = 2_000;
const RESUME_ANALYSIS_MS = 8_000;
const MAX_CALLER_QUERIES = 4;

type Gap =
	| "analyzer-unavailable"
	| "authority-changed"
	| "baseline-unavailable"
	| "caller-analysis-incomplete"
	| "caller-analysis-unavailable"
	| "caller-target-ambiguous"
	| "caller-target-unavailable"
	| "checkout-unavailable"
	| "dirty-functions-omitted"
	| "history-unavailable"
	| "shallow-history"
	| "saved-sources-omitted"
	| "source-parser-unsupported"
	| "unborn-head"
	| "worktree-changed";

interface CheckoutAtCapture {
	readonly branch: string | null;
	readonly head: string | null;
	readonly worktreeId: string;
	readonly gaps: readonly Gap[];
	readonly rebasing?: true;
}

interface DirtySource {
	readonly path: string;
	/** Index differs from the captured HEAD tree. Null means unreadable history. */
	readonly staged: boolean | null;
	/** Saved bytes differ from the index blob, before any Git filters. */
	readonly unstaged: boolean | null;
	readonly untracked: boolean;
	/** Local index fingerprint. Older checkpoints have only the saved-byte digest. */
	readonly indexEntry?: string | null;
	readonly digest: string | null;
	readonly functions: readonly (readonly [name: string, digest: string])[] | null;
}

/** Serializable evidence. The checkout root and source text stay out of it. */
export interface HandoffEvidence extends CheckoutAtCapture {
	readonly version: 1;
	readonly capturedAt: number;
	readonly dirty: readonly DirtySource[];
}

interface FileChange {
	readonly path: string;
	readonly staged: boolean | null;
	readonly unstaged: boolean | null;
	readonly untracked: boolean | null;
	readonly committed: boolean | null;
}

/** A saved caller answer and differences supported by this revision's baseline. */
export interface HandoffAnalysis {
	/** Wall-clock time of the stable saved-worktree snapshot described below. */
	readonly capturedAt?: number;
	readonly head: string | null;
	readonly baselineHead: string | null;
	readonly changedFunctions: readonly string[];
	readonly removedFunctions: readonly string[];
	/** Git layer evidence for changed saved files. Null means the layer was unreadable. */
	readonly fileChanges: readonly FileChange[];
	readonly callers: readonly HandoffCaller[];
	readonly gaps: readonly Gap[];
}

type HandoffCaller = LocalAnalysisResult["callers"][number] & {
	readonly targetUid: string;
};

/** Current branch is proven by the same reader that verifies the physical checkout. */
export function readHandoffCheckout(
	checkout: VerifiedCheckout,
	analyzer: LocalAnalyzer | undefined,
	signal: AbortSignal,
	until?: number,
): CheckoutAtCapture | undefined {
	if (!analyzer || signal.aborted) return;
	const budget = performance.now() + GIT_READ_MS;
	const identity = readHandoffGitHead(checkout, analyzer.reader, budget, until);
	if (!identity) return;
	const { branch, head, shallow, rebasing } = identity;
	const gaps: Gap[] = [];
	if (!head) gaps.push("unborn-head");
	if (shallow) gaps.push("shallow-history");
	return { branch, head, worktreeId: checkout.worktreeId, gaps, ...(rebasing && { rebasing }) };
}

function sameGitHead(before: CheckoutAtCapture, after: CheckoutAtCapture | undefined) {
	return (
		after &&
		before.worktreeId === after.worktreeId &&
		before.branch === after.branch &&
		before.head === after.head &&
		before.rebasing === after.rebasing
	);
}

/** Check whether the confined reader can verify the saved commit tree in this checkout. */
export function verifyHandoffSourceTree(
	checkout: VerifiedCheckout,
	analyzer: LocalAnalyzer | undefined,
	sourceHead: string,
	signal: AbortSignal,
) {
	return Boolean(
		analyzer &&
			!signal.aborted &&
			readHandoffCommitTree(checkout, analyzer.reader, sourceHead, performance.now() + GIT_READ_MS),
	);
}

function sha256(input: string | Uint8Array) {
	return createHash("sha256").update(input).digest("hex");
}

function savedBlob(bytes: Uint8Array, digest: string) {
	return createHash(digest.length === 64 ? "sha256" : "sha1")
		.update(`blob ${bytes.byteLength}\0`)
		.update(bytes)
		.digest("hex");
}

function pathLimit(path: string) {
	return path.length <= MAX_EVIDENCE_PATH_LENGTH && !/[\p{Cc}\p{Bidi_Control}:]/u.test(path);
}

function isFunctionSource(path: string) {
	return /\.[cm]?[jt]sx?$/i.test(path);
}

function regularBlob(entry: string | undefined) {
	return entry && /^100(?:644|755) ([0-9a-f]+)$/.exec(entry)?.[1];
}

type GitTree = ReadonlyMap<string, string>;
type SavedInventory = NonNullable<ReturnType<typeof listSavedCheckoutPaths>>;

function savedSourcesOmitted(inventory: SavedInventory, snapshot: LocalSnapshot) {
	return (
		inventory.omitted.some(isLocalSourcePath) ||
		inventory.paths.some((path) => isLocalSourcePath(path) && !snapshot.sources.has(path))
	);
}

async function functionDigests(
	path: string,
	bytes: Uint8Array,
	gaps: Set<Gap>,
): Promise<DirtySource["functions"]> {
	if (!isFunctionSource(path) || bytes.length > MAX_FUNCTION_SOURCE_BYTES) return null;
	try {
		const babel = await import("@babel/parser");
		const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		const plugins: ParserPlugin[] = ["decorators-legacy"];
		if (/\.[cm]?tsx?$/i.test(path)) plugins.push("typescript");
		if (/\.(?:[cm]?jsx?|tsx)$/i.test(path)) plugins.push("jsx");
		const ast: ReturnType<typeof parse> = babel.parse(source, {
			sourceType: "unambiguous",
			attachComment: false,
			plugins,
		});
		const found = new Map<string, string>();
		const add = (name: string, node: { start?: number | null; end?: number | null }) => {
			if (
				typeof node.start !== "number" ||
				typeof node.end !== "number" ||
				name.length > 128 ||
				found.has(name) ||
				found.size >= MAX_FUNCTIONS_PER_FILE
			) {
				throw new Error("Function capture exceeded its bounds");
			}
			found.set(name, sha256(source.slice(node.start, node.end)));
		};
		for (const statement of ast.program.body) {
			const node =
				statement.type === "ExportNamedDeclaration" || statement.type === "ExportDefaultDeclaration"
					? statement.declaration
					: statement;
			// The caller analyzer has no stable target for an anonymous default arrow.
			if (node?.type === "ArrowFunctionExpression") gaps.add("dirty-functions-omitted");
			if (node?.type === "FunctionDeclaration") add(node.id?.name ?? "default", node);
			if (node?.type === "VariableDeclaration") {
				for (const declaration of node.declarations) {
					if (
						declaration.id.type === "Identifier" &&
						(declaration.init?.type === "ArrowFunctionExpression" ||
							declaration.init?.type === "FunctionExpression")
					) {
						add(declaration.id.name, declaration);
					}
				}
			}
			if (node?.type === "ClassDeclaration") {
				for (const method of node.body.body) {
					if (method.type !== "ClassMethod" && method.type !== "ClassPrivateMethod") continue;
					if (node.id && !method.computed && method.key.type === "Identifier") {
						add(`${node.id.name}.${method.key.name}`, method);
					} else {
						gaps.add("dirty-functions-omitted");
					}
				}
			}
		}
		return [...found].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	} catch {
		// A syntax error, unsupported form or parser cap is an evidence gap.
		return null;
	}
}

function dirtySources(
	snapshot: LocalSnapshot,
	inventory: SavedInventory,
	tree: GitTree | undefined,
	selected?: ReadonlySet<string>,
) {
	const { indexEntries: index } = inventory;
	const present = new Set([...inventory.paths, ...inventory.omitted]);
	const paths =
		selected ?? new Set([...snapshot.sources.keys(), ...index.keys(), ...(tree?.keys() ?? [])]);
	const dirty = [];
	for (const path of [...paths].sort()) {
		if (!isLocalSourcePath(path)) continue;
		const bytes = snapshot.sources.get(path);
		const entry = index.get(path);
		const staged = tree ? tree.get(path) !== entry : null;
		const untracked = Boolean(bytes && !entry && (!tree || !tree.has(path)));
		const regular = regularBlob(entry);
		const unstaged = regular
			? bytes
				? savedBlob(bytes, regular) !== regular
				: present.has(path)
					? null
					: true
			: bytes
				? !untracked
				: null;
		if (staged || untracked || unstaged)
			dirty.push({ path, staged, unstaged, untracked, indexEntry: entry ?? null, bytes });
	}
	return dirty;
}

/** The watched file, then the staged and untracked ones: what a bounded capture reads first. */
function targetedPaths(
	{ paths, indexEntries }: SavedInventory,
	tree: GitTree | undefined,
	selector: string | undefined,
) {
	const watched = selector?.split(":")[0];
	const targeted = paths.filter(
		(path) => !indexEntries.has(path) || (tree && tree.get(path) !== indexEntries.get(path)),
	);
	return watched && isLocalSourcePath(watched) ? [watched, ...targeted] : targeted;
}

function prioritizedPaths(inventory: SavedInventory, targeted: readonly string[]) {
	const selected = new Set<string>();
	for (const path of [...targeted, ...inventory.paths]) {
		if (selected.size >= FALLBACK_SOURCE_FILES) break;
		if (isLocalSourcePath(path)) selected.add(path);
	}
	return selected;
}

function withoutBaseline(
	checkout: VerifiedCheckout,
	identity: CheckoutAtCapture | undefined,
	gap: Gap,
): HandoffEvidence {
	return {
		version: 1,
		capturedAt: Date.now(),
		worktreeId: checkout.worktreeId,
		branch: identity?.branch ?? null,
		head: identity?.head ?? null,
		dirty: [],
		gaps: [...(identity?.gaps ?? []), gap],
	};
}

/** Capture immutable branch, Git state and bounded fingerprints of saved dirty definitions. */
export async function captureHandoffEvidence(
	checkout: VerifiedCheckout,
	analyzer: LocalAnalyzer | undefined,
	signal: AbortSignal,
	selector?: string,
): Promise<HandoffEvidence> {
	if (!analyzer) return withoutBaseline(checkout, undefined, "analyzer-unavailable");
	let missing: Gap = "saved-sources-omitted";
	for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
		const before = readHandoffCheckout(checkout, analyzer, signal);
		if (!before) {
			missing = "checkout-unavailable";
			continue;
		}
		try {
			const inventory = listSavedCheckoutPaths(checkout, analyzer.reader);
			if (!inventory) continue;
			const tree = before.head
				? readHandoffCommitTree(
						checkout,
						analyzer.reader,
						before.head,
						performance.now() + GIT_READ_MS,
					)
				: new Map<string, string>();
			const gaps = new Set(before.gaps);
			if (!tree) gaps.add("history-unavailable");
			const targeted = targetedPaths(inventory, tree, selector);
			const capture = (saved: typeof inventory) =>
				captureLocalSnapshot(checkout, analyzer.reader, signal, "one-hop", saved, targeted);
			let selected: ReadonlySet<string> | undefined;
			let snapshot = await capture(inventory).catch(() => undefined);
			if (!snapshot && sameGitHead(before, readHandoffCheckout(checkout, analyzer, signal))) {
				selected = prioritizedPaths(inventory, targeted);
				const paths = inventory.paths.filter((path) => selected?.has(path));
				const omitted = inventory.omitted.filter((path) => selected?.has(path));
				snapshot = await capture({ ...inventory, paths, omitted });
				gaps.add("saved-sources-omitted");
			}
			if (!snapshot) {
				missing = "worktree-changed";
				continue;
			}
			if (savedSourcesOmitted(inventory, snapshot)) gaps.add("saved-sources-omitted");
			const dirty: DirtySource[] = [];
			let evidenceBytes = 0;
			for (const { bytes, ...file } of dirtySources(snapshot, inventory, tree, selected)) {
				signal.throwIfAborted();
				if (dirty.length >= MAX_DIRTY_FILES || !pathLimit(file.path)) {
					gaps.add("saved-sources-omitted");
					continue;
				}
				const functions = bytes ? await functionDigests(file.path, bytes, gaps) : null;
				if (bytes && !functions) gaps.add("dirty-functions-omitted");
				const entry = { ...file, digest: bytes ? sha256(bytes) : null, functions };
				let entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
				if (functions && evidenceBytes + entryBytes > MAX_DIRTY_EVIDENCE_BYTES) {
					entry.functions = null;
					entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
					gaps.add("dirty-functions-omitted");
				}
				if (evidenceBytes + entryBytes > MAX_DIRTY_EVIDENCE_BYTES) {
					gaps.add("saved-sources-omitted");
					break;
				}
				evidenceBytes += entryBytes;
				dirty.push(entry);
			}
			if (!sameGitHead(before, readHandoffCheckout(checkout, analyzer, signal))) {
				missing = "worktree-changed";
				continue;
			}
			return { ...before, version: 1, capturedAt: snapshot.capturedAt, dirty, gaps: [...gaps] };
		} catch {
			// A bounded recapture may resolve a concurrent checkout or save operation.
		}
	}
	return withoutBaseline(checkout, readHandoffCheckout(checkout, analyzer, signal), missing);
}

function captureMayHaveOmittedDirt(gap: Gap) {
	return (
		gap === "analyzer-unavailable" ||
		gap === "checkout-unavailable" ||
		gap === "history-unavailable" ||
		gap === "saved-sources-omitted" ||
		gap === "worktree-changed"
	);
}

function needsCallerFallback(gap: Gap) {
	return (
		captureMayHaveOmittedDirt(gap) ||
		gap === "baseline-unavailable" ||
		gap === "dirty-functions-omitted" ||
		gap === "source-parser-unsupported"
	);
}

function commitTree(
	checkout: VerifiedCheckout,
	reader: string,
	identity: CheckoutAtCapture,
	deadline: number,
): GitTree | undefined {
	if (identity.head) return readHandoffCommitTree(checkout, reader, identity.head, deadline);
	if (identity.gaps.includes("unborn-head")) return new Map();
}

function layerChangedAfterCapture(
	changed: boolean | null,
	entry: string | undefined,
	captured: DirtySource | undefined,
	differsFromSaved: (oid: string) => boolean | null,
) {
	if (!changed || !captured) return changed;
	if (captured.indexEntry === (entry ?? null)) return false;
	const oid = regularBlob(entry);
	const differs = oid ? differsFromSaved(oid) : entry ? null : captured.digest !== null;
	// Older checkpoints cannot disambiguate the index when it differed from both saved bytes and HEAD.
	if (
		differs &&
		captured.indexEntry === undefined &&
		captured.staged !== false &&
		captured.unstaged !== false
	)
		return null;
	return differs;
}

async function compareSavedFunctions(
	baseline: HandoffEvidence,
	snapshot: LocalSnapshot,
	inventory: SavedInventory,
	trees: { captured: GitTree | undefined; current: GitTree | undefined },
	readBlobs: (ids: ReadonlySet<string>) => ReadonlyMap<string, Buffer> | undefined,
	gaps: Set<Gap>,
	signal: AbortSignal,
) {
	const dirty = new Map(baseline.dirty.map((file) => [file.path, file]));
	const present = new Set([...inventory.paths, ...inventory.omitted]);
	const captureComplete = !baseline.gaps.some(captureMayHaveOmittedDirt);
	const paths = new Set(dirty.keys());
	if (captureComplete && trees.captured) {
		for (const path of trees.captured.keys()) paths.add(path);
		for (const path of snapshot.sources.keys()) paths.add(path);
		// A newly staged or committed source can already be missing from the saved worktree.
		for (const tree of [inventory.indexEntries, trees.current]) {
			if (!tree || tree === trees.captured) continue;
			for (const [path, entry] of tree) if (!paths.has(path) && regularBlob(entry)) paths.add(path);
		}
	}
	const ids = new Set<string>();
	const layerIds = new Set<string>();
	const candidates = [];
	for (const path of paths) {
		signal.throwIfAborted();
		if (!isLocalSourcePath(path)) continue;
		const captured = dirty.get(path);
		const bytes = snapshot.sources.get(path);
		const previousEntry = trees.captured?.get(path);
		const previousBlob = regularBlob(previousEntry);
		if (
			(!bytes && present.has(path)) ||
			(captured?.digest === null && !captureComplete) ||
			(!captured && previousEntry && !previousBlob)
		) {
			gaps.add("saved-sources-omitted");
			continue;
		}
		// A checkpoint's saved bytes supersede its Git tree for paths dirty at capture.
		const unchanged = captured
			? (bytes ? sha256(bytes) : null) === captured.digest
			: bytes
				? previousBlob && savedBlob(bytes, previousBlob) === previousBlob
				: !previousEntry;
		const indexEntry = inventory.indexEntries.get(path);
		const headEntry = trees.current?.get(path);
		const staged = trees.current ? headEntry !== indexEntry : null;
		const committed = trees.captured && trees.current ? previousEntry !== headEntry : null;
		// The working bytes may be unchanged after an earlier staged edit was unstaged.
		const indexRestored =
			staged === false &&
			committed === false &&
			captured?.indexEntry !== undefined &&
			captured.indexEntry !== (indexEntry ?? null);
		if (unchanged && !staged && !committed && !indexRestored) continue;
		const changedLayers = (differsFromSaved: (oid: string) => boolean | null) => ({
			staged: layerChangedAfterCapture(staged, indexEntry, captured, differsFromSaved),
			committed: layerChangedAfterCapture(committed, headEntry, captured, differsFromSaved),
		});
		const matchingSaveLayers = unchanged
			? changedLayers((oid) => !bytes || savedBlob(bytes, oid) !== oid)
			: undefined;
		if (
			matchingSaveLayers &&
			!matchingSaveLayers.staged &&
			!matchingSaveLayers.committed &&
			!indexRestored
		) {
			if (matchingSaveLayers.staged === null || matchingSaveLayers.committed === null)
				gaps.add("history-unavailable");
			continue;
		}
		if (candidates.length >= MAX_DIRTY_FILES || !pathLimit(path)) {
			gaps.add("saved-sources-omitted");
			continue;
		}
		if (!unchanged && !captured && previousBlob && isFunctionSource(path)) ids.add(previousBlob);
		if (!unchanged && captured) {
			const stagedBlob = staged && captured.indexEntry !== indexEntry && regularBlob(indexEntry);
			const committedBlob =
				committed && captured.indexEntry !== headEntry && regularBlob(headEntry);
			if (stagedBlob) layerIds.add(stagedBlob);
			if (committedBlob) layerIds.add(committedBlob);
		}
		candidates.push({
			path,
			bytes,
			captured,
			previousBlob,
			indexEntry,
			headEntry,
			matchingSaveLayers,
			changedLayers,
		});
	}
	// Allocate the blob budget to function baselines before optional Git layer evidence.
	for (const id of layerIds) ids.add(id);
	const blobs = new Map(readBlobs(ids));
	for (const [id, bytes] of blobs) if (savedBlob(bytes, id) !== id) blobs.delete(id);
	if (ids.size !== blobs.size) gaps.add("history-unavailable");
	const changedFunctions: string[] = [];
	const removedFunctions: string[] = [];
	const fileChanges: FileChange[] = [];
	let evidenceBytes = 0;
	for (const {
		path,
		bytes,
		captured,
		previousBlob,
		indexEntry,
		headEntry,
		matchingSaveLayers,
		changedLayers,
	} of candidates) {
		signal.throwIfAborted();
		const indexBlob = regularBlob(indexEntry);
		fileChanges.push({
			path,
			...(matchingSaveLayers ??
				changedLayers((oid) => {
					const blob = blobs.get(oid);
					return blob ? sha256(blob) !== captured?.digest : null;
				})),
			unstaged: indexBlob
				? !bytes || savedBlob(bytes, indexBlob) !== indexBlob
				: indexEntry || (bytes && !trees.current)
					? null
					: Boolean(bytes && headEntry),
			untracked: bytes && !indexEntry ? (trees.current ? !headEntry : null) : false,
		});
		if (matchingSaveLayers) continue;
		if (!isFunctionSource(path)) {
			gaps.add("source-parser-unsupported");
			continue;
		}
		const previousBytes = previousBlob ? blobs.get(previousBlob) : undefined;
		const previous = captured
			? captured.digest === null
				? []
				: captured.functions
			: previousBlob
				? previousBytes && (await functionDigests(path, previousBytes, gaps))
				: [];
		const current = bytes ? await functionDigests(path, bytes, gaps) : [];
		if (!previous || !current) {
			gaps.add("dirty-functions-omitted");
			continue;
		}
		const before = new Map(previous);
		const after = new Map(current);
		const changed = [...after].filter(([name, digest]) => before.get(name) !== digest);
		const removed = [...before.keys()]
			.filter((name) => !after.has(name))
			.map((name) => `${path}:${name}`);
		const qualified = [...changed.map(([name]) => `${path}:${name}`), ...removed];
		const fileEvidenceBytes = Buffer.byteLength(JSON.stringify([qualified, removed]));
		if (evidenceBytes + fileEvidenceBytes > MAX_DIRTY_EVIDENCE_BYTES) {
			gaps.add("dirty-functions-omitted");
			continue;
		}
		evidenceBytes += fileEvidenceBytes;
		changedFunctions.push(...qualified);
		removedFunctions.push(...removed);
	}
	return {
		changedFunctions: changedFunctions.sort(),
		removedFunctions: removedFunctions.sort(),
		fileChanges: fileChanges.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
	};
}

function matchesLocation(
	{ uid, file, name }: LocalAnalysisResult["targets"][number],
	repoSlug: string,
	snapshot: LocalSnapshot,
) {
	return uid === `${repoSlug}:${file}:${name}` && snapshot.sources.has(file);
}

async function queryHandoffCallers(
	analyzer: LocalAnalyzer,
	snapshot: LocalSnapshot,
	repoSlug: string,
	changedTargets: readonly string[],
	fallbackSelector: string | undefined,
	gaps: Set<Gap>,
	signal: AbortSignal,
): Promise<HandoffCaller[]> {
	const selectors = new Set(changedTargets);
	if (fallbackSelector) selectors.add(fallbackSelector);
	if (selectors.size > MAX_CALLER_QUERIES) gaps.add("caller-analysis-incomplete");
	const callers: HandoffCaller[] = [];
	const oneHop = analyzer.oneHopCallersV1;
	const { omittedSources, ...ordinarySnapshot } = snapshot;
	// The older wire format has no omitted-path list.
	const querySnapshot = oneHop
		? snapshot
		: {
				...ordinarySnapshot,
				incomplete: snapshot.incomplete || Boolean(omittedSources?.some(isLocalSourcePath)),
			};
	for (const selector of [...selectors].slice(0, MAX_CALLER_QUERIES)) {
		const targetUid = `${repoSlug}:${selector}`;
		let result: LocalAnalysisResult;
		try {
			result = await runLocalAnalyzer(
				analyzer,
				querySnapshot,
				repoSlug,
				{ entity: targetUid, entityType: "function", depth: 1, ...(oneHop && { oneHop }) },
				signal,
			);
		} catch {
			gaps.add("caller-analysis-unavailable");
			if (signal.aborted) break;
			continue;
		}
		if (result.status === "ambiguous") {
			gaps.add("caller-target-ambiguous");
			continue;
		}
		if (result.status === "incomplete") {
			gaps.add("caller-analysis-incomplete");
			continue;
		}
		const [target] = result.targets;
		if (
			result.status === "missing" ||
			result.targets.length !== 1 ||
			target?.uid !== targetUid ||
			!matchesLocation(target, repoSlug, snapshot)
		) {
			gaps.add("caller-target-unavailable");
			continue;
		}
		const identities = new Set(result.callers.map(({ uid }) => uid));
		if (
			result.depth !== 1 ||
			result.coverage !== "complete" ||
			(result.status === "empty") !== (result.callers.length === 0) ||
			identities.size !== result.callers.length ||
			result.callers.some((row) => row.depth !== 1 || !matchesLocation(row, repoSlug, snapshot))
		) {
			gaps.add("caller-analysis-incomplete");
			continue;
		}
		for (const { uid, name, file, module, depth, line, callLines } of result.callers) {
			callers.push({
				uid,
				name,
				file,
				module,
				depth,
				targetUid,
				...(oneHop && { line, callLines }),
			});
		}
	}
	return callers;
}

/** Run the current saved-worktree caller analyzer after the caller authorizes this exact resume. */
export async function resumeHandoffEvidence(
	checkout: VerifiedCheckout,
	analyzer: LocalAnalyzer | undefined,
	baseline: HandoffEvidence | undefined,
	selector: string | undefined,
	signal: AbortSignal,
	confirm?: () => Promise<boolean>,
): Promise<HandoffAnalysis> {
	const before = readHandoffCheckout(checkout, analyzer, signal);
	const noDelta = { changedFunctions: [], removedFunctions: [], fileChanges: [] };
	const empty = {
		head: before?.head ?? null,
		baselineHead: null,
		...noDelta,
		callers: [],
	};
	if (!analyzer) return { ...empty, gaps: ["analyzer-unavailable"] };
	if (!before) return { ...empty, gaps: ["checkout-unavailable"] };
	const matched =
		baseline?.version === 1 &&
		baseline.branch === before.branch &&
		baseline.worktreeId === before.worktreeId;
	const gaps = new Set<Gap>([
		...before.gaps,
		...(matched ? baseline.gaps : (["baseline-unavailable"] as const)),
	]);
	const current = { ...empty, baselineHead: matched ? baseline.head : null };
	const deadline = performance.now() + RESUME_ANALYSIS_MS;
	const analysisSignal = AbortSignal.any([signal, AbortSignal.timeout(RESUME_ANALYSIS_MS)]);
	const capture = async (active: AbortSignal, limit: number) => {
		const inventory = listSavedCheckoutPaths(checkout, analyzer.reader, limit);
		if (!inventory) throw new Error("Worktree inventory unavailable");
		const snapshot = await captureLocalSnapshot(
			checkout,
			analyzer.reader,
			active,
			"one-hop",
			inventory,
			[
				...targetedPaths(inventory, undefined, selector),
				...(matched ? baseline.dirty.map(({ path }) => path) : []),
			],
		);
		return { inventory, snapshot };
	};
	const historyDeadline = () => Math.min(deadline, performance.now() + GIT_READ_MS);
	let saved: Awaited<ReturnType<typeof capture>> | undefined;
	let delta: Pick<HandoffAnalysis, "changedFunctions" | "removedFunctions" | "fileChanges"> =
		noDelta;
	let callers: HandoffCaller[] = [];
	try {
		saved = await capture(analysisSignal, deadline);
		const { inventory, snapshot } = saved;
		if (savedSourcesOmitted(inventory, snapshot)) gaps.add("saved-sources-omitted");
		if (matched) {
			const captured = commitTree(checkout, analyzer.reader, baseline, historyDeadline());
			const head =
				baseline.head === before.head && captured
					? captured
					: commitTree(checkout, analyzer.reader, before, historyDeadline());
			if (!captured || !head) gaps.add("history-unavailable");
			delta = await compareSavedFunctions(
				baseline,
				snapshot,
				inventory,
				{ captured, current: head },
				(ids) =>
					readHandoffBlobs(
						checkout,
						analyzer.reader,
						ids,
						MAX_FUNCTION_SOURCE_BYTES,
						historyDeadline(),
					),
				gaps,
				analysisSignal,
			);
		}
		const removed = new Set(delta.removedFunctions);
		const targets = delta.changedFunctions.filter((target) => !removed.has(target));
		const fallback =
			selector && !removed.has(selector) && [...gaps].some(needsCallerFallback)
				? selector
				: undefined;
		callers = await queryHandoffCallers(
			analyzer,
			snapshot,
			checkout.repoSlug,
			targets,
			fallback,
			gaps,
			analysisSignal,
		);
	} catch (error) {
		if (!saved) {
			gaps.add("saved-sources-omitted");
			if (error instanceof Error && /Worktree (?:identity )?changed/.test(error.message))
				gaps.add("worktree-changed");
		} else {
			gaps.add("dirty-functions-omitted");
		}
		gaps.add("caller-analysis-unavailable");
	}
	if (confirm && !(await confirm().catch(() => false)))
		return { ...empty, head: null, gaps: ["authority-changed"] };
	let stable = true;
	if (saved) {
		try {
			const checked = await capture(
				AbortSignal.any([signal, AbortSignal.timeout(GIT_READ_MS)]),
				performance.now() + GIT_READ_MS,
			);
			const index = saved.inventory.indexEntries;
			const checkedIndex = checked.inventory.indexEntries;
			stable =
				saved.snapshot.fingerprint === checked.snapshot.fingerprint &&
				index.size === checkedIndex.size &&
				[...index].every(([path, entry]) => checkedIndex.get(path) === entry);
		} catch {
			stable = false;
		}
	}
	if (!stable || !sameGitHead(before, readHandoffCheckout(checkout, analyzer, signal))) {
		gaps.add("worktree-changed");
		return { ...current, gaps: [...gaps] };
	}
	return { ...current, ...delta, capturedAt: saved?.snapshot.capturedAt, callers, gaps: [...gaps] };
}
