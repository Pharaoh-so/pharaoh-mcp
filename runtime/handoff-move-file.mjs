import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_FILE = 12 * 1024;
const nofollow = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const stats = { bigint: true };
const inode = (stat) => `${stat.dev}/${stat.ino}`;
const revision = (stat) => `${inode(stat)}/${stat.size}/${stat.ctimeNs}/${stat.mtimeNs}`;

function check(ok) {
	if (!ok) throw new Error("Transfer file unavailable.");
}

function boundedRead(fd, limit) {
	const bytes = Buffer.alloc(limit + 1);
	let used = 0;
	while (used <= limit) {
		const n = readSync(fd, bytes, used, bytes.length - used, null);
		if (!n) return bytes.subarray(0, used);
		used += n;
	}
	throw new Error("Transfer exceeds its size limit.");
}

// Node lacks linkat/openat. In the short-lived worker the kernel pins "." to the
// selected directory. A rename cannot redirect a relative read, link or cleanup.
function directoryAction({ chain, name, action, previous, contents, expiresAt, ownerOnly }) {
	check(name === basename(name) && name !== "." && name !== ".." && name.length);
	const checkLocation = () => {
		let here = ".";
		for (let i = chain.length - 1; i >= 0; i--) {
			const entry = chain[i];
			check(inode(statSync(here, stats)) === entry.id);
			if (i > 0) {
				here = join(here, "..");
				const named = lstatSync(join(here, entry.name), stats);
				check(named.isDirectory() && inode(named) === entry.id);
			}
		}
		check(inode(fstatSync(3, stats)) === inode(statSync(".", stats)));
	};
	checkLocation();
	const named = lstatSync(name, { ...stats, throwIfNoEntry: false });
	if (action === "read" || action === "check") {
		check(named?.isFile() && named.nlink === 1n && named.size > 0n && named.size <= MAX_FILE);
		const privateInput = (stat) =>
			!ownerOnly || (stat.uid === BigInt(process.geteuid()) && (stat.mode & 0o077n) === 0n);
		check(privateInput(named));
		if (action === "check") {
			check(revision(named) === previous);
			return {};
		}
		const fd = openSync(name, nofollow | constants.O_RDONLY);
		try {
			const opened = fstatSync(fd, stats);
			check(privateInput(opened) && revision(named) === revision(opened));
			const bytes = boundedRead(fd, MAX_FILE);
			check(privateInput(fstatSync(fd, stats)));
			check(
				BigInt(bytes.length) === named.size && revision(named) === revision(lstatSync(name, stats)),
			);
			checkLocation();
			return { contents: bytes.toString("base64"), revision: revision(named) };
		} finally {
			closeSync(fd);
		}
	}
	const parent = fstatSync(3);
	// In a shared writable folder, only sticky ownership protects a staged
	// name from replacement by another user before its exclusive link.
	check(
		(parent.uid === process.getuid() || parent.uid === 0) &&
			(!(parent.mode & 0o022) || parent.mode & 0o1000),
	);
	check(!named);
	if (action === "absent") return {};
	check(action === "publish");
	const bytes = Buffer.from(contents, "base64");
	check(bytes.length && bytes.length <= MAX_FILE);
	const temporary = `.pharaoh-move-${randomUUID()}`;
	const fd = openSync(
		temporary,
		nofollow | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
		0o600,
	);
	try {
		fchmodSync(fd, 0o600);
		writeFileSync(fd, bytes);
		fsyncSync(fd);
		checkLocation();
		check(
			inode(lstatSync(temporary, stats)) === inode(fstatSync(fd, stats)) && expiresAt > Date.now(),
		);
		linkSync(temporary, name);
	} finally {
		try {
			unlinkSync(temporary);
		} finally {
			closeSync(fd);
		}
	}
	if (ownerOnly) fsyncSync(3);
	return {};
}

if (import.meta.main) {
	try {
		const request = JSON.parse(boundedRead(0, 40 * 1024).toString());
		writeFileSync(4, JSON.stringify(directoryAction(request)));
	} catch {
		process.exitCode = 1;
	}
}

export function selectMoveFile(path, root, ownerOnly = false) {
	check(
		typeof path === "string" &&
			path.trim() &&
			path !== "-" &&
			path.length <= 4096 &&
			!/[\p{C}\p{Zl}\p{Zp}]/u.test(path) &&
			!path.endsWith(sep) &&
			![".", ".."].includes(basename(path)) &&
			process.platform !== "win32",
	);
	// Resolve leading parent references from the physical cwd, but never collapse
	// "link/../file" into a different user-selected location.
	check(
		!path
			.replace(/^(?:\.\.?\/)+/, "")
			.split(sep)
			.includes(".."),
	);
	const parent = dirname(resolve(path));
	const parts = parent.split(sep).filter(Boolean);
	check(
		parts.length <= 64 && !parts.some((part) => [".git", ".pharaoh"].includes(part.toLowerCase())),
	);
	const checkout = root && inode(statSync(root, stats));
	const held = [];
	const chain = [];
	const close = () => {
		while (held.length) closeSync(held.pop());
	};
	try {
		let directory = sep;
		for (const component of ["", ...parts]) {
			directory = join(directory, component);
			const fd = openSync(directory, nofollow | constants.O_DIRECTORY);
			held.push(fd);
			const stat = fstatSync(fd, stats);
			check(inode(stat) !== checkout);
			chain.push({ name: component, id: inode(stat) });
		}
		function run(action, extra = {}) {
			const job = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
				cwd: parent,
				env: {},
				stdio: ["pipe", "ignore", "ignore", held.at(-1), "pipe"],
				input: JSON.stringify({ action, chain, ownerOnly, name: basename(path), ...extra }),
				timeout: 5000,
				maxBuffer: 40 * 1024,
			});
			check(job.status === 0);
			return JSON.parse(job.output[4].toString());
		}
		let previous;
		return {
			close,
			read() {
				const result = run("read");
				previous = result.revision;
				return Buffer.from(result.contents, "base64");
			},
			check: () => run(previous ? "check" : "absent", { previous }),
			publish: (bytes, expiresAt) =>
				run("publish", { contents: bytes.toString("base64"), expiresAt }),
		};
	} catch (error) {
		close();
		throw error;
	}
}
