import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { syncLocalWorktreeHooks } from "../runtime/runtime-hooks.mjs";
import { configureClients } from "../src/client-install.js";
import { handoffFixtureAnalyzer } from "./fixtures/memory-runtime.js";

const runners = fileURLToPath(new URL("./fixtures/", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx");
const clients = ["codex", "claude-code"] as const;
type Client = (typeof clients)[number];
type Machine = ReturnType<typeof install>;
const repo = "example/handoff-fixture";
const a = {
	task: "Fix the made-up parcel counter.",
	nextAction: "Check the empty parcel bin.",
	selector: "target.ts:target",
};
const b = {
	task: "Review the made-up postage table.",
	nextAction: "Compare the second postage row.",
	selector: "target.ts:target",
};
const edits = {
	reason: "An empty bin still counts as full.",
	blocker: "The sample bin needs a label.",
	refs: ["target.ts"],
};
const cleanConfig = '{"name":"made-up-counter","private":true}\n';
const dirtyConfig =
	'{"name":"made-up-counter","private":true,"label":"source-only-config-marker"}\n';
const sourceCode = "export function target() { return 17; }\n";
function install(root: string, machine: "source" | "destination", proxy: string) {
	const home = join(root, machine);
	const cwd = join(home, "checkout");
	const launcher = join(home, ".pharaoh", "runtimes", "mcp", "launcher-v1.mjs");
	mkdirSync(dirname(launcher), { recursive: true, mode: 0o700 });
	writeFileSync(launcher, "// Made-up managed launcher identity.\n", { mode: 0o700 });
	const options = { home, env: {} };
	const configured = configureClients(
		[
			{ client: "codex", path: join(home, ".codex", "config.toml") },
			{ client: "claude-code", path: join(home, ".claude.json") },
		],
		{ command: process.execPath, args: [launcher] },
		options,
	);
	expect(configured.map(({ status }) => status)).toEqual(["configured", "configured"]);
	for (const client of clients)
		syncLocalWorktreeHooks(client, launcher, { ...options, viaLauncher: true });
	writeFileSync(
		join(home, ".pharaoh", "credentials.json"),
		JSON.stringify({
			access_token: machine === "source" ? "fixture-source-access" : "fixture-access",
			refresh_token: `fixture-${machine}-refresh`,
			expires_at: new Date(Date.now() + 3_600_000).toISOString(),
			sse_url: "https://mcp.pharaoh.so/sse",
		}),
		{ mode: 0o600 },
	);
	expect(statSync(home).mode & 0o777).toBe(0o700);
	return { machine, home, launcher, cwd, proxy };
}

function env(home: string) {
	return {
		HOME: home,
		PATH: process.env.PATH,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: devNull,
		GIT_TERMINAL_PROMPT: "0",
		GIT_ALLOW_PROTOCOL: "file",
	};
}

function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, {
		cwd,
		env: env(cwd),
		encoding: "utf8",
		timeout: 10_000,
		stdio: "pipe",
	}).trimEnd();
}

function checkoutState(cwd: string) {
	return {
		head: git(cwd, "rev-parse", "HEAD"),
		refs: git(cwd, "show-ref"),
		index: git(cwd, "ls-files", "--stage"),
		status: git(cwd, "status", "--porcelain", "--untracked-files=all"),
		files: ["target.ts", "package.json"].map((path) => readFileSync(join(cwd, path), "utf8")),
	};
}

function invoke(machine: Machine, runner: string, args: object) {
	return JSON.parse(
		execFileSync(process.execPath, ["--import", tsx, join(runners, runner)], {
			cwd: machine.cwd,
			env: { ...env(machine.home), PHARAOH_HANDOFF_FIXTURE_PROXY: machine.proxy },
			encoding: "utf8",
			timeout: 12_000,
			maxBuffer: 128 * 1024,
			input: JSON.stringify({ ...machine, ...args }),
		}),
	);
}

