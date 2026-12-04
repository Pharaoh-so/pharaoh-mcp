/**
 * Sign a verified release's evidence before npm publishes it (Pharaoh's post-quantum plan,
 * PR 6). With the npm-publish environment's release keys it builds the lockfile clients
 * install from, signs {package, version, source commit, tarball integrity, lockfile} with
 * Ed25519 and ML-DSA-65, checks the result against the launcher's pins, and attaches both
 * files to the fixed release-evidence GitHub release. Without keys it signs nothing,
 * unless the package already pins release keys: then the release must not ship unsigned.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	jwkThumbprint,
	PINNED_SIGNERS,
	releaseSigningRequired,
	verifyRelease,
} from "../runtime/launcher-v1.mjs";
import {
	RELEASE_EVIDENCE_TAG,
	registryLock,
	releaseAssets,
	signRelease,
} from "../runtime/release-evidence.mjs";
import {
	PACKAGE,
	REPOSITORY,
	registryPackument,
	validateArtifact,
	verifySource,
} from "./release.mjs";

/**
 * The release keys from the environment: both private JWKs, or null when neither is set.
 * @param {NodeJS.ProcessEnv} env
 */
export function releaseKeys(env = process.env) {
	const ed25519 = env.PHARAOH_RELEASE_SIGNING_JWK;
	const mlDsa65 = env.PHARAOH_RELEASE_PQ_SIGNING_JWK;
	if (!ed25519 && !mlDsa65) return null;
	assert.ok(ed25519 && mlDsa65, "Set both release signing keys, or neither");
	return { ed25519: JSON.parse(ed25519), mlDsa65: JSON.parse(mlDsa65) };
}

/**
 * The keys signed evidence must verify under: the package's pins once it has them, so a
 * key clients would refuse is never used; before that, the signer's own public keys.
 * @param {{ ed25519: object, mlDsa65: object }} keys
 * @param {{ ed25519: readonly string[], mlDsa65: readonly string[] }} pinned
 */
export function signingPins(keys, pinned = PINNED_SIGNERS.release) {
	if (releaseSigningRequired(pinned)) return pinned;
	const own = (jwk) => {
		const { d: _d, priv: _priv, ...pub } = jwk;
		return [jwkThumbprint(pub)];
	};
	return { ed25519: own(keys.ed25519), mlDsa65: own(keys.mlDsa65) };
}

/**
 * What to do with a version's attached evidence. Before npm has the version, keep evidence
 * only if it verifies for these bytes and names this commit, which is the commit npm's
 * provenance will record; replace anything else. Once npm has the version, its evidence
 * must already sign those bytes: re-signing can't change what npm recorded.
 * @param {{ claims: { sourceRevision: string, integrity: string } | null } | null} existing - null: no assets
 * @param {{ commit: string, integrity: string, published: boolean }} release
 * @returns {"keep" | "replace" | "create"}
 */
export function evidenceDecision(existing, { commit, integrity, published }) {
	const claims = existing?.claims;
	if (published) {
		assert.equal(
			claims?.integrity,
			integrity,
			"npm already has this version, but no verifying evidence signs its bytes: repair it by hand",
		);
		return "keep";
	}
	if (claims?.integrity === integrity && claims.sourceRevision === commit) return "keep";
	return existing ? "replace" : "create";
}

/**
 * Every asset of a release: GitHub lists 100 per page, and the evidence release grows by two
 * per version. A failed listing throws rather than reading as "no evidence".
 * @param {(path: string) => Promise<unknown>} get
 * @param {number} id
 */
export async function listAssets(get, id) {
	const assets = [];
	for (let page = 1; ; page++) {
		const batch = await get(`/releases/${id}/assets?per_page=100&page=${page}`);
		assert.ok(Array.isArray(batch), "Could not list the release-evidence assets");
		assets.push(...batch);
		if (batch.length < 100) return assets;
	}
}

