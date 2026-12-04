/** Types for release-evidence.mjs: signing, the client lockfile and download of release evidence. */
export declare const RELEASE_PACKAGE: string;
export declare const RELEASE_EVIDENCE_TAG: string;
export declare function releaseAssets(version: string): { manifest: string; lock: string };
export declare function stagePackageJson(version: string): string;
export declare function registryLock(
	lock: string | Record<string, unknown>,
	version: string,
): Buffer;
export declare function signRelease(
	release: { version: string; sourceRevision: string; integrity: string; lock: Uint8Array },
	keys: { ed25519: Record<string, string>; mlDsa65: Record<string, string> },
): string;
export declare function fetchReleaseEvidence(
	version: string,
	options?: { fetchImpl?: typeof fetch; signal?: AbortSignal },
): Promise<{ manifest: Buffer; lock: Buffer }>;
