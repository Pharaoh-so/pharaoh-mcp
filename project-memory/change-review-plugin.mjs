import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { memoryClientRoot } from "./client-settings.mjs";
import { ensureLocalPrivatePaths, memorySettingsPath } from "./install-scope.mjs";
import { atomicWrite, withLocalStateLock } from "./local.mjs";

const moduleFile = "hooks/register.js";
const hooksFile = "hooks/hooks.json";
const manifestFile = ".claude-plugin/plugin.json";
const leaves = [moduleFile, hooksFile, manifestFile];

const hash = (text) => createHash("sha256").update(text).digest("hex");

function canonicalPath(path) {
	if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync(path);
	return join(canonicalPath(dirname(path)), basename(path));
}

function insideCheckout(path, root) {
	const location = relative(root, path);
	return location !== ".." && !location.startsWith("../") && !isAbsolute(location);
}

function validateContents(directory) {
	for (const [path, allowed] of [
		[directory, ["hooks", ".claude-plugin"]],
		[join(directory, "hooks"), ["register.js", "hooks.json"]],
		[join(directory, ".claude-plugin"), ["plugin.json"]],
	]) {
		if (existsSync(path) && readdirSync(path).some((entry) => !allowed.includes(entry)))
			throw new Error("The Claude receipt plugin contains files that Pharaoh does not own.");
	}
}

function validateDirectory(path) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (info && (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o022))
		throw new Error("The Claude receipt plugin directory is not owner-controlled.");
}

function snapshot(path, ledger = false) {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info) return { digest: null };
	if (
		!info.isFile() ||
		info.nlink !== 1 ||
		info.uid !== process.getuid() ||
		info.size > (ledger ? 8192 : 64 * 1024) ||
		info.mode & (ledger ? 0o077 : 0o022)
	)
		return { digest: "unsafe" };
	const parent = lstatSync(dirname(path));
	const bytes = readFileSync(path);
	return {
		digest: hash(bytes),
		bytes,
		identity: [info.dev, info.ino, info.mode, info.ctimeMs, parent.ino, parent.mode].join(":"),
		writable: !!(info.mode & parent.mode & 0o200),
	};
}

function unchanged(path, before) {
	const current = snapshot(path);
	return current.digest === before.digest && current.identity === before.identity;
}

/** Only an interrupted install can own a missing leaf, and only if it began missing. */
function exactTransition(record) {
	const valid = (files, allowMissing) =>
		files &&
		Object.keys(files).length === leaves.length &&
		leaves.every(
			(leaf) =>
				(allowMissing && files[leaf] === null) ||
				(typeof files[leaf] === "string" && /^[a-f0-9]{64}$/.test(files[leaf])),
		);
	return (
		record &&
		Object.keys(record).every((key) => key === "files" || key === "pending") &&
		(record.pending === undefined || valid(record.pending, false)) &&
		valid(record.files, !!record.pending)
	);
}

function removeEmpty(path) {
	try {
		rmdirSync(path);
	} catch (error) {
		if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error;
	}
}

function pluginSources(name, node, hook, scope, packageRoot) {
	if (!isAbsolute(node) || !isAbsolute(hook)) throw new Error("The release hook must be pinned.");
	const template = readFileSync(new URL("hooks/change-review-completion.js", packageRoot), "utf8");
	const launch = {
		node,
		hook,
		scope: scope?.kind === "local" ? ["--install-root", scope.root] : [],
	};
	const marker = "const launch = null;";
	if (!template.includes(marker)) throw new Error("The Claude completion module is invalid.");
	return {
		[moduleFile]: template.replace(marker, () => `const launch = ${JSON.stringify(launch)};`),
		[hooksFile]: `${JSON.stringify({ modules: ["./register.js"] })}\n`,
		[manifestFile]: `${JSON.stringify({ name, description: "Shows verified Pharaoh change reviews." })}\n`,
	};
}

/** Inspect without acquiring a filesystem lock or creating any state before authorization. */
export function changeReviewPluginNeedsRepair(options) {
	return reconcilePlugin({ ...options, repair: true }, true);
}

/** Enroll the current opt-in scope. Removing a file requires its exact previously installed hash. */
export function syncChangeReviewPlugin(options) {
	reconcilePlugin(options, false);
}

