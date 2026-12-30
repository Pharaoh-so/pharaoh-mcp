/** Adversarial release handoff, rollback and verified provenance identity regressions. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	certificateClaims,
	githubLatestOption,
	hash,
	PACKAGE,
	PACKAGE_REPOSITORY,
	REPOSITORY,
	readPackResult,
	releaseDecision,
	retryRegistryVerification,
	shouldPublish,
	validateArtifact,
	verifyPackPaths,
	verifyProvenance,
	verifySource,
	WORKFLOW,
} from "../scripts/release.mjs";

const commit = "a".repeat(40);
const sourceCommit = "b".repeat(40);
const version = "0.3.48";
const paths = [
	"package.json",
	"dist/index.js",
	"dist/index.d.ts",
	"inspect-tools.json",
	"trace-app.html",
	"LICENSE",
];
function fixture(packPaths = paths, packageFiles) {
	const root = mkdtempSync(join(tmpdir(), "pharaoh-release-test-"));
	const directory = join(root, "release");
	mkdirSync(directory);
	for (const path of packPaths) {
		mkdirSync(dirname(join(root, "package", path)), { recursive: true });
		writeFileSync(
			join(root, "package", path),
			path === "package.json"
				? JSON.stringify({
						name: PACKAGE,
						version,
						repository: { type: "git", url: PACKAGE_REPOSITORY },
						files: packageFiles,
					})
				: `public ${path}`,
		);
	}
	const tarballFile = `pharaoh-so-mcp-${version}.tgz`;
	execFileSync(
		"tar",
		["-czf", join(directory, tarballFile), ...packPaths.map((path) => `package/${path}`)],
		{ cwd: root },
	);
	const bytes = readFileSync(join(directory, tarballFile));
	const manifest = {
		schemaVersion: 1,
		sourceRepository: "Pharaoh-so/pharaoh",
		sourceCommit,
		sourcePayloadSha256: "c".repeat(64),
		publicRepository: REPOSITORY,
		publicCommit: commit,
		packageName: PACKAGE,
		version,
		packageRepository: PACKAGE_REPOSITORY,
		tarballFile,
		tarballSha256: hash(bytes),
		integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
	};
	const save = () => {
		const text = `${JSON.stringify(manifest)}\n`;
		writeFileSync(join(directory, "release-manifest.json"), text);
		return hash(text);
	};
	return {
		root,
		directory,
		manifest,
		save,
		clean: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("the exact tarball handoff succeeds; altered bytes, manifest, source and package identity fail", () => {
	const item = fixture();
	try {
		const digest = item.save();
		assert.equal(validateArtifact(item.directory, commit, digest).version, version);
		assert.throws(() => validateArtifact(item.directory, "d".repeat(40), digest));
		assert.throws(() => validateArtifact(item.directory, commit, "0".repeat(64)));
		item.manifest.packageName = "@someone/else";
		assert.throws(() => validateArtifact(item.directory, commit, item.save()));
		item.manifest.packageName = PACKAGE;
		item.manifest.packageRepository = "git+https://github.com/Pharaoh-so/pharaoh.git";
		assert.throws(() => validateArtifact(item.directory, commit, item.save()));
		item.manifest.packageRepository = PACKAGE_REPOSITORY;
		const hashBeforeTamper = item.save();
		writeFileSync(join(item.directory, item.manifest.tarballFile), "different package bytes");
		assert.throws(
			() => validateArtifact(item.directory, commit, hashBeforeTamper),
			/Tarball SHA-256 mismatch/,
		);
	} finally {
		item.clean();
	}
});

test("npm boundary rejects private source, release credentials, traversal, links and missing runtime assets", () => {
	verifyPackPaths(paths);
	verifyPackPaths([...paths, "skills/.gitkeep", "skills/plan/SKILL.md"]);
	verifyPackPaths([...paths, "NOTICE", "npx-skills/plan/SKILL.md", "npx-skills/verify/SKILL.md"]);
	for (const path of [
		"src/mcp/server.ts",
		".npmrc",
		"../credentials.json",
		"dist/../../server.js",
		"scripts/release.mjs",
		"dist/nested/private.js",
		"npx-skills/.gitkeep",
		"npx-skills/plan/run.sh",
		"npx-skills/plan/nested/SKILL.md",
		"project-memory/credentials.json",
		"project-memory/unlisted.mjs",
	])
		assert.throws(() => verifyPackPaths([...paths, path]));
	assert.throws(() => verifyPackPaths(paths.filter((path) => path !== "dist/index.js")));
	const item = fixture();
	try {
		rmSync(join(item.root, "package/dist/index.js"));
		symlinkSync("index.d.ts", join(item.root, "package/dist/index.js"));
		execFileSync(
			"tar",
			[
				"-czf",
				join(item.directory, item.manifest.tarballFile),
				...paths.map((path) => `package/${path}`),
			],
			{ cwd: item.root },
		);
		const bytes = readFileSync(join(item.directory, item.manifest.tarballFile));
		item.manifest.tarballSha256 = hash(bytes);
		item.manifest.integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
		assert.throws(
			() => validateArtifact(item.directory, commit, item.save()),
			/links and special files/,
		);
	} finally {
		item.clean();
	}
});

test("local worktree releases require exact compiled and source assets", () => {
	const modules = [
		"authorization",
		"contracts",
		"dispatch",
		"format",
		"runtime",
		"scope",
		"snapshot",
		"worker-host",
	];
	const raw = [
		"project-memory/local.d.mts",
		"runtime/local-worktree-hook.d.mts",
		"runtime/local-worktree-hook.mjs",
		"runtime/runtime-storage.d.mts",
	];
	const packed = [
		...paths,
		...modules.flatMap((name) => [`dist/local/${name}.js`, `dist/local/${name}.d.ts`]),
		...raw,
	];
	const source = [...modules.map((name) => `src/local/${name}.ts`), ...raw];
	verifyPackPaths(packed, [], source);
	const designError = ["dist/local/design-error.d.ts", "dist/local/design-error.js"];
	const designSource = [...source, "src/local/design-error.ts"];
	verifyPackPaths([...packed, ...designError], [], designSource);
	assert.throws(
		() => verifyPackPaths([...packed, ...designError], [], source),
		/Design error is absent/,
	);
	assert.throws(
		() => verifyPackPaths([...packed, designError[1]], [], designSource),
		/Missing Design error/,
	);
	assert.throws(() => verifyPackPaths(packed), /verified source/);
	assert.throws(
		() => verifyPackPaths([...packed, "dist/local/unlisted.js"], [], source),
		/Unexpected npm file/,
	);
	for (const omitted of packed.slice(paths.length))
		assert.throws(
			() =>
				verifyPackPaths(
					packed.filter((path) => path !== omitted),
					[],
					source,
				),
			/Missing Local worktree/,
		);
	for (const omitted of source)
		assert.throws(
			() =>
				verifyPackPaths(
					packed,
					[],
					source.filter((path) => path !== omitted),
				),
			/verified source/,
		);

	const item = fixture(packed);
	const verified = {
		repository: "Pharaoh-so/pharaoh",
		commit: sourceCommit,
		payloadSha256: item.manifest.sourcePayloadSha256,
		files: source.map((path) => ({ path, sha256: hash(`public ${path}`) })),
	};
	try {
		assert.equal(validateArtifact(item.directory, commit, item.save(), verified).version, version);
		for (const changed of raw) {
			const files = verified.files.map((file) =>
				file.path === changed ? { ...file, sha256: "0".repeat(64) } : file,
			);
			assert.throws(
				() => validateArtifact(item.directory, commit, item.save(), { ...verified, files }),
				/source hash mismatch/,
			);
		}
	} finally {
		item.clean();
	}
});

test("the release handoff requires the complete allowlisted project memory package", () => {
	const packageFiles = ["project-memory"];
	const runtimePaths = [
		"bundle.mjs",
		"execute-turn.mjs",
		"hook-config.mjs",
		"hook-events.mjs",
		"local.mjs",
		"memory-api.mjs",
		"pharaoh-memory-hook.mjs",
		"pharaoh-memory.mjs",
		"setup.d.mts",
		"setup.mjs",
		"user-target.mjs",
	].map((path) => `project-memory/${path}`);
	const worktreePaths = ["graph-cues.mjs", "preferences.d.mts", "preferences.mjs"].map(
		(path) => `project-memory/${path}`,
	);
	const earlier = [...paths, ...runtimePaths];
	const declared = (files) => ({
		repository: "Pharaoh-so/pharaoh",
		commit: sourceCommit,
		payloadSha256: "c".repeat(64),
		files: files.map((path) => ({ path })),
	});
	const olderSource = declared(runtimePaths);
	const worktreeSource = declared([...runtimePaths, ...worktreePaths]);
	const complete = fixture(earlier, packageFiles);
	const incomplete = fixture([...paths, ...runtimePaths.slice(1)], packageFiles);
	const worktree = fixture([...earlier, ...worktreePaths], packageFiles);
	const incompleteWorktree = fixture([...earlier, ...worktreePaths.slice(1)], packageFiles);
	try {
		assert.equal(
			validateArtifact(complete.directory, commit, complete.save(), olderSource).version,
			version,
		);
		assert.throws(
			() => validateArtifact(incomplete.directory, commit, incomplete.save(), olderSource),
			/Missing npm asset: project-memory\/bundle\.mjs/,
		);
		assert.equal(
			validateArtifact(worktree.directory, commit, worktree.save(), worktreeSource).version,
			version,
		);
		assert.throws(
			() =>
				validateArtifact(
					incompleteWorktree.directory,
					commit,
					incompleteWorktree.save(),
					worktreeSource,
				),
			/Missing npm asset: project-memory\/graph-cues\.mjs/,
		);
		assert.throws(
			() => validateArtifact(worktree.directory, commit, worktree.save(), olderSource),
			/Worktree cue assets are absent from the verified source/,
		);
	} finally {
		complete.clean();
		incomplete.clean();
		worktree.clean();
		incompleteWorktree.clean();
	}
});

test("reads actual npm 12 pack JSON and rejects multiple or misidentified packages", () => {
	const packed = { name: PACKAGE, version, filename: `pharaoh-so-mcp-${version}.tgz` };
	assert.equal(readPackResult({ [PACKAGE]: packed }, version), packed);
	assert.equal(readPackResult([packed], version), packed);
	assert.throws(() => readPackResult({ [PACKAGE]: packed, unexpected: packed }, version));
	assert.throws(() => readPackResult([{ ...packed, name: "@someone/else" }], version));
	assert.throws(() => readPackResult([{ ...packed, filename: "../other.tgz" }], version));
});

test("diagnostic runtime is an exact complete pair bound to verified source", () => {
	const diagnostics = [
		"project-memory/diagnostics-collector.mjs",
		"project-memory/diagnostics-sender.mjs",
	];
	const complete = [...paths, ...diagnostics];
	verifyPackPaths(paths, [], paths);
	verifyPackPaths(complete, [], complete);
	for (const omitted of diagnostics) {
		assert.throws(() =>
			verifyPackPaths(
				complete.filter((path) => path !== omitted),
				[],
				complete,
			),
		);
		assert.throws(() =>
			verifyPackPaths(
				complete,
				[],
				complete.filter((path) => path !== omitted),
			),
		);
	}
	assert.throws(() => verifyPackPaths(complete, [], paths), /absent from the verified source/);
	assert.throws(() =>
		verifyPackPaths([...complete, "project-memory/diagnostics-credentials.json"]),
	);
});

test("memory capture runtime is an exact complete pair bound to verified source", () => {
	const capture = ["project-memory/capture.d.mts", "project-memory/capture.mjs"];
	const complete = [...paths, ...capture];
	verifyPackPaths(complete, [], complete);
	for (const omitted of capture) {
		const partial = complete.filter((path) => path !== omitted);
		assert.throws(
			() => verifyPackPaths(partial, [], complete),
			new RegExp(`Missing npm asset: ${omitted}`),
		);
		assert.throws(() => verifyPackPaths(complete, [], partial), /complete memory capture runtime/);
	}
	assert.throws(
		() => verifyPackPaths(complete, [], paths),
		/Memory capture assets are absent from the verified source/,
	);
	assert.throws(
		() => verifyPackPaths([...complete, "project-memory/capture-credentials.json"]),
		/Unexpected npm file: project-memory\/capture-credentials\.json/,
	);
});

test("memory client settings ship only once the verified source declares them", () => {
	const settings = "project-memory/client-settings.mjs";
	// Before the sync that adds it, neither the source nor the pack has it.
	verifyPackPaths(paths, [], paths);
	verifyPackPaths([...paths, settings], [], [...paths, settings]);
	assert.throws(
		() => verifyPackPaths(paths, [], [...paths, settings]),
		/Missing npm asset: project-memory\/client-settings\.mjs/,
	);
	assert.throws(
		() => verifyPackPaths([...paths, settings], [], paths),
		/Memory client settings are absent from the verified source/,
	);
});

function assertSourceBoundAssets(assets, missingAssetsMessage, unlistedPath) {
	const complete = [...paths, ...assets];
	verifyPackPaths(paths, [], paths);
	verifyPackPaths(complete, [], complete);
	for (const missing of assets) {
		const partial = complete.filter((path) => path !== missing);
		assert.throws(() => verifyPackPaths(partial, [], complete), missingAssetsMessage);
		assert.throws(
			() => verifyPackPaths(complete, [], partial),
			/incomplete in the verified source/,
		);
	}
	assert.throws(() => verifyPackPaths(complete), /verified source/);
	assert.throws(
		() => verifyPackPaths([...complete, unlistedPath], [], complete),
		/Unexpected npm file/,
	);
	const item = fixture(complete);
	const verified = {
		repository: "Pharaoh-so/pharaoh",
		commit: sourceCommit,
		payloadSha256: item.manifest.sourcePayloadSha256,
		files: assets.map((path) => ({ path, sha256: hash(`public ${path}`) })),
	};
	try {
		const manifestHash = item.save();
		assert.equal(validateArtifact(item.directory, commit, manifestHash, verified).version, version);
		for (const path of assets) {
			const files = verified.files.map((file) =>
				file.path === path ? { ...file, sha256: hash("different source bytes") } : file,
			);
			assert.throws(
				() => validateArtifact(item.directory, commit, manifestHash, { ...verified, files }),
				(error) => error.message.startsWith(`Native runtime source hash mismatch: ${path}`),
			);
		}
	} finally {
		item.clean();
	}
}

test("native save assets must ship together from verified source", () => {
	assertSourceBoundAssets(
		["runtime/feed-native-host.d.mts", "runtime/feed-native-host.mjs", "runtime/feed-saves.mjs"],
		/Missing Native save npm assets/,
		"runtime/feed-saves-unlisted.mjs",
	);
});

test("the change review completion mod and installer must ship together from verified source", () => {
	assertSourceBoundAssets(
		["hooks/change-review-completion.js", "project-memory/change-review-plugin.mjs"],
		/Missing Change review completion/,
		"hooks/unlisted.js",
	);
});

test("post-quantum design verification files must match the complete promoted source", () => {
	assertSourceBoundAssets(
		["runtime/design-signature.d.mts", "runtime/design-signature.mjs"],
		/Missing Design signature/,
		"runtime/design-signature-unlisted.mjs",
	);
});

test("native feed recap files must match the complete promoted source", () => {
	assertSourceBoundAssets(
		["runtime/feed-recap.d.mts", "runtime/feed-recap.mjs"],
		/Missing Feed recap/,
		"runtime/feed-recap-unlisted.mjs",
	);
});

test("the post-quantum transport files must match the complete promoted source", () => {
	assertSourceBoundAssets(
		["runtime/pharaoh-tls.d.mts", "runtime/pharaoh-tls.mjs"],
		/Missing PQ transport/,
		"runtime/pharaoh-tls-unlisted.mjs",
	);
});

test("the signed release evidence files must match the complete promoted source", () => {
	assertSourceBoundAssets(
		["runtime/release-evidence.d.mts", "runtime/release-evidence.mjs"],
		/Missing Release evidence/,
		"runtime/release-evidence-unlisted.mjs",
	);
});

test("the design contract and ESLint runtime must ship together from verified source", () => {
	assertSourceBoundAssets(
		["runtime/design-contract.d.mts", "runtime/design-contract.mjs", "runtime/design-eslint.mjs"],
		/Missing Design runtime/,
		"runtime/design-unlisted.mjs",
	);
});

test("change review is optional until introduced, then requires its complete source-bound runtime", () => {
	const review = [
		"project-memory/change-review.d.mts",
		"project-memory/change-review.mjs",
		"project-memory/change-review-proof.d.mts",
		"project-memory/change-review-proof.mjs",
	];
	const complete = [...paths, ...review];
	verifyPackPaths(paths, [], paths);
	verifyPackPaths(complete, [], complete);
	for (const missing of review) {
		assert.throws(
			() =>
				verifyPackPaths(
					complete.filter((path) => path !== missing),
					[],
					complete,
				),
			/Missing Change review npm assets/,
		);
		assert.throws(
			() =>
				verifyPackPaths(
					complete,
					[],
					complete.filter((path) => path !== missing),
				),
			/Change review is absent or incomplete in the verified source/,
		);
	}
	assert.throws(() => verifyPackPaths(paths, [], complete), /Missing Change review npm assets/);
	assert.throws(() => verifyPackPaths(complete), /verified source/);
	assert.throws(
		() =>
			verifyPackPaths([...complete, "project-memory/change-review-receipts.json"], [], complete),
		/Unexpected npm file/,
	);
	const item = fixture(complete);
	const verified = {
		repository: "Pharaoh-so/pharaoh",
		commit: sourceCommit,
		payloadSha256: item.manifest.sourcePayloadSha256,
		files: review.map((path) => ({ path, sha256: hash(`public ${path}`) })),
	};
	try {
		assert.equal(validateArtifact(item.directory, commit, item.save(), verified).version, version);
		for (const path of review) {
			const file = join(item.root, "package", path);
			const original = readFileSync(file);
			writeFileSync(file, "altered review executable");
			const tarball = join(item.directory, item.manifest.tarballFile);
			execFileSync("tar", ["-czf", tarball, ...complete.map((name) => `package/${name}`)], {
				cwd: item.root,
			});
			const bytes = readFileSync(tarball);
			item.manifest.tarballSha256 = hash(bytes);
			item.manifest.integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
			assert.throws(
				() => validateArtifact(item.directory, commit, item.save(), verified),
				/source hash mismatch/,
			);
			writeFileSync(file, original);
		}
	} finally {
		item.clean();
	}
});

test("checkout scope helpers require the complete source-bound group only once introduced", () => {
	const scope = [
		"project-memory/install-scope.d.mts",
		"project-memory/install-scope.mjs",
		"runtime/runtime-scope.d.mts",
		"runtime/runtime-scope.mjs",
	];
	const complete = [...paths, ...scope];
	// The current source predates these helpers; it remains releasable without them.
	verifyPackPaths(paths, [], paths);
	verifyPackPaths(complete, [], complete);
	verifyPackPaths([...paths, "dist/install-scope.js", "dist/install-scope.d.ts"], [], paths);
	for (const missing of scope) {
		assert.throws(
			() =>
				verifyPackPaths(
					complete.filter((path) => path !== missing),
					[],
					complete,
				),
			/Missing Install scope npm assets/,
		);
		assert.throws(
			() =>
				verifyPackPaths(
					complete,
					[],
					complete.filter((path) => path !== missing),
				),
			/Install scope is absent or incomplete in the verified source/,
		);
	}
	assert.throws(() => verifyPackPaths(complete, [], paths), /verified source/);
	assert.throws(() => verifyPackPaths(complete), /verified source/);
	assert.throws(() => verifyPackPaths(paths, [], complete), /Missing Install scope npm assets/);
	assert.throws(
		() => verifyPackPaths([...complete, "runtime/runtime-scope-secret.json"], [], complete),
		/Unexpected npm file/,
	);

	const item = fixture(complete);
	const verified = {
		repository: "Pharaoh-so/pharaoh",
		commit: sourceCommit,
		payloadSha256: item.manifest.sourcePayloadSha256,
		files: scope.map((path) => ({ path, sha256: hash(`public ${path}`) })),
	};
	try {
		assert.equal(validateArtifact(item.directory, commit, item.save(), verified).version, version);
		for (const changed of scope) {
			const files = verified.files.map((file) =>
				file.path === changed ? { ...file, sha256: "0".repeat(64) } : file,
			);
			assert.throws(
				() => validateArtifact(item.directory, commit, item.save(), { ...verified, files }),
				/source hash mismatch/,
			);
		}
	} finally {
		item.clean();
	}
});

const handoffCatalog = [
	"runtime/handoff-tasks.mjs",
	"runtime/handoff-tasks.d.mts",
	"runtime/handoff-picker.mjs",
	"runtime/handoff-picker.d.mts",
];
const handoffChat = ["handoff-app.html"];
const handoffManager = ["runtime/handoff-manager.mjs", "runtime/handoff-workers.mjs"];

test("Handoff catalog and picker ship together from verified source", () => {
	assertSourceBoundAssets(
		handoffCatalog,
		/Missing Handoff catalog npm assets/,
		"runtime/handoff-picker-extra.mjs",
	);
});

test("Handoff chat ships only the verified app", () => {
	assertSourceBoundAssets(handoffChat, /Missing Handoff chat npm assets/, "handoff-app-extra.html");
});

test("Handoff manager and workers ship together from verified source", () => {
	assertSourceBoundAssets(
		handoffManager,
		/Missing Handoff manager npm assets/,
		"runtime/handoff-workers-extra.mjs",
	);
});

test("Handoff groups can ship independently and cannot hide a missing group", () => {
	for (const groups of [
		[],
		[handoffCatalog],
		[handoffChat],
		[handoffManager],
		[handoffCatalog, handoffChat],
		[handoffCatalog, handoffManager],
		[handoffChat, handoffManager],
		[handoffCatalog, handoffChat, handoffManager],
	]) {
		const complete = [...paths, ...groups.flat()];
		verifyPackPaths(complete, [], complete);
		for (const group of groups) {
			const partial = complete.filter((path) => !group.includes(path));
			assert.throws(
				() => verifyPackPaths(complete, [], partial),
				/incomplete in the verified source/,
			);
			assert.throws(() => verifyPackPaths(partial, [], complete), /Missing Handoff .* npm assets/);
		}
	}
});

test("Handoff move is optional and requires the complete source-bound package", () => {
	assertSourceBoundAssets(
		[
			"project-memory/handoff-portable.d.mts",
			"project-memory/handoff-portable.mjs",
			"runtime/handoff-move-command.d.mts",
			"runtime/handoff-move-command.mjs",
			"runtime/handoff-move-file.mjs",
			"runtime/handoff-move.d.mts",
			"runtime/handoff-move.mjs",
			"runtime/handoff.d.mts",
		],
		/Missing Handoff move npm assets/,
		"runtime/handoff-move-extra.mjs",
	);
});

test("Handoff is optional until the complete source-bound package is introduced", () => {
	const raw = [
		"project-memory/handoff-store.d.mts",
		"project-memory/handoff-store.mjs",
		"project-memory/memory-api.d.mts",
		"runtime/handoff-pending.mjs",
		"runtime/handoff-quota.mjs",
		"runtime/handoff-transcript.d.mts",
		"runtime/handoff-transcript.mjs",
		"runtime/handoff.mjs",
	];
	const evidenceSource = "src/local/handoff-evidence.ts";
	const source = [...raw, evidenceSource];
	const group = [...raw, "dist/local/handoff-evidence.js", "dist/local/handoff-evidence.d.ts"];
	const packed = [...paths, ...group];
	verifyPackPaths(paths, [], paths);
	verifyPackPaths(packed, [], source);
	for (const missing of group) {
		const partial = packed.filter((path) => path !== missing);
		assert.throws(() => verifyPackPaths(partial, [], source), /Missing Handoff npm assets/);
	}
	for (const missing of source) {
		const partial = source.filter((path) => path !== missing);
		assert.throws(
			() => verifyPackPaths(packed, [], partial),
			/Handoff is absent or incomplete in the verified source/,
		);
	}
	assert.throws(
		() => verifyPackPaths(paths, [], [evidenceSource]),
		/incomplete in the verified source/,
	);
	assert.throws(() => verifyPackPaths(paths, [], source), /Missing Handoff npm assets/);
	assert.throws(() => verifyPackPaths(packed, [], paths), /verified source/);
	assert.throws(
		() => verifyPackPaths([...packed, "dist/local/handoff-extra.js"], [], source),
		/Unexpected npm file/,
	);

	const item = fixture(packed);
	const verified = {
		repository: "Pharaoh-so/pharaoh",
		commit: sourceCommit,
		payloadSha256: item.manifest.sourcePayloadSha256,
		files: source.map((path) => ({ path, sha256: hash(`public ${path}`) })),
	};
	try {
		const digest = item.save();
		assert.equal(validateArtifact(item.directory, commit, digest, verified).version, version);
		assert.throws(() => validateArtifact(item.directory, commit, digest), /verified source/);
		for (const changed of raw) {
			const files = verified.files.map((file) =>
				file.path === changed ? { ...file, sha256: "0".repeat(64) } : file,
			);
			assert.throws(
				() => validateArtifact(item.directory, commit, digest, { ...verified, files }),
				/Native runtime source hash mismatch/,
			);
		}
	} finally {
		item.clean();
	}
});

test("native context stays optional until a complete source-bound package is introduced", () => {
	const raw = [
		"runtime/feed-hooks.d.mts",
		"runtime/feed-hooks.mjs",
		"runtime/feed-identity.d.mts",
		"runtime/feed-identity.mjs",
		"runtime/feed-io.d.mts",
		"runtime/feed-io.mjs",
		"runtime/feed-launcher.mjs",
		"runtime/feed-maintenance.mjs",
		"runtime/feed-profiles.d.mts",
		"runtime/feed-profiles.mjs",
		"runtime/feed-signin.d.mts",
		"runtime/feed-signin.mjs",
		"runtime/feed-store.d.mts",
		"runtime/feed-store.mjs",
		"runtime/native-feed-hook.d.mts",
		"runtime/native-feed-hook.mjs",
	];
	const modules = ["native-feed", "native-feed-maintenance", "native-feed-status"];
	const source = [...raw, ...modules.map((name) => `src/${name}.ts`)];
	const packed = [...raw, ...modules.flatMap((name) => [`dist/${name}.js`, `dist/${name}.d.ts`])];
	verifyPackPaths(paths, [], paths);
	verifyPackPaths([...paths, ...packed], ["runtime"], [...paths, ...source]);
	assert.throws(
		() => verifyPackPaths(paths, [], [...paths, ...source]),
		/Missing Native context npm assets/,
	);
	assert.throws(
		() => verifyPackPaths(paths, [], [...paths, "src/native-feed-status.ts"]),
		/Native context is absent or incomplete in the verified source/,
	);
	assert.throws(
		() => verifyPackPaths([...paths, "dist/native-feed-status.js"], [], paths),
		/Native context is absent or incomplete in the verified source/,
	);
	for (const omitted of packed)
		assert.throws(
			() =>
				verifyPackPaths(
					[...paths, ...packed.filter((path) => path !== omitted)],
					[],
					[...paths, ...source],
				),
			/Missing Native context npm assets/,
		);
	for (const omitted of source)
		assert.throws(
			() =>
				verifyPackPaths(
					[...paths, ...packed],
					[],
					[...paths, ...source.filter((path) => path !== omitted)],
				),
			/Native context is absent or incomplete in the verified source/,
		);
	assert.throws(() => verifyPackPaths([...paths, ...packed]), /verified source/);
	assert.throws(
		() =>
			verifyPackPaths([...paths, "runtime/feed-private.json"], ["runtime"], [...paths, ...source]),
		/Unexpected npm file/,
	);

	const item = fixture([...paths, ...packed], ["runtime"]);
	const verified = {
		repository: "Pharaoh-so/pharaoh",
		commit: sourceCommit,
		payloadSha256: "c".repeat(64),
		files: source.map((path) => ({ path, sha256: hash(Buffer.from(`public ${path}`)) })),
	};
	try {
		assert.equal(validateArtifact(item.directory, commit, item.save(), verified).version, version);
		for (const path of raw) {
			const original = readFileSync(join(item.root, "package", path));
			writeFileSync(join(item.root, "package", path), Buffer.from([0xff, 0x00, 0x41]));
			const tarball = join(item.directory, item.manifest.tarballFile);
			execFileSync(
				"tar",
				["-czf", tarball, ...[...paths, ...packed].map((name) => `package/${name}`)],
				{ cwd: item.root },
			);
			const bytes = readFileSync(tarball);
			item.manifest.tarballSha256 = hash(bytes);
			item.manifest.integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
			assert.throws(
				() => validateArtifact(item.directory, commit, item.save(), verified),
				/Native runtime source hash mismatch/,
			);
			writeFileSync(join(item.root, "package", path), original);
		}
	} finally {
		rmSync(item.root, { recursive: true, force: true });
	}
});

test("setup output and native runtime require complete verified source and reject extra assets", () => {
	const setup = ["dist/setup-prompt.generated.js", "dist/setup-prompt.generated.d.ts"];
	const runtime = [
		"runtime/runtime-bundle.d.mts",
		"runtime/runtime-bundle.mjs",
		"runtime/runtime-client.d.mts",
		"runtime/runtime-client.mjs",
		"runtime/runtime-contract.d.mts",
		"runtime/runtime-contract.mjs",
		"runtime/runtime-hook.mjs",
		"runtime/runtime-hooks.d.mts",
		"runtime/runtime-hooks.mjs",
		"runtime/runtime-metadata.d.mts",
		"runtime/runtime-metadata.mjs",
		"runtime/runtime-native.d.mts",
		"runtime/runtime-native.mjs",
		"runtime/runtime-storage.mjs",
	];
	// The notice and the launcher ship in separate releases, so each group stands alone.
	const notice = ["runtime/update-notice.d.mts", "runtime/update-notice.mjs"];
	const launcher = ["runtime/launcher-v1.d.mts", "runtime/launcher-v1.mjs"];
	const update = [...launcher, ...notice];
	for (const [packed, source] of [
		[setup, ["src/setup-prompt.generated.ts"]],
		[runtime, runtime],
		[notice, notice],
		[launcher, launcher],
	]) {
		verifyPackPaths([...paths, ...packed], [], [...paths, ...source]);
		for (const omitted of packed)
			assert.throws(
				() =>
					verifyPackPaths(
						[...paths, ...packed.filter((path) => path !== omitted)],
						[],
						[...paths, ...source],
					),
				/Missing/,
			);
		for (const omitted of source)
			assert.throws(
				() =>
					verifyPackPaths(
						[...paths, ...packed],
						[],
						[...paths, ...source.filter((path) => path !== omitted)],
					),
				/verified source/,
			);
		assert.throws(() => verifyPackPaths([...paths, ...packed]), /verified source/);
	}
	const complete = [...paths, ...setup, ...runtime, ...update];
	const source = [...paths, "src/setup-prompt.generated.ts", ...runtime, ...update];
	verifyPackPaths(complete, ["runtime"], source);
	for (const unexpected of [
		"runtime/credentials.json",
		"runtime/unreviewed.mjs",
		"dist/unreviewed.generated.js",
		"src/setup-prompt.generated.ts",
	])
		assert.throws(
			() => verifyPackPaths([...complete, unexpected], ["runtime"], [...source, unexpected]),
			/Unexpected npm file/,
		);
	// Every raw runtime file, the updater's launcher included, must match its reviewed source bytes.
	const raw = [...runtime, ...update];
	const item = fixture([...paths, ...raw], ["runtime"]);
	const verified = {
		repository: "Pharaoh-so/pharaoh",
		commit: sourceCommit,
		payloadSha256: "c".repeat(64),
		files: raw.map((path) => ({ path, sha256: hash(Buffer.from(`public ${path}`)) })),
	};
	try {
		assert.equal(validateArtifact(item.directory, commit, item.save(), verified).version, version);
		for (const path of raw) {
			const original = readFileSync(join(item.root, "package", path));
			writeFileSync(join(item.root, "package", path), Buffer.from([0xff, 0x00, 0x41]));
			const tarball = join(item.directory, item.manifest.tarballFile);
			execFileSync(
				"tar",
				["-czf", tarball, ...[...paths, ...raw].map((name) => `package/${name}`)],
				{ cwd: item.root },
			);
			const bytes = readFileSync(tarball);
			item.manifest.tarballSha256 = hash(bytes);
			item.manifest.integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
			assert.throws(
				() => validateArtifact(item.directory, commit, item.save(), verified),
				/Native runtime source hash mismatch/,
			);
			writeFileSync(join(item.root, "package", path), original);
		}
	} finally {
		item.clean();
	}
});

test("release intent uses immutable previous package versions and skips maintenance/PR publication", () => {
	const root = mkdtempSync(join(tmpdir(), "pharaoh-release-intent-"));
	const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	const commitFixture = () => {
		git(["add", "."]);
		git([
			"-c",
			"user.name=Release fixture",
			"-c",
			"user.email=fixture@invalid.example",
			"commit",
			"--quiet",
			"-m",
			"Release fixture",
		]);
		return git(["rev-parse", "HEAD"]);
	};
	try {
		git(["init", "--quiet"]);
		writeFileSync(join(root, "README.md"), "Public repository before source bootstrap.");
		const withoutPackage = commitFixture();
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: PACKAGE, version: "0.3.48" }));
		const priorVersion = commitFixture();
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: PACKAGE, version: "0.3.49" }));
		const currentVersion = commitFixture();
		const push = (before) =>
			shouldPublish(root, { eventName: "push", ref: "refs/heads/main", before });
		assert.equal(push(withoutPackage), true);
		assert.equal(push("0".repeat(40)), true);
		assert.equal(push(priorVersion), true);
		assert.equal(push(currentVersion), false);
		const eventPath = join(root, "event.json");
		const outputPath = join(root, "github-output");
		writeFileSync(eventPath, JSON.stringify({ before: currentVersion }));
		const stdout = execFileSync(
			process.execPath,
			[fileURLToPath(new URL("../scripts/release.mjs", import.meta.url)), "intent"],
			{
				cwd: root,
				encoding: "utf8",
				env: {
					...process.env,
					GITHUB_EVENT_NAME: "push",
					GITHUB_REF: "refs/heads/main",
					GITHUB_EVENT_PATH: eventPath,
					GITHUB_OUTPUT: outputPath,
				},
			},
		);
		assert.equal(stdout.trim(), "Release intent: false");
		assert.equal(readFileSync(outputPath, "utf8"), "should-publish=false\n");
		assert.equal(
			shouldPublish(root, { eventName: "pull_request", ref: "refs/pull/1/merge" }),
			false,
		);
		assert.equal(
			shouldPublish(root, { eventName: "workflow_dispatch", ref: "refs/heads/main" }),
			true,
		);
		assert.equal(
			shouldPublish(root, { eventName: "workflow_dispatch", ref: "refs/heads/topic" }),
			false,
		);
		assert.throws(() => push("HEAD:package.json; false"));
		assert.throws(() => push("f".repeat(40)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("source record checks actual contents, modes, sorted aggregate and rejects ancestor symlinks", () => {
	const root = mkdtempSync(join(tmpdir(), "pharaoh-source-test-"));
	try {
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src/index.ts"), "public source\n");
		chmodSync(join(root, "src/index.ts"), 0o644);
		const files = [{ path: "src/index.ts", sha256: hash("public source\n"), mode: "100644" }];
		const source = {
			version: 1,
			repository: "Pharaoh-so/pharaoh",
			commit: sourceCommit,
			files,
			payloadSha256: hash(`src/index.ts\0${files[0].sha256}\0${files[0].mode}\n`),
		};
		writeFileSync(join(root, "pharaoh-source.json"), JSON.stringify(source));
		assert.equal(verifySource(root).commit, sourceCommit);
		writeFileSync(join(root, "src/index.ts"), "changed");
		assert.throws(() => verifySource(root), /Source hash mismatch/);
		writeFileSync(join(root, "src/index.ts"), "public source\n");
		chmodSync(join(root, "src/index.ts"), 0o755);
		assert.throws(() => verifySource(root), /Source mode mismatch/);
		rmSync(join(root, "src"), { recursive: true });
		symlinkSync(tmpdir(), join(root, "src"));
		assert.throws(() => verifySource(root), /Source link rejected/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("publication resumes identical versions and rejects changed bytes or older/latest rollbacks", () => {
	const item = fixture();
	try {
		const packument = { name: PACKAGE, versions: {}, "dist-tags": {} };
		assert.equal(releaseDecision(packument, item.manifest), "publish");
		packument.versions[version] = {
			name: PACKAGE,
			version,
			repository: { url: PACKAGE_REPOSITORY },
			dist: { integrity: item.manifest.integrity },
		};
		assert.equal(releaseDecision(packument, item.manifest), "resume");
		packument["dist-tags"].latest = "0.3.49";
		assert.equal(releaseDecision(packument, item.manifest), "resume");
		packument.versions[version].dist.integrity = "sha512-different";
		assert.throws(() => releaseDecision(packument, item.manifest), /different bytes/);
		delete packument.versions[version];
		packument["dist-tags"].latest = "0.3.49";
		assert.throws(() => releaseDecision(packument, item.manifest), /Refusing older release/);
		packument["dist-tags"].latest = "0.3.9";
		packument.versions["0.4.0"] = {};
		assert.throws(() => releaseDecision(packument, item.manifest), /Refusing older release/);
	} finally {
		item.clean();
	}
});

test("keeps verifying while npm processing takes several minutes", async () => {
	let attempts = 0;
	const waits = [];
	const result = await retryRegistryVerification(
		async () => {
			attempts++;
			if (attempts < 9) throw new Error("npm is still processing the accepted publication");
			return "verified bytes and provenance";
		},
		async (ms) => {
			waits.push(ms);
		},
	);
	assert.equal(result, "verified bytes and provenance");
	assert.equal(attempts, 9);
	assert.deepEqual(waits, Array(8).fill(15_000));
});

test("fails closed with the verification error after 30 minutes of attempts and no final extra wait", async () => {
	let attempts = 0;
	let waits = 0;
	const failure = new Error("Published provenance does not match the release");
	await assert.rejects(
		() =>
			retryRegistryVerification(
				async () => {
					attempts++;
					throw failure;
				},
				async (ms) => {
					assert.equal(ms, 15_000);
					waits++;
				},
			),
		(error) => error === failure,
	);
	assert.equal(attempts, 120);
	assert.equal(waits, 119);
});

test("rerunning an older failed tag job cannot replace a newer GitHub Latest release", () => {
	assert.equal(githubLatestOption("0.3.49", "mcp-proxy-v0.3.49", "0.3.48"), "false");
	assert.equal(githubLatestOption("0.3.48", "mcp-proxy-v0.3.49", "0.3.48"), "false");
	assert.equal(githubLatestOption("0.3.49", "mcp-proxy-v0.3.48", "0.3.49"), "true");
	assert.equal(githubLatestOption("0.3.49", null, "0.3.49"), "true");
	assert.equal(githubLatestOption("0.3.49", "unrecognized-tag", "0.3.49"), "false");
});

test("npm-verified provenance must bind the exact tarball to this public main workflow and certificate source SHA", () => {
	const item = fixture();
	try {
		const workflow = {
			ref: "refs/heads/main",
			repository: `https://github.com/${REPOSITORY}`,
			path: WORKFLOW,
		};
		const statement = {
			subject: [
				{
					name: `pkg:npm/%40pharaoh-so/mcp@${version}`,
					digest: {
						sha512: Buffer.from(item.manifest.integrity.slice(7), "base64").toString("hex"),
					},
				},
			],
			predicateType: "https://slsa.dev/provenance/v1",
			predicate: {
				buildDefinition: {
					externalParameters: { workflow },
					resolvedDependencies: [
						{
							uri: `git+https://github.com/${REPOSITORY}@refs/heads/main`,
							digest: { gitCommit: commit },
						},
					],
				},
			},
		};
		const envelope = {
			dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString("base64") },
			verificationMaterial: { certificate: { rawBytes: "Y2VydA==" } },
		};
		const report = {
			invalid: [],
			missing: [],
			verified: [
				{
					name: PACKAGE,
					version,
					registry: "https://registry.npmjs.org/",
					attestationBundles: [{ predicateType: statement.predicateType, bundle: envelope }],
				},
			],
		};
		const claims = {
			san: `URI:https://github.com/${REPOSITORY}/${WORKFLOW}@refs/heads/main`,
			claims: {
				8: "https://token.actions.githubusercontent.com",
				12: `https://github.com/${REPOSITORY}`,
				13: commit,
				14: "refs/heads/main",
			},
		};
		assert.equal(
			verifyProvenance(report, item.manifest, () => claims).predicateType,
			statement.predicateType,
		);
		for (const [key, value] of [
			[8, "https://other-issuer.example"],
			[12, "https://github.com/attacker/fork"],
			[13, "f".repeat(40)],
			[14, "refs/heads/topic"],
		]) {
			assert.throws(() =>
				verifyProvenance(report, item.manifest, () => ({
					...claims,
					claims: { ...claims.claims, [key]: value },
				})),
			);
		}
		assert.throws(() =>
			verifyProvenance(report, item.manifest, () => ({
				...claims,
				san: `URI:https://github.com/${REPOSITORY}/.github/workflows/other.yml@refs/heads/main`,
			})),
		);
		workflow.repository = "https://github.com/attacker/fork";
		envelope.dsseEnvelope.payload = Buffer.from(JSON.stringify(statement)).toString("base64");
		assert.throws(() => verifyProvenance(report, item.manifest, () => claims));
		assert.throws(
			() =>
				verifyProvenance({ invalid: [], missing: [], verified: [] }, item.manifest, () => claims),
			/did not cryptographically verify/,
		);
	} finally {
		item.clean();
	}
});

test("reads authenticated Fulcio identity extensions from a real npm provenance certificate", () => {
	// Public certificate from registry.npmjs.org/-/npm/v1/attestations/@modelcontextprotocol%2fsdk@1.26.0.
	// Cryptographic validity is npm's responsibility; this fixture proves our DER identity reader.
	const result = certificateClaims(
		readFileSync(new URL("fixtures/npm-provenance-certificate.pem", import.meta.url)),
	);
	assert.equal(
		result.san,
		"URI:https://github.com/modelcontextprotocol/typescript-sdk/.github/workflows/main.yml@refs/tags/v1.26.0",
	);
	assert.equal(result.claims[8], "https://token.actions.githubusercontent.com");
	assert.equal(result.claims[12], "https://github.com/modelcontextprotocol/typescript-sdk");
	assert.equal(result.claims[13], "fe9c07b465871394c7069207c86513df9c1194a4");
	assert.equal(result.claims[14], "refs/tags/v1.26.0");
});

test("only cold, unsharded quality runs start both long handoff files first", async () => {
	const { BaseSequencer } = await import("vitest/node");
	async function loadConfig(overrides) {
		const original = process.env;
		try {
			process.env = {
				...original,
				GITHUB_ACTIONS: "true",
				GITHUB_REPOSITORY: REPOSITORY,
				GITHUB_JOB: "quality",
				GITHUB_EVENT_NAME: "pull_request",
				GITHUB_REF: "refs/pull/1/merge",
				...overrides,
			};
			const config = await import(`../vitest.config.ts?${new URLSearchParams(overrides)}`);
			return config.default.test;
		} finally {
			process.env = original;
		}
	}

	const { projects, sequence } = await loadConfig({});
	const Sequencer = sequence?.sequencer;
	assert.ok(Sequencer?.prototype instanceof BaseSequencer);
	const main = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" };
	assert.ok((await loadConfig(main)).sequence?.sequencer?.prototype instanceof BaseSequencer);
	for (const overrides of [
		{ GITHUB_ACTIONS: "false" },
		{ GITHUB_REPOSITORY: "fork/pharaoh-mcp" },
		{ GITHUB_JOB: "design-smoke" },
		{ ...main, GITHUB_EVENT_NAME: "workflow_dispatch" },
		{ ...main, GITHUB_REF: "refs/heads/topic" },
	]) {
		assert.equal((await loadConfig(overrides)).sequence?.sequencer, undefined);
	}

	const root = join(tmpdir(), "proxy");
	const [unit, latency] = projects.map(({ test }) => ({
		name: test.name,
		config: { isolate: true, ...test },
	}));
	const sizes = new Map();
	const results = new Map();
	function spec(path, size, project = unit) {
		sizes.set(`${project.name}:${path}`, { size });
		return { project, moduleId: join(root, path) };
	}
	const automatic = spec("tests/handoff-automatic.test.ts", 10);
	const move = spec("tests/handoff-machine-move.test.ts", 20);
	const nested = spec("tests/nested/tests/handoff-automatic.test.ts", 30);
	const large = spec("tests/ordinary.test.ts", 40);
	const native = spec("tests/native-feed-hook.test.ts", 50, latency);
	const other = spec("tests/other.test.ts", 5, {
		name: "other",
		config: { ...unit.config, name: "other" },
	});
	const files = [native, move, large, automatic, nested];
	const ctx = {
		config: { root },
		cache: {
			getFileStats: (key) => sizes.get(key),
			getFileTestResults: (key) => results.get(key),
		},
	};
	const base = new BaseSequencer(ctx);
	const quality = new Sequencer(ctx);
	async function check(selection, expected) {
		const order = expected ?? (await base.sort(selection));
		const actual = await quality.sort(selection);
		assert.equal(actual.length, order.length);
		for (const [index, file] of order.entries()) assert.equal(actual[index], file);
	}

	await check(files, [automatic, move, large, nested, native]);
	await check([...files, other], [other, automatic, move, large, nested, native]);
	await check([large, move, automatic], [automatic, move, large]);
	await check([]);
	await check([large, nested, move]);
	await check([large, automatic]);
	await check([...files, { ...automatic }]);
	await check([...files, move]);
	await check([large, automatic, { ...move, project: { ...unit } }]);

	const medium = spec("tests/medium.test.ts", 25);
	const small = spec("tests/small.test.ts", 15);
	const auth = spec("tests/auth-flow-e2e.integration.test.ts", 12);
	const workers = spec("tests/handoff-workers.test.ts", 8);
	const cold = [...files, other, medium, small, auth, workers];
	await check(cold, [other, automatic, move, large, nested, auth, medium, small, workers, native]);
	await check(
		[...files, medium, auth, workers],
		[automatic, move, large, nested, auth, medium, workers, native],
	);
	for (const ahead of [[], [large], [large, nested]]) {
		await check(
			[workers, auth, ...ahead, move, automatic],
			[automatic, move, ...ahead, auth, workers],
		);
	}

	async function checkPairOnly(tail, foreign) {
		const selection = [...files, medium, ...tail];
		const expected = [automatic, move, large, nested, medium, ...tail, native];
		if (foreign) {
			selection.push(foreign);
			const order = await base.sort(selection);
			expected.splice(order.indexOf(foreign), 0, foreign);
		}
		await check(selection, expected);
	}
	const nestedAuth = spec("tests/nested/tests/auth-flow-e2e.integration.test.ts", 12);
	const nestedWorkers = spec("tests/nested/tests/handoff-workers.test.ts", 8);
	const secondUnit = { ...unit };
	const otherAuth = { ...auth, project: secondUnit };
	const otherWorkers = { ...workers, project: secondUnit };
	await checkPairOnly([auth]);
	await checkPairOnly([workers]);
	await checkPairOnly([nestedAuth, workers]);
	await checkPairOnly([auth, nestedWorkers]);
	await checkPairOnly([auth, { ...auth }, workers]);
	await checkPairOnly([auth, workers, { ...workers }]);
	await checkPairOnly([workers], otherAuth);
	await checkPairOnly([auth], otherWorkers);
	await checkPairOnly([auth, workers], otherAuth);
	await checkPairOnly([auth, workers], otherWorkers);

	ctx.config.shard = { index: 1, count: 1 };
	await check(files);
	await check(cold);
	delete ctx.config.shard;
	results.set("unit:tests/nested/tests/handoff-automatic.test.ts", { failed: true, duration: 1 });
	await check(files);
	await check(cold);
	results.clear();
	results.set("native-feed-latency:tests/native-feed-hook.test.ts", { failed: false, duration: 1 });
	await check(files);
	await check(cold);
	await check([...cold, otherWorkers]);
});

test("publish permissions are separated from package builds and write access", () => {
	const workflow = readFileSync(
		new URL("../.github/workflows/publish-mcp-proxy.yml", import.meta.url),
		"utf8",
	);
	const require = createRequire(import.meta.url);
	const releaseTools = createRequire(require.resolve("@eslint/eslintrc/package.json"));
	const { jobs } = releaseTools("js-yaml").load(workflow);
	const smoke = jobs["design-smoke"],
		quality = jobs.quality;
	assert.deepEqual(smoke.permissions, { contents: "read" });
	assert.ok(
		smoke.steps.some((step) => step.run?.includes("node --test test/design-workflow.test.mjs")),
	);
	assert.equal(quality.needs, "design-smoke");
	assert.equal(quality.if, "always()");
	const guard = quality.steps[0];
	assert.equal(guard.env.SMOKE_RESULT, "${{ needs.design-smoke.result }}");
	for (const result of ["success", "failure", "cancelled", "skipped", ""]) {
		const check = () => execFileSync("sh", ["-c", guard.run], { env: { SMOKE_RESULT: result } });
		if (result === "success") check();
		else assert.throws(check);
	}
	const signer = workflow.split("\n  evidence:\n")[1].split("\n  publish:\n")[0];
	assert.match(signer, /environment: npm-publish/);
	assert.match(signer, /permissions:\n {6}contents: write\n {4}steps:/);
	assert.doesNotMatch(signer, /id-token|npm ci|npm run|NPM_TOKEN/);
	assert.deepEqual(jobs.publish.needs, ["quality", "evidence"]);
	const publisher = workflow.split("\n  publish:\n")[1].split("\n  tag:\n")[0];
	assert.match(publisher, /environment: npm-publish/);
	assert.match(publisher, /needs\.quality\.outputs\.should-publish == 'true'/);
	assert.match(workflow, /fetch-depth: 0/);
	assert.match(publisher, /contents: read\n {6}id-token: write/);
	assert.match(publisher, /artifact-ids: \$\{\{ needs\.quality\.outputs\.artifact-id \}\}/);
	assert.doesNotMatch(publisher, /npm ci|npm run|NPM_TOKEN|NODE_AUTH_TOKEN|contents: write/);
	assert.match(workflow, /cancel-in-progress: false/);
	assert.match(workflow, /node --test test\/release\.test\.mjs/);
});

test("release signing takes both keys or none, and signs only under keys clients pin", async () => {
	const { releaseKeys, signingPins } = await import("../scripts/sign-release.mjs");
	const { generateKeyPairSync } = await import("node:crypto");
	assert.equal(releaseKeys({}), null);
	assert.throws(
		() => releaseKeys({ PHARAOH_RELEASE_SIGNING_JWK: "{}" }),
		/both release signing keys/,
	);
	const jwk = (type) => ({
		...generateKeyPairSync(type).privateKey.export({ format: "jwk" }),
		kid: type,
	});
	const keys = { ed25519: jwk("ed25519"), mlDsa65: jwk("ml-dsa-65") };
	const own = signingPins(keys, { ed25519: [], mlDsa65: [] });
	assert.ok(own.ed25519[0].length === 43 && own.mlDsa65[0].length === 43);
	const pinned = { ed25519: ["a".repeat(43)], mlDsa65: ["b".repeat(43)] };
	assert.equal(signingPins(keys, pinned), pinned);
});

test("a rerun keeps evidence only for these bytes and this commit, and lists every asset page", async () => {
	const { evidenceDecision, listAssets } = await import("../scripts/sign-release.mjs");
	const integrity = `sha512-${"A".repeat(86)}==`;
	const release = (published) => ({ commit: "c".repeat(40), integrity, published });
	const claims = (change = {}) => ({
		claims: { sourceRevision: "c".repeat(40), integrity, ...change },
	});
	assert.equal(evidenceDecision(null, release(false)), "create");
	assert.equal(evidenceDecision(claims(), release(false)), "keep");
	assert.equal(
		evidenceDecision(claims({ sourceRevision: "d".repeat(40) }), release(false)),
		"replace",
	);
	assert.equal(evidenceDecision({ claims: null }, release(false)), "replace");
	assert.equal(evidenceDecision(claims({ sourceRevision: "d".repeat(40) }), release(true)), "keep");
	assert.throws(() => evidenceDecision(null, release(true)), /repair it by hand/);
	const pages = [Array.from({ length: 100 }, (_, i) => ({ id: i })), [{ id: 100 }, { id: 101 }]];
	assert.equal((await listAssets(async () => pages.shift(), 7)).length, 102);
	await assert.rejects(
		listAssets(async () => null, 7),
		/Could not list/,
	);
});

test("the README matches package.json: its Node line, install command and links", () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), "..");
	const readme = readFileSync(join(root, "README.md"), "utf8");
	const { engines } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const range = /^\^(\d+\.\d+)\.\d+ \|\| >=(\d+\.\d+)\.\d+$/.exec(engines.node);
	assert.ok(
		range,
		`engines.node is now "${engines.node}". Update this test and the README Requirements line together.`,
	);
	const requirement = readme.split("\n").find((line) => line.startsWith("- **Node.js**"));
	assert.ok(requirement, "The README needs a Node.js line under Requirements.");
	assert.ok(
		requirement.includes(`${range[1]} or later`) && requirement.includes(`${range[2]} or later`),
		`The README Node line must say ${range[1]} and ${range[2]}, like engines.node. It says: ${requirement}`,
	);
	assert.match(readme, /npx @pharaoh-so\/mcp@latest install/);
	assert.doesNotMatch(readme, /Node\.js\*{0,2} (>=|≥) ?18/);
	assert.doesNotMatch(readme, /^npx @pharaoh-so\/mcp$/m);
	assert.doesNotMatch(readme, /docs\.pharaoh\.so|status\.pharaoh\.so/);
});
