import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { lstat, open, readlink, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import {
	handoffDraftCipher,
	nativeManagerRoute,
	withHandoffManagerState,
} from "../project-memory/handoff-store.mjs";
import {
	conversationMemoryBinding,
	git,
	gitRaw,
	visibleGitIndex,
	withLocalStateLock,
} from "../project-memory/local.mjs";
import {
	handoffWindowDelay,
	releaseHandoffLaunch,
	reserveHandoffLaunch,
} from "../project-memory/memory-api.mjs";

import { localEntryUrl, localHostUrl } from "./runtime-scope.mjs";

const releaseHost = () => import(localHostUrl().href);
const nativeId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Consume exactly the first record, then discard all remaining provider output.
export function firstCodexSession(stdout, timeout = 15000) {
	return new Promise((resolve, reject) => {
		const prefix = Buffer.alloc(4096);
		let done = false;
		let used = 0;
		const finish = (id) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			stdout.off("data", read);
			stdout.off("end", failed);
			stdout.off("close", failed);
			prefix.fill(0);
			stdout.resume();
			if (id) resolve(id);
			else reject(new Error("unverified native startup"));
		};
		const failed = () => finish();
		const read = (chunk) => {
			const end = chunk.indexOf(10);
			const count = end < 0 ? chunk.length : end;
			if (used + count > prefix.length) return failed();
			chunk.copy(prefix, used, 0, count);
			used += count;
			if (end < 0) return;
			try {
				const line = prefix.toString("utf8", 0, used);
				const event = JSON.parse(line);
				if (
					event?.type === "thread.started" &&
					!line.includes("\\") &&
					line.match(/"(?:type|thread_id)"\s*:/g)?.length === 2 &&
					typeof event.thread_id === "string" &&
					event.thread_id.length === 36 &&
					nativeId.test(event.thread_id)
				)
					return finish(event.thread_id);
			} catch {}
			failed();
		};
		const timer = setTimeout(failed, timeout);
		stdout.on("data", read);
		stdout.once("end", failed);
		stdout.once("close", failed);
		stdout.once("error", failed);
	});
}

export function workerCommand(provider, pin, sessionId = randomUUID()) {
	if (typeof pin !== "string" || pin.length !== 32 || /[^A-Za-z0-9_-]/.test(pin))
		throw new Error("invalid revision pin");
	const prompt = `Pharaoh handoff resume ${pin}`;
	switch (provider) {
		case "claude":
			if (!nativeId.test(sessionId)) throw new Error("invalid native session");
			return { file: provider, args: ["--session-id", sessionId, "-p", prompt] };
		case "codex":
			return { file: provider, args: ["exec", "--json", prompt] };
		default:
			throw new Error("unsupported native client");
	}
}

// Runs in the independent supervisor. All evidence comes from installation
// services. Neither worker output nor a request can attest to trust or exit.
export async function superviseHandoffWorker(launchId, service, signal) {
	const assignment = await service.claim(launchId);
	if (!assignment) return;
	const launch = { beforeSpawn: true };
	try {
		return await runClaimedWorker(assignment, service, signal, launch);
	} catch (error) {
		await service.recordFailure(assignment, launch.beforeSpawn, error);
		throw error;
	}
}

async function runClaimedWorker(assignment, service, signal, launch) {
	const { provider, pin, destination } = assignment;
	const sessionId = provider === "claude" ? randomUUID() : undefined;
	const { file, args } = workerCommand(provider, pin, sessionId);
	const cwd = await realpath(destination);
	const installation = await service.verifyInstallation(assignment, cwd);
	if (
		cwd !== destination ||
		installation?.trustedCheckout !== true ||
		installation.hooksVerified !== true ||
		!isAbsolute(installation.binDirectory) ||
		(await service.verifyBaseline(assignment)) !== true
	) {
		throw new Error("worker preflight denied");
	}
	// The installation verifier identifies the trusted provider binary.
	if (!(await matchingHandoffCheckout(assignment))) throw new Error("isolated checkout mismatch");
	const executable = await realpath(`${installation.binDirectory}/${file}`);
	if (
		executable !== installation.verifiedExecutable ||
		executable.startsWith(cwd + sep) ||
		executable.startsWith(assignment.origin + sep)
	)
		throw new Error("unverified native client");
	const channel = await service.openLaunchChannel(assignment);
	let staged;
	try {
		if (
			!channel?.environment ||
			typeof channel.environment !== "object" ||
			Array.isArray(channel.environment)
		)
			throw new Error("missing verified launch environment");
		if (
			(await service.admitSpawn(
				assignment,
				sessionId && conversationMemoryBinding("claude-code", sessionId).sessionRef,
			)) !== true
		)
			return;
		// An obsolete preflight must never replace a later launch's locator.
		// Only the winner of the durable admission may publish the binding.
		await installation.bind?.();
		if (installation.currentExecutable)
			staged = await privateAppLaunch(executable, installation.currentExecutable);
		const program = staged?.path ?? executable;
		// Recheck both independently pinned trees after the last asynchronous gate.
		if (!(await matchingHandoffCheckout(assignment))) throw new Error("isolated checkout mismatch");
		signal.throwIfAborted();
		if (assignment.destinationIdentity && directoryIdentity(cwd) !== assignment.destinationIdentity)
			throw new Error("assigned checkout replaced");
		staged?.verify();
		const child = spawn(program, args, {
			cwd,
			shell: false,
			signal,
			env: channel.environment,
			stdio: ["ignore", provider === "codex" ? "pipe" : "ignore", "ignore"],
		});
		// A synchronous refusal never returned a child. Once spawn returns, keep
		// the writer reserved unless the OS positively rejects this launch.
		launch.beforeSpawn = false;
		let spawned = false;
		const started = new Promise((resolve) => {
			child.once("spawn", () => {
				spawned = true;
				resolve();
			});
		});
		const observedExit = new Promise((resolve, reject) => {
			// Stop only this live ChildProcess. Descendants remain uncovered.
			let killTimer;
			const finishStop = () => {
				killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
				killTimer.unref();
			};
			signal.addEventListener("abort", finishStop, { once: true });
			if (signal.aborted) finishStop();
			child.once("error", (error) => {
				// Aborting requests SIGTERM. An observed exit proves this child stopped.
				if (error.name === "AbortError") return;
				if (!spawned && child.pid === undefined && error.syscall === `spawn ${program}`) {
					launch.beforeSpawn = true;
					signal.removeEventListener("abort", finishStop);
					clearTimeout(killTimer);
				}
				reject(error);
			});
			child.once("exit", (code, exitSignal) => {
				signal.removeEventListener("abort", finishStop);
				clearTimeout(killTimer);
				resolve({ code, exitSignal });
			});
		});
		let failed = false;
		const checked = started
			.then(async () => {
				if (provider === "codex") {
					const id = await firstCodexSession(child.stdout);
					const session = conversationMemoryBinding("codex", id).sessionRef;
					if ((await service.expectSession(assignment, session)) !== true)
						throw new Error("native session mismatch");
				}
				await service.workerStarted?.();
			})
			.catch(() => {
				failed = true;
				child.kill("SIGKILL");
			});
		const [result] = await Promise.all([observedExit, checked]);
		child.stdout?.destroy();
		await service.recordExit(assignment, result, { coverage: "partial" });
		if (failed) throw new Error("unverified native startup");
	} finally {
		try {
			staged?.remove();
		} finally {
			await channel.close();
		}
	}
}