function reconcilePlugin(
	{
		home,
		env,
		scope,
		node,
		hook,
		target,
		repair,
		verify,
		packageRoot = new URL("../", import.meta.url),
	},
	inspect,
) {
	const local = scope?.kind === "local";
	const name = local ? "pharaoh-change-review-local" : "pharaoh-change-review";
	const requested = dirname(memorySettingsPath("claude-code", home, env, scope));
	const config = local ? requested : canonicalPath(requested);
	const skills = join(config, "skills");
	const directory = join(skills, name);
	const stateRoot = memoryClientRoot(home);
	const ownership = `receipt-plugin-${hash(directory)}.json`;
	const ledger = join(stateRoot, ownership);
	if (repair && !hook) throw new Error("The release hook must be pinned.");
	if (!hook && !existsSync(ledger)) return;
	if (!local && target && [requested, config].some((path) => insideCheckout(path, target.root)))
		throw new Error("The global receipt plugin would be installed inside the checkout.");
	const sources = hook ? pluginSources(name, node, hook, scope, packageRoot) : null;
	const validate = () => {
		if (!local && canonicalPath(requested) !== config)
			throw new Error("The Claude receipt plugin directory changed.");
		for (const parent of [
			config,
			skills,
			directory,
			join(directory, "hooks"),
			join(directory, ".claude-plugin"),
		])
			validateDirectory(parent);
	};
	const reconcile = () => {
		validate();
		let receipt = snapshot(ledger, true);
		if (receipt.digest === "unsafe")
			throw new Error("The Claude receipt plugin ledger is unreadable.");
		const record = receipt.bytes && JSON.parse(receipt.bytes);
		const previous = record?.files ?? {};
		const pending = record?.pending ?? {};
		const owned = Object.keys(previous).length > 0 || Object.keys(pending).length > 0;
		const ownedHash = (leaf, digest) => previous[leaf] === digest || pending[leaf] === digest;
		const before = Object.fromEntries(
			leaves.map((leaf) => [leaf, snapshot(join(directory, leaf))]),
		);
		const actual = Object.fromEntries(leaves.map((leaf) => [leaf, before[leaf].digest]));
		if (!sources) {
			if (owned) {
				for (const leaf of leaves) {
					if (!actual[leaf] || !ownedHash(leaf, actual[leaf])) continue;
					const path = join(directory, leaf);
					ensureLocalPrivatePaths(scope, [path]);
					if (unchanged(path, before[leaf])) unlinkSync(path);
				}
				for (const parent of ["hooks", ".claude-plugin", ""]) removeEmpty(join(directory, parent));
			}
			if (record && unchanged(ledger, receipt)) unlinkSync(ledger);
			return true;
		}
		const expected = Object.fromEntries(leaves.map((leaf) => [leaf, hash(sources[leaf])]));
		if (!owned && existsSync(directory))
			throw new Error("The Claude receipt plugin directory is already owned by someone else.");
		validateContents(directory);
		if (repair && !exactTransition(record))
			throw new Error("The Claude receipt plugin has no complete ownership record.");
		for (const leaf of leaves) {
			if ((repair || actual[leaf]) && !ownedHash(leaf, actual[leaf]))
				throw new Error("The installed Claude receipt plugin was edited.");
		}
		const changed = leaves.filter((leaf) => actual[leaf] !== expected[leaf]);
		const needed = changed.length > 0 || !!record?.pending;
		if (repair && !needed) return !inspect;
		if (
			(receipt.bytes && !receipt.writable) ||
			changed.some((leaf) => actual[leaf] && !before[leaf].writable)
		)
			throw new Error("The Claude receipt plugin is read-only.");
		if (inspect) return true;
		verify?.();
		ensureLocalPrivatePaths(
			scope,
			leaves.map((leaf) => join(directory, leaf)),
		);
		if (!needed) return true;
		const check = () => {
			verify?.();
			validate();
			validateContents(directory);
			if (!unchanged(ledger, receipt)) throw new Error("The Claude receipt plugin ledger changed.");
		};
		const publish = (files, pending) => {
			const contents = JSON.stringify({ files, pending });
			atomicWrite(ledger, contents, () => {
				check();
				for (const leaf of leaves)
					if (
						!unchanged(join(directory, leaf), before[leaf]) ||
						before[leaf].digest !== files[leaf]
					)
						throw new Error("The installed Claude receipt plugin changed.");
			});
			receipt = snapshot(ledger, true);
			if (receipt.digest !== hash(contents))
				throw new Error("The Claude receipt plugin ledger changed.");
		};
		// Record exactly which replacement bytes we may own before writing them. If a
		// process stops between file replacement and the final ledger update, both
		// cleanup and retry can recognize the partial install under this same lock.
		if (changed.length) publish(actual, expected);
		const written = [];
		try {
			for (const leaf of changed) {
				const path = join(directory, leaf);
				const original = before[leaf].bytes;
				mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
				atomicWrite(path, sources[leaf], (temp) => {
					ensureLocalPrivatePaths(scope, [temp]);
					check();
					if (!unchanged(path, before[leaf]))
						throw new Error("The installed Claude receipt plugin changed.");
				});
				const output = snapshot(path);
				if (output.digest !== expected[leaf])
					throw new Error("The Claude receipt plugin replacement changed.");
				before[leaf] = output;
				written.push({ path, original, output });
			}
			publish(expected);
		} catch (error) {
			for (const { path, original, output } of written.reverse()) {
				validate();
				if (!unchanged(path, output)) continue;
				if (original)
					atomicWrite(path, original, (temp) => {
						ensureLocalPrivatePaths(scope, [temp]);
						validate();
						if (!unchanged(path, output))
							throw new Error("The Claude receipt plugin replacement changed.");
					});
				else unlinkSync(path);
			}
			if (!owned)
				for (const parent of ["hooks", ".claude-plugin", ""]) removeEmpty(join(directory, parent));
			throw error;
		}
		return true;
	};
	if (inspect) return reconcile();
	if (!withLocalStateLock(stateRoot, ownership, reconcile))
		throw new Error("The Claude receipt plugin enrollment is busy or unreadable.");
}
