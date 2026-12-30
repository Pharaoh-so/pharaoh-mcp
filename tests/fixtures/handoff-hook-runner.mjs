import assert from "node:assert/strict";
import { execFile, execFileSync, fork, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import fs, {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { MessageChannel, parentPort, receiveMessageOnPort, Worker } from "node:worker_threads";
import { memoryClientRoot } from "../../project-memory/client-settings.mjs";
import { handoffDraftCipher, openHandoff } from "../../project-memory/handoff-store.mjs";
import { conversationMemoryBinding, withLocalStateLock } from "../../project-memory/local.mjs";
import {
	requestHandoffAuthority,
	requestHandoffCount,
	requestHandoffMirror,
	reserveHandoffLaunch,
} from "../../project-memory/memory-api.mjs";
import { writeHookPreferences } from "../../project-memory/preferences.mjs";
import { handoffPromptIntent } from "../../runtime/handoff.mjs";
import { runHandoffListCommand } from "../../runtime/handoff-move-command.mjs";
import {
	handleLocalWorktreeHook,
	runHook,
	runQuotaCommand,
} from "../../runtime/local-worktree-hook.mjs";

export default async function runHookEvent(event) {
	const { worktreeHookAnalysis } = process.argv[2]
		? await import(pathToFileURL(process.argv[2]).href)
		: await import("../../src/local-host.ts");

	const {
		input,
		client,
		home,
		launcher,
		plan,
		actor,
		hostedMode,
		authorityDelay,
		competingSends,
		barrier,
		rateOffset,
		slowWindow,
		designCue,
		quota,
		proxyRoot,
		repoAccessEpoch = 1,
		later,
		checkoutMs,
	} = event;
	// Run this hook as if that much time had passed since the ones before it.
	if (later) {
		const now = Date.now;
		Date.now = () => now() + later;
	}

	const analyzer = worktreeHookAnalysis.installedLocalAnalyzer(
		proxyRoot ?? process.env.PHARAOH_HANDOFF_FIXTURE_PROXY,
	);
	assert(analyzer, "Use an installed pinned analyzer or the source-built analyzer fixture");
	globalThis[Symbol.for("pharaoh.launcher")] = { path: launcher };
	let authorityRequests = 0;
	const expectedPriority =
		input.hook_event_name === "UserPromptSubmit" &&
		(/^\s*pharaoh handoff\b/i.test(input.prompt) ||
			(client === "codex" && handoffPromptIntent(input)))
			? undefined
			: "background";
	const hostedRequests = [];
	async function pauseReader() {
		const resume = once(process, "message");
		process.send(barrier);
		await resume;
	}
	// Simulate inter-turn pauses while preserving elapsed cooldowns within each hook.
	const rateClock = rateOffset ? () => Date.now() + rateOffset : undefined;
	let hostedCount;
	let callerSnapshotTime;
	let deliveryRace;
	let slowClaim = false;
	let invalidated = false;
	const hostedFile = join(home, ".pharaoh", "fixture-handoff-hosted.json");
	const scope = {
		actor,
		tenantId: "fixture-tenant",
		installationId: 3,
		githubRepoId: 7,
		repoAccessEpoch,
	};
	function hostedFetch(operation) {
		return async (url, request) => {
			hostedRequests.push(operation);
			assert.equal(url, `https://mcp.pharaoh.so/api/project-memory/handoff/${operation}`);
			assert.equal(request.redirect, "error");
			assert.equal(request.headers.Authorization, "Bearer fixture-access");
			assert.equal(request.headers["X-Pharaoh-Handoff-Priority"], expectedPriority);
			const body = JSON.parse(request.body);
			assert.equal(body.repo, "example/handoff-fixture");
			assert.deepEqual(body.scope, scope);
			const ids = operation === "mirror" ? body.taskIds : body.localTaskIds;
			assert(ids.every((id) => /^[A-Za-z0-9_-]{32}$/.test(id)));
			assert.deepEqual(
				Object.keys(body).sort(),
				operation === "mirror"
					? ["installationRef", "repo", "scope", "sequence", "taskIds"]
					: ["localTaskIds", "repo", "scope"],
			);
			if (hostedMode === `${operation}-offline`) return new Response(null, { status: 503 });
			if (hostedMode === `${operation}-denied`) return new Response(null, { status: 404 });
			if (hostedMode === "mirror-conflict" && hostedRequests.length === 1)
				return Response.json({ error: "conflict" }, { status: 409 });
			const manifests = existsSync(hostedFile) ? JSON.parse(readFileSync(hostedFile, "utf8")) : {};
			if (operation === "count") {
				const hosted = new Set(Object.values(manifests).flatMap((manifest) => manifest.taskIds));
				hostedCount = hosted.size;
				return Response.json({
					count: hosted.size,
					overlap: ids.filter((id) => hosted.has(id)).length,
				});
			}
			assert.match(body.installationRef, /^[A-Za-z0-9_-]{32}$/);
			assert(Number.isSafeInteger(body.sequence) && body.sequence > 0);
			const prior = manifests[body.installationRef];
			if (prior?.sequence > body.sequence) return Response.json({ status: "stale" });
			if (prior?.sequence === body.sequence) {
				assert.deepEqual(prior.taskIds, ids);
				return Response.json({ status: "unchanged" });
			}
			manifests[body.installationRef] = { sequence: body.sequence, taskIds: ids };
			writeFileSync(hostedFile, JSON.stringify(manifests), { mode: 0o600 });
			return Response.json({ status: "mirrored" });
		};
	}
	// These requests are optional and stop after half a second. A stalled test machine doesn't count
	// against that. "slow-upload" and slow windows do.
	async function timed(options, request) {
		assert(options.timeoutMs <= 500);
		const now = performance.now;
		const started = performance.now();
		let reads = 0;
		if (!slowWindow)
			performance.now = () => started + (plan === "slow-upload-analysis" && reads++ ? 550 : 0);
		try {
			return await request({ ...options, rateClock });
		} finally {
			performance.now = now;
		}
	}
	const lists = [];
	let grantBusy = false;
	let releaseGrant;
	let branchReads = 0;
	const loadAnalysis = async () => ({
		...worktreeHookAnalysis,
		...(designCue && { readFirstPromptDesign: async () => ({ text: designCue }) }),
		installedLocalAnalyzer: () => analyzer,
		resolveLocalCheckout(cwd, reader, deadline) {
			const result = worktreeHookAnalysis.resolveLocalCheckout(
				cwd,
				reader ?? analyzer.reader,
				deadline,
			);
			// Reading this checkout used up that much of the hook's time.
			if (checkoutMs) {
				const now = performance.now;
				performance.now = () => now() + checkoutMs;
			}
			if (!grantBusy && plan?.endsWith("-grant-analysis") && deadline === undefined) {
				grantBusy = true;
				const lock = join(home, ".pharaoh", "local-worktree", "observer.lock");
				mkdirSync(lock, { mode: 0o700 });
				if (plan.startsWith("early-")) {
					// The failed grant has returned. Switch before the hook's first async recovery read.
					queueMicrotask(() => {
						const cmd =
							plan === "early-switch-grant-analysis"
								? ["switch", "-q", "other"]
								: ["commit", "-q", "--allow-empty", "-m", "Advance fixture head"];
						execFileSync("git", cmd, { cwd: input.cwd });
						rmdirSync(lock);
					});
					return result;
				}
				if (plan !== "held-grant-analysis")
					releaseGrant = () => {
						if (plan === "superseded-grant-analysis")
							handleLocalWorktreeHook(
								{ ...input, turn_id: "later", prompt_id: "later", prompt: "Another made-up turn" },
								{ home, client },
							);
						if (plan === "switch-grant-analysis")
							execFileSync("git", ["switch", "-qc", "fixture-switch"], { cwd: input.cwd });
						const guard = { withdraw: "off", expiry: "expiry", generation: "generation" }[
							plan.split("-")[0]
						];
						if (guard) withdraw({ home, root: memoryClientRoot(home) }, guard);
						rmdirSync(lock);
					};
			}
			return result;
		},
		verifiedCodingClients: (options) =>
			worktreeHookAnalysis.verifiedCodingClients({ ...options, home, env: {} }),
		readHandoffCheckout(...args) {
			branchReads++;
			const live = worktreeHookAnalysis.readHandoffCheckout(...args);
			// Release only after the native reader has captured its original checkout.
			if (releaseGrant) {
				setImmediate(releaseGrant);
				releaseGrant = undefined;
			}
			if (slowClaim) {
				// Simulate a slow first checkout read before encountering the lock.
				// The native deadline still includes the entire 550 ms.
				slowClaim = false;
				const now = performance.now.bind(performance);
				performance.now = () => now() + 550;
			}
			// Invalidate after the synchronous open completes, before handoffTurn delivers it.
			if (deliveryRace && !invalidated) {
				invalidated = true;
				queueMicrotask(() => {
					if (plan === "expired-analysis") performance.now = () => Number.MAX_SAFE_INTEGER;
					else if (plan === "slow-draft-analysis") slowClaim = true;
					else
						handleLocalWorktreeHook(
							{ ...input, turn_id: "new-turn", prompt_id: "new-turn", prompt: "Made-up new turn" },
							{ home, client },
						);
				});
			}
			return live;
		},
		async resumeHandoffEvidence(...args) {
			if (plan === "changed-during-analysis") {
				const path = join(input.cwd, "target.ts");
				const prior = readFileSync(path);
				const confirm = args[5];
				try {
					args[5] = async () => {
						const allowed = await confirm();
						writeFileSync(path, "export function target() { return 501; }\n");
						return allowed;
					};
					const evidence = await worktreeHookAnalysis.resumeHandoffEvidence(...args);
					assert(evidence.gaps.includes("worktree-changed"));
					return evidence;
				} finally {
					writeFileSync(path, prior);
				}
			}
			const evidence = await worktreeHookAnalysis.resumeHandoffEvidence(...args);
			if (barrier === "opened") await pauseReader();
			if (
				[
					"busy-draft-analysis",
					"slow-draft-analysis",
					"withdraw-draft-analysis",
					"held-draft-analysis",
				].includes(plan)
			) {
				// Occupy the cap for the first synchronous claim. Model release on
				// the next event-loop turn, optionally withdrawing consent before retry.
				const root = memoryClientRoot(home);
				const cap = join(root, "handoff-drafts.lock");
				mkdirSync(cap, { mode: 0o700 });
				if (plan !== "held-draft-analysis")
					setImmediate(() => {
						if (plan === "withdraw-draft-analysis") withdraw({ home, root }, "off");
						rmdirSync(cap);
					});
			}
			deliveryRace = ["expired-analysis", "superseded-analysis", "slow-draft-analysis"].includes(
				plan,
			);
			if (plan === "commit-after-analysis")
				execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "Advance fixture HEAD"], {
					cwd: input.cwd,
				});
			if (plan === "fixture-timestamp-analysis")
				return { ...evidence, capturedAt: Date.UTC(2030, 0, 1) };
			callerSnapshotTime = evidence.capturedAt;
			if (plan === "changed-after-analysis")
				execFileSync("git", ["switch", "-qc", "fixture-churn"], { cwd: input.cwd });
			if (plan === "new-head-after-analysis") {
				const result = await runHook(client, loadAnalysis, {
					handoffFetch,
					home,
					env: {},
					argv: [],
					readInput: async () => ({
						...input,
						session_id: "synthetic-competing-writer",
						prompt: `Pharaoh handoff checkpoint\n${JSON.stringify({
							task: "Fix the made-up competing task.",
							nextAction: "Run the made-up check.",
							selector: "target.ts:target",
						})}`,
					}),
				});
				assert.match(result.hookSpecificOutput.additionalContext, /"status":"saved"/);
			}
			return evidence;
		},
		handoffMirror: hostedMode
			? (repo, scope, manifest, credentials, options) => {
					if (plan === "mirror-switch-analysis") {
						const { refresh } = options.recovery;
						options.recovery.refresh = async () => {
							const allowed = await refresh();
							execFileSync("git", ["switch", "-qc", "fixture-switch"], { cwd: input.cwd });
							return allowed;
						};
					}
					const fetcher = hostedFetch("mirror");
					return timed(options, (limits) =>
						requestHandoffMirror(repo, scope, manifest, credentials, { ...limits, fetcher }),
					);
				}
			: undefined,
		// The process that sends the list later. It runs here, once the hook has its answer.
		sendHandoffList: (cwd, args) => lists.push({ cwd, args }),
		handoffCount: hostedMode
			? (repo, scope, taskIds, credentials, options) =>
					timed(options, (limits) =>
						requestHandoffCount(repo, scope, taskIds, credentials, {
							...limits,
							fetcher: hostedFetch("count"),
						}),
					)
			: undefined,
		handoffAuthority(repo, credentials, options) {
			assert.equal(typeof options.fetcher, "function");
			const fetcher = quota ? handoffFetch : options.fetcher;
			const recovery = options.recovery;
			if (slowWindow && recovery) {
				// Hold the request window for as long as a slow Git read would on a busy computer.
				const { canDebit } = recovery;
				recovery.canDebit = () => {
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, slowWindow);
					return canDebit();
				};
			}
			if (barrier && recovery?.arm) {
				const { arm, refresh } = recovery;
				let changed;
				recovery.arm = () => {
					const armed = arm();
					if (armed && barrier === "waiting") changed = pauseReader();
					return armed;
				};
				recovery.refresh = async () => {
					// What the test changes during the wait is in place by its end, however slow the machine.
					await changed;
					const clear = await refresh();
					if (clear && barrier === "before-debit") await pauseReader();
					return clear;
				};
			}
			const { handoffAuthority } = worktreeHookAnalysis;
			return handoffAuthority(repo, credentials, { ...options, fetcher, rateClock });
		},
	});

	async function handoffFetch(url, request) {
		authorityRequests++;
		if (authorityRequests === 1 && barrier === "response") await pauseReader();
		if (authorityRequests === 2 && competingSends) {
			for (let n = 0; n < competingSends; n++) {
				await requestHandoffAuthority(
					"example/handoff-fixture",
					{
						access_token: "fixture-competitor",
						sse_url: "https://mcp.pharaoh.so/sse",
						expires_at: new Date(Date.now() + 60_000).toISOString(),
					},
					{ home, fetcher: async () => Response.json({ ...scope, canOpen: true }) },
				);
			}
		}
		if (authorityDelay) await delay(authorityDelay, undefined, { signal: request.signal });
		assert.equal(String(url), "https://mcp.pharaoh.so/api/project-memory/handoff/authority");
		assert.equal(request.redirect, "error");
		assert.deepEqual(JSON.parse(request.body), { repo: "example/handoff-fixture" });
		assert.equal(request.headers.Authorization, "Bearer fixture-access");
		assert.equal(request.headers["X-Pharaoh-Handoff-Priority"], expectedPriority);
		if (plan === "timeout") throw new DOMException("made-up private error", "TimeoutError");
		if (plan === "rejected") return new Response(null, { status: 401 });
		if (plan === "limited" || (plan === "limited-analysis" && authorityRequests === 2))
			return new Response(null, { status: 429 });
		if (plan === "private-error")
			return Response.json(
				{ error: "locked", message: "made-up private error in /private/fixture" },
				{ status: 403 },
			);
		if (plan === "access-revoked" || (plan === "confirmation-revoked" && authorityRequests === 2))
			return Response.json({ error: "access_revoked" }, { status: 404 });
		if (plan === "authority-unavailable") return new Response(null, { status: 503 });
		// "flaky-1-2" refuses the first and second checks. "-withdraw" also turns Handoff off.
		if (plan.startsWith("flaky-") && plan.split("-").includes(String(authorityRequests))) {
			if (plan.endsWith("-withdraw")) withdraw({ home, root: memoryClientRoot(home) }, "off");
			return new Response(null, { status: 503 });
		}
		if (plan === "incomplete") return Response.json({ ...scope });
		if (plan === "revoked") return new Response(null, { status: 404 });
		if (plan === "confirmation-unavailable" && authorityRequests >= 2)
			return new Response(null, { status: 503 });
		return Response.json({
			...scope,
			canOpen:
				plan === "premium" ||
				plan === "trial" ||
				plan === "confirmation-revoked" ||
				plan.includes("-analysis"),
		});
	}
	let result;
	if (quota) {
		const chunks = [];
		const bytes = Buffer.from(` ${JSON.stringify(input)}\r\n`);
		const exit = await runQuotaCommand(join(home, "incumbent.sh"), [], {
			loadAnalysis,
			home,
			env: {},
			input: Readable.from([bytes]),
			output: new Writable({
				write(chunk, _encoding, done) {
					chunks.push(chunk);
					done();
				},
			}),
		});
		assert.equal(exit.code, 7);
		assert.deepEqual(Buffer.concat(chunks), bytes);
	} else {
		result = await runHook(client, loadAnalysis, {
			handoffFetch,
			home,
			env: {},
			readInput: async () => input,
			argv: [],
			designDeadline: 2_400,
		});
	}
	for (const { cwd, args } of lists) {
		const fetcher = async (url, request) =>
			String(url).endsWith("/mirror")
				? hostedFetch("mirror")(url, request)
				: Response.json({ ...scope, canOpen: false });
		const analysis = await loadAnalysis();
		const deps = { analysis, entry: launcher, viaLauncher: true, home, env: {}, cwd, rateClock };
		// The installed command ignores a failure too.
		await runHandoffListCommand(args, { ...deps, fetcher }).catch(() => {});
	}

	if (plan?.endsWith("-grant-analysis")) assert(grantBusy && !releaseGrant);
	if (["expired-analysis", "superseded-analysis", "slow-draft-analysis"].includes(plan))
		assert(invalidated);
	if (plan === "slow-draft-analysis") assert(!slowClaim);
	if (plan === "mirror-switch-analysis" || plan === "switch-grant-analysis")
		assert.equal(
			execFileSync("git", ["branch", "--show-current"], {
				cwd: input.cwd,
				encoding: "utf8",
			}).trim(),
			"fixture-switch",
		);
	process.stdout.write(
		JSON.stringify({
			denied: result?.hookSpecificOutput?.permissionDecisionReason,
			context: result?.hookSpecificOutput?.additionalContext ?? "",
			...(result?.systemMessage && { systemMessage: result.systemMessage }),
			authorityRequests,
			...(input.hook_event_name === "SessionStart" && { branchReads }),
			...(callerSnapshotTime != null && { callerSnapshotTime }),
			...(hostedMode && { hostedRequests, hostedCount }),
		}),
	);
}

