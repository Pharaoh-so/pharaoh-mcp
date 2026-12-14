import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	type HandoffManifest,
	handoffManifest,
	handoffRetirementPending,
	retireHandoff,
	saveHandoff,
} from "../project-memory/handoff-store.mjs";
import { requestHandoffAuthority, requestHandoffMirror } from "../project-memory/memory-api.mjs";
import { writeHookPreferences } from "../project-memory/preferences.mjs";
import * as move from "../runtime/handoff-move.mjs";
import {
	createHandoffCatalogAccess,
	createHandoffMoveAccess,
	runHandoffMoveCommand,
} from "../runtime/handoff-move-command.mjs";
import { supervisorInstallation } from "../runtime/handoff-workers.mjs";
import * as scope from "../runtime/runtime-scope.mjs";
import * as host from "../src/local-host.js";
import { installHandoffFixture, temporaryHome } from "./fixtures/handoff-install.js";

afterEach(() => {
	vi.restoreAllMocks();
});

const authority = {
	actor: 42,
	tenantId: "fixture",
	installationId: 3,
	githubRepoId: 7,
	repoAccessEpoch: 1,
	canOpen: true,
};
function credentialsFor(ms: number) {
	return {
		access_token: "made-up",
		expires_at: new Date(Date.now() + ms).toISOString(),
		sse_url: "https://mcp.pharaoh.so/sse",
	};
}
function checkoutAnalysis(root: string) {
	const checkout = {
		root,
		repoSlug: "fixture/project",
		worktreeId: "fixture",
		device: "1",
		inode: "2",
	};
	return {
		...host.worktreeHookAnalysis,
		installedLocalAnalyzer: () => ({ reader: "fixture" }),
		resolveLocalCheckout: () => ({ kind: "checkout" as const, checkout }),
	};
}

function mirrorFixture() {
	const home = temporaryHome();
	const entry = installHandoffFixture(home);
	const sent: HandoffManifest[] = [];
	const replies: Array<() => Response> = [];
	const transport = {
		home,
		entry,
		cwd: home,
		env: {},
		viaLauncher: true,
		client: "codex",
		analysis: {
			...checkoutAnalysis(home),
			readHandoffCheckout: () => ({
				worktreeId: "fixture",
				head: "a".repeat(40),
				branch: "main",
				gaps: [],
			}),
		},
		fetcher: async (url, init) => {
			if (String(url).endsWith("/authority")) return Response.json(authority);
			expect(String(url)).toMatch(/\/mirror$/);
			const { installationRef, sequence, taskIds } = JSON.parse(String(init?.body));
			sent.push({ installationRef, sequence, taskIds });
			return replies.shift()?.() ?? Response.json({ status: "mirrored" });
		},
	} satisfies Parameters<typeof createHandoffCatalogAccess>[0];
	const access = createHandoffCatalogAccess(transport);
	return { home, access, sent, replies, transport };
}

async function savedMirror() {
	const { home, access, sent, replies } = mirrorFixture();
	const session = await access();
	const scope = session.taskScope;
	const saved = saveHandoff(
		scope,
		{ sessionRef: "b".repeat(64), cursor: 0, checkpoint: { task: "fixture" } },
		{ home },
	);
	if (saved.status !== "saved") throw new Error("missing fixture");
	return { home, access, sent, replies, session, scope, saved };
}

it("preserves the pending close through a full mirror and retries only the exact conflicting membership", async () => {
	const { home, access, sent, replies, session, scope, saved } = await savedMirror();
	expect(retireHandoff(scope, saved.pin, { home })).toEqual({ status: "retired" });
	const expected = handoffManifest(scope, { home });
	if (!expected) throw new Error("missing fixture manifest");
	for (const error of ["full", "untrusted response text"]) {
		replies.push(() => Response.json({ error }, { status: 409 }));
		expect(await session.reconcile()).toBe(false);
		expect(session.mirrorFailure()).toBe(error === "full" ? "full" : "unavailable");
		expect(handoffManifest(scope, { home })).toEqual(expected);
	}
	replies.push(() => Response.json({ status: "stale" }));
	expect(await session.reconcile()).toBe(false);
	expect(session.mirrorFailure()).toBe("stale");
	expect(handoffRetirementPending(scope, { home })).toBe(true);
	const again = await access();
	replies.push(
		() => Response.json({ error: "conflict" }, { status: 409 }),
		() => Response.json({ status: "unchanged" }),
	);
	expect(await again.reconcile()).toBe(true);
	expect(again.mirrorFailure()).toBeUndefined();
	expect(sent).toEqual([
		expected,
		expected,
		expected,
		expected,
		{ ...expected, sequence: expected.sequence + 1 },
	]);
	expect(handoffRetirementPending(scope, { home })).toBe(false);
	expect(again).toMatchObject({ projectLocal: false, nativeReady: true });
});

