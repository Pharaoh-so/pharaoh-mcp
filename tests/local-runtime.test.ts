import { describe, expect, it, vi } from "vitest";
import { privateStorageRefusal } from "../runtime/runtime-storage.mjs";
import { createLocalAuthorization } from "../src/local/authorization.js";
import type { LocalDelivery, LocalHost } from "../src/local/contracts.js";
import { formatLocalBlastRadius, formatOneHopCallers } from "../src/local/format.js";
import { createLocalBlastRuntime } from "../src/local/runtime.js";
import { captureLocalSnapshot, type LocalSnapshot } from "../src/local/snapshot.js";
import { installedLocalAnalyzer, runLocalAnalyzer } from "../src/local/worker-host.js";

vi.mock("../src/local/authorization.js", async (original) => ({
	...(await original<typeof import("../src/local/authorization.js")>()),
	createLocalAuthorization: vi.fn(),
}));
vi.mock("../src/local/snapshot.js", () => ({ captureLocalSnapshot: vi.fn() }));
vi.mock("../src/local/worker-host.js", () => ({
	installedLocalAnalyzer: vi.fn(),
	runLocalAnalyzer: vi.fn(),
}));

// Authorization is mocked, so the answer path never reads the sign-in.
const host: LocalHost = {
	signIn: { read: () => null, same: () => false, renew: vi.fn() },
	entry: "/managed/dist/index.js",
	managedClients: () => [],
};

function snapshot(caller: string): LocalSnapshot {
	return {
		sources: new Map([["src/saved.ts", Buffer.from(caller)]]),
		configFiles: new Map(),
		incomplete: false,
		fingerprint: caller,
		capturedAt: Date.now(),
	};
}

const checkout = {
	repoSlug: "example/work",
	root: "/checkouts/work",
	worktreeId: "verified-source",
	device: "1",
	inode: "2",
};

const directTarget = {
	uid: "example/work:src/saved.ts:target",
	name: "target",
	file: "src/saved.ts",
	module: "src",
};

it("formats complete rows, and labels partial and unestablished ones", () => {
	const caller = {
		...directTarget,
		uid: "example/work:src/saved.ts:caller",
		name: "caller",
		depth: 1,
		line: 2,
		callLines: [3, 5],
	};
	const result = {
		status: "answered" as const,
		coverage: "complete" as const,
		targets: [directTarget],
		callers: [caller],
		depth: 1,
	};
	expect(formatOneHopCallers(result, snapshot("code")).structuredContent).toMatchObject({
		status: "answered",
		coverage: "complete",
		target: { file: "src/saved.ts", name: "target" },
		callers: [{ name: "caller", file: "src/saved.ts", line: 2, callLines: [3, 5] }],
	});
	const incomplete = { ...result, status: "incomplete", coverage: "incomplete" } as const;
	for (const [callers, note, target] of [
		[
			[caller],
			"Partial: some files couldn't be traced, so other callers may exist.",
			{ file: "src/saved.ts", name: "target" },
		],
		[[], "Could not establish callers. This does not mean there are none.", undefined],
	] as const) {
		const { structuredContent, content } = formatOneHopCallers(
			{ ...incomplete, callers: [...callers] },
			snapshot("code"),
		);
		expect(structuredContent).toMatchObject({
			status: "incomplete",
			coverage: "incomplete",
			note,
			callers: callers.map(({ name, file, line, callLines }) => ({ name, file, line, callLines })),
		});
		expect(structuredContent?.target).toEqual(target);
		expect(JSON.stringify(content)).toContain(note);
	}
});

it("lists calls inside callbacks apart from callers, and says what is missing", () => {
	const caller = { ...directTarget, name: "run", depth: 1, line: 2, callLines: [3] };
	const base = { status: "incomplete", coverage: "incomplete", depth: 1 } as const;
	const only = { ...base, targets: [directTarget], callers: [], callbacks: [caller] };
	const row = { file: "src/saved.ts", name: "run", line: 2, callLines: [3] };
	const read = (result: Parameters<typeof formatOneHopCallers>[0]) =>
		formatOneHopCallers(result, snapshot("code")).structuredContent;
	expect(read(only)).toMatchObject({
		note: "No direct callers were established, but callbacks call it. Other callers may exist.",
		target: { name: "target" },
		callers: [],
		callbacks: [row],
		callbacksNote: expect.stringContaining("may run later, or never"),
	});
	const cut = { callers: 4, callbacks: 1, callLines: 9, targets: 2 };
	const both = read({ ...only, callers: [caller], cut, unread: 1 });
	expect(both).toMatchObject({ callers: [row], callbacks: [row] });
	expect(both?.note).toBe(
		"Partial: some files couldn't be traced, so other callers may exist. Time ran out before 1 file was read. Files that mention the target were read first. Left out for length: 4 more callers, 1 more callbacks, 9 more call lines.",
	);
	const text = JSON.stringify(
		formatLocalBlastRadius({ ...only, callers: [caller], cut, unread: 20 }, snapshot("code")),
	);
	expect(text).toContain("Time ran out before 20 files were read.");
	expect(text).toContain("4 more callers omitted.");
});

