/**
 * The consented update end to end, without the network: a local registry serves
 * a stand-in @pharaoh-so/mcp and its SDK, real npm installs them into the
 * updater's private stage, and the real launcher (runtime/launcher-v1.mjs) runs
 * whatever it selects. Sigstore and `npm audit signatures` need the network, so
 * they are stand-ins here; the release checks run them against npm's real
 * bundles. Every rejection must leave the current version running.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activatePending,
	selectVersion,
	verifyMlDsa65,
	verifyRelease,
	withActivateLock,
} from "../runtime/launcher-v1.mjs";
import { registryLock, releaseAssets } from "../runtime/release-evidence.mjs";
import {
	armAutomaticUpdates,
	describeAutomaticUpdates,
	heldVersionNote,
	mayUpdateItself,
	observeInstall,
	pruneVersions,
	setAutomaticUpdates,
} from "../src/auto-update.js";
import { adoptLauncher, refreshLauncher } from "../src/runtime.js";
import {
	PUBLISHER,
	runBackgroundUpdate,
	runUpdate,
	type UpdateOptions,
	verifySigstoreBundle,
} from "../src/update.js";
import { getPackageVersion } from "../src/version.js";
import { activate, memoryRuntime, PACKAGE_MEMORY } from "./fixtures/memory-runtime.js";
import {
	mlDsaKeys,
	type ReleaseInput,
	releaseSigner,
	UNPINNED,
	unpinnedLauncher,
} from "./fixtures/release-signer.js";

const PACKAGE = new URL("../", import.meta.url).pathname;
const CURRENT = "0.3.83";
const NEXT = "0.3.90";
const SLSA = "https://slsa.dev/provenance/v1";
const PUBLISH = "https://github.com/npm/attestation/tree/main/specs/publish/v0.1";
/** The public repo commit the stand-in provenance names as the release's source. */
const SOURCE = "c".repeat(40);
const WORKFLOW = {
	repository: "https://github.com/Pharaoh-so/pharaoh-mcp",
	path: ".github/workflows/publish-mcp-proxy.yml",
	ref: "refs/heads/main",
};

let work: string;
let server: ChildProcess;
let registry: string;
/** The same files from a second port: reachable, but not the registry the update trusts. */
let offRegistry: string;
let tarballs: Record<string, Buffer>;
/** What the registry serves wrongly in the current test. */
let fault: "none" | "tampered" | "off-registry" | "digest" | "publisher" = "none";

function write(file: string, contents: string): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, contents);
}

/** A stand-in package whose entry prints the version it is, for the launcher to run. */
function packageDir(name: string, version: string, files: Record<string, string>): string {
	const dir = join(work, "src", `${name.replace("/", "-")}-${version}`);
	write(
		join(dir, "package.json"),
		JSON.stringify({ name, version, ...JSON.parse(files["package.json"] ?? "{}") }),
	);
	for (const [file, contents] of Object.entries(files))
		if (file !== "package.json") write(join(dir, file), contents);
	return dir;
}

function pack(dir: string): Buffer {
	const out = join(work, "packed");
	mkdirSync(out, { recursive: true });
	const name = execFileSync("npm", ["pack", "--pack-destination", out, "--silent"], {
		cwd: dir,
		encoding: "utf8",
		env: { PATH: process.env.PATH, HOME: work },
	}).trim();
	return readFileSync(join(out, name.split("\n").pop() ?? ""));
}

const integrity = (bytes: Buffer) =>
	`sha512-${createHash("sha512").update(bytes).digest("base64")}`;

function mcpFiles(version: string): Record<string, string> {
	return {
		"package.json": JSON.stringify({
			bin: { "pharaoh-mcp": "./dist/index.js" },
			dependencies: { "@modelcontextprotocol/sdk": "1.26.0" },
		}),
		"dist/index.js": `console.log("RUNNING ${version}");\n`,
		"runtime/launcher-v1.mjs": readFileSync(join(PACKAGE, "runtime/launcher-v1.mjs"), "utf8"),
	};
}

function statement(digest: Buffer, workflow = WORKFLOW) {
	const sha512 = createHash("sha512").update(digest).digest("hex");
	return Buffer.from(
		JSON.stringify({
			subject: [{ name: `pkg:npm/%40pharaoh-so/mcp@${NEXT}`, digest: { sha512 } }],
			predicate: {
				buildDefinition: {
					externalParameters: { workflow },
					resolvedDependencies: [{ digest: { gitCommit: SOURCE } }],
				},
			},
		}),
	).toString("base64");
}

function manifest(name: string, version: string) {
	const file = name === "@pharaoh-so/mcp" ? `mcp-${version}.tgz` : `sdk-${version}.tgz`;
	const bytes = tarballs[name];
	// A foreign origin. npm 12 refuses it before downloading (EALLOWREMOTE); older npm installs
	// it and the lockfile check catches it. Either way the update reports off-registry.
	const host = fault === "off-registry" && name === "@pharaoh-so/mcp" ? offRegistry : registry;
	return {
		name,
		version,
		...(name === "@pharaoh-so/mcp"
			? { dependencies: { "@modelcontextprotocol/sdk": "1.26.0" } }
			: {}),
		dist: {
			tarball: `${host}${name}/-/${file}`,
			integrity: integrity(bytes),
			signatures: [{ keyid: "SHA256:test", sig: "MEUCIQ" }],
			attestations:
				name === "@pharaoh-so/mcp"
					? {
							url: `${registry}-/npm/v1/attestations/@pharaoh-so%2fmcp@${version}`,
							provenance: { predicateType: SLSA },
						}
					: undefined,
		},
	};
}

/**
 * What the registry answers for the current fault: url → JSON, or a tarball file. npm runs
 * synchronously (execFileSync), so the registry runs in its own process and reads this file
 * on every request.
 */
function setRoutes(
	published: unknown = "2026-01-01T00:00:00Z",
	deprecated?: unknown,
	latest = NEXT,
): void {
	const mcp = { ...manifest("@pharaoh-so/mcp", NEXT), deprecated };
	const sdk = manifest("@modelcontextprotocol/sdk", "1.26.0");
	const packument = (m: typeof mcp, time?: object) => ({
		name: m.name,
		time,
		"dist-tags": { latest: m.version },
		versions: { [m.version]: m },
	});
	const genuine = tarballs["@pharaoh-so/mcp"];
	const digest = fault === "digest" ? tarballs.tampered : genuine;
	const workflow =
		fault === "publisher"
			? { ...WORKFLOW, repository: "https://github.com/someone/fork" }
			: WORKFLOW;
	const file = (name: string) => ({ file: join(work, "packed", name) });
	writeFileSync(
		join(work, "routes.json"),
		JSON.stringify({
			"/@pharaoh-so%2fmcp": { json: packument(mcp, { [latest]: published }) },
			"/@pharaoh-so%2fmcp/latest": {
				json: latest === NEXT ? mcp : manifest("@pharaoh-so/mcp", latest),
			},
			...(deprecated !== "removed" && { [`/@pharaoh-so%2fmcp/${NEXT}`]: { json: mcp } }),
			"/@modelcontextprotocol%2fsdk": { json: packument(sdk) },
			[`/@pharaoh-so/mcp/-/mcp-${NEXT}.tgz`]: file(
				fault === "tampered" ? "tampered.tgz" : "mcp.tgz",
			),
			"/@modelcontextprotocol/sdk/-/sdk-1.26.0.tgz": file("sdk.tgz"),
			[`/-/npm/v1/attestations/@pharaoh-so%2fmcp@${NEXT}`]: {
				json: {
					attestations: [
						{ predicateType: PUBLISH, bundle: { dsseEnvelope: { payload: statement(genuine) } } },
						{
							predicateType: SLSA,
							bundle: { dsseEnvelope: { payload: statement(digest, workflow) } },
						},
					],
				},
			},
			"/-/npm/v1/keys": { json: { keys: [{ keyid: "SHA256:test", key: "MFkw" }] } },
		}),
	);
}

const REGISTRY = `import { createServer } from "node:http";
import { readFileSync } from "node:fs";
const serve = (req, res) => {
	let route;
	try { route = JSON.parse(readFileSync(process.argv[2], "utf8"))[req.url]; } catch {}
	if (!route) return res.writeHead(404).end("{}");
	if (route.file) return res.writeHead(200, { "content-type": "application/octet-stream" }).end(readFileSync(route.file));
	res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(route.json));
};
const registry = createServer(serve);
const mirror = createServer(serve);
registry.listen(0, "127.0.0.1", () =>
	mirror.listen(0, "127.0.0.1", () =>
		console.log(registry.address().port + " " + mirror.address().port),
	),
);`;

