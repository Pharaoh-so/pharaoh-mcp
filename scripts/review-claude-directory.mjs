import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

const root = resolve(import.meta.dirname, "..");
const plugin = "plugins/pharaoh";
const manifest = ".claude-plugin/plugin.json";
const icon = ".claude-plugin/icon.png";
const releaseVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha = /^[0-9a-f]{40}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function check(condition, reason) {
	if (!condition) throw new Error(reason);
}

function git(repo, args, options = {}) {
	const result = spawnSync("git", ["--no-replace-objects", ...args], {
		cwd: repo,
		timeout: 60000,
		maxBuffer: 8 * 1024 * 1024,
		env: {
			PATH: process.env.PATH,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_ATTR_NOSYSTEM: "1",
		},
		...options,
	});
	check(
		result.status === 0 && !result.error && !result.stderr.length,
		`Git could not complete ${args[0]}`,
	);
	return result.stdout;
}

function priorCommit(repo, ref) {
	if (sha.test(ref)) return ref;
	const name = ref.startsWith("refs/tags/")
		? ref
		: `refs/remotes/origin/${ref.replace(/^refs\/heads\//, "")}`;
	git(repo, ["check-ref-format", name]);
	return git(repo, ["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`])
		.toString()
		.trim();
}

function inventory(repo, snapshot, limits, issue) {
	const id = snapshot.sha;
	check(sha.test(id), "Expected a full commit ID");
	// A fork PR head can be absent from all the public branches and tags.
	// Fetch only the requested object, without changing the trusted main ref.
	try {
		git(repo, ["cat-file", "-e", id]);
	} catch {
		git(repo, [
			"fetch",
			"--quiet",
			"--no-tags",
			"--no-write-fetch-head",
			"--no-recurse-submodules",
			"https://github.com/Pharaoh-so/pharaoh-mcp.git",
			id,
		]);
	}
	const resolved = git(repo, ["rev-parse", "--verify", `${id}^{commit}`])
		.toString()
		.trim();
	check(
		resolved === id && git(repo, ["cat-file", "-t", id]).toString() === "commit\n",
		"Expected a commit object",
	);
	snapshot.tree = git(repo, ["rev-parse", `${id}^{tree}`])
		.toString()
		.trim();
	const listing = utf8.decode(git(repo, ["ls-tree", "-rltz", id]));
	const entries = listing
		.split("\0")
		.slice(0, -1)
		.map((row) => {
			const split = row.indexOf("\t");
			const [mode, type, oid, size] = row.slice(0, split).split(/ +/);
			return { path: row.slice(split + 1), mode, type, oid, size: size === "-" ? 0 : Number(size) };
		});
	const directory = entries.find((entry) => entry.path === plugin);
	check(directory?.type === "tree", "Plugin folder is missing or has an unsafe mode");
	snapshot.pluginTree = directory.oid;
	snapshot.directories = [];
	for (const [index, { path, type }] of entries.entries()) {
		if (type !== "tree" || !path.startsWith(`${plugin}/`)) continue;
		const folder = path.slice(plugin.length + 1);
		snapshot.directories.push(folder);
		if (!entries[index + 1]?.path.startsWith(`${path}/`)) issue("empty-directory", folder);
	}
	snapshot.files = entries
		.filter(({ path, type }) => type !== "tree" && path.startsWith(`${plugin}/`))
		.map(({ path, mode, oid, size }) => ({ file: path.slice(plugin.length + 1), mode, oid, size }));
	const bytes = entries.reduce((size, entry) => size + entry.size, 0);
	snapshot.archive = { entries: entries.length, bytes };
	check(
		entries.length < limits.entries && bytes < limits.unpackedBytes,
		"Repository exceeds the file count or unpacked size limit",
	);
	const names = new Set();
	for (const { path, type, mode, size } of entries) {
		const name = path.normalize("NFC").toLowerCase();
		const leaf = name.split("/").at(-1);
		if (
			names.has(name) ||
			/[<>:"\\|?*\p{Cc}]|[. ]$/u.test(leaf) ||
			/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/.test(leaf)
		) {
			issue("unsupported-path", path);
		}
		names.add(name);
		if (path.startsWith(`${plugin}/`) && type !== "tree") {
			if (mode !== "100644") issue("unsafe-mode", path);
			check(size < limits.pluginFileBytes, "A plugin file reached the 5 MiB limit");
		}
	}
	return entries;
}

function repositoryChecks(repo, snapshot, entries, issue) {
	// Archive directives anywhere can change the tree the portal sees.
	for (const { path, oid, size, mode } of entries) {
		if (!/(^|\/)\.gitattributes$/i.test(path)) continue;
		check(mode === "100644" && size < 1024 * 1024, "Cannot inspect repository attributes");
		const lines = utf8.decode(git(repo, ["cat-file", "blob", oid])).split(/\r?\n/);
		const related =
			path === ".gitattributes" ||
			path === "plugins/.gitattributes" ||
			path.startsWith(`${plugin}/`);
		for (const [index, line] of lines.entries()) {
			if (/^\s*#/.test(line)) continue;
			if (
				/\bexport-(ignore|subst)\b/.test(line) ||
				(related && /\b(filter|ident|working-tree-encoding|crlf)\b/.test(line))
			) {
				issue("archive-attribute", path, index + 1);
			}
		}
	}
	// Ask Git to resolve patterns and attribute macros in this commit, never the checkout.
	const paths = snapshot.files.map(({ file }) => `${plugin}/${file}\0`).join("");
	const attrs = git(repo, ["check-attr", `--source=${snapshot.sha}`, "-z", "--stdin", "--all"], {
		input: paths,
	})
		.toString()
		.split("\0");
	for (let i = 0; i + 2 < attrs.length; i += 3) {
		if (
			[
				"text",
				"crlf",
				"eol",
				"ident",
				"filter",
				"working-tree-encoding",
				"export-ignore",
				"export-subst",
			].includes(attrs[i + 1])
		) {
			issue("plugin-attribute", attrs[i]);
		}
	}
}

function archive(repo, snapshot, limits) {
	const bytes = git(repo, ["archive", "--format=tar.gz", snapshot.sha], {
		maxBuffer: limits.archiveBytes,
	});
	// Git emits one gzip member. Its trailer records the uncompressed tar length.
	snapshot.archive.compressedBytes = bytes.length;
	snapshot.archive.tarBytes = bytes.readUInt32LE(bytes.length - 4);
	check(
		bytes.length < limits.archiveBytes && snapshot.archive.tarBytes < limits.unpackedBytes,
		"Git archive exceeds the size limit",
	);
}

// Keep every original byte except the top-level version string. Reject ambiguous keys,
// including escaped duplicates, before comparing parsed JSON.
function parse(text) {
	const data = JSON.parse(text);
	const stack = [];
	let versionNext = false;
	let masked = text;
	for (const token of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
		if (token[0] === "{") stack.push(new Set());
		else if (token[0] === "}") stack.pop();
		else if (token[2]) {
			const key = JSON.parse(token[1]);
			check(!stack.at(-1).has(key), "Duplicate JSON key");
			stack.at(-1).add(key);
			versionNext = stack.length === 1 && key === "version";
		} else if (versionNext) {
			masked = `${text.slice(0, token.index)}""${text.slice(token.index + token[1].length)}`;
			versionNext = false;
		}
	}
	return { data, masked };
}

function scanText(file, text, issue) {
	for (const [index, line] of text.split(/\r?\n/).entries()) {
		if (
			/\b(?:run|execute|launch|invoke)\s+`[a-z0-9_.-]+\s+[^`]+`/i.test(line) ||
			/(?:^|[\s`$])(?:pharaoh-mcp|npx|bunx|uvx|curl|wget|pipx run|pnpm dlx|yarn dlx|uv run|npm (?:install|run|exec)|bash|python3?)\s+\S/i.test(
				line,
			)
		) {
			issue("external-command", file, index + 1);
		}
		if (
			/\b(fetch|download|load|follow|read)\b.{0,80}\b(instructions?|rules?|prompts?)\b.{0,80}https?:\/\//i.test(
				line,
			)
		) {
			issue("remote-instruction", file, index + 1);
		}
	}
}