type Route = Parameters<NonNullable<ReturnType<typeof createLocalBlastRuntime>>["answer"]>[0];
const oneHop = {
	entity: "src/saved.ts:target",
	entityType: "function",
	depth: 1,
	oneHop: true,
} as const;
const analyzer = { root: "/analyzer", entry: "worker", reader: "reader" };
const capable = { ...analyzer, oneHopCallersV1: true } as const;

/** One local answer through mocked authorization; `confirm` runs where the recapture does. */
async function answer(
	query: Route["query"],
	confirm = async () => {},
	installed: object = capable,
) {
	const permit = { requestId: "request", permitId: "permit", expiresAt: Date.now() + 60_000 };
	const commit = vi.fn().mockResolvedValue(undefined);
	const abort = vi.fn().mockResolvedValue(undefined);
	const reserve = vi.fn().mockResolvedValue(permit);
	const recapture = vi.fn(confirm);
	const auth = { assertCurrentSignIn: vi.fn(), reserve, confirm: recapture, commit, abort };
	vi.mocked(createLocalAuthorization).mockReturnValue(auth);
	vi.mocked(installedLocalAnalyzer).mockReturnValue(installed as typeof capable);
	const runtime = createLocalBlastRuntime("https://mcp.example.com", host);
	if (!runtime) throw new Error("Missing staged local runtime");
	const onDelivery = vi.fn<(settle: LocalDelivery) => void>();
	const route = { kind: "local" as const, checkout, query };
	const result = await runtime.answer(route, new AbortController().signal, onDelivery);
	return { result, onDelivery, permit, confirm: recapture, commit, abort };
}

it("says why only when private storage was refused", async () => {
	const refused = privateStorageRefusal("C:\\Users\\made-up\\.pharaoh");
	for (const [error, text] of [
		[refused, refused.message],
		[new Error("Worktree inventory unavailable"), "Local worktree analysis could not finish."],
	] as const) {
		vi.mocked(captureLocalSnapshot).mockRejectedValueOnce(error);
		const { result, abort } = await answer(oneHop);
		expect(result._meta).toMatchObject({ errorCode: "local_unavailable" });
		expect(JSON.stringify(result.content)).toContain(JSON.stringify(text).slice(1, -1));
		expect(abort).toHaveBeenCalled();
	}
});

it("refuses one-hop requests for an older verified analyzer before authorization", async () => {
	vi.clearAllMocks();
	const { result } = await answer(oneHop, undefined, { ...analyzer, designAnalysisV1: true });
	expect(result._meta).toMatchObject({
		errorCode: "local_analyzer_upgrade_required",
		pharaohScope: { scope: "local", status: "refused" },
	});
	expect(createLocalAuthorization).not.toHaveBeenCalled();
	expect(captureLocalSnapshot).not.toHaveBeenCalled();
	expect(runLocalAnalyzer).not.toHaveBeenCalled();
});

it("asks the capture for the file a selector names, never its function or repo", async () => {
	vi.mocked(captureLocalSnapshot).mockResolvedValue(snapshot("code"));
	const named = ["src/saved.ts", "src/saved.ts:target", "Example/Work:src/saved.ts:Box.target"];
	for (const entity of named) {
		vi.mocked(captureLocalSnapshot).mockClear();
		await answer({ entity, entityType: "function", depth: 1 });
		expect(vi.mocked(captureLocalSnapshot).mock.lastCall?.[5]).toEqual(["src/saved.ts"]);
	}
});

