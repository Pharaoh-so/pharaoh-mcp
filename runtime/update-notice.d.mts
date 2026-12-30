/** The session-start update notice's state file, hook copy and output. */

/** The stored versions: installed (`version`), npm's latest, and when the release was last fetched. */
export interface UpdateState {
	version?: unknown;
	latest?: unknown;
	release_checked_at?: unknown;
}

/** The marker that ends the hook command. */
export const UPDATE_NOTICE_MARKER: "--pharaoh-update-notice-v1";
/** The hook copy's file name inside ~/.pharaoh. */
export const UPDATE_NOTICE_HOOK: "update-notice-hook.mjs";
/** The command that installs the newest release, and repairs a damaged one. */
export const UPDATE_COMMAND: "npx @pharaoh-so/mcp@latest install";

/** Scope startup writes to an existing profile without affecting unrelated installs. */
export function withProtectedDirectory<T>(directory: string | undefined, work: () => T): T;
/** Does this call operate on the protected profile directory? */
export function isProtectedDirectory(directory: string): boolean;
/** The existing POSIX directory is real, owner-held and mode 0700. */
export function writableProfileDirectory(directory: string): boolean;

/** Whether `candidate` is a newer plain x.y.z than `current`. */
export function newerVersion(candidate: unknown, current: unknown): boolean;

/** The stored versions, or null when missing or malformed. */
export function readUpdateState(directory: string): UpdateState | null;

/** Merge fields into the stored versions atomically; false when it couldn't. */
export function writeUpdateState(
	fields: { version?: string; latest?: string; release_checked_at?: string },
	directory: string,
	options?: { existingOnly?: boolean },
): boolean;

/** Copy the hook to its stable path; the path, or null when it couldn't. */
export function copyUpdateNoticeHook(
	directory: string,
	options?: { existingOnly?: boolean },
): string | null;

/** Whether an installed version updates itself, by its own package.json. */
export function updatesItself(directory: string, version: unknown): boolean;

/** One session start's output, or null while the install is current. */
export function updateNotice(
	client: string | undefined,
	options?: { directory?: string; now?: number },
): {
	systemMessage?: string;
	hookSpecificOutput: { hookEventName: "SessionStart"; additionalContext: string };
} | null;
