/** The managed launch must prove caller, registration, server, checkout, and hook consent. */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROJECT_MEMORY_ORIGIN } from "../project-memory/memory-api.mjs";
import { handoffHost } from "../src/local-host.js";

const f = vi.hoisted(() => ({
	credentials: vi.fn(),
	registration: vi.fn(),
	verified: vi.fn(),
	checkout: vi.fn(),
	access: vi.fn(),
	catalog: vi.fn(),
}));
vi.mock("../src/credentials.js", async (original) => ({
	...(await original<typeof import("../src/credentials.js")>()),
	readCredentials: f.credentials,
}));
vi.mock("../runtime/feed-identity.mjs", async (original) => ({
	...(await original<typeof import("../runtime/feed-identity.mjs")>()),
	readFeedRegistration: f.registration,
}));
vi.mock("../src/client-install.js", () => ({ verifiedCodingClients: f.verified }));
vi.mock("../src/local/scope.js", async (original) => ({
	...(await original<typeof import("../src/local/scope.js")>()),
	resolveLocalCheckout: f.checkout,
}));
vi.mock("../src/local/worker-host.js", () => ({
	installedLocalAnalyzer: () => ({ reader: "fixture" }),
}));
vi.mock("../runtime/handoff-move-command.mjs", () => ({ createHandoffCatalogAccess: f.access }));
vi.mock("../runtime/handoff-tasks.mjs", () => ({ runHandoffTasks: f.catalog }));

const savedArgs = process.argv;
const registration = "224b3702-3471-4a3e-a70c-84d05d3d3219";
const root = resolve("fictional-checkout");
const uri = pathToFileURL(root).href;
const feed = ["--feed-client", "codex", "--feed-registration", registration];
const launch = (...extra: string[]) => {
	process.argv = [...savedArgs.slice(0, 2), ...feed, ...extra];
};
beforeEach(() => {
	vi.clearAllMocks();
	launch();
	f.credentials.mockReturnValue({ sse_url: new URL("/sse", PROJECT_MEMORY_ORIGIN).href });
	f.registration.mockReturnValue(registration);
	f.verified.mockReturnValue(["codex", "claude-code"]);
	f.checkout.mockReturnValue({ kind: "checkout", checkout: { root, worktreeId: "fixture" } });
	f.catalog.mockResolvedValue({ status: "ok" });
});
afterEach(() => {
	process.argv = savedArgs;
});

it("never takes global cwd, a claimed peer, a changed profile, or a different scoped checkout as authority", () => {
	const global = handoffHost();
	expect(global.bind("codex")).toBeUndefined();
	expect(global.bind("claude-code", uri)).toBeUndefined();
	const local = handoffHost({ kind: "local", root });
	expect(local.bind("codex")).toBeUndefined();
	expect(local.bind("codex", uri)?.current()).toBe(true);
	expect(handoffHost({ kind: "local", root: resolve("other") }).bind("codex", uri)).toBeUndefined();
	const bound = global.bind("codex", uri);
	expect(bound).toBeDefined();
	expect(f.verified).toHaveBeenCalledWith(
		expect.objectContaining({
			projectRoot: root,
			requireExactArgs: true,
			requireWorktreeHooks: true,
			rejectProjectOverrides: true,
			runningLaunch: { command: process.execPath, args: [expect.any(String), ...feed] },
			requiredFeedRegistration: registration,
		}),
	);
	f.registration.mockReturnValue("rotated");
	expect(bound?.current()).toBe(false);
	expect(global.bind("codex", uri)).toBeUndefined();
	expect(f.catalog).not.toHaveBeenCalled();
});

it.each([
	undefined,
	PROJECT_MEMORY_ORIGIN,
	"https://other.invalid",
])("retains the server launch argument %s for catalog authority", async (server) => {
	launch(...(server ? ["--server", server] : []));
	f.credentials.mockReturnValue({ sse_url: new URL("/sse", server ?? PROJECT_MEMORY_ORIGIN).href });
	const global = handoffHost();
	const bound = global.bind("codex", uri);
	expect(bound).toBeDefined();
	await bound?.run({ action: "list" }, () => true);
	expect(f.access).toHaveBeenCalledWith(
		expect.objectContaining({ client: "codex", server, cwd: root }),
	);
	const current = f.catalog.mock.calls[0][1].current;
	expect(current()).toBe(true);
	f.checkout.mockReturnValue({ kind: "checkout", checkout: { root, worktreeId: "changed" } });
	expect(current()).toBe(false);
	f.credentials.mockReturnValue({ sse_url: "https://wrong.invalid/sse" });
	expect(global.bind("codex", uri)).toBeUndefined();
});

it("supports verified Claude Code with no feed, then closes when registration is removed", () => {
	process.argv = savedArgs.slice(0, 2);
	f.verified.mockReturnValue(["claude-code"]);
	const host = handoffHost();
	expect(host.bind("codex", uri)).toBeUndefined();
	const bound = host.bind("claude-code", uri);
	expect(bound?.current()).toBe(true);
	f.verified.mockReturnValue([]);
	expect(bound?.current()).toBe(false);
});

it.each([
	undefined,
	{ kind: "local" as const, root },
])("requires native rootless Codex proof for %j", (scope) => {
	const connection = { codexCheckout: vi.fn(() => root) };
	const host = handoffHost(scope, connection);
	const active = host.bind("codex");
	expect(active?.requiresThread).toBe(true);
	expect(
		handoffHost({ kind: "local", root: resolve("different") }, connection).bind("codex"),
	).toBeUndefined();
	expect(host.bind("claude-code")).toBeUndefined();
	connection.codexCheckout.mockReturnValue(resolve("wrong"));
	expect(active?.current()).toBe(false);
	expect(host.bind("codex")).toBeUndefined();
	process.argv = savedArgs.slice(0, 2);
	expect(handoffHost(scope, connection).bind("codex")).toBeUndefined();
});
