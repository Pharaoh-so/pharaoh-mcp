import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

// BUNDLE_LIMIT bounds the base64 JSON of MEMORY_RUNTIME_FILES at build time and whenever
// we inspect an extracted package or installed pin. Keep the same order for all three.
// Includes the shared credential lock, durable capture queue and sign-in-bound undo receipts.
// Raise it only with the cause stated in the PR, keeping at least 10% headroom.
// FILE_LIMIT separately bounds re-reading each installed file.
// These artifact bounds are independent of memory capture and diagnostic limits.
export const BUNDLE_LIMIT = 624 * 1024;
const FILE_LIMIT = 256 * 1024;
export const LEGACY_MEMORY_RUNTIME_FILES = [
	"execute-turn.mjs",
	"hook-config.mjs",
	"hook-events.mjs",
	"local.mjs",
	"memory-api.mjs",
	"pharaoh-memory-hook.mjs",
	"pharaoh-memory.mjs",
	"user-target.mjs",
	"runtime/credentials.js",
	"runtime/package.json",
	"runtime/refresh.js",
];
export const MEMORY_RUNTIME_FILES = [
	...LEGACY_MEMORY_RUNTIME_FILES,
	"bundle.mjs",
	"capture.mjs",
	"change-review.mjs",
	"change-review-proof.mjs",
	"runtime/feed-signin.mjs",
	"runtime/pharaoh-tls.mjs",
	"client-settings.mjs",
	"diagnostics-collector.mjs",
	"diagnostics-sender.mjs",
	"graph-cues.mjs",
	"install-scope.mjs",
	"preferences.mjs",
	"route-grep.mjs",
];
/**
 * The change review was removed, but its two names stay in the list as one-line files. Releases up
 * to 0.3.151 check a Codex pin against this exact list: without them, going back to one repairs nothing.
 */
const RETIRED_FILES = ["change-review.mjs", "change-review-proof.mjs"];

function digest(files) {
	return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

// Check the opened file before allocation. The extra byte catches growth during the read.
export function readBoundedFile(path, limit, stat = lstatSync(path)) {
	if (!stat.isFile()) throw new Error("Invalid installed memory bundle.");
	if (stat.size > limit) throw new Error("Project memory bundle is oversized.");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const opened = fstatSync(fd);
		if (
			!opened.isFile() ||
			opened.ino !== stat.ino ||
			opened.dev !== stat.dev ||
			opened.size !== stat.size ||
			opened.ctimeMs !== stat.ctimeMs
		)
			throw new Error("Memory bundle changed during inspection.");
		const bytes = Buffer.alloc(opened.size + 1);
		if (readSync(fd, bytes, 0, bytes.length, 0) !== opened.size)
			throw new Error("Memory bundle changed during inspection.");
		return bytes.subarray(0, opened.size);
	} finally {
		closeSync(fd);
	}
}

function readInventory(names, read) {
	let remaining =
		BUNDLE_LIMIT - 1 - Buffer.byteLength(JSON.stringify(names.map((name) => [name, ""])));
	return names.map((name) => {
		// Four remaining base64 characters can hold at most three source bytes.
		const limit = Math.min(FILE_LIMIT, Math.floor(remaining / 4) * 3);
		const content = read(name, limit).toString("base64");
		remaining -= content.length;
		if (remaining < 0) throw new Error("Project memory bundle is oversized.");
		return [name, content];
	});
}

// These modules share conversation state with saved-worktree analysis. Both
// dispatch and upgrade must agree on which pinned copies can still use it.
const GUARDED_MEMORY_FILES = [
	"local.mjs",
	"diagnostics-collector.mjs",
	"memory-api.mjs",
	"hook-events.mjs",
	"execute-turn.mjs",
	"pharaoh-memory-hook.mjs",
];

export function guardedMemoryMatches(source, readInstalled) {
	return GUARDED_MEMORY_FILES.every((name) =>
		readInstalled(name)?.equals(readBoundedFile(new URL(name, source), FILE_LIMIT)),
	);
}

// A release can retire a pin even when its conversation guards are unchanged.
const INCOMPATIBLE_PINS = new Set();

// Releases added these files together, newest first. Walk back only whole
// additions, preserving the original JSON order. A missing file from a newer
// receipt still fails its digest check, even at an exact inventory boundary.
function installedInventory(directory) {
	let inventory = MEMORY_RUNTIME_FILES;
	for (const added of [
		["runtime/pharaoh-tls.mjs"],
		["change-review.mjs", "change-review-proof.mjs", "runtime/feed-signin.mjs"],
		["install-scope.mjs"],
		["client-settings.mjs"],
		["capture.mjs"],
		["diagnostics-collector.mjs", "diagnostics-sender.mjs"],
		["bundle.mjs", "graph-cues.mjs", "preferences.mjs", "route-grep.mjs"],
	]) {
		if (added.some((name) => lstatSync(join(directory, name), { throwIfNoEntry: false })))
			return inventory;
		inventory = inventory.filter((name) => !added.includes(name));
	}
	return LEGACY_MEMORY_RUNTIME_FILES;
}

// Every required file is checked by name below. Count entries too so an extra file
// cannot change how Node loads this closure. Stop at the first surplus entry.
function checkInventorySize(directory) {
	let remaining = MEMORY_RUNTIME_FILES.length + 1; // includes the runtime directory
	for (const path of [directory, join(directory, "runtime")]) {
		const dir = opendirSync(path);
		try {
			while (dir.readSync())
				if (--remaining < 0) throw new Error("Invalid installed memory bundle.");
		} finally {
			dir.closeSync();
		}
	}
}