// Walk physical entries, including ignored files. Only symlinks get a NUL
// terminator. A hard link prints a final newline-terminated path and stops
// the scan. Reject that tail even if the path has since been replaced.
async function* checkoutLinks(root) {
	const scan = spawn(
		"/usr/bin/find",
		["-P", ".", "-type", "l", "-print0", "-o", "-type", "f", "-links", "+1", "-print", "-quit"],
		{
			cwd: root,
			env: { LC_ALL: "C" },
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 15000,
			killSignal: "SIGKILL",
		},
	);
	const completed = new Promise((resolve) => {
		scan.once("error", () => resolve(false));
		scan.once("close", (code) => resolve(code === 0));
	});
	let tail = Buffer.alloc(0);
	try {
		for await (const chunk of scan.stdout) {
			const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
			let start = 0;
			for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
				yield bytes.subarray(start, end);
				start = end + 1;
			}
			tail = bytes.subarray(start);
		}
		if (!(await completed)) throw new Error("checkout isolation unavailable");
		if (tail.length) throw new Error("shared checkout file");
	} finally {
		if (scan.exitCode === null) scan.kill("SIGKILL");
		await completed;
	}
}

async function checkIndependentFiles(root) {
	const directory = Buffer.from(root);
	const prefix = Buffer.from(root + sep);
	try {
		for await (const name of checkoutLinks(root)) {
			const path = Buffer.concat([prefix, name]);
			if (!(await lstat(path)).isSymbolicLink()) throw new Error("shared checkout file");
			const target = await realpath(path, { encoding: "buffer" }).catch(() => null);
			if (
				!target ||
				!(target.equals(directory) || target.subarray(0, prefix.length).equals(prefix))
			)
				throw new Error("shared checkout file");
		}
	} catch (error) {
		if (error.message === "shared checkout file") throw error;
		throw new Error("checkout isolation unavailable");
	}
}

// A dropped receipt is reviewable only for a single exact, unambiguous
// tracked-file replacement. No shell, fuzzy matches, file operations, or
// ignored changes. Other edits continue to require their native receipt.
function noIgnoredFiles(root) {
	return (
		gitRaw(root, 8 << 20, "ls-files", "--others", "--ignored", "--exclude-standard", "-z") === ""
	);
}

export async function expectedManagedEdit(root, cwd, command, before) {
	if (cwd !== root || before.length !== 1 || command.length > 262144 || command.includes("\r"))
		return;
	const [name, hash] = before[0];
	if (
		!/^[\w./-]+$/.test(name) ||
		name.split("/").some((s) => !s || [".", "..", ".git"].includes(s))
	)
		return;
	const lines = command.replace(/\n$/, "").split("\n");
	if (
		lines.shift() !== "*** Begin Patch" ||
		lines.shift() !== "*** Update File: " + name ||
		lines.shift() !== "@@" ||
		lines.pop() !== "*** End Patch" ||
		lines.some((line) => !/^[ +-]/.test(line))
	)
		return;
	const old = lines
		.filter((s) => !s.startsWith("+"))
		.map((s) => s.slice(1) + "\n")
		.join("");
	const next = lines
		.filter((s) => !s.startsWith("-"))
		.map((s) => s.slice(1) + "\n")
		.join("");
	if (
		!old ||
		!next ||
		old === next ||
		!noIgnoredFiles(root) ||
		gitRaw(root, 4096, "ls-files", "--stage", "-z", "--", name).split("\t")[1] !== name + "\0"
	)
		return;
	const path = join(root, name);
	if ((await realpath(path)) !== path) return;
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const file = await handle.stat();
		if (!file.isFile() || file.nlink !== 1 || file.size > 1048576) return;
		const body = await handle.readFile("utf8");
		const sha = (text) => createHash("sha256").update(text).digest("hex");
		if (sha(body) !== hash || body.includes("\0") || body.includes("\r")) return;
		const first = body.indexOf(old);
		if (first < 0 || (first && body[first - 1] !== "\n") || first !== body.lastIndexOf(old)) return;
		return sha(body.slice(0, first) + next + body.slice(first + old.length));
	} finally {
		await handle.close();
	}
}