function chat(machine: Machine, client: Client, session_id: string, authorityDelay = 0) {
	let turn = 0;
	const event = (hook_event_name: string, fields: object, plan = "premium") => {
		const turnId = `turn-${turn}`;
		const input = {
			hook_event_name,
			cwd: machine.cwd,
			session_id,
			turn_id: turnId,
			prompt_id: turnId,
			...fields,
		};
		const runner =
			machine.machine === "source" ? "handoff-machine-runner.mjs" : "handoff-hook-runner.mjs";
		const args = { input, client, actor: 42, plan, hostedMode: "ready", authorityDelay };
		const reply = invoke(machine, runner, args);
		if (authorityDelay && hook_event_name !== "PreToolUse")
			expect(reply.authorityRequests).toBeGreaterThanOrEqual(2);
		return reply.context as string;
	};
	const prompt = (prompt: string, plan?: string) => {
		turn++;
		return event("UserPromptSubmit", { prompt }, plan);
	};
	return {
		event,
		prompt,
		command: (command: string, plan?: string) =>
			JSON.parse(prompt(`Pharaoh handoff ${command}`, plan)),
	};
}

function consent(machine: Machine, client: Client) {
	const session = chat(machine, client, "made-up-onboarding");
	expect(session.prompt("Pharaoh handoff setup")).toContain("Pharaoh handoff consent");
	expect(session.command("consent")).toEqual({ status: "enabled" });
}

function move(
	machine: Machine,
	client: Client,
	operation: "export" | "import",
	path: string,
	extra = {},
) {
	return invoke(machine, "handoff-machine-runner.mjs", { operation, path, client, ...extra });
}

