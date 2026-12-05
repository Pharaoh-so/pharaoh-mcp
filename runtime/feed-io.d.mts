/** Pure filesystem native feed primitives. */
export function feedHash(value: string): string;
export function feedRoot(options?: { home?: string; credentialsPath?: string }): string;
export function privateFeedPath(
	path: string,
	directory?: boolean,
	optional?: false,
): import("node:fs").Stats;
export function privateFeedPath(
	path: string,
	directory: boolean,
	optional: true,
): import("node:fs").Stats | undefined;
export function ensureFeedDirectory(path: string): string;
export function ensureFeedRoot(options?: { home?: string; credentialsPath?: string }): string;
export function readFeedJSON(path: string, limit?: number): unknown;
export function writeFeedJSON(
	directory: string,
	name: string,
	value: unknown,
	limit?: number,
	text?: string,
): void;
export function removeFeedFile(path: string): void;
export function feedLock<T>(
	directory: string,
	operation: () => T,
	name?: string,
	now?: number,
): T | null;
/** Take a lock with a bounded retry, stopping once `late()` is true; null when it stayed held. */
export function retryFeedLock<T>(
	directory: string,
	operation: () => T,
	name: string,
	now: () => number,
	late?: () => boolean,
): T | null;