// A repository-relative digest keeps file names and working bytes out of the
// manager ledger. Compare the raw index too: equal working files can conceal
// different staged edits. Reject unsupported index states and special files.
export async function handoffCheckoutDigest(root, independent = false, edit) {
	if ((await realpath(root)) !== root || git(root, "rev-parse", "--show-toplevel") !== root)
		throw new Error("checkout unavailable");
	const head = git(root, "rev-parse", "--verify", "HEAD");
	const index = gitRaw(root, 8 << 20, "ls-files", "--stage", "-z");
	if (index && !(await visibleGitIndex(root))) throw new Error("hidden index entries");
	const others = gitRaw(root, 8 << 20, "ls-files", "--others", "--exclude-standard", "-z");
	if (index.includes("\uFFFD") || others.includes("\uFFFD"))
		throw new Error("unsupported checkout path");
	const paths = others.split("\0").filter(Boolean);
	if (edit && (!noIgnoredFiles(root) || !index.includes("\t" + edit.before[0][0] + "\0")))
		throw new Error("incomplete edit evidence");
	for (const row of index.split("\0").filter(Boolean)) {
		const match = /^(?:100644|100755|120000) [0-9a-f]+ 0\t([\s\S]+)$/.exec(row);
		if (!match) throw new Error("unsupported index entry");
		paths.push(match[1]);
	}
	const digest = createHash("sha256");
	digest.update(JSON.stringify([head, index]));
	let total = 0;
	for (const name of paths.sort()) {
		if (
			isAbsolute(name) ||
			name.split("/").some((part) => !part || [".", "..", ".git"].includes(part))
		)
			throw new Error("unsafe checkout path");
		const path = join(root, name);
		let parent = dirname(path);
		while (parent !== root) {
			const stat = await lstat(parent).catch(missingFile);
			if (stat && !stat.isDirectory()) throw new Error("unsafe checkout parent");
			parent = dirname(parent);
		}
		const stat = await lstat(path).catch(missingFile);
		let content = null;
		if (stat?.isSymbolicLink())
			content = (await readlink(path, { encoding: "buffer" })).toString("base64");
		else if (stat) {
			total += stat.size;
			if (!stat.isFile() || stat.size > 64 * 1024 * 1024 || total > 512 * 1024 * 1024)
				throw new Error("checkout exceeds verification limits");
			const file = await open(
				path,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			try {
				const opened = await file.stat();
				// Any additional hard link can give an in-place edit a second target.
				if (independent && opened.nlink !== 1) throw new Error("shared checkout file");
				if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size)
					throw new Error("checkout changed");
				const hash = createHash("sha256");
				let count = 0;
				for await (const bytes of file.createReadStream({ autoClose: false })) {
					count += bytes.length;
					if (count > stat.size) throw new Error("checkout changed");
					hash.update(bytes);
				}
				if (count !== stat.size || (await file.stat()).ctimeMs !== stat.ctimeMs)
					throw new Error("checkout changed");
				content = hash.digest("hex");
			} finally {
				await file.close();
			}
		}
		if (edit && name === edit.before[0][0]) {
			if (!stat?.isFile() || content !== edit.expectedEdit) throw new Error("unverified edit");
			content = edit.before[0][1];
		}
		digest.update(JSON.stringify([name, stat?.mode ?? null, content]));
	}
	if (independent) await checkIndependentFiles(root);
	return digest.digest("hex");
}

function missingFile(error) {
	if (error.code !== "ENOENT") throw error;
	return null;
}

function directoryIdentity(path) {
	if (realpathSync(path) !== path) return;
	const info = statSync(path, { bigint: true });
	if (info.isDirectory()) return info.dev + ":" + info.ino;
}

export function assignedCheckout(a) {
	try {
		return Boolean(
			a.destinationIdentity &&
				directoryIdentity(a.destination) === a.destinationIdentity &&
				realpathSync(a.origin) === a.origin &&
				(!a.originIdentity || directoryIdentity(a.origin) === a.originIdentity) &&
				git(a.destination, "rev-parse", "--show-toplevel") === a.destination &&
				git(a.destination, "rev-parse", "--abbrev-ref", "HEAD") === a.branch &&
				git(a.origin, "rev-parse", "--path-format=absolute", "--git-common-dir") ===
					git(a.destination, "rev-parse", "--path-format=absolute", "--git-common-dir"),
		);
	} catch {
		return false;
	}
}

