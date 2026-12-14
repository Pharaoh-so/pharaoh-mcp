/** Verify a project move against the commit, staged changes and saved files in each checkout. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ProjectEditProof } from "../project-memory/handoff-portable.mjs";
import type { VerifiedCheckout } from "./local/dispatch.js";
import {
	fingerprintProjectBatch,
	listProjectCheckoutPaths,
	readHandoffBlobs,
	readHandoffCommitTree,
	readHandoffGitHead,
} from "./local/scope.js";

interface SourceIdentity {
	repo: string;
	branch: string;
	head: string;
}

const MAX_PATHS = 25_000;
const MAX_CHANGES = 64;
const MAX_FILE_BYTES = 1_000_000;

// Confined reads reject links, unsupported files and changes during a read. Bracket
// the whole scan with identities so the observed Git mode belongs to those bytes.
function identity(root: string, path: string) {
	const info = lstatSync(join(root, path), { bigint: true, throwIfNoEntry: false });
	if (!info) return null;
	if (!info.isFile() || info.nlink !== 1n || info.size > BigInt(MAX_FILE_BYTES)) return;
	return {
		device: info.dev,
		inode: info.ino,
		mode: info.mode,
		size: Number(info.size),
		mtime: info.mtimeNs,
		ctime: info.ctimeNs,
	};
}

function pathAllowed(path: string) {
	return (
		!/[\\\p{C}\ufffd]/u.test(path) &&
		path
			.split("/")
			.every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
	);
}

// Include ignored dependencies without reading their contents or following
// directory links during the walk. Every symlink must resolve inside this root.
function independentFiles(root: string, deadline: number) {
	const timeout = Math.ceil(deadline - performance.now());
	if (timeout <= 0) return false;
	const result = spawnSync(
		"/usr/bin/find",
		["-P", ".", "(", "-type", "f", "-links", "+1", "-o", "-type", "l", ")", "-print0"],
		{
			cwd: root,
			env: { LC_ALL: "C" },
			maxBuffer: 4 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
			timeout,
			killSignal: "SIGKILL",
		},
	);
	if (result.error || result.status !== 0) return false;
	const output = result.stdout.toString("utf8");
	if (!output) return true;
	if (output.includes("\ufffd") || !output.endsWith("\0")) return false;
	const device = lstatSync(root).dev;
	for (const name of output.slice(0, -1).split("\0")) {
		const path = join(root, name);
		if (performance.now() >= deadline || !lstatSync(path).isSymbolicLink()) return false;
		const target = realpathSync.native(path);
		if (!target.startsWith(`${root}/`) || target.includes("\ufffd")) return false;
		const info = lstatSync(target);
		if (info.dev !== device || !(info.isDirectory() || (info.isFile() && info.nlink === 1)))
			return false;
	}
	return true;
}

/**
 * Prove a complete eligible worktree, including paths absent from the index or disk.
 * Git runs only against an isolated metadata projection. No attributes, repository
 * filters, fsmonitor or hooks are needed. An incomplete observation cannot certify a move.
 */
export function readProjectEditProof(
	checkout: VerifiedCheckout,
	reader: string,
	expected: SourceIdentity,
	required: readonly string[],
	deadline = performance.now() + 12_000,
): ProjectEditProof | undefined {
	if (process.platform === "win32" || expected.repo.toLowerCase() !== checkout.repoSlug) return;
	try {
		const current = readHandoffGitHead(checkout, reader, deadline);
		if (!current?.head || current.head !== expected.head || current.branch !== expected.branch)
			return;
		const tree = readHandoffCommitTree(checkout, reader, current.head, deadline);
		const inventory = listProjectCheckoutPaths(checkout, reader, deadline);
		if (!tree || !inventory || inventory.omitted.length) return;
		const index = inventory.indexEntries;
		const listed = new Set([...tree.keys(), ...index.keys(), ...inventory.paths]);
		const paths = new Set([...listed, ...required]);
		if (paths.size > MAX_PATHS) return;
		const algorithm = expected.head.length === 40 ? "sha1" : "sha256";
		const valid = (entry: string | null) =>
			entry === null ||
			(entry.length === expected.head.length + 7 && /^100(?:644|755) [a-f0-9]+$/.test(entry));
		const staged = new Set<string>();
		const observed = new Map<string, ReturnType<typeof identity>>();
		const changes: ProjectEditProof["changes"] = [];
		const digest = createHash("sha256");
		const batches: string[][] = [[]];
		let batchSize = 0;
		let totalSize = 0;
		for (const path of [...paths].sort()) {
			if (performance.now() >= deadline || !pathAllowed(path)) return;
			const original = tree.get(path) ?? null;
			const entry = index.get(path) ?? null;
			if (!valid(original) || !valid(entry)) return;
			if (entry && original !== entry) staged.add(entry.slice(7));
			const state = identity(checkout.root, path);
			if (state === undefined || (state && !listed.has(path))) return;
			observed.set(path, state);
			const size = (state?.size ?? 0) + 5;
			totalSize += size;
			if (totalSize > 128 * 1024 * 1024) return;
			if (batchSize + size > 8 * 1024 * 1024 || batches[batches.length - 1].length >= 512) {
				batches.push([]);
				batchSize = 0;
			}
			batches[batches.length - 1].push(path);
			batchSize += size;
		}
		if (staged.size > MAX_CHANGES) return;
		// A staged object name alone cannot prove the corresponding object is present.
		const blobs = readHandoffBlobs(checkout, reader, staged, MAX_FILE_BYTES, deadline);
		if (!blobs || blobs.size !== staged.size) return;
		for (const [id, bytes] of blobs) {
			if (createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== id)
				return;
		}
		for (const batch of batches) {
			const files = fingerprintProjectBatch(checkout, reader, batch, algorithm, deadline);
			if (!files) return;
			for (const path of batch) {
				const file = files.get(path);
				const state = observed.get(path);
				if (file === undefined || state === undefined || (file === null) !== (state === null))
					return;
				// A signed historical ref may be absent after a committed rename.
				// The confined reader must confirm absence. Only listed paths enter
				// the digest, including when the initial scan precedes ref selection.
				if (!listed.has(path)) continue;
				const mode = state && state.mode & 0o100n ? "100755" : "100644";
				const saved = file && `${mode} ${file.digest}`;
				const head = tree.get(path) ?? null;
				const stage = index.get(path) ?? null;
				digest.update(JSON.stringify([path, head, stage, saved]));
				if (stage !== head || (file && `${mode} ${file.blob}`) !== stage)
					changes.push({ path, head, index: stage, saved });
				if (changes.length > MAX_CHANGES) return;
			}
		}
		if (
			!independentFiles(checkout.root, deadline) ||
			!isDeepStrictEqual(inventory, listProjectCheckoutPaths(checkout, reader, deadline)) ||
			!isDeepStrictEqual(current, readHandoffGitHead(checkout, reader, deadline))
		)
			return;
		for (const [path, state] of observed) {
			if (performance.now() >= deadline || !isDeepStrictEqual(state, identity(checkout.root, path)))
				return;
		}
		return { digest: digest.digest("hex"), paths: listed.size, changes };
	} catch {
		return undefined;
	}
}
