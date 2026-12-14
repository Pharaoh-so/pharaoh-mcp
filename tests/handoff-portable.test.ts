import { generateKeyPairSync } from "node:crypto";
import { expect, it } from "vitest";
import {
	comparePortableCheckout,
	decodePortableBrief,
	decodeProjectMove,
	encodePortableBrief,
	encodeProjectMove,
	newPortableSalt,
	savedWorkState,
	signProjectMove,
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

function project() {
	const sender = generateKeyPairSync("ed25519");
	const destination = generateKeyPairSync("ed25519");
	const signer = sender.privateKey;
	const common = {
		version: 2,
		repo: brief.repo,
		githubRepoId: brief.githubRepoId,
		branch: brief.branch,
		direction: "export",
		generation: 1,
		predecessor: null,
	};
	const request = signProjectMove(
		{
			...common,
			kind: "challenge",
			nonce: newPortableSalt(),
			assignment: null,
		},
		destination.privateKey,
	);
	const root = {
		id: newPortableSalt(),
		parentId: null,
		blockedBy: [],
		title: "Parser",
		objective: brief.objective,
		reason: null,
		blocker: null,
		nextAction: brief.nextAction,
		refs: brief.refs,
		result: null,
	};
	const required = {
		...root,
		id: newPortableSalt(),
		parentId: root.id,
		result: { summary: "Fixture published", reference: "PR #42" },
	};
	const child = {
		...root,
		id: newPortableSalt(),
		parentId: root.id,
		blockedBy: [required.id],
	};
	const capsule = {
		...common,
		kind: "project",
		assignment: newPortableSalt(),
		destination: "b".repeat(64),
		recipient: request.signer,
		head: brief.head,
		edits: {
			digest: "c".repeat(64),
			paths: 5,
			changes: [{ path: "src/empty.ts", head: `100644 ${brief.head}`, index: null, saved: null }],
		},
		nodes: [root, required, child, { ...child, id: newPortableSalt() }],
	};
	return { request, signer, capsule, root, child, required };
}

it("binds a single canonical challenge, project and return to their signers", () => {
	const { request, signer, capsule } = project();
	const signed = signProjectMove(capsule, signer);
	for (const message of [
		request,
		signed,
		signProjectMove(
			{
				...capsule,
				direction: "return",
				predecessor: "f".repeat(64),
				generation: 2,
			},
			signer,
		),
	]) {
		const bytes = encodeProjectMove(message);
		expect(decodeProjectMove(bytes)).toEqual(message);
		expect(() => decodeProjectMove(Buffer.concat([bytes, Buffer.of(10)]))).toThrow();
		expect(() =>
			decodeProjectMove(Buffer.from(bytes.toString().replace("fixture/", "changed/"))),
		).toThrow();
		expect(() =>
			decodeProjectMove(
				Buffer.from(bytes.toString().replace('{"version":2', '{"version":2,"version":2')),
			),
		).toThrow();
		expect(() => encodeProjectMove({ ...message, nonce: newPortableSalt() })).toThrow();
	}
	expect(signed).toMatchObject({ nodes: capsule.nodes });
	expect(signed.signer).not.toEqual(request.signer);
});

it("rejects duplicate parentage and cycles while preserving a shared blocker", () => {
	const { signer, capsule, root, child, required } = project();
	const sibling = capsule.nodes[3];
	const shared = { ...child, id: newPortableSalt(), parentId: sibling.id };
	for (const nodes of [
		[],
		[root, root],
		[root, { ...child, parentId: null }],
		[root, { ...child, parentId: child.id }],
		[...capsule.nodes, shared, { ...shared, parentId: child.id }],
		[...capsule.nodes, { ...shared, parentId: [sibling.id, child.id] }],
		[...capsule.nodes, { ...shared, children: [sibling.id, sibling.id] }],
		[root, required, { ...child, parentId: sibling.id }, { ...sibling, parentId: child.id }],
		[root, required, { ...child, blockedBy: [required.id, required.id] }],
		[root, child],
		[root, required, { ...child, blockedBy: [child.id] }],
		[root, { ...child, blockedBy: [sibling.id] }, { ...sibling, blockedBy: [child.id] }],
		[root, ...Array.from({ length: 16 }, () => ({ ...required, id: newPortableSalt() }))],
	])
		expect(() => signProjectMove({ ...capsule, nodes }, signer)).toThrow();
	const restored = decodeProjectMove(encodeProjectMove(signProjectMove(capsule, signer)));
	expect(restored).toMatchObject({ nodes: [root, required, child, sibling] });
});

it("refuses invalid moves before a source can park", () => {
	const { signer, root, capsule } = project();
	const { edits } = capsule;
	for (const changes of [
		{ assignment: null },
		{ version: 1 },
		{ generation: 2 },
		{ direction: "return" },
		{ predecessor: "d".repeat(64) },
		{ destination: "short" },
		{ repo: "/absolute" },
		{ branch: "topic@{yesterday}" },
		{ raw: "diff" },
		{ nodes: [{ ...root, nextAction: "Use Bearer syntheticCredential123" }] },
		{ nodes: [{ ...root, title: "assistant: full transcript" }] },
		{ nodes: [{ ...root, result: { summary: "/private/fixture" } }] },
		{ nodes: [{ ...root, pendingOperationId: "bad" }] },
		{
			nodes: [
				{
					...root,
					pendingOperationId: root.id,
					result: {
						summary: "Fixture",
						reference: "PR #42",
						stage: "merged",
						operationId: root.id,
					},
				},
			],
		},
		...[
			{ stage: "local_commit", operationId: root.id, reference: "review text" },
			{ stage: "merged" },
			{ operationId: root.id },
			{ stage: "live_verified", operationId: "bad" },
			{ stage: "live_verified", operationId: root.id, reference: null },
			{ stage: "done", operationId: root.id },
		].map((fields) => ({
			nodes: [{ ...root, result: { summary: "Fixture", reference: "PR #42", ...fields } }],
		})),
		{ nodes: [{ ...root, refs: ["../secrets"] }] },
		{ edits: { ...edits, contents: "private" } },
		...[
			{ path: "../secret" },
			{ index: `120000 ${brief.head}` },
			{ saved: "file contents" },
			{ contents: "raw" },
		].map((patch) => ({ edits: { ...edits, changes: [{ ...edits.changes[0], ...patch }] } })),
		{
			nodes: [
				root,
				...Array.from({ length: 15 }, () => ({
					...root,
					id: newPortableSalt(),
					parentId: root.id,
					objective: "A".repeat(470),
					reason: "B".repeat(470),
				})),
			],
		},
	])
		expect(() => signProjectMove({ ...capsule, ...changes }, signer)).toThrow();
});