// Only attest to a bounded UTF-8 blob changed since the assigned baseline.
// Missing evidence leaves the closed task pending external verification.
export function observedLocalCommit(a, reviewedHead) {
	try {
		if (!a.observedFiles?.length) return;
		if (!assignedCheckout(a)) throw new Error("assigned checkout unavailable");
		const tip = git(a.destination, "rev-parse", "--verify", "HEAD");
		if (tip !== reviewedHead) throw new Error("reviewed head changed");
		if (!Number.isSafeInteger(a.spawnedAt)) return;
		const reflog = git(
			a.destination,
			"reflog",
			"show",
			"-1",
			"--date=unix",
			"--format=%H%x00%gD%x00%gs",
			"HEAD",
		).split("\0");
		const timestamp = /^HEAD@\{(\d+)\}$/.exec(reflog[1])?.[1];
		if (
			reflog[0] !== tip ||
			!timestamp ||
			Number(timestamp) < Math.floor(a.spawnedAt / 1000) ||
			!/^commit(?: \(.*?\))?: /.test(reflog[2])
		)
			return;
		// An earlier attempt's reviewed commit is the next worker's starting
		// point, never proof of new work by the next worker.
		const start = a.destinationHead ?? a.head;
		if (tip === start) return;
		try {
			git(a.destination, "merge-base", "--is-ancestor", start, tip);
		} catch (error) {
			// --is-ancestor exits 1 for a valid negative, including a rewritten root.
			if (error.status === 1 && !error.signal && !error.code) return;
			throw error;
		}
		for (const [path, digest] of a.observedFiles) {
			if (
				!/^[a-f0-9]{64}$/.test(digest) ||
				path.includes(":") ||
				isAbsolute(path) ||
				path.split("/").some((part) => !part || part === "." || part === "..")
			)
				continue;
			if (
				!git(
					a.destination,
					"diff",
					"--no-ext-diff",
					"--no-textconv",
					"--name-only",
					start,
					tip,
					"--",
					":(literal)" + path,
				)
			)
				continue;
			const entry = git(a.destination, "ls-tree", tip, "--", ":(literal)" + path);
			const blob = /^100(?:644|755) blob ([0-9a-f]{40,64})\t/.exec(entry)?.[1];
			if (!blob) continue;
			const contents = gitRaw(a.destination, 1000000, "cat-file", "blob", blob);
			if (
				!contents.includes("\uFFFD") &&
				createHash("sha256").update(contents).digest("hex") === digest
			)
				return tip;
		}
	} catch {
		// Throw before the manager transaction commits. Never include paths or git output.
		throw new Error("local commit inspection failed");
	}
}

export async function matchingHandoffCheckout({
	origin,
	destination,
	destinationIdentity,
	baseline,
	originBaseline,
	branch,
	head,
	destinationHead,
}) {
	if (destinationIdentity && directoryIdentity(destination) !== destinationIdentity) return false;
	if (
		!baseline ||
		!origin ||
		origin === destination ||
		destination.startsWith(origin + sep) ||
		origin.startsWith(destination + sep) ||
		(await realpath(origin)) !== origin
	)
		return false;
	if (
		!head ||
		git(origin, "rev-parse", "--verify", "HEAD") !== head ||
		git(destination, "rev-parse", "--verify", "HEAD") !== (destinationHead ?? head) ||
		git(destination, "rev-parse", "--abbrev-ref", "HEAD") !== branch
	)
		return false;
	const common = (root) => git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
	if ((await realpath(common(origin))) !== (await realpath(common(destination)))) return false;
	try {
		const [source, target] = await Promise.all([
			handoffCheckoutDigest(origin),
			handoffCheckoutDigest(destination, true),
		]);
		return source === (originBaseline ?? baseline) && target === baseline;
	} catch (error) {
		if (error.message === "shared checkout file") return false;
		throw error;
	}
}

function nativeEnvironment() {
	return {
		HOME: homedir(),
		PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
		LANG: "en_US.UTF-8",
	};
}

function trustedEntry(info) {
	return !(Number(info.mode) & 0o022) && [0, process.getuid?.()].includes(Number(info.uid));
}

// A writable parent can replace the entry below it, even a private directory.
function trustedDirectories(directory, anchor, macApp = false) {
	if (!isAbsolute(anchor) || realpathSync(anchor) !== anchor) return false;
	for (let path = directory; ; path = dirname(path)) {
		const parent = statSync(path);
		// macOS lets system administrators install apps here. Only the system
		// Applications directory can have that mode, never the app or its contents.
		const systemApplications =
			macApp &&
			path === "/Applications" &&
			parent.uid === 0 &&
			parent.gid === 80 &&
			(parent.mode & 0o7777) === 0o775;
		if (!parent.isDirectory() || !(systemApplications || trustedEntry(parent))) return false;
		if (path === anchor) return true;
		if (path === dirname(path)) return false;
	}
}

function trustedExecutable(executable, anchor, macApp = false) {
	const file = statSync(executable, { bigint: true });
	if (!file.isFile() || !(Number(file.mode) & 0o111) || !trustedEntry(file)) return false;
	return trustedDirectories(dirname(executable), anchor, macApp) && file;
}

export function standaloneCodexExecutable(home, platform = process.platform, arch = process.arch) {
	const root = join(home, ".codex/packages/standalone/releases");
	const command = join(home, ".local/bin/codex");
	try {
		const executable = realpathSync(command);
		const release = dirname(dirname(executable));
		const target =
			/^(\d+\.\d+\.\d+)-(aarch64|x86_64)-(apple-darwin|unknown-linux-(?:gnu|musl))$/.exec(
				release.split(sep).at(-1),
			);
		if (
			dirname(release) !== root ||
			!target ||
			target[2] !== { arm64: "aarch64", x64: "x86_64" }[arch] ||
			(platform !== "darwin" && platform !== "linux") ||
			(target[3] === "apple-darwin") !== (platform === "darwin") ||
			executable !== join(release, "bin", "codex") ||
			!trustedExecutable(executable, home)
		)
			return;
		return { binDirectory: dirname(command), verifiedExecutable: executable };
	} catch {}
}

// Staging always checks the entire canonical path, including the parents
// of the user's home. The system Applications exception is source-only.
function verifyStagingDirectory(home, directory = home) {
	const uid = process.getuid();
	if (
		!isAbsolute(home) ||
		realpathSync(directory) !== directory ||
		statSync(home).uid !== uid ||
		!trustedDirectories(directory, sep)
	)
		throw new Error("unverified native client");
	if (directory !== home) {
		const stage = statSync(directory);
		if (stage.uid !== uid || stage.mode & 0o077) throw new Error("unverified native client");
	}
}

