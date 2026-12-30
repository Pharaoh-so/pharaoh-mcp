/** A release-proven native additionalContext contract. */
export interface FeedProfile {
	client: string;
	name: string;
	version: string;
	contract: string;
	events: readonly string[];
	/** Present only on a later Claude Code patch admitted without its own fixture. */
	qualification?: "untested-version";
}
export const TESTED_FEED_PROFILES: readonly FeedProfile[];
export const DENIED_FEED_VERSIONS: readonly string[];
export const LATER_PATCHES_FROM: string;
export function isLaterPatch(
	version: string,
	qualified: readonly string[],
	denied?: readonly string[],
): boolean;
export function classifyFeedProfile(
	name: unknown,
	version: unknown,
	event: unknown,
	contract?: string,
): FeedProfile | null;
