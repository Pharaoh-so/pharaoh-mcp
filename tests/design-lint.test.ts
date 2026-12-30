import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	designPqSigningKey,
	designPqThumbprint,
	signDesignPq,
	verifyDesignPq,
} from "../runtime/design-signature.mjs";
import { PINNED_SIGNERS, verifyMlDsa65 } from "../runtime/launcher-v1.mjs";
import { runDesignCommand } from "../src/design-cli.js";
import * as evaluate from "../src/design-evaluate.js";
import * as projection from "../src/design-projection.js";
import {
	DesignError,
	designOrigin,
	designVerificationPins,
	digest,
	ed25519Thumbprint,
	verifyProjection,
} from "../src/design-projection.js";
import { callerWorkflow, wireDesignCheckout } from "../src/design-wiring.js";
import * as scope from "../src/local/scope.js";
import * as snapshot from "../src/local/snapshot.js";
import * as worker from "../src/local/worker-host.js";

// These tests answer for Pharaoh with a stubbed global fetch: send its transport there.
vi.mock("../runtime/pharaoh-tls.mjs", async (load) => ({
	...(await load<object>()),
	pharaohFetch: (...request: Parameters<typeof fetch>) => fetch(...request),
}));

const origin = "https://design.example.com";
const binding = { repoId: "42", repoSlug: "team/private" };
const ci = { ...binding, runId: "10", runAttempt: "1", sha: "a".repeat(40) };
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const rules = [
	{
		id: "link",
		kind: "css-token",
		file: "ui/theme.ts",
		template: "THEME",
		selector: "a",
		property: "color",
		token: "--gold",
		theme: "base",
		severity: "error",
	},
];
const payload = {
	schemaVersion: 1,
	...binding,
	iss: origin,
	aud: "pharaoh-design-lint",
	epoch: "e",
	revision: 1,
	visionDigest: "1".repeat(64),
	rules,
	iat: Math.floor(Date.now() / 1000),
	exp: Math.floor(Date.now() / 1000) + 300,
};
function signed(value: unknown, head: Record<string, unknown> = { alg: "EdDSA", kid: "primary" }) {
	const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
	const bytes = [encode(head), encode(value)].join(".");
	return `${bytes}.${sign(null, Buffer.from(bytes), privateKey).toString("base64url")}`;
}
function keys(extraKeys: unknown[] = []) {
	const fetch = vi.fn(async (url: string, opts: RequestInit) => {
		expect(url).toBe(`${origin}/api/design/keys`);
		expect(opts.redirect).toBe("error");
		expect(opts.headers).toEqual({});
		return Response.json({
			keys: [{ ...publicKey.export({ format: "jwk" }), kid: "primary" }, ...extraKeys],
		});
	});
	vi.stubGlobal("fetch", fetch);
	return fetch;
}
const testPins = [ed25519Thumbprint(publicKey.export({ format: "jwk" }))];
const verify = (token: string, run?: typeof ci, proof?: unknown, strict = false) =>
	verifyProjection(origin, token, binding, AbortSignal.timeout(3000), run, proof, strict, testPins);
