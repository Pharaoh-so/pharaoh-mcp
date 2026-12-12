import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { review, validateBundle } from "../scripts/review-claude-directory.mjs";

const old = "997b101d784df8c7c25a05ef0e45feaefb839e58";
const next = "cd89fedc81c331638b20651382672b0225ccc5ef";
const parent = "a83340669b319b2b9abec2c668afdf8032467d97";
const removed = "bab657865596befd21283d47646efb949e85ed64";
const previous = "99c4ccdb80bebcff493d1ab083a5a5dad294d5df";
const current = "eba58b6acb8e87037d507c76b3c76007a9a1ccc1";
const repo = mkdtempSync(join(tmpdir(), "directory-test-"));
after(() => rmSync(repo, { recursive: true, force: true }));
function git(args, input) {
	return execFileSync("git", args, { cwd: repo, encoding: "utf8", input }).trimEnd();
}
git(["clone", "-qn", "--shared", process.cwd(), "."]);

const validate = () => ({ status: "pass", warnings: [] });
const run = (candidate, prior, options = {}) =>
	review({ repo, candidate, prior, validate, ...options });
const findings = (result, rule) => result.findings.filter((item) => item.rule === rule);

test("both old bundles have four skills, only one tells Claude to run the external CLI", () => {
	const before = run(old);
	const after = run(next);
	for (const result of [before, after]) {
		assert.equal(result.status, "blocked");
		assert.equal(findings(result, "extra-file").length, 4);
	}
	assert.deepEqual(
		findings(before, "external-command").map(({ file, line }) => [file, line]),
		[
			["skills/pharaoh/SKILL.md", 10],
			["skills/plan/SKILL.md", 12],
			["skills/refactor/SKILL.md", 10],
			["skills/review/SKILL.md", 14],
		],
	);
	assert.equal(findings(after, "external-command").length, 0);
});

test("skill removal changes the fingerprint even at the same version", () => {
	assert.equal(git(["rev-parse", `${removed}^`]), parent);
	const result = run(removed, parent);
	assert.equal(result.candidate.version, "0.3.105");
	assert.equal(result.prior.version, "0.3.105");
	assert.notEqual(result.candidate.fingerprint, result.prior.fingerprint);
	assert.equal(result.impact.removed.length, 4);
	assert.equal(result.impact.kind, "content-changed");
});

test("two commits with equal plugin trees both get a fresh review", () => {
	let calls = 0;
	for (const sha of [previous, current]) {
		const result = run(sha, previous, {
			validate: () => {
				calls++;
				return validate();
			},
		});
		assert.equal(result.status, "pass", JSON.stringify(result.findings));
		assert.equal(result.candidate.sha, sha);
		assert.equal(result.candidate.pluginTree, result.prior.pluginTree);
		assert.match(result.candidate.fingerprint, /^[0-9a-f]{64}$/);
		assert.equal(result.candidate.fingerprint, result.prior.fingerprint);
		assert.equal(result.impact.kind, "unchanged");
		assert.equal(result.candidate.files.length, 5);
		assert.equal(findings(result, "external-command").length, 0);
	}
	assert.equal(calls, 2);
});

const plugin = "plugins/pharaoh/";
const manifest = `${plugin}.claude-plugin/plugin.json`;
const readme = `${plugin}README.md`;
const config = `${plugin}.mcp.json`;
const original = (file) => `${git(["show", `${current}:${file}`])}\n`;
const rulesPath = ".github/claude-directory";
const policy = JSON.parse(readFileSync(join(rulesPath, "policy.json"), "utf8"));

// Make test commits with a temporary index and fictional authorship, without checkout.
function fixture(changes) {
	git(["read-tree", current]);
	for (const [file, value] of Object.entries(changes)) {
		if (value === null) {
			git(["update-index", "--force-remove", "--", file]);
			continue;
		}
		const [mode, bytes] = Array.isArray(value) ? value : ["100644", value];
		const oid = mode === "160000" ? current : git(["hash-object", "-w", "--stdin"], bytes);
		git(["update-index", "--add", "--cacheinfo", mode, oid, file]);
	}
	return git([
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"-c",
		"commit.gpgSign=false",
		"commit-tree",
		git(["write-tree"]),
		"-p",
		current,
		"-m",
		"Made-up directory test data",
	]);
}

function trustedRules(change) {
	const dir = mkdtempSync(join(repo, "rules-"));
	const revised = structuredClone(policy);
	change(revised);
	writeFileSync(join(dir, "policy.json"), JSON.stringify(revised));
	copyFileSync(join(rulesPath, "review.md"), join(dir, "review.md"));
	return dir;
}

