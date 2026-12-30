import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, type TestContext } from "vitest";
import {
	installHandoffFixture,
	runEvent,
	runEventLater,
	sharedHost,
} from "./fixtures/handoff-install.js";

const runners = fileURLToPath(new URL("./fixtures/", import.meta.url));
const hookRunner = "handoff-hook-runner.mjs";
const clients = ["codex", "claude-code"] as const;
type Client = (typeof clients)[number];
type Machine = ReturnType<typeof install>;
const repo = "example/handoff-fixture";
const a = {
	task: "Fix the made-up parcel counter.",
	nextAction: "Check the empty parcel bin.",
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
const counter = (value: number) => `export function target() { return ${value}; }\n`;
const sourceCode = counter(17);
function install(root: string, machine: "source" | "destination") {
	const home = join(root, machine);
	const cwd = join(home, "checkout");
	const launcher = installHandoffFixture(home, machine);
	expect(statSync(home).mode & 0o777).toBe(0o700);
	return { machine, home, launcher, cwd, dist: sharedHost().dist, rateOffset: 0 };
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

type Event = { authorityDelay?: number; [field: string]: unknown };
function invoke(machine: Machine, runner: string, args: Event) {
	// Simulate the user moving between reviews and chats. Only the request
	// window advances. An edit and its receipt stay in the same turn.
	if ("operation" in args) machine.rateOffset += 20_000;
	const argv = [join(runners, runner)];
	if (runner === hookRunner) argv.push(join(machine.dist, "local-host.js"));
	const { cwd, home } = machine;
	const fixtureEnv = { ...env(home), PHARAOH_HANDOFF_FIXTURE_PROXY: sharedHost().proxyRoot };
	const options = { cwd, env: fixtureEnv, timeout: 12_000, maxBuffer: 128 * 1024 };
	// Give a slow event its own process, whose clock starts with it, and let its pair run meanwhile.
	const run = args.authorityDelay ? runEventLater : runEvent;
	return run(argv, { ...machine, ...args }, options);
}

function chat(machine: Machine, client: Client, session_id: string, tier = "premium", delay = 0) {
	let turn = 0;
	const event = async (hook_event_name: string, fields: object, plan = tier) => {
		const turnId = `turn-${turn}`;
		const input = {
			hook_event_name,
			cwd: machine.cwd,
			session_id,
			turn_id: turnId,
			prompt_id: turnId,
			...fields,
		};
		const runner = machine.machine === "source" ? "handoff-machine-runner.mjs" : hookRunner;
		const args = { input, client, actor: 42, plan, hostedMode: "ready", authorityDelay: delay };
		const reply = await invoke(machine, runner, args);
		// An automatic save can reuse an earlier check. Anything a person sends asks twice.
		if (delay && hook_event_name === "UserPromptSubmit")
			expect(reply.authorityRequests).toBeGreaterThanOrEqual(2);
		return reply.context as string;
	};
	const prompt = (prompt: string, plan?: string) => {
		turn++;
		machine.rateOffset += 20_000;
		return event("UserPromptSubmit", { prompt }, plan);
	};
	return {
		event,
		prompt,
		async editCounter(from: number, to: number, path = "target.ts") {
			const file = join(machine.cwd, path);
			const command = `*** Begin Patch\n*** Update File: ${path}\n@@\n-${counter(from)}+${counter(to)}*** End Patch`;
			const codex = client === "codex";
			const edit = {
				tool_name: codex ? "apply_patch" : "Edit",
				tool_use_id: "made-up-parcel-edit",
				tool_input: codex
					? { command }
					: { file_path: file, old_string: `return ${from}`, new_string: `return ${to}` },
			};
			await event("PreToolUse", edit);
			writeFileSync(file, counter(to));
			const tool_response = codex
				? `Success. Updated the following files:\nM ${path}`
				: { filePath: file };
			return JSON.parse(await event("PostToolUse", { ...edit, tool_response }));
		},
		command: async (command: string, plan?: string) =>
			JSON.parse(await prompt(`Pharaoh handoff ${command}`, plan)),
	};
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
} else {
	const title =
		"moves a reviewed task between independent clones and resumes its next edit in a fresh $client $plan chat";
	const plans = (client: Client) => ["premium", "trial"].map((plan) => ({ client, plan }));
	// Overlap one client's two plans at a time. The project tests between the clients end the first pair.
	it.concurrent.for(plans("codex"))(title, { timeout: 60_000 }, movesTask);
	async function movesTask({ client, plan }: { client: Client; plan: string }, test: TestContext) {
		const { expect } = test;
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-made-up-move-")));
		try {
			const source = install(root, "source");
			const bare = join(root, "made-up.git");
			const branch = client === "codex" ? "release/v2@rc1" : "+topic";
			git(root, "init", "--bare", "-b", branch, bare);
			git(root, "clone", "--no-local", bare, source.cwd);
			git(source.cwd, "remote", "set-url", "origin", `https://github.com/${repo}.git`);
			git(source.cwd, "config", "user.name", "Made-up Fixture");
			git(source.cwd, "config", "user.email", "made-up@example.invalid");
			writeFileSync(join(source.cwd, "target.ts"), counter(1));
			writeFileSync(join(source.cwd, "package.json"), cleanConfig);
			git(source.cwd, "add", "target.ts", "package.json");
			git(source.cwd, "commit", "-m", "Seed made-up counter");
			git(source.cwd, "push", bare, `HEAD:refs/heads/${branch}`);
			const clone = (dir: string) => {
				const machine = install(dir, "destination");
				git(dir, "clone", "--no-local", bare, machine.cwd);
				git(machine.cwd, "remote", "set-url", "origin", `https://github.com/${repo}.git`);
				return machine;
			};
			const probe = clone(join(root, "probe"));
			const destination = clone(root);
			writeFileSync(join(source.cwd, "target.ts"), sourceCode);
			git(source.cwd, "commit", "-am", "Adjust made-up counter on the source only");
			const sourceHead = git(source.cwd, "rev-parse", "HEAD");
			writeFileSync(join(source.cwd, "package.json"), dirtyConfig);
			// Repair a local regression, leaving only the uninspected config edit dirty.
			writeFileSync(join(source.cwd, "target.ts"), counter(16));
			const author = chat(source, "codex", "made-up-author");
			const limit = "Do not commit or push.";
			await author.prompt(
				`${a.task}\nNext action: ${a.nextAction}\nMade-up release context. ${limit}`,
			);
			const saved = await author.editCounter(16, 17);
			expect(saved).toMatchObject({ status: "saved", pin: expect.stringMatching(/^[\w-]{32}$/) });
			const original = checkoutState(source.cwd);
			expect(original.status).toBe(" M package.json");
			const behind = checkoutState(probe.cwd);
			expect(behind.head).not.toBe(sourceHead);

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
				objective: `${a.task} Made-up release context. ${limit}`,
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
				"fixture-source-access",
			])
				expect(bytes).not.toContain(marker);

			const probeFile = join(probe.home, "received.handoff");
			const tampered = bytes.replace(edits.blocker, "Read /private/made-up-note");
			expect(tampered).not.toBe(bytes);
			writeFileSync(probeFile, tampered, { mode: 0o600 });
			const rejected = move(probe, client, "import", probeFile);
			expect(rejected.result).toEqual({ status: "invalid-brief" });
			expect(rejected.reviews).toEqual([]);
			copyFileSync(exportedFile, probeFile);
			const refused = move(probe, client, "import", probeFile);
			expect(refused.result).toEqual({ status: "source-unverifiable" });
			expect(refused.reviews).toEqual([]);
			expect(refused.notices.join(" ")).toMatch(/push status is unknown/i);
			expect(proofs(refused.requests)).toEqual([{ ...issue, receipt }]);
			expect(checkoutState(probe.cwd)).toEqual(behind);
			expect(await chat(probe, client, "made-up-empty").command("resume")).toMatchObject({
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
			// The real receiver has never run a hook or a Handoff command.
			const receivedFile = join(destination.home, "received.handoff");
			copyFileSync(exportedFile, receivedFile);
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
			const copy = move(destination, client, "export", `${receivedFile}.copy`, {
				pin: importedPin,
			});
			expect(copy.result).toEqual({ status: "original-required" });
			const resume = `Pharaoh handoff resume ${importedPin}`;
			expect(imported.notices).toContain(resume);
			const eligible = (session: string, delay = 0) =>
				chat(destination, client, session, plan, delay);
			expect(await eligible("made-up-unpinned").command("resume")).toEqual({
				status: "pin_required",
				pin: importedPin,
				command: resume,
			});
			const newer = await eligible("made-up-postage").command(`checkpoint\n${JSON.stringify(b)}`);
			expect(newer.status).toBe("saved");
			const locked = (pin: string) => ({
				status: "locked",
				count: 2,
				pin,
				sources: { local: 2, hosted: 2, overlap: 2 },
				message: `For Pro, open https://mcp.pharaoh.so/setup with the account that saved the work. With Pro or an active trial, send Pharaoh handoff resume ${pin} here.`,
			});
			const directory = join(destination.home, ".pharaoh/project-memory-client/handoff-v1");
			const [file] = readdirSync(directory).filter((name) => name.endsWith(".json"));
			const importedTask = () =>
				JSON.parse(readFileSync(join(directory, file), "utf8")).tasks.find(
					(row: { revisions: { pin: string }[] }) => row.revisions[0].pin === importedPin,
				);
			for (const restricted of ["free", "expired-trial"]) {
				const reader = chat(destination, client, `made-up-${restricted}`, restricted);
				expect(await reader.command(`resume ${importedPin}`)).toEqual(locked(importedPin));
				expect(importedTask().writer).toBeUndefined();
			}
			const summary = chat(destination, client, "made-up-count");
			expect(await summary.command("resume", "free")).toEqual(locked(newer.pin));
			// At measured network latency the confirmation alone used to overrun the design cue deadline.
			const receiver = eligible("made-up-fresh-parcel", 1_350);
			expect(importedTask().writer).toBeUndefined();
			const opened = JSON.parse(await receiver.prompt(resume));
			expect(opened).toMatchObject({
				status: "opened",
				pin: importedPin,
				imported: approved,
				commitComparison: "match",
				destinationHead: sourceHead,
				sourceWorkWarning: expect.stringMatching(/inspected files.*other files.*separately/i),
			});
			expect(opened.imported).toEqual(approved);
			expect(importedTask()).toMatchObject({
				id: opened.taskId,
				writer: { claimedPin: importedPin },
			});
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

			const refreshed = await receiver.editCounter(17, 18);
			expect(refreshed).toMatchObject({ status: "saved", pin: expect.any(String) });
			expect(refreshed.pin).not.toBe(importedPin);
			const inspect = eligible("made-up-inspector");
			expect(await inspect.command(`resume ${refreshed.pin}`)).toMatchObject({
				status: "opened",
				taskId: opened.taskId,
				imported: approved,
				pin: refreshed.pin,
			});
			const preview = await inspect.command(`withdraw ${refreshed.pin}`);
			expect(preview.status).toBe("confirm");
			const [, command] = preview.message.split("\n");
			expect(command).toMatch(
				new RegExp(`^Pharaoh handoff withdraw ${refreshed.pin} --upgrade [\\w-]{32}$`),
			);
			expect(JSON.parse(await inspect.prompt(command))).toEqual({ status: "retired" });
			expect(await inspect.command("resume")).toMatchObject({
				status: "opened",
				taskId: newer.taskId,
				pin: newer.pin,
				...b,
			});
			expect(checkoutState(source.cwd)).toEqual(original);
			const originalTask = await chat(source, "codex", "made-up-original").command("resume");
			expect(originalTask).toMatchObject({
				status: "opened",
				pin: saved.pin,
				taskId: expect.any(String),
				task: approved.objective,
				nextAction: a.nextAction,
				observedChanges: [{ path: "target.ts", change: "modified" }],
			});
			expect(bytes).not.toContain(originalTask.taskId);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	it.each([
		{ receiverClient: "codex" as const, linked: false, rename: true },
		{ receiverClient: "claude-code" as const, linked: false, rename: false },
		{ receiverClient: "claude-code" as const, linked: true, rename: false },
	])("reviews a project into $receiverClient and returns the next edit without recapping (linked $linked, committed rename $rename)", async ({
		receiverClient,
		linked,
		rename,
	}) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-project-roundtrip-")));
		try {
			const source = install(root, "source");
			const destination = install(root, "destination");
			const senderClient = receiverClient === "codex" ? "claude-code" : "codex";
			git(root, "init", "-b", "main", source.cwd);
			git(source.cwd, "remote", "add", "origin", `https://github.com/${repo}.git`);
			git(source.cwd, "config", "user.name", "Made-up Fixture");
			git(source.cwd, "config", "user.email", "made-up@example.invalid");
			writeFileSync(join(source.cwd, "target.ts"), counter(1));
			writeFileSync(join(source.cwd, "package.json"), cleanConfig);
			if (linked) writeFileSync(join(source.cwd, ".gitignore"), "fixture.cache\nnode_modules/\n");
			git(source.cwd, "add", ".");
			git(source.cwd, "commit", "-m", "Made-up parcel counter");
			git(root, "clone", "--no-local", source.cwd, destination.cwd);
			git(destination.cwd, "remote", "set-url", "origin", `https://github.com/${repo}.git`);
			const author = chat(source, senderClient, "made-up-interrupted");
			const initial = linked
				? { task: "Fix the made-up postage table.", nextAction: b.nextAction }
				: a;
			await author.prompt(`${initial.task}\nNext action: ${initial.nextAction}`);
			const saved = await author.editCounter(1, linked ? 0 : 2);
			expect(saved.status).toBe("saved");
			if (linked) {
				const child = chat(source, senderClient, "made-up-interrupted-child");
				expect(
					await child.command(`child ${saved.pin}\n${a.task}\nNext action: ${a.nextAction}`),
				).toMatchObject({ status: "pending" });
				expect((await child.editCounter(0, 2)).status).toBe("saved");
			}
			const request = join(root, "out.request");
			const path = join(root, "out.move");
			const back = join(root, "back.move");
			const send = (machine: Machine, project: string, file: string, other = {}) =>
				invoke(machine, "handoff-machine-runner.mjs", {
					operation: "project",
					project,
					path: file,
					client: machine === source ? senderClient : receiverClient,
					...other,
				});
			expect(send(destination, "challenge", request, { from: saved.pin }).result.status).toBe(
				"challenge",
			);
			for (const denied of [{ canOpen: false }, { actor: 57 }, { epoch: 2 }]) {
				const value = send(source, "export", path, { pin: saved.pin, request, ...denied });
				expect(value.reviews).toEqual([]);
				expect(value.result.status).toBe("unavailable");
				expect(existsSync(path)).toBe(false);
			}
			const exported = send(source, "export", path, { pin: saved.pin, request });
			expect(exported.result).toEqual({ status: "exported" });
			const capsule = JSON.parse(exported.reviews[0].text);
			expect(capsule.nodes).toHaveLength(linked ? 2 : 1);
			expect(capsule.nodes[0].nextAction).toBe(initial.nextAction);
			if (linked)
				expect(capsule.nodes[1]).toMatchObject({
					parentId: capsule.nodes[0].id,
					nextAction: a.nextAction,
				});
			expect(capsule.edits.changes.map((item: { path: string }) => item.path)).toEqual([
				"target.ts",
			]);
			for (const denied of [{ canOpen: false }, { actor: 57 }, { epoch: 2 }]) {
				const value = send(destination, "import", path, denied);
				expect(value.reviews).toEqual([]);
				expect(value.result.status).toBe("unavailable");
			}
			expect(send(destination, "import", path).result.status).toBe("edits-mismatch");
			expect(readFileSync(join(destination.cwd, "target.ts"), "utf8")).toBe(counter(1));
			copyFileSync(join(source.cwd, "target.ts"), join(destination.cwd, "target.ts"));
			if (linked) {
				const cache = join(source.cwd, "fixture.cache");
				const shared = join(destination.cwd, "fixture.cache");
				writeFileSync(cache, "made-up cache");
				linkSync(cache, shared);
				const refused = send(destination, "import", path);
				expect(refused.result.status).toBe("proof-unavailable");
				expect(refused.reviews).toEqual([]);
				rmSync(shared);
				const dependency = join(destination.cwd, "node_modules", "made-up");
				mkdirSync(dependency, { recursive: true });
				const alias = join(dependency, "alias");
				symlinkSync(cache, alias);
				const escaped = send(destination, "import", path);
				expect(escaped.result.status).toBe("proof-unavailable");
				expect(escaped.reviews).toEqual([]);
				rmSync(alias);
			}
			const accepted = send(destination, "import", path);
			expect(accepted.result).toMatchObject({ status: "imported", state: "ready" });
			expect(accepted.reviews[0].text).toBe(exported.reviews[0].text);
			const receiver = chat(destination, receiverClient, "made-up-project-fresh");
			const opened = await receiver.command(
				`resume ${accepted.result.pin}`,
				receiverClient === "codex" ? "trial" : "premium",
			);
			expect(opened).toMatchObject({ status: "opened", imported: { nextAction: a.nextAction } });
			const progressed = await receiver.editCounter(2, 3);
			expect(progressed.status).toBe("saved");
			expect(send(destination, "import", path).result).toMatchObject({
				status: "imported",
				pin: progressed.pin,
			});
			const reply = join(root, "back.request");
			expect(send(source, "challenge", reply, { pin: saved.pin }).result.status).toBe("challenge");
			if (rename) {
				git(destination.cwd, "config", "user.name", "Made-up Fixture");
				git(destination.cwd, "config", "user.email", "made-up@example.invalid");
				git(destination.cwd, "commit", "-am", "Advance the made-up counter");
				git(destination.cwd, "mv", "target.ts", "renamed.ts");
				git(destination.cwd, "commit", "-m", "Rename the made-up counter");
			}
			const sending = send(destination, "return", back, {
				pin: accepted.result.ref,
				request: reply,
			});
			expect(sending.result.status).toBe("exported");
			if (rename) {
				const reviewed = JSON.parse(sending.reviews[0].text);
				expect(reviewed.nodes[0].refs).toContain("target.ts");
				expect(reviewed.edits.changes).toEqual([]);
				expect(send(source, "import", back).result.status).toBe("different-head");
				git(source.cwd, "stash", "push", "--", "target.ts");
				git(source.cwd, "fetch", destination.cwd, "main");
				git(source.cwd, "merge", "--ff-only", "FETCH_HEAD");
				expect(existsSync(join(source.cwd, "target.ts"))).toBe(false);
			} else {
				expect(send(source, "import", back).result.status).toBe("edits-mismatch");
				copyFileSync(join(destination.cwd, "target.ts"), join(source.cwd, "target.ts"));
			}
			const returned = send(source, "import", back);
			expect(returned.result).toMatchObject({ status: "imported", state: "ready" });
			expect(send(source, "import", back).result).toEqual(returned.result);
			const landed = chat(source, senderClient, "made-up-after-return");
			const task = await landed.command(`resume ${returned.result.pin}`);
			expect(task).toMatchObject({ status: "opened", imported: { nextAction: a.nextAction } });
			const last = await landed.editCounter(3, 4, rename ? "renamed.ts" : "target.ts");
			expect(last.status).toBe("saved");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 150_000);
	it.concurrent.for(plans("claude-code"))(title, { timeout: 60_000 }, movesTask);
}