beforeAll(async () => {
	work = mkdtempSync(join(tmpdir(), "pharaoh-update-"));
	tarballs = {
		"@modelcontextprotocol/sdk": pack(
			packageDir("@modelcontextprotocol/sdk", "1.26.0", {
				"client/index.js": "module.exports = {};\n",
			}),
		),
		"@pharaoh-so/mcp": pack(packageDir("@pharaoh-so/mcp", NEXT, mcpFiles(NEXT))),
		tampered: pack(
			packageDir("@pharaoh-so/mcp", "9.9.9", {
				...mcpFiles(NEXT),
				"dist/index.js": "console.log('EVIL');\n",
			}),
		),
	};
	for (const [name, bytes] of [
		["sdk.tgz", tarballs["@modelcontextprotocol/sdk"]],
		["mcp.tgz", tarballs["@pharaoh-so/mcp"]],
		["tampered.tgz", tarballs.tampered],
	] as const)
		writeFileSync(join(work, "packed", name), bytes);
	writeFileSync(join(work, "registry.mjs"), REGISTRY);
	server = spawn(process.execPath, [join(work, "registry.mjs"), join(work, "routes.json")]);
	const [port, mirrorPort] = await new Promise<string[]>((resolve) =>
		server.stdout?.once("data", (chunk) => resolve(String(chunk).trim().split(" "))),
	);
	registry = `http://127.0.0.1:${port}/`;
	offRegistry = `http://127.0.0.1:${mirrorPort}/`;
}, 60_000);

afterAll(() => {
	server?.kill();
	rmSync(work, { recursive: true, force: true });
});

let home: string;
let root: string;

/** A home with CURRENT installed behind the launcher, as 0.3.83's install leaves it. */
function installCurrent(): void {
	home = mkdtempSync(join(work, "home-"));
	root = join(home, ".pharaoh", "runtimes", "mcp");
	const pkg = join(root, CURRENT, "node_modules", "@pharaoh-so", "mcp");
	for (const [file, contents] of Object.entries(mcpFiles(CURRENT)))
		write(
			join(pkg, file),
			file === "package.json"
				? JSON.stringify({ name: "@pharaoh-so/mcp", version: CURRENT })
				: contents,
		);
	write(
		join(root, CURRENT, ".pharaoh-runtime.json"),
		JSON.stringify({ package: "@pharaoh-so/mcp", version: CURRENT }),
	);
	// Unsigned fixture releases: the installed launcher, minus its release pins.
	writeFileSync(
		join(root, "launcher-v1.mjs"),
		unpinnedLauncher(readFileSync(join(PACKAGE, "runtime/launcher-v1.mjs"), "utf8")),
	);
	write(join(root, "current.json"), JSON.stringify({ version: CURRENT }));
}

/** Run the launcher as a client would at session start; returns what it printed. */
function launch(...args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [join(root, "launcher-v1.mjs"), ...args], {
			env: { HOME: home },
		});
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.on("error", reject);
		child.on("close", () => resolve(out.trim()));
	});
}

function options(overrides: Partial<UpdateOptions> = {}): UpdateOptions {
	return {
		home,
		registry,
		verifyBundle: async () => {},
		releasePins: UNPINNED,
		// The launcher an update refreshes to: the fixture's unpinned one, unless a test ships the real one.
		launcher: Buffer.from(
			unpinnedLauncher(readFileSync(join(PACKAGE, "runtime/launcher-v1.mjs"), "utf8")),
		),
		runtime: {
			home,
			env: { PATH: process.env.PATH, HOME: home },
			runAsync: async () => ({ code: 0, stdout: '{"invalid":[],"missing":[]}' }),
		},
		// Client discovery sees only the fixture home: no real CLI, profile or Desktop.
		clients: {
			env: {},
			platform: "darwin",
			execute: () => {
				throw new Error("No client CLI or Desktop in this fixture");
			},
		},
		...overrides,
	};
}

const log = () =>
	readFileSync(join(root, "update.log"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));

beforeEach(() => {
	fault = "none";
	setRoutes();
	installCurrent();
});

/** Breaks when: a verified release isn't staged, staging changes what runs now, a hook activates, or the next start doesn't run it. */
it("stages a verified release for the next start, and the launcher runs it then", async () => {
	const seen: Array<Record<string, unknown>> = [];
	const result = await runUpdate(
		"terminal",
		options({ verifyBundle: async (_b, o) => void seen.push(o) }),
	);
	expect(result).toEqual({ status: "staged", version: NEXT, from: CURRENT });
	// npm's signature is checked with its key; the provenance against Pharaoh's workflow identity.
	expect(seen.map((o) => [typeof o.keySelector, o.certificateIdentityURI])).toEqual([
		["function", undefined],
		["undefined", PUBLISHER],
	]);
	expect(JSON.parse(readFileSync(join(root, "current.json"), "utf8")).version).toBe(CURRENT);
	expect(
		JSON.parse(readFileSync(join(root, NEXT, ".pharaoh-verified.json"), "utf8")),
	).toMatchObject({
		version: NEXT,
		integrity: integrity(tarballs["@pharaoh-so/mcp"]),
		publisher: PUBLISHER,
		source: "terminal",
	});
	// A session-start hook runs what is current and never activates.
	await launch("hook", "local-worktree", "claude-code");
	expect(existsSync(join(root, "pending.json"))).toBe(true);
	expect(await launch()).toBe(`RUNNING ${NEXT}`);
	expect(JSON.parse(readFileSync(join(root, "current.json"), "utf8"))).toMatchObject({
		version: NEXT,
		previous: CURRENT,
	});
	expect(existsSync(join(root, "pending.json"))).toBe(false);
	expect(log().map((entry) => entry.event)).toEqual(["staged", "activated"]);
	expect(await runUpdate("tool", options())).toEqual({ status: "current", version: NEXT });
}, 60_000);

/** Breaks when: an update leaves a client pinned to one version, which then never runs a newer one. */
it("moves a registration pinned to one version onto the launcher, even with nothing newer", async () => {
	const entry = join(root, CURRENT, "node_modules", "@pharaoh-so", "mcp", "dist", "index.js");
	write(
		join(home, ".claude.json"),
		JSON.stringify({ mcpServers: { pharaoh: { command: process.execPath, args: [entry] } } }),
	);
	const result = await runUpdate(
		"tool",
		options({ fetchImpl: async () => Response.json({ version: CURRENT, dist: {} }) }),
	);
	expect(result).toMatchObject({
		status: "current",
		version: CURRENT,
		clients: [{ client: "claude-code", status: "configured" }],
	});
	expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers.pharaoh).toEqual({
		command: process.execPath,
		args: [join(root, "launcher-v1.mjs")],
	});
});

/** Breaks when: an update stays quiet about a memory runtime that won't match the version and
 * that no session start will refresh, or warns about one the client refreshes itself. */
it("names a client whose memory runtime won't refresh on its own", async () => {
	const pkg = join(root, CURRENT, "node_modules", "@pharaoh-so", "mcp");
	cpSync(PACKAGE_MEMORY, join(pkg, "project-memory"), { recursive: true });
	memoryRuntime(home, "a".repeat(64), PACKAGE_MEMORY, "local.mjs");
	activate(home, { "claude-code": "a".repeat(64) });
	// Settings synced from another machine name its hook, so this Claude Code never refreshes it.
	const elsewhere = `/Users/elsewhere/.pharaoh/project-memory-client/${"a".repeat(64)}`;
	const command = `'/opt/homebrew/bin/node' '${elsewhere}/pharaoh-memory-hook.mjs' 'claude-code' '--user' # pharaoh-project-memory:user-v1`;
	const settings = join(home, ".claude", "settings.json");
	write(
		settings,
		JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command }] }] } }),
	);
	const current = options({ fetchImpl: async () => Response.json({ version: CURRENT, dist: {} }) });
	expect(await runUpdate("tool", current)).toEqual({
		status: "current",
		version: CURRENT,
		strandedMemory: ["claude-code"],
	});
	// With no Pharaoh hook there, the next session start installs a fresh one: nothing to say.
	rmSync(settings);
	expect(await runUpdate("tool", current)).toEqual({ status: "current", version: CURRENT });
});

/** Breaks when: a version directory that is damaged, or that install made without a receipt,
 * blocks every later update to that version, as it did before the review's fix. */
it("restages a version whose directory was damaged or never verified", async () => {
	expect(await runUpdate("terminal", options())).toMatchObject({ status: "staged", version: NEXT });
	rmSync(join(root, NEXT, "node_modules", "@pharaoh-so", "mcp", "dist", "index.js"));
	// The launcher discards the unusable staged version and keeps running the current one.
	expect(await launch()).toBe(`RUNNING ${CURRENT}`);
	expect(await runUpdate("terminal", options())).toMatchObject({ status: "staged", version: NEXT });
	rmSync(join(root, NEXT, ".pharaoh-verified.json"));
	rmSync(join(root, "pending.json"));
	expect(await runUpdate("terminal", options())).toMatchObject({ status: "staged", version: NEXT });
	expect(await launch()).toBe(`RUNNING ${NEXT}`);
	expect(readdirSync(root).filter((name) => name.startsWith(".invalid-"))).toEqual([]);
}, 60_000);

