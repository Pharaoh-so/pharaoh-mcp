/** One real checkout exercises native review state and actual Vitest differential proofs. */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as review from "../project-memory/change-review.mjs";
import { runChangeReview } from "../project-memory/change-review-proof.mjs";
import { memoryActivePath, memoryClientRoot } from "../project-memory/client-settings.mjs";
import { updateUserHooks } from "../project-memory/hook-config.mjs";
import { setChangeReview } from "../project-memory/preferences.mjs";

vi.setConfig({ testTimeout: 60000 });
let home: string, root: string, runId: string, reviewTurn: string | undefined;
const completionId = "18ce9ec5-67be-4f58-b702-1b14c2850747";
let options: Parameters<typeof review.beginReviewTurn>[1];
let input: Record<string, unknown>;
const source = "src/total.js",
	testFile = "tests/discount.test.ts",
	regression = "tests/existing.test.ts";
const name = "discount retains ten percent";
const good = "export function total(price) { return price * .9; }\n";
const content = (...texts: string[]) => texts.map((text) => ({ type: "text", text }));
const graphAnswer = "# Blast Radius: total\nCaller: src/checkout.js";
const warning =
	"Pharaoh: automatic memory-hook repair was skipped because this session has no matching managed activation.";
const testProgram = (title: string, assertion: string, skip = false) =>
	`import { expect, it } from "vitest"; import { total } from "../src/total.js"; it${skip ? ".skip" : ""}(${JSON.stringify(title)}, () => { ${assertion} });\n`;
const test = testProgram(name, "expect(total(100)).toBe(90)");
const conditional = (suite: string) => suite.replace("it(", "if (total(100) === 99) it(");
const overclaim = "all ignored source files are now recovered across every parser language";
const beforeArgs = Object.entries({
	test: testFile,
	name,
	finding: overclaim,
	repair: source,
	regression,
}).flatMap(([key, value]) => [`--${key}`, value]);
const put = (path: string, text: string) => fs.writeFileSync(join(root, path), text);
const json = (path: string, value?: unknown) =>
	value === undefined
		? JSON.parse(fs.readFileSync(path, "utf8"))
		: fs.writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
const event = (extra = {}) => ({ ...input, cwd: root, ...extra });
const stop = (extra = {}) =>
	review.reviewStop(event({ hook_event_name: "Stop", ...extra }), options);
const run = () => review.readReviewRun(options.directory, runId);
const args = (operation: string, extra: string[] = []) => [
	operation,
	runId,
	"--directory",
	options.directory,
	...extra,
];
const command = (operation: string, extra: string[] = [], cwd = root) =>
	runChangeReview(args(operation, extra), { cwd });