let relay;
function askRelay(args, input, options) {
	relay ??= new Worker(new URL(import.meta.url), { argv: ["--relay-events"], execArgv: [] });
	relay.unref();
	const { port1, port2 } = new MessageChannel();
	const answered = new Int32Array(new SharedArrayBuffer(4));
	const env = { ...(options.env ?? process.env) };
	const event = { maxBuffer: 2 ** 20, ...options, args, input, env };
	relay.postMessage({ event, answered, port: port2 }, [port2]);
	return { answered, port: port1 };
}

function readAnswer(port, { output, error } = { error: "The event relay gave no answer" }) {
	port.close();
	if (error) throw new Error(error);
	return JSON.parse(output);
}

/** Run a hook script on a warm process, or a fresh one, and block until its answer. */
export function runEvent(args, input, options) {
	const { answered, port } = askRelay(args, input, options);
	Atomics.wait(answered, 0, 0, options.timeout + 5_000);
	return readAnswer(port, receiveMessageOnPort(port)?.message);
}

/** Run it in a fresh process without blocking, so tests that wait on a slow service can overlap. */
export async function runEventLater(args, input, options) {
	const { port } = askRelay(args, input, { ...options, fresh: true });
	const [answer] = await once(port, "message");
	return readAnswer(port, answer);
}

