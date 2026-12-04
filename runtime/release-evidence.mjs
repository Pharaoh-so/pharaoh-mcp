/**
 * Signed release evidence (post-quantum plan PR 6). Before npm publishes a release of
 * @pharaoh-so/mcp, its signing job attaches two assets to the fixed release-evidence
 * GitHub release of Pharaoh-so/pharaoh-mcp:
 * - pharaoh-release-<version>.json: claims {package, version, platform, sourceRevision,
 *   integrity, lock} signed twice over the same bytes, as an EdDSA JWT and a
 *   detached ML-DSA-65 JWS, with the signers' public JWKs alongside;
 * - pharaoh-runtime-<version>.lock.json: the npm lockfile a runtime installs from (npm ci),
 *   so every dependency's sha512 is bound to the signed claims too.
 * Installs and updates accept a release only when both signatures come from keys
 * pinned in launcher-v1.mjs (verifyRelease there), so a forged npm or Sigstore
 * signature alone can't run code. With no release pins yet, nothing is required.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { RELEASE_LIMITS, RELEASE_TYP } from "./launcher-v1.mjs";

export const RELEASE_PACKAGE = "@pharaoh-so/mcp";
/** The GitHub release holding every version's evidence, and its asset names for one version. */
export const RELEASE_EVIDENCE_TAG = "release-evidence";
export const releaseAssets = (version) => ({
	manifest: `pharaoh-release-${version}.json`,
	lock: `pharaoh-runtime-${version}.lock.json`,
});
const base64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The package.json a runtime stage installs from: exactly this release, nothing else.
 * The signed lock is generated against the same file, so npm ci accepts the pair.
 * @param {string} version
 */
export function stagePackageJson(version) {
	return `${JSON.stringify({ private: true, dependencies: { [RELEASE_PACKAGE]: version } })}\n`;
}

/**
 * The lockfile clients install from, made from one npm generated for
 * stagePackageJson's project with the release pointed at its packed tarball
 * (file:): the same tree, with the release resolved from npm's registry. Its
 * integrity stays, because the registry serves those exact bytes.
 * @param {string | Record<string, any>} lock - npm's lockfile for the file: project
 * @param {string} version
 * @param {string} [registry] - The registry clients install from (fixtures use a local one)
 * @returns {Buffer} The lockfile clients install from
 */
export function registryLock(lock, version, registry = "https://registry.npmjs.org/") {
	const parsed = typeof lock === "string" ? JSON.parse(lock) : structuredClone(lock);
	const entry = parsed.packages?.[`node_modules/${RELEASE_PACKAGE}`];
	if (entry?.version !== version || typeof entry.integrity !== "string")
		throw new Error("The lockfile does not hold this release");
	parsed.packages[""].dependencies = { [RELEASE_PACKAGE]: version };
	entry.resolved = `${registry}${RELEASE_PACKAGE}/-/mcp-${version}.tgz`;
	return Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`);
}

/** Public JWK of a private one, with its kid. */
function publicOf(jwk) {
	return {
		...createPublicKey(createPrivateKey({ key: jwk, format: "jwk" })).export({ format: "jwk" }),
		kid: jwk.kid,
	};
}

/**
 * Sign a release (publishing side, Node 24): both signatures over one payload segment.
 * @param {{ version: string, sourceRevision: string, integrity: string, lock: Uint8Array }} release
 * @param {{ ed25519: Record<string, string>, mlDsa65: Record<string, string> }} keys - Private JWKs with kids
 * @returns {string} The manifest's contents
 */
export function signRelease({ version, sourceRevision, integrity, lock }, keys) {
	const payload = base64url({
		schemaVersion: 1,
		package: RELEASE_PACKAGE,
		version,
		platform: "any",
		sourceRevision,
		integrity,
		lock: createHash("sha256").update(lock).digest("hex"),
		iat: Math.floor(Date.now() / 1000),
	});
	const head = base64url({ alg: "EdDSA", kid: keys.ed25519.kid, typ: RELEASE_TYP });
	const pqHead = base64url({ alg: "ML-DSA-65", kid: keys.mlDsa65.kid, typ: RELEASE_TYP });
	const signed = (input, jwk) =>
		sign(null, Buffer.from(input, "ascii"), createPrivateKey({ key: jwk, format: "jwk" })).toString(
			"base64url",
		);
	return `${JSON.stringify({
		token: `${head}.${payload}.${signed(`${head}.${payload}`, keys.ed25519)}`,
		proof: `${pqHead}..${signed(`${pqHead}.${payload}`, keys.mlDsa65)}`,
		keys: [publicOf(keys.ed25519), publicOf(keys.mlDsa65)],
	})}\n`;
}

/**
 * Download a release's evidence from its GitHub release (no credentials, bounded).
 * Authenticity comes from the signatures, not from this connection.
 * @param {string} version
 * @param {{ fetchImpl?: typeof fetch, signal?: AbortSignal }} [options]
 * @returns {Promise<{ manifest: Buffer, lock: Buffer }>}
 */
export async function fetchReleaseEvidence(version, { fetchImpl = fetch, signal } = {}) {
	const get = async (name, limit) => {
		const response = await fetchImpl(
			`https://github.com/Pharaoh-so/pharaoh-mcp/releases/download/${RELEASE_EVIDENCE_TAG}/${name}`,
			{ redirect: "follow", signal: signal ?? AbortSignal.timeout(15_000) },
		);
		if (!response.ok)
			throw new Error(`Release evidence ${name} is unavailable (HTTP ${response.status})`);
		const bytes = Buffer.from(await response.arrayBuffer());
		if (bytes.length > limit) throw new Error(`Release evidence ${name} is oversized`);
		return bytes;
	};
	const names = releaseAssets(version);
	return {
		manifest: await get(names.manifest, RELEASE_LIMITS.manifest),
		lock: await get(names.lock, RELEASE_LIMITS.lock),
	};
}