const commit = () => {
	git("add", ".");
	git("-c", "user.email=f@x", "-c", "user.name=f", "commit", "-qm", "fixture");
};
const proofScript = fileURLToPath(
	new URL("../project-memory/change-review-proof.mjs", import.meta.url),
);
// Use the installed copy in both the pnpm workspace and the standalone npm export.
const vitestDependencies = dirname(
	dirname(fs.realpathSync(createRequire(import.meta.url).resolve("vitest/package.json"))),
);
function graph(parts = [graphAnswer], tool = "get_blast_radius", extra = {}) {
	review.observeReviewTool(
		event({
			hook_event_name: "PostToolUse",
			tool_name: `mcp__pharaoh__${tool}`,
			tool_input: { repo: "owner/repo" },
			mcp_server: { name: "pharaoh", source: "dynamic" },
			tool_response: [
				...content(...parts),
				{ type: "resource_link", name: "Trace", uri: "ui://pharaoh/trace" },
			],
			...extra,
		}),
		options,
	);
}
function bindAtBoundary(
	boundary: ReturnType<typeof review.completionBoundary>,
	extra = {},
	bindOptions = options,
) {
	return review.bindCompletionTurn(
		event({
			completion_turn_id: completionId,
			previous_review_turn: boundary?.previousReviewTurn,
			retry_token: boundary?.retryToken,
			...extra,
		}),
		bindOptions,
	);
}
function turnRecord() {
	const paths = fs
		.readdirSync(options.directory)
		.filter((name) => /^turn-[a-f0-9]{64}\.json$/.test(name));
	expect(paths).toHaveLength(1);
	return join(options.directory, paths[0]);
}
function reserve(recoverFirstScan = false) {
	const boundary = review.completionBoundary(event(), options);
	if (recoverFirstScan) git("update-index", "--assume-unchanged", source);
	const classic = review.beginReviewTurn(event(), options);
	if (recoverFirstScan) {
		expect(classic).toBeUndefined();
		git("update-index", "--no-assume-unchanged", source);
	}
	const binding = bindAtBoundary(boundary);
	if (recoverFirstScan) expect(binding?.recovered).toBe(true);
	reviewTurn = binding?.reviewTurn;
	put(source, "export function total(price) { return price - 1; }\n");
	const cue = stop();
	runId = cue?.reason.match(/snapshot '([a-f0-9-]{36})'/)?.[1] ?? "";
	return boundary?.retryToken;
}
const consumeByRetry = (retryToken: unknown, extra = {}) =>
	review.consumeReviewReceipt(
		event({ completion_turn_id: completionId, retry_token: retryToken, ...extra }),
		options,
	);
async function prepare(contents = test, observe = true) {
	reserve();
	await command("snapshot");
	if (observe) graph();
	put(testFile, contents);
}
async function before(contents = test) {
	await prepare(contents);
	return command("before", beforeArgs);
}

beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pharaoh-review-")));
	root = join(home, "repo");
	runId = "";
	fs.mkdirSync(join(root, "src"), { recursive: true });
	fs.mkdirSync(join(root, "tests"));
	const files = {
		".gitignore": "node_modules/\n",
		"package.json": '{"type":"module"}',
		[source]: "export function total(price) { return price; }\n",
		"tests/helper.js": "export const expected = 90;",
		"src/expectations.js": "export const expected = 90;",
		[regression]: testProgram("nonnegative", "expect(total(100)).toBeGreaterThan(0)"),
	};
	for (const [path, text] of Object.entries(files)) put(path, text);
	git("init", "-q");
	commit();
	fs.symlinkSync(vitestDependencies, join(root, "node_modules"), "dir");
	setChangeReview(true, home);
	input = { session_id: "native-session" };
	options = {
		client: "claude-code",
		target: { root, repo: "owner/repo" },
		directory: review.changeReviewDirectory(join(home, ".pharaoh")),
		home,
	};
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it("supports native-ID-free turns and requests at most one review after an edit", () => {
	const nonce = review.beginReviewTurn(event(), options);
	expect(nonce).toMatch(/^[a-f0-9-]{36}$/);
	expect(review.reviewTurnInput(event(), options).prompt_id).toBe(nonce);
	expect(stop()).toBeUndefined();
	put(source, good);
	expect(stop()?.decision).toBe("block");
	expect(stop()).toBeUndefined();
	expect(stop({ stop_hook_active: true })).toBeUndefined();
});
it.each([
	undefined,
	"native-prompt",
])("recovers the pre-edit checkout after a failed first scan with prompt ID %s", (promptId) => {
	// The user's uncommitted source differs from HEAD before either hook runs.
	put(source, good);
	const original = review.reviewManifest(root).codeFingerprint;
	const boundary = review.completionBoundary(event(), options);
	expect(boundary).toMatchObject({ previousReviewTurn: null, retryToken: expect.any(String) });
	git("update-index", "--assume-unchanged", source);
	expect(review.beginReviewTurn(event({ prompt_id: promptId }), options)).toBeUndefined();
	git("update-index", "--no-assume-unchanged", source);
	for (const invalid of [
		{ retry_token: undefined },
		{ retry_token: "malformed" },
		{ retry_token: completionId },
		{ prompt_id: "different-prompt" },
		{ session_id: "different-session" },
	]) {
		expect(bindAtBoundary(boundary, invalid)).toBeUndefined();
	}
	const binding = bindAtBoundary(boundary);
	expect(binding).toEqual({
		reviewTurn: expect.any(String),
		recovered: true,
		...(promptId ? {} : { needsCaptureNonce: true }),
	});
	expect(json(turnRecord())).toMatchObject({
		baseline: original,
		completionTurn: completionId,
		turn: binding?.reviewTurn,
	});
	expect(review.reviewTurnInput(event(), options).prompt_id).toBe(promptId ?? binding?.reviewTurn);
	expect(bindAtBoundary(boundary)).toEqual({ reviewTurn: binding?.reviewTurn });
	expect(
		bindAtBoundary(boundary, { completion_turn_id: "48a13dcb-b6c4-4aad-ad6e-257fd65e5a36" }),
	).toBeUndefined();
	expect(stop()).toBeUndefined();
	git("restore", "--", source);
	expect(stop()?.decision).toBe("block");
	expect(stop()).toBeUndefined();
});
it.each(["locked", "malformed"])("keeps %s first-turn state untouched", (kind) => {
	const boundary = review.completionBoundary(event(), options);
	const path = turnRecord();
	if (kind === "locked") {
		fs.mkdirSync(`${path}.lock`, { mode: 0o700 });
		json(join(`${path}.lock`, `owner-${completionId}.json`), {
			pid: process.pid,
			createdAt: Date.now(),
		});
	} else {
		json(path, { ...json(path), retryPhase: "unknown" });
	}
	const before = fs.readFileSync(path);
	expect(review.completionBoundary(event(), options)).toBeUndefined();
	expect(review.beginReviewTurn(event(), options)).toBeUndefined();
	expect(bindAtBoundary(boundary)).toBeUndefined();
	expect(fs.readFileSync(path)).toEqual(before);
});
it("spends a failed retry once and permits the next ordinary turn", () => {
	const first = review.completionBoundary(event(), options);
	expect(first?.retryToken).toBeTruthy();
	git("update-index", "--assume-unchanged", source);
	expect(review.beginReviewTurn(event(), options)).toBeUndefined();
	expect(bindAtBoundary(first)).toBeUndefined();
	git("update-index", "--no-assume-unchanged", source);
	expect(bindAtBoundary(first)).toBeUndefined();
	expect(review.reviewTurnInput(event(), options).prompt_id).toBeUndefined();
	const next = review.completionBoundary(event(), options);
	expect(next).toEqual({ previousReviewTurn: null });
	const nonce = review.beginReviewTurn(event(), options);
	expect(nonce).toBeTruthy();
	expect(bindAtBoundary(next)).toEqual({ reviewTurn: nonce });
});
it.each([
	"owner/repo",
	"new-owner/moved-repo",
])("lets the next prompt immediately review %s after an abandoned retry", (repo) => {
	options.now = Date.now();
	const abandoned = review.completionBoundary(event(), options);
	expect(abandoned?.retryToken).toBeTruthy();
	git("update-index", "--assume-unchanged", source);
	expect(review.beginReviewTurn(event({ prompt_id: "first" }), options)).toBeUndefined();
	git("update-index", "--no-assume-unchanged", source);
	options.target = { root, repo };
	const next = review.completionBoundary(event(), options);
	expect(next).toEqual({ previousReviewTurn: null });
	expect(bindAtBoundary(abandoned)).toBeUndefined();
	const nonce = review.beginReviewTurn(event({ prompt_id: "second" }), options);
	expect(nonce).toBeTruthy();
	expect(bindAtBoundary(abandoned)).toBeUndefined();
	expect(bindAtBoundary(next)).toEqual({ reviewTurn: nonce });
	put(source, good);
	expect(stop({ prompt_id: "first" })).toBeUndefined();
	expect(stop({ prompt_id: "second" })?.decision).toBe("block");
});
it("retires a successful first scan when its native bind never arrived", () => {
	const abandoned = review.completionBoundary(event(), options);
	expect(abandoned?.retryToken).toBeTruthy();
	const oldNonce = review.beginReviewTurn(event({ prompt_id: "first" }), options);
	expect(oldNonce).toBeTruthy();
	const next = review.completionBoundary(event(), options);
	expect(next).toEqual({ previousReviewTurn: null });
	expect(bindAtBoundary(abandoned)).toBeUndefined();
	const nonce = review.beginReviewTurn(event({ prompt_id: "second" }), options);
	expect(nonce).toBeTruthy();
	expect(nonce).not.toBe(oldNonce);
	expect(bindAtBoundary(abandoned)).toBeUndefined();
	expect(bindAtBoundary(next)).toEqual({ reviewTurn: nonce });
});
it.each(["skipped submit", "expired reservation"])("never recovers a %s", (reason) => {
	const now = Date.now();
	options.now = now;
	const boundary = review.completionBoundary(event(), options);
	expect(boundary?.retryToken).toBeTruthy();
	if (reason === "expired reservation") {
		git("update-index", "--assume-unchanged", source);
		expect(review.beginReviewTurn(event(), options)).toBeUndefined();
		git("update-index", "--no-assume-unchanged", source);
		options.now = now + 30_001;
	}
	// Skipped submit never reaches beginReviewTurn, even though the plugin saw the prompt.
	expect(bindAtBoundary(boundary)).toBeUndefined();
	put(source, good);
	expect(stop()).toBeUndefined();
});
it("binds only a nonce created after the native submit", () => {
	const bind = (previous: unknown, id = completionId) =>
		review.bindCompletionTurn(
			event({ previous_review_turn: previous, completion_turn_id: id }),
			options,
		);
	review.beginReviewTurn(event(), options);
	const old = review.completionBoundary(event(), options)?.previousReviewTurn;
	expect(bind(old)).toBeUndefined();
	const fresh = review.beginReviewTurn(event({ prompt_id: "fresh" }), options);
	expect(bind(old)?.reviewTurn).toBe(fresh);
	expect(bind(old)?.reviewTurn).toBe(fresh);
	expect(bind(old, "48a13dcb-b6c4-4aad-ad6e-257fd65e5a36")).toBeUndefined();
});
it.each([
	true,
	false,
])("prefers the enrolled local scope independent of first hook: global=%s", (globalFirst) => {
	const scope = { kind: "local" as const, root },
		local = { ...options, scope };
	setChangeReview(true, home, scope);
	json(memoryActivePath(memoryClientRoot(home), scope), { "claude-code": "f".repeat(64) });
	// Neither an orphaned activation nor settings pinned to another digest own this worktree.
	expect(review.beginReviewTurn(event(), options)).toBeTruthy();
	const configDirectory = join(root, ".claude");
	fs.mkdirSync(configDirectory, { mode: 0o700 });
	const bundle = join(memoryClientRoot(home), "f".repeat(64));
	fs.mkdirSync(bundle, { mode: 0o700 });
	const pinned = join(bundle, "pharaoh-memory-hook.mjs");
	fs.writeFileSync(pinned, "", { mode: 0o600 });
	const path = join(configDirectory, "settings.local.json");
	const install = (hook: string) =>
		json(
			path,
			updateUserHooks({}, "claude-code", hook, process.execPath, true, false, false, scope, true),
		);
	install(join(memoryClientRoot(home), "e".repeat(64), "pharaoh-memory-hook.mjs"));
	expect(review.beginReviewTurn(event(), options)).toBeTruthy();
	expect(review.beginReviewTurn(event(), local)).toBeUndefined();
	input.session_id = "scope-transition";
	const abandoned = review.completionBoundary(event(), options);
	expect(abandoned?.retryToken).toBeTruthy();
	git("update-index", "--assume-unchanged", source);
	expect(review.beginReviewTurn(event(), options)).toBeUndefined();
	git("update-index", "--no-assume-unchanged", source);
	install(pinned);
	const boundary = review.completionBoundary(event(), local);
	expect(boundary).toBeDefined();
	expect(bindAtBoundary(abandoned, {}, local)).toBeUndefined();
	const order = globalFirst ? [options, local] : [local, options];
	const nonces = order.map((opts) => review.beginReviewTurn(event(), opts));
	expect(nonces[globalFirst ? 0 : 1]).toBeUndefined();
	expect(nonces[globalFirst ? 1 : 0]).toBeTruthy();
	expect(bindAtBoundary(abandoned, {}, local)).toBeUndefined();
	expect(bindAtBoundary(boundary, {}, local)).toEqual({ reviewTurn: nonces[globalFirst ? 1 : 0] });
	expect(review.completionBoundary(event(), options)).toBeUndefined();
	setChangeReview(false, home, scope);
	expect(review.beginReviewTurn(event(), options)).toBeTruthy();
});
it("keeps review working across case-equivalent GitHub origin spellings", () => {
	const first = review.beginReviewTurn(event({ prompt_id: "first" }), options);
	expect(first).toBeTruthy();
	const path = turnRecord();
	// Existing installations persisted the spelling supplied by the remote.
	json(path, { ...json(path), repo: "Owner/Repo" });
	const recased = { ...options, target: { root, repo: "OWNER/REPO" } };
	const boundary = review.completionBoundary(event(), recased);
	expect(boundary).toEqual({ previousReviewTurn: first });
	const next = review.beginReviewTurn(event({ prompt_id: "next" }), recased);
	expect(next).toBeTruthy();
	expect(next).not.toBe(first);
	expect(bindAtBoundary(boundary)).toEqual({ reviewTurn: next });
	put(source, good);
	expect(stop({ prompt_id: "next" })?.decision).toBe("block");
});
it("requires matching native prompt, session and worktree identity", () => {
	input.prompt_id = "p1";
	review.beginReviewTurn(event(), options);
	put(source, good);
	for (const other of [{ prompt_id: "p2" }, { session_id: "other" }, { cwd: home }])
		expect(stop(other)).toBeUndefined();
	expect(stop()?.decision).toBe("block");
});
it("stays quiet for disabled review, documentation only and hidden index flags", () => {
	setChangeReview(false, home);
	expect(review.beginReviewTurn(event(), options)).toBeUndefined();
	setChangeReview(true, home);
	review.beginReviewTurn(event(), options);
	put("notes.md", "documentation only");
	expect(stop()).toBeUndefined();
	put(source, good);
	git("update-index", "--assume-unchanged", source);
	expect(stop()).toBeUndefined();
});
it("retries through an aliased subdirectory and delivers one verified receipt", async () => {
	await expect(before('import "../missing.js";')).rejects.toThrow("did not fail");
	put(testFile, test);
	const alias = join(home, "state-alias");
	fs.symlinkSync(dirname(options.directory), alias, "dir");
	const reproduction = await runChangeReview(
		["before", runId, "--directory", join(alias, "change-review"), ...beforeArgs],
		{ cwd: join(root, "src") },
	);
	expect(reproduction).toMatchObject({ status: "reproduced" });
	expect(reproduction).not.toHaveProperty("failure");
	put(source, good);
	const result = await command("after", [], join(root, "src"));
	expect(result.status).toBe("verified");
	const proof = json(String(result.proof));
	expect(result).not.toHaveProperty("finding");
	expect(proof).not.toHaveProperty("finding");
	expect([result, proof, run()].map((record) => JSON.stringify(record)).join("")).not.toContain(
		overclaim,
	);
	expect(proof.before.failure).toBe(true);
	expect(proof.after.pass).toBe(true);
	expect(fs.existsSync(join(options.directory, `files-${runId}`))).toBe(false);
	const ordinaryToken = json(turnRecord()).retryToken;
	expect(ordinaryToken).toBeTruthy();
	expect(consumeByRetry(ordinaryToken)).toBeUndefined();
	const consume = (extra = {}) =>
		review.consumeReviewReceipt(
			event({ completion_turn_id: completionId, review_turn: reviewTurn, ...extra }),
			options,
		);
	for (const other of [
		{ session_id: "other" },
		{ prompt_id: "other" },
		{ completion_turn_id: undefined },
		{ review_turn: "stale" },
	])
		expect(consume(other)).toBeUndefined();
	const witness = fs.readFileSync(String(result.proof));
	fs.appendFileSync(String(result.proof), " ");
	expect(consume()).toBeUndefined();
	fs.writeFileSync(String(result.proof), witness);
	// This actual Vitest argv exceeds capture's 120-character limit.
	expect(review.takeReviewCaptureCheck(event(), options)).toBeUndefined();
	const verified = run();
	const receipt = verified.receipt as Record<string, unknown>;
	// Independently exercise capture's optional, already-sanitized check branch.
	review.writeReviewRun(options.directory, {
		...verified,
		receipt: { ...receipt, command: "npm test" },
	});
	expect(review.takeReviewCaptureCheck(event(), options)?.check).toBe("npm test");
	expect(review.takeReviewCaptureCheck(event(), options)).toBeUndefined();
	review.writeReviewRun(options.directory, verified);
	setChangeReview(false, home);
	expect(consume()).toBeUndefined();
	setChangeReview(true, home);
	put(source, "export const changed = true;");
	expect(consume()).toBeUndefined();
	put(source, good);
	expect(consume()?.message).toBe(
		`Pharaoh reproduced a failing test in ${testFile}. The same test passed after the fix. Proof: ${result.proof}`,
	);
	expect(consume()).toBeUndefined();
});
it.each([
	"tests/discount (sale).test.ts",
	`tests/ghp_${"a".repeat(18)}.test.ts`,
])("delivers one receipt for an older proof after a lost recovery response, ignoring its finding and safely omitting %s", async (unusual) => {
	const token = reserve(true);
	expect(token).toBeTruthy();
	expect(consumeByRetry(token)).toBeUndefined();
	await command("snapshot");
	graph();
	put(unusual, test);
	expect(
		(
			await command("before", [
				"--test",
				unusual,
				"--name",
				name,
				"--repair",
				source,
				"--regression",
				regression,
			])
		).status,
	).toBe("reproduced");
	expect(consumeByRetry(token)).toBeUndefined();
	put(source, good);
	const verified = await command("after");
	expect(verified.status).toBe("verified");
	expect(json(String(verified.proof))).toMatchObject({
		before: { failure: true },
		after: { pass: true },
	});
	for (const other of [
		{ retry_token: completionId },
		{ completion_turn_id: "48a13dcb-b6c4-4aad-ad6e-257fd65e5a36" },
		{ review_turn: reviewTurn },
		{ session_id: "another-session" },
	])
		expect(consumeByRetry(token, other)).toBeUndefined();
	// Version 0.3.97 kept the editable headline in both the run and its byte-bound proof.
	const oldRun = run();
	const proofPath = String(verified.proof);
	const oldProof = JSON.stringify({ ...json(proofPath), finding: overclaim });
	fs.writeFileSync(proofPath, oldProof);
	review.writeReviewRun(options.directory, {
		...oldRun,
		finding: overclaim,
		receipt: {
			...(oldRun.receipt as Record<string, unknown>),
			proofHash: createHash("sha256").update(oldProof).digest("hex"),
		},
	});
	expect(consumeByRetry(token)?.message).toBe(
		`Pharaoh reproduced a failing test. The same test passed after the fix. Proof: ${proofPath}`,
	);
	expect(consumeByRetry(token)).toBeUndefined();
	expect(
		review.consumeReviewReceipt(
			event({ completion_turn_id: completionId, review_turn: reviewTurn }),
			options,
		),
	).toBeUndefined();
});
it.each([
	["absent graph", "before", "No successful Pharaoh", undefined],
	["early production edit", "before", "Production changed before", source],
	["unlisted test helper", "before", "unlisted test-side", "tests/helper.js"],
	["changed reproduced test", "after", "inputs changed", testFile],
	["unlisted source helper", "after", "unlisted source inputs changed", "src/expectations.js"],
])("rejects %s", async (_, phase, message, path) => {
	await prepare(test, path !== undefined);
	if (phase === "after") {
		await command("before", beforeArgs);
		put(source, good);
	}
	if (path) put(path, "// changed input");
	await expect(command(phase, phase === "before" ? beforeArgs : [])).rejects.toThrow(message);
	expect(run().phase).toBe(phase === "after" ? "reproduced" : "snapshotted");
});
it.each([
	["loader error", 'import "../missing.js";\n'],
	["skipped assertion", testProgram(name, "", true)],
	["unrelated assertion", testProgram("different", "expect(1).toBe(2)")],
])("does not count %s as the selected behavior", async (_, contents) => {
	await expect(before(contents)).rejects.toThrow("did not fail the selected behavioral assertion");
	expect(run().phase).toBe("snapshotted");
});
it("records only post-snapshot native-array provenance and preserves valid footer answers", async () => {
	reserve();
	graph();
	expect(run().graph).toBeUndefined();
	await command("snapshot");
	const commit = "0123456789012345678901234567890123456789";
	const refreshedAt = "2026-11-19T12:00:00Z";
	graph([`Indexed commit: ${commit}\nLast refreshed: ${refreshedAt}`, graphAnswer]);
	expect(run().graph).toMatchObject({
		scope: "hosted-default-branch",
		indexedCommit: commit,
		refreshedAt,
	});
	// Beside the desktop app's own copy, the lookup goes to the readiness tool.
	for (const tool of ["get_blast_radius", "pharaoh_local_worktree_status"]) {
		graph(["Scope: local saved worktree", graphAnswer], tool);
		expect(run().graph).toMatchObject({
			tool: expect.stringContaining(tool),
			scope: "local-saved-worktree",
			indexedCommit: null,
			refreshedAt: null,
		});
	}
	// Its connection check answers nothing about the code.
	graph(["Pharaoh can analyze saved files in this worktree."], "pharaoh_local_worktree_status");
	expect(run().graph).toMatchObject({ scope: "local-saved-worktree" });
	for (const [tool, footer] of [
		["get_blast_radius", warning],
		["pharaoh_recon", `No matching functions found.\n${warning}`],
		["get_blast_radius", "Upgrade your plan to Pro for more coverage."],
	]) {
		graph([graphAnswer, footer], tool);
		expect(run().graph).toMatchObject({
			tool: `mcp__pharaoh__${tool}`,
			scope: "hosted-default-branch",
		});
	}
});