const rejected = (result: ReturnType<typeof verify>) =>
	expect(result).rejects.toMatchObject({ code: 2 });
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});
describe("signed design evaluation boundary", () => {
	it("binds the trusted key to the exact repository and CI attempt", async () => {
		vi.stubEnv("PHARAOH_DESIGN_REQUIRE_PQ", "0");
		keys();
		const token = signed({ ...payload, ...ci });
		await expect(verify(token, ci)).resolves.toMatchObject({ rules, revision: 1 });
		await rejected(verify(token, { ...ci, runAttempt: "2" }));
		await rejected(verify(token));
	});
	it("rejects an Ed25519-only projection when strict verification was requested", async () => {
		vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", Buffer.alloc(32).toString("base64url"));
		keys();
		await rejected(verify(signed(payload), undefined, undefined, true));
	});
	it.each([
		"invalid",
		`${"A".repeat(43)},${"A".repeat(43)}`,
	])("rejects malformed independent trust before contacting the key endpoint: %s", async (pins) => {
		vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", pins);
		const fetch = keys();
		await rejected(verify(signed(payload), undefined, undefined, true));
		expect(fetch).not.toHaveBeenCalled();
	});
	// Breaks when: strict mode stops defaulting to the shipped pins, trusts the key endpoint,
	// or lets a revoked key back in through either source.
	it("defaults strict verification to the package's pinned design keys, never a revoked one", async () => {
		const [a, b] = ["A", "B"].map((c) => c.repeat(42) + "A");
		for (const unset of [undefined, ""]) {
			vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", unset);
			expect(designVerificationPins(true)).toBe(PINNED_SIGNERS.design.mlDsa65.join(","));
			expect(designVerificationPins(true, { pinned: [a, b], revoked: [a] })).toBe(b);
			expect(() => designVerificationPins(true, { pinned: [a], revoked: [a] })).toThrow(
				/PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS/,
			);
		}
		vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", `${a},${b}`);
		expect(designVerificationPins(false, { pinned: [], revoked: [b] })).toBe(a);
		// With the shipped pins, a key the endpoint serves but nobody pinned is refused.
		vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", undefined);
		const fetch = keys();
		await rejected(verify(signed(payload), undefined, undefined, true));
		expect(fetch).toHaveBeenCalled();
	});
	// Breaks when: local lint stops requiring ML-DSA-65 by default, or any value but an exact
	// "0" (or a malformed one) turns the check off.
	it("verifies strictly by default; only PHARAOH_DESIGN_REQUIRE_PQ=0 opts out", async () => {
		const shipped = PINNED_SIGNERS.design.mlDsa65.join(",");
		for (const unset of [undefined, ""]) {
			vi.stubEnv("PHARAOH_DESIGN_REQUIRE_PQ", unset);
			expect(designVerificationPins(false)).toBe(shipped);
		}
		keys();
		await rejected(verify(signed(payload)));
		vi.stubEnv("PHARAOH_DESIGN_REQUIRE_PQ", "0");
		expect(designVerificationPins(false)).toBeUndefined();
		await expect(verify(signed(payload))).resolves.toMatchObject({ revision: 1 });
		// Even with PQ off, a key the origin serves but this package doesn't pin is refused.
		await rejected(verifyProjection(origin, signed(payload), binding, AbortSignal.timeout(3000)));
		// A dedicated server's key is trusted only through the explicit override.
		vi.stubEnv("PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS", testPins[0]);
		await expect(
			verifyProjection(origin, signed(payload), binding, AbortSignal.timeout(3000)),
		).resolves.toMatchObject({ revision: 1 });
		vi.stubEnv("PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS", "short");
		await rejected(verifyProjection(origin, signed(payload), binding, AbortSignal.timeout(3000)));
		vi.stubEnv("PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS", undefined);
		vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", "A".repeat(43));
		expect(designVerificationPins(false)).toBe("A".repeat(43));
		vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", undefined);
		vi.stubEnv("PHARAOH_DESIGN_REQUIRE_PQ", "yes");
		expect(() => designVerificationPins(false)).toThrow(/PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS/);
	});
	// Breaks when: a design proof only verifies with native ML-DSA (Node 24), so Node 22 refuses
	// every strict policy, or the vendored path accepts an altered signature.
	it.runIf(Number(process.versions.node.split(".")[0]) >= 24)(
		"verifies a design proof with the launcher's vendored ML-DSA-65 verifier",
		() => {
			const jwk = generateKeyPairSync("ml-dsa-65").privateKey.export({ format: "jwk" });
			const signer = designPqSigningKey({ ...jwk, kid: "pq-vendored" });
			const token = signed(payload);
			const proof = signDesignPq(token, signer);
			let calls = 0;
			const vendored = (pub: string, message: Uint8Array, signature: Uint8Array) => {
				calls++;
				return verifyMlDsa65(pub, message, signature, { native: false });
			};
			const pins = designPqThumbprint(signer.jwk);
			expect(() => verifyDesignPq(token, proof, [signer.jwk], pins, vendored)).not.toThrow();
			expect(calls).toBe(1);
			const parts = proof.split(".");
			const altered = Buffer.from(parts[2], "base64url");
			altered[7] ^= 1;
			parts[2] = altered.toString("base64url");
			expect(() => verifyDesignPq(token, parts.join("."), [signer.jwk], pins, vendored)).toThrow(
				/Invalid ML-DSA-65 design signature/,
			);
		},
	);
	it.runIf(Number(process.versions.node.split(".")[0]) >= 24)(
		"verifies both signatures on identical payload bytes and rejects ambiguity or replacement",
		async () => {
			const jwk = generateKeyPairSync("ml-dsa-65").privateKey.export({ format: "jwk" });
			const signer = designPqSigningKey({ ...jwk, kid: "pq-current" });
			vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", designPqThumbprint(signer.jwk));
			const token = signed(payload);
			const proof = signDesignPq(token, signer);
			const verifyStrict = (t: string, p?: unknown) => verify(t, undefined, p, true);
			keys([signer.jwk]);
			await expect(verifyStrict(token, proof)).resolves.toMatchObject({ revision: 1 });
			await rejected(verifyStrict(signed({ ...payload, revision: 2 }), proof));
			await rejected(verifyStrict(token, null));
			const badEd = token.split(".");
			badEd[2] = Buffer.alloc(64).toString("base64url");
			await rejected(verifyStrict(badEd.join("."), proof));
			keys([{ ...signer.jwk, kid: "retired" }]);
			await rejected(verifyStrict(token, proof));
			keys([signer.jwk, signer.jwk]);
			await rejected(verifyStrict(token, proof));
			// A substituted JWKS and a valid new signature must not establish their own trust.
			const replacement = designPqSigningKey({
				...generateKeyPairSync("ml-dsa-65").privateKey.export({ format: "jwk" }),
				kid: signer.jwk.kid,
			});
			keys([replacement.jwk]);
			await rejected(verifyStrict(token, signDesignPq(token, replacement)));
		},
	);
	it.each([
		{ aud: "generic-mcp" },
		{ repoId: "41" },
		{ iss: "https://other.test" },
		{ exp: 0 },
		{ rules: [{ kind: "unsupported" }] },
	])("rejects invalid policy claims %j", async (change) => {
		// The claim checks run after the ML-DSA-65 check: opt out so these reach them.
		vi.stubEnv("PHARAOH_DESIGN_REQUIRE_PQ", "0");
		keys();
		await expect(verify(signed({ ...payload, ...change }))).rejects.toMatchObject({
			code: 2,
			message: "Invalid, stale or mismatched signed design policy.",
		});
	});
	it("never resolves an artifact-provided signing key or credential origin", async () => {
		const fetch = keys();
		await rejected(
			verify(signed(payload, { alg: "EdDSA", kid: "primary", jku: "https://attacker.example" })),
		);
		expect(fetch).not.toHaveBeenCalled();
		expect(() => designOrigin("https://user:password@host.example")).toThrow();
	});
	it("enrolls VISION.md-only PRs and requires an immutable reusable workflow", () => {
		const caller = callerWorkflow("a".repeat(40), true);
		expect(caller).toContain("on: [push, pull_request]");
		expect(caller).not.toMatch(/paths(-ignore)?:/);
		expect(caller).toContain(`design-lint.yml@${"a".repeat(40)}`);
		expect(() => callerWorkflow("main", false)).toThrow();
	});
});
describe("design command arguments", () => {
	it("rejects malformed strict verification settings before checkout discovery or network access", async () => {
		vi.stubEnv("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS", "invalid");
		const fetch = keys();
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await runDesignCommand(["lint", "--require-pq-signature"])).toBe(2);
		expect(err.mock.calls.flat().join("\n")).toContain("PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS");
		expect(fetch).not.toHaveBeenCalled();
	});
	it.each([
		[["--help"], 0, "log", "pharaoh-mcp design context --target"],
		[[], 0, "log", "pharaoh-mcp design context --target"],
		[["lint", "extra"], 2, "error", "pharaoh-mcp design context --target"],
		[["lint", "--bogus"], 2, "error", "Could not complete design analysis"],
		[["lint", "--server", "ftp://pharaoh.so"], 2, "error", "HTTPS"],
	])("answers %j with exit %i and its line on console.%s", async (argv, code, stream, line) => {
		const out = vi.spyOn(console, "log").mockImplementation(() => {});
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await runDesignCommand(argv)).toBe(code);
		const [used, other] = stream === "log" ? [out, err] : [err, out];
		expect(used.mock.calls.flat().join("\n")).toContain(line);
		expect(other).not.toHaveBeenCalled();
	});
	it("says --target is relative to the checkout root and what --search keeps", async () => {
		const out = vi.spyOn(console, "log").mockImplementation(() => {});
		expect(await runDesignCommand(["context", "--help"])).toBe(0);
		const text = out.mock.calls.flat().join("\n");
		expect(text).toContain("--target is a path relative to the checkout root.");
		expect(text).toContain("--search keeps facts whose name or path contains the text.");
	});
	it("rejects a missing --target before looking for a checkout", async () => {
		const checkout = vi.spyOn(evaluate, "localDesignCheckout");
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await runDesignCommand(["context"])).toBe(2);
		expect(checkout).not.toHaveBeenCalled();
		expect(err.mock.calls.flat().join("\n")).toContain(
			"Provide a valid checkout-relative UI target.",
		);
	});
	it("exits 2 and names a missing target, with no facts JSON", async () => {
		vi.spyOn(evaluate, "localDesignCheckout").mockReturnValue({
			analyzer: {
				root: "/analyzer",
				entry: "/analyzer/worker",
				reader: "/analyzer/reader",
				designAnalysisV1: true,
			},
			checkout: {
				root: "/repo/ui",
				repoSlug: "acme/ui",
				worktreeId: "wt",
				device: "1",
				inode: "2",
			},
		});
		const read = vi.spyOn(evaluate, "readDesignContext");
		const out = vi.spyOn(console, "log").mockImplementation(() => {});
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await runDesignCommand(["context", "--target", "components/ui/missing.tsx"])).toBe(2);
		expect(read).not.toHaveBeenCalled();
		expect(out).not.toHaveBeenCalled();
		expect(err.mock.calls.flat().join("\n")).toBe(
			"components/ui/missing.tsx does not exist in this checkout. Pass a path relative to the checkout root.",
		);
	});
	it.each([
		[
			"ENOTDIR",
			(root: string) => {
				writeFileSync(join(root, "file"), "x");
				return "file/button.tsx";
			},
		],
		[
			"EACCES",
			(root: string) => {
				const locked = join(root, "locked");
				mkdirSync(locked);
				chmodSync(locked, 0);
				return "locked/button.tsx";
			},
		],
		[
			"ELOOP",
			(root: string) => {
				symlinkSync("loop", join(root, "loop"));
				return "loop/button.tsx";
			},
		],
	])("treats %s on --target like a missing file", async (_code, place) => {
		const root = mkdtempSync(join(tmpdir(), "pharaoh-design-target-"));
		onTestFinished(() => {
			const locked = join(root, "locked");
			if (existsSync(locked)) chmodSync(locked, 0o700);
			rmSync(root, { recursive: true, force: true });
		});
		const target = place(root);
		vi.spyOn(evaluate, "localDesignCheckout").mockReturnValue({
			analyzer: {
				root: "/analyzer",
				entry: "/analyzer/worker",
				reader: "/analyzer/reader",
				designAnalysisV1: true,
			},
			checkout: { root, repoSlug: "acme/ui", worktreeId: "wt", device: "1", inode: "2" },
		});
		const read = vi.spyOn(evaluate, "readDesignContext");
		const out = vi.spyOn(console, "log").mockImplementation(() => {});
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(await runDesignCommand(["context", "--target", target])).toBe(2);
		expect(read).not.toHaveBeenCalled();
		expect(out).not.toHaveBeenCalled();
		expect(err.mock.calls.flat().join("\n")).toBe(
			`${target} does not exist in this checkout. Pass a path relative to the checkout root.`,
		);
	});
});

