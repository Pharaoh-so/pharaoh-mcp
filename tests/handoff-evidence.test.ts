import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	captureHandoffEvidence,
	readHandoffCheckout,
	resumeHandoffEvidence,
} from "../src/local/handoff-evidence.js";
import { resolveLocalCheckout } from "../src/local/scope.js";
import { handoffFixtureAnalyzer } from "./fixtures/memory-runtime.js";

function fixture() {
	const { analyzer } = handoffFixtureAnalyzer();
	const directory = mkdtempSync(join(realpathSync(tmpdir()), "pharaoh-handoff-evidence-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: directory, encoding: "utf8", stdio: "pipe" }).trim();
	const write = (path: string, source: string) => writeFileSync(join(directory, path), source);
	git("init", "-b", "main");
	git("remote", "add", "origin", "https://github.com/example/handoff-fixture.git");
	git("config", "user.email", "made-up@example.invalid");
	git("config", "user.name", "Made-up Fixture");
	return { directory, git, write, analyzer };
}

it("compares function bodies in existing dirt and a later commit, with exact callers", async () => {
	const { directory, git, write, analyzer } = fixture();
	try {
		write("target.ts", "export function target() { return 1; }\n");
		write("stable.ts", "export function stable() { return 1; }\n");
		write("caller.ts", "export function seededCaller() { return 1; }\n");
		git("add", ".");
		git("commit", "-m", "start fixture");
		write("target.ts", "export function target() { return 2; }\n");
		write("stable.ts", "export function stable() { return 2; }\n");
		git("add", "stable.ts");
		write("untracked.ts", "export const another = () => 1;\n");
		const identity = resolveLocalCheckout(directory, analyzer.reader);
		if (identity.kind !== "checkout") throw new Error("Fixture checkout was not verified");
		const signal = AbortSignal.timeout(25_000);
		if (process.platform !== "win32") {
			// A caller's limit covers the whole read, the checkout recheck included.
			const reader = join(directory, ".git", "stuck-reader");
			writeFileSync(reader, "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
			const started = performance.now();
			const read = (reader: string, until: number) =>
				readHandoffCheckout(identity.checkout, { ...analyzer, reader }, signal, until)?.branch;
			expect(read(reader, started + 200)).toBeUndefined();
			expect(performance.now() - started).toBeLessThan(1_200);
			expect(read(analyzer.reader, performance.now() + 5_000)).toBe("main");
		}
		const baseline = await captureHandoffEvidence(identity.checkout, analyzer, signal);
		expect(baseline).toMatchObject({
			branch: "main",
			head: git("rev-parse", "HEAD"),
			dirty: [
				{ path: "stable.ts", staged: true },
				{ path: "target.ts", unstaged: true },
				{ path: "untracked.ts", untracked: true },
			],
		});
		const serialized = JSON.stringify(baseline);
		expect(serialized).not.toContain("return 2");
		write(
			"caller.ts",
			'import { target } from "./target";\nexport function seededCaller() { return target(); }\n',
		);
		git("commit", "--only", "caller.ts", "target.ts", "-m", "make unpushed caller");
		write("target.ts", "export function target() { return 3; }\n");
		const result = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			baseline,
			"target.ts:target",
			signal,
		);
		expect(result).toMatchObject({
			head: git("rev-parse", "HEAD"),
			baselineHead: baseline.head,
			changedFunctions: ["caller.ts:seededCaller", "target.ts:target"],
			fileChanges: [
				{ path: "caller.ts", staged: false, unstaged: false, untracked: false, committed: true },
				{ path: "target.ts", staged: false, unstaged: true, untracked: false, committed: false },
			],
			callers: [
				{
					file: "caller.ts",
					name: "seededCaller",
					targetUid: `${identity.checkout.repoSlug}:target.ts:target`,
					...(analyzer.oneHopCallersV1 && { callLines: [2] }),
				},
			],
			gaps: [],
		});
		expect(result.capturedAt).toBeGreaterThanOrEqual(baseline.capturedAt);
		expect(result.capturedAt).toBeLessThanOrEqual(Date.now());
		if (!analyzer.oneHopCallersV1) expect(result.callers[0]).not.toHaveProperty("callLines");
		expect(JSON.stringify(baseline)).toBe(serialized);
		const missing = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			undefined,
			"target.ts:target",
			signal,
		);
		expect(missing).toMatchObject({
			baselineHead: null,
			callers: [{ name: "seededCaller" }],
			changedFunctions: [],
			gaps: ["baseline-unavailable"],
		});
		const revoked = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			baseline,
			"target.ts:target",
			signal,
			async () => false,
		);
		expect(revoked).toEqual({
			head: null,
			baselineHead: null,
			callers: [],
			changedFunctions: [],
			fileChanges: [],
			removedFunctions: [],
			gaps: ["authority-changed"],
		});
		const indexChanged = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			baseline,
			"target.ts:target",
			signal,
			async () => {
				git("add", "target.ts");
				return true;
			},
		);
		expect(indexChanged.capturedAt).toBeUndefined();
		expect(indexChanged).toMatchObject({
			callers: [],
			changedFunctions: [],
			fileChanges: [],
			gaps: ["worktree-changed"],
		});
		const switched = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			baseline,
			"target.ts:target",
			signal,
			async () => {
				git("switch", "-c", "different-checkout-branch");
				return true;
			},
		);
		expect(switched).toMatchObject({
			callers: [],
			changedFunctions: [],
			gaps: ["worktree-changed"],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each([
	["default-exported arrow", (value: number) => `export default () => ${value};`],
	[
		"private class method",
		(value: number) => `export class Task { #value() { return ${value}; } }`,
	],
] as const)("uses the saved selector when a %s changes", async (_form, definition) => {
	const { directory, git, write, analyzer } = fixture();
	try {
		const source = (value: number) =>
			'import { target } from "./target";\n' +
			definition(value) +
			"\nexport function seededCaller() { return target(); }\n";
		write("target.ts", "export function target() { return 1; }\n");
		write("definitions.ts", source(1));
		git("add", ".");
		git("commit", "-m", "start definition fixture");
		write("definitions.ts", source(2));
		const identity = resolveLocalCheckout(directory, analyzer.reader);
		if (identity.kind !== "checkout") throw new Error("Fixture checkout was not verified");
		const signal = AbortSignal.timeout(25_000);
		const baseline = await captureHandoffEvidence(identity.checkout, analyzer, signal);
		expect(baseline).toMatchObject({
			dirty: [{ path: "definitions.ts", functions: [["seededCaller", expect.any(String)]] }],
			gaps: ["dirty-functions-omitted"],
		});
		write("definitions.ts", source(3));
		// Older dirty checkpoints could save the sibling digest without recording the gap.
		const result = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			{ ...baseline, gaps: [] },
			"target.ts:target",
			signal,
		);
		expect(result).toMatchObject({
			changedFunctions: [],
			fileChanges: [{ path: "definitions.ts", unstaged: true }],
			callers: [
				{
					file: "definitions.ts",
					name: "seededCaller",
					targetUid: `${identity.checkout.repoSlug}:target.ts:target`,
					...(analyzer.oneHopCallersV1 && { callLines: [3] }),
				},
			],
			gaps: ["dirty-functions-omitted"],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("queries each changed target even when the authored selector names an unchanged function", async () => {
	const { directory, git, write, analyzer } = fixture();
	try {
		const targets = (value: number) =>
			`export function first() { return ${value}; }\nexport function second() { return ${value}; }\n`;
		write("targets.ts", targets(1));
		write("stable.ts", "export function stable() { return 1; }\n");
		write("duplicate.ts", "export function first() { return 1; }\n");
		write(
			"caller.ts",
			'import { first, second } from "./targets";\n' +
				'import { stable } from "./stable";\n' +
				"export function seededCaller() { return first() + second(); }\n" +
				"export function unrelatedCaller() { return stable(); }\n",
		);
		git("add", ".");
		git("commit", "-m", "start caller fixture");
		write("targets.ts", targets(2));
		const identity = resolveLocalCheckout(directory, analyzer.reader);
		if (identity.kind !== "checkout") throw new Error("Fixture checkout was not verified");
		const signal = AbortSignal.timeout(25_000);
		const baseline = await captureHandoffEvidence(identity.checkout, analyzer, signal);
		write("targets.ts", targets(3));
		const result = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			baseline,
			"stable.ts:stable",
			signal,
		);
		expect(result).toMatchObject({
			changedFunctions: ["targets.ts:first", "targets.ts:second"],
			callers: [
				{ name: "seededCaller", targetUid: `${identity.checkout.repoSlug}:targets.ts:first` },
				{ name: "seededCaller", targetUid: `${identity.checkout.repoSlug}:targets.ts:second` },
			],
			gaps: [],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("finds new saved edits, stages, and renamed targets without reclassifying old stages", async () => {
	const { directory, git, write, analyzer } = fixture();
	try {
		const definition = (name: string, value: string) =>
			`export function ${name}() { return "${value}"; }\n`;
		write("source.ts", definition("source", "café"));
		write("before.ts", definition("moved", "before"));
		write("mixed.ts", definition("mixed", "committed"));
		write("app.min.js", "const asset = 1;\n");
		git("add", ".");
		git("commit", "-m", "start saved-source fixture");
		write("mixed.ts", definition("mixed", "staged at capture"));
		git("add", "mixed.ts");
		write("mixed.ts", definition("mixed", "saved at capture"));
		const identity = resolveLocalCheckout(directory, analyzer.reader);
		if (identity.kind !== "checkout") throw new Error("Fixture checkout was not verified");
		const signal = AbortSignal.timeout(25_000);
		const baseline = await captureHandoffEvidence(identity.checkout, analyzer, signal);
		expect(baseline.gaps).toEqual([]);
		write("source.ts", definition("source", "après"));
		write("mixed.ts", definition("mixed", "saved after capture"));
		write("new.ts", definition("fresh", "untracked"));
		git("mv", "before.ts", "after.ts");
		const result = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			baseline,
			"before.ts:moved",
			signal,
		);
		expect(result).toMatchObject({
			changedFunctions: [
				"after.ts:moved",
				"before.ts:moved",
				"mixed.ts:mixed",
				"new.ts:fresh",
				"source.ts:source",
			],
			removedFunctions: ["before.ts:moved"],
			fileChanges: [
				{ path: "after.ts", staged: true, unstaged: false, untracked: false, committed: false },
				{ path: "before.ts", staged: true, unstaged: false, untracked: false, committed: false },
				{ path: "mixed.ts", staged: false, unstaged: true, untracked: false, committed: false },
				{ path: "new.ts", staged: false, unstaged: false, untracked: true, committed: false },
				{ path: "source.ts", staged: false, unstaged: true, untracked: false, committed: false },
			],
			callers: [],
			gaps: analyzer.oneHopCallersV1 ? ["caller-analysis-incomplete"] : [],
		});
		const oldBaseline = {
			...baseline,
			dirty: baseline.dirty.map(({ indexEntry: _indexEntry, ...file }) => file),
		};
		const legacy = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			oldBaseline,
			undefined,
			signal,
		);
		expect(legacy.changedFunctions).toEqual(result.changedFunctions);
		expect(legacy.fileChanges).toContainEqual({
			path: "mixed.ts",
			staged: null,
			unstaged: true,
			untracked: false,
			committed: false,
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each([
	false,
	true,
])("finds Git layer changes with unchanged saved bytes (unborn %s)", async (unborn) => {
	const { directory, git, write, analyzer } = fixture();
	try {
		const source = (value: number) => `export const value = () => ${value};\n`;
		for (const path of ["staged.ts", "committed.ts", "old-stage.ts", "old-save.ts", "unstaged.ts"])
			write(path, source(1));
		git("add", ".");
		if (!unborn) git("commit", "-m", "start Git layer fixture");
		write("old-stage.ts", source(2));
		git("add", "old-stage.ts");
		write("old-stage.ts", source(3));
		write("old-save.ts", source(2));
		write("unstaged.ts", source(2));
		git("add", "unstaged.ts");
		const identity = resolveLocalCheckout(directory, analyzer.reader);
		if (identity.kind !== "checkout") throw new Error("Fixture checkout was not verified");
		const signal = AbortSignal.timeout(25_000);
		const baseline = await captureHandoffEvidence(identity.checkout, analyzer, signal);

		if (unborn) git("rm", "--cached", "--", "unstaged.ts");
		else git("reset", "HEAD", "--", "unstaged.ts");
		write("committed.ts", source(2));
		git("add", "committed.ts", "old-save.ts");
		git("commit", "-m", "commit new and preexisting content");
		write("committed.ts", source(1));
		write("staged.ts", source(2));
		write("index-only.ts", source(1));
		git("add", "staged.ts", "index-only.ts");
		write("staged.ts", source(1));
		rmSync(join(directory, "index-only.ts"));
		const result = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			baseline,
			undefined,
			signal,
		);
		expect(result).toMatchObject({
			changedFunctions: [],
			removedFunctions: [],
			callers: [],
			fileChanges: [
				{ path: "committed.ts", staged: false, unstaged: true, untracked: false, committed: true },
				{ path: "index-only.ts", staged: true, unstaged: true, untracked: false, committed: false },
				{ path: "staged.ts", staged: true, unstaged: true, untracked: false, committed: false },
				{
					path: "unstaged.ts",
					staged: false,
					unstaged: !unborn,
					untracked: unborn,
					committed: false,
				},
			],
			gaps: unborn ? ["unborn-head"] : [],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("reports missing legacy index evidence when new staging could be preexisting dirt", async () => {
	const { directory, git, write, analyzer } = fixture();
	try {
		const save = (value: number) => write("mixed.ts", `export const value = () => ${value};\n`);
		save(1);
		git("add", "mixed.ts");
		git("commit", "-m", "start legacy index fixture");
		save(2);
		git("add", "mixed.ts");
		save(3);
		const identity = resolveLocalCheckout(directory, analyzer.reader);
		if (identity.kind !== "checkout") throw new Error("Fixture checkout was not verified");
		const signal = AbortSignal.timeout(25_000);
		const baseline = await captureHandoffEvidence(identity.checkout, analyzer, signal);
		const legacy = {
			...baseline,
			dirty: baseline.dirty.map(({ indexEntry: _indexEntry, ...file }) => file),
		};
		save(4);
		git("add", "mixed.ts");
		save(3);
		const result = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			legacy,
			undefined,
			signal,
		);
		expect(result).toMatchObject({
			fileChanges: [],
			changedFunctions: [],
			gaps: ["history-unavailable"],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("reports unsupported function parsing and missing capture history without inventing a delta", async () => {
	const { directory, git, write, analyzer } = fixture();
	try {
		write("other.py", "def other():\n    return 1\n");
		write("target.ts", "export const target = () => 1;\n");
		git("add", ".");
		git("commit", "-m", "start gap fixture");
		const identity = resolveLocalCheckout(directory, analyzer.reader);
		if (identity.kind !== "checkout") throw new Error("Fixture checkout was not verified");
		const signal = AbortSignal.timeout(25_000);
		const baseline = await captureHandoffEvidence(identity.checkout, analyzer, signal);
		write("other.py", "def other():\n    return 2\n");
		write("target.ts", "export const target = () => 2;\n");
		const parsed = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			baseline,
			undefined,
			signal,
		);
		expect(parsed).toMatchObject({
			changedFunctions: ["target.ts:target"],
			gaps: ["source-parser-unsupported"],
		});
		const missing = await resumeHandoffEvidence(
			identity.checkout,
			analyzer,
			{ ...baseline, head: "9".repeat(40) },
			"target.ts:removed",
			signal,
		);
		expect(missing).toMatchObject({
			changedFunctions: [],
			callers: [],
			gaps: ["history-unavailable", "caller-target-unavailable"],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
