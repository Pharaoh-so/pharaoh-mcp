/** Types for the stable launcher's helpers (launcher-v1.mjs). */
export declare const LAUNCHER_NAME: string;
/** A native-feed hook's arguments, with this machine's saved registration when they name none. */
export declare function nativeFeedArguments(home: string, args: string[]): string[];
export declare function newerVersion(candidate: unknown, current: unknown): boolean;
export declare function readPointer(root: string, name: string): Record<string, unknown> | null;
export declare function writePointer(
	root: string,
	name: string,
	value: Record<string, unknown>,
): void;
export declare function removePointer(root: string, name: string): void;
export declare function packageRoot(root: string, version: string): string;
export declare function usableVersion(root: string, version: unknown): string | null;
export declare function receiptDigest(root: string, version: string): string | null;
export declare function withActivateLock<T>(
	root: string,
	work: () => T | Promise<T>,
	options?: { waitMs?: number; now?: () => number; name?: string; staleMs?: number },
): Promise<{ held: true; value: T } | { held: false }>;
export declare function withActivateLockSync<T>(
	root: string,
	work: () => T,
): { held: true; value: T } | { held: false };
export declare const AUTO_STATE: string;
export declare function automaticUpdatesHeld(
	root: string,
	version: unknown,
): "off" | "managed" | "pinned" | "unreadable" | null;
export declare function launcherRuns(
	root: string,
): { file: string; version?: string; state?: string; trial?: string; live: boolean }[];
export declare function logUpdate(root: string, entry: Record<string, unknown>): void;
export declare function activatePending(
	root: string,
	options?: { pins?: SignerPins },
): Promise<string | null>;
export declare function selectVersion(
	root: string,
	options?: { log?: boolean },
): { version: string; entry: string } | null;
/** Thumbprints of the pinned Ed25519 and ML-DSA-65 keys, per signing role. */
export interface SignerPins {
	readonly ed25519: readonly string[];
	readonly mlDsa65: readonly string[];
}
export declare const PINNED_SIGNERS: { readonly release: SignerPins; readonly design: SignerPins };
export declare const REVOKED_SIGNERS: readonly string[];
export declare function jwkThumbprint(jwk: Record<string, unknown>): string;
export declare function verifyMlDsa65(
	pub: string,
	message: Uint8Array,
	signature: Uint8Array,
	options?: { native?: boolean },
): boolean;
export declare function verifyDualSigned(
	token: unknown,
	proof: unknown,
	jwks: unknown,
	policy: {
		typ: string;
		pqTyp: string;
		pins: SignerPins;
		revoked?: readonly string[];
		limit?: number;
	},
): Record<string, unknown>;
export declare const RELEASE_TYP: string;
export declare const RELEASE_MANIFEST: string;
export declare const RELEASE_LIMITS: { readonly manifest: number; readonly lock: number };
export declare function releaseSigningRequired(pins?: SignerPins): boolean;
export declare function verifyRelease(
	manifest: Uint8Array | string,
	lock: Uint8Array,
	expected: { version: string; pins?: SignerPins; revoked?: readonly string[] },
): { version: string; sourceRevision: string; integrity: string };
export declare function stagedReleaseVerified(
	root: string,
	version: string,
	pins?: SignerPins,
): boolean;
