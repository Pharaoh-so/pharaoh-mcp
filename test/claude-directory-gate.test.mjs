import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { review } from "../scripts/review-claude-directory.mjs";

const gate = readFileSync(".github/workflows/claude-directory-gate.yml", "utf8");
const reviewer = readFileSync(".github/workflows/claude-directory-review.yml", "utf8");
const pin = "e0657555844fac8ef3d01d7294715f79e982d089";
const candidate = "6f3b1d390cab0dc639b6c4cc04770f9e35d9bff2";
const prior = "eba58b6acb8e87037d507c76b3c76007a9a1ccc1";

test("only PRs targeting claude-directory call the pinned reviewer, including retargets", () => {
	assert.match(
		gate,
		/\non:\n {2}pull_request:\n {4}branches: \[claude-directory\]\n {4}types: \[opened, reopened, synchronize, edited\]\n\npermissions:\n {2}contents: read\n\njobs:/,
	);
	assert.doesNotMatch(gate, /secrets:|actions\/checkout|continue-on-error|: write|merge-multiple:/);
	assert.match(
		gate,
		/review:\n {4}if: github\.event\.pull_request\.head\.repo\.full_name == github\.repository\n/,
	);
	assert.ok(
		gate.includes(
			`uses: Pharaoh-so/pharaoh-mcp/.github/workflows/claude-directory-review.yml@${pin}\n`,
		),
	);
	assert.ok(gate.includes(`PIN: ${pin}\n`));
	for (const [name, ref] of [
		["candidate", "head"],
		["prior", "base"],
	]) {
		for (const key of [name, name.toUpperCase()]) {
			assert.ok(gate.includes(`${key}: \${{ github.event.pull_request.${ref}.sha }}\n`));
		}
	}
	assert.match(
		gate,
		/gate:\n {4}name: Claude Directory release gate\n {4}needs: review\n {4}if: always\(\)\n/,
	);
	assert.match(gate, /actions\/download-artifact@[a-f0-9]{40} /);
	assert.ok(
		gate.includes(`pattern: claude-directory-\${{ github.run_id }}-\${{ github.run_attempt }}-*`),
	);
	assert.match(
		gate,
		/git clone --no-checkout --branch main https:\/\/github.com\/Pharaoh-so\/pharaoh-mcp.git verifier/,
	);
	assert.ok(reviewer.includes("      - .github/workflows/claude-directory-gate.yml\n"));
	assert.ok(reviewer.includes("      - test/claude-directory-gate.test.mjs\n"));
	assert.ok(
		reviewer.includes(
			"node --test test/claude-directory.test.mjs test/claude-directory-gate.test.mjs",
		),
	);
});

test("the required job fails unless the reusable workflow succeeded", () => {
	assert.ok(gate.includes(`RESULT: \${{ needs.review.result }}`));
	const command = gate.match(/^ {8}run: (.+)$/m)[1];
	for (const RESULT of ["success", "skipped", "failure", "cancelled", ""]) {
		const { status } = spawnSync("bash", ["-e", "-c", command], { env: { RESULT } });
		assert.equal(status, RESULT === "success" ? 0 : 1, RESULT);
	}
});

// Use real commit objects and run the workflow's shell block in a disposable clone.
// Only the external CLI result is synthetic, with the policy pin for the Linux runner.
const root = mkdtempSync(join(tmpdir(), "directory-gate-"));
after(() => rmSync(root, { recursive: true, force: true }));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
git("clone", "-qn", "--shared", process.cwd(), ".");
const restore = gate.match(/^ {10}(git restore .+)$/m)[1];
execFileSync("bash", ["-e", "-c", restore], { cwd: root });
const command = gate
	.split("        run: |\n")
	.at(-1)
	.replace(/^ {10}/gm, "");
const artifact = "claude-directory-123-2-12345678-abcd-4000-8000-0123456789ab";
const receipt = {
	...review({
		repo: root,
		candidate,
		prior,
		validate: (_blobs, policy) => ({
			status: "pass",
			platform: "linux-x64",
			integrity: policy.integrity["linux-x64"],
			exitCode: 0,
			warnings: [],
			errors: [],
			directory: {
				profile: "directory",
				findings: [],
				undecided: [],
				incomplete: false,
				failure: null,
			},
			advice: [],
		}),
	}),
	workflow: pin,
	artifact,
};

