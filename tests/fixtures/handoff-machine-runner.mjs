import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { requestHandoffAuthority } from "../../project-memory/memory-api.mjs";
import { createHandoffMoveAccess } from "../../runtime/handoff-move-command.mjs";
import { runHook } from "../../runtime/local-worktree-hook.mjs";

export default async function runMachineEvent({
	home,
	dist,
	rateOffset,
	cwd,
	launcher,
	machine,
	client,
	input,
	operation,
	pin,
	from,
	path,
	edits,
	project,
	request,
	actor = 42,
	epoch = 1,
	canOpen = true,
}) {
	const load = (file) => import(pathToFileURL(join(dist, file)).href);
	const [{ readProjectEditProof }, { installedLocalAnalyzer }, { worktreeHookAnalysis }] =
		await Promise.all([
			load("handoff-project-edits.js"),
			load("local/worker-host.js"),
			load("local-host.js"),
		]);
	const rateClock = rateOffset ? () => Date.now() + rateOffset : undefined;
	const analyzer = installedLocalAnalyzer(process.env.PHARAOH_HANDOFF_FIXTURE_PROXY);
	assert(analyzer, "The machine move fixture needs the pinned local analyzer");
	const repo = "example/handoff-fixture";
	const scope = {
		actor,
		tenantId: "fixture-tenant",
		installationId: 3,
		githubRepoId: 7,
		repoAccessEpoch: epoch,
	};
	const requests = [];
	const failures = [];

	async function fetcher(url, init) {
		try {
			const token = machine === "source" ? "fixture-source-access" : "fixture-access";
			assert.equal(url, "https://mcp.pharaoh.so/api/project-memory/handoff/authority");
			assert.equal(init.method, "POST");
			assert.equal(init.redirect, "error");
			const background = input && !/^\s*pharaoh handoff\b/i.test(input.prompt);
			assert.deepEqual(init.headers, {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				...(background && { "X-Pharaoh-Handoff-Priority": "background" }),
			});
			const body = JSON.parse(init.body);
			requests.push(body);
			if (!Object.hasOwn(body, "receipt")) {
				assert.deepEqual(body, { repo });
				return Response.json({ ...scope, canOpen });
			}
			assert.deepEqual(Object.keys(body).sort(), ["digest", "receipt", "repo", "scope"]);
			assert.equal(body.repo, repo);
			assert.deepEqual(body.scope, scope);
			assert.match(body.digest, /^[0-9a-f]{64}$/);
			const issuing = body.receipt === null;
			if (!project) assert.equal(machine, issuing ? "source" : "destination");
			const expiresAt = issuing ? Date.now() + 3_600_000 : body.receipt.expiresAt;
			assert(Number.isSafeInteger(expiresAt) && expiresAt > Date.now());
			const mac = createHmac("sha256", "made-up test issuer")
				.update(JSON.stringify([scope, body.digest, expiresAt]))
				.digest("hex");
			const receipt = { expiresAt, mac };
			if (!issuing && project && body.receipt.mac !== mac)
				return Response.json({}, { status: 403 });
			if (!issuing) assert.deepEqual(body.receipt, receipt);
			return Response.json(receipt);
		} catch (error) {
			// The production client maps transport exceptions to an unavailable result.
			// Retain assertion failures so a refusal can never mask a leaked field.
			failures.push(error);
			throw error;
		}
	}

	const analysis = {
		...worktreeHookAnalysis,
		installedLocalAnalyzer: () => analyzer,
		resolveLocalCheckout: (root, reader, deadline) =>
			worktreeHookAnalysis.resolveLocalCheckout(root, reader ?? analyzer.reader, deadline),
		verifiedCodingClients: (options) =>
			worktreeHookAnalysis.verifiedCodingClients({ ...options, home, env: {} }),
		handoffAuthority: (slug, credentials, options) =>
			requestHandoffAuthority(slug, credentials, { ...options, fetcher, rateClock }),
		handoffMirror: undefined,
		handoffCount: undefined,
	};
	globalThis[Symbol.for("pharaoh.launcher")] = { path: launcher };
	let output;
	if (input) {
		const result = await runHook(client, async () => analysis, {
			home,
			env: {},
			argv: [],
			readInput: async () => input,
		});
		output = { context: result?.hookSpecificOutput?.additionalContext ?? "" };
	} else {
		const { runHandoffMove } = await import("../../runtime/handoff-move.mjs");
		const access = createHandoffMoveAccess({
			readProjectEditProof,
			analysis,
			home,
			cwd,
			client,
			env: {},
			entry: launcher,
			viaLauncher: true,
			fetcher,
			rateClock,
		});
		const reviews = [];
		const notices = [];
		const operator = {
			edit: async (brief) => ({ ...brief, ...edits }),
			approve: async (label, bytes) => {
				reviews.push({ label, text: bytes.toString("utf8") });
				return true;
			},
			notice: (message) => notices.push(message),
		};
		operator.approveProject = operator.approve;
		const result = await runHandoffMove({
			operation,
			pin,
			from,
			path,
			access,
			operator,
			project,
			request,
		});
		output = { result, requests, reviews, notices };
	}
	if (failures.length) throw failures[0];
	process.stdout.write(JSON.stringify(output));
}