/** Verify the receipt against the entire immutable closure before retaining or
 * moving a pin. 0.3.105 and 0.3.115 used this same ordered inventory. */
export function compatibleMemoryPin(
	root,
	pin,
	packageRoot = new URL("../", import.meta.url),
	exact = false,
) {
	if (!/^[a-f0-9]{64}$/.test(pin)) throw new Error("Invalid memory pin.");
	const directory = join(root, pin);
	privateMemoryPath(root, true);
	privateMemoryPath(directory, true);
	privateMemoryPath(join(directory, "runtime"), true);
	// A valid earlier inventory can be replaced, never retained on the
	// strength of only the subset of guards it happened to include.
	if (exact) checkInventorySize(directory);
	const inventory = exact ? MEMORY_RUNTIME_FILES : installedInventory(directory);
	const guards = new Map();
	const files = readInventory(inventory, (name, limit) => {
		const path = join(directory, name);
		const stat = privateMemoryPath(path, false);
		if (stat.nlink !== 1) throw new Error("Invalid installed memory bundle.");
		const bytes = readBoundedFile(path, limit, stat);
		if (GUARDED_MEMORY_FILES.includes(name)) guards.set(name, bytes);
		return bytes;
	});
	if (digest(files) !== pin) throw new Error("Installed memory bundle does not match its pin.");
	return (
		inventory === MEMORY_RUNTIME_FILES &&
		!INCOMPATIBLE_PINS.has(pin) &&
		guardedMemoryMatches(new URL("project-memory/", packageRoot), (name) => guards.get(name))
	);
}

export function privateMemoryPath(path, directory) {
	const stat = lstatSync(path);
	if (
		(directory ? !stat.isDirectory() : !stat.isFile()) ||
		stat.uid !== process.getuid?.() ||
		(stat.mode & 0o077) !== 0
	) {
		throw new Error("Project memory needs a regular owner-private bundle path.");
	}
	return stat;
}

/** Read only the executable closure from the installed npm package. */
export function packagedMemoryBundle(packageRoot = new URL("../", import.meta.url)) {
	const files = readInventory(MEMORY_RUNTIME_FILES, (name, limit) => {
		if (name === "runtime/package.json") return Buffer.from('{"type":"module"}\n');
		if (RETIRED_FILES.includes(name)) return Buffer.from("// Removed. Older releases list it.\n");
		const location = name.startsWith("runtime/")
			? new URL(name.endsWith(".mjs") ? name : `dist/${name.slice(8)}`, packageRoot)
			: new URL(`${name === "route-grep.mjs" ? "hooks" : "project-memory"}/${name}`, packageRoot);
		const stat = lstatSync(location, { throwIfNoEntry: false });
		if (!stat) throw new Error("The Pharaoh package is missing its project memory runtime.");
		const bytes = readBoundedFile(location, limit, stat);
		if (name === "runtime/refresh.js" && !bytes.includes("function originBoundRefresh("))
			throw new Error("The packaged refresh helper is incompatible with project memory.");
		return bytes;
	});
	return { sha256: digest(files), files };
}

export function installMemoryBundle(root, target, bundle) {
	// Check the nearest existing parent before creating anything, including a
	// requested path whose parent is a symlink into the checkout.
	let parent = root;
	for (;;) {
		try {
			const resolved = join(realpathSync(parent), relative(parent, root));
			const within = target ? relative(target, resolved) : "..";
			if (!within || (!within.startsWith("../") && within !== "..")) {
				throw new Error("Install the project memory bundle outside the enrolled checkout.");
			}
			break;
		} catch (error) {
			if (error.code !== "ENOENT" || parent === dirname(parent)) throw error;
			parent = dirname(parent);
		}
	}
	mkdirSync(root, { recursive: true, mode: 0o700 });
	privateMemoryPath(root, true);
	const destination = join(realpathSync(root), bundle.sha256);
	function verifyExisting() {
		try {
			privateMemoryPath(destination, true);
		} catch (error) {
			if (error.code === "ENOENT") return false;
			throw error;
		}
		privateMemoryPath(join(destination, "runtime"), true);
		for (const [name, content] of bundle.files) {
			const path = join(destination, name);
			const stat = privateMemoryPath(path, false);
			if (
				stat.size !== Buffer.byteLength(content, "base64") ||
				stat.size > FILE_LIMIT ||
				readBoundedFile(path, FILE_LIMIT, stat).toString("base64") !== content
			) {
				throw new Error(
					"Installed project memory bundle was modified. Remove it before reinstalling.",
				);
			}
		}
		return true;
	}
	if (verifyExisting()) return destination;
	const staging = mkdtempSync(join(root, ".memory-client-"));
	try {
		mkdirSync(join(staging, "runtime"), { mode: 0o700 });
		for (const [name, content] of bundle.files) {
			writeFileSync(join(staging, name), Buffer.from(content, "base64"), {
				flag: "wx",
				mode: 0o600,
			});
		}
		try {
			renameSync(staging, destination);
		} catch (error) {
			if (!["EEXIST", "ENOTEMPTY"].includes(error.code) || !verifyExisting()) throw error;
		}
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return destination;
}

/** Derive a hook executable path from the reviewed installation, never from cwd. */
export function bundledHook(root) {
	return join(root, "pharaoh-memory-hook.mjs");
}