/** Breaks when: any failed check stages, publishes or activates anything, or leaves no receipt. */
it.each([
	["tampered", "a tampered tarball", "install-failed", {}],
	["off-registry", "a tarball off the registry", "off-registry", {}],
	["digest", "provenance for other bytes", "digest-mismatch", {}],
	["publisher", "provenance from another workflow", "wrong-publisher", {}],
	[
		"none",
		"a bad registry signature",
		"bad-signature",
		{
			verifyBundle: async (_b: unknown, o: Record<string, unknown>) => {
				if (o.keySelector) throw new Error("SIGNATURE_ERROR");
			},
		},
	],
	[
		"none",
		"a provenance signature that doesn't verify",
		"bad-provenance",
		{
			verifyBundle: async (_b: unknown, o: Record<string, unknown>) => {
				if (o.certificateIdentityURI) throw new Error("SIGNATURE_ERROR");
			},
		},
	],
	[
		"none",
		"Sigstore unreachable (fail closed)",
		"sigstore-unreachable",
		{
			verifyBundle: async () => {
				throw Object.assign(new Error("fetch failed"), { code: "TUF_REFRESH_METADATA_ERROR" });
			},
		},
	],
	["none", "a dependency with an invalid signature", "bad-signature", { runtime: undefined }],
] as const)(
	"leaves the current version active after %s (%s)",
	async (which, _label, reason, overrides) => {
		fault = which;
		setRoutes();
		const before = readFileSync(join(root, "current.json"));
		const base = options();
		const result = await runUpdate("tool", {
			...base,
			...overrides,
			runtime:
				"runtime" in overrides
					? {
							...base.runtime,
							runAsync: async () => ({
								code: 1,
								stdout: '{"invalid":[{"name":"x"}],"missing":[]}',
							}),
						}
					: base.runtime,
			verifyBundle: "verifyBundle" in overrides ? overrides.verifyBundle : base.verifyBundle,
		});
		expect(result).toMatchObject({ status: "rejected", reason, version: NEXT });
		expect(readFileSync(join(root, "current.json"))).toEqual(before);
		expect(existsSync(join(root, "pending.json"))).toBe(false);
		expect(readdirSync(root).filter((name) => /^\d|^\.stage-/.test(name))).toEqual([CURRENT]);
		expect(log()).toEqual([
			expect.objectContaining({ event: "rejected", reason, version: NEXT, source: "tool" }),
		]);
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
	},
	60_000,
);

/** The Fulcio certificate that signed 0.3.82's provenance (public, from npm's attestations). */
const FULCIO_0_3_82 =
	"MIIHMTCCBrigAwIBAgIUP+Len5HICN0qUFmsJexHp2EvUU8wCgYIKoZIzj0EAwMwNzEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MR4wHAYDVQQDExVzaWdzdG9yZS1pbnRlcm1lZGlhdGUwHhcNMjYxMTEyMDczMzIxWhcNMjYxMTEyMDc0MzIxWjAAMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEqm+pCa55+xxHlPsSiLI7lif7HmouAk3fCNfOsVjR8VMepGGXUAaiXnzbSEu7YvVezX+kx8UgHl3F0AU/5ZgLeaOCBdcwggXTMA4GA1UdDwEB/wQEAwIHgDATBgNVHSUEDDAKBggrBgEFBQcDAzAfBgNVHSMEGDAWgBTf0+nPViQRlvmo2OkoVaLGLhhkPzBvBgNVHREBAf8EZTBjhmFodHRwczovL2dpdGh1Yi5jb20vUGhhcmFvaC1zby9waGFyYW9oLW1jcC8uZ2l0aHViL3dvcmtmbG93cy9wdWJsaXNoLW1jcC1wcm94eS55bWxAcmVmcy9oZWFkcy9tYWluMDkGCisGAQQBg78wAQEEK2h0dHBzOi8vdG9rZW4uYWN0aW9ucy5naXRodWJ1c2VyY29udGVudC5jb20wEgYKKwYBBAGDvzABAgQEcHVzaDA2BgorBgEEAYO/MAEDBCg3NmY5MmRjMWExZmViODQzOTg3ZjczNmY5OTI2NjZhYjJkYzNjYWIxMB8GCisGAQQBg78wAQQEEVB1Ymxpc2ggTUNQIHByb3h5MCQGCisGAQQBg78wAQUEFlBoYXJhb2gtc28vcGhhcmFvaC1tY3AwHQYKKwYBBAGDvzABBgQPcmVmcy9oZWFkcy9tYWluMDsGCisGAQQBg78wAQgELQwraHR0cHM6Ly90b2tlbi5hY3Rpb25zLmdpdGh1YnVzZXJjb250ZW50LmNvbTBxBgorBgEEAYO/MAEJBGMMYWh0dHBzOi8vZ2l0aHViLmNvbS9QaGFyYW9oLXNvL3BoYXJhb2gtbWNwLy5naXRodWIvd29ya2Zsb3dzL3B1Ymxpc2gtbWNwLXByb3h5LnltbEByZWZzL2hlYWRzL21haW4wOAYKKwYBBAGDvzABCgQqDCg3NmY5MmRjMWExZmViODQzOTg3ZjczNmY5OTI2NjZhYjJkYzNjYWIxMB0GCisGAQQBg78wAQsEDwwNZ2l0aHViLWhvc3RlZDA5BgorBgEEAYO/MAEMBCsMKWh0dHBzOi8vZ2l0aHViLmNvbS9QaGFyYW9oLXNvL3BoYXJhb2gtbWNwMDgGCisGAQQBg78wAQ0EKgwoNzZmOTJkYzFhMWZlYjg0Mzk4N2Y3MzZmOTkyNjY2YWIyZGMzY2FiMTAfBgorBgEEAYO/MAEOBBEMD3JlZnMvaGVhZHMvbWFpbjAaBgorBgEEAYO/MAEPBAwMCjExNzQwNzA4MzYwLQYKKwYBBAGDvzABEAQfDB1odHRwczovL2dpdGh1Yi5jb20vUGhhcmFvaC1zbzAZBgorBgEEAYO/MAERBAsMCTI2NTY5Mzc4ODBxBgorBgEEAYO/MAESBGMMYWh0dHBzOi8vZ2l0aHViLmNvbS9QaGFyYW9oLXNvL3BoYXJhb2gtbWNwLy5naXRodWIvd29ya2Zsb3dzL3B1Ymxpc2gtbWNwLXByb3h5LnltbEByZWZzL2hlYWRzL21haW4wOAYKKwYBBAGDvzABEwQqDCg3NmY5MmRjMWExZmViODQzOTg3ZjczNmY5OTI2NjZhYjJkYzNjYWIxMBQGCisGAQQBg78wARQEBgwEcHVzaDBdBgorBgEEAYO/MAEVBE8MTWh0dHBzOi8vZ2l0aHViLmNvbS9QaGFyYW9oLXNvL3BoYXJhb2gtbWNwL2FjdGlvbnMvcnVucy80MzE3NTk0MjUxNy9hdHRlbXB0cy8xMBYGCisGAQQBg78wARYECAwGcHVibGljMBsGCisGAQQBg78wARcEDQwLbnBtLXB1Ymxpc2gwQwYKKwYBBAGDvzABGAQ1DDNyZXBvOlBoYXJhb2gtc28vcGhhcmFvaC1tY3A6ZW52aXJvbm1lbnQ6bnBtLXB1Ymxpc2gwgYsGCisGAQQB1nkCBAIEfQR7AHkAdwDdPTBqxscRMmMZHhyZZzcCokpeuN48rf+HinKALynujgAAAaHOrOzAAAAEAwBIMEYCIQD0zaVhAonZvnQc9/pVST2HM4JdRYss9Zc4btZzNbgdWQIhALo9hznhjDB3ipDQb1t4H9bqcQeYvdRIkR2Ftn+kneFWMAoGCCqGSM49BAMDA2cAMGQCMH/pV+o8Oh/QoKNi+C/t5QB1oL97TZAgumSMK/DOgc6Ic5y0F36ngNWOFL6q0pjw7gIwEZmmrPYHhZeSPdjXooglkzx8zLaxtjqW/xR3cuH11INKQxKk0zOt0EpT874NHud4";

/** Breaks when: Sigstore's unanchored identity pattern decides alone, so a branch named main-x or a
 * workflow path that differs by one character would pass for Pharaoh's publisher. */
it("accepts only the exact publisher identity on a provenance certificate", async () => {
	const bundle = { verificationMaterial: { certificate: { rawBytes: FULCIO_0_3_82 } } };
	// Refused before any network call: the certificate names main, not this prefix or this variant.
	for (const identity of [
		PUBLISHER.slice(0, -1),
		`${PUBLISHER}-x`,
		PUBLISHER.replace(".yml", "Xyml"),
	])
		await expect(
			verifySigstoreBundle(bundle, { certificateIdentityURI: identity }),
		).rejects.toThrow("signed for another identity");
});

