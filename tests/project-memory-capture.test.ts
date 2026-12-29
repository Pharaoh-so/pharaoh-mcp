/**
 * Automatic capture (project-memory/capture.mjs): a turn saves only when it edited code
 * and a check then passed; the agent is asked once; the procedure comes from observed
 * events only. VISION.md § Memory saves what a turn proved, without asking.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as capture from "../project-memory/capture.mjs";
import * as turn from "../project-memory/execute-turn.mjs";
import {
	memoryCue,
	memoryLockGeneration,
	memoryOff,
	primeAnchoredMemory,
	recordMemoryLock,
	refreshAnchoredMemory,
	retrievalLocked,
} from "../project-memory/graph-cues.mjs";
import {
	PilotError,
	requestMemory,
	requestMemoryReadiness,
} from "../project-memory/memory-api.mjs";
import * as preferences from "../project-memory/preferences.mjs";
import { captureGuard, checkoutMemoryHint } from "../project-memory/user-target.mjs";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import {
	readCredentials,
	saveAuthorizedCredentials,
	writeCredentials,
} from "../src/credentials.js";
import { DEFAULT_SERVER, memoryDigest, tokenToCredentials } from "../src/helpers.js";
import { updateMemoryHint } from "../src/memory-hint.js";
import { bindRuntimeSignIn } from "../src/runtime-command.js";

vi.mock("../runtime/pharaoh-tls.mjs", () => ({ pharaohFetch: vi.fn() }));

const repo = "Pharaoh-so/fixture";
const undo = (request: ReturnType<typeof vi.fn>) => capture.undoLastCapture({ request, home });
const captureOff = () => preferences.setMemoryCapture(false, home);
const memorySession = "8b24e18d-4541-4da3-941e-ce145b7cb53e";
let credentials: ReturnType<typeof signIn>;
const binding = { client: "codex", sessionRef: "a".repeat(64) } as const;
let home: string;
let root: string;
let directory: string;
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args]);
const commit = (...args: string[]) =>
	git("-c", "user.email=f@x", "-c", "user.name=f", "commit", "-q", ...args, "-m", "fixture");

type Client = "claude-code" | "codex";
function context(client: Client, session: string, turn: string, ref = "a") {
	const field = client === "codex" ? "turn_id" : "prompt_id";
	const binding = { client, sessionRef: ref.repeat(64) };
	return {
		input: { session_id: session, cwd: root, [field]: turn },
		options: { client, target: { root, repo }, directory, memorySession, binding },
	};
}

beforeEach(() => {
	home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pharaoh-capture-")));
	root = join(home, "repo");
	fs.mkdirSync(join(root, "src"), { recursive: true });
	fs.writeFileSync(join(root, "src/math.js"), "export const median = () => 0;\n");
	git("init", "-q");
	commit("--allow-empty");
	git("remote", "add", "origin", `https://github.com/${repo}.git`);
	credentials = signIn();
	directory = capture.captureDirectory(join(home, ".pharaoh", "project-memory-client"));
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

type Event = Record<string, unknown>;
function run(client: Client, events: Event[], launch = vi.fn()) {
	const id = client === "codex" ? "turn-1" : "prompt-1";
	const { input: identity, options } = context(client, `session-${client}`, id);
	const outputs = events.map((event) => {
		const input = { ...identity, ...event };
		if (event.hook_event_name !== "Stop") return capture.recordToolEvent(input, options);
		return capture.stopDecision(input, { ...options, launch });
	});
	return { outputs, launch };
}

const bash = (command: string, extra = {}) => ({
	hook_event_name: "PostToolUse",
	tool_name: "Bash",
	tool_input: { command },
	tool_response: { stdout: "", stderr: "", interrupted: false },
	...extra,
});
const edit = (path: string) => ({
	hook_event_name: "PostToolUse",
	tool_name: "Edit",
	tool_input: { file_path: join(root, path) },
	tool_response: { filePath: join(root, path) },
});
/** An edit in Codex, whose shell events report no exit status. */
const patch = {
	hook_event_name: "PostToolUse",
	tool_name: "apply_patch",
	tool_input: { command: "*** Begin Patch\n*** Update File: src/math.js\n@@\n*** End Patch" },
	tool_response: "Exit code: 0\nOutput:\nSuccess. Updated the following files:\nM src/math.js\n",
};
const stop = (message?: string) => ({
	hook_event_name: "Stop",
	stop_hook_active: message !== undefined,
	last_assistant_message: message,
});
const note =
	"Fixed it.\n\nPharaoh memory: Sort numbers with a comparator in median.\nWhy: Default sort compares text, so 10 sorted before 9.";

const vitest = "node node_modules/vitest/vitest.mjs run tests/check.test.ts";
const workspace = "cd packages/api && pnpm test -- --run";
const clean = (command: string) => ({ command, piped: false });
const test = clean("npm test");
const piped = { ...test, piped: true };
const filtered = { ...piped, narrowed: true };

it.each([
	["npm test", test],
	[vitest, clean(vitest)],
	["npm test 2>&1 | tail -30", piped],
	['npm test 2>&1 | grep -E "^# (pass|fail)"', filtered],
	["npm test | head -20", filtered],
	["npm ci && npm test", test],
	["CI=1 GITHUB_TOKEN=ghp_Zx81kLm2Qp9vRt7Yw3Nb npm test", test],
	["npm test && npm run lint", { ...clean("npm run lint"), others: "unclear" }],
	[workspace, clean(workspace)],
	["npm test && git diff --check", test],
	["pytest -q", clean("cd server && pytest -q"), "server"],
	["node_modules/.bin/vitest run", clean("node_modules/.bin/vitest run")],
	["npx vitest run --root=./api 'src/a b'", clean("npx vitest run --root=./api 'src/a b'")],
	["cd ROOT/src && npm test", clean("cd src && npm test")],
	["cd 'ROOT' && npm test", test, "src"],
	["cd src && npm test", clean("cd src && npm test"), "src"],
] as const)("keeps only a provable check from %j", (command, expected, prefix = "") => {
	const local = command.includes("ROOT") || prefix === "src" ? root : undefined;
	expect(capture.checkCommand(command.replace("ROOT", root), prefix, local)).toEqual(expected);
});

it.each([
	"node scripts/arbitrary.mjs",
	"npm test -- --password=hunter2hunter2",
	"pytest --key 9f8e7d6c5b4a39281706f5e4d3c2b1a0",
	"npm test -- --reporter=sk-proj-abcdefghijklmnopqrstu",
	"npm test | grep -v fail",
	"npm test || true",
	"npm test; echo done",
	"cd /tmp/x && npm test",
	"pnpm vitest run --token=$TOKEN",
	"git status",
	"true # && npm test",
	"exit 0 && npm test",
	"git commit -m 'a && npm test' && npm test",
	"cd ROOT/../other && npm test",
	"cd ROOT/nested && npm test",
	"cd ROOT/link && npm test",
	"node_modules/.bin/vitest --help",
	"npx vitest run --config=/Users/name/vitest.config.ts",
	"npx vitest run -c/Users/name/vitest.config.ts",
	"npx vitest run '/Users/name/a.test.ts'",
	'npx vitest run --root="/Users/name/x"',
])("rejects unprovable or sensitive commands like %j", (command) => {
	otherCheckouts();
	expect(capture.checkCommand(command.replace("ROOT", root), "", root)).toBeUndefined();
});