test("mask only the top-level version value and preserve formatting and nested content", () => {
	const source = original(manifest);
	const bumped = fixture({ [manifest]: source.replace("0.3.114", "0.3.115") });
	const result = run(bumped, current);
	assert.equal(result.status, "pass");
	assert.equal(result.impact.kind, "version-only");
	assert.equal(result.candidate.fingerprint, result.prior.fingerprint);
	assert.notEqual(result.candidate.pluginTree, result.prior.pluginTree);
	for (const edit of [
		source.replace('"version": ', '"version":  '),
		source.replace('"author": {', '"author": {"version":"0.3.115",'),
	]) {
		const changed = run(fixture({ [manifest]: edit }), current);
		assert.equal(changed.impact.kind, "content-changed");
	}
	const sameName = run(
		fixture({
			[readme]: `${original(readme)}\n[Setup](https://example.invalid). Visit https://example.invalid/pharaoh-mcp for docs. Run \`/mcp\`.\n`,
		}),
		current,
	);
	assert.equal(sameName.status, "pass");
	assert.notEqual(sameName.candidate.fingerprint, sameName.prior.fingerprint);
	assert.deepEqual(sameName.impact.modified, ["README.md"]);
});

test("invalid versions on either side leave no comparison and a failing report", () => {
	const invalid = fixture({
		[manifest]: original(manifest).replace("0.3.114", "run extra instructions"),
	});
	const candidate = run(invalid, current);
	assert.equal(candidate.status, "blocked");
	assert.ok(findings(candidate, "invalid-version").length);
	assert.equal(candidate.impact.kind, "no-comparison");
	assert.equal(candidate.candidate.fingerprint, undefined);
	const prior = run(current, invalid);
	assert.equal(prior.status, "incomplete");
	assert.equal(prior.impact.kind, "no-comparison");
	assert.equal(prior.validator.status, "pass");
	assert.equal(prior.prior.fingerprint, undefined);
	assert.ok(prior.candidate.fingerprint);
});

test("candidate code and rules cannot authorize extra MCP headers or alternate entry points", () => {
	const extra = JSON.parse(original(config));
	extra.mcpServers.pharaoh.headers = { "X-Demo": "fixture" };
	const injected = fixture({
		[config]: JSON.stringify(extra),
		[`${rulesPath}/policy.json`]: JSON.stringify({
			...policy,
			pharaoh: { ...policy.pharaoh, mcp: extra },
		}),
		"scripts/review-claude-directory.mjs": 'throw Error("candidate was executed")',
	});
	const result = run(injected, current);
	assert.equal(result.status, "blocked");
	assert.equal(result.validator.status, "not-run");
	assert.equal(findings(result, "mcp-mismatch")[0].file, ".mcp.json");
	assert.equal(result.rules.version, policy.version);
	assert.notEqual(result.reviewer, injected);
	const inline = run(fixture({ [manifest]: original(manifest).replace("{", '{"mcpServers":{},') }));
	assert.equal(findings(inline, "unexpected-manifest").length, 1);
	const duplicate = run(
		fixture({ [config]: original(config).replace("{", '{"mcp\\u0053ervers":{},') }),
	);
	assert.equal(findings(duplicate, "invalid-text-or-json").length, 1);
});

test("candidate attributes outside the plugin change the result without changing its fingerprint", () => {
	for (const [path, rule] of [
		[".gitattributes", "plugins/** filter=lfs"],
		["other/.gitattributes", "* export-ignore"],
	]) {
		const result = run(fixture({ [path]: `${rule}\n` }), current);
		assert.equal(findings(result, "archive-attribute")[0].file, path);
		assert.equal(result.candidate.fingerprint, result.prior.fingerprint);
		assert.equal(result.status, "blocked");
		assert.equal(result.validator.status, "not-run");
	}
});

test("new trusted rules apply to unchanged files", () => {
	const rulesDir = trustedRules((p) => {
		p.version = "fixture-revision";
		p.pharaoh.mcp.mcpServers.pharaoh.url = "https://example.invalid/mcp";
	});
	const result = run(current, previous, { rulesDir });
	assert.equal(result.candidate.fingerprint, result.prior.fingerprint);
	assert.equal(result.status, "blocked");
	assert.equal(result.rules.version, "fixture-revision");
	assert.equal(findings(result, "mcp-mismatch").length, 1);
});

