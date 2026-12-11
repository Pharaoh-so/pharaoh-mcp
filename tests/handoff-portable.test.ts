import { expect, it } from "vitest";
import {
	comparePortableCheckout,
	decodePortableBrief,
	encodePortableBrief,
	newPortableSalt,
	savedWorkState,
} from "../project-memory/handoff-portable.mjs";

const brief = {
	version: 1,
	salt: Buffer.alloc(24, 3).toString("base64url"),
	repo: "fixture/project",
	githubRepoId: 42,
	branch: "work/Case",
	head: "a".repeat(40),
	localEdits: "observed",
	objective: "Finish the parser",
	reason: null,
	blocker: null,
	nextAction: "Check the parser fixture",
	refs: ["src/parser.ts"],
};

it("encodes one readable representation, preserving missing authored details", () => {
	const bytes = encodePortableBrief(brief);
	expect(decodePortableBrief(bytes)).toEqual(brief);
	expect(bytes.toString()).toContain(brief.objective);
	expect(newPortableSalt()).not.toBe(newPortableSalt());
	for (const input of [
		Buffer.concat([bytes, Buffer.from(" ")]),
		Buffer.from(bytes.toString().replace('"version": 1', '"version": 2, "version": 1')),
		Buffer.from([0xff]),
		Buffer.alloc(16385),
	])
		expect(() => decodePortableBrief(input)).toThrow();
});

it.each(["@topic/feature", "work/user@fixture"])("preserves %s in the portable brief", (branch) => {
	const source = { ...brief, branch };
	expect(decodePortableBrief(encodePortableBrief(source))).toEqual(source);
});

it.each([
	{ version: 2 },
	{ unexpected: true },
	{ head: "abc123" },
	{ githubRepoId: 0 },
	{ refs: ["../secret"] },
	{ refs: ["/private/a"] },
	{ refs: [".Git/config"] },
	{ refs: ["a\\b"] },
	{ refs: ["a", "a"] },
	{ refs: Array(20).fill("a") },
	{ branch: "x..y" },
	{ branch: "a\nb" },
	{ branch: "topic\n" },
	{ branch: "topic@{yesterday}" },
	{ branch: "topic/@name.lock" },
	{ salt: "short" },
	{ localEdits: "clean" },
	{ nextAction: "Change /Users/example/private" },
	{ reason: "See [/private/fixture] for context" },
	{ reason: "Captured console.log('fixture')" },
	{ blocker: "Copied +++ b/src/fixture.ts" },
	{ reason: "Use Bearer syntheticCredential123" },
	{ objective: "Patch diff --git a/src b/src" },
	{ blocker: "Copied const value = 3;" },
	{ reason: "Prior assistant: Here is the work" },
	{ nextAction: "A".repeat(2000) },
])("rejects prohibited fields and content on encode and decode", (fields) => {
	const invalid = { ...brief, ...fields };
	expect(() => encodePortableBrief(invalid)).toThrow();
	expect(() => decodePortableBrief(Buffer.from(`${JSON.stringify(invalid, null, 2)}\n`))).toThrow();
});

it("requires the repo, branch, full commit and verifiable source tree", () => {
	const compare = (
		changes: { githubRepoId?: number; branch?: string | null; head?: string | null },
		verified = true,
	) => comparePortableCheckout(brief, { ...brief, ...changes }, verified);
	expect(compare({})).toBe("match");
	expect(compare({ githubRepoId: 43 })).toBe("repo-mismatch");
	expect(compare({ branch: "work/case" })).toBe("branch-mismatch");
	expect(compare({ branch: null })).toBe("branch-mismatch");
	expect(compare({ head: null })).toBe("source-unverifiable");
	const changed = { head: "b".repeat(40) };
	expect(compare(changed)).toBe("different-head");
	expect(compare(changed, false)).toBe("source-unverifiable");
	expect(compare({}, false)).toBe("source-unverifiable");
});

it("qualifies saved edits even when the commit matches", () => {
	expect(savedWorkState({ dirty: [{}], gaps: [] })).toBe("observed");
	expect(savedWorkState({ dirty: [], gaps: [] })).toBe("none-observed-in-inspected-files");
	expect(savedWorkState({ dirty: [], gaps: ["saved-sources-omitted"] })).toBe("unknown");
	expect(savedWorkState(null)).toBe("unknown");
});
