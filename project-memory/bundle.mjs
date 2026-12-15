import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

// BUNDLE_LIMIT bounds the base64 JSON of MEMORY_RUNTIME_FILES. It is a release-time tripwire,
// not a runtime budget: the input is this package's own fixed file list, checked when the
// package is built (stamp-build.mjs), and the hook imports each module only when an event needs
// it, so the total costs neither hook start time nor install size. It catches a large vendored,
// generated or minified file entering the readable hook code installed under ~/.pharaoh.
// Includes the shared credential lock, durable capture queue and sign-in-bound undo receipts.
// Raise it only with the cause stated in the PR, keeping at least 10% headroom.
// FILE_LIMIT separately bounds re-reading each installed file.
// These artifact bounds are independent of memory capture and diagnostic limits.
export const BUNDLE_LIMIT = 544 * 1024;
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

function digest(files) {
	return createHash("sha256").update(JSON.stringify(files)).digest("hex");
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
		readInstalled(name)?.equals(readFileSync(new URL(name, source))),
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

/** Verify the receipt against the entire immutable closure before retaining or
 * moving a pin. 0.3.105 and 0.3.115 used this same ordered inventory. */
export function compatibleMemoryPin(root, pin, packageRoot = new URL("../", import.meta.url)) {
	if (!/^[a-f0-9]{64}$/.test(pin)) throw new Error("Invalid memory pin.");
	const directory = join(root, pin);
	privateMemoryPath(root, true);
	privateMemoryPath(directory, true);
	privateMemoryPath(join(directory, "runtime"), true);
	// A valid earlier inventory can be replaced, never retained on the
	// strength of only the subset of guards it happened to include.
	const inventory = installedInventory(directory);
	const guards = new Map();
	let total = Buffer.byteLength(JSON.stringify(inventory.map((name) => [name, ""])));
	const files = inventory.map((name) => {
		const path = join(directory, name);
		const stat = privateMemoryPath(path, false);
		total += 4 * Math.ceil(stat.size / 3);
		if (stat.size > FILE_LIMIT || total >= BUNDLE_LIMIT || stat.nlink !== 1)
			throw new Error("Invalid installed memory bundle.");
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const opened = fstatSync(fd);
			const bytes = Buffer.alloc(stat.size + 1);
			if (
				opened.ino !== stat.ino ||
				opened.dev !== stat.dev ||
				readSync(fd, bytes, 0, bytes.length, 0) !== stat.size
			)
				throw new Error("Memory bundle changed during inspection.");
			const content = bytes.subarray(0, stat.size);
			if (GUARDED_MEMORY_FILES.includes(name)) guards.set(name, content);
			return [name, content.toString("base64")];
		} finally {
			closeSync(fd);
		}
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
	const files = MEMORY_RUNTIME_FILES.map((name) => {
		let bytes;
		if (name === "runtime/package.json") {
			bytes = Buffer.from('{"type":"module"}\n');
		} else {
			const location = name.startsWith("runtime/")
				? new URL(name.endsWith(".mjs") ? name : `dist/${name.slice(8)}`, packageRoot)
				: new URL(`${name === "route-grep.mjs" ? "hooks" : "project-memory"}/${name}`, packageRoot);
			try {
				bytes = readFileSync(location);
			} catch {
				throw new Error("The Pharaoh package is missing its project memory runtime.");
			}
			if (name === "runtime/refresh.js" && !bytes.includes("function originBoundRefresh(")) {
				throw new Error("The packaged refresh helper is incompatible with project memory.");
			}
		}
		return [name, bytes.toString("base64")];
	});
	const sha256 = digest(files);
	if (Buffer.byteLength(JSON.stringify(files)) >= BUNDLE_LIMIT)
		throw new Error("Project memory bundle is oversized.");
	return { sha256, files };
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
			if (
				privateMemoryPath(path, false).size > FILE_LIMIT ||
				readFileSync(path).toString("base64") !== content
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