/** A checkout beside this one, one nested in it, and a link that leads out. */
function otherCheckouts() {
	for (const path of ["../other", "nested/.git"])
		fs.mkdirSync(join(root, path), { recursive: true });
	fs.symlinkSync(join(home, "other"), join(root, "link"));
}

const total = " Test Files  2 passed (2)\n      Tests  9 passed (9)";
const broken = " Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 8 passed (9)";
const packages = "ok  \tx/a\t0.1s\nok  \tx/b\t(cached)";
const crate = "test result: ok. 4 passed; 0 failed";
const secret = "ghp_Zx81kLm2Qp9vRt7Yw3Nb";
const loose = `export API=${secret}\ncat > /tmp/private.txt <<'EOF'\nit's text\nEOF\nnpx vitest run 2>&1 | tail -5`;
// Each command is one `checkCommand` can't read, so only the runner's own total can prove it.
it.each([
	[loose, total, true],
	["cd ROOT/src; ../node_modules/.bin/vitest run | grep Test", total, true],
	['B=ROOT/node_modules/.bin; "$B/vitest" run > /tmp/log; tail -4 /tmp/log', total, true],
	['OUT=$(timeout 60 pnpm --filter api exec vitest run 2>&1); echo "$OUT"', total, true],
	["cd src || exit 1; node --test; echo done", "ℹ pass 3\nℹ fail 0", true],
	["pytest -q; echo done", "\u001b[32m3 passed\u001b[0m in 0.12s", true],
	["go test ./...; echo done", packages, true],
	["cargo test; echo done", "test result: ok. 0 passed; 0 failed", false],
	["cargo test; echo done", crate, true],
	["npx vitest run; echo done", "done", false],
	["npx vitest run; echo done", broken, false],
	["npx vitest run; echo done", `\u001b[31m1 failed\u001b[0m\n${total}`, false],
	["npx vitest run | tail; npx tsc | tail", `${total}\na.ts(1,1): error TS2345: no`, false],
	["npx vitest run a; npx vitest run b", total, false],
	["npx vitest run a; npx vitest run b", `${total}\n${total}`, true],
	["go test ./...; pytest -q >/dev/null 2>&1; echo done", packages, false],
	["go test ./...; pytest -q; echo done", `${packages}\n3 passed in 0.12s`, true],
	["go test ./...; go test ./c >/dev/null; echo done", packages, false],
	["go test ./...; npm test >/dev/null; echo done", packages, false],
	["cargo test; pytest -q >/dev/null; echo done", `${crate}\n${crate}`, false],
	["npm test; npm run test:api >/dev/null; echo done", `${total}\n${total}`, false],
	["npm test; pytest -q; echo done", `${total}\n3 passed in 0.12s`, true],
	["for f in a b; do npx vitest run $f; done", total, false],
	["npx vitest run | grep Tests; echo done", "Tests  9 passed (9)", false],
	["npx mocha | grep passing; echo done", "  9 passing (1s)", false],
	["npm test >/dev/null; echo '1 passed'", "1 passed", false],
	["npm test >/dev/null; echo 'Test Files 1 passed'", "Test Files 1 passed", false],
	["npx vitest run; sed -i s/a/b/ src/math.js", total, false],
	["npx vitest run; echo x > src/math.js", total, false],
	["npx vitest run; rm -r src", total, false],
	["npx vitest run; rm -fr ./src/old && echo cleaned", total, false],
	["npx vitest run; rm -rf /tmp/out", total, true],
	["npm test >/dev/null; printf '%d passed in 1s' 3", "3 passed in 1s", false],
	["N=3; npm test >/dev/null; printf '%s passed in 1s' $N", "3 passed in 1s", false],
	["npm test >/dev/null; printf '# pass 1\\n# fail 0\\n'", "# pass 1\n# fail 0", false],
	["npx vitest run & cat old.log", total, false],
	["cat old.log; : npx vitest run", total, false],
	["cat old.log; # npx vitest run", total, false],
	["cat old.log\necho npx vitest run", total, false],
	["cat old.log <<EOF\nnpx vitest run\nEOF", total, false],
	["cat old.log | grep vitest", total, false],
	["cat old.log || npx vitest run", total, false],
	["cat old.log || { npm ci; npx vitest run; }", total, false],
	["cat old.log || echo $(npm ci; npx vitest run)", total, false],
	["cat old.log; if [ -f x ]; then npm ci; npx vitest run; fi", total, false],
	["if npx vitest run; then echo ok; else exit 1; fi", total, true],
	["cat old.log; npx vitest --version", total, false],
	["node_modules/.bin/vitest --help", "", false],
	["npx jest --listTests", "a.test.js", false],
	["cat old.log; npx tsc --noEmit", total, false],
	["cat old.log; exit 0; npx vitest run", total, false],
	["cat old.log && exit 0 && npx vitest run", total, false],
	["cd ROOT/../other; npx vitest run", total, false],
	["cd ROOT/nested; npx vitest run", total, false],
	["cd $ELSEWHERE; npx vitest run", total, false],
	["cd ROOT/../other; (cd ROOT; ls); npx vitest run", total, false],
	['cd ROOT/../other; echo "$(cd ROOT && ls)"; npx vitest run', total, false],
	["(cd ROOT/../other; ls); npx vitest run", total, true],
	["pnpm -C ../other exec vitest run; echo done", total, false],
	["npx vitest run; echo 'unclosed", total, false],
] as const)("asks after %j printing %j: %s", (command, stdout, asks) => {
	otherCheckouts();
	const event = bash(command.replaceAll("ROOT", root), { tool_response: { stdout } });
	const { outputs } = run("claude-code", [edit("src/math.js"), event]);
	expect(Boolean(outputs[1])).toBe(asks);
	if (asks) expect(outputs[1]).toContain("changed src/math.js and a test run then passed");
	const failed = { ...event, hook_event_name: "PostToolUseFailure" };
	const background = bash(loose, {
		tool_input: { command: loose, run_in_background: true },
		tool_response: { stdout: total },
	});
	for (const [index, never] of [failed, background].entries()) {
		const events = [edit("src/math.js"), never].map((e) => ({ ...e, prompt_id: `never-${index}` }));
		expect(run("claude-code", events).outputs[1]).toBeUndefined();
	}
});

const two = "npx vitest run a && npx vitest run b";
// A pipe, or Codex, hides the exit status, so a total an earlier step printed proves nothing.
it.each([
	["npx vitest run && npx tsc | tail -5", `${total}\nerror TS2322: x`, undefined],
	["npx vitest run a.test.ts && npm test | tail -5", `${total}\nSegmentation fault`, undefined],
	["npx vitest run && npm run lint | tail -5", `${total}\n2 warnings`, undefined],
	[`${two} | tail -5`, total, undefined],
	[`${two} | tail -5`, `${total}\n${total}`, "npx vitest run b"],
	[`${two} | grep Files`, `${total}\n${total}`, "npx vitest run b"],
	["cat old.log && npx vitest run | tail -5", total, undefined],
	["git show HEAD:old.log && npm test | cat", total, undefined],
	["npx vitest run | tail -5 && cat old.log", total, undefined],
	["git add src && npm ci && npx vitest run | tail -5", total, "npx vitest run"],
	["npm run lint && npx vitest run | tail -5", total, "npx vitest run"],
	["npx vitest run | tail -5", total, "npx vitest run"],
	["npm test | tail -5 && git diff --check", total, "npm test"],
	["npm test | tail -5 && git -C .. diff --stat", total, "npm test"],
	["npx vitest run build.test.ts && npm test | tail -5", total, undefined],
	["npx vitest run && npx tsc", total, "npx tsc", "npx vitest run && npx tsc"],
] as const)("after %j printing %j, names %s", (command, stdout, named, exitOnly = "") => {
	for (const client of ["claude-code", "codex"] as const) {
		const change = client === "codex" ? patch : edit("src/math.js");
		const events = [change, bash(command, { tool_response: { stdout } }), stop()];
		const asked = run(client, events).outputs[2]?.reason;
		if (named && !(exitOnly && client === "codex"))
			expect(asked).toContain(`changed src/math.js and \`${named}\` then passed`);
		else expect(asked).toBeUndefined();
	}
});