// /Applications can change after any pathname check. Copy only from the
// verified open file and give spawn a path beneath a private, trusted parent.
async function privateAppLaunch(executable, current) {
	const home = homedir();
	verifyStagingDirectory(home);
	const directory = mkdtempSync(join(home, ".pharaoh-worker-"));
	const path = join(directory, "codex");
	const remove = () => rmSync(directory, { recursive: true, force: true });
	try {
		const source = await open(
			executable,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const file = await source.stat({ bigint: true });
			if (!file.isFile() || !current(file)) throw new Error("unverified native client");
			const bytes = source.createReadStream({ autoClose: false, end: Number(file.size) - 1 });
			await writeFile(path, bytes, { flag: "wx", mode: 0o500 });
			if (!current(await source.stat({ bigint: true })))
				throw new Error("unverified native client");
			const verify = () => {
				verifyStagingDirectory(home, directory);
				const copy = lstatSync(path, { bigint: true });
				if (
					!copy.isFile() ||
					copy.uid !== BigInt(process.getuid()) ||
					(copy.mode & 0o777n) !== 0o500n ||
					copy.size !== file.size
				)
					throw new Error("unverified native client");
			};
			verify();
			return { path, remove, verify };
		} finally {
			await source.close();
		}
	} catch (error) {
		remove();
		throw error;
	}
}

export function nativeExecutable(client, platform = process.platform) {
	const home = homedir();
	const nodeBin = dirname(process.execPath);
	if (client === "codex") {
		const standalone = standaloneCodexExecutable(home, platform);
		if (standalone) return standalone;
	}
	const app = "/Applications/Codex.app/Contents/Resources/codex";
	const candidates =
		client === "codex"
			? [
					[app, app, sep],
					[
						join(nodeBin, "codex"),
						join(dirname(nodeBin), "lib/node_modules/@openai/codex/bin/codex.js"),
						nodeBin.startsWith(home + sep) ? home : sep,
					],
				]
			: [[join(home, ".local/bin/claude"), join(home, ".local/share/claude/versions"), home]];
	for (const [command, expected, anchor] of candidates) {
		try {
			const executable = realpathSync(command);
			if (
				client === "claude-code"
					? dirname(executable) !== expected ||
						!/^\d+\.\d+\.\d+$/.test(executable.split(sep).at(-1))
					: executable !== expected
			)
				continue;
			const macApp = platform === "darwin" && command === app;
			const file = trustedExecutable(executable, anchor, macApp);
			if (!file) continue;
			const installation = { binDirectory: dirname(command), verifiedExecutable: executable };
			if (!macApp) return installation;
			const sameFile = (other) =>
				other && other.dev === file.dev && other.ino === file.ino && other.ctimeNs === file.ctimeNs;
			installation.currentExecutable = (opened = file) =>
				sameFile(opened) &&
				realpathSync(command) === executable &&
				sameFile(trustedExecutable(executable, anchor, macApp));
			return installation;
		} catch {}
	}
}

const receiptLimit = 8192;
function journal(home) {
	return join(memoryClientRoot(home), "handoff-v1");
}

function scopedRecord(session, kind, reference) {
	return {
		binding: "worker-" + kind + "-v1",
		group: session.generation,
		ref: reference,
		// An exit is needed until reconciliation even after a prolonged outage.
		// The launch and both generations, not a wall-clock lease, bound its use.
		expiresAt: Number.MAX_SAFE_INTEGER,
	};
}

function exitName(a) {
	return "exit-" + createHash("sha256").update(a.launchId).digest("hex") + ".json";
}

// This capture is local only. The original supervisor observes the ChildProcess
// directly. A network failure must not destroy the only evidence that it exited.
async function retainExit(session, a, result) {
	const { writeRuntimeJSON } = await import("./runtime-storage.mjs");
	const cipher = handoffDraftCipher(session.taskScope, { home: session.home });
	if (!cipher || a.consentGeneration !== session.generation)
		throw new Error("exit storage unavailable");
	const event = {
		kind: "exit",
		launchId: a.launchId,
		generation: a.generation,
		taskId: a.id,
		destination: a.destination,
		code: result.code,
		signal: result.exitSignal,
		observedAt: Date.now(),
	};
	const name = exitName(a);
	writeRuntimeJSON(
		journal(session.home),
		name,
		cipher.seal(scopedRecord(session, "exit", a.launchId), event),
		receiptLimit,
	);
	return join(journal(session.home), name);
}

function pendingFile(path) {
	try {
		return lstatSync(path).isFile();
	} catch (error) {
		return Boolean(missingFile(error));
	}
}