/**
 * Tests can block or overlap, so a thread of its own owns the processes and enforces each limit.
 * Three warm processes take turns: what an event leaves in memory can't reach the next two.
 */
function relayEvents() {
	const hosts = [];
	let turn = 0;
	function startHost() {
		const stdio = ["ignore", "pipe", "pipe", "ipc"];
		const child = fork(fileURLToPath(import.meta.url), ["--host-events"], { execArgv: [], stdio });
		const host = { child, stdout: "", stderr: "", changed() {} };
		for (const name of ["stdout", "stderr"])
			child[name].setEncoding("utf8").on("data", (text) => {
				host[name] += text;
				host.changed();
			});
		child.once("close", (code, signal) => {
			host.ended = `The hook process ended early (${host.stopped ?? signal ?? code})`;
			host.changed();
		});
		return host;
	}
	async function askHost({ timeout, maxBuffer, ...event }) {
		const slot = turn++ % 3;
		hosts[slot] ??= startHost();
		const host = hosts[slot];
		const stop = (reason) => {
			host.stopped = reason;
			host.child.kill("SIGKILL");
		};
		const limit = setTimeout(stop, timeout, `no answer in ${timeout} ms`);
		host.child.send(event, () => {});
		await new Promise((done) => {
			host.changed = () => {
				if (host.ended) done();
				else if (host.stdout.length > maxBuffer) stop("too much output");
				else if (host.stdout.endsWith("\0")) done();
			};
			host.changed();
		});
		clearTimeout(limit);
		const { ended, stdout, stderr } = host;
		if (ended) hosts[slot] = undefined;
		assert(!ended, `${ended}\n${stderr}`);
		Object.assign(host, { stdout: "", stderr: "" });
		return stdout.slice(0, -1);
	}
	async function startFresh({ args, input, ...options }) {
		const running = promisify(execFile)(process.execPath, args, options);
		running.child.stdin.end(JSON.stringify(input));
		return (await running).stdout;
	}
	parentPort.on("message", async ({ event: { fresh, ...event }, answered, port }) => {
		const answer = await (fresh ? startFresh(event) : askHost(event)).then(
			(output) => ({ output }),
			(error) => ({ error: error.message }),
		);
		port.postMessage(answer);
		Atomics.store(answered, 0, 1);
		Atomics.notify(answered, 0);
	});
}

