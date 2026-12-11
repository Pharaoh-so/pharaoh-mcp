import { describe, expect, it, vi } from "vitest";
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

const directTarget = {
	uid: "example/work:src/saved.ts:target",
	name: "target",
	file: "src/saved.ts",
	module: "src",
};

it("formats complete invocation evidence and withholds incomplete caller rows", () => {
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
	const incomplete = formatOneHopCallers(
		{ ...result, status: "incomplete", coverage: "incomplete" },
		snapshot("code"),
	);
	expect(incomplete.structuredContent).toMatchObject({
		status: "incomplete",
		coverage: "incomplete",
		callers: [],
	});
	expect(JSON.stringify(incomplete.content)).not.toContain('"name":"caller"');
});

it("refuses one-hop requests for an older verified analyzer before authorization", async () => {
	vi.clearAllMocks();
	vi.mocked(installedLocalAnalyzer).mockReturnValue({
		root: "/analyzer",
		entry: "worker",
		reader: "reader",
		designAnalysisV1: true,
	});
	const runtime = createLocalBlastRuntime("https://mcp.example.com", host);
	if (!runtime) throw new Error("Missing staged local runtime");
	const answer = await runtime.answer(
		{
			kind: "local",
			checkout: {
				repoSlug: "example/work",
				root: "/checkouts/work",
				worktreeId: "verified-source",
				device: "1",
				inode: "2",
			},
			query: { entity: "src/saved.ts:target", entityType: "function", depth: 1, oneHop: true },
		},
		new AbortController().signal,
		vi.fn(),
	);
	expect(answer._meta).toMatchObject({
		errorCode: "local_analyzer_upgrade_required",
		pharaohScope: { scope: "local", status: "refused" },
	});
	expect(createLocalAuthorization).not.toHaveBeenCalled();
	expect(captureLocalSnapshot).not.toHaveBeenCalled();
	expect(runLocalAnalyzer).not.toHaveBeenCalled();
});

describe("saved-worktree delivery freshness", () => {
	it.each([
		"answered",
		"empty",
	] as const)("withdraws an %s result if the recapture can no longer prove coverage", async (status) => {
		const checkout = {
			repoSlug: "example/work",
			root: "/checkouts/work",
			worktreeId: "verified-source",
			device: "1",
			inode: "2",
		};
		const permit = { requestId: "request", permitId: "permit", expiresAt: Date.now() + 60_000 };
		let current = snapshot("same captured bytes");
		const confirm = vi.fn(async () => {
			current = { ...current, incomplete: true };
		});
		const commit = vi.fn().mockResolvedValue(undefined);
		const abort = vi.fn().mockResolvedValue(undefined);
		vi.mocked(createLocalAuthorization).mockReturnValue({
			assertCurrentSignIn: vi.fn(),
			reserve: vi.fn().mockResolvedValue(permit),
			confirm,
			commit,
			abort,
		});
		vi.mocked(installedLocalAnalyzer).mockReturnValue({
			root: "/analyzer",
			entry: "worker",
			reader: "reader",
			oneHopCallersV1: true,
		});
		vi.mocked(captureLocalSnapshot).mockImplementation(async () => current);
		vi.mocked(runLocalAnalyzer).mockResolvedValue({
			status,
			coverage: "complete",
			depth: 1,
			targets: [directTarget],
			callers:
				status === "answered" ? [{ ...directTarget, depth: 1, line: 1, callLines: [1] }] : [],
		});
		const runtime = createLocalBlastRuntime("https://mcp.example.com", host);
		if (!runtime) throw new Error("Missing staged local runtime");
		const onDelivery = vi.fn<(settle: LocalDelivery) => void>();
		const result = await runtime.answer(
			{
				kind: "local",
				checkout,
				query: { entity: "src/saved.ts:target", entityType: "function", depth: 1, oneHop: true },
			},
			new AbortController().signal,
			onDelivery,
		);
		expect(result.structuredContent).toMatchObject({
			coverage: "incomplete",
			status: "incomplete",
			callers: [],
		});
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();
		expect(onDelivery).not.toHaveBeenCalled();
		expect(abort).toHaveBeenCalledWith(permit, "error", expect.any(AbortSignal));
	});

	it.each([1, 2])("handles %i saves while authorization is in flight", async (changes) => {
		const checkout = {
			repoSlug: "example/work",
			root: "/checkouts/work",
			worktreeId: "verified-1",
			device: "1",
			inode: "2",
		};
		const permit = { requestId: "request", permitId: "permit", expiresAt: Date.now() + 60_000 };
		let current = snapshot("callerBefore");
		let edits = 0;
		const confirm = vi.fn(async () => {
			await Promise.resolve();
			if (edits < changes) current = snapshot(`callerAfter${++edits}`);
		});
		const commit = vi.fn().mockResolvedValue(undefined);
		const abort = vi.fn().mockResolvedValue(undefined);
		vi.mocked(createLocalAuthorization).mockReturnValue({
			assertCurrentSignIn: vi.fn(),
			reserve: vi.fn().mockResolvedValue(permit),
			confirm,
			commit,
			abort,
		});
		vi.mocked(installedLocalAnalyzer).mockReturnValue({
			root: "/analyzer",
			entry: "worker",
			reader: "reader",
		});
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

		const runtime = createLocalBlastRuntime("https://mcp.example.com", host);
		if (!runtime) throw new Error("Missing staged local runtime");
		const onDelivery = vi.fn<(settle: LocalDelivery) => void>();
		const result = await runtime.answer(
			{
				kind: "local",
				checkout,
				query: { entity: "target", entityType: "function", depth: 1 },
			},
			new AbortController().signal,
			onDelivery,
		);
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