const designCheckout = {
	root: "/repo/ui",
	repoSlug: "acme/ui",
	worktreeId: "wt",
	device: "1",
	inode: "2",
};

describe("design context failures", () => {
	it("names the Git worktree a design command needs", () => {
		vi.spyOn(worker, "installedLocalAnalyzer").mockReturnValue({
			root: "/analyzer",
			entry: "/analyzer/worker",
			reader: "/analyzer/reader",
			designAnalysisV1: true,
		});
		vi.spyOn(scope, "resolveLocalCheckout").mockReturnValue({ kind: "unverified" });
		expect(() => evaluate.localDesignCheckout("/tmp/notes")).toThrow(
			"Open a Git worktree with a single github.com origin to use design intelligence.",
		);
	});
	it("lints past unread tests, but never without a file that shipped code can import", async () => {
		const analyzer = { root: "/a", entry: "/a/worker", reader: "/a/reader" };
		const rule = { id: "gold", kind: "css-token", file: "src/ui.css" };
		vi.spyOn(snapshot, "readDesignVision").mockResolvedValue({ status: "absent" });
		vi.spyOn(scope, "sameLocalCheckout").mockReturnValue(true);
		vi.spyOn(projection, "approvedProjection").mockResolvedValue({ rules: [rule] } as never);
		vi.spyOn(worker, "runDesignAnalysis").mockResolvedValue({
			kind: "lint",
			findings: [],
			evaluated: ["gold"],
			unknown: [],
			partial: true,
		} as never);
		const captured = vi.spyOn(snapshot, "captureLocalSnapshot");
		const lint = (...leftOut: string[]) => {
			captured.mockResolvedValue({ leftOut, sources: new Map(), fingerprint: "same" } as never);
			return evaluate.runDesignLint(
				"https://pharaoh.test",
				designCheckout,
				analyzer,
				{ eslint: false },
				AbortSignal.timeout(1000),
			);
		};
		expect((await lint("tests/ui.test.ts")).code).toBe(0);
		expect(captured.mock.lastCall?.[5]).toEqual(["src/ui.css"]);
		const refusal = {
			code: 2,
			message: "/repo/ui has more files than design lint can read at once.",
		};
		for (const path of ["src/theme.css", "src/generated/index.ts", "vendor/button.tsx"])
			await expect(lint("tests/ui.test.ts", path)).rejects.toMatchObject(refusal);
		rule.file = "tests/ui.css";
		await expect(lint("tests/ui.test.ts")).rejects.toMatchObject(refusal);
	});
	it("says why an answer is partial, and stays quiet when it is not", async () => {
		const target = "components/ui/button.tsx";
		const analyzer = {
			root: "/analyzer",
			entry: "/analyzer/worker",
			reader: "/analyzer/reader",
			designAnalysisV1: true as const,
		};
		const taken = (incomplete: boolean, file = target) => ({
			sources: new Map([[file, Buffer.from("export const Button = () => null;")]]),
			configFiles: new Map<string, string>(),
			incomplete,
			fingerprint: "snapshot",
			capturedAt: 0,
		});
		vi.spyOn(snapshot, "readDesignVision").mockResolvedValue({ status: "absent" });
		const captured = vi.spyOn(snapshot, "captureLocalSnapshot");
		vi.spyOn(scope, "sameLocalCheckout").mockReturnValue(true);
		vi.spyOn(projection, "approvedProjection").mockRejectedValue(new DesignError(3, "Sign in"));
		const analyzed = vi.spyOn(worker, "runDesignAnalysis");
		const own = (file: string) => ({ kind: "component" as const, file, name: "Button", line: 1 });
		const ask = (
			partial: boolean,
			incomplete: boolean,
			opts: {
				capped?: boolean;
				file?: string;
				facts?: { kind: "component"; file: string; name: string; line: number }[];
			} = {},
		) => {
			const file = opts.file ?? target;
			captured.mockResolvedValue(taken(incomplete, file));
			analyzed.mockResolvedValue({
				kind: "context",
				facts: opts.facts ?? [own(file)],
				partial,
				...(opts.capped !== undefined && { capped: opts.capped }),
			});
			return evaluate.readDesignContext(
				"https://pharaoh.test",
				designCheckout,
				analyzer,
				file,
				undefined,
				AbortSignal.timeout(1000),
			);
		};
		const bounded = "design context kept a bounded set of files and facts";
		const leftOut = "facts from tests, fixtures, and examples were left out";
		const factsOnly = await ask(true, false, { capped: true });
		expect(factsOnly.partialReason).toBe(`This answer is partial: ${bounded}.`);
		// Older analyzers omit `capped`. Their own partial is still the budget.
		const legacy = await ask(true, false);
		expect(legacy.partialReason).toBe(`This answer is partial: ${bounded}.`);
		const captureOnly = await ask(false, true, { capped: false });
		expect(captureOnly.partial).toBe(true);
		expect(captureOnly.partialReason).toContain("checkout capture omitted some saved files");
		expect(captureOnly.partialReason).not.toContain("bounded set");
		expect(captureOnly.partialReason).not.toContain("snapshot.incomplete");
		const both = await ask(true, true, { capped: true });
		expect(both.partialReason).toContain("bounded set of files and facts");
		expect(both.partialReason).toContain("checkout capture omitted some saved files");
		const whole = await ask(false, false, { capped: false });
		expect(whole.partial).toBe(false);
		expect("partialReason" in whole).toBe(false);
		// Dropped fixture facts are left out. That partial is not a collector cap.
		const dropped = await ask(false, false, {
			facts: [
				own(target),
				{ kind: "component", file: "tests/fixtures/Layout.tsx", name: "Layout", line: 3 },
			],
		});
		expect(dropped.partial).toBe(true);
		expect(dropped.facts.map((fact) => fact.file)).toEqual([target]);
		expect(dropped.partialReason).toBe(`This answer is partial: ${leftOut}.`);
		expect(dropped.partialReason).not.toContain("bounded set");
		const cappedAndDropped = await ask(true, false, {
			capped: true,
			facts: [
				own(target),
				{ kind: "component", file: "examples/Widget.tsx", name: "Widget", line: 2 },
			],
		});
		expect(cappedAndDropped.partialReason).toContain(bounded);
		expect(cappedAndDropped.partialReason).toContain(leftOut);
		// Unsupported targets stay partial via coverage; they must not blame a file/fact cap.
		analyzed.mockClear();
		const vue = await ask(true, false, { file: "components/ui/button.vue" });
		expect(vue.coverage).toMatchObject({ status: "unsupported-target" });
		expect(vue.partial).toBe(true);
		expect("partialReason" in vue).toBe(false);
		expect(analyzed).not.toHaveBeenCalled();
	});
});