function verify(report, names = [artifact]) {
	const temp = mkdtempSync(join(root, "attempt-"));
	mkdirSync(join(temp, "receipts"));
	for (const name of names) {
		const dir = join(temp, "receipts", name);
		mkdirSync(dir);
		writeFileSync(join(dir, "claude-directory.json"), JSON.stringify(report));
	}
	const result = spawnSync("bash", ["-e", "-c", command], {
		cwd: root,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			RUNNER_TEMP: temp,
			GITHUB_RUN_ID: "123",
			GITHUB_RUN_ATTEMPT: "2",
			CANDIDATE: candidate,
			PRIOR: prior,
			PIN: pin,
		},
	});
	assert.ifError(result.error);
	return result;
}

test("a complete receipt for this exact release comparison passes", () => {
	assert.equal(receipt.status, "pass", JSON.stringify(receipt.findings));
	assert.equal(receipt.impact.kind, "version-only");
	const result = verify(receipt);
	assert.equal(result.status, 0, result.stderr);
});

test("require a single artifact from this run and attempt, with matching identity", () => {
	assert.equal(verify(receipt, []).status, 1);
	assert.equal(verify(receipt, [artifact, artifact.replace("abcd", "dcba")]).status, 1);
	for (const name of [
		artifact.replace("-2-", "-1-"),
		artifact.replace("-123-", "-124-"),
		"claude-directory-123-2-incomplete",
	]) {
		assert.equal(verify({ ...receipt, artifact: name }, [name]).status, 1, name);
	}
	assert.equal(verify({ ...receipt, artifact: artifact.replace("abcd", "dcba") }).status, 1);
});

test("refuse blocked, incomplete or contradictory reviews and validator results", () => {
	for (const [field, value] of [
		["status", "blocked"],
		["status", "incomplete"],
		["findings", ["blocker"]],
		["failure", ""],
		["priorFailure", null],
		["validator.status", "blocked"],
		["validator.status", "incomplete"],
		["validator.exitCode", 1],
		["validator.version", "0.0.0"],
		["validator.integrity", undefined],
		["validator.platform", "other"],
		["validator.warnings", ["warning"]],
		["validator.errors", ["error"]],
		["validator.directory.profile", "other"],
		["validator.directory.incomplete", true],
		["validator.directory.failure", "error"],
		["validator.directory.findings", ["finding"]],
		["validator.directory.undecided", ["unknown"]],
	]) {
		const report = structuredClone(receipt);
		const parts = field.split(".");
		const key = parts.pop();
		parts.reduce((object, part) => object[part], report)[key] = value;
		assert.equal(verify(report).status, 1, field);
	}
});

test("recompute both identities, inventories and fingerprints, even across a version bump", () => {
	for (const key of ["candidate", "prior"]) {
		const other = receipt[key === "candidate" ? "prior" : "candidate"];
		for (const [field, replacement] of [
			["sha", other.sha],
			["tree", other.tree],
			["pluginTree", other.pluginTree],
			["version", other.version],
			["files", other.files],
			["directories", undefined],
			["fingerprint", "0".repeat(64)],
			["fingerprint", undefined],
		]) {
			const report = structuredClone(receipt);
			report[key][field] = replacement;
			assert.equal(verify(report).status, 1, `${key}.${field}`);
		}
	}
	assert.equal(verify({ ...receipt, impact: { kind: "unchanged" } }).status, 1);
});

test("reject other workflow pins, invalid reviewers and stale reviewer inputs", () => {
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"tag",
		"-a",
		"fixture-reviewer",
		"-m",
		"Made-up reviewer",
		"HEAD",
	);
	for (const edit of [
		{ workflow: candidate },
		{ reviewer: "HEAD" },
		{ reviewer: git("rev-parse", "fixture-reviewer") },
		{ reviewer: prior },
		{ scriptSha256: "0".repeat(64) },
		{ rules: { ...receipt.rules, sha256: "0".repeat(64) } },
		{ rubric: { ...receipt.rubric, sha256: "0".repeat(64) } },
	]) {
		assert.equal(verify({ ...receipt, ...edit }).status, 1, JSON.stringify(edit));
	}
});