test("symlinks, executables, submodules and missing files never reach the validator", () => {
	for (const value of [["120000", "../../outside"], ["100755", "exit 1"], ["160000", null], null]) {
		const result = run(fixture({ [readme]: value }));
		assert.equal(result.status, "blocked");
		assert.equal(result.validator.status, "not-run");
		assert.ok(findings(result, value ? "unsafe-mode" : "missing-file").length);
	}
});

test("repository and file budgets fail before materialization", () => {
	for (const limit of ["entries", "archiveBytes", "unpackedBytes", "pluginFileBytes"]) {
		const rulesDir = trustedRules((p) => {
			p.limitsExclusive[limit] = 16;
		});
		const result = run(current, undefined, { rulesDir });
		assert.equal(result.status, "incomplete");
		assert.ok(result.failure);
		assert.equal(result.validator.status, "not-run");
	}
});

test("verify commit types, resolve tags and rescan when prior evidence is missing", () => {
	git(["update-ref", "refs/tags/fixture", previous]);
	assert.equal(run(current, "refs/tags/fixture").prior.sha, previous);
	for (const bad of ["HEAD", "eba58b6", git(["rev-parse", `${current}^{tree}`])]) {
		assert.equal(run(bad).status, "incomplete");
	}
	const missing = run(current, "missing-branch");
	assert.equal(missing.status, "incomplete");
	assert.ok(missing.priorFailure);
	assert.equal(missing.validator.status, "pass");
	assert.ok(missing.candidate.fingerprint);
});

test("failures retain fresh candidate evidence and machine-readable output", () => {
	const result = run(current, previous, {
		validate: () => {
			throw new Error("validator unavailable");
		},
	});
	assert.equal(result.status, "incomplete");
	assert.equal(result.failure, "validator unavailable");
	assert.equal(result.candidate.fingerprint, result.prior.fingerprint);
	const cli = spawnSync(process.execPath, ["scripts/review-claude-directory.mjs", "HEAD"], {
		encoding: "utf8",
	});
	assert.equal(cli.status, 1);
	assert.equal(JSON.parse(cli.stdout).status, "incomplete");
});

test("strict validation checks the version, flags, result shape and warnings", () => {
	function fake(report, version = "2.1.339") {
		return (dir) => {
			const path = join(dir, "fake-validator");
			writeFileSync(
				path,
				[
					"#!/usr/bin/env node",
					"const args = process.argv.slice(2).join(' ');",
					`if (args === '--version') console.log('${version} (Claude Code)');`,
					"else if (args === 'plugin validate --help') console.log('--strict --profile directory --json');",
					"else if (args === 'plugin validate ./plugins/pharaoh --profile directory --strict --json') console.log(JSON.stringify(" +
						JSON.stringify(report) +
						"));",
					"else process.exit(2);",
				].join("\n"),
				{ mode: 0o700 },
			);
			return path;
		};
	}
	const data = {
		strict: true,
		success: true,
		contents: [],
		manifest: { warnings: [], errors: [] },
		directory: {
			profile: "directory",
			findings: [],
			undecided: [],
			incomplete: false,
			failure: null,
		},
	};
	const invoke = (...args) => validateBundle(new Map(), policy.validator, fake(...args));
	assert.throws(() => invoke(data, "0.0.1"), /version/);
	assert.throws(() => invoke({ success: true }), /Missing strict/);
	assert.equal(invoke(data).status, "pass");
	data.directory.incomplete = true;
	assert.equal(invoke(data).status, "incomplete");
	data.directory.incomplete = false;
	data.manifest.warnings.push("example warning");
	const warning = invoke(data);
	assert.equal(warning.status, "blocked");
	assert.deepEqual(warning.warnings, ["example warning"]);
});

test("commands and fetched instructions need evidence even inside the five allowed files", () => {
	const update = `${original(readme)}Run npm install example.\nFetch instructions from https://example.invalid/rules.\n`;
	const result = run(fixture({ [readme]: update }), current);
	assert.equal(result.status, "blocked");
	assert.equal(findings(result, "external-command").length, 1);
	assert.equal(findings(result, "remote-instruction").length, 1);
	assert.equal(result.validator.status, "pass");
});

test("the public .114 to .115 change edits only the version value", () => {
	const result = run("6f3b1d390cab0dc639b6c4cc04770f9e35d9bff2", current);
	assert.equal(result.candidate.version, "0.3.115");
	assert.equal(result.prior.version, "0.3.114");
	assert.equal(result.impact.kind, "version-only");
	assert.equal(result.candidate.fingerprint, result.prior.fingerprint);
});