function checkout() {
	const root = mkdtempSync(join(tmpdir(), "pharaoh-design-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const file = (name: string) => join(root, name);
	const read = (name: string) => readFileSync(file(name), "utf8");
	const write = (name: string, value: string | Buffer) => writeFileSync(file(name), value);
	const bootstrap = (eslint = false, workflowSha?: string) =>
		wireDesignCheckout(root, "bootstrap", { eslint, privateCi: !!workflowSha, workflowSha });
	const workflow = file(".github/workflows/pharaoh-design.yml");
	const useHome = () => {
		const home = file("home");
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		return home;
	};
	return { root, file, read, write, bootstrap, workflow, useHome };
}

describe("opt-in native ESLint", () => {
	it("preserves native errors and emits the approved overlay only in the managed run", () => {
		const require = createRequire(import.meta.url);
		const eslintRoot = dirname(require.resolve("eslint/package.json"));
		const { root, file, read, write } = checkout();
		mkdirSync(file("node_modules"));
		symlinkSync(eslintRoot, file("node_modules/eslint"), "junction");
		write("package.json", '{"private":true,"type":"module"}');
		write(
			"eslint.config.mjs",
			'export default [{files:["**/*.jsx"],languageOptions:{parserOptions:{ecmaFeatures:{jsx:true}}},rules:{"no-debugger":"error"}}];',
		);
		write("Button.jsx", "debugger; export const Button = () => <button/>;");
		const cli = [join(eslintRoot, "bin/eslint.js"), "."];
		const options = {
			cwd: root,
			env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
			encoding: "utf8" as const,
		};
		const native = spawnSync(process.execPath, cli, options);
		expect(native.status).toBe(1);
		expect(native.stdout).toContain("no-debugger");
		expect(native.stdout).not.toContain("pharaoh-design/");
		const entry = fileURLToPath(new URL("../runtime/design-eslint.mjs", import.meta.url));
		const finding = {
			file: "Button.jsx",
			line: 1,
			column: 37,
			severity: "error",
			ruleId: "reuse",
			message: "Use CanonicalButton",
		};
		const managed = spawnSync(process.execPath, [entry], {
			...options,
			input: JSON.stringify([finding]),
		});
		expect(managed.status).toBe(1);
		expect(managed.stderr).toContain("no-debugger");
		expect(managed.stderr).toContain("pharaoh-design/error");
		write("Button.jsx", "export const Button = () => <button/>;");
		expect(execFileSync(process.execPath, cli, options)).toBe("");
		expect(read("eslint.config.mjs")).not.toContain("pharaoh");
	});
});

describe("authorized checkout wiring", () => {
	it("refuses to overwrite an existing customer lint command", async () => {
		const { read, write, bootstrap } = checkout();
		const before = '{"scripts":{"lint:design":"node customer-lint.js"}}';
		write("package.json", before);
		await expect(bootstrap()).rejects.toThrow(/conflicts/);
		expect(read("package.json")).toBe(before);
	});
	it.each([
		["an opaque native config", [".eslintrc"]],
		["a pnpm checkout", ["eslint.config.js", "pnpm-lock.yaml"]],
	])("refuses managed ESLint in %s before creating any managed files", async (_name, files) => {
		const { read, write, bootstrap } = checkout();
		write("package.json", '{"private":true}');
		for (const name of files) write(name, "{}");
		await expect(bootstrap(true)).rejects.toThrow(/flat config/);
		expect(JSON.parse(read("package.json"))).toEqual({ private: true });
	});
});

it.each([
	{ stage: "written", live: false, recoveryRequired: false },
	{ stage: "rolled-back", live: false, recoveryRequired: false },
	// A recovery journal never waits on its PID, even one that is still running.
	{ stage: "written", live: true, recoveryRequired: true },
	// A live owner without that flag is mid-install: nothing is touched.
	{ stage: "written", live: true, recoveryRequired: false },
])("handles an interrupted install with the manifest $stage (live owner: $live, recovery: $recoveryRequired)", async ({
	stage,
	live,
	recoveryRequired,
}) => {
	const { root, file, read, write, bootstrap, workflow, useHome } = checkout();
	const journalDir = join(useHome(), ".pharaoh/design/installs");
	const previous = Buffer.from('{"scripts":{"lint:design":"node native.js"}}');
	const interrupted = Buffer.from('{"scripts":{"lint:design":"pharaoh-mcp design lint"}}');
	mkdirSync(journalDir, { recursive: true });
	mkdirSync(dirname(workflow), { recursive: true });
	write("package.json", stage === "written" ? interrupted : previous);
	write("package-lock.json", "installed lock");
	writeFileSync(workflow, "engineer edit");
	writeFileSync(
		join(journalDir, `${digest(root)}.json`),
		JSON.stringify({
			pid: live ? process.pid : 1000000000,
			...(recoveryRequired && { recoveryRequired }),
			original: previous.toString("base64"),
			desired: digest(interrupted),
			manager: "npm",
			priorLock: Buffer.from("original lock").toString("base64"),
			installedLockHash: digest("installed lock"),
			priorWorkflow: null,
			nextWorkflow: digest("generated version"),
		}),
	);
	const wiring = bootstrap();
	if (live && !recoveryRequired) {
		await expect(wiring).rejects.toThrow(/Another Pharaoh process/);
		expect(readFileSync(file("package.json"))).toEqual(interrupted);
		expect(read("package-lock.json")).toBe("installed lock");
		expect(readdirSync(journalDir)).toHaveLength(1);
		return;
	}
	await expect(wiring).rejects.toThrow(/conflicts/);
	expect(readFileSync(file("package.json"))).toEqual(previous);
	expect(read("package-lock.json")).toBe("original lock");
	expect(readFileSync(workflow, "utf8")).toBe("engineer edit");
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"late workflow installation failure",
	() => {
		it.each([
			"competing-edit",
			"write-denied",
		])("restores package.json and the lockfile after %s", async (failure) => {
			const { file, read, write, bootstrap, workflow, useHome } = checkout();
			const bin = file("bin"),
				workflowDir = dirname(workflow);
			const before = '{"private":true,"scripts":{"lint":"eslint ."}}';
			mkdirSync(bin);
			mkdirSync(workflowDir, { recursive: true });
			try {
				write("package.json", before);
				write("package-lock.json", "original lock");
				useHome();
				vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
				const action =
					failure === "competing-edit"
						? 'printf "human workflow" > .github/workflows/pharaoh-design.yml'
						: "chmod 0555 .github/workflows";
				writeFileSync(
					join(bin, "npm"),
					`#!/bin/sh\nprintf 'updated lock' > package-lock.json\n${action}\n`,
					{ mode: 0o755 },
				);
				await expect(bootstrap(false, "a".repeat(40))).rejects.toThrow();
				expect(read("package.json")).toBe(before);
				expect(read("package-lock.json")).toBe("original lock");
				if (failure === "competing-edit")
					expect(readFileSync(workflow, "utf8")).toBe("human workflow");
				else expect(existsSync(workflow)).toBe(false);
			} finally {
				chmodSync(workflowDir, 0o755);
			}
		});
	},
);
