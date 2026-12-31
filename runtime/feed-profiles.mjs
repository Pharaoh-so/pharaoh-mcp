/**
 * Exact native event/output contracts, each established by a release fixture: an isolated
 * interactive check, or the mock-model release harness run against that exact build.
 */
const EVENTS = Object.freeze(["SessionStart", "UserPromptSubmit", "SubagentStart", "PostToolUse"]);
/** Qualified versions are exact: each has its own transport fixture (docs/VISION.md § Native children). */
export const TESTED_FEED_PROFILES = Object.freeze([
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.166.0",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.174.0",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.175.0",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.176.0",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.176.1",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.177.0",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.177.1",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.177.3",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.177.4",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.178.0",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.179.0",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "codex",
		name: "codex-mcp-client",
		version: "0.180.0",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.327",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.328",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.330",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.332",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.334",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.335",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.336",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.337",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.339",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.340",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.341",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.345",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.346",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.347",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.348",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.349",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.350",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.351",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.354",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.355",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.356",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.357",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
	Object.freeze({
		client: "claude-code",
		name: "claude-code",
		version: "2.1.358",
		contract: "additional-context-v1",
		events: EVENTS,
	}),
]);
/** Claude Code builds that failed the release harness: never admitted, not even as untested. */
export const DENIED_FEED_VERSIONS = Object.freeze([]);
const RELEASE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,5})$/;
const parts = (version) => RELEASE.exec(version)?.slice(1).map(Number) ?? null;

/**
 * Whether `version` is a later patch of the newest qualified release line: same major and
 * minor, higher patch, and not denied. A new minor or an older build still needs qualifying.
 * @param {string} version - The version the client negotiated
 * @param {readonly string[]} qualified - Exactly qualified versions of the same client
 * @param {readonly string[]} denied - Versions that failed qualification
 * @returns {boolean}
 */
export function isLaterPatch(version, qualified, denied = DENIED_FEED_VERSIONS) {
	const candidate = parts(version);
	if (!candidate || denied.includes(version)) return false;
	const newest = qualified
		.map(parts)
		.filter(Boolean)
		.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2])[0];
	return Boolean(
		newest && candidate[0] === newest[0] && candidate[1] === newest[1] && candidate[2] > newest[2],
	);
}

/**
 * Later patches of this qualified Claude Code build are admitted untested. It stays put when newer
 * patches qualify, so qualifying one never refuses another. It moves only with a new release line.
 */
export const LATER_PATCHES_FROM = "2.1.351";

/**
 * Select a recorded exact native version that supports this event/output contract or, for
 * Claude Code only, a later patch of LATER_PATCHES_FROM, labelled untested-version. Its
 * payloads go through the same field checks, so one whose shape changed stays quiet.
 */
export function classifyFeedProfile(name, version, event, contract = "additional-context-v1") {
	if (typeof name !== "string" || typeof version !== "string" || typeof event !== "string")
		return null;
	if (name === "claude-code" && DENIED_FEED_VERSIONS.includes(version)) return null;
	const exact = TESTED_FEED_PROFILES.find(
		(profile) =>
			profile.name === name &&
			profile.version === version &&
			profile.contract === contract &&
			profile.events.includes(event),
	);
	if (exact) return exact;
	if (
		name !== "claude-code" ||
		contract !== "additional-context-v1" ||
		!EVENTS.includes(event) ||
		!isLaterPatch(version, [LATER_PATCHES_FROM])
	)
		return null;
	return Object.freeze({
		client: "claude-code",
		name,
		version,
		contract,
		events: EVENTS,
		qualification: "untested-version",
	});
}