// Only the same authenticated account, installation, checkout and consent
// generation can replay an observed exit. No worker text enters these events.
export async function reconcilePendingExits(session, recordHandoffEvent) {
	if (!session?.home || !session.taskScope || !session.generation || !session.withConsent) return;
	const directory = journal(session.home);
	const { readRuntimeJSON } = await import("./runtime-storage.mjs");
	const pending = [];
	function candidates(state, store) {
		return state.runs
			.filter((run) => run.authority === store.authority)
			.flatMap((run) => run.assignments)
			.filter(
				(a) =>
					a.spawnAdmitted &&
					a.consentGeneration === session.generation &&
					pendingFile(join(directory, exitName(a))),
			);
	}
	const check = (write, inspect) =>
		session.withConsent(() =>
			withHandoffManagerState(
				session.taskScope,
				{
					...session,
					verifyEvent: (a, e) => e.kind === "exit" && a.launchId === e.launchId,
				},
				write,
				(state, store) => inspect(candidates(state, store), state, store),
			),
		);
	if (!check(false, (rows) => rows.length)) return;
	if (!session.current() || !(await session.confirm()) || !session.current())
		throw new Error("supervisor authority expired");
	const cipher = handoffDraftCipher(session.taskScope, { home: session.home });
	if (!cipher) throw new Error("exit storage unavailable");
	const committed = check(true, (rows, state, store) => {
		for (const a of rows) {
			const path = join(directory, exitName(a));
			const sealed = readRuntimeJSON(path, receiptLimit);
			if (!sealed && !pendingFile(path)) continue;
			const event = cipher.open(scopedRecord(session, "exit", a.launchId), sealed);
			if (
				event?.kind !== "exit" ||
				event.launchId !== a.launchId ||
				event.generation !== a.generation ||
				event.taskId !== a.id ||
				event.destination !== a.destination
			)
				throw new Error("invalid exit evidence");
			if (!a.exit && !a.released) recordHandoffEvent(state, store, event);
			pending.push(path);
		}
		return true;
	});
	if (committed) for (const path of pending) rmSync(path, { force: true });
}

function samePrincipal(left, right) {
	return ["actorId", "tenantId", "installationId", "githubRepoId", "repoAccessEpoch", "repo"].every(
		(key) => right[key] === left[key],
	);
}

// Retry only the authority read itself. A negative answer, changed
// identity or rejected registration is final. Never replay a ledger write.
export function transientHandoffError(error) {
	return (
		error?.status === 429 ||
		(error?.status >= 500 && error?.status < 600) ||
		(error?.status == null && error?.rejected === false) ||
		error?.code === "HANDOFF_STORE_BUSY"
	);
}

export async function retrySupervisorCheck(probe, deadline = performance.now() + 7500) {
	for (let attempt = 0; ; attempt++) {
		try {
			return await probe();
		} catch (error) {
			if (!transientHandoffError(error) || attempt >= 2) throw error;
			const delayMs = Math.max(
				Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 0,
				(error.status === 429 ? 1000 : 120) * (attempt + 1) + Math.floor(Math.random() * 80),
			);
			if (performance.now() + delayMs >= deadline) throw error;
			await delay(delayMs);
			if (performance.now() >= deadline) throw error;
		}
	}
}

function recoverableAccess(obtain, original) {
	let active = original;
	return async () => {
		if (active.current()) return active;
		const fresh = await retrySupervisorCheck(obtain);
		if (
			fresh.home !== original.home ||
			fresh.root !== original.root ||
			fresh.client !== original.client ||
			fresh.server !== original.server ||
			fresh.generation !== original.generation ||
			fresh.head !== original.head ||
			!fresh.current() ||
			fresh.canOpen !== true ||
			!samePrincipal(original.taskScope, fresh.taskScope) ||
			!["localInstallation", "checkout", "branch"].every(
				(key) => fresh.taskScope[key] === original.taskScope[key],
			)
		)
			throw new Error("supervisor authority changed");
		active = fresh;
		return fresh;
	};
}

function registrationFile(destination) {
	return "route-" + createHash("sha256").update(destination).digest("hex") + ".json";
}