it.each([
	"commit",
	"restore",
	"remove new",
	"raw bytes",
])("sees %s source changes during the turn", (kind) => {
	if (kind === "remove new") put("src/new.js", "export const added = 1;");
	review.beginReviewTurn(event(), options);
	if (kind === "remove new") fs.unlinkSync(join(root, "src/new.js"));
	else {
		put(source, kind === "raw bytes" ? "export function total(price) { return price; }\r\n" : good);
		if (kind === "commit") {
			commit();
		}
	}
	expect(stop()?.decision).toBe("block");
});
it.each([
	"assertion",
	"regression",
])("rejects a repaired run omitting the exact %s", async (missing) => {
	if (missing === "regression") {
		put(regression, conditional(testProgram("existing", "expect(true).toBe(true)")));
		commit();
	}
	const disappearing = `${conditional(test)} else it("other", () => expect(true).toBe(true));`;
	await before(missing === "assertion" ? disappearing : test);
	put(source, good);
	await expect(command("after")).rejects.toThrow(
		missing === "assertion" ? "identical assertion" : "regression suite",
	);
});
it("recovers only dead owned locks and refuses live workspace dependency links", async () => {
	reserve();
	const lock = join(options.directory, `operation-${runId}.lock`);
	fs.mkdirSync(lock, { mode: 0o700 });
	const ownerPath = join(lock, `owner-${runId}.json`);
	json(ownerPath, {
		owner: runId,
		pid: process.pid,
		reviewId: runId,
		createdAt: Date.now() - 2000,
	});
	await expect(command("snapshot")).rejects.toThrow("already running");
	json(ownerPath, { ...json(ownerPath), pid: 2147483647 });
	expect((await command("snapshot")).status).toBe("snapshotted");
	fs.unlinkSync(join(root, "node_modules"));
	fs.mkdirSync(join(root, "node_modules"));
	fs.symlinkSync(join(root, "src"), join(root, "node_modules", "workspace"));
	input.prompt_id = "new";
	put(source, good);
	reserve();
	await expect(command("snapshot")).rejects.toThrow("workspace dependency");
});