/** Give each event what a new process would: its own folder, arguments, environment and clock. */
function hostEvents() {
	const home = process.cwd();
	const date = Date.now;
	const now = performance.now.bind(performance);
	const running = () => process.getActiveResourcesInfo().length;
	// Opening these leaves pipes that never close, so open them before counting.
	void [process.stdout, process.stderr];
	let idle;
	process.on("message", async ({ args, input, cwd, env }) => {
		idle ??= running();
		process.chdir(cwd);
		process.argv = [process.execPath, ...args];
		for (const name of Object.keys(process.env)) delete process.env[name];
		Object.assign(process.env, env);
		const started = now();
		performance.now = () => now() - started;
		Date.now = date;
		const { default: run } = await import(pathToFileURL(args[0]).href);
		await run(input);
		// A new process would end only once nothing it started is still running.
		while (running() > idle) await delay(1);
		assert(!process.exitCode, "The hook event set an exit code");
		process.chdir(home);
		process.stdout.write("\0");
	});
}

/** Save one home of each kind for tests that run in turn, and put it back as it was before each. */
export function reuseHome(save) {
	const kept = new Map();
	return (kind = "ready") => {
		const last = kept.get(kind);
		// Its requests count toward a one-minute limit, so save again before they get old.
		if (last && Date.now() - last.savedAt < 10_000) {
			last.restore();
			return last.fixture;
		}
		const savedAt = Date.now();
		const fixture = save(kind);
		kept.set(kind, { fixture, restore: rememberHome(fixture.home), savedAt });
		return fixture;
	};
}

/** Remember every file under a home. The function it returns puts them back. */
function rememberHome(home) {
	const list = () => readdirSync(home, { recursive: true });
	const read = (name) => {
		const path = join(home, name);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		assert(!stat || stat.isFile() || stat.isDirectory());
		return { path, mode: stat?.mode, bytes: stat?.isFile() ? readFileSync(path) : undefined };
	};
	const saved = new Map(list().map((name) => [name, read(name)]));
	return () => {
		for (const name of list())
			if (!saved.has(name)) rmSync(join(home, name), { recursive: true, force: true });
		// Leave what hasn't changed. A checkout is known by its folder's own identity.
		for (const [name, { path, mode, bytes }] of saved) {
			const now = read(name);
			if (now.mode === mode && (!bytes || now.bytes.equals(bytes))) continue;
			rmSync(path, { recursive: true, force: true });
			if (bytes) writeFileSync(path, bytes);
			else mkdirSync(path);
			chmodSync(path, mode & 0o777);
		}
	};
}

/** Save through the installed hook before Stop, retaining the exact pin from PostToolUse. */
export function saveFixtureEdit(home, checkout, hostedMode, sibling = false) {
	const cwd = sibling ? join(home, "second-reader") : checkout.cwd;
	if (sibling) checkout.git("worktree", "add", "-q", "-b", "second", cwd);
	const file = sibling ? "caller.ts" : "target.ts";
	const task = sibling ? "Fix the caller." : "Fix the parser.";
	const session = sibling ? "second-writer" : "fixture-writer";
	const submit = (event) =>
		checkout.send(
			{ cwd, session_id: session, turn_id: "first", ...event },
			{ plan: "trial", hostedMode },
		);
	assert(submit({ hook_event_name: "UserPromptSubmit", prompt: task }).authorityRequests > 0);
	const edit = {
		tool_name: "apply_patch",
		tool_use_id: "edit",
		tool_input: {
			command: `*** Begin Patch\n*** Update File: ${file}\n@@\n+fixture\n*** End Patch`,
		},
	};
	assert(submit({ ...edit, hook_event_name: "PreToolUse" }).authorityRequests > 0);
	writeFileSync(
		join(cwd, file),
		sibling
			? "export function seededCaller() { return 3; }\n"
			: "export function target() { return 2; }\n",
	);
	const saved = JSON.parse(
		submit({
			...edit,
			hook_event_name: "PostToolUse",
			tool_response: `Success. Updated the following files:\nM ${file}`,
		}).context,
	);
	assert.equal(saved.status, "saved");
	const root = memoryClientRoot(home);
	const window = join(root, "request-window.json");
	const bytes = () => readFileSync(window, "utf8");
	const state = () => JSON.parse(bytes());
	const expected = {
		status: "opened",
		pin: saved.pin,
		task,
		observedChanges: [{ path: file, change: "modified" }],
	};
	return {
		...checkout,
		cwd,
		home,
		root,
		bytes,
		state,
		expected,
		lock: `${window}.lock`,
		drafts: join(root, "handoff-drafts.lock"),
		siblingEdit: () => saveFixtureEdit(home, checkout, hostedMode, true),
	};
}