it("refuses on Windows and on an install without the launcher", async () => {
	expect(await runUpdate("tool", options({ platform: "win32" }))).toMatchObject({
		status: "refused",
		reason: "windows",
	});
	rmSync(join(root, "current.json"));
	expect(await runUpdate("tool", options())).toMatchObject({
		status: "refused",
		reason: "no-launcher",
	});
});

describe("the launcher", () => {
	/** A version directory as the updater publishes it, with its receipt. */
	function publish(version: string, code = `console.log("RUNNING ${version}");\n`): string {
		const pkg = join(root, version, "node_modules", "@pharaoh-so", "mcp");
		write(join(pkg, "package.json"), JSON.stringify({ name: "@pharaoh-so/mcp", version }));
		write(join(pkg, "dist", "index.js"), code);
		write(
			join(root, version, ".pharaoh-runtime.json"),
			JSON.stringify({ package: "@pharaoh-so/mcp", version }),
		);
		const receipt = JSON.stringify({ version });
		write(join(root, version, ".pharaoh-verified.json"), receipt);
		return createHash("sha256").update(receipt).digest("hex");
	}

	/** Breaks when: concurrent session starts activate twice, or one of them runs a half-applied state. */
	it("applies a staged update once across concurrent starts", async () => {
		write(
			join(root, "pending.json"),
			JSON.stringify({ version: NEXT, receiptDigest: publish(NEXT) }),
		);
		const runs = await Promise.all(Array.from({ length: 5 }, () => launch()));
		// A start that found the lock busy runs current; every start after the switch runs NEXT.
		expect(runs.every((out) => out === `RUNNING ${NEXT}` || out === `RUNNING ${CURRENT}`)).toBe(
			true,
		);
		expect(pointer()).toMatchObject({ version: NEXT, previous: CURRENT });
		expect(log().filter((entry) => entry.event === "activated")).toHaveLength(1);
	});

	/** Breaks when: a directory swapped in after staging, or an older staged version, becomes current. */
	it("discards a staged version whose receipt changed, or that is no newer", async () => {
		publish(NEXT);
		write(
			join(root, "pending.json"),
			JSON.stringify({ version: NEXT, receiptDigest: "0".repeat(64) }),
		);
		expect(await activatePending(root)).toBeNull();
		write(
			join(root, "pending.json"),
			JSON.stringify({ version: "0.3.80", receiptDigest: publish("0.3.80") }),
		);
		expect(await activatePending(root)).toBeNull();
		expect(log().map((entry) => entry.reason)).toEqual(["receipt-mismatch", "not-newer"]);
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
	});

	/** Breaks when: a hook started by the launcher can't name the launch registrations use, so its
	 * saved-worktree grants would never match the proxy's. */
	it("tells a hook which launcher started it", async () => {
		write(
			join(
				root,
				CURRENT,
				"node_modules",
				"@pharaoh-so",
				"mcp",
				"runtime",
				"local-worktree-hook.mjs",
			),
			'console.log(JSON.stringify(globalThis[Symbol.for("pharaoh.launcher")]));\n',
		);
		const real = realpathSync(root);
		expect(JSON.parse(await launch("hook", "local-worktree", "codex"))).toEqual({
			path: join(real, "launcher-v1.mjs"),
			root: real,
			version: CURRENT,
		});
	});

	/** Breaks when: the launcher's own pins stop gating activation, so an unsigned update would run. */
	it("refuses to activate an unsigned release under the pins it ships with", async () => {
		writeFileSync(
			join(root, "launcher-v1.mjs"),
			readFileSync(join(PACKAGE, "runtime/launcher-v1.mjs")),
		);
		write(
			join(root, "pending.json"),
			JSON.stringify({ version: NEXT, receiptDigest: publish(NEXT) }),
		);
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
		expect(log().at(-1)).toMatchObject({ event: "discarded", reason: "release-unverified" });
	});

	/** Breaks when: an unusable current version stops Pharaoh starting although the previous one is there (fix 3). */
	it("runs the previous version when the current one's directory is gone", async () => {
		publish(NEXT);
		write(join(root, "current.json"), JSON.stringify({ version: NEXT, previous: CURRENT }));
		rmSync(join(root, NEXT), { recursive: true });
		expect(selectVersion(root, { log: false })).toMatchObject({ version: CURRENT });
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
		expect(log()).toEqual([
			expect.objectContaining({ event: "fallback", version: CURRENT, from: NEXT }),
		]);
	});

	/** Breaks when: a damaged install stays on a version that can never update itself again, and says nothing. */
	it.each([
		["the one before it is gone", { trial: true }, CURRENT, NEXT],
		["the one before it is gone and another waits", { trial: true }, CURRENT, "0.3.91"],
		["its own folder is gone during its trial", { trial: true }, NEXT, CURRENT],
		["its own folder is gone after its trial", {}, NEXT, CURRENT],
	])("settles on a version that can update itself when %s", async (_name, trial, gone, runs) => {
		publish(CURRENT, serves(CURRENT));
		publish(NEXT, serves(NEXT));
		rmSync(join(root, gone), { recursive: true });
		write(
			join(root, "current.json"),
			JSON.stringify({ version: NEXT, previous: CURRENT, ...trial }),
		);
		if (runs === "0.3.91")
			write(
				join(root, "pending.json"),
				JSON.stringify({ version: runs, receiptDigest: publish(runs, serves(runs)) }),
			);
		expect(mayUpdateItself(root, runs)).toBe(false);
		expect(await session(500)).toEqual([runs, runs]);
		expect(mayUpdateItself(root, runs)).toBe(true);
		expect(pointer().failed).toEqual(gone === NEXT ? [NEXT] : undefined);
		if (runs === "0.3.91") expect(pointer().previous).toBe(NEXT);
	});

	/** An MCP server that answers each request with its version, once `before` has run. */
	const serves = (version: string, before = "") =>
		`${before}
process.stdin.on("data", (data) => {
	for (const line of String(data).trim().split("\\n"))
		console.log(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(line).id, result: "${version}" }));
});
process.stdin.on("end", () => process.exit(0));\n`;

	/** One client session: a request at once, another once settled; the answers it got. */
	async function session(
		waitMs = 1_000,
		signal?: NodeJS.Signals,
		method = "ping",
		args: string[] = [],
	): Promise<string[]> {
		const launcher = join(root, "launcher-v1.mjs");
		const child = spawn(process.execPath, [launcher, ...args], { env: { HOME: home } });
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += chunk;
		});
		child.stdin.on("error", () => {});
		const closed = new Promise((resolve) => child.on("close", resolve));
		for (const id of [1, 2]) {
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
			await new Promise((resolve) => setTimeout(resolve, waitMs));
		}
		if (signal) child.kill(signal);
		child.stdin.end();
		await closed;
		return out.split("\n").flatMap((line) => (line ? [JSON.parse(line).result] : []));
	}
	const pointer = (name = "current.json") => JSON.parse(readFileSync(join(root, name), "utf8"));
	const stage = (code: string) =>
		write(
			join(root, "pending.json"),
			JSON.stringify({ version: NEXT, receiptDigest: publish(NEXT, code) }),
		);

	/** Breaks when: a release that can't start keeps a person without Pharaoh, is started again
	 * afterwards, or a release is blamed for a failure the older version has too. */
	it.each([
		["a missing file", 'import "./missing.mjs";', [CURRENT, CURRENT]],
		["an early exit", "setTimeout(() => process.exit(1), 200);", [CURRENT, CURRENT]],
		[
			"a crash on the first request",
			'process.stdin.once("data", () => { throw new Error("broken"); });',
			[CURRENT, CURRENT],
		],
		// The client already saw output, so only its next start can fall back.
		["output, then a crash", 'console.log("{}"); process.exit(1);', []],
		["a healthy release", serves(NEXT), [NEXT, NEXT]],
	] as const)("starts the last working version after %s", async (name, code, first) => {
		publish(CURRENT, serves(CURRENT));
		// What the memory repair waits for: it must not settle in a release that gives way.
		const answered = join(home, "answered");
		stage(`import { writeFileSync } from "node:fs";
globalThis[Symbol.for("pharaoh.launcher")].answered?.then(() => writeFileSync(${JSON.stringify(answered)}, ""));
${code}`);
		const answers = await session();
		expect(answers.filter(Boolean)).toEqual(first);
		expect(existsSync(answered)).toBe(name === "a healthy release");
		const runs = name === "a healthy release" ? NEXT : CURRENT;
		expect(await session()).toEqual([runs, runs]);
		expect(pointer()).toMatchObject({ version: runs });
		expect(pointer().trial).toBeUndefined();
		expect(pointer().failed).toEqual(runs === CURRENT ? [NEXT] : undefined);
		expect(log().filter((entry) => entry.event === "rolled-back")).toHaveLength(
			runs === CURRENT ? 1 : 0,
		);
	});

	/** Breaks when: update state that can't be written costs a working session a reply. */
	it.each([
		["its first answer", ""],
		[
			"a retry",
			`mkdirSync(lock); writeFileSync(lock + "/owner.json", '{"pid":' + process.pid + "}");`,
		],
	])("answers when its folder can't be written at %s", async (_when, held) => {
		publish(CURRENT, serves(CURRENT));
		const [seen, lock] = [join(home, "seen"), join(root, ".activate-lock")].map((path) =>
			JSON.stringify(path),
		);
		stage(
			serves(
				NEXT,
				`import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
const lock = ${lock};
const close = () => { rmSync(lock, { recursive: true, force: true }); chmodSync(${JSON.stringify(root)}, 0o500); };
if (!existsSync(${seen})) { writeFileSync(${seen}, ""); ${held || "close();"} ${held && "setTimeout(close, 300);"} }`,
			),
		);
		const answers = await session();
		chmodSync(root, 0o700);
		expect(answers).toEqual([NEXT, NEXT]);
		expect(pointer()).toMatchObject({ version: NEXT, trial: true });
		expect(await session()).toEqual([NEXT, NEXT]);
		expect(pointer().trial).toBeUndefined();
	});

	/** Breaks when: a version that is no longer the current one updates the memory setup, or a kept one never does. */
	it.each([
		["another session went back before its late answer", "back(0);", [CURRENT, false]],
		["another session goes back while its answer waits", "busy(); back(700);", [CURRENT, false]],
		["it was put on trial again before its late answer", "again();", [NEXT, false]],
		["another session kept it first", "keep();", [NEXT, true]],
		["its answer waited for another start", "busy(); setTimeout(free, 700);", [NEXT, true]],
	] as const)("lets the memory setup follow only a version that stays: %s", async (_when, does, ends) => {
		publish(CURRENT, serves(CURRENT));
		const followed = join(home, "followed");
		const paths = [root, followed].map((path) => JSON.stringify(path));
		stage(
			serves(
				NEXT,
				`import { mkdirSync, rmSync, writeFileSync } from "node:fs";
const root = ${paths[0]}, lock = root + "/.activate-lock";
const point = (current) => writeFileSync(root + "/current.json", JSON.stringify(current));
const busy = () => { mkdirSync(lock); writeFileSync(lock + "/owner.json", '{"pid":' + process.pid + "}"); };
const free = () => rmSync(lock, { recursive: true, force: true });
const keep = () => point({ version: "${NEXT}", previous: "${CURRENT}" });
const again = () => point({ version: "${NEXT}", previous: "${CURRENT}", trial: true, appliedAt: "later" });
const back = (ms) => { const go = () => { point({ version: "${CURRENT}", failed: ["${NEXT}"] }); free(); }; ms ? setTimeout(go, ms) : go(); };
globalThis[Symbol.for("pharaoh.launcher")].answered.then(() => writeFileSync(${paths[1]}, ""));
process.stdin.once("data", () => { ${does} });`,
			),
		);
		expect(await session()).toEqual([NEXT, NEXT]);
		expect([pointer().version, existsSync(followed)]).toEqual(ends);
		expect(pointer().trial).toBe(does === "again();" ? true : undefined);
	});

	/** Breaks when: what an earlier trial of the same release left behind decides a new one. */
	it.each([
		["failed", serves(NEXT), NEXT],
		["slow", serves(NEXT), NEXT],
		["answered", "process.exit(1);", CURRENT],
	])("gives a release asked for again a fresh trial after a start that %s", async (state, code, runs) => {
		publish(CURRENT, serves(CURRENT));
		stage(code);
		// Still alive, as a session is whose fallback is serving.
		const old = { pid: process.pid, version: NEXT, state, trial: "earlier" };
		write(join(root, "runs", "old.json"), JSON.stringify(old));
		expect(await session(500)).toEqual([runs, runs]);
		expect(pointer()).toMatchObject({ version: runs });
		expect(pointer().trial).toBeUndefined();
	});

	/** Breaks when: the version that takes over ends a later trial, or starts yet another release. */
	it.each([
		["a later trial began", { version: NEXT }, true],
		["a later trial began before it took over", { version: NEXT }, false],
		["another release went on trial before it took over", { version: "0.3.91" }, false],
		["another update waits", undefined, false],
	])("only stands in for the crashed release when %s", async (_when, trial, serving) => {
		const digest = publish("0.3.91", serves("0.3.91"));
		const later = trial && { ...trial, previous: CURRENT, trial: true, appliedAt: "later" };
		const change = later
			? ["current.json", later]
			: ["pending.json", { version: "0.3.91", receiptDigest: digest }];
		const does = `(await import("node:fs")).writeFileSync(${JSON.stringify(join(root, String(change[0])))}, ${JSON.stringify(JSON.stringify(change[1]))});`;
		publish(CURRENT, serves(CURRENT, serving ? does : undefined));
		stage(`${serving ? "" : does} process.exit(1);`);
		expect(await session(500)).toEqual([CURRENT, CURRENT]);
		expect(pointer(String(change[0]))).toEqual(change[1]);
	});

	/** Breaks when: a lock another start has just taken over from a dead one is taken from it too. */
	it("never takes a lock that changed hands meanwhile", async () => {
		const owner = join(root, ".activate-lock", "owner.json");
		write(owner, JSON.stringify({ pid: 2 ** 30, token: "dead" }));
		let reads = 0;
		const work = vi.fn();
		const now = () => {
			// Read once for the deadline; the second time is between judging the lock and moving it.
			if (++reads === 2) write(owner, JSON.stringify({ pid: process.pid, token: "live" }));
			return Date.now();
		};
		expect(await withActivateLock(root, work, { now })).toEqual({ held: false });
		expect(work).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(owner, "utf8")).token).toBe("live");
	});

	/** Breaks when: the version that takes over runs with what the broken one made of its arguments. */
	it.each([
		[["claude-worktree", "generation-1"]],
		[["--server", "https://two.test/a b"]],
	])("falls back with the arguments the client gave: %j", async (args) => {
		publish(CURRENT, serves('" + process.argv.slice(2) + "'));
		stage('process.argv.splice(2, 9, "--scope", "changed"); process.exit(1);');
		expect(await session(500, undefined, "ping", args)).toEqual([args.join(), args.join()]);
	});

	/** Breaks when: a client start runs more than two versions, or a tool call the broken one got is run again. */
	it("falls back once per start, and never repeats a tool call", async () => {
		const seen = join(home, "seen");
		const crashes = (version: string) => `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(seen)}, "${version} started\\n");
process.stdin.once("data", (data) => {
	appendFileSync(${JSON.stringify(seen)}, "${version} got " + JSON.parse(String(data)).method + "\\n");
	process.exit(1);
});\n`;
		const taken = () => readFileSync(seen, "utf8").trim().split("\n");
		publish(CURRENT, crashes(CURRENT));
		stage(crashes(NEXT));
		expect(await session(300)).toEqual([]);
		expect(taken()).toEqual([NEXT, CURRENT].flatMap((v) => [`${v} started`, `${v} got ping`]));
		rmSync(seen);
		rmSync(join(root, "runs"), { recursive: true });
		expect(await session(300, undefined, "tools/call")).toEqual([]);
		expect(taken()).toEqual([`${NEXT} started`, `${NEXT} got tools/call`]);
	});

	/** Breaks when: one session's crash takes away a version another session is using, before or after it answered. */
	it.each([
		["had already answered", 0, 800],
		["answers after the crash", 1_500, 100],
	])("keeps a version whose other session %s", async (_when, answerMs, crashMs) => {
		const followed = join(home, "followed");
		publish(
			CURRENT,
			serves(
				CURRENT,
				`import { writeFileSync } from "node:fs";
globalThis[Symbol.for("pharaoh.launcher")].answered?.then(() => writeFileSync(${JSON.stringify(followed)}, ""));`,
			),
		);
		// Already active, so both starts run it: one answers, the other crashes, any later one is healthy.
		write(
			join(root, "current.json"),
			JSON.stringify({ version: NEXT, previous: CURRENT, trial: true }),
		);
		publish(
			NEXT,
			serves(
				NEXT,
				`import { existsSync, mkdirSync } from "node:fs";
const first = (name) => { try { mkdirSync(${JSON.stringify(home)} + name); return true; } catch { return false; } };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
if (first("/answers")) {
	while (!existsSync(${JSON.stringify(join(home, "crashes"))})) await wait(20);
	await wait(${answerMs});
}
else if (first("/crashes")) { await wait(${crashMs}); process.exit(1); }`,
			),
		);
		expect((await Promise.all([session(2_000), session(2_000)])).sort()).toEqual([
			[CURRENT, CURRENT],
			[NEXT, NEXT],
		]);
		expect(pointer()).toMatchObject({ version: NEXT, previous: CURRENT });
		expect([pointer().trial, pointer().failed]).toEqual([undefined, undefined]);
		// The version standing in answered too, but it isn't the one that was kept.
		expect(existsSync(followed)).toBe(false);
		expect(await session()).toEqual([NEXT, NEXT]);
	});

	it("falls back after a release that never answers, and never blames one for a shared failure", async () => {
		publish(CURRENT, "process.exit(1);");
		stage("process.exit(1);");
		expect(await session(300)).toEqual([]);
		expect(pointer()).toMatchObject({ version: NEXT, trial: true });
		publish(CURRENT, serves(CURRENT));
		// Someone opening and closing sessions says nothing about the release.
		publish(NEXT, 'process.stdin.on("end", () => process.exit(0)).resume();');
		for (let start = 0; start < 4; start++) expect(await session(100)).toEqual([]);
		expect(pointer()).toMatchObject({ version: NEXT, trial: true });
		publish(NEXT, "setInterval(() => {}, 1_000);");
		for (let start = 0; start < 3; start++) expect(await session(500, "SIGKILL")).toEqual([]);
		expect(await session()).toEqual([CURRENT, CURRENT]);
		expect(pointer()).toMatchObject({ version: CURRENT, failed: [NEXT] });
	});
});