it("refuses a dependency rewritten after the snapshot with its size and modification time kept", async () => {
	// This breaks when the dependency identity reads only size and mtime: the rewrite keeps both.
	fs.unlinkSync(join(root, "node_modules"));
	const dependency = join(root, "node_modules", "dep", "index.js");
	fs.mkdirSync(dirname(dependency), { recursive: true });
	fs.writeFileSync(dependency, "export const a = 1;\n");
	fs.utimesSync(dependency, 1e9, 1e9);
	await prepare();
	expect(run().phase).toBe("snapshotted");
	fs.writeFileSync(dependency, "export const a = 2;\n");
	fs.utimesSync(dependency, 1e9, 1e9);
	await expect(command("before", beforeArgs)).rejects.toThrow("dependencies changed");
});
it("recovers an interrupted empty lock and cancels the owned test process after parent death", async () => {
	reserve();
	const lock = join(options.directory, `operation-${runId}.lock`);
	fs.mkdirSync(lock, { mode: 0o700 });
	fs.utimesSync(lock, 1, 1);
	await command("snapshot");
	graph();
	const marker = join(home, "child-pid");
	put(
		testFile,
		`import { writeFileSync } from "node:fs"; import { it } from "vitest"; writeFileSync(${JSON.stringify(marker)}, String(process.pid)); it(${JSON.stringify(name)}, async () => { await new Promise(() => {}); });`,
	);
	const child = spawn(process.execPath, [proofScript, ...args("before", beforeArgs)], {
		cwd: root,
		stdio: "ignore",
	});
	const closed = new Promise((done) => child.once("close", done));
	try {
		await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 15000 });
		const pid = Number(fs.readFileSync(marker, "utf8"));
		child.kill("SIGKILL");
		await closed;
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10000 });
		await new Promise((done) => setTimeout(done, 1100));
		put(testFile, test);
		expect((await command("before", beforeArgs)).status).toBe("reproduced");
	} finally {
		child.kill("SIGKILL");
	}
});

it.each([
	...[
		'No functions matching "missing" found.',
		"No matching functions found.",
		"Trial expired. Upgrade your plan to continue.",
		"This needs Pro: the account is limited. get_codebase_map still answers for this repo.",
	].map((text) => ({
		tool_name: "mcp__pharaoh__search_functions",
		tool_response: content(text),
	})),

	{ tool_input: { repo: "repo" } },
	{ tool_name: "mcp__other__get_blast_radius" },
	{ mcp_server: { name: "other" } },
	{
		tool_response: {
			content: content(graphAnswer),
			structuredContent: { status: "upgrade_required" },
		},
	},
	{
		tool_response: content(graphAnswer, '{"error":"trial expired"}'),
	},
])("rejects mismatched or refused graph result %j", async (extra) => {
	await prepare(test, false);
	graph([graphAnswer], "get_blast_radius", extra);
	expect(run().graph).toBeUndefined();
});