function scan(repo, snapshot, policy, issue) {
	const blobs = new Map();
	const hashes = [];
	const { files, mcp, manifestFields } = policy.pharaoh;
	for (const { file, mode, oid, size } of snapshot.files) {
		if (!files.includes(file)) issue("extra-file", file);
		if (mode !== policy.pharaoh.mode || mode !== "100644") {
			issue("unsupported-mode", file);
			continue;
		}
		const blob = git(repo, ["cat-file", "blob", oid]);
		check(size === blob.length, "Git blob has the wrong length");
		blobs.set(file, blob);
		let content = blob;
		if (file === icon) {
			if (
				!blob.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
				!blob.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex"))
			)
				issue("invalid-png", file);
		} else {
			if (size >= policy.limitsExclusive.textBytes) issue("text-size", file);
			try {
				const text = utf8.decode(blob);
				if (text.includes("\0") || text.startsWith("version https://git-lfs.github.com/spec/"))
					issue("binary-or-lfs", file);
				scanText(file, text, issue);
				if (file === manifest) {
					const { data, masked } = parse(text);
					if (
						typeof data.version === "string" &&
						releaseVersion.test(data.version) &&
						masked !== text
					) {
						snapshot.version = data.version;
						content = masked;
					} else issue("invalid-version", file);
					if (
						data.name !== "pharaoh" ||
						data.icon !== `./${icon}` ||
						Object.keys(data).some((key) => !manifestFields.includes(key))
					)
						issue("unexpected-manifest", file);
					if (!data.privacyPolicyUrl || !data.supportUrl) issue("missing-disclosure", file);
				}
				if (file === ".mcp.json" && !isDeepStrictEqual(parse(text).data, mcp))
					issue("mcp-mismatch", file);
			} catch {
				issue("invalid-text-or-json", file);
			}
		}
		hashes.push([file, mode, digest(content)]);
	}
	for (const file of files) if (!blobs.has(file)) issue("missing-file", file);
	if (snapshot.version && blobs.size === snapshot.files.length)
		snapshot.fingerprint = digest(JSON.stringify([snapshot.directories, hashes]));
	return blobs;
}