it("never bumps or publishes changed membership after an older manifest conflicts", async () => {
	const { home, sent, replies, session, scope, saved } = await savedMirror();
	const original = handoffManifest(scope, { home });
	replies.push(() => {
		expect(retireHandoff(scope, saved.pin, { home })).toEqual({ status: "retired" });
		return Response.json({ error: "conflict" }, { status: 409 });
	});
	expect(await session.reconcile()).toBe(false);
	expect(sent).toEqual([original]);
	expect(handoffManifest(scope, { home })).toMatchObject({ sequence: 2, taskIds: [] });
	expect(handoffRetirementPending(scope, { home })).toBe(true);
});

it("shares a bounded send window across four workers, background posts and foreground authority", async () => {
	const { home, transport } = mirrorFixture();
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	const credentials = credentialsFor(180_000);
	const manifest = { installationRef: "m".repeat(32), sequence: 1, taskIds: [] };
	const calls: boolean[] = [];
	const fetcher: typeof fetch = async (url, init) => {
		calls.push(new Headers(init?.headers).get("X-Pharaoh-Handoff-Priority") === "background");
		return Response.json(String(url).endsWith("/mirror") ? { status: "mirrored" } : authority);
	};
	const request = (background: boolean, mirror = false) => {
		const options = { home, fetcher, background, timeoutMs: 100, canSend: () => true };
		return mirror
			? requestHandoffMirror("fixture/project", authority, manifest, credentials, options)
			: requestHandoffAuthority("fixture/project", credentials, options);
	};
	vi.spyOn(scope, "localHostUrl").mockReturnValue(new URL("../src/local-host.ts", import.meta.url));
	const release = { ...host.handoffReleaseHost(), ...transport, fetcher };
	vi.spyOn(host, "handoffReleaseHost").mockReturnValue(release);
	await Promise.all(
		Array.from({ length: 4 }, async (_, n) => {
			const supervisor = await supervisorInstallation("worker-" + n, "codex");
			const session = await supervisor.access();
			expect(await session.confirm()).toBe(true);
			for (let i = 0; i < 10; i++) await request(true, i % 2 === 0);
		}),
	);
	await expect(request(true)).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });
	expect(calls.filter(Boolean)).toHaveLength(48);
	const manager = await createHandoffCatalogAccess(release)();
	expect(await manager.confirm()).toBe(true);
	for (let n = 0; n < 46; n++) await request(false);
	await expect(request(false, true)).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 });
	expect(calls).toHaveLength(96);
	now += 60_001;
	await request(true);
	expect(calls).toHaveLength(97);
});

it.each([429, 503])("retains the Handoff retry delay for HTTP %s", async (status) => {
	const request = requestHandoffAuthority("fixture/project", credentialsFor(60_000), {
		fetcher: async () => new Response(null, { status, headers: { "Retry-After": "12" } }),
	});
	await expect(request).rejects.toMatchObject({ status, retryAfterMs: 12_000 });
});

const cli = (args: string[]) =>
	runHandoffMoveCommand(args, { analysis: host.worktreeHookAnalysis, entry: "/made-up/pharaoh" });

function mockOperator() {
	return vi
		.spyOn(move, "createMoveOperator")
		.mockReturnValue({ available: false, notice: vi.fn() });
}

async function expectMove(args: string[], expected: object) {
	const run = vi.spyOn(move, "runHandoffMove").mockResolvedValue({ status: "exported" });
	mockOperator();
	expect(await cli(args)).toBe(0);
	expect(run).toHaveBeenCalledWith(expect.objectContaining(expected));
}

it("accepts only a recovery pin and reports the committed CLI result", async () => {
	const pin = `--${"a".repeat(30)}`;
	vi.spyOn(move, "runHandoffMove")
		.mockResolvedValueOnce({ status: "recovered", pin })
		.mockResolvedValue({ status: "stale" });
	const operator = mockOperator();
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	for (const args of [[], ["not-a-pin"], [pin, "extra"], [pin, "--yes"]])
		expect(await cli(["recover", ...args])).toBe(1);
	expect(operator).not.toHaveBeenCalled();
	const recover = () => cli(["recover", pin, "--client", "codex"]);
	expect(await recover()).toBe(0);
	expect(move.runHandoffMove).toHaveBeenCalledWith(
		expect.objectContaining({ operation: "recover", pin }),
	);
	expect(await recover()).toBe(1);
});