if (process.platform === "win32") {
	it("refuses to open the private transfer file on Windows", () => {
		const { selectMoveFile } = createRequire(import.meta.url)("../runtime/handoff-move-file.mjs");
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-made-up-move-")));
		const checkout = join(root, "checkout");
		const file = join(root, "parcel.handoff");
		try {
			mkdirSync(checkout);
			expect(() => selectMoveFile(file, checkout)).toThrow("Transfer file unavailable.");
			expect(existsSync(file)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
} else
	it.each(
		clients,
	)("moves a reviewed task between independent clones and resumes its next edit in a fresh %s chat", (client) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-made-up-move-")));
		try {
			const { proxyRoot: proxy } = handoffFixtureAnalyzer();
			const source = install(root, "source", proxy);
			const destination = install(root, "destination", proxy);
			const bare = join(root, "made-up.git");
			const branch = client === "codex" ? "release/v2@rc1" : "+topic";
			git(root, "init", "--bare", "-b", branch, bare);
			git(root, "clone", "--no-local", bare, source.cwd);
			git(source.cwd, "remote", "set-url", "origin", `https://github.com/${repo}.git`);
			git(source.cwd, "config", "user.name", "Made-up Fixture");
			git(source.cwd, "config", "user.email", "made-up@example.invalid");
			writeFileSync(join(source.cwd, "target.ts"), "export function target() { return 1; }\n");
			writeFileSync(join(source.cwd, "package.json"), cleanConfig);
			git(source.cwd, "add", "target.ts", "package.json");
			git(source.cwd, "commit", "-m", "Seed made-up counter");
			git(source.cwd, "push", bare, `HEAD:refs/heads/${branch}`);
			git(root, "clone", "--no-local", bare, destination.cwd);
			git(destination.cwd, "remote", "set-url", "origin", `https://github.com/${repo}.git`);
			writeFileSync(join(source.cwd, "target.ts"), sourceCode);
			git(source.cwd, "commit", "-am", "Adjust made-up counter on the source only");
			const sourceHead = git(source.cwd, "rev-parse", "HEAD");
			writeFileSync(join(source.cwd, "package.json"), dirtyConfig);
			const original = checkoutState(source.cwd);
			expect(original.status).toBe(" M package.json");
			const behind = checkoutState(destination.cwd);
			expect(behind.head).not.toBe(sourceHead);

			consent(source, "codex");
			consent(destination, client);
			const saved = chat(source, "codex", "made-up-author").command(
				`checkpoint\n${JSON.stringify(a)}`,
			);
			expect(saved).toMatchObject({ status: "saved", pin: expect.any(String) });
			const exportedFile = join(source.home, "parcel.handoff");
			const invalid = move(source, "codex", "export", exportedFile, {
				pin: saved.pin,
				edits: { ...edits, reason: "Read /private/made-up-note" },
			});
			expect(invalid.result).toEqual({ status: "invalid-brief" });
			expect(invalid.requests).not.toContainEqual(expect.objectContaining({ receipt: null }));
			expect(invalid.reviews).toEqual([]);
			expect(existsSync(exportedFile)).toBe(false);
			const exported = move(source, "codex", "export", exportedFile, { pin: saved.pin, edits });
			expect(exported.result).toEqual({ status: "exported" });
			const bytes = readFileSync(exportedFile, "utf8");
			expect(Buffer.byteLength(bytes)).toBeLessThan(16_384);
			expect(statSync(exportedFile).mode & 0o777).toBe(0o600);
			const envelope = JSON.parse(bytes);
			const { brief, receipt } = envelope;
			expect(envelope).toEqual({ version: 1, brief, receipt });
			const approved = {
				version: 1,
				repo,
				githubRepoId: 7,
				branch,
				head: sourceHead,
				localEdits: "none-observed-in-inspected-files",
				objective: a.task,
				nextAction: a.nextAction,
				...edits,
			};
			expect(brief).toEqual({ ...approved, salt: expect.stringMatching(/^[\w-]{32}$/) });
			expect(receipt).toEqual({
				expiresAt: expect.any(Number),
				mac: expect.stringMatching(/^[a-f0-9]{64}$/),
			});
			const reviewed = `${JSON.stringify(brief, null, 2)}\n`;
			expect(bytes).toContain(reviewed);
			expect(exported.reviews.map((review: { text: string }) => review.text)).toEqual([reviewed]);
			const digest = createHash("sha256").update(reviewed).digest("hex");
			const issue = {
				repo,
				scope: {
					actor: 42,
					tenantId: "fixture-tenant",
					installationId: 3,
					githubRepoId: 7,
					repoAccessEpoch: 1,
				},
				digest,
				receipt: null,
			};
			const proofs = (requests: object[]) =>
				requests.filter((request) => Object.hasOwn(request, "receipt"));
			expect(proofs(exported.requests)).toEqual([issue]);
			for (const marker of [
				root,
				sourceCode.trim(),
				"source-only-config-marker",
				saved.pin,
				saved.taskId,
				"fixture-source-access",
			])
				expect(bytes).not.toContain(marker);

			const receivedFile = join(destination.home, "received.handoff");
			const tampered = bytes.replace(edits.blocker, "Read /private/made-up-note");
			expect(tampered).not.toBe(bytes);
			writeFileSync(receivedFile, tampered, { mode: 0o600 });
			const rejected = move(destination, client, "import", receivedFile);
			expect(rejected.result).toEqual({ status: "invalid-brief" });
			expect(rejected.reviews).toEqual([]);
			copyFileSync(exportedFile, receivedFile);
			const refused = move(destination, client, "import", receivedFile);
			expect(refused.result).toEqual({ status: "source-unverifiable" });
			expect(refused.reviews).toEqual([]);
			expect(refused.notices.join(" ")).toMatch(/push status is unknown/i);
			expect(proofs(refused.requests)).toEqual([{ ...issue, receipt }]);
			expect(checkoutState(destination.cwd)).toEqual(behind);
			expect(chat(destination, client, "made-up-empty").command("resume")).toMatchObject({
				status: "missing",
				count: 0,
			});

			// Only the human transfers the commit. The source's config edit stays in that clone.
			git(source.cwd, "push", bare, `HEAD:refs/heads/${branch}`);
			git(destination.cwd, "fetch", bare, `refs/heads/${branch}`);
			git(destination.cwd, "merge", "--ff-only", "FETCH_HEAD");
			const aligned = checkoutState(destination.cwd);
			expect(aligned).toMatchObject({
				head: sourceHead,
				status: "",
				files: [sourceCode, cleanConfig],
			});
			const imported = move(destination, client, "import", receivedFile);
			expect(imported.result).toMatchObject({
				status: "imported",
				pin: expect.stringMatching(/^[\w-]{32}$/),
			});
			expect(imported.reviews.map((review: { text: string }) => review.text)).toEqual([reviewed]);
			expect(proofs(imported.requests)).toEqual([
				{ ...issue, receipt },
				{ ...issue, receipt },
			]);
			expect(checkoutState(destination.cwd)).toEqual(aligned);
			const importedPin = imported.result.pin;
			expect(importedPin).not.toBe(saved.pin);
			expect(move(destination, client, "import", receivedFile).result).toEqual(imported.result);
			const copy = move(destination, client, "export", receivedFile + ".copy", {
				pin: importedPin,
			});
			expect(copy.result).toEqual({ status: "original-required" });
			const resume = `Pharaoh handoff resume ${importedPin}`;
			expect(imported.notices).toContain(resume);
			const unpinned = chat(destination, client, "made-up-unpinned").command("resume");
			expect(unpinned).toEqual({
				status: "pin_required",
				pin: importedPin,
				command: `Pharaoh handoff resume ${importedPin}`,
			});
			const newer = chat(destination, client, "made-up-postage").command(
				`checkpoint\n${JSON.stringify(b)}`,
			);
			expect(newer.status).toBe("saved");
			expect(chat(destination, client, "made-up-count").command("resume", "free")).toMatchObject({
				status: "locked",
				count: 2,
				pin: newer.pin,
			});
			// At measured network latency the confirmation alone used to overrun the design cue deadline.
			const receiver = chat(destination, client, "made-up-fresh-parcel", 1_350);
			const opened = JSON.parse(receiver.prompt(resume));
			expect(opened).toMatchObject({
				status: "opened",
				pin: importedPin,
				imported: approved,
				commitComparison: "match",
				destinationHead: sourceHead,
				sourceWorkWarning: expect.stringMatching(/inspected files.*other files.*separately/i),
			});
			expect(opened.imported).toEqual(approved);
			expect(opened.taskId).not.toBe(newer.taskId);
			for (const marker of [
				b.task,
				b.nextAction,
				brief.salt,
				receipt.mac,
				receivedFile,
				"source-only-config-marker",
			])
				expect(JSON.stringify(opened)).not.toContain(marker);

			const file = join(destination.cwd, "target.ts");
			const edit =
				client === "codex"
					? {
							tool_name: "apply_patch",
							tool_input: {
								command:
									"*** Begin Patch\n*** Update File: target.ts\n@@\n-export function target() { return 17; }\n+export function target() { return 18; }\n*** End Patch",
							},
						}
					: {
							tool_name: "Edit",
							tool_input: { file_path: file, old_string: "return 17", new_string: "return 18" },
						};
			const tool_use_id = "made-up-parcel-edit";
			receiver.event("PreToolUse", { ...edit, tool_use_id });
			writeFileSync(file, sourceCode.replace("17", "18"));
			const refreshed = JSON.parse(
				receiver.event("PostToolUse", {
					...edit,
					tool_use_id,
					tool_response:
						client === "codex"
							? "Success. Updated the following files:\nM target.ts"
							: { filePath: file },
				}),
			);
			expect(refreshed).toMatchObject({ status: "saved", pin: expect.any(String) });
			expect(refreshed.pin).not.toBe(importedPin);
			const inspect = chat(destination, client, "made-up-inspector");
			expect(inspect.command(`resume ${refreshed.pin}`)).toMatchObject({
				status: "opened",
				taskId: opened.taskId,
				imported: approved,
				pin: refreshed.pin,
			});
			expect(inspect.command(`done ${refreshed.pin}`)).toEqual({ status: "retired" });
			expect(inspect.command("resume")).toMatchObject({
				status: "opened",
				taskId: newer.taskId,
				pin: newer.pin,
				...b,
			});
			expect(checkoutState(source.cwd)).toEqual(original);
			expect(chat(source, "codex", "made-up-original").command("resume")).toMatchObject({
				status: "opened",
				pin: saved.pin,
				taskId: saved.taskId,
				...a,
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 60_000);