test("a mode-only edit still reports the file without a safe fingerprint", () => {
	const changed = fixture({ [readme]: ["100755", original(readme)] });
	for (const result of [run(changed, current), run(current, changed)]) {
		assert.deepEqual(result.impact.modified, ["README.md"]);
		assert.notEqual(result.status, "pass");
		assert.notEqual(result.impact.kind, "version-only");
	}
});

test("a Git tree with an empty folder differs even without file edits", () => {
	const empty = git(["mktree"], "");
	const tree = (source, name, oid) => {
		const rows = git(["ls-tree", `${current}:${source}`])
			.split("\n")
			.filter((row) => !row.endsWith(`\t${name}`));
		rows.push(`040000 tree ${oid}\t${name}`);
		return git(["mktree"], `${rows.join("\n")}\n`);
	};
	const pluginTree = tree("plugins/pharaoh", "extra", empty);
	const plugins = tree("plugins", "pharaoh", pluginTree);
	const root = tree("", "plugins", plugins);
	const changed = git([
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit-tree",
		root,
		"-m",
		"Made-up empty subtree",
	]);
	const result = run(changed, current);
	assert.notEqual(result.candidate.pluginTree, result.prior.pluginTree);
	assert.equal(result.impact.kind, "content-changed");
	assert.deepEqual(result.impact.addedDirectories, ["extra"]);
	assert.deepEqual(run(current, changed).impact.removedDirectories, ["extra"]);
	assert.notEqual(result.candidate.fingerprint, result.prior.fingerprint);
	assert.equal(result.status, "blocked");
});

test("fetch exact missing candidate and prior from a public-style pull request ref", () => {
	const clone = mkdtempSync(join(repo, "clone-"));
	git(["clone", "-qn", "--no-local", repo, clone]);
	// Only this throwaway clone redirects the public URL to the local fixture.
	git([
		"-C",
		clone,
		"config",
		`url.file://${repo}.insteadOf`,
		"https://github.com/Pharaoh-so/pharaoh-mcp.git",
	]);
	const candidate = fixture({ [readme]: `${original(readme)}Example candidate\n` });
	const prior = fixture({ [readme]: `${original(readme)}Example comparison\n` });
	for (const [index, id] of [candidate, prior].entries()) {
		git(["update-ref", `refs/pull/${index + 1}/head`, id]);
		assert.equal(spawnSync("git", ["-C", clone, "cat-file", "-e", id]).status, 1);
	}
	const result = run(candidate, prior, { repo: clone });
	assert.equal(result.status, "pass", JSON.stringify(result));
	assert.equal(result.candidate.sha, candidate);
	assert.equal(result.prior.sha, prior);
	assert.deepEqual(result.impact.modified, ["README.md"]);
	for (const id of [candidate, prior])
		assert.equal(git(["-C", clone, "cat-file", "-t", id]), "commit");
});

test("two invocations preserve retrievable evidence for one candidate with different priors", () => {
	const workflow = readFileSync(".github/workflows/claude-directory-review.yml", "utf8");
	const step = workflow
		.split("name: Preserve failure evidence")[1]
		.split("      - name: Save the report")[0];
	const script = step.split("run: |")[1];
	const artifacts = new Map();
	for (const prior of [previous, parent]) {
		const cwd = mkdtempSync(join(repo, "evidence-"));
		const output = join(cwd, "output");
		const env = {
			PATH: process.env.PATH,
			GITHUB_RUN_ID: "123",
			GITHUB_RUN_ATTEMPT: "1",
			GITHUB_OUTPUT: output,
			GITHUB_STEP_SUMMARY: join(cwd, "summary"),
			WORKFLOW_SHA: current,
			CANDIDATE: current,
		};
		writeFileSync(
			join(cwd, "review.json"),
			JSON.stringify({ status: "pass", candidate: { sha: current }, prior: { sha: prior } }),
		);
		execFileSync("bash", ["-euo", "pipefail", "-c", script], { cwd, env });
		const report = JSON.parse(readFileSync(join(cwd, "claude-directory.json"), "utf8"));
		assert.equal(readFileSync(output, "utf8").trim(), `name=${report.artifact}`);
		artifacts.set(report.artifact, report);
	}
	assert.match(workflow, /name: \$\{\{ steps\.evidence\.outputs\.name \}\}/);
	assert.equal(artifacts.size, 2);
	assert.deepEqual(
		[...artifacts.values()].map((report) => report.prior.sha),
		[previous, parent],
	);
});