it("describes reviewed transfers without a separate enrollment step", async () => {
	const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	expect(await cli(["--help"])).toBe(0);
	expect(output.mock.calls[0]?.[0]).toContain("private folder");
	expect(output.mock.calls[0]?.[0]).not.toContain("enabled Handoff");
});

it.each([
	`-${"A".repeat(31)}`,
	`--${"A".repeat(30)}`,
])("passes a dash-leading pin through the documented export command", async (pin) => {
	const path = "/made-up/private/handoff.json";
	await expectMove(["export", pin, path, "--client", "codex"], { operation: "export", pin, path });
});

it("requires a verified checkout before requesting Handoff authority", async () => {
	const fetcher = vi.fn();
	const access = createHandoffMoveAccess({
		analysis: { ...host.worktreeHookAnalysis, installedLocalAnalyzer: () => undefined },
		cwd: "/made-up/checkout",
		entry: "/made-up/pharaoh",
		fetcher,
	});
	await expect(access()).rejects.toThrow(/Premium.*checkout/);
	expect(fetcher).not.toHaveBeenCalled();
});

it("resolves the active installed launcher and requires a choice for mixed preferences", async () => {
	const home = temporaryHome();
	const root = join(home, ".pharaoh", "runtimes", "mcp");
	const version = "1.0.0";
	const pkg = join(root, version, "node_modules", "@pharaoh-so", "mcp");
	const launcher = join(root, "launcher-v1.mjs");
	mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
	mkdirSync(join(pkg, "dist"), { recursive: true });
	mkdirSync(join(pkg, "runtime"));
	writeFileSync(
		join(root, version, ".pharaoh-runtime.json"),
		JSON.stringify({ package: "@pharaoh-so/mcp", version }),
	);
	writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@pharaoh-so/mcp", version }));
	writeFileSync(join(pkg, "dist", "index.js"), "");
	writeFileSync(join(pkg, "runtime", "handoff-move-command.mjs"), "");
	writeHookPreferences({ codex: { capture: false }, "claude-code": { capture: true } }, home);
	const fetcher = vi.fn();
	const access = createHandoffMoveAccess({
		home,
		version,
		cwd: home,
		entry: join(home, "made-up-npx-entry"),
		fetcher,
		analysis: {
			...checkoutAnalysis(home),
			verifiedCodingClients: ({ runningLaunch }) =>
				runningLaunch.args[0] === launcher ? ["codex", "claude-code"] : [],
		},
	});
	await expect(access()).rejects.toThrow("Premium");
	writeFileSync(join(root, "current.json"), JSON.stringify({ version }));
	await expect(access()).rejects.toMatchObject({ code: "choose-client" });
	expect(fetcher).not.toHaveBeenCalled();
});

it.each([
	["challenge", ["request", "--from", "-".repeat(32)], { from: "-".repeat(32) }],
	["challenge", ["request", "--return", "a".repeat(32)], { pin: "a".repeat(32) }],
	["export", ["-".repeat(32), "request", "project"], { pin: "-".repeat(32), request: "request" }],
	["return", ["b".repeat(32), "request", "project"], { pin: "b".repeat(32), request: "request" }],
	["retry", ["c".repeat(32), "project"], { pin: "c".repeat(32) }],
	["import", ["project"], {}],
] as const)("routes project %s without changing single-checkpoint parsing", async (project, args, extra) => {
	await expectMove(["project", project, ...args, "--client", "codex"], {
		operation: "project",
		project,
		path: project === "challenge" ? "request" : "project",
		...extra,
	});
});

it("requires a distinct reviewed request and file for every outgoing project", async () => {
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const operator = vi.spyOn(move, "createMoveOperator");
	for (const args of [
		["export", "root", "a", "b"],
		["export", "a".repeat(32), "file"],
		["return", "a".repeat(32), "same", "same"],
		["retry", "missing", "file"],
		["import", "file", "other"],
		["challenge", "file"],
		["challenge", "file", "--from", "unknown"],
		["challenge", "file", "--from", "a".repeat(32), "--return", "b".repeat(32)],
		["challenge", "file", "--from", "a".repeat(32), "--from", "b".repeat(32)],
		["challenge", "file", "--return", "unknown"],
		["challenge", "file", "--return", "a".repeat(32), "--return", "b".repeat(32)],
	])
		expect(await cli(["project", ...args])).toBe(1);
	expect(operator).not.toHaveBeenCalled();
});

it("keeps legacy client options before a single-checkpoint command", async () => {
	const pin = "p".repeat(32);
	await expectMove(["--client", "codex", "export", pin, "path"], {
		operation: "export",
		pin,
		path: "path",
	});
});
