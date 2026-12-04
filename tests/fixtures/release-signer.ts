/** A throwaway release signer: Ed25519 + ML-DSA-65 private JWKs, their pins, and signRelease bound to them. */
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { jwkThumbprint, type SignerPins } from "../../runtime/launcher-v1.mjs";
import { signRelease } from "../../runtime/release-evidence.mjs";

/** Release bytes and claims to sign; version, source, integrity and lock as the publish job sees them. */
export type ReleaseInput = Parameters<typeof signRelease>[0];

/**
 * Node makes ML-DSA keys from version 24. CI and production run 24, so tests that
 * sign always run there; a Node 22 dev box skips them (update.test.ts fails CI without them).
 */
export const mlDsaKeys = (() => {
	try {
		generateKeyPairSync("ml-dsa-65");
		return true;
	} catch {
		return false;
	}
})();

/** No release keys: the install and update path that requires no signed evidence. */
export const UNPINNED: SignerPins = { ed25519: [], mlDsa65: [] };

/**
 * The launcher's source with its release pins removed, for fixtures that stage unsigned
 * releases: Pharaoh's real keys can't sign test releases, and the launcher takes no override.
 */
export function unpinnedLauncher(source: string): string {
	const unpinned = source.replace(/^\t+"[A-Za-z0-9_-]{43}", \/\/ release-[^\n]*\n/gm, "");
	if (unpinned === source) throw new Error("No release pins found to remove");
	return unpinned;
}

export function releaseSigner() {
	const pair = (type: "ed25519" | "ml-dsa-65", kid: string) => {
		const { privateKey } = generateKeyPairSync(type as "ed25519");
		const jwk = { ...privateKey.export({ format: "jwk" }), kid } as Record<string, string>;
		const pub = createPublicKey(privateKey).export({ format: "jwk" }) as Record<string, string>;
		return { jwk, thumbprint: jwkThumbprint(pub) };
	};
	const ed = pair("ed25519", "release-ed25519-test");
	const pq = pair("ml-dsa-65", "release-ml-dsa-65-test");
	const pins: SignerPins = { ed25519: [ed.thumbprint], mlDsa65: [pq.thumbprint] };
	return {
		pins,
		sign: (release: ReleaseInput) =>
			Buffer.from(signRelease(release, { ed25519: ed.jwk, mlDsa65: pq.jwk })),
	};
}