/** npm's lockfile for exactly this tarball's tree, resolved from the registry as clients will. */
function buildLock(tarball, version) {
	const dir = mkdtempSync(join(tmpdir(), "release-lock-"));
	try {
		const dependencies = { [PACKAGE]: `file:${resolve(tarball)}` };
		writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, dependencies }));
		execFileSync(
			"npm",
			["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
			{ cwd: dir, stdio: ["ignore", "ignore", "inherit"] },
		);
		return registryLock(readFileSync(join(dir, "package-lock.json"), "utf8"), version);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function github(path, options = {}) {
	const response = await fetch(
		path.startsWith("https://") ? path : `https://api.github.com/repos/${REPOSITORY}${path}`,
		{
			...options,
			headers: {
				Authorization: `Bearer ${process.env.GH_TOKEN}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				...options.headers,
			},
			signal: AbortSignal.timeout(30_000),
		},
	);
	if (response.status === 404 && !options.method) return null;
	assert.ok(response.ok, `GitHub request failed: ${response.status}`);
	return response.status === 204 ? null : response.json();
}

/** The release holding every version's evidence, created once at this commit. */
async function evidenceRelease(commit) {
	const existing = await github(`/releases/tags/${RELEASE_EVIDENCE_TAG}`);
	if (existing) return existing;
	return github("/releases", {
		method: "POST",
		body: JSON.stringify({
			tag_name: RELEASE_EVIDENCE_TAG,
			target_commitish: commit,
			name: "Release evidence",
			body: "Signed evidence for every @pharaoh-so/mcp release: pharaoh-release-<version>.json (Ed25519 and ML-DSA-65 over the release's claims) and the lockfile it signs. Installs and updates verify it against keys pinned in the package.",
			prerelease: true,
			make_latest: "false",
		}),
	});
}

async function download(asset) {
	const response = await fetch(asset.url, {
		headers: {
			Authorization: `Bearer ${process.env.GH_TOKEN}`,
			Accept: "application/octet-stream",
		},
		signal: AbortSignal.timeout(30_000),
	});
	assert.ok(response.ok, `Evidence download failed: ${response.status}`);
	return Buffer.from(await response.arrayBuffer());
}

async function main() {
	const [directory = "release", commit = process.env.GITHUB_SHA, manifestHash] =
		process.argv.slice(2);
	const manifest = validateArtifact(directory, commit, manifestHash, verifySource(process.cwd()));
	const keys = releaseKeys();
	if (!keys) {
		assert.ok(
			!releaseSigningRequired(),
			"This package pins release keys, but the npm-publish environment has none: refusing to publish unsigned",
		);
		console.log(
			`No release signing keys: ${PACKAGE}@${manifest.version} ships without signed evidence.`,
		);
		return;
	}
	assert.equal(process.env.GITHUB_REPOSITORY, REPOSITORY);
	assert.equal(process.env.GITHUB_REF, "refs/heads/main");
	const pins = signingPins(keys);
	const names = releaseAssets(manifest.version);
	const release = await evidenceRelease(commit);
	const assets = await listAssets(github, release.id);
	const found = (name) => assets.find((asset) => asset.name === name);
	let existing = null;
	if (found(names.manifest) || found(names.lock)) {
		existing = { claims: null };
		if (found(names.manifest) && found(names.lock))
			try {
				existing.claims = verifyRelease(
					await download(found(names.manifest)),
					await download(found(names.lock)),
					{ version: manifest.version, pins },
				);
			} catch (error) {
				console.log(`Attached evidence for ${manifest.version} does not verify: ${error.message}`);
			}
	}
	const published = Boolean((await registryPackument()).versions?.[manifest.version]);
	const decision = evidenceDecision(existing, {
		commit,
		integrity: manifest.integrity,
		published,
	});
	if (decision === "keep") {
		console.log(`Signed evidence for ${manifest.version} is already attached.`);
		return;
	}
	for (const name of [names.manifest, names.lock])
		if (found(name)) await github(`/releases/assets/${found(name).id}`, { method: "DELETE" });
	const lock = buildLock(join(directory, manifest.tarballFile), manifest.version);
	const signed = signRelease(
		{ version: manifest.version, sourceRevision: commit, integrity: manifest.integrity, lock },
		keys,
	);
	verifyRelease(signed, lock, { version: manifest.version, pins });
	for (const [name, bytes] of [
		[names.manifest, Buffer.from(signed)],
		[names.lock, lock],
	]) {
		const upload = release.upload_url.replace(/\{.*\}$/, `?name=${encodeURIComponent(name)}`);
		await github(upload, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: bytes,
		});
	}
	console.log(`Attached signed evidence for ${PACKAGE}@${manifest.version} (${commit}).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