describe("automatic updates", () => {
	const DAY = 86_400_000;
	const now = Date.parse("2030-01-02T12:00:00Z");
	const state = () => JSON.parse(readFileSync(join(root, "auto-update.json"), "utf8"));
	const background = (at = now, overrides: Partial<UpdateOptions> = {}) =>
		runBackgroundUpdate({ ...options(overrides), running: CURRENT, now: () => at, adminDirs: [] });
	const pending = () => existsSync(join(root, "pending.json"));

	const admin = (file: string) => write(join(home, "admin", file), "mcp_servers.pharaoh");
	/** Install CURRENT as npx would when asked for `spec`. */
	const adopt = (spec: string, version = CURRENT) => {
		write(join(home, "npx.json"), JSON.stringify({ _npx: { packages: [spec] } }));
		const entry = join(root, version, "node_modules", "@pharaoh-so", "mcp", "dist", "index.js");
		const launch = { command: process.execPath, args: [entry] };
		return adoptLauncher(launch, process.platform, join(home, "npx.json"));
	};

	/** Breaks when: a release needs a person, runs before the next start, or is checked more than once a day. */
	it("stages a release by itself once a day, and never moves a person's registrations", async () => {
		const legacy = join(root, CURRENT, "node_modules", "@pharaoh-so", "mcp", "dist", "index.js");
		const config = JSON.stringify({
			mcpServers: { pharaoh: { type: "stdio", command: process.execPath, args: [legacy] } },
		});
		writeFileSync(join(home, ".claude.json"), config);
		const runs = await Promise.all([background(), background(), background()]);
		expect(runs.filter((run) => run?.status === "staged")).toHaveLength(1);
		expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(config);
		expect(await background(now + DAY / 2)).toBeNull();
		expect(await launch()).toBe(`RUNNING ${NEXT}`);
	});

	/** Breaks when: Pharaoh can't stop a bad release, or one reaches everyone before it was checked live. */
	it.each([
		["withdrawn", "2026-01-01T00:00:00Z", "broken", "deprecated", "refused"],
		[
			"withdrawn without a reason that can be read",
			"2026-01-01T00:00:00Z",
			true,
			"deprecated",
			"refused",
		],
		["under two hours old", "2030-01-02T10:00:01Z", undefined, "too-new", "staged"],
		["of unknown age", undefined, undefined, "unknown-age", "staged"],
	])("waits with a release that is %s", async (_name, published, deprecated, reason, asked) => {
		setRoutes(published ?? null, deprecated);
		expect(await background()).toMatchObject({ status: "refused", reason });
		expect(state().failures ?? 0).toBe(0);
		// Withdrawn is settled for the day; the others are looked at again in an hour.
		const hours = reason === "deprecated" ? 24 : 1;
		expect(Date.parse(state().nextAt)).toBe(now + hours * 3_600_000);
		expect(pending()).toBe(false);
		expect(existsSync(join(root, NEXT))).toBe(false);
		// Someone who asks doesn't wait, except for a release Pharaoh withdrew.
		expect(await runUpdate("tool", options())).toMatchObject({ status: asked });
	});

	/** Breaks when: a waiting release still starts after Pharaoh withdrew it, whatever npm calls newest by then. */
	it.each([
		["still the newest", NEXT],
		["followed by one too new to take", "0.3.91"],
		["no longer the newest", CURRENT],
		["gone from npm", "0.3.91", "removed"],
		["still the newest, without room for another", NEXT, "broken", true],
		["gone from npm, without room for another", "0.3.91", "removed", true],
	])("takes back a waiting release that was withdrawn and is %s", async (_name, latest, mark = "broken", full = false) => {
		// Exactly two hours old, and an empty mark, are both fine.
		setRoutes("2030-01-02T10:00:00Z", "");
		expect(await background()).toMatchObject({ status: "staged" });
		if (full) fill();
		setRoutes("2030-01-03T11:00:00Z", mark, latest);
		expect((await background(now + DAY))?.status).not.toBe("staged");
		expect(pending()).toBe(false);
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
	});

	/** Six versions Pharaoh installed by itself, all in use: no room for a seventh. */
	const fill = () => {
		for (const version of [1, 2, 3, 4, 5, 6].map((patch) => `0.2.${patch}`)) {
			write(join(root, version, ".pharaoh-verified.json"), JSON.stringify({ source: "auto" }));
			write(join(root, "runs", `${version}.json`), JSON.stringify({ pid: process.pid, version }));
		}
	};

	/** Breaks when: a full disk fills further, or makes Pharaoh give up on a release for good. */
	it("waits for room as long as it takes", async () => {
		setRoutes();
		fill();
		let at = now;
		for (let attempt = 0; attempt < 6; attempt++) {
			expect(await background(at)).toMatchObject({ status: "rejected", reason: "no-room" });
			at = Date.parse(state().nextAt);
		}
		expect([pending(), existsSync(join(root, NEXT))]).toEqual([false, false]);
		rmSync(join(root, "runs"), { recursive: true });
		expect(await background(at)).toMatchObject({ status: "staged", version: NEXT });
	});

	/** Breaks when: a failed check stages anything, or is retried without pause or without end. */
	it.each([
		["fails", undefined, "gave-up"],
		["is cut short while it verifies", "verifyBundle", "gave-up"],
		["is cut short before npm answers", "fetchImpl", undefined],
	] as const)("backs off when a check %s, and gives up on that release", async (_name, cutAt, end) => {
		if (!cutAt) fault = "tampered";
		setRoutes();
		// The time limit or a shutdown ends the process there: what it had written is all that stays.
		let left = "";
		const cut = async () => {
			left = readFileSync(join(root, "auto-update.json"), "utf8");
			throw new Error("cut short");
		};
		let at = now;
		const waits: number[] = [];
		for (let attempt = 0; attempt < 5; attempt++) {
			expect(await background(at, cutAt && { [cutAt]: cut })).toMatchObject({ status: "rejected" });
			if (cutAt) writeFileSync(join(root, "auto-update.json"), left);
			expect(await background(at + 60_000)).toBeNull();
			waits.push((Date.parse(state().nextAt) - at) / 3_600_000);
			at = Date.parse(state().nextAt);
		}
		expect(waits).toEqual([1, 2, 4, 8, 16]);
		expect(await background(at)).toMatchObject(
			end ? { status: "refused", reason: end } : { status: "staged", version: NEXT },
		);
		expect(state().failures).toBe(end ? 5 : 0);
		expect(await launch()).toBe(`RUNNING ${end ? CURRENT : NEXT}`);
	});

	/** Breaks when: asking for an exact version loses to a newer one that was already waiting. */
	it.each([
		"tool",
		"terminal",
		"auto",
	] as const)("stays on the exact version asked for after a %s update was staged", async (source) => {
		const update = () => (source === "auto" ? background() : runUpdate(source, options()));
		expect(await update()).toMatchObject({ status: "staged" });
		await adopt(`@pharaoh-so/mcp@${CURRENT}`);
		// The launcher it installs refuses this fixture's unsigned releases anyway: put the test's back.
		writeFileSync(join(root, "launcher-v1.mjs"), options().launcher ?? "");
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
		expect(await runUpdate("tool", options())).toMatchObject({ status: "staged" });
		expect(await launch()).toBe(`RUNNING ${NEXT}`);
	});

	/** Breaks when: a choice to stay put, an administrator's setup or an unproven version is overridden. */
	it.each([
		["switched off", () => setAutomaticUpdates(false, home), {}],
		[
			"installed by exact version",
			async () => {
				await adopt("@pharaoh-so/mcp@latest");
				expect(heldVersionNote(root)).toBeNull();
				await adopt(`@pharaoh-so/mcp@${CURRENT}`);
				expect(heldVersionNote(root)).toContain(CURRENT);
			},
			{},
		],
		["set up by an administrator", () => admin("managed-mcp.json"), {}],
		["set up in Codex's managed settings", () => admin("managed_config.toml"), {}],
		[
			"set up by an administrator while another start holds the lock",
			() => {
				admin("managed-mcp.json");
				write(join(root, ".activate-lock", "owner.json"), JSON.stringify({ pid: process.pid }));
			},
			{},
		],
		[
			"running a version still on trial",
			() => write(join(root, "current.json"), JSON.stringify({ version: CURRENT, trial: true })),
			{},
		],
		["an older session than the current version", () => {}, { running: "0.3.82" }],
		[
			"offered a release that didn't start",
			() => write(join(root, "current.json"), JSON.stringify({ version: CURRENT, failed: [NEXT] })),
			{},
		],
		[
			"offered a release that didn't start before a reinstall",
			async () => {
				write(join(root, "current.json"), JSON.stringify({ version: CURRENT, failed: [NEXT] }));
				await adopt("@pharaoh-so/mcp@latest");
			},
			{},
		],
	] as const)("leaves an install alone when it is %s", async (_name, prepare, overrides) => {
		await prepare();
		const adminDirs = [join(home, "admin")];
		const running = "running" in overrides ? overrides.running : CURRENT;
		// Only the one that has yet to learn which release is newest asks npm, or starts a process.
		const asks = _name.startsWith("offered") ? 1 : 0;
		const start = vi.fn();
		vi.useFakeTimers({ now });
		vi.stubEnv("CI", "");
		vi.stubGlobal(Symbol.for("pharaoh.launcher"), { path: "", root, version: running });
		armAutomaticUpdates(start, adminDirs);
		vi.advanceTimersByTime(20_000);
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		expect(start).toHaveBeenCalledTimes(asks);
		const fetchImpl = vi.fn(options().fetchImpl ?? fetch);
		const run = await runBackgroundUpdate({
			...options({ fetchImpl }),
			running,
			now: () => now,
			adminDirs,
		});
		expect(run?.status).toBe(asks ? "refused" : undefined);
		expect(fetchImpl.mock.calls.length > 0).toBe(asks > 0);
		expect(pending()).toBe(false);
	});

	/** Breaks when: a version too old to update itself is said to, or a check "worked" before one did. */
	it("says updates are on only when the installed version updates itself", async () => {
		const says = () => describeAutomaticUpdates(home).replace("Automatic updates: ", "");
		const install = "npx @pharaoh-so/mcp@latest install";
		const tooOld = `not active yet; ${CURRENT} can't update itself. Run ${install}, then restart your client.`;
		expect(says()).toBe(tooOld);
		// What a newer version left before it fell back, or a person's own choice, changes nothing.
		observeInstall(root, now, []);
		expect(says()).toBe(tooOld);
		expect(await setAutomaticUpdates(true, home)).toContain(tooOld);
		write(
			join(root, CURRENT, "node_modules/@pharaoh-so/mcp/package.json"),
			JSON.stringify({ name: "@pharaoh-so/mcp", version: CURRENT, pharaohUpdatesItself: true }),
		);
		observeInstall(root, now, [join(home, "admin")]);
		expect(await setAutomaticUpdates(true, home)).toBe("Automatic updates: on.");
		admin("managed-mcp.json");
		observeInstall(root, now, [join(home, "admin")]);
		expect(await setAutomaticUpdates(true, home)).toContain("off; an administrator");
		fault = "tampered";
		setRoutes();
		await background();
		expect(says()).toMatch(/^on\. Failed checks: 1;/);
		fault = "none";
		setRoutes();
		await background(now + DAY);
		expect(says()).toBe("on. Last worked 2030-01-03.");
	});

	/** Breaks when: a choice made while a release waits is ignored at the next start, or lost in an update. */
	it("drops a waiting release when switched off, and stays off after a manual update", async () => {
		expect(await background()).toMatchObject({ status: "staged" });
		const waiting = readFileSync(join(root, "pending.json"));
		expect(await setAutomaticUpdates(false, home)).toContain("off");
		expect(pending()).toBe(false);
		// A worker that was already past its checks puts the release back: the launcher still refuses it.
		writeFileSync(join(root, "pending.json"), waiting);
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
		expect(log().at(-1)).toMatchObject({ event: "discarded", reason: "automatic-updates-off" });
		expect(await runUpdate("terminal", options())).toMatchObject({ status: "staged" });
		expect(await launch()).toBe(`RUNNING ${NEXT}`);
		expect(state().off).toBe(true);
	});

	/** Breaks when: a release that failed is started again by itself, whenever it was staged. */
	it.each([
		["auto", CURRENT],
		["tool", NEXT],
	])("starts a release that failed before only when a person asks: %s", async (source, runs) => {
		expect(await background()).toMatchObject({ status: "staged" });
		const waiting = JSON.parse(readFileSync(join(root, "pending.json"), "utf8"));
		writeFileSync(join(root, "pending.json"), JSON.stringify({ ...waiting, source }));
		write(join(root, "current.json"), JSON.stringify({ version: CURRENT, failed: [NEXT] }));
		expect(await launch()).toBe(`RUNNING ${runs}`);
		expect(pending()).toBe(false);
	});

	/** Breaks when: a release the person asked for is dropped as if Pharaoh had chosen it. */
	it("keeps a waiting release once a person asks for it, even switched off", async () => {
		expect(await background()).toMatchObject({ status: "staged" });
		expect(await runUpdate("tool", options())).toMatchObject({ status: "staged" });
		await setAutomaticUpdates(false, home);
		expect(await launch()).toBe(`RUNNING ${NEXT}`);
	});

	/** Breaks when: an update or install reports success for a version removed while it waited for the lock. */
	it.each([
		["update", "rejected", CURRENT],
		["update that found it waiting", "staged", NEXT],
		["install", "rejected", CURRENT],
	])("notices a version removed during an %s", async (kind, status, runs) => {
		await background();
		if (!kind.includes("waiting")) rmSync(join(root, "pending.json"));
		write(join(root, ".activate-lock", "owner.json"), JSON.stringify({ pid: process.pid }));
		const done = (kind.startsWith("update") ? runUpdate("tool", options()) : adopt("", NEXT)).then(
			(result) => result,
			() => ({ status: "rejected" }),
		);
		// A plain update says it found the folder there, then waits for the lock. The others get a moment.
		if (kind === "update")
			await vi.waitFor(
				() => expect(readFileSync(join(root, "update.log"), "utf8")).toContain('"reused"'),
				{ timeout: 10_000 },
			);
		else await new Promise((resolve) => setTimeout(resolve, 700));
		rmSync(join(root, NEXT), { recursive: true });
		rmSync(join(root, "pending.json"), { force: true });
		rmSync(join(root, ".activate-lock"), { recursive: true });
		expect(await done).toMatchObject({ status });
		expect([pending(), await launch()]).toEqual([status === "staged", `RUNNING ${runs}`]);
	});

	/** Breaks when: the updater replaces a version a person installed while it waited its turn. */
	it("leaves a version alone that a person installed while it waited", async () => {
		write(
			join(root, ".install-lock", "owner.json"),
			JSON.stringify({ pid: process.pid, token: "p" }),
		);
		const run = background();
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		write(join(root, NEXT, "mine"), "");
		rmSync(join(root, ".install-lock"), { recursive: true });
		expect(await run).toMatchObject({ status: "rejected" });
		expect([existsSync(join(root, NEXT, "mine")), pending()]).toEqual([true, false]);
	});

	/** Breaks when: an install over a version on trial falls back to that one, which never answered. */
	it("never falls back to a version still on trial when it was installed", async () => {
		write(
			join(root, "current.json"),
			JSON.stringify({ version: "0.3.91", previous: "0.3.82", trial: true }),
		);
		await adopt("");
		expect(JSON.parse(readFileSync(join(root, "current.json"), "utf8"))).toMatchObject({
			version: CURRENT,
			previous: "0.3.82",
		});
	});

	/** Breaks when: old versions pile up, or one is deleted that a session, a pointer or an old registration still uses. */
	it("removes only versions it installed itself that nothing uses", () => {
		const versions = ["0.3.70", "0.3.71", "0.3.72", "0.3.73"];
		for (const version of versions) {
			cpSync(join(root, CURRENT), join(root, version), { recursive: true });
			if (version !== "0.3.71")
				write(join(root, version, ".pharaoh-verified.json"), '{"source":"auto"}');
		}
		write(join(root, "runs", "live.json"), JSON.stringify({ pid: process.pid, version: "0.3.72" }));
		const current = { version: CURRENT, previous: "0.3.73" };
		const at = (ago: number) =>
			write(
				join(root, "current.json"),
				JSON.stringify({ ...current, appliedAt: new Date(now - ago).toISOString() }),
			);
		const left = () => versions.filter((version) => existsSync(join(root, version)));
		at(60_000);
		pruneVersions(root, now);
		expect(left()).toEqual(versions);
		at(DAY);
		pruneVersions(root, now);
		expect(left()).toEqual(["0.3.71", "0.3.72", "0.3.73"]);
	});
});