// A private locator lets a checkout with its own registration find the origin's
// ledger. It is never authority. The real native assignment must match below.
export async function managerRouteHint(home, destination) {
	const path = join(journal(home), registrationFile(destination));
	try {
		if (!lstatSync(path).isFile()) throw new Error("invalid manager binding");
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
	const { readRuntimeJSON } = await import("./runtime-storage.mjs");
	const hint = readRuntimeJSON(path, receiptLimit);
	if (
		!hint ||
		!/^[a-f0-9]{64}$/.test(hint.installation) ||
		!nativeId.test(hint.launchId) ||
		typeof hint.sealed !== "string"
	)
		throw new Error("invalid manager binding");
	return hint;
}

function originRoute(scope, options, hint) {
	return nativeManagerRoute({ ...scope, localInstallation: hint.installation }, options);
}

export function verifiedManagerRoute(scope, options, hint, generation) {
	if (!hint) return nativeManagerRoute(scope, options);
	const cipher = handoffDraftCipher(scope, { home: options.home });
	const link = cipher?.open(
		scopedRecord({ generation }, "destination", hint.launchId),
		hint.sealed,
	);
	if (
		!link ||
		link.installation !== hint.installation ||
		link.client !== options.client ||
		link.destination !== options.destination
	)
		return { status: "denied" };
	const route = originRoute(scope, options, hint);
	if (route?.status !== "bound") return route ?? { status: "denied" };
	if (
		route.launchId !== hint.launchId ||
		link.installation !== route.originScope.localInstallation ||
		link.consent !== route.consentGeneration ||
		link.assignment !== route.generation
	)
		return { status: "denied" };
	return route;
}

// A later claim may already own this checkout when release cleanup runs.
// Never unlink its locator, even when it uses the same origin registration.
export async function clearReleasedBindings(session, run) {
	if (!session?.home || !session.taskScope || !Array.isArray(run?.assignments)) return;
	const directory = journal(session.home);
	const { readRuntimeJSON } = await import("./runtime-storage.mjs");
	for (const a of run.assignments) {
		if (!a.released || !a.destination || !a.launchId) continue;
		const name = registrationFile(a.destination);
		const path = join(directory, name);
		if (!pendingFile(path)) continue;
		withLocalStateLock(directory, name, () => {
			if (!pendingFile(path)) return;
			const locator = readRuntimeJSON(path, receiptLimit);
			if (
				locator?.installation === session.taskScope.localInstallation &&
				locator.launchId === a.launchId
			)
				rmSync(path, { force: true });
		});
	}
}

export async function prepareRegistration(source, destination, assignment) {
	const home = source.home;
	const scope = destination.taskScope;
	const name = registrationFile(destination.root);
	const directory = journal(home);
	const { readRuntimeJSON, writeRuntimeJSON } = await import("./runtime-storage.mjs");
	const cipher = handoffDraftCipher(scope, { home, create: true });
	if (!cipher) throw new Error("destination binding unavailable");
	const installation = source.taskScope.localInstallation;
	const sealed = cipher.seal(scopedRecord(destination, "destination", assignment.launchId), {
		installation,
		consent: source.generation,
		assignment: assignment.generation,
		client: destination.client,
		destination: destination.root,
	});
	const bind = (publish) => {
		const bound = withLocalStateLock(directory, name, () => {
			const path = join(directory, name);
			if (pendingFile(path)) {
				const previous = readRuntimeJSON(path, receiptLimit);
				// Authenticate the old locator under this exact destination and
				// account before considering it stale. Installation paths can be
				// shared across sign-ins, while the catalog keys are never shared.
				// A reviewed writer may have committed in a detached checkout.
				// Only its exact, durably released launch may use the prior branch
				// scope. Keep the live account, checkout and consent unchanged.
				const retired = assignment.retiredRoute;
				if (
					retired &&
					(previous?.launchId !== retired.launchId || previous.installation !== installation)
				)
					throw new Error("destination already assigned");
				const previousCipher = retired
					? handoffDraftCipher({ ...scope, branch: retired.branch }, { home })
					: cipher;
				const link =
					previous &&
					previousCipher?.open(
						scopedRecord(destination, "destination", previous.launchId),
						previous.sealed,
					);
				if (
					!link ||
					(retired &&
						(link.assignment !== retired.generation || link.client !== destination.client)) ||
					link.installation !== previous.installation ||
					link.destination !== destination.root ||
					(previous.installation === installation && link.consent !== source.generation) ||
					(previous.installation !== installation &&
						originRoute(
							scope,
							{ home, destination: destination.root, client: destination.client, sessionRef: "" },
							previous,
						))
				)
					throw new Error("destination already assigned");
			}
			if (!source.current() || !destination.current()) return false;
			if (publish)
				writeRuntimeJSON(
					directory,
					name,
					{ installation, launchId: assignment.launchId, sealed },
					receiptLimit,
				);
			return true;
		});
		if (!bound) throw new Error("destination binding unavailable");
	};
	// Reject conflicts before admission and check the same binding again
	// under the locator lock at publication.
	bind(false);
	return () => bind(true);
}

function projectRegistration(session) {
	return (
		session.hookSettingsPath ===
		join(
			session.root,
			session.client === "codex" ? ".codex/hooks.json" : ".claude/settings.local.json",
		)
	);
}

async function verifiedNativeInstallation(assignment, source, bind = false, preflight) {
	const client = assignment.provider === "claude" ? "claude-code" : assignment.provider;
	if (
		source.home !== homedir() ||
		(source.server && new URL(source.server).origin !== source.server)
	)
		return;
	// Dispatch uses the registered native profile. An alternate configuration
	// directory could change both checkout trust and client permissions.
	const configured = client === "codex" ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
	if (configured && configured !== join(source.home, client === "codex" ? ".codex" : ".claude"))
		return;
	const executable = nativeExecutable(client);
	if (
		!["codex", "claude-code"].includes(source.client) ||
		!executable ||
		source.root !== assignment.origin ||
		!source.current()
	)
		return;
	const { handoffReleaseHost, trustedHandoffProject, trustedHandoffDestination } =
		await releaseHost();
	if (
		!assignedCheckout(assignment) ||
		!trustedHandoffProject(client, assignment.destination, source.home)
	)
		return;
	const host = handoffReleaseHost();
	const { createHandoffCatalogAccess } = await host.loadCatalog();
	const obtainDestination = createHandoffCatalogAccess({
		...host,
		cwd: assignment.destination,
		managedDestination: true,
		background: bind,
		launchId: bind ? assignment.launchId : undefined,
		preflight,
		env: nativeEnvironment(),
		client,
		server: source.server,
	});
	// The supervisor can wait through one shared rate window before spawn.
	// Share the deadline across both checks and leave room for admission.
	const deadline = bind ? performance.now() + 65_000 : undefined;
	// Retry a congested batch as a group. Independent retries here could
	// turn a single shared 503 into one new request per checkout.
	const check = (read) => (preflight ? read() : retrySupervisorCheck(read, deadline));
	const destination = await check(obtainDestination);
	const routed = destination.taskScope.localInstallation !== source.taskScope.localInstallation;
	if (
		!samePrincipal(source.taskScope, destination.taskScope) ||
		(routed &&
			(!projectRegistration(source) || !projectRegistration(destination) || !source.nativeReady))
	)
		return;
	if (
		!destination.nativeReady ||
		(client === "codex" && typeof destination.hookSettingsPath !== "string") ||
		!destination.canOpen ||
		destination.head !== (assignment.destinationHead ?? assignment.head) ||
		destination.root !== assignment.destination ||
		destination.taskScope.checkout === source.taskScope.checkout ||
		!destination.current() ||
		(await check(() => destination.confirm())) !== true ||
		!trustedHandoffDestination(
			client,
			assignment.destination,
			source.home,
			destination.hookSettingsPath,
		) ||
		!source.current()
	)
		return;
	preflight?.guards?.push(
		() =>
			destination.current() &&
			assignedCheckout(assignment) &&
			trustedHandoffDestination(
				client,
				assignment.destination,
				source.home,
				destination.hookSettingsPath,
			),
	);
	return {
		...executable,
		trustedCheckout: true,
		hooksVerified: true,
		...(routed && bind && { bind: await prepareRegistration(source, destination, assignment) }),
	};
}

// Source + claim, destination + confirmation, admission, session binding,
// prompt, one edit pair and exit cost 13. Leave room for four checks or
// transport retries. Subsequent edits renew the same bounded allowance.
export const handoffLaunchCost = 17;

export function productionManagerServices(home = homedir()) {
	return {
		window: {
			delay: (count, background) => handoffWindowDelay({ home }, count, background),
			wait: delay,
			reserve: (launchId) => reserveHandoffLaunch({ home }, launchId, handoffLaunchCost),
		},
		trusted: async (path, session, provider = "codex") => {
			const { trustedHandoffProject } = await releaseHost();
			return session.home === homedir() && trustedHandoffProject(provider, path, session.home);
		},
		preflight: async (provider, assignment, session, group) => {
			try {
				return Boolean(
					await verifiedNativeInstallation({ ...assignment, provider }, session, false, group),
				);
			} catch (error) {
				if (transientHandoffError(error) || error?.name === "HandoffAuthorityRevoked") throw error;
				return false;
			}
		},
		wake: wakeHandoffSupervisor,
	};
}

export async function supervisorInstallation(launchId, client, server) {
	if (!["codex", "claude-code"].includes(client)) throw new Error("missing installed client");
	// A selector only locates the grant. The signed-in release rechecks the exact
	// registration, origin consent and epoch before each ledger transaction.
	if (server && new URL(server).origin !== server) throw new Error("invalid server origin");
	const { handoffReleaseHost } = await releaseHost();
	const host = handoffReleaseHost();
	const { createHandoffCatalogAccess } = await host.loadCatalog();
	const obtain = createHandoffCatalogAccess({
		...host,
		client,
		server,
		background: true,
		launchId,
		env: nativeEnvironment(),
	});
	// Reuse the verified checkout identity within this one launch. Each store
	// transaction still confirms the current account and locks the live consent.
	const session = await retrySupervisorCheck(obtain, performance.now() + 65_000);
	const access = recoverableAccess(obtain, session);
	const adapter = {
		wake: wakeHandoffSupervisor,
		authorized: (id, session) =>
			id === launchId &&
			session.client === client &&
			session.root === process.cwd() &&
			session.current(),
		verifyEvent: (a, e) => e.kind === "exit" && a.launchId === launchId,
		verifyInstallation: async (a) => verifiedNativeInstallation(a, await access(), true),
		verifyBaseline: matchingHandoffCheckout,
		openLaunchChannel: () => ({ environment: nativeEnvironment(), close() {} }),
	};
	return {
		access,
		adapter,
		withExitJournal(service) {
			let claimed;
			const renew = (count) => {
				if (!claimed?.paced) return true;
				return reserveHandoffLaunch({ home: session.home }, launchId, count);
			};
			return {
				...service,
				async claim(id) {
					claimed = await service.claim(id);
					return claimed;
				},
				async admitSpawn(assignment, sessionRef) {
					// Admission and binding still need their own confirmed writes,
					// followed by the worker's first hook and one edit pair.
					if (!renew(11)) throw Object.assign(new Error("worker funding delayed"), { status: 429 });
					return service.admitSpawn(assignment, sessionRef);
				},
				continueSupervision(id) {
					renew(3);
					return service.continueSupervision(id);
				},
				async recordFailure(assignment, beforeSpawn, error) {
					await service.recordFailure(assignment, beforeSpawn, error);
					if (beforeSpawn && assignment?.paced)
						releaseHandoffLaunch({ home: session.home }, launchId);
				},
				async recordExit(assignment, result, coverage) {
					const path = await retainExit(session, assignment, result);
					renew(1);
					const observed = await service.recordExit(assignment, result, coverage);
					rmSync(path, { force: true });
					releaseHandoffLaunch({ home: session.home }, launchId);
					return observed;
				},
			};
		},
	};
}

// Wake an installation-owned supervisor independently of the short-lived CLI.
// Losing the spawn acknowledgement is harmless: only the store claim may win.
export async function wakeHandoffSupervisor(_runId, launchId, source) {
	if (typeof launchId !== "string" || !/^[a-f0-9-]{36}$/.test(launchId))
		throw new Error("invalid launch handle");
	const modulePath = fileURLToPath(localEntryUrl());
	const child = spawn(
		process.execPath,
		[
			modulePath,
			"handoff",
			"--supervise",
			launchId,
			...(source ? [source.client, ...(source.server ? [source.server] : [])] : []),
		],
		{
			cwd: source?.root ?? dirname(modulePath),
			env: nativeEnvironment(),
			shell: false,
			detached: true,
			stdio: "ignore",
		},
	);
	await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("spawn", resolve);
	});
	child.unref();
}

export async function monitorHandoffWorker(launchId, service) {
	const controller = new AbortController();
	let pending = false;
	const check = async () => {
		if (pending || controller.signal.aborted) return;
		pending = true;
		try {
			if ((await service.continueSupervision(launchId)) !== true) controller.abort();
		} catch {
			controller.abort();
		} finally {
			pending = false;
		}
	};
	let interval;
	try {
		await superviseHandoffWorker(
			launchId,
			{
				...service,
				workerStarted() {
					interval = setInterval(check, 1500);
				},
			},
			controller.signal,
		);
	} finally {
		clearInterval(interval);
	}
}
