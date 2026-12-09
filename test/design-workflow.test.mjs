/** Exercise the public workflow's actual worker commands with a local test signer and an eligible private-PR fixture. */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
// Read the YAML parser from the release's frozen ESLint configuration dependencies.
const requireEslint = createRequire(require.resolve("@eslint/eslintrc/package.json"));
const jobs = requireEslint("js-yaml").load(
	readFileSync(join(root, ".github/workflows/design-lint.yml"), "utf8"),
).jobs;
const step = (job, id) => jobs[job].steps.find((s) => s.id === id);
const exec = promisify(execFile);

test("private PR evaluation, signature policy and optional native results stay bound to the current attempt", async (t) => {
	const runner = mkdtempSync(join(tmpdir(), "pharaoh-release-smoke-"));
	t.after(() => rmSync(runner, { recursive: true, force: true }));
	const tree = join(runner, "checkout"),
		output = join(runner, "output");
	mkdirSync(tree);
	const git = (...args) => execFileSync("git", args, { cwd: tree, encoding: "utf8" }).trim();
	git("init", "-q");
	git("remote", "add", "origin", "https://github.com/example/design-fixture.git");
	const vision = "Use the shared palette.\n";
	writeFileSync(join(tree, "VISION.md"), vision);
	writeFileSync(
		join(tree, "theme.ts"),
		"export const THEME = `:root { --gold: gold; } a { color: var(--gold); }`;\n",
	);
	git("add", "VISION.md", "theme.ts");
	git(
		"-c",
		"user.name=Release fixture",
		"-c",
		"user.email=fixture@localhost",
		"commit",
		"-qm",
		"Fixture",
	);
	const sha = git("rev-parse", "HEAD");
	const env = {
		PATH: process.env.PATH,
		HOME: runner,
		RUNNER_TEMP: runner,
		GITHUB_WORKSPACE: tree,
		GITHUB_ACTIONS: "true",
		GITHUB_REPOSITORY_ID: "123",
		GITHUB_REPOSITORY: "example/design-fixture",
		GITHUB_REPOSITORY_OWNER: "example",
		GITHUB_SHA: sha,
		GITHUB_RUN_ID: "45",
		GITHUB_RUN_ATTEMPT: "2",
		GITHUB_REF: "refs/pull/1/merge",
		CI: "true",
		GITHUB_OUTPUT: output,
		// What the reusable workflow's job env passes a caller that doesn't require post-quantum
		// signatures. The CLI verifies ML-DSA-65 by default unless told 0.
		PHARAOH_DESIGN_REQUIRE_PQ: "0",
	};
	const marker = `45:2:${sha}`;
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	// From Pharaoh-so/pharaoh#2110 the CLI trusts only pinned Ed25519 design keys. A local
	// signer is trusted the way a dedicated server's is: its RFC 7638 thumbprint, configured.
	const edJwk = publicKey.export({ format: "jwk" });
	env.PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS = createHash("sha256")
		.update(JSON.stringify({ crv: edJwk.crv, kty: edJwk.kty, x: edJwk.x }))
		.digest("base64url");
	const server = createServer((req, res) => {
		if (req.url !== "/api/design/keys") {
			res.writeHead(404).end();
			return;
		}
		res
			.writeHead(200, { "content-type": "application/json" })
			.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture" }] }));
	});
	await new Promise((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const now = Math.floor(Date.now() / 1000);
	const rule = {
		id: "link",
		kind: "css-token",
		file: "theme.ts",
		template: "THEME",
		selector: "a",
		property: "color",
		token: "--gold",
		theme: "base",
		severity: "error",
	};
	const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
	const unsigned = [
		encode({ kid: "fixture", alg: "EdDSA" }),
		encode({
			schemaVersion: 1,
			iss: origin,
			aud: "pharaoh-design-lint",
			repoId: "123",
			repoSlug: env.GITHUB_REPOSITORY,
			runId: "45",
			runAttempt: "2",
			sha,
			iat: now,
			exp: now + 300,
			epoch: "fixture",
			revision: 1,
			visionDigest: createHash("sha256").update(vision).digest("hex"),
			rules: [rule],
		}),
	].join(".");
	writeFileSync(
		join(runner, "design-policy.json"),
		JSON.stringify({
			bundle: unsigned + "." + sign(null, Buffer.from(unsigned), privateKey).toString("base64url"),
		}),
	);
	const bin = join(runner, "design-tool/node_modules/.bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(
		join(bin, "pharaoh-mcp"),
		`#!/usr/bin/env node\nprocess.argv.push("--server", ${JSON.stringify(origin)});\nimport(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});\n`,
		{ mode: 0o755 },
	);
	const run = async (job, id, flags = {}, expected = 0) => {
		writeFileSync(output, "");
		const r = await exec("bash", ["-eo", "pipefail", "-c", step(job, id).run], {
			cwd: tree,
			env: { ...env, ...flags },
		}).catch((e) => e);
		assert.equal(r.code ?? 0, expected, r.stdout + r.stderr);
		return Object.fromEntries(
			readFileSync(output, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => line.split("=")),
		);
	};
	await run("evaluate", "materialize");
	await run("evaluate", "verify");
	assert.equal((await run("evaluate", "lint")).exit_code, "0");
	const outcomes = Object.fromEntries(
		["METADATA", "INSTALL", "CHECKOUT", "MATERIALIZE", "EXCHANGE", "VERIFY", "LINT"].map((id) => [
			id + "_OUTCOME",
			"success",
		]),
	);
	const classified = await run("evaluate", "classify", { ...outcomes, LINT_EXIT: "0" });
	assert.equal(classified.classification, "pass");
	const gate = {
		ELIGIBLE: "true",
		ESLINT_ENABLED: "false",
		EVALUATION: "success",
		CLASSIFICATION: classified.classification,
		EVALUATION_MARKER: classified.completion_marker,
		NATIVE_RESULT: "skipped",
		NATIVE_MARKER: "",
	};
	await run("result", "gate", gate);
	const verification = () => readFileSync(join(runner, "design-verification.log"), "utf8");
	const source = readFileSync(join(root, "src/design-projection.ts"), "utf8");
	// A key the origin serves but nobody pinned never verifies a policy.
	if (source.includes("PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS")) {
		// Pin a well-formed thumbprint of another key, so this exercises "served but unpinned",
		// not a malformed-pin rejection.
		const otherJwk = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" });
		const otherPin = createHash("sha256")
			.update(JSON.stringify({ crv: otherJwk.crv, kty: otherJwk.kty, x: otherJwk.x }))
			.digest("base64url");
		await run("evaluate", "verify", { PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS: otherPin }, 2);
		assert.match(verification(), /Invalid, stale or mismatched signed design policy/);
	}
	// Strict mode without configured pins. Before Pharaoh-so/pharaoh#1852 the CLI verified
	// and failed; from #1852 it refused before verifying; from #1925 it verifies against the
	// package's pinned design keys (PINNED_SIGNERS), which never pinned this fixture's key.
	const refusesWithoutPins =
		source.includes("designVerificationPins") && !source.includes("PINNED_SIGNERS");
	await run("evaluate", "verify", { PHARAOH_DESIGN_REQUIRE_PQ: "1" }, 2);
	assert.match(
		verification(),
		refusesWithoutPins
			? /Configure independently trusted PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS/
			: /Post-quantum design signature verification failed/,
	);
	// With a pin, strict mode verifies, and a policy no pinned ML-DSA-65 key signed fails.
	await run(
		"evaluate",
		"verify",
		{ PHARAOH_DESIGN_REQUIRE_PQ: "1", PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS: "A".repeat(43) },
		2,
	);
	assert.match(verification(), /Post-quantum design signature verification failed/);
	const rejected = await run(
		"evaluate",
		"classify",
		{ ...outcomes, VERIFY_OUTCOME: "failure", LINT_OUTCOME: "skipped" },
		1,
	);
	await run(
		"result",
		"gate",
		{ ...gate, EVALUATION: "failure", CLASSIFICATION: rejected.classification },
		1,
	);
	assert.equal(rejected.classification, "verification_failed");
	// Use a real flat ESLint config and the adapter from the release under test.
	const scope = join(runner, "design-tool/node_modules/@pharaoh-so");
	mkdirSync(scope, { recursive: true });
	symlinkSync(root, join(scope, "mcp"), "dir");
	mkdirSync(join(tree, "node_modules"));
	symlinkSync(
		dirname(require.resolve("eslint/package.json")),
		join(tree, "node_modules/eslint"),
		"dir",
	);
	writeFileSync(
		join(tree, "eslint.config.cjs"),
		'module.exports = [{files:["*.js"],rules:{"no-debugger":"error"}}];\n',
	);
	writeFileSync(join(tree, "app.js"), "const ready = true;\n");
	await run("native-eslint", "eslint");
	const enabled = {
		...gate,
		ESLINT_ENABLED: "true",
		NATIVE_RESULT: "success",
		NATIVE_MARKER: marker,
	};
	await run("result", "gate", enabled);
	writeFileSync(join(tree, "app.js"), "debugger;\n");
	await run("native-eslint", "eslint", {}, 1);
	for (const change of [
		{ ELIGIBLE: "false" },
		{ NATIVE_RESULT: "failure" },
		{ NATIVE_MARKER: "" },
		{ EVALUATION_MARKER: `45:1:${sha}` },
	])
		await run("result", "gate", { ...enabled, ...change }, 1);
});