describe.runIf(mlDsaKeys)("signed releases", () => {
	const signer = mlDsaKeys ? releaseSigner() : (undefined as never);
	let lock: Buffer;
	// The lock as the publish job makes it: npm resolves the packed tarball's tree, then
	// registryLock points the release at the registry (here the local one).
	beforeAll(() => {
		setRoutes();
		const dir = mkdtempSync(join(work, "lock-"));
		const dependencies = { "@pharaoh-so/mcp": `file:${join(work, "packed", "mcp.tgz")}` };
		writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, dependencies }));
		execFileSync(
			"npm",
			["install", "--package-lock-only", "--ignore-scripts", "--registry", registry],
			{ cwd: dir, env: { PATH: process.env.PATH, HOME: dir } },
		);
		lock = registryLock(readFileSync(join(dir, "package-lock.json"), "utf8"), NEXT, registry);
	});
	const release = (change: Partial<ReleaseInput> = {}, by = signer) =>
		by.sign({
			version: NEXT,
			sourceRevision: SOURCE,
			integrity: integrity(tarballs["@pharaoh-so/mcp"]),
			lock,
			...change,
		});
	/** GitHub's release downloads serve `manifest` and `served`; everything else is the registry. */
	const github = (manifest?: Buffer, served = lock) =>
		(async (url: string | URL | Request, init?: RequestInit) => {
			const href = String(url);
			if (!href.startsWith("https://github.com/")) return fetch(url, init);
			const body = href.endsWith(releaseAssets(NEXT).manifest) ? manifest : served;
			return body ? new Response(body) : new Response("", { status: 404 });
		}) as typeof fetch;
	// The shipped launcher: an update that stages with evidence puts it in place.
	const signed = (manifest?: Buffer, served?: Buffer) =>
		options({ releasePins: signer.pins, fetchImpl: github(manifest, served), launcher: undefined });
	const shipped = () => readFileSync(join(PACKAGE, "runtime/launcher-v1.mjs"));
	const installed = () => readFileSync(join(root, "launcher-v1.mjs"));

	/** Breaks when: a pinned release stages from anything but its signed lockfile, or the launcher skips re-verifying it. */
	it("stages a dual-signed release from its signed lockfile, and the launcher re-verifies it", async () => {
		const manifest = release();
		expect(await runUpdate("terminal", signed(manifest))).toMatchObject({ status: "staged" });
		expect(readFileSync(join(root, NEXT, "package-lock.json"))).toEqual(lock);
		expect(
			JSON.parse(readFileSync(join(root, NEXT, ".pharaoh-verified.json"), "utf8")),
		).toMatchObject({ sourceRevision: SOURCE });
		expect(() =>
			verifyRelease(manifest, lock, {
				version: NEXT,
				pins: signer.pins,
				revoked: signer.pins.mlDsa65,
			}),
		).toThrow("Revoked ML-DSA-65 signing key");
		// A launcher whose pins don't include the signer refuses to activate it.
		expect(await activatePending(root, { pins: releaseSigner().pins })).toBeNull();
		expect(log().at(-1)).toMatchObject({ event: "discarded", reason: "release-unverified" });
	});

	/** Breaks when: either signature check is skipped, one pin alone suffices, or a genuine release can't activate. */
	it("checks both signatures and both pins, and activates under its own pins", async () => {
		const [a, b] = [release(), release({ sourceRevision: "e".repeat(40) })].map((m) =>
			JSON.parse(String(m)),
		);
		const check = (evidence: object, pins = signer.pins) =>
			verifyRelease(Buffer.from(JSON.stringify(evidence)), lock, { version: NEXT, pins });
		expect(() => check({ ...a, proof: b.proof })).toThrow("Invalid ML-DSA-65 signature");
		const [head, , signature] = a.token.split(".");
		const token = `${head}.${b.token.split(".")[1]}.${signature}`;
		expect(() => check({ ...a, token, proof: b.proof })).toThrow("Invalid Ed25519 signature");
		const other = releaseSigner().pins;
		expect(() => check(a, { ...signer.pins, mlDsa65: other.mlDsa65 })).toThrow(
			"Untrusted ML-DSA-65",
		);
		expect(() => check(a, { ...signer.pins, ed25519: other.ed25519 })).toThrow("Untrusted Ed25519");
		expect(await runUpdate("terminal", signed(release()))).toMatchObject({ status: "staged" });
		expect(await activatePending(root, { pins: signer.pins })).toBe(NEXT);
	});

	/** Breaks when: an update leaves an install's older launcher in place, so activation skips the re-check. */
	it("refreshes an older launcher on update, so activation re-checks under the shipped pins", async () => {
		expect(await runUpdate("terminal", signed(release()))).toMatchObject({ status: "staged" });
		expect(installed()).toEqual(shipped());
		// The active version's own update refreshes; an older package (a fallback) never rolls back.
		expect(refreshLauncher(root, getPackageVersion(), shipped())).toBe(true);
		expect(refreshLauncher(root, "99.0.0", Buffer.from("older"))).toBe(false);
		expect(installed()).toEqual(shipped());
		// Signed by a test key, not Pharaoh's: the refreshed launcher refuses it; the old one ran it.
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
		expect(log().at(-1)).toMatchObject({ event: "discarded", reason: "release-unverified" });
	});

	/** Breaks when: an unsigned pending survives a refused signed update and the old launcher runs it. */
	it("drops an unsigned pending when a signed update is refused", async () => {
		expect(await runUpdate("tool", options())).toMatchObject({ status: "staged" });
		expect(await runUpdate("terminal", signed(undefined))).toMatchObject({
			status: "rejected",
			reason: "no-release-signature",
		});
		expect(existsSync(join(root, "pending.json"))).toBe(false);
		expect(log().at(-1)).toMatchObject({ event: "discarded", reason: "release-unverified" });
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
	});

	/** Breaks when: a pending an older updater staged without evidence stands, so it is discarded at every start. */
	it("restages a pending that has no signed evidence", async () => {
		expect(await runUpdate("tool", options())).toMatchObject({ status: "staged" });
		expect(existsSync(join(root, NEXT, ".pharaoh-release.json"))).toBe(false);
		expect(await runUpdate("terminal", signed(release()))).toMatchObject({ status: "staged" });
		expect(existsSync(join(root, NEXT, ".pharaoh-release.json"))).toBe(true);
		expect(await activatePending(root, { pins: signer.pins })).toBe(NEXT);
	});

	/** Breaks when: the vendored verifier (Node 18–22's only path) disagrees with OpenSSL's ML-DSA. */
	it("verifies OpenSSL's ML-DSA-65 signatures with the vendored verifier", () => {
		const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-65");
		const pub = String(publicKey.export({ format: "jwk" }).pub);
		const signature = sign(null, Buffer.from("claims"), privateKey);
		for (const native of [true, false]) {
			expect(verifyMlDsa65(pub, Buffer.from("claims"), signature, { native })).toBe(true);
			expect(verifyMlDsa65(pub, Buffer.from("claimz"), signature, { native })).toBe(false);
		}
	});

	/** Breaks when: any one of these reaches pending.json, or changes what runs. */
	it.each([
		["no signed manifest", () => [undefined], "no-release-signature"],
		[
			"a missing ML-DSA-65 proof",
			() => {
				const evidence = JSON.parse(String(release()));
				return [Buffer.from(JSON.stringify({ ...evidence, proof: undefined }))];
			},
			"bad-release-signature",
		],
		["a substituted signing key", () => [release({}, releaseSigner())], "bad-release-signature"],
		[
			"a changed lockfile",
			() => [release(), Buffer.concat([lock, Buffer.from(" ")])],
			"bad-release-signature",
		],
		[
			"another source commit",
			() => [release({ sourceRevision: "d".repeat(40) })],
			"source-mismatch",
		],
		["a tampered tarball", () => [release()], "install-failed"],
	] as const)("refuses %s", async (name, evidence, reason) => {
		if (name === "a tampered tarball") {
			fault = "tampered";
			setRoutes();
		}
		const [manifest, served] = evidence() as [Buffer | undefined, Buffer | undefined];
		expect(await runUpdate("terminal", signed(manifest, served))).toMatchObject({
			status: "rejected",
			reason,
		});
		expect(existsSync(join(root, "pending.json"))).toBe(false);
		// A refused update leaves the installed launcher as it was.
		expect(installed()).not.toEqual(shipped());
		expect(await launch()).toBe(`RUNNING ${CURRENT}`);
	});
});

/** Breaks when: CI runs a Node without ML-DSA keys, so every signing test above would silently skip. */
it.skipIf(mlDsaKeys)("runs signing tests in CI, which has Node 24's ML-DSA keys", () => {
	expect(process.env.CI).toBeFalsy();
});

/** Breaks when: the updater stops defaulting to the pins it ships with, so updates go unsigned. */
it("refuses an update without signed evidence under the pins it ships with", async () => {
	const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) =>
		String(url).startsWith("https://github.com/")
			? new Response("", { status: 404 })
			: fetch(url, init)) as typeof fetch;
	expect(await runUpdate("terminal", options({ releasePins: undefined, fetchImpl }))).toMatchObject(
		{ status: "rejected", reason: "no-release-signature" },
	);
	expect(existsSync(join(root, "pending.json"))).toBe(false);
});
