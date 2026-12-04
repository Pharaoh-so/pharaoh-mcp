import type { KeyObject } from "node:crypto";

interface DesignPqJwk {
	kty: "AKP";
	alg: "ML-DSA-65";
	pub: string;
	kid: string;
	use: "sig";
}
interface DesignPqSigner {
	key: KeyObject;
	jwk: DesignPqJwk;
}
export function designPqRequired(setting?: string): boolean;
export function designPqTrustedThumbprints(setting?: string): string[];
export function designPqPublicJwk(key: unknown): DesignPqJwk;
export function designPqSigningKey(key: unknown): DesignPqSigner;
export function signDesignPq(bundle: string, key: DesignPqSigner): string;
export function designPqThumbprint(key: unknown): string;
export function verifyDesignPq(
	bundle: string,
	proof: unknown,
	jwks: unknown,
	trustedThumbprints?: string,
	verifyMlDsa?: (pub: string, message: Uint8Array, signature: Uint8Array) => boolean,
): void;