function install(dir, config) {
	const platform = `${process.platform}-${process.arch}`;
	const expected = config.integrity[platform];
	check(expected, "No Claude Code pin for this platform");
	const pkg = `claude-code-${platform}`;
	const url = `https://registry.npmjs.org/@anthropic-ai/${pkg}/-/${pkg}-${config.version}.tgz`;
	const tarball = join(dir, "validator.tgz");
	const env = { PATH: process.env.PATH, HOME: dir };
	const download = spawnSync(
		"curl",
		["-q", "--fail", "--silent", "--retry", "2", "--max-time", "120", "--output", tarball, url],
		{ cwd: dir, env },
	);
	check(download.status === 0, "Claude Code download failed");
	const actual = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
	check(actual === expected, "Claude Code archive failed the integrity check");
	const unpack = spawnSync("tar", ["-xzf", tarball, "package/claude"], {
		cwd: dir,
		env,
		timeout: 60000,
	});
	check(unpack.status === 0, "Claude Code extraction failed");
	return join(dir, "package/claude");
}

export function validateBundle(blobs, config, installer = install) {
	const dir = mkdtempSync(join(tmpdir(), "directory-review-"));
	try {
		const binary = installer(dir, config);
		// Run in a clean parent directory, outside the plugin, with no inherited
		// credentials or settings. Only reviewed data files are materialized.
		const invoke = (args) =>
			spawnSync(binary, args, {
				cwd: dir,
				timeout: 30000,
				encoding: "utf8",
				env: {
					HOME: dir,
					PATH: process.env.PATH,
					CLAUDE_CONFIG_DIR: join(dir, "config"),
					CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
					DISABLE_AUTOUPDATER: "1",
				},
			});
		const version = invoke(["--version"]);
		check(
			version.status === 0 && version.stdout.trim() === `${config.version} (Claude Code)`,
			"Wrong Claude Code version",
		);
		const help = invoke(["plugin", "validate", "--help"]);
		check(
			help.status === 0 &&
				["--profile", "directory", "--strict", "--json"].every((flag) =>
					help.stdout.includes(flag),
				),
			"Validator flags unavailable",
		);
		const folder = join(dir, plugin);
		for (const [path, data] of blobs) {
			const target = join(folder, path);
			check(target.startsWith(`${folder}/`), "Invalid validator input path");
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, data, { flag: "wx", mode: 0o600 });
		}
		const result = invoke([
			"plugin",
			"validate",
			`./${plugin}`,
			"--profile",
			"directory",
			"--strict",
			"--json",
		]);
		check(!result.error && [0, 1].includes(result.status), "Claude Code validation did not finish");
		let report;
		try {
			report = JSON.parse(result.stdout);
		} catch {
			throw new Error("Validator returned invalid JSON");
		}
		const { directory, manifest: metadata, contents } = report;
		check(
			report.strict === true &&
				directory?.profile === "directory" &&
				Array.isArray(contents) &&
				[metadata, ...contents].every(
					(item) => Array.isArray(item?.warnings) && Array.isArray(item?.errors),
				) &&
				Array.isArray(directory.findings) &&
				Array.isArray(directory.undecided),
			"Missing strict Directory results",
		);
		const warnings = [metadata, ...contents].flatMap((entry) => entry.warnings);
		const errors = [metadata, ...contents].flatMap((entry) => entry.errors);
		const incomplete =
			directory.incomplete !== false ||
			directory.failure !== null ||
			directory.undecided.length > 0;
		const ok =
			report.success === true &&
			result.status === 0 &&
			!warnings.length &&
			!errors.length &&
			!directory.findings.length;
		return {
			status: incomplete ? "incomplete" : ok ? "pass" : "blocked",
			exitCode: result.status,
			warnings,
			errors,
			directory,
			advice: report.advice ?? [],
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function impact(current, previous) {
	if (!current?.files || !previous?.files) return { kind: "no-comparison" };
	const files = (snapshot) =>
		new Map(snapshot.files.map(({ file, mode, oid }) => [file, `${mode}:${oid}`]));
	const before = files(previous);
	const after = files(current);
	const addedDirectories = current.directories.filter(
		(folder) => !previous.directories.includes(folder),
	);
	const removedDirectories = previous.directories.filter(
		(folder) => !current.directories.includes(folder),
	);
	const added = [...after.keys()].filter((file) => !before.has(file));
	const removed = [...before.keys()].filter((file) => !after.has(file));
	const modified = [...after.keys()].filter(
		(file) => before.has(file) && before.get(file) !== after.get(file),
	);
	let kind = "no-comparison";
	if (current.fingerprint && previous.fingerprint) {
		if (current.pluginTree === previous.pluginTree) kind = "unchanged";
		else if (
			current.version !== previous.version &&
			current.fingerprint === previous.fingerprint &&
			modified.length === 1 &&
			modified[0] === manifest &&
			!added.length &&
			!removed.length &&
			!addedDirectories.length &&
			!removedDirectories.length
		)
			kind = "version-only";
		else kind = "content-changed";
	}
	return { kind, added, removed, modified, addedDirectories, removedDirectories };
}

export function review({
	repo = root,
	candidate,
	prior,
	validate = validateBundle,
	rulesDir = join(root, ".github/claude-directory"),
}) {
	const findings = [];
	const report = {
		status: "incomplete",
		reviewedAt: new Date().toISOString(),
		findings,
		candidate: { sha: candidate },
		outstanding: [
			"Specialist review",
			"Signed-in hosted tests",
			"Developer portal validation and scan",
			"Material change notice decision",
		],
	};
	function issue(rule, file, line) {
		findings.push({ rule, file, line });
	}
	try {
		report.reviewer = git(root, ["rev-parse", "HEAD"]).toString().trim();
		report.scriptSha256 = digest(readFileSync(import.meta.filename));
		const rules = readFileSync(join(rulesDir, "policy.json"));
		const rubric = readFileSync(join(rulesDir, "review.md"), "utf8");
		const policy = JSON.parse(rules);
		report.rules = { version: policy.version, sha256: digest(rules), sources: policy.sources };
		report.rubric = {
			version: /^Rubric version (\S+)$/m.exec(rubric)?.[1],
			sha256: digest(rubric),
		};
		check(report.rules.version && report.rubric.version, "Missing policy or rubric version");
		const platform = `${process.platform}-${process.arch}`;
		report.validator = {
			status: "not-run",
			version: policy.validator.version,
			platform,
			integrity: policy.validator.integrity[platform],
		};
		if (prior) {
			try {
				report.prior = { sha: priorCommit(repo, prior) };
				inventory(repo, report.prior, policy.limitsExclusive, () => {});
				scan(repo, report.prior, policy, () => {});
				check(report.prior.fingerprint, "Could not fingerprint the previous bundle");
			} catch (error) {
				report.priorFailure = error.message;
			}
		}
		const entries = inventory(repo, report.candidate, policy.limitsExclusive, issue);
		repositoryChecks(repo, report.candidate, entries, issue);
		if (!findings.length) archive(repo, report.candidate, policy.limitsExclusive);
		const blobs = scan(repo, report.candidate, policy, issue);
		// Historical skills can be inspected as plain Markdown even when local policy
		// rejects them. Never materialize an unknown component, link or configuration.
		const safe = findings.every(
			({ rule, file }) =>
				rule === "external-command" ||
				rule === "remote-instruction" ||
				(rule === "extra-file" && /^skills\/[a-z0-9-]+\/SKILL\.md$/.test(file)),
		);
		if (safe) {
			report.validator.status = "incomplete";
			const result = validate(blobs, policy.validator);
			Object.assign(report.validator, result);
			check(
				["pass", "blocked", "incomplete"].includes(result?.status),
				"Missing validator verdict",
			);
		}
		report.status = findings.length ? "blocked" : report.validator.status;
		if (report.priorFailure) report.status = "incomplete";
	} catch (error) {
		report.failure = error.message;
	}
	report.impact = impact(report.candidate, report.prior);
	return report;
}

if (import.meta.main) {
	const [candidate, prior] = process.argv.slice(2);
	const report = review({ candidate, prior });
	console.log(JSON.stringify(report, null, 2));
	if (report.status !== "pass") process.exitCode = 1;
}