it("asks only a large-repo analyzer for more files and callbacks, and counts those as an answer", async () => {
	vi.mocked(captureLocalSnapshot).mockResolvedValue(snapshot("code"));
	const callback = { ...directTarget, depth: 1, line: 1, callLines: [1] };
	const base = { status: "incomplete", coverage: "incomplete", depth: 1 } as const;
	for (const large of [undefined, true] as const) {
		vi.mocked(runLocalAnalyzer).mockResolvedValue({
			...{ ...base, targets: [directTarget], callers: [] },
			...(large && { callbacks: [callback] }),
		});
		const { onDelivery, permit, commit } = await answer(oneHop, undefined, {
			...capable,
			...(large && { largeRepoCallersV1: large }),
		});
		expect(vi.mocked(captureLocalSnapshot).mock.lastCall?.[6]).toBe(large ?? false);
		expect(vi.mocked(runLocalAnalyzer).mock.lastCall?.[3]).toEqual({
			...oneHop,
			...(large && { callbacks: true }),
		});
		expect(onDelivery).toHaveBeenCalledTimes(large ? 1 : 0);
		if (!large) continue;
		await onDelivery.mock.calls[0][0](true);
		expect(commit).toHaveBeenCalledWith(permit, "answered", expect.any(AbortSignal));
	}
});

describe("saved-worktree delivery freshness", () => {
	it.each([
		"answered",
		"empty",
	] as const)("reruns an %s result as partial when the recapture loses a file", async (status) => {
		let current = snapshot("same captured bytes");
		vi.mocked(captureLocalSnapshot).mockImplementation(async () => current);
		const callers =
			status === "answered" ? [{ ...directTarget, depth: 1, line: 1, callLines: [1] }] : [];
		vi.mocked(runLocalAnalyzer).mockImplementation(async (_analyzer, { incomplete }) => ({
			status: incomplete ? "incomplete" : status,
			coverage: incomplete ? "incomplete" : "complete",
			depth: 1,
			targets: [directTarget],
			callers,
		}));
		const { result, onDelivery, permit, confirm, commit, abort } = await answer(
			oneHop,
			async () => {
				current = { ...current, incomplete: true };
			},
		);
		expect(result.structuredContent).toMatchObject({
			coverage: "incomplete",
			status: "incomplete",
			callers: callers.map(({ name }) => ({ name })),
		});
		expect(confirm).toHaveBeenCalledTimes(callers.length + 1);
		// No proven caller is never recorded as proof that there are none.
		if (callers.length === 0) {
			expect(onDelivery).not.toHaveBeenCalled();
			expect(abort).toHaveBeenCalledWith(permit, "error", expect.any(AbortSignal));
		} else {
			await onDelivery.mock.calls[0][0](true);
			expect(commit).toHaveBeenCalledWith(permit, "answered", expect.any(AbortSignal));
			expect(abort).not.toHaveBeenCalled();
		}
		expect(commit).toHaveBeenCalledTimes(callers.length);
	});

	it.each([1, 2])("handles %i saves while authorization is in flight", async (changes) => {
		let current = snapshot("callerBefore");
		let edits = 0;
		vi.mocked(captureLocalSnapshot).mockImplementation(async () => current);
		vi.mocked(runLocalAnalyzer).mockImplementation(async (_analyzer, captured) => ({
			status: "answered",
			coverage: "complete",
			depth: 1,
			targets: [],
			callers: [
				{
					uid: "caller",
					name: captured.fingerprint,
					file: "src/saved.ts",
					module: "src",
					depth: 1,
				},
			],
		}));
		const query = { entity: "target", entityType: "function", depth: 1 } as const;
		const { result, onDelivery, permit, confirm, commit, abort } = await answer(query, async () => {
			await Promise.resolve();
			if (edits < changes) current = snapshot(`callerAfter${++edits}`);
		});
		expect(confirm).toHaveBeenCalledTimes(2);
		expect(commit).not.toHaveBeenCalled();
		if (changes === 1) {
			expect(result.isError).toBeUndefined();
			expect(JSON.stringify(result.content)).toContain("callerAfter1");
			expect(JSON.stringify(result.content)).not.toContain("callerBefore");
			expect(onDelivery).toHaveBeenCalledTimes(1);
			expect(abort).not.toHaveBeenCalled();
			await onDelivery.mock.calls[0][0](true);
			expect(commit).toHaveBeenCalledWith(permit, "answered", expect.any(AbortSignal));
		} else {
			expect(result.isError).toBe(true);
			expect(result._meta?.errorCode).toBe("worktree_changed");
			expect(onDelivery).not.toHaveBeenCalled();
			expect(abort).toHaveBeenCalledWith(permit, "error");
		}
	});
});

// Local scope reads only some languages: a target it can't find says which, so a miss
// in a C/C++ file isn't taken for "no callers".
it("names the languages local scope reads when a target is missing", () => {
	const answer = formatLocalBlastRadius(
		{ status: "missing", coverage: "complete", depth: 1, targets: [], callers: [] },
		snapshot("caller"),
	);
	expect(JSON.stringify(answer.content)).toContain("Local scope reads TypeScript");
	expect(answer._meta?.pharaohScope).toMatchObject({ scope: "local", status: "missing" });
});
