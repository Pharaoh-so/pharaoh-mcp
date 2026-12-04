// RFC 7515 Appendix F detached JWS and RFC 9964 pure ML-DSA-65.
// Both signatures use the *same* base64url payload segment, without reserializing claims.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

const alg = "ML-DSA-65";
const typ = "pharaoh-design+jwt";
const kidPattern = /^[A-Za-z0-9_.-]{1,80}$/;
const bounded64 = (s, bytes) =>
	typeof s === "string" &&
	s.length === Math.ceil((bytes * 4) / 3) &&
	/^[A-Za-z0-9_-]+$/.test(s) &&
	Buffer.from(s, "base64url").toString("base64url") === s;
const payloadSegment = (bundle) => {
	if (typeof bundle !== "string" || bundle.length > 512 * 1024) throw Error("Invalid design JWT");
	const parts = bundle.split(".");
	if (parts.length !== 3 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p)))
		throw Error("Invalid design JWT");
	return parts[1];
};
function validKid(kid) {
	return typeof kid === "string" && kidPattern.test(kid);
}
export function designPqRequired(setting) {
	if (setting === undefined || setting === "0") return false;
	if (setting === "1") return true;
	throw Error("PHARAOH_DESIGN_REQUIRE_PQ must be 0 or 1");
}
/** Validate independently provisioned trust roots; a key fetched with its proof is not a root. */
export function designPqTrustedThumbprints(setting) {
	const pins = typeof setting === "string" ? setting.split(",") : [];
	if (!pins.length || pins.length > 8 || new Set(pins).size !== pins.length ||
		!pins.every((pin) => bounded64(pin, 32)))
		throw Error("Configure PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS with independent ML-DSA-65 trust roots");
	return pins;
}
export function designPqPublicJwk(k) {
	if (!k || k.kty !== "AKP" || k.alg !== alg || !validKid(k.kid) ||
		Object.hasOwn(k, "priv") || Object.hasOwn(k, "d") || !bounded64(k.pub, 1952) ||
		(k.use !== undefined && k.use !== "sig"))
		throw Error("Invalid ML-DSA-65 public design key");
	return { kty: "AKP", alg, pub: k.pub, kid: k.kid, use: "sig" };
}
export function designPqSigningKey(k) {
	if (!k || !bounded64(k.priv, 32)) throw Error("Invalid ML-DSA-65 private design key");
	const { priv, ...params } = k;
	const jwk = designPqPublicJwk(params);
	const key = createPrivateKey({ key: { ...jwk, priv }, format: "jwk" });
	const actual = createPublicKey(key).export({ format: "jwk" });
	if (key.asymmetricKeyType !== "ml-dsa-65" || actual.pub !== jwk.pub)
		throw Error("Mismatched ML-DSA-65 private design key");
	return { key, jwk };
}
export function signDesignPq(bundle, signing) {
	const head = Buffer.from(JSON.stringify({ alg, kid: signing.jwk.kid, typ })).toString("base64url");
	const input = Buffer.from(head + "." + payloadSegment(bundle), "ascii");
	return head + ".." + sign(null, input, signing.key).toString("base64url");
}
export function designPqThumbprint(key) {
	const { alg, kty, pub } = designPqPublicJwk(key);
	return createHash("sha256").update(JSON.stringify({ alg, kty, pub })).digest("base64url");
}
/** Native ML-DSA-65 verification (Node 24 with OpenSSL 3.5). */
function nativeMlDsa65(pub, message, signature) {
	const key = createPublicKey({ key: { kty: "AKP", alg, pub }, format: "jwk" });
	return key.asymmetricKeyType === "ml-dsa-65" && verify(null, message, key, signature);
}
/**
 * Verify a detached ML-DSA-65 design JWS over the bundle's payload, from a pinned key.
 * `verifyMlDsa` lets the CLI verify on Node 22 with the launcher's vendored verifier;
 * the server keeps native verification.
 */
export function verifyDesignPq(bundle, proof, jwks, trustedThumbprints, verifyMlDsa = nativeMlDsa65) {
	const pins = designPqTrustedThumbprints(trustedThumbprints);
	if (typeof proof !== "string" || proof.length > 4800 || !Array.isArray(jwks))
		throw Error("Missing or malformed ML-DSA-65 design signature");
	const parts = proof.split(".");
	if (parts.length !== 3 || parts[1] !== "" || !/^[A-Za-z0-9_-]{1,320}$/.test(parts[0]) ||
		!bounded64(parts[2], 3309))
		throw Error("Invalid detached design JWS");
	const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
	if (header?.alg !== alg || header.typ !== typ || !validKid(header.kid) ||
		Object.keys(header).length !== 3) throw Error("Invalid ML-DSA-65 protected header");
	const candidates = jwks.filter((k) => k?.kid === header.kid);
	if (candidates.length !== 1) throw Error("Missing or ambiguous ML-DSA-65 design key");
	const jwk = designPqPublicJwk(candidates[0]);
	if (!pins.includes(designPqThumbprint(jwk)))
		throw Error("Untrusted ML-DSA-65 design key thumbprint");
	const input = Buffer.from(parts[0] + "." + payloadSegment(bundle), "ascii");
	if (!verifyMlDsa(jwk.pub, input, Buffer.from(parts[2], "base64url")))
		throw Error("Invalid ML-DSA-65 design signature");
}
