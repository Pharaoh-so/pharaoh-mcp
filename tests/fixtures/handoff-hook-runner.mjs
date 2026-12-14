import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	requestHandoffAuthority,
	requestHandoffCount,
	requestHandoffMirror,
} from "../../project-memory/memory-api.mjs";
import { handoffPromptIntent } from "../../runtime/handoff.mjs";
import {
	handleLocalWorktreeHook,
	runHook,
	runQuotaCommand,
} from "../../runtime/local-worktree-hook.mjs";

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
	rateOffset,
	designCue,
	quota,
	proxyRoot,
	repoAccessEpoch = 1,
} = JSON.parse(readFileSync(0, "utf8"));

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
// Simulate inter-turn pauses while preserving elapsed cooldowns within each hook.
const rateClock = rateOffset ? () => Date.now() + rateOffset : undefined;
let hostedCount;
let callerSnapshotTime;
let deliveryRace;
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
const loadAnalysis = async () => ({
	...worktreeHookAnalysis,
	...(designCue && { readFirstPromptDesign: async () => ({ text: designCue }) }),
	installedLocalAnalyzer: () => analyzer,
	resolveLocalCheckout: (cwd, reader, deadline) =>
		worktreeHookAnalysis.resolveLocalCheckout(cwd, reader ?? analyzer.reader, deadline),
	verifiedCodingClients: (options) =>
		worktreeHookAnalysis.verifiedCodingClients({ ...options, home, env: {} }),
	readHandoffCheckout(...args) {
		const live = worktreeHookAnalysis.readHandoffCheckout(...args);
		// Invalidate after the synchronous open completes, before handoffTurn delivers it.
		if (deliveryRace && !invalidated) {
			invalidated = true;
			queueMicrotask(() => {
				if (plan === "expired-analysis") performance.now = () => Number.MAX_SAFE_INTEGER;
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
		deliveryRace = ["expired-analysis", "superseded-analysis"].includes(plan);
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
		? (repo, scope, manifest, credentials, options) =>
				requestHandoffMirror(repo, scope, manifest, credentials, {
					...options,
					rateClock,
					fetcher: hostedFetch("mirror"),
				})
		: undefined,
	handoffCount: hostedMode
		? (repo, scope, taskIds, credentials, options) =>
				requestHandoffCount(repo, scope, taskIds, credentials, {
					...options,
					rateClock,
					fetcher: hostedFetch("count"),
				})
		: undefined,
	handoffAuthority(repo, credentials, options) {
		assert.equal(typeof options.fetcher, "function");
		const fetcher = quota ? handoffFetch : options.fetcher;
		return requestHandoffAuthority(repo, credentials, { ...options, fetcher, rateClock });
	},
});

async function handoffFetch(url, request) {
	authorityRequests++;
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
	if (plan === "incomplete") return Response.json({ ...scope });
	if (plan === "revoked") return new Response(null, { status: 404 });
	if (plan === "confirmation-unavailable" && authorityRequests === 2)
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

if (["expired-analysis", "superseded-analysis"].includes(plan)) assert(invalidated);
process.stdout.write(
	JSON.stringify({
		denied: result?.hookSpecificOutput?.permissionDecisionReason,
		context: result?.hookSpecificOutput?.additionalContext ?? "",
		...(result?.systemMessage && { systemMessage: result.systemMessage }),
		authorityRequests,
		...(callerSnapshotTime != null && { callerSnapshotTime }),
		...(hostedMode && { hostedRequests, hostedCount }),
	}),
);