function environment(home) {
	return { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
}

export async function lockOwner(home, age = 0) {
	const child = fork(fileURLToPath(import.meta.url), ["--hold-window", home, String(age)], {
		env: environment(home),
		execArgv: [],
		timeout: 25_000,
	});

	const exit = once(child, "exit");
	assert.equal((await Promise.race([once(child, "message"), exit]))[0], "locked");
	return async () => {
		child.kill("SIGKILL");
		// Hold the caller until the owner is dead, so a waiting reader meets a dead lock.
		const state = () => spawnSync("ps", ["-o", "stat=", "-p", child.pid], { encoding: "utf8" });
		while (/^[^Z\s]/.test(state().stdout.trim()));
		assert.deepEqual(await exit, [null, "SIGKILL"]);
	};
}

export async function abandonLock(home, age = 0) {
	const kill = await lockOwner(home, age);
	await kill();
}

export async function readOnce(
	{ home, launcher, cwd, proxyRoot, host },
	{ input, ...options } = {},
	barrier,
) {
	const started = performance.now();
	const child = fork(fileURLToPath(import.meta.url), [host], {
		env: environment(home),
		execArgv: [],
		silent: true,
		timeout: 24_000,
	});
	let output = "";
	child.stdout?.on("data", (chunk) => {
		output += chunk;
	});
	const closed = once(child, "close");
	const paused = barrier && once(child, "message");
	child.stdin?.end(
		JSON.stringify({
			home,
			proxyRoot,
			launcher,
			actor: 42,
			plan: "premium",
			client: "codex",
			hostedMode: "ready",
			barrier: barrier?.when,
			input: {
				cwd,
				session_id: "fixture-reader",
				turn_id: "read",
				hook_event_name: "UserPromptSubmit",
				prompt: "Pharaoh handoff resume",
				...input,
			},
			...options,
		}),
	);
	if (barrier && paused) {
		try {
			const [reached] = await Promise.race([paused, closed]);
			assert.equal(reached, barrier.when, `The reader ended early: ${output}`);
			await barrier.run();
			child.send("continue");
		} catch (error) {
			child.kill("SIGKILL");
			throw error;
		}
	}
	assert.deepEqual(await closed, [0, null]);
	const elapsed = performance.now() - started;
	const result = JSON.parse(output);
	return { ...result, elapsed, reply: result.context && JSON.parse(result.context) };
}

export function fieldFile(path, prefix) {
	const file = readdirSync(path).find((name) => name.startsWith(prefix));
	if (!file) throw new Error(`Missing fixture file ${prefix}`);
	return join(path, file);
}

export function changeRecord(path, change) {
	const data = JSON.parse(readFileSync(path, "utf8"));
	change(data);
	writeFileSync(path, JSON.stringify(data));
}

/** Every withdrawn guard starts with the same launch hold and expired cooldown. */
export const withdrawals = [
	"expiry",
	"captured expiry",
	"sign-in",
	"owner",
	"generation",
	"off",
	"registration",
	"memory",
	"capture",
	"grant",
	"binding",
	"turn",
	"native turn",
	"session binding",
	"head",
	"detach",
];
export function prepareWithdrawal({ home, root }, guard) {
	assert(withdrawals.includes(guard));
	if (guard === "captured expiry")
		changeRecord(join(home, ".pharaoh", "credentials.json"), (record) => {
			record.expires_at = new Date(Date.now() + 2000).toISOString();
		});
	const held = reserveHandoffLaunch({ home }, "made-up-launch", 8);
	changeRecord(join(root, "request-window.json"), (window) => {
		window.cooldown = { until: Date.now() - 1, backoff: 1000 };
	});
	return held;
}

export function withdraw({ home, root, git }, guard) {
	const state = join(home, ".pharaoh", "local-worktree");
	const choice = fieldFile(root, "handoff-choice-");
	const credentials = join(home, ".pharaoh", "credentials.json");
	const grants = join(state, "grants.json");
	switch (guard) {
		case "captured expiry":
			return changeRecord(credentials, (record) => {
				record.expires_at = new Date(Date.now() + 60_000).toISOString();
			});
		case "expiry":
			return changeRecord(credentials, (record) => {
				record.expires_at = new Date(0).toISOString();
			});
		case "sign-in":
			return changeRecord(credentials, (record) => {
				record.refresh_token = "fixture-new";
			});
		case "owner":
			return changeRecord(choice, (record) => {
				record.owner = "a".repeat(64);
			});
		case "generation":
			return changeRecord(choice, (record) => {
				record.generation = randomUUID();
			});
		case "off":
			return changeRecord(choice, (record) => {
				record.status = "off";
			});
		case "registration":
			return unlinkSync(join(home, ".codex", "hooks.json"));
		case "memory":
		case "capture":
			return writeHookPreferences({ codex: { [guard]: false } }, home);
		case "grant":
			return unlinkSync(grants);
		case "native turn": {
			const { sessionRef } = conversationMemoryBinding("codex", "fixture-reader");
			const { session } = JSON.parse(readFileSync(grants, "utf8")).grants.find(
				(grant) => grant.memoryBinding.sessionRef === sessionRef,
			);
			return changeRecord(join(state, `epoch-${session.slice(0, 2)}.json`), (record) => {
				assert.equal(record.session, session);
				record.turn = "c".repeat(64);
			});
		}
		case "session binding":
			return changeRecord(grants, (record) => {
				for (const grant of record.grants) grant.memoryBinding.sessionRef = "c".repeat(64);
			});
		case "binding":
		case "turn":
			return changeRecord(grants, (record) => {
				for (const grant of record.grants) grant[guard] = "c".repeat(64);
			});
		case "head":
			return git("commit", "-q", "--allow-empty", "-m", "Move fixture head");
		case "detach":
			return git("switch", "-q", "--detach");
		default:
			throw new Error("Unknown reader guard");
	}
}

export const authority = {
	actor: 42,
	tenantId: "fixture-tenant",
	installationId: 3,
	githubRepoId: 7,
	repoAccessEpoch: 1,
	canOpen: true,
};
export function releaseFixture({ home, launcher, cwd, analyzer }, release, analysis) {
	return {
		...release,
		home,
		entry: launcher,
		viaLauncher: true,
		cwd,
		analysis: { ...analysis, installedLocalAnalyzer: () => analyzer },
		fetcher: async () => Response.json(authority),
	};
}

export function useLegacyCatalog({ root }, { localInstallation }) {
	changeRecord(join(root, "handoff-v1", `${localInstallation}.json`), (catalog) => {
		delete catalog.checkoutMirrors;
	});
}

/** Both interruption points use a real authority request with a fixture transport. */
export function timedRequest(home, credentials, fetcher, arm, reason) {
	const controller = new AbortController();
	const pending = requestHandoffAuthority("example/handoff-fixture", credentials, {
		home,
		fetcher,
		canSend: () => true,
		timeoutMs: 19_000,
		recovery: {
			signal: controller.signal,
			deadline: performance.now() + (reason === "deadline" ? 0 : 19_000),
			arm,
			refresh: async () => true,
			canDebit: () => true,
		},
	});
	if (reason === "abort") controller.abort();
	return pending;
}

export async function fillWindow({ home, state }, launchId, charges) {
	const debit = () =>
		requestHandoffAuthority(
			"example/handoff-fixture",
			{
				access_token: "fixture-sender",
				expires_at: new Date(Date.now() + 60_000).toISOString(),
				sse_url: "https://mcp.pharaoh.so/sse",
			},
			{ home, background: true, fetcher: async () => Response.json(authority) },
		);
	for (let n = state().all.length; n < 12; n++) await debit();
	assert(reserveHandoffLaunch({ home }, launchId, 8));
	for (let n = 12; n < charges; n++) await debit();
}
export function saveOtherBranch({ git, send, headA }) {
	git("switch", "-qc", "other");
	assert.equal(git("rev-parse", "HEAD"), headA);
	const other = JSON.parse(
		send(
			{
				session_id: "fixture-other",
				turn_id: "write",
				hook_event_name: "UserPromptSubmit",
				prompt:
					"Pharaoh handoff checkpoint\n" +
					JSON.stringify({
						task: "Fix a different parser.",
						nextAction: "Run the test.",
						selector: "target.ts:target",
					}),
			},
			{ plan: "premium" },
		).context,
	);
	git("switch", "-q", "main");
	return other;
}

/** Real encrypted assignments and worker publication for the same destination. */
export async function workerFixture({ home, cwd: destination, root, expected }, session) {
	const { unmanagedHandoffReader, withHandoffManagerState } = await import(
		"../../project-memory/handoff-store.mjs"
	);
	const { managerRouteHint, prepareRegistration } = await import(
		"../../runtime/handoff-workers.mjs"
	);
	const { taskScope } = session;
	const { localInstallation } = taskScope;
	const { sessionRef } = conversationMemoryBinding("codex", "fixture-reader");
	const assignment = {
		id: "fixture",
		pin: expected.pin,
		launchId: randomUUID(),
		generation: 1,
		destination,
		provider: "claude",
		expectedSession: "a".repeat(64),
		released: false,
	};
	return {
		sessionRef,
		launchId: assignment.launchId,
		publish: await prepareRegistration(session, session, assignment),
		lookup: () => managerRouteHint(home, destination),
		free: () => unmanagedHandoffReader(localInstallation, { home, destination, sessionRef }),
		assign(fields = {}) {
			withHandoffManagerState(taskScope, session, true, (ledger, store) => {
				ledger.runs = [
					{
						id: randomUUID(),
						authority: store.authority,
						assignments: [{ ...assignment, ...fields }],
					},
				];
			});
		},
		damage: () =>
			changeRecord(join(root, "handoff-v1", `${localInstallation}.json`), (record) => {
				record.manager = "broken";
			}),
	};
}

export const replacements = ["aged replacement", "recreated marker", "rewritten marker"];
export async function replaceOwner({ home, lock }, kind) {
	assert(replacements.includes(kind));
	const marker = fieldFile(lock, "owner-");
	if (kind === "aged replacement") {
		renameSync(lock, `${lock}-previous`);
		await abandonLock(home, 16_000);
	} else {
		const contents = readFileSync(marker);
		if (kind === "recreated marker") unlinkSync(marker);
		writeFileSync(marker, kind === "rewritten marker" ? `${contents} ` : contents, { mode: 0o600 });
	}
	return fieldFile(lock, "owner-");
}

export const invalidOwners = ["live", "malformed", "unreadable", "nonprivate", "multiple"];
export async function prepareOwner(fixture, kind) {
	assert(invalidOwners.includes(kind));
	const kill = await lockOwner(fixture.home, 16_000);
	if (kind !== "live") await kill();
	const release = kind === "live" ? kill : undefined;
	try {
		return { marker: invalidateOwner(fixture, kind), release };
	} catch (error) {
		await release?.();
		throw error;
	}
}

function invalidateOwner({ lock }, kind) {
	const marker = fieldFile(lock, "owner-");
	if (kind === "malformed") writeFileSync(marker, "{");
	if (kind === "unreadable") chmodSync(marker, 0);
	if (kind === "nonprivate") chmodSync(lock, 0o755);
	if (kind === "multiple") writeFileSync(join(lock, "unexpected"), "");
	return marker;
}

export async function readPair(fixture, other, overlap, slowWindow) {
	// Both processes have opened the same original writer before either can claim it.
	const ready = [Promise.withResolvers(), Promise.withResolvers()];
	const opened = (i) => ({
		when: "opened",
		async run() {
			ready[i].resolve();
			await ready[1 - i].promise;
			if (overlap === "codex" && i === 1) await first;
			if (overlap === "claude-code" && i === 0) await second;
		},
	});
	// Keep the original ordered control alongside the overlapping claims.
	const armed = Promise.withResolvers();
	const first = readOnce(
		fixture,
		{ slowWindow },
		overlap ? opened(0) : other ? undefined : { when: "waiting", run: armed.resolve },
	);
	if (!other && !overlap) await Promise.race([armed.promise, first]);
	const second = readOnce(
		other ?? fixture,
		{
			client: "claude-code",
			plan: "trial",
			slowWindow,
			input: { prompt_id: "trial", session_id: "other-reader" },
		},
		overlap ? opened(1) : other ? undefined : { when: "response", run: () => first },
	);
	return Promise.all([first, second]);
}

// Made-up global install. Each event runs the registered launcher with its registered arguments.
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const marker = "--pharaoh-local-worktree-v1";
const text = (n) => "export function target() { return " + n + "; }\n";
const hash = (value) => createHash("sha256").update(value).digest("hex");

export async function launchEditHook(input) {
	const [, launcher, ...args] = process.argv;
	if (args[0] === "hook") assert.deepEqual(args.splice(0, 2), ["hook", "local-worktree"]);
	const [client, ...argv] = args;
	assert.deepEqual(argv, [marker]);
	const home = process.env.HOME;
	const { host, proxyRoot, plan, sync, deny, revoke, loseAck, holdList } = json(
		join(home, "made-up.json"),
	);
	const { worktreeHookAnalysis: analysis } = await import(pathToFileURL(host));
	const analyzer = analysis.installedLocalAnalyzer(proxyRoot);
	assert(analyzer);
	globalThis[Symbol.for("pharaoh.launcher")] = { path: launcher };
	const rename = fs.renameSync;
	if (loseAck) {
		// Simulate a failing atomic replacement only after the catalog has committed.
		fs.renameSync = (from, to) => {
			if (to.includes("handoff-turn-v2-")) {
				const directory = join(memoryClientRoot(home), "handoff-v1");
				if (
					readdirSync(directory).some(
						(name) => name.endsWith(".json") && json(join(directory, name)).tasks.length,
					)
				)
					throw Error("Made-up interrupted acknowledgment");
			}
			return rename(from, to);
		};
		syncBuiltinESMExports();
	}
	const traffic = [];
	const fetcher = async (url, request) => {
		const op = new URL(url).pathname.split("/").pop();
		assert(["authority", "count", "mirror"].includes(op));
		const sent = JSON.parse(request.body);
		assert.equal(sent.repo, "example/handoff-fixture");
		const denied = op === "authority" && traffic.length + 1 === deny;
		if (op === "mirror" && revoke) {
			const directory = memoryClientRoot(home);
			const path = fieldFile(directory, "handoff-choice-");
			const before = json(path);
			writeFileSync(path, JSON.stringify({ status: "off" }));
			if (revoke === "cycle")
				writeFileSync(path, JSON.stringify({ ...before, generation: crypto.randomUUID() }));
		}
		const data = denied
			? { error: "access_revoked" }
			: op === "authority"
				? {
						...authority,
						canOpen: plan !== "free",
					}
				: op === "mirror"
					? { status: "mirrored" }
					: { count: sent.localTaskIds.length, overlap: sent.localTaskIds.length };
		const body = JSON.stringify(data);
		traffic.push({ op, sent: Buffer.byteLength(request.body), received: Buffer.byteLength(body) });
		return new Response(body, { status: denied ? 404 : 200 });
	};
	const metered = (fn) => (repo, scope, data, credentials, options) =>
		fn(repo, scope, data, credentials, { ...options, fetcher });
	const lists = [];
	const result = await runHook(
		client,
		async () => ({
			...analysis,
			installedLocalAnalyzer: () => analyzer,
			handoffMirror: sync ? metered(requestHandoffMirror) : undefined,
			handoffCount: sync ? metered(requestHandoffCount) : undefined,
			sendHandoffList: (cwd, list) => lists.push({ cwd, list }),
		}),
		{
			home,
			env: {},
			argv: [client, ...argv],
			handoffFetch: fetcher,
			readInput: async () => input,
		},
	);
	fs.renameSync = rename;
	syncBuiltinESMExports();
	for (const { cwd, list } of holdList ? [] : lists) {
		const local = { ...analysis, installedLocalAnalyzer: () => analyzer };
		const deps = { analysis: local, entry: launcher, viaLauncher: true, home, env: {}, cwd };
		await runHandoffListCommand(list, { ...deps, fetcher }).catch(() => {});
	}
	const output = result?.hookSpecificOutput;
	const context = output?.additionalContext ?? "";
	process.stdout.write(
		JSON.stringify({
			traffic,
			lists: lists.length,
			reply: context.startsWith("{") ? JSON.parse(context) : {},
			denied: output?.permissionDecisionReason,
		}),
	);
}

const installationId = (launcher) =>
	hash(JSON.stringify(["handoff-v1", launcher, "https://mcp.pharaoh.so", { kind: "global" }]));

export function savedTurn(home, localInstallation, checkout) {
	const scope = {
		localInstallation,
		actorId: 42,
		tenantId: "fixture-tenant",
		installationId: 3,
		githubRepoId: 7,
		repoAccessEpoch: 1,
		repo: checkout.repoSlug,
		branch: "main",
		checkout: checkout.worktreeId,
	};
	const root = memoryClientRoot(home);
	const file = (prefix) => fieldFile(root, "handoff-" + prefix);
	const draft = file("turn-v2-");
	const cipher = handoffDraftCipher(scope, { home });
	assert(cipher);
	const state = () => {
		const header = json(draft);
		return cipher.open(header, header.sealed);
	};
	const replace = (fields) => {
		const header = json(draft);
		header.sealed = cipher.seal(header, { ...state(), ...fields });
		writeFileSync(draft, JSON.stringify(header));
	};
	return { scope, draft, state, replace, file, ledger: () => json(file("quota-")) };
}

// Windows handlers use a direct script invocation. Verify the complete registration
// in each format before running it, including the client and the terminal marker.
function editArgs(handler, launcher, client) {
	const direct = [launcher, client, marker];
	if (handler.args) {
		assert.equal(client, "claude-code");
		assert.equal(handler.command, process.execPath);
		assert.deepEqual(handler.args, direct);
		return handler.args;
	}
	if (handler.commandWindows) {
		assert.equal(client, "codex");
		const words = [process.execPath, launcher, client].map(
			(word) => "'" + word.replaceAll("'", "''") + "'",
		);
		assert.equal(handler.commandWindows, "& " + words.join(" ") + " " + marker);
		return direct;
	}
	const words = [process.execPath, launcher, "hook", "local-worktree", client];
	const command = words.map((word) => "'" + word.replaceAll("'", "'\\''") + "'").join(" ");
	assert.equal(handler.command, command + " " + marker);
	return [...words.slice(1), marker];
}

export function editDriver(config) {
	writeFileSync(
		config.launcher,
		`import { launchEditHook as run } from "${import.meta.url}"; import { readFileSync } from "node:fs";
export default run; if (import.meta.main) await run(JSON.parse(readFileSync(0, "utf8")));`,
	);
	const { home, launcher, cwd, client } = config;
	const events = [];
	const file = join(cwd, "target.ts");
	const codex = client === "codex";
	const send = (hook_event_name, fields = {}, options = {}, reader = false) => {
		const name = reader ? (codex ? "claude-code" : "codex") : client;
		const path =
			name === "codex"
				? join(home, ".codex", "hooks.json")
				: join(home, ".claude", "settings.json");
		const input = {
			cwd,
			session_id: reader ? "made-up-reader" : "made-up-writer",
			[name === "codex" ? "turn_id" : "prompt_id"]: "fixture-turn",
			hook_event_name,
			...fields,
		};
		const registered = json(path).hooks[hook_event_name].find(
			(group) => !group.matcher || new RegExp(group.matcher).test(input.tool_name),
		);
		const handler = registered.hooks.find((hook) => JSON.stringify(hook).includes(marker));
		assert(handler);
		const registeredArgs = editArgs(handler, launcher, name);
		// Exercise both Windows argv forms on POSIX too, keeping the installed
		// registration intact for the runtime's independent check.
		let args = registeredArgs;
		if (config.windowsArgs) {
			const direct =
				name === "claude-code"
					? { command: process.execPath, args: [launcher, name, marker] }
					: { commandWindows: `& '${process.execPath}' '${launcher}' 'codex' ${marker}` };
			args = editArgs(direct, launcher, name);
		}
		writeFileSync(join(home, "made-up.json"), JSON.stringify({ ...config, ...options }));
		const start = performance.now();
		const result = runEvent(args, input, {
			cwd,
			fresh: config.fresh,
			timeout: 20000,
			env: {
				HOME: home,
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
			},
		});
		assert(!result.denied);
		events.push({
			hook_event_name,
			reader,
			call: input.tool_use_id,
			ms: Math.round(performance.now() - start),
			traffic: result.traffic,
			lists: result.lists,
			status: result.reply.status,
		});
		return result.reply;
	};
	const prompt = () =>
		send("UserPromptSubmit", { prompt: "Fix the target function's return value." });
	const edit = (n, replacement = n) => ({
		tool_use_id: "made-up-" + n,
		...(codex
			? {
					tool_name: "apply_patch",
					tool_input: {
						command:
							"*** Begin Patch\n*** Update File: target.ts\n@@\n-" +
							text(1) +
							"+" +
							text(replacement) +
							"*** End Patch",
					},
				}
			: {
					tool_name: "Edit",
					tool_input: {
						file_path: file,
						old_string: "return 1",
						new_string: "return " + replacement,
					},
				}),
	});
	const pre = (n, options) => send("PreToolUse", edit(n), options);
	const success = codex ? "Success. Updated the following files:\nM target.ts" : { filePath: file };
	const post = (n, options) => send("PostToolUse", { ...edit(n), tool_response: success }, options);
	const directory = join(memoryClientRoot(home), "handoff-v1");
	const installation = installationId(launcher);
	const catalog = () => json(join(directory, installation + ".json"));
	const qualify = (count = 2) => {
		prompt();
		writeFileSync(
			join(directory, "f".repeat(64) + ".json"),
			JSON.stringify({ version: 1, sequence: 0, tasks: [] }),
			{ mode: 0o600 },
		);
		for (let n = 1; n <= count; n++) {
			pre(n);
			assert(!post(n).pin);
		}
		assert.equal(catalog().tasks.length, 0);
	};
	return {
		send,
		events,
		prompt,
		edit,
		pre,
		post,
		success,
		qualify,
		catalog,
		write: (n) => writeFileSync(file, text(n)),
	};
}

export async function commitDuringTurn(config, pairs) {
	const { cwd, home } = config;
	const { qualify, pre, post, write, events, catalog } = editDriver({
		...config,
		plan: "trial",
		sync: false,
		windowsArgs: pairs === 2,
	});
	qualify(pairs);
	const git = (...args) =>
		execFileSync("git", args, { cwd, encoding: "utf8", env: environment(home) }).trim();
	git("commit", "--allow-empty", "-qm", "Advance the made-up branch");
	const head = git("rev-parse", "HEAD");
	assert.notEqual(head, config.headA);
	if (pairs) {
		// Previous proofs cannot fund a shortcut on another commit.
		for (const n of [3, 4]) {
			pre(n);
			assert.equal(events.at(-1).traffic.length, 1);
			assert(!post(n).pin);
			assert.equal(events.at(-1).traffic.length, 1);
		}
	}
	pre(5);
	assert.equal(events.at(-1).traffic.length, pairs ? 0 : 1);
	write(5);
	const reply = post(5);
	assert.equal(reply.status, "saved");
	assert.equal(events.at(-1).traffic.length, 2);
	assert.equal(catalog().tasks[0].revisions.length, 1);
	const { worktreeHookAnalysis: analysis } = await import(pathToFileURL(config.host));
	const analyzer = analysis.installedLocalAnalyzer(config.proxyRoot);
	const { checkout } = analysis.resolveLocalCheckout(cwd, analyzer.reader);
	const { scope } = savedTurn(home, installationId(config.launcher), checkout);
	const saved = openHandoff(scope, { home, pin: reply.pin });
	assert.equal(saved.checkpoint.baseline.head, head);
	return saved.pin === reply.pin;
}

export async function crashAfterPost(config) {
	const { home, cwd, launcher } = config;
	const before = editDriver(config);
	before.qualify(config.count);
	// From here on each event has a process of its own, so nothing in memory outlives the crash.
	const crashing = { ...config, fresh: true };
	const child = fork(new URL(import.meta.url), ["--first-edit", JSON.stringify(crashing)], {
		cwd,
		execArgv: [],
		env: { HOME: home, PATH: process.env.PATH },
	});
	const exit = once(child, "exit");
	const { reply, events } = await Promise.race([
		once(child, "message").then(([result]) => result),
		exit.then(() => {
			throw Error("Sender exited before Post");
		}),
	]);
	assert(child.kill("SIGKILL"));
	const [code, signal] = await exit;
	if (process.platform === "win32" && signal === null) assert.equal(code, 1);
	else assert.equal(signal, "SIGKILL");
	const reader = editDriver(crashing);
	const catalog = reader.catalog();
	const { worktreeHookAnalysis: analysis } = await import(pathToFileURL(config.host));
	const analyzer = analysis.installedLocalAnalyzer(config.proxyRoot);
	const { checkout } = analysis.resolveLocalCheckout(cwd, analyzer.reader);
	const { scope, state } = savedTurn(home, installationId(launcher), checkout);
	const saved = openHandoff(scope, { home, pin: reply.pin });
	reader.write(811);
	const opened = reader.send("UserPromptSubmit", { prompt: "Pharaoh handoff resume" }, {}, true);
	return {
		reply,
		events: [...before.events, ...events],
		reader: reader.events,
		opened,
		catalog,
		saved,
		draft: state(),
		digest: hash(text(25)),
	};
}

// Importing the fixture provides the process drivers without reading stdin or starting a hook.
if (import.meta.main) {
	if (process.argv[2] === "--first-edit") {
		const { pre, post, events, write } = editDriver(JSON.parse(process.argv[3]));
		pre(25);
		write(25);
		const reply = post(25);
		process.send({ reply, events });
		process.on("message", () => assert.fail("No Stop"));
	} else if (process.argv[2] === "--hold-window") {
		// Die in the real critical section. The parent waits for exit before starting the reader.
		const [, , , home, age] = process.argv;
		assert(process.send && home && home === process.env.HOME);
		withLocalStateLock(
			memoryClientRoot(home),
			"request-window.json",
			() => {
				process.send("locked");
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
			},
			Date.now() - Number(age),
		);
	} else if (process.argv[2] === "--relay-events") relayEvents();
	else if (process.argv[2] === "--host-events") hostEvents();
	else await runHookEvent(json(0));
}