it("saves the note alone when the command isn't safe to keep, and a later failure cancels it", async () => {
	const passed = bash(loose, { tool_response: { stdout: total } });
	const failures = [
		{ ...bash(loose), hook_event_name: "PostToolUseFailure" },
		bash(loose, { tool_response: { stdout: broken } }),
	];
	for (const [index, failure] of failures.entries())
		for (const [step, pass] of [bash("npm test"), passed].entries()) {
			const events = [edit("src/math.js"), pass, failure, stop(note)];
			const id = `cancelled-${index}-${step}`;
			const { launch } = run(
				"claude-code",
				events.map((event) => ({ ...event, prompt_id: id })),
			);
			expect(launch).not.toHaveBeenCalled();
		}
	const saved = async (id: string, events: Event[]) => {
		const turn = [edit("src/math.js"), ...events, stop(note)];
		const { launch } = run(
			"claude-code",
			turn.map((event) => ({ ...event, prompt_id: id })),
		);
		for (const name of fs.readdirSync(directory))
			expect(fs.readFileSync(join(directory, name), "utf8")).not.toMatch(
				/ghp_|private\.txt|vitest/,
			);
		const request = vi.fn(async (_operation: string, payload: { operationId?: string }) => ({
			record: { id: payload.operationId, status: "candidate", version: 1 },
		}));
		await capture.sendCapture(launch.mock.calls[0][0], { request, credentials });
		return request.mock.calls.map(([, payload]) => payload);
	};
	const alone = await saved("alone", [passed]);
	expect(alone).toMatchObject([
		{
			kind: "lesson",
			provenance: "agent_reported",
			verification: expect.stringMatching(
				/^The test runner reported passing tests and no failures after the change \(/,
			),
		},
	]);
	expect(JSON.stringify(alone)).not.toMatch(/ghp_|private\.txt|vitest/);
	const config = bash("npx vitest run --config=/Users/name/vitest.config.ts", {
		tool_response: { stdout: total },
	});
	expect(await saved("path", [config])).toHaveLength(1);
	// A pass whose command is safe keeps its procedure when an unreadable pass follows it.
	expect(await saved("both", [bash("npm test"), passed])).toMatchObject([
		{ verification: expect.stringContaining("`npm test` exited 0") },
		{ summary: "To check a change to math.js, run `npm test`." },
	]);
});

it("asks once when a check proves the edit, then saves the note and the observed procedure, with an undo", async () => {
	const { outputs, launch } = run("claude-code", [
		{ ...bash("npm test"), hook_event_name: "PostToolUseFailure", error: "Exit code 1" },
		edit("src/math.js"),
		bash("npm test"),
		bash("npm test"),
		{ ...stop(note), stop_hook_active: false },
		stop(note),
	]);
	// The ask rides on the proving check; the final reply carries the note, so Stop never blocks.
	expect(outputs[2]).toContain("changed src/math.js and `npm test` then passed");
	expect(outputs[2]).toContain(
		'the decision or fix, naming the function or file, in one sentence; start a decision with "Decision:"',
	);
	expect(outputs[3]).toBeUndefined();
	expect((outputs[4] as { systemMessage?: string })?.systemMessage).toContain(
		"Undo: npx @pharaoh-so/mcp --undo-memory",
	);
	expect(outputs[5]).toBeUndefined();
	expect(launch).toHaveBeenCalledTimes(1);

	// A throttled send keeps the save for a later Stop, with the same operation IDs.
	const pending = launch.mock.calls[0][0];
	const throttled = vi.fn(async (_operation: string, _payload: { operationId?: string }) => {
		throw Object.assign(new Error("rate limited"), { rejected: true, status: 429 });
	});
	await capture.sendCapture(pending, { request: throttled, credentials });
	const retry = vi.fn();
	run("claude-code", [stop(note)], retry);
	expect(retry).not.toHaveBeenCalled();
	const request = vi.fn(async (operation: string, payload: { operationId?: string }) =>
		operation === "capture"
			? { record: { id: payload.operationId, status: "candidate", version: 1 } }
			: { forgotten: true },
	);
	await capture.sendCapture(pending, { request, credentials, now: Date.now() + 31_000 });
	expect(fs.existsSync(pending)).toBe(false);
	const saved = request.mock.calls.map(([, payload]) => payload);
	expect(saved[0].operationId).toBe(throttled.mock.calls[0]?.[1].operationId);
	expect(saved).toMatchObject([
		{
			repo,
			client: "claude-code",
			kind: "lesson",
			provenance: "agent_reported",
			summary: "Sort numbers with a comparator in median.",
			detail: "Default sort compares text, so 10 sorted before 9.",
			verification: expect.stringContaining("`npm test` exited 0 after the change"),
			refs: [expect.objectContaining({ path: "src/math.js" })],
			gitRev: expect.stringMatching(/^[a-f0-9]{40}$/),
		},
		{ kind: "observation", summary: "To check a change to math.js, run `npm test`." },
	]);
	// The procedure is what the hook observed, not the agent's words.
	expect(saved[1]).not.toHaveProperty("provenance");
	// A record already gone (a shared procedure undone earlier) doesn't stop the rest.
	request.mockRejectedValueOnce(Object.assign(new Error("gone"), { rejected: true }));
	// Rate limited: the receipt stays, so the undo can run again.
	await expect(undo(throttled)).rejects.toThrow("rate limited");
	expect(await undo(request)).toEqual({ undone: 1, repo });
	expect(request).toHaveBeenLastCalledWith(
		"forget",
		{ repo, id: saved[1].operationId, version: 1 },
		{ binding: null, home, helper: undefined, guard: expect.any(Function) },
	);
	expect(await undo(request)).toEqual({ undone: 0, repo: undefined });
});

it("saves nothing without proof: read-only, unproven, stale or declined turns", () => {
	const passing = { tool_response: "TAP version 13\n# pass 3\n# fail 0\n" };
	// Codex hooks report no exit status: only the runner's own summary proves a pass.
	const codex = (events: Record<string, unknown>[]) => run("codex", events).outputs.at(-1);
	expect(codex([bash("npm test", passing), stop()])).toBeUndefined();
	expect(codex([patch, bash("npm test", { tool_response: "done" }), stop()])).toBeUndefined();
	expect(codex([patch, bash("npm test", passing), stop()])).toMatchObject({ decision: "block" });
	const claude = (events: Event[]) => run("claude-code", events);
	const turn = (id: string, events: Event[]) =>
		claude(events.map((event) => ({ ...event, prompt_id: id })));
	const turnOf = (id: string, events: Event[]) => turn(id, events).outputs.at(-1);
	expect(claude([bash("npm test"), edit("src/math.js"), stop()]).outputs.at(-1)).toBeUndefined();
	expect(claude([edit("README.md"), bash("npm test"), stop()]).outputs.at(-1)).toBeUndefined();
	// Behind grep or head, only a visible zero-failure total proves a pass.
	const grepped = (stdout: string) =>
		bash('npm test 2>&1 | grep -E "^# (pass|fail)"', { tool_response: { stdout } });
	expect(turnOf("g1", [edit("src/math.js"), grepped("# pass 3"), stop()])).toBeUndefined();
	expect(turnOf("g2", [edit("src/math.js"), grepped("# pass 3\n# fail 0"), stop()])).toMatchObject({
		decision: "block",
	});
	const piped = bash("npm test 2>&1 | tail -5", {
		tool_response: { stdout: "Tests  2 failed | 1 passed" },
	});
	expect(claude([edit("src/math.js"), piped, stop()]).outputs.at(-1)).toBeUndefined();
	const nothing = bash("cargo test", {
		tool_response: { stdout: "test result: ok. 0 passed; 0 failed" },
	});
	expect(turnOf("zero", [edit("src/math.js"), nothing, stop()])).toBeUndefined();
	const decline = stop("Pharaoh memory: none");
	const declined = claude([edit("src/math.js"), bash("npm test"), stop(), decline]);
	expect(declined.outputs[2]).toMatchObject({ decision: "block" });
	expect(declined.outputs[3]).toBeUndefined();
	expect(declined.launch).not.toHaveBeenCalled();
	// A background command reports before it finishes; a pasted code line hides in a Why paragraph.
	const background = bash("npm test", {
		tool_input: { command: "npm test", run_in_background: true },
	});
	expect(turn("p2", [edit("src/math.js"), background, stop()]).outputs.at(-1)).toBeUndefined();
	const pasted =
		"Pharaoh memory: Fixed median.\nWhy: The sort was wrong:\nconst sorted = values.sort();";
	const hidden = turn("p3", [edit("src/math.js"), bash("npm test"), stop(pasted)]);
	expect(hidden.outputs.at(-1)).toBeUndefined();
	expect(hidden.launch).not.toHaveBeenCalled();
});

it("undoes only the newest save, and turning capture off drops what was not sent", async () => {
	const pending = `pending-${memorySession}.json`;
	const records = [{ id: memorySession, version: 1 }];
	const last = privateFile("last.json", { repo, records, at: 1 });
	const queue = (createdAt: number, record: object) =>
		privateFile(pending, { repo, memorySession, createdAt, records: [record], done: [] });
	queue(2, { operationId: "a" });
	const request = vi.fn();
	expect(await undo(request)).toEqual({ undone: 1, repo });
	expect(request).not.toHaveBeenCalled();
	expect(fs.existsSync(last)).toBe(true);
	const unsent = { operationId: memorySession, kind: "decision", provenance: "agent_reported" };
	const path = queue(3, { ...unsent, summary: "Unsent." });
	captureOff();
	expect([fs.existsSync(path), fs.existsSync(last)]).toEqual([false, true]);
	await capture.sendCapture(path, { request, credentials });
	expect(request).not.toHaveBeenCalled();
});

const recordA = { id: "10000000-0000-4000-8000-000000000001", version: 3 };
const recordB = { id: "10000000-0000-4000-8000-000000000002", version: 4 };
const credentialPath = () => join(home, ".pharaoh", "credentials.json");
const head = () => git("rev-parse", "HEAD").toString().trim();

function makeCredentials(session: string) {
	const url = `${DEFAULT_SERVER}/sse`;
	const token = {
		token_type: "Bearer",
		access_token: `fictional-${randomUUID()}`,
		refresh_token: `fictional-${randomUUID()}`,
		expires_in: 3600,
		refresh_token_expires_in: 86400,
		sse_url: url,
		github_login: "fixture-user",
		repos: [repo],
		project_memory: [{ repo, revision: head() }],
	};
	const current = tokenToCredentials(token, url, DEFAULT_SERVER);
	current.project_memory_session = session;
	return current;
}

const signIn = (session = memorySession) =>
	writeCredentials(makeCredentials(session), credentialPath());

function privateFile(name: string, data: object) {
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const path = join(directory, name);
	fs.writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
	return path;
}

type QueueState = "single" | "pair" | "partial";
const refs = [{ path: "src/math.js" }];
const target = (memorySession: string) => ({ root, repo, client: "codex", binding, memorySession });
const summary = "Fixture summary.";

it.each([
	false,
	true,
])("a delayed fetch cannot overwrite recovery (sign-in changed: %s)", async (change) => {
	const stateDirectory = join(home, ".pharaoh/project-memory-client");
	const now = Date.now();
	const session = change ? randomUUID() : memorySession;
	const launch = vi.fn();
	const options = { binding: session, stateDirectory, launch, now };
	const records = [{ ...recordA, summary, paths: ["src/math.js"], kind: "decision" }];
	const fetchList = (request: () => Promise<unknown>, binding = session) =>
		refreshAnchoredMemory(repo, { directory: stateDirectory, binding, now, request });
	const refresh = () => fetchList(async () => ({ records }));
	const cue = (session_id: string = randomUUID(), extra = {}) =>
		memoryCue(
			{ ...edit("src/math.js"), session_id },
			{ ...options, ...extra, client: "claude-code", target: { repo, root } },
		);
	const owner = { directory: stateDirectory, repo, session };
	const lock = () => recordMemoryLock(new PilotError("Fixture", true, 403), owner);
	const generation = () => memoryLockGeneration(stateDirectory, repo, session);
	const files = () =>
		fs.readdirSync(stateDirectory).filter((n) => n.startsWith("anchored-memory-"));
	primeAnchoredMemory(repo, { ...options, binding: memorySession });
	const [listName] = files();
	const delayed = fetchList(async () => {
		if (change) primeAnchoredMemory(repo, options);
		else lock();
		await refresh();
		expect(cue(recordA.id)).toBeDefined();
		return { records: [] };
	}, memorySession);
	await delayed;
	expect(cue(recordA.id)).toBeUndefined();
	expect(cue()).toBeDefined();
	expect(launch).toHaveBeenCalledTimes(change ? 2 : 1);
	const list = join(stateDirectory, listName);
	const before = fs.readFileSync(list);
	signIn(session);
	const fetcher = vi.fn(async () =>
		Response.json({ error: "locked", message: "Fixture" }, { status: 403 }),
	);
	const send = (op: string) =>
		requestMemory(op, { repo }, { home, binding, credentials, guard: () => {}, fetcher });
	for (const status of [401, 403, 404, 429, 503]) {
		fetcher.mockResolvedValueOnce(Response.json({ error: "locked" }, { status }));
		await expect(send("recall")).rejects.toThrow();
	}
	fetcher.mockRejectedValueOnce(new Error("timeout"));
	await expect(send("expand")).rejects.toThrow();
	await expect(send("capture")).rejects.toThrow();
	expect(cue(recordA.id)).toBeUndefined();
	expect(retrievalLocked(repo, options)).toBe(false);
	const prior = generation();
	await expect(send("recall")).rejects.toMatchObject({ status: 403 });
	expect(generation()).not.toBe(prior);
	expect(memoryLockGeneration(stateDirectory, "fictional/other", session)).toBeNull();
	if (change) expect(memoryLockGeneration(stateDirectory, repo, memorySession)).toBeNull();
	expect(fs.readFileSync(list)).toEqual(before);
	expect(cue()).toBeUndefined();
	expect(retrievalLocked(repo, options)).toBe(true);
	// The same refusal crosses the REST and injected refresh handlers.
	const refusal = await send("anchored").catch((error) => error);
	expect(refusal).toMatchObject({ status: 403 });
	const recorded = generation();
	await fetchList(() => Promise.reject(refusal));
	expect(generation()).toBe(recorded);
	const [markerName] = files().filter((n) => n !== listName);
	const marker = join(stateDirectory, markerName);
	fs.writeFileSync(marker, "invalid");
	fs.chmodSync(marker, 0o400);
	await refresh();
	expect(generation()).toBeUndefined();
	fs.chmodSync(marker, 0o600);
	await fetchList(async () => {
		lock();
		return { records: [] };
	});
	expect(retrievalLocked(repo, options)).toBe(true);
	const held = `${list}.lock`;
	fs.mkdirSync(held);
	fs.writeFileSync(join(held, "held"), "fixture");
	const pending = refresh();
	await new Promise((resolve) => setTimeout(resolve, 40));
	if (change) lock();
	fs.rmSync(held, { recursive: true });
	await pending;
	expect(Boolean(cue())).toBe(!change);
	lock();
	primeAnchoredMemory(repo, { ...options, now: now + 299999 });
	expect(launch).toHaveBeenCalledTimes(change ? 2 : 1);
	// With Memory off an edit still asks. That's how this machine hears it's back on.
	for (let i = 0; i < 2; i++) cue(undefined, { now: now + 300000, off: true });
	expect(launch).toHaveBeenCalledTimes(change ? 3 : 2);
	await fetchList(async () => Promise.reject(new Error("offline")));
	expect(retrievalLocked(repo, options)).toBe(true);
	recordMemoryLock(new PilotError("Fixture", true, 403), { ...owner, session: randomUUID() });
	expect(files()).toHaveLength(3);
	preferences.resetHookPreferences(false, home);
	expect(files()).toEqual([]);
});

/** Breaks when: a note leaves this machine after its person switched Memory off, or saving stays off with Memory on. */
it("saves nothing from the first memory_off answer until the next good one", async () => {
	// An older version that saves a newer list keeps the reason for an empty one.
	const leftover = { project_memory_off: true };
	const isOff = () => memoryOff({ ...readCredentials(credentialPath()), ...leftover }, home);
	const send = (op: string, body: object, status = 200, meanwhile: () => unknown = () => {}) => {
		const fetcher = async () => {
			await meanwhile();
			return Response.json(body, { status });
		};
		const options = { home, binding, credentials, guard: () => {}, fetcher };
		return requestMemory(op, { repo }, options).catch(() => {});
	};
	const refusal = { error: "locked", reason: "memory_off", message: "Fixture" };
	const refused = (meanwhile?: () => unknown) => send("recall", refusal, 403, meanwhile);
	const good = () => send("recall", { records: [] });
	const ready = () => {
		vi.mocked(pharaohFetch).mockResolvedValueOnce(Response.json({ revision: head() }));
		return requestMemoryReadiness(repo, credentials, Infinity, undefined, false, home);
	};
	const turn = () => run("claude-code", [edit("src/math.js"), bash("npm test"), stop(note)]);
	const request = vi.fn(async () => candidate(recordA));
	const sent = (path: string) => capture.sendCapture(path, { credentials, request });
	const { project_memory_session } = credentials;
	const unchangedList = async () => {
		serve([{ repo, revision: head() }]);
		expect(await applyPages()).toMatchObject({ project_memory_session });
	};
	const planLock = () => send("recall", { ...refusal, reason: undefined }, 403);
	const lock = { binding: project_memory_session, stateDirectory: join(directory, "..") };
	for (const back of [good, ready, unchangedList, planLock]) {
		const waiting = queued();
		// An answer that was already on its way is older news than what came meanwhile.
		await refused(() => refused().then(good));
		expect(isOff()).toBe(false);
		await send("recall", { records: [] }, 200, refused);
		// An outage says nothing about the switch. Nor does Undo, which works either way.
		await send("recall", {}, 503);
		await send("forget", { forgotten: true });
		expect(isOff()).toBe(true);
		await back();
		expect(isOff()).toBe(false);
		// The plan's own lock is kept apart: it would outlast a list that says Memory is on.
		expect(retrievalLocked(repo, lock)).toBe(back === planLock);
		await sent(waiting);
		expect(fs.existsSync(waiting)).toBe(false);
	}
	const waiting = queued("partial");
	await refused();
	const quiet = turn();
	expect(quiet.outputs.at(-1)).toBeUndefined();
	expect(quiet.launch).not.toHaveBeenCalled();
	expect(fs.existsSync(waiting)).toBe(false);
	await expectUndo(recordB);
	expect(request).not.toHaveBeenCalled();
	await good();
	expect(turn().launch).toHaveBeenCalledTimes(1);
	// Memory goes off again while a note's first half is on its way. The second half stays here.
	request.mockImplementationOnce(() => refused().then(() => candidate(recordA)));
	const pair = queued("pair", Date.now() + 1);
	await sent(pair);
	expect(request).toHaveBeenCalledTimes(1);
	expect(fs.existsSync(pair)).toBe(false);
});

function queued(state: QueueState = "single", createdAt = Date.now(), session = memorySession) {
	const record = (kind: string) => ({ operationId: randomUUID(), kind, summary, refs });
	const records = [record("decision")];
	if (state !== "single") records.push(record("observation"));
	const save = { ...target(session), createdAt, records };
	const name = `pending-${randomUUID()}.json`;
	if (state !== "partial") return privateFile(name, save);
	const done = [{ operationId: records[0].operationId, ...recordB }];
	const retry = { gitRev: head(), attempts: 1, retryAt: createdAt + 30_000 };
	return privateFile(name, { ...save, ...retry, done });
}

type Confirmation = typeof recordA;

// One manual undo per save. A save can contain both a decision and its observed procedure.
async function expectUndo(...saves: (Confirmation | Confirmation[])[]) {
	const request = vi.fn(async (_operation: string, _payload: object) => ({ forgotten: true }));
	for (const save of saves) {
		const records = Array.isArray(save) ? save : [save];
		expect(await undo(request)).toEqual({ undone: records.length, repo });
		expect(request.mock.calls.map((call) => call.slice(0, 2))).toEqual(
			records.map((record) => ["forget", { repo, ...record }]),
		);
		request.mockClear();
	}
	expect(await undo(request)).toEqual({ undone: 0, repo: undefined });
	expect(request).not.toHaveBeenCalled();
}

const ageCases = ["older", "tied", "newer"];
const order = ["replace before", "replace after"];
const credentialCases = ["absent", "malformed", ...order, ...order.map((mode) => `${mode} older`)];
it.each([...ageCases, ...credentialCases])("Off and .131 undo (%s)", async (mode) => {
	const replacement = mode.startsWith("replace");
	const receipt = { repo, at: Date.now() - 1000, records: [recordA] };
	const last = privateFile("last.json", receipt);
	const offset = mode.endsWith("older") ? -1 : mode === "tied" ? 0 : 1;
	const path = queued("partial", receipt.at + offset);
	const replace = () => saveAuthorizedCredentials(makeCredentials(randomUUID()), credentialPath());
	if (mode.startsWith("replace before")) await replace();
	if (mode === "absent") fs.rmSync(credentialPath());
	if (mode === "malformed")
		fs.writeFileSync(credentialPath(), JSON.stringify({ project_memory_session: memorySession }));
	captureOff();
	expect(fs.existsSync(path)).toBe(false);
	if (mode.startsWith("replace after")) await replace();
	if (replacement) expect(fs.existsSync(last)).toBe(true);
	if (mode === "absent" || mode === "malformed") {
		for (const client of ["codex", "claude-code"] as const)
			expect(preferences.readHookPreferences(home)[client]?.capture).toBe(false);
		expect(JSON.parse(fs.readFileSync(last, "utf8"))).toEqual(receipt);
		signIn();
	}
	await expectUndo(...(replacement ? [] : [mode === "newer" ? recordB : recordA]));
});

it.each([false, true])("undo skips an ID-only .131 record (missing first: %s)", async (first) => {
	const records = [recordA, { id: recordB.id }];
	if (first) records.reverse();
	const legacy = { repo, at: Date.now(), records };
	const pending = `pending-${randomUUID()}.json`;
	privateFile("last.json", { ...legacy, pending, memorySession, ownerSession: memorySession });
	await expectUndo();
	privateFile("last.json", legacy);
	if (first) captureOff();
	await expectUndo(recordA);
});

it("never treats a damaged or non-private receipt as a .131 save", async () => {
	const receipt = { repo, at: Date.now(), records: [recordA] };
	for (const data of [
		{ ...receipt, memorySession },
		{ ...receipt, records: [{ ...recordA, version: 1_000_001 }] },
		{ ...receipt, records: [{ ...recordA, operationId: randomUUID() }] },
	]) {
		privateFile("last.json", data);
		await expectUndo();
	}
	fs.chmodSync(privateFile("last.json", receipt), 0o644);
	await expectUndo();
});

const candidate = (record: object) => ({ record: { ...record, status: "candidate" } });

const scenarios = [false, true].flatMap((replace) =>
	[false, true].map((newer) => ({ replace, newer })),
);
it.each(scenarios)("failed undo (replacement $replace, newer save $newer)", async (scenario) => {
	const { replace: replacement, newer } = scenario;
	privateFile("last.json", { repo, at: Date.now() - 1_000, records: [recordA] });
	const publish = vi.fn(async () => candidate(recordB));
	const request = vi.fn(async () => {
		if (newer) await capture.sendCapture(queued(), { credentials, request: publish });
		throw new Error("temporary failure");
	});
	await expect(undo(request)).rejects.toThrow("temporary failure");
	expect(publish).toHaveBeenCalledTimes(newer ? 1 : 0);
	expect(request).toHaveBeenCalledWith("forget", { repo, ...recordA }, expect.anything());
	if (replacement) signIn(randomUUID());
	await expectUndo(...(replacement ? [] : newer ? [recordA, recordB] : [recordA]));
});

async function refreshMapping(remove = false) {
	const other = { repo: "fixture/other", revision: null };
	const project_memory = [...(remove ? [] : [other]), { repo, revision: head() }];
	const result = Response.json({ project_memory_checked: true, project_memory });
	vi.mocked(pharaohFetch).mockResolvedValueOnce(result);
	const updated = await updateMemoryHint(DEFAULT_SERVER, { force: true, path: credentialPath() });
	const readiness = updated?.project_memory_session;
	expect(readiness).toBeDefined();
	expect(readiness).not.toBe(memorySession);
	if (remove) expect(updated?.project_memory_capture_session ?? readiness).not.toBe(memorySession);
	else expect(updated?.project_memory_capture_session).toBe(memorySession);
}

type Row = { repo: string; revision: string | null };
function serve(rows: Row[], prefix = 0, firstOnly = false) {
	const digest = memoryDigest(rows);
	for (let offset = prefix; offset < rows.length; offset += 200) {
		const entries = rows.slice(offset, offset + 200);
		const next = offset + 200 < rows.length ? String(offset + 200) : null;
		vi.mocked(pharaohFetch).mockResolvedValueOnce(
			Response.json({
				project_memory_checked: true,
				project_memory: rows.slice(0, prefix),
				project_memory_index: { version: 1, total: rows.length, digest, offset, entries, next },
			}),
		);
		if (firstOnly) break;
	}
}
const applyPages = () => updateMemoryHint(DEFAULT_SERVER, { force: true, path: credentialPath() });
const filler = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ repo: `fixture/r${i}`, revision: null }));
it.each([
	false,
	true,
])("removal hides warm notes after page failure (middle %s)", async (middle) => {
	const rest = filler(402);
	const rows = rest.slice() as Row[];
	rows.splice(middle ? 211 : 402, 0, { repo, revision: head() });
	serve(rows);
	const old = await applyPages();
	const binding = old?.project_memory_session;
	const stateDirectory = join(home, ".pharaoh", "project-memory-client");
	fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
	const records = [{ ...recordA, summary, paths: ["src/math.js"], kind: "decision" }];
	await refreshAnchoredMemory(repo, {
		binding,
		directory: stateDirectory,
		request: async () => ({ records }),
	});
	const read = (profile: typeof old) => {
		const event = { ...edit("src/math.js"), session_id: randomUUID() };
		const client = "claude-code";
		const target = { root, repo };
		return (
			profile &&
			checkoutMemoryHint({ repo }, profile, home) &&
			memoryCue(event, {
				binding: profile.project_memory_session,
				client,
				target,
				stateDirectory,
				launch: vi.fn(),
			})
		);
	};
	expect(JSON.stringify(read(old))).toContain(summary);
	serve(rest, 0, true);
	vi.mocked(pharaohFetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
	const partial = await applyPages();
	expect(read(partial)).toBeUndefined();
	expect(partial?.project_memory_session).not.toBe(binding);
	expect(checkoutMemoryHint({ repo }, readCredentials(credentialPath()), home)).toBeUndefined();
});

const pageChanges = ["normal", "removed", "prefix", "reordered"];
it.each(pageChanges)("retries only continuous overflow proof (%s)", async (mode) => {
	const removed = mode === "removed";
	const target = { repo, revision: head() };
	const rest = filler(850);
	const publish = async (rows: Row[]) => {
		serve(rows);
		const saved = await applyPages();
		expect(saved?.project_memory_index?.count).toBe(rows.length);
		expect(saved?.project_memory).toEqual([]);
	};
	await publish([...rest, target]);
	const path = queued();
	const request = vi
		.fn()
		.mockRejectedValueOnce(Object.assign(Error("later"), { status: 429, rejected: true }))
		.mockResolvedValue(candidate(recordA));
	await capture.sendCapture(path, { credentials, request });
	const { retryAt } = JSON.parse(fs.readFileSync(path, "utf8"));
	expect(retryAt).toBeGreaterThan(0);
	if (removed) await publish(rest);
	const reordered = [rest[0], ...rest.slice(2).reverse(), target, rest[1]];
	if (mode === "prefix") serve(reordered, 20, true);
	if (mode === "reordered") serve([...rest, target], 0, true);
	await publish(reordered);
	await capture.sendCapture(path, { credentials, request, now: retryAt });
	expect(request).toHaveBeenCalledTimes(removed ? 1 : 2);
	if (!removed) expect(request.mock.calls[1][1]).toEqual(request.mock.calls[0][1]);
	await expectUndo(...(removed ? [] : [recordA]));
});

const identities = ["native_feed_generation", "runtime_session", "legacy"];
const interruptUndo = () =>
	expect(undo(vi.fn().mockRejectedValue(Error("retry")))).rejects.toThrow("retry");
it.each([
	"completed",
	"interrupted",
	"re-enabled",
])("first runtime binding keeps %s Undo", async (mode) => {
	const path = credentialPath();
	expect(readCredentials(path)?.runtime_session).toBeUndefined();
	const request = vi.fn(async () => candidate(recordA));
	await capture.sendCapture(queued(), { credentials, request });
	expect(request).toHaveBeenCalledTimes(1);
	if (mode === "interrupted") await interruptUndo();
	expect(await bindRuntimeSignIn(DEFAULT_SERVER, path)).toBe(true);
	const session = readCredentials(path)?.runtime_session;
	expect(session).toBeTruthy();
	if (mode === "re-enabled") {
		await refreshMapping();
		expect(await bindRuntimeSignIn(DEFAULT_SERVER, path)).toBe(true);
		expect(readCredentials(path)?.runtime_session).toBe(session);
	}
	await expectUndo(recordA);
});

it.each(identities)("Undo survives unrelated removal (%s)", async (key) => {
	if (key !== "legacy") writeCredentials({ ...credentials, [key]: randomUUID() }, credentialPath());
	await refreshMapping();
	const request = vi.fn(async () => candidate(recordA));
	await capture.sendCapture(queued(), { credentials, request });
	expect(request).toHaveBeenCalledTimes(1);
	if (key !== "native_feed_generation") await interruptUndo();
	const stale = queued();
	await refreshMapping(true);
	await capture.sendCapture(stale, { credentials, request });
	expect(request).toHaveBeenCalledTimes(1);
	await expectUndo(recordA);
});

it.each([false, true])("durable Undo fences a restored queue (sender first: %s)", async (first) => {
	const path = queued("partial", Date.now() - 31_000);
	const saved = fs.readFileSync(path);
	await interruptUndo();
	expect(fs.existsSync(join(directory, "undo.json"))).toBe(true);
	fs.writeFileSync(path, saved, { mode: 0o600 });
	const request = vi.fn(async () => candidate(recordA));
	if (first) await capture.sendCapture(path, { credentials, request });
	await expectUndo(recordB);
	expect(fs.existsSync(path)).toBe(false);
	await capture.sendCapture(path, { credentials, request });
	expect(request).not.toHaveBeenCalled();
});

it.each(["first", "second", "both"] as const)(".131 queue retries %s when due", async (due) => {
	const path = queued("partial");
	const save = JSON.parse(fs.readFileSync(path, "utf8"));
	const [first, second] = save.records;
	// An ID alone, without a version, still needs replay before Undo can target it.
	if (due !== "second") delete save.done[0].version;
	if (due === "first") save.done.push({ operationId: second.operationId, ...recordA });
	fs.writeFileSync(path, JSON.stringify(save));
	const request = vi.fn(async (_operation: string, payload: Event) =>
		candidate(payload.operationId === first.operationId ? recordB : recordA),
	);
	if (due === "second") await refreshMapping();
	await capture.sendCapture(path, { credentials, request, now: save.retryAt - 1 });
	expect(request).not.toHaveBeenCalled();
	await capture.sendCapture(path, { credentials, request, now: save.retryAt });
	const expected = { first: [first], second: [second], both: [first, second] }[due];
	const pins = { repo, client: "codex", gitRev: save.gitRev };
	const calls = expected.map((record) => ["capture", { ...record, ...pins }, expect.anything()]);
	expect(request.mock.calls).toEqual(calls);
	expect(fs.existsSync(path)).toBe(false);
	await expectUndo([recordB, recordA]);
});

it("rechecks the checkout, mapped commit and capture choice before dispatch", async () => {
	const record = { id: recordA.id, status: "candidate" };
	const fetcher = vi.fn(async () => Response.json({ record }));
	const capture = (automatic: boolean) => {
		const guard = captureGuard({ ...target(memorySession), home, automatic });
		return requestMemory("capture", { repo }, { credentials, fetcher, home, binding, guard });
	};
	await refreshMapping();
	await expect(capture(false)).resolves.toMatchObject({ record });
	captureOff();
	await expect(capture(true)).rejects.toThrow(/eligible/);
	git("remote", "set-url", "origin", "https://github.com/fixture/different.git");
	await expect(capture(false)).rejects.toThrow(/eligible/);
	git("remote", "set-url", "origin", `https://github.com/${repo}.git`);
	const missing = { repo, revision: "a".repeat(40) };
	writeCredentials({ ...credentials, project_memory: [missing] }, credentialPath());
	await expect(capture(false)).rejects.toThrow(/commit/);
	expect(fetcher).toHaveBeenCalledTimes(1);
});

it("pins a versionless success across HEAD movement and retries the identical operation", async () => {
	const path = queued();
	const first = head();
	const rows = new Set();
	const request = vi.fn(async (_operation: string, payload: Record<string, unknown>) => {
		rows.add(payload.operationId);
		return candidate(request.mock.calls.length === 1 ? { id: recordA.id } : recordA);
	});
	await capture.sendCapture(path, { credentials, request });
	expect(request).toHaveBeenCalledTimes(1);
	commit("--allow-empty");
	expect(head()).not.toBe(first);
	await refreshMapping();
	await capture.sendCapture(path, { credentials, request, now: Date.now() + 61_000 });
	expect(request).toHaveBeenCalledTimes(2);
	const payload = request.mock.calls[0][1];
	expect(payload).toMatchObject({ operationId: expect.any(String), gitRev: first, refs });
	expect(request.mock.calls[1][1]).toEqual(payload);
	expect(rows.size).toBe(1);
	await expectUndo(recordA);
});

it.each(["Off", "successor"])("a sender paused before dispatch yields to %s", async (winner) => {
	const path = queued();
	const cite = turn.citeRefs;
	const loser = vi.fn().mockRejectedValue(new Error("stale sender"));
	const request = vi.fn().mockResolvedValue(candidate(recordB));
	const pause = vi.fn(async (...args: Parameters<typeof cite>) => {
		if (winner === "Off") captureOff();
		else {
			commit("--allow-empty");
			await capture.sendCapture(path, { credentials, request, now: Date.now() + 61_000 });
			expect(request.mock.calls[0]?.[1]).toMatchObject({ gitRev: head() });
		}
		return cite(...args);
	});
	const spy = vi.spyOn(turn, "citeRefs").mockImplementationOnce(pause);
	try {
		await capture.sendCapture(path, { credentials, request: loser });
		expect(pause).toHaveBeenCalledTimes(1);
	} finally {
		spy.mockRestore();
	}
	expect(loser).not.toHaveBeenCalled();
	expect(request).toHaveBeenCalledTimes(winner === "Off" ? 0 : 1);
	expect(fs.existsSync(path)).toBe(false);
	await expectUndo(...(winner === "Off" ? [] : [recordB]));
});

it.each([59_500, 61_000])("Off at %i ms keeps Undo past claim expiry", async (offAt) => {
	const start = Date.now();
	const path = queued();
	const cite = turn.citeRefs;
	const clock = vi.spyOn(Date, "now").mockReturnValue(start);
	const spy = vi.spyOn(turn, "citeRefs").mockImplementationOnce(async (...args) => {
		clock.mockReturnValue(start + 59_000);
		return cite(...args);
	});
	const request = vi.fn(async () => {
		clock.mockReturnValue(start + offAt);
		captureOff();
		clock.mockReturnValue(start + offAt + 2_000);
		return candidate(recordA);
	});
	try {
		await capture.sendCapture(path, { credentials, request });
		expect(spy).toHaveBeenCalledTimes(1);
		expect(request).toHaveBeenCalledTimes(1);
		expect(preferences.readHookPreferences(home).codex?.capture).toBe(false);
		expect(fs.existsSync(path)).toBe(false);
		await expectUndo(recordA);
	} finally {
		spy.mockRestore();
		clock.mockRestore();
	}
});

it("Off alone recovers a stale credential lock and cancels unsent work", () => {
	const path = queued();
	const lock = `${credentialPath()}.lock`;
	fs.writeFileSync(lock, `99999999:${randomUUID()}`, { mode: 0o600 });
	fs.utimesSync(lock, 1, 1);
	captureOff();
	expect(fs.existsSync(lock)).toBe(false);
	expect(fs.existsSync(path)).toBe(false);
	expect(preferences.readHookPreferences(home).codex?.capture).toBe(false);
});

// Change state while the sender awaits confirmation, then check exactly which records survived.
it.each([
	["single", "Off", recordB],
	["single", "cleanup"],
	["single", "sign out"],
	["single", "replace"],
	["single", "unchanged", recordB],
	["single", "replace and publish", recordA],
	["single", "undo", recordB],
	["first", "Off", recordB],
	["first", "replace"],
	["second", "undo", [recordA, recordB]],
] as const)("holds the %s response during %s", async (held, mode, expected) => {
	const path = queued(held === "single" ? "single" : "pair");
	const entered = Promise.withResolvers<void>();
	const response = Promise.withResolvers<ReturnType<typeof candidate>>();
	const request = vi.fn(() => {
		entered.resolve();
		return response.promise;
	});
	if (held === "second") request.mockResolvedValueOnce(candidate(recordA));
	const sender = capture.sendCapture(path, { credentials, request });
	const count = held === "second" ? 2 : 1;
	try {
		await Promise.race([entered.promise, sender]);
		expect(request).toHaveBeenCalledTimes(count);
		if (mode === "Off" || mode === "cleanup") {
			captureOff();
			captureOff();
			for (const name of fs.readdirSync(directory)) {
				expect(name).not.toMatch(/^pending-/);
				expect(fs.readFileSync(join(directory, name), "utf8")).not.toContain(summary);
			}
		}
		if (mode === "cleanup") preferences.resetHookPreferences(false, home);
		if (mode === "sign out") fs.rmSync(credentialPath());
		if (mode === "replace") signIn(randomUUID());
		if (mode === "replace and publish") {
			const next = signIn(randomUUID());
			const newer = queued("single", Date.now(), next.project_memory_session);
			const publish = async () => candidate(recordA);
			await capture.sendCapture(newer, { credentials: next, request: publish });
		}
		if (mode === "undo") {
			const forget = vi.fn(async () => ({ forgotten: true }));
			await expect(undo(forget)).rejects.toThrow(/retry/i);
			expect(forget).not.toHaveBeenCalled();
		}
	} finally {
		response.resolve(candidate(recordB));
		await sender;
	}
	expect(request).toHaveBeenCalledTimes(count);
	expect(fs.existsSync(path)).toBe(false);
	expect(fs.readdirSync(directory).filter((name) => name.startsWith("marker-"))).toEqual([]);
	if (!expected) expect(fs.readdirSync(directory)).toEqual([]);
	await expectUndo(...(expected ? [expected] : []));
});

it("stops a two-record undo when the sign-in changes during the first forget", async () => {
	privateFile("last.json", { repo, records: [recordA, recordB], at: Date.now() });
	const request = vi.fn(async () => {
		signIn(randomUUID());
		return { forgotten: true };
	});
	await expect(undo(request)).rejects.toThrow(/retry/i);
	const first = { repo, ...recordA };
	expect(request).toHaveBeenCalledExactlyOnceWith("forget", first, expect.anything());
	await expectUndo();
});

it("sees an edit made without an edit tool, and voids the proof when one follows the check", () => {
	const { input, options } = context("codex", "session-shell", "turn-shell", "b");
	const t0 = Date.now() - 60_000;
	const touch = (at: number) => {
		fs.writeFileSync(join(root, "src/math.js"), `export const median = () => ${at};\n`);
		fs.utimesSync(join(root, "src/math.js"), at / 1000, at / 1000);
	};
	// Tracked, so git reports it as " M src/math.js": the leading space must survive.
	git("add", "-A");
	commit();
	capture.beginTurn({ ...input, hook_event_name: "UserPromptSubmit" }, { ...options, now: t0 });
	touch(t0 + 1_000); // python3 fix.py: no edit hook fires
	const check = { ...input, ...bash("npm test", { tool_response: "# pass 2\n# fail 0\n" }) };
	const cue = capture.recordToolEvent(check, { ...options, now: t0 + 2000 });
	expect(cue).toContain("changed src/math.js");
	touch(t0 + 3_000);
	const stop = { ...input, hook_event_name: "Stop", last_assistant_message: note };
	const decision = capture.stopDecision(stop, { ...options, now: t0 + 4000, launch: vi.fn() });
	expect(decision).toBeUndefined();
});

it("defers memory to the review continuation and consumes fresh verifier evidence without a second block", () => {
	const { input, options } = context("claude-code", "review-capture", "turn-review");
	capture.beginTurn({ ...input, hook_event_name: "UserPromptSubmit" }, options);
	const cue = capture.deferCaptureForReview(input, options);
	expect(cue).toContain("After review and all tools finish");
	// Review may end inconclusively: even a client omitting stop_hook_active cannot request a second continuation.
	const inconclusive = { ...input, hook_event_name: "Stop", last_assistant_message: "No finding." };
	expect(capture.stopDecision(inconclusive, options)?.decision).toBeUndefined();
	const launch = vi.fn();
	const verifiedCheck = {
		paths: ["src/math.js"],
		check: "vitest run tests/math.test.ts",
		evidence: "1 behavioral test passed",
	};
	const final = { ...input, ...stop(note) };
	const saved = capture.stopDecision(final, { ...options, launch, verifiedCheck });
	expect(saved?.systemMessage).toContain("Pharaoh is saving");
	expect(saved?.decision).toBeUndefined();
	expect(launch).toHaveBeenCalledTimes(1);
});

it("never repeats an earlier memory cue and still observes review edits and checks", () => {
	const { input, options } = context("claude-code", "review-after-cue", "same-turn");
	capture.beginTurn({ ...input, hook_event_name: "UserPromptSubmit" }, options);
	const event = (tool: Event) => capture.recordToolEvent({ ...input, ...tool }, options);
	event(edit("src/math.js"));
	expect(event(bash("npm test"))).toContain("Pharaoh memory:");
	expect(capture.deferCaptureForReview(input, options)).toBeUndefined();
	event(edit("src/math.js"));
	const launch = vi.fn();
	fs.writeFileSync(join(root, "src/worker.js"), "export const worker = () => true;\n");
	event(edit("src/worker.js"));
	event(bash("npm run lint", { hook_event_name: "PostToolUseFailure" }));
	// The prior cue controls prompting only; this new check must still be recorded.
	expect(event(bash("npm run lint"))).toBeUndefined();
	const decision =
		"Pharaoh memory: **Decision:** Run the worker check in lint.\nWhy: The worker shares lint's parser.";
	const savedMessage = capture.stopDecision(
		{ ...input, ...stop(decision) },
		{ ...options, launch },
	);
	expect(savedMessage?.systemMessage).toContain("Pharaoh is saving");
	expect(launch).toHaveBeenCalledTimes(1);
	const saved = JSON.parse(fs.readFileSync(launch.mock.calls[0][0], "utf8"));
	// A decision is saved as one, and stays a candidate until a person approves it.
	expect(saved.records[0]).toMatchObject({
		kind: "decision",
		provenance: "agent_reported",
		summary: "Run the worker check in lint.",
	});
	expect(saved.records[0]).not.toHaveProperty("status");
	expect(JSON.stringify(saved.records)).toContain("npm run lint");
	expect(JSON.stringify(saved.records)).toContain("src/worker.js");
});
