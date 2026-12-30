/** Verify the local blast-radius claim can never become an upstream route on failure. */

import { createHash } from "node:crypto";
import {
	appendFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as projection from "../src/design-projection.js";
import { selectBlastRoute } from "../src/local/dispatch.js";
import { formatOneHopCallers } from "../src/local/format.js";
import * as scope from "../src/local/scope.js";
import * as capture from "../src/local/snapshot.js";
import * as worker from "../src/local/worker-host.js";
import {
	installedLocalAnalyzer,
	localAnalyzerInstallStatus,
	runLocalAnalyzer,
	runLocalExportInventory,
} from "../src/local/worker-host.js";
import { ProxyServer } from "../src/proxy-server.js";

const checkout = {
	repoSlug: "example/work",
	root: "/checkouts/work",
	worktreeId: "verified-1",
	device: "1",
	inode: "2",
};
const local = { kind: "checkout", checkout } as const;
const hosted = { kind: "hosted-only" } as const;
const query = { repo: "example/work", entity: "src/local.ts:privateEdit", entity_type: "function" };
const name = "get_blast_radius";
const noMarker = () => undefined;
const LINUX_FILES = ["package.json", "dist/analyzer.mjs", "dist/bin/linux-x64/capture"];

/** Pin `files` (a missing one as zeros) in the proxy manifest, beside its exact analyzer pin. */
function pinAnalyzer(proxy: string, analyzer: string, files = LINUX_FILES, version = "1.2.3") {
	const sha256 = (path: string) =>
		existsSync(join(analyzer, path))
			? createHash("sha256")
					.update(readFileSync(join(analyzer, path)))
					.digest("hex")
			: "0".repeat(64);
	const pins = { version, files: files.map((path) => ({ path, sha256: sha256(path) })) };
	const manifest = { optionalDependencies: { "@pharaoh-so/local-analyzer": "1.2.3" } };
	writeFileSync(
		join(proxy, "package.json"),
		JSON.stringify({ ...manifest, pharaohLocalAnalyzer: pins }),
	);
}

/** A pinned proxy and analyzer 1.2.3 for linux-x64 on a supported glibc, removed after `run`. */
function withLinuxInstall(
	run: (paths: { proxy: string; analyzer: string; scratch: string }) => void,
) {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-linux-reader-")));
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const arch = Object.getOwnPropertyDescriptor(process, "arch")!;
	const report = vi.spyOn(process.report, "getReport");
	try {
		Object.defineProperty(process, "platform", { ...platform, value: "linux" });
		Object.defineProperty(process, "arch", { ...arch, value: "x64" });
		report.mockReturnValue({ header: { glibcVersionRuntime: "2.34" } });
		const proxy = join(scratch, "mcp");
		const analyzer = join(scratch, "local-analyzer");
		mkdirSync(proxy);
		mkdirSync(join(analyzer, "dist", "bin", "linux-x64"), { recursive: true });
		writeFileSync(
			join(analyzer, "package.json"),
			JSON.stringify({ name: "@pharaoh-so/local-analyzer", version: "1.2.3" }),
		);
		writeFileSync(join(analyzer, "dist", "analyzer.mjs"), "export {};\n");
		writeFileSync(join(analyzer, "dist", "bin", "linux-x64", "capture"), "reader");
		pinAnalyzer(proxy, analyzer);
		run({ proxy, analyzer, scratch });
	} finally {
		report.mockRestore();
		Object.defineProperty(process, "platform", platform);
		Object.defineProperty(process, "arch", arch);
		rmSync(scratch, { recursive: true, force: true });
	}
}

describe("saved-worktree routing", () => {
	it("keeps an exact pinned Linux analyzer hosted-only without a supported glibc runtime", () => {
		withLinuxInstall(({ proxy, analyzer, scratch }) => {
			const reader = join(analyzer, "dist", "bin", "linux-x64", "capture");
			const report = vi.mocked(process.report.getReport);
			for (const glibcVersionRuntime of [undefined, "2.9", "2.33", "invalid"]) {
				report.mockReturnValue({ header: { glibcVersionRuntime } });
				expect(localAnalyzerInstallStatus(proxy)).toBe("hosted-only");
				expect(installedLocalAnalyzer(proxy)).toBeUndefined();
			}
			report.mockReturnValue({ header: { glibcVersionRuntime: "2.34" } });
			expect(localAnalyzerInstallStatus(proxy)).toBe("ready");
			expect(installedLocalAnalyzer(proxy)?.reader).toBe(reader);
			expect(installedLocalAnalyzer(proxy)?.savedExportInventoryV1).toBeUndefined();
			writeFileSync(
				join(analyzer, "package.json"),
				JSON.stringify({
					name: "@pharaoh-so/local-analyzer",
					version: "1.2.3",
					pharaohCapabilities: { savedExportInventoryV1: true },
				}),
			);
			pinAnalyzer(proxy, analyzer);
			expect(installedLocalAnalyzer(proxy)?.savedExportInventoryV1).toBe(true);
			const store = join(scratch, "node_modules", ".pnpm");
			const pnpmProxy = join(store, "@pharaoh-so+mcp@4.0.0", "node_modules", "@pharaoh-so", "mcp");
			const pnpmAnalyzer = join(
				store,
				"@pharaoh-so+local-analyzer@1.2.3",
				"node_modules",
				"@pharaoh-so",
				"local-analyzer",
			);
			mkdirSync(dirname(pnpmProxy), { recursive: true });
			mkdirSync(dirname(pnpmAnalyzer), { recursive: true });
			cpSync(proxy, pnpmProxy, { recursive: true });
			cpSync(analyzer, pnpmAnalyzer, { recursive: true });
			const link = join(dirname(pnpmProxy), "local-analyzer");
			symlinkSync(pnpmAnalyzer, link, "junction");
			expect(installedLocalAnalyzer(pnpmProxy)?.root).toBe(pnpmAnalyzer);
			rmSync(link);
			symlinkSync(analyzer, link, "junction");
			expect(installedLocalAnalyzer(pnpmProxy)).toBeUndefined();
			rmSync(reader);
			expect(localAnalyzerInstallStatus(proxy)).toBe("repair-needed");
		});
	});

	// Breaks when the proxy loads an analyzer file it didn't pin the bytes of, trusts
	// hashes from anywhere but its own manifest, or refuses without saying how to repair.
	it("refuses an analyzer whose files don't match the SHA-256 pins the proxy ships", () => {
		withLinuxInstall(({ proxy, analyzer }) => {
			const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			expect(localAnalyzerInstallStatus(proxy)).toBe("ready");
			appendFileSync(join(analyzer, "dist", "analyzer.mjs"), " ");
			expect(installedLocalAnalyzer(proxy)).toBeUndefined();
			expect(localAnalyzerInstallStatus(proxy)).toBe("repair-needed");
			expect(stderr.mock.calls.map(([line]) => String(line))).toEqual([
				"Pharaoh: local analyzer 1.2.3 doesn't match the SHA-256 list this proxy ships (dist/analyzer.mjs), so it won't run; answers stay hosted. Run npx @pharaoh-so/mcp@latest install to reinstall it.\n",
			]);
			stderr.mockRestore();
			// A pinned file that's gone, or a reader the pins leave out: repair.
			for (const files of [[...LINUX_FILES, "dist/wasm/x.wasm"], LINUX_FILES.slice(0, 2)]) {
				pinAnalyzer(proxy, analyzer, files);
				expect(localAnalyzerInstallStatus(proxy)).toBe("repair-needed");
			}
			// Pins for another version: never loaded, and no reinstall can fix it.
			pinAnalyzer(proxy, analyzer, LINUX_FILES, "1.2.4");
			expect(localAnalyzerInstallStatus(proxy)).toBe("hosted-only");
			pinAnalyzer(proxy, analyzer);
			expect(installedLocalAnalyzer(proxy)?.root).toBe(analyzer);
		});
	});

	it("forks only capable export workers and rejects malformed or expired replies", async () => {
		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-export-worker-")));
		try {
			const entry = join(scratch, "fixture.mjs");
			const marker = join(scratch, "started");
			writeFileSync(
				entry,
				`import { writeFileSync } from "node:fs";
writeFileSync("started", "yes");
process.once("message", ({ operation, files }) => {
	const file = files[0];
	if (file.path === "src/slow.ts") return setTimeout(() => {}, 10_000);
	process.send({ operation, files: [{
		path: file.path,
		sha256: file.path === "src/bad.ts" ? "b".repeat(64) : file.sha256,
		status: "complete",
		exports: [{ name: "entryPoint", kind: "function" }],
	}] }, () => process.disconnect());
});`,
			);
			const analyzer = { root: scratch, entry, reader: entry };
			const signal = new AbortController().signal;
			const files = (path: string) => [{ path, sha256: "a".repeat(64), bytes: new Uint8Array() }];
			await expect(
				runLocalExportInventory(analyzer, files("src/ok.ts"), signal),
			).resolves.toBeUndefined();
			expect(existsSync(marker)).toBe(false);
			const verified = { ...analyzer, savedExportInventoryV1: true as const };
			await expect(runLocalExportInventory(verified, files("src/ok.ts"), signal)).resolves.toEqual([
				{
					path: "src/ok.ts",
					sha256: "a".repeat(64),
					status: "complete",
					exports: [{ name: "entryPoint", kind: "function" }],
				},
			]);
			await expect(
				runLocalExportInventory(verified, files("src/bad.ts"), signal),
			).resolves.toBeUndefined();
			await expect(
				runLocalExportInventory(verified, files("src/slow.ts"), AbortSignal.timeout(250)),
			).resolves.toBeUndefined();
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	const proof = "a".repeat(43);
	const rowsRequest = { ...query, scope: "local", format: "rows", depth: 1, calls_only: true };
	const textQuery = { entity: query.entity, entityType: "function", depth: 3 };
	describe.each([
		[query, textQuery],
		[{ ...query, format: "text" }, textQuery],
		[rowsRequest, { ...textQuery, depth: 1, oneHop: true }],
	])("local routing for %j", (request, expected) => {
		const route = { kind: "local", checkout, query: expected };
		const refused = { kind: "refused", code: "invalid_local_request" };
		it.each([
			["", route],
			["work:", route],
			["example/work:", route],
			["Example/Work:", route],
			["other:", refused],
			["other/work:", refused],
		])("checks prefix %j for CLI and verified MCP", (prefix, result) => {
			const args = { ...request, entity: prefix + query.entity };
			const cli = selectBlastRoute(name, args, local, noMarker);
			const mcp = selectBlastRoute(name, { ...args, local_context: proof }, hosted, () => checkout);
			expect({ cli, mcp }).toEqual({ cli: result, mcp: result });
		});
	});

	it("refuses rows, every caller-set option and calls_only for a verified local checkout", () => {
		for (const option of [
			{ format: "rows" },
			{ and_targets: ["src/b.ts:b"] },
			{ min_targets: 1 },
			{ exclude: [] },
			{ exclude_paths: ["src/generated"] },
			{ calls_only: true },
		])
			expect(selectBlastRoute(name, { ...query, ...option }, local, noMarker)).toEqual({
				kind: "refused",
				code: "rows_require_hosted",
			});
	});

	it("refuses unverified or invalid local one-hop rows", () => {
		expect(
			selectBlastRoute(name, { ...rowsRequest, local_context: proof }, hosted, noMarker),
		).toEqual({
			kind: "refused",
			code: "unverified_worktree",
		});
		for (const fields of [
			{ depth: 2 },
			{ calls_only: false },
			{ entity: "privateEdit" },
			{ entity: "../scratch.ts:privateEdit" },
			{ entity_type: "file" },
			{ and_targets: ["src/other.ts:other"] },
		]) {
			expect(selectBlastRoute(name, { ...rowsRequest, ...fields }, local, noMarker).kind).toBe(
				"refused",
			);
		}
	});

	it("preserves ambiguity for colliding saved declarations without exposing caller rows", () => {
		const snapshot = {
			sources: new Map(),
			configFiles: new Map(),
			capturedAt: 0,
			incomplete: false,
			fingerprint: "saved",
		};
		const answer = formatOneHopCallers(
			{ status: "ambiguous", coverage: "incomplete", depth: 1, targets: [], callers: [] },
			snapshot,
		);
		expect(answer.structuredContent).toMatchObject({
			status: "ambiguous",
			coverage: "incomplete",
			callers: [],
		});
		expect(answer._meta?.pharaohScope).toMatchObject({ status: "ambiguous" });
	});

	it("rejects invocation evidence outside captured saved lines", async () => {
		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-one-hop-worker-")));
		try {
			const entry = join(scratch, "fixture.mjs");
			const target = {
				uid: "example/work:src/local.ts:privateEdit",
				name: "privateEdit",
				file: "src/local.ts",
				module: "src",
			};
			const result = {
				status: "answered",
				coverage: "complete",
				depth: 1,
				targets: [target],
				callers: [
					{
						...target,
						uid: "example/work:src/local.ts:caller",
						name: "caller",
						depth: 1,
						line: 2,
						callLines: [3],
					},
				],
			};
			writeFileSync(
				entry,
				`process.once("message", ({ input }) => {
					const result = ${JSON.stringify(result)};
					let bytes = 0;
					for (const file of [...input.sources.values(), ...input.configFiles.values(), ...(input.omittedSources ?? [])])
						bytes += Buffer.byteLength(file);
					if (bytes > 32 * 1024 * 1024) process.exit(1);
					// Two sources stand for a worker that wrongly claims complete coverage.
					if (input.incomplete && input.sources.size === 1) {
						Object.assign(result, { status: "incomplete", coverage: "incomplete" });
						if (input.configReadRefused === undefined) result.callers = [];
						else result.targets[0].module = "refused " + input.configReadRefused;
					}
					process.send({ result }, () => process.disconnect());
				});`,
			);
			const analyze = (source: string, gaps?: Partial<capture.LocalSnapshot>, partial = true) =>
				runLocalAnalyzer(
					{
						root: scratch,
						entry,
						reader: entry,
						oneHopCallersV1: true,
						...(partial && { partialCallersV1: true as const }),
					},
					{
						sources: new Map([[target.file, Buffer.from(source)]]),
						configFiles: new Map(),
						incomplete: false,
						capturedAt: Date.now(),
						fingerprint: "saved",
						...gaps,
					},
					"example/work",
					{ entity: query.entity, entityType: "function", depth: 1, oneHop: true },
					new AbortController().signal,
				);
			await expect(analyze("target\ncaller\ncall site")).resolves.toEqual(result);
			await expect(analyze("target\ncaller")).rejects.toThrow("Local analysis unavailable");

			const lines = "target\ncaller\ncall site";
			const incomplete = { status: "incomplete", coverage: "incomplete" };
			for (const configReadRefused of [undefined, true] as const) {
				const gaps = { incomplete: true, configReadRefused };
				await expect(analyze(lines, gaps)).resolves.toEqual({
					...result,
					...incomplete,
					targets: [{ ...target, module: `refused ${configReadRefused ?? false}` }],
				});
				// Partial rows meet the same line checks, and an older analyzer isn't sent the flag.
				await expect(analyze("target\ncaller", gaps)).rejects.toThrow("Local analysis unavailable");
				await expect(analyze(lines, gaps, false)).resolves.toMatchObject({
					...incomplete,
					callers: [],
				});
			}
			const sources = new Map(
				[target.file, "src/other.ts"].map((file) => [file, Buffer.from(lines)]),
			);
			await expect(analyze(lines, { incomplete: true, sources })).rejects.toThrow(
				"Local analysis unavailable",
			);

			// The reader refuses every file past its budget. Their paths can overflow the worker's limit.
			const omittedSources = ["src/refused.ts"];
			const room = 32 * 1024 * 1024 - Buffer.byteLength(lines) - omittedSources[0].length;
			for (const [spare, callers] of [
				[0, result.callers],
				[1, []],
			] as const) {
				const configFiles = new Map([["tsconfig.json", " ".repeat(room + spare)]]);
				const full = { incomplete: true, omittedSources, configFiles };
				await expect(analyze(lines, full)).resolves.toMatchObject({ ...incomplete, callers });
			}
			// Callback rows, cut counts and unread files meet the same checks as callers.
			const gaps = { incomplete: true, configReadRefused: true } as const;
			const callers = readFileSync(entry, "utf8");
			const reply = async (extra: object, saved: Partial<capture.LocalSnapshot> = gaps) => {
				writeFileSync(
					entry,
					callers.replace("process.send(", `Object.assign(result, ${JSON.stringify(extra)}); $&`),
				);
				return analyze(lines, saved).then(
					() => "shown",
					() => "refused",
				);
			};
			const [row] = result.callers;
			for (const [extra, outcome] of [
				[{ callbacks: [row], cut: { callers: 2 }, unread: 3 }, "shown"],
				[{ callers: [], callbacks: [row] }, "shown"],
				[{ cut: { callLines: 1 } }, "shown"],
				[{ callbacks: [{ ...row, callLines: [4] }] }, "refused"],
				[{ callbacks: [row, row] }, "refused"],
				[{ callbacks: {} }, "refused"],
				[{ cut: { files: 1 } }, "refused"],
				[{ cut: { callers: 0 } }, "refused"],
				[{ unread: -1 }, "refused"],
			] as const)
				expect([extra, await reply(extra)]).toEqual([extra, outcome]);
			// A complete answer can hold none of them.
			for (const extra of [
				{ callbacks: [row] },
				{ unread: 1 },
				{ cut: { callers: 1 } },
				{ cut: { callLines: 1 } },
				{ cut: { callbacks: 1 } },
			])
				expect([extra, await reply(extra, {})]).toEqual([extra, "refused"]);
			expect(await reply({ cut: { targets: 1 } }, {})).toBe("shown");
			writeFileSync(entry, callers);

			// An analyzer that doesn't claim partial rows can't have them shown.
			const claims = readFileSync(entry, "utf8").replace("result.callers = [];", "{}");
			writeFileSync(entry, claims);
			await expect(analyze(lines, { incomplete: true }, false)).rejects.toThrow(
				"Local analysis unavailable",
			);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("preserves initial hosted access for a hosted client or a different full repo", () => {
		const rows = { ...query, format: "rows" };
		expect(selectBlastRoute(name, rows, hosted, noMarker)).toEqual({ kind: "hosted" });
		expect(selectBlastRoute(name, { ...rows, repo: "other/work" }, local, noMarker)).toEqual({
			kind: "hosted",
		});
		expect(selectBlastRoute(name, { ...rows, scope: "hosted" }, local, noMarker)).toEqual({
			kind: "hosted",
		});
	});

	it("never classifies a malformed, expired, mismatched, or conflicting proof as hosted", () => {
		for (const args of [
			{ ...query, local_context: "" },
			{ ...query, local_context: "a".repeat(43) },
			{ ...query, local_context: "a".repeat(43), scope: "hosted" },
			{ ...query, scope: "local", repo: "other/work" },
			{ ...query, scope: "local", entity_type: "file", entity: "../private.ts" },
		]) {
			expect(selectBlastRoute(name, args, local, noMarker).kind).toBe("refused");
		}
		expect(
			selectBlastRoute(name, { ...query, scope: "local", format: "rows" }, hosted, noMarker),
		).toEqual({
			kind: "refused",
			code: "unverified_worktree",
		});
	});

	it("rejects selectors above the analyzer's 512-character limit during routing", () => {
		expect(
			selectBlastRoute(name, { ...query, entity: "a".repeat(512) }, local, noMarker).kind,
		).toBe("local");
		expect(selectBlastRoute(name, { ...query, entity: "a".repeat(513) }, local, noMarker)).toEqual({
			kind: "refused",
			code: "invalid_local_request",
		});
	});

	it("keeps hosted startup eager when the local runtime has no eligible worktree", async () => {
		const start = vi.fn(async () => {});
		const proxy = new ProxyServer(
			{ name: "sse", start, listTools: async () => [], callTool: async () => ({ content: [] }) },
			undefined,
			{ invocation: hosted, consume: noMarker, answer: async () => ({ content: [] }) },
		);
		const [, serverTransport] = InMemoryTransport.createLinkedPair();
		try {
			await proxy.startWithTransport(serverTransport);
			expect(start).toHaveBeenCalledOnce();
			await proxy.setBackend({
				name: "sse",
				start,
				listTools: async () => [],
				callTool: async () => ({ content: [] }),
			});
			expect(start).toHaveBeenCalledTimes(2);
		} finally {
			await proxy.stop();
		}
	});

	it("serves a local answer even when hosted startup fails", async () => {
		let forwarded = 0;
		let written = false;
		let settleAnswer!: (value: boolean) => void;
		const delivery = new Promise<boolean>((resolve) => {
			settleAnswer = resolve;
		});
		const proxy = new ProxyServer(
			{
				name: "sse",
				start: async () => {
					throw new Error("Upstream unavailable");
				},
				listTools: async () => [],
				callTool: async () => {
					forwarded++;
					throw new Error("Local request went upstream");
				},
			},
			undefined,
			{
				invocation: local,
				consume: noMarker,
				answer: async (_route, _signal, onDelivery) => {
					onDelivery(async (delivered) => settleAnswer(delivered && written));
					return { content: [{ type: "text", text: "local result" }] };
				},
			},
		);
		const client = new Client({ name: "worktree-test", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		const send = serverTransport.send.bind(serverTransport);
		serverTransport.send = async (message, options) => {
			await send(message, options);
			if ("result" in message && Object.hasOwn(message.result, "content")) written = true;
		};
		try {
			await proxy.startWithTransport(serverTransport);
			await client.connect(clientTransport);
			const { tools } = await client.listTools();
			expect(tools.some((tool) => tool.name === name)).toBe(true);
			const answer = await client.callTool({ name, arguments: query });
			expect(answer.content).toEqual([{ type: "text", text: "local result" }]);
			expect(await delivery).toBe(true);
			const rows = await client.callTool({ name, arguments: { ...query, format: "rows" } });
			expect(rows).toMatchObject({ isError: true, _meta: { errorCode: "rows_require_hosted" } });
			expect(rows.content).toEqual([
				{ type: "text", text: expect.stringMatching(/depth 1 and calls_only true/) },
			]);
			expect(JSON.stringify(rows.content)).not.toContain('scope="hosted"');
			expect(forwarded).toBe(0);
		} finally {
			await client.close().finally(() => proxy.stop());
		}
	});

	/** Also breaks when: pharaoh_update is forwarded to the hosted server instead of answered here. */
	it("keeps readiness local and continues to serve ordinary hosted recon", async () => {
		const forwarded: string[] = [];
		const proxy = new ProxyServer({
			name: "sse",
			listTools: async () => [],
			callTool: async (tool) => {
				forwarded.push(tool);
				return { content: [{ type: "text", text: "hosted" }] };
			},
		});
		const client = new Client({ name: "worktree-test", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		try {
			await proxy.startWithTransport(serverTransport);
			await client.connect(clientTransport);
			const status = await client.callTool({
				name: "pharaoh_local_worktree_status",
				arguments: { challenge: "a".repeat(43) },
			});
			expect(status.isError).toBe(true);
			expect(forwarded).toEqual([]);
			// The proxy verifies and stages updates itself (here its child can't run); the hosted tool is never asked.
			const update = await client.callTool({ name: "pharaoh_update", arguments: {} });
			expect(update.content).toEqual([
				{ type: "text", text: expect.stringContaining("Pharaoh did not stage the update") },
			]);
			expect(forwarded).toEqual([]);
			for (const claim of [{ scope: "local" }, { local_context: "unverified" }]) {
				const refused = await client.callTool({
					name: "pharaoh_recon",
					arguments: {
						repo: "example/work",
						blast_radius: [{ entity: "existing" }, { ...query, ...claim }],
					},
				});
				expect(refused.isError).toBe(true);
				expect(refused._meta?.errorCode).toBe("invalid_local_request");
			}
			expect(forwarded).toEqual([]);
			await client.callTool({
				name: "pharaoh_recon",
				arguments: { repo: "example/work", blast_radius: [{ entity: "existing" }] },
			});
			expect(forwarded).toEqual(["pharaoh_recon"]);
		} finally {
			await client.close().finally(() => proxy.stop());
		}
	});
});

describe("design_context in a desktop worktree session", () => {
	let opened: { client: Client; proxy: ProxyServer } | undefined;
	afterEach(async () => {
		await opened?.client.close().finally(() => opened?.proxy.stop());
		vi.restoreAllMocks();
	});
	/** The QA case: this server starts in the main checkout; the client's root is its worktree. */
	async function designSession(installScope?: { kind: "local"; root: string }) {
		const main = { ...checkout, root: "/main", worktreeId: "main" };
		const tree = { ...checkout, root: "/work/tree", worktreeId: "tree" };
		vi.spyOn(worker, "installedLocalAnalyzer").mockReturnValue({
			root: "/package",
			entry: "/package/worker",
			reader: "/package/reader",
			designAnalysisV1: true,
		});
		vi.spyOn(scope, "resolveLocalCheckout").mockImplementation((path) =>
			path === "/work/tree"
				? { kind: "checkout", checkout: tree }
				: path === process.cwd()
					? { kind: "checkout", checkout: main }
					: hosted,
		);
		vi.spyOn(scope, "sameLocalCheckout").mockReturnValue(true);
		vi.spyOn(capture, "readDesignVision").mockResolvedValue({ status: "absent" });
		vi.spyOn(capture, "captureLocalSnapshot").mockResolvedValue({
			sources: new Map([["src/cart/Cart.tsx", Buffer.from("")]]),
			configFiles: new Map(),
			capturedAt: 0,
			fingerprint: "snapshot",
			incomplete: false,
		});
		vi.spyOn(worker, "runDesignAnalysis").mockResolvedValue({
			kind: "context",
			partial: false,
			facts: [
				...Array.from({ length: 14 }, (_, i) => ({
					kind: "component" as const,
					name: `Shared${i}`,
					file: "src/ui/shared.tsx",
					line: i + 1,
				})),
				{ kind: "component" as const, name: "Cart", file: "src/cart/Cart.tsx", line: 3 },
			],
		});
		vi.spyOn(projection, "approvedProjection").mockRejectedValue(
			new projection.DesignError(3, "Sign in"),
		);
		const proxy = new ProxyServer(
			{
				name: "sse",
				start: async () => {},
				listTools: async () => [],
				callTool: async () => {
					throw new Error("design_context went upstream");
				},
			},
			undefined,
			undefined,
			installScope,
		);
		const client = new Client(
			{ name: "claude-code", version: "2.1.310" },
			{ capabilities: { roots: {} } },
		);
		client.setRequestHandler(ListRootsRequestSchema, async () => ({
			roots: [{ uri: "file:///work/tree" }],
		}));
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await proxy.startWithTransport(serverTransport);
		await client.connect(clientTransport);
		opened = { client, proxy };
		return client;
	}

	it("reads the client's worktree root, not the main checkout it was started in", async () => {
		const client = await designSession();
		const result = await client.callTool({
			name: "design_context",
			arguments: { target: "src/cart/Cart.tsx" },
		});
		const answer = JSON.parse((result.content as { text: string }[])[0].text);
		expect(answer.checkout).toBe("/work/tree");
		expect(answer.facts).toHaveLength(12);
		expect(answer.facts[0]).toEqual({
			kind: "component",
			name: "Cart",
			file: "src/cart/Cart.tsx",
			line: 3,
		});
		expect(answer).toMatchObject({ partial: true, omitted: { component: 3 } });
		const unknown = await client.callTool({
			name: "design_context",
			arguments: { target: "src/cart/Cart.tsx", checkout: "/elsewhere" },
		});
		expect(unknown).toMatchObject({ isError: true, _meta: { errorCode: "invalid_local_request" } });
	});

	it("refuses a client root outside a Local installation's checkout", async () => {
		const client = await designSession({ kind: "local", root: "/other" });
		const result = await client.callTool({
			name: "design_context",
			arguments: { target: "src/cart/Cart.tsx" },
		});
		expect(result).toMatchObject({ isError: true, _meta: { errorCode: "unverified_worktree" } });
	});
});
