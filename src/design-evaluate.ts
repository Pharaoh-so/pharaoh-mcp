import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type DesignContext,
	type DesignQuery,
	validDesignQuery,
} from "../runtime/design-contract.mjs";
import { designFile, manualDesignEvidence } from "./design-coverage.js";
import {
	approvedProjection,
	authorizedRequest,
	type CiBinding,
	DesignError,
	digest,
	NoApprovedDesignPolicy,
	projectionResponseLimit,
	verifyProjection,
} from "./design-projection.js";
import type { VerifiedCheckout } from "./local/dispatch.js";
import { resolveLocalCheckout, sameLocalCheckout } from "./local/scope.js";
import {
	captureLocalSnapshot,
	isTestPath,
	type LocalSnapshot,
	readDesignVision,
} from "./local/snapshot.js";
import {
	installedLocalAnalyzer,
	type LocalAnalyzer,
	runDesignAnalysis,
} from "./local/worker-host.js";

export const DESIGN_CONTEXT_TOOL = {
	name: "design_context",
	description:
		"Before editing UI, find reusable components, callers and design tokens for a file in the current checkout.",
	inputSchema: {
		type: "object" as const,
		properties: {
			target: {
				type: "string",
				minLength: 1,
				maxLength: 480,
				description: "Repository-relative UI file to edit",
			},
			search: {
				type: "string",
				maxLength: 128,
				description: "Optional component or token name to prioritize",
			},
			knownVision: {
				type: "string",
				pattern: "^[a-f0-9]{64}$",
				description:
					"vision.digest from an earlier answer, to leave out VISION.md text you already have",
			},
		},
		required: ["target"],
		additionalProperties: false,
	},
	annotations: { readOnlyHint: true, destructiveHint: false },
};
/** Design facts per kind in one tool answer. The CLI prints every fact. */
const AGENT_FACTS_PER_KIND = 12;

/**
 * Why an answer is partial. `analyzerPartial` is the analyzer's own flag, read before
 * manualDesignEvidence. `factsPartial` is the flag after that filter. The bounded-set
 * sentence follows the analyzer (`capped` when the build sends it), never a partial the
 * filter set on its own. Dropped test, fixture, and example facts are left out. An
 * unsupported target is partial only in `factsPartial` and adds nothing — coverage already
 * says the file type is not analyzed.
 */
function designPartialReason(
	analyzerPartial: boolean,
	factsPartial: boolean,
	captureIncomplete: boolean,
	detail: { capped?: boolean; droppedFacts: boolean },
): string | undefined {
	const bounded = detail.capped ?? analyzerPartial;
	// A post-manual partial the analyzer did not set is either a drop or an unsupported type.
	const leftOut = detail.droppedFacts && factsPartial;
	const reasons = [
		bounded ? "design context kept a bounded set of files and facts" : undefined,
		leftOut ? "facts from tests, fixtures, and examples were left out" : undefined,
		captureIncomplete ? "the checkout capture omitted some saved files" : undefined,
	].filter((reason): reason is string => reason !== undefined);
	if (!reasons.length) return undefined;
	return `This answer is partial: ${reasons.join(", and ")}.`;
}

/** Whether `target` is present under `root`. A path that cannot be stated is not a file there. */
export function designTargetOnDisk(root: string, target: string): boolean {
	try {
		return lstatSync(join(root, target), { throwIfNoEntry: false }) !== undefined;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOTDIR" || code === "EACCES" || code === "ELOOP") return false;
		throw error;
	}
}

/**
 * The verified checkout and analyzer for one design command.
 * @param directory - Where to look: an explicit checkout, a client root or the process directory
 */
export function localDesignCheckout(directory = process.cwd()) {
	const analyzer = installedLocalAnalyzer();
	if (!analyzer)
		throw new DesignError(
			2,
			"The verified local analyzer is unavailable. Reinstall the pinned Pharaoh package for this platform.",
		);
	if (!analyzer.designAnalysisV1)
		throw new DesignError(4, "This analyzer release does not support design intelligence.");
	const evidence = resolveLocalCheckout(directory, analyzer.reader);
	if (evidence.kind !== "checkout")
		throw new DesignError(
			2,
			"Open a Git worktree with a single github.com origin to use design intelligence.",
		);
	return { analyzer, checkout: evidence.checkout };
}
/**
 * Where design context reads when the agent names no checkout: the one verified checkout among
 * the client's MCP roots. A desktop worktree session starts its MCP server in the main checkout,
 * so the server's own directory can be the wrong one (QA F1).
 * @param roots - The client's root URIs (`roots/list`)
 * @param reader - The verified analyzer's packed reader
 * @returns That checkout's root, or undefined when no root or several distinct checkouts verify
 */
export function rootCheckoutDirectory(
	roots: readonly string[],
	reader: string,
): string | undefined {
	const found = new Set<string>();
	for (const uri of roots.slice(0, 16)) {
		if (!URL.canParse(uri) || new URL(uri).protocol !== "file:") continue;
		const evidence = resolveLocalCheckout(fileURLToPath(uri), reader);
		if (evidence.kind === "checkout") found.add(evidence.checkout.root);
	}
	return found.size === 1 ? [...found][0] : undefined;
}

/**
 * One tool answer's share of a design context: at most AGENT_FACTS_PER_KIND facts of each kind,
 * the target's own facts first, with the count left out, so an answer stays within a few thousand
 * tokens. Trimming marks the answer partial; the target's facts always survive it.
 */
export function agentDesignContext<T extends { facts: DesignContext["facts"]; partial: boolean }>(
	context: T,
	target: string,
): T {
	const own = (f: DesignContext["facts"][number]) =>
		f.file === target || f.declaration?.file === target;
	const omitted: Record<string, number> = {};
	const kept = (["component", "caller", "token"] as const).flatMap((kind) => {
		const all = context.facts.filter((f) => f.kind === kind);
		if (all.length <= AGENT_FACTS_PER_KIND) return all;
		omitted[kind] = all.length - AGENT_FACTS_PER_KIND;
		return [...all.filter(own), ...all.filter((f) => !own(f))].slice(0, AGENT_FACTS_PER_KIND);
	});
	return Object.keys(omitted).length
		? { ...context, facts: kept, partial: true, omitted }
		: context;
}

function checkedCheckout(checkout: VerifiedCheckout, analyzer: LocalAnalyzer) {
	if (!sameLocalCheckout(checkout, analyzer.reader))
		throw new DesignError(2, "The checkout changed during this run. Run again.");
}
async function observedVision(
	checkout: VerifiedCheckout,
	analyzer: LocalAnalyzer,
	signal: AbortSignal,
) {
	const result = await readDesignVision(checkout, analyzer.reader, signal);
	if (result.status === "absent") return { candidate: "deleted", text: null };
	if (result.status !== "present")
		return { candidate: undefined, text: null, unavailable: result.status };
	const bytes = Buffer.from(result.bytes);
	return { candidate: digest(bytes), text: bytes.toString("utf8") };
}
async function vision(checkout: VerifiedCheckout, analyzer: LocalAnalyzer, signal: AbortSignal) {
	const value = await observedVision(checkout, analyzer, signal);
	if (!value.candidate)
		throw new DesignError(2, `Cannot evaluate VISION.md (${value.unavailable}).`);
	return { candidate: value.candidate, text: value.text };
}
function pending(origin: string, repoId: string, revision: number, candidate: string) {
	return `${origin}/setup/design/${repoId}/pending/${revision}/${candidate}`;
}
export async function readDesignContext(
	origin: string,
	checkout: VerifiedCheckout,
	analyzer: LocalAnalyzer,
	target: string,
	search: string | undefined,
	signal: AbortSignal,
	/** The VISION.md digest the caller already holds; its text is left out when it still matches. */
	knownVision?: string,
) {
	const query: DesignQuery = { kind: "context", target, ...(search && { search }) };
	if (!validDesignQuery(query))
		throw new DesignError(2, "Provide a valid checkout-relative UI target.");
	const initial = await observedVision(checkout, analyzer, signal);
	const capture = () =>
		captureLocalSnapshot(checkout, analyzer.reader, signal, "design", undefined, [target]);
	const snapshot = await capture();
	const supported = designFile.test(target);
	const analyzed = supported
		? await runDesignAnalysis(analyzer, snapshot, query, signal)
		: { kind: "context" as const, facts: [], partial: true };
	const facts = manualDesignEvidence(target, analyzed);
	if (facts.kind !== "context") throw new DesignError(2, "Unexpected analyzer response.");
	let policy: Awaited<ReturnType<typeof approvedProjection>> | undefined;
	let access = "approved";
	try {
		policy = await approvedProjection(origin, checkout.repoSlug, signal);
	} catch (e) {
		signal.throwIfAborted();
		access =
			e instanceof NoApprovedDesignPolicy
				? "no-approved-policy"
				: e instanceof DesignError && e.code === 3
					? "sign-in-or-offline"
					: "unavailable";
	}
	const relevantRules = policy?.rules.filter((rule) => rule.file === target) ?? [];
	let drift = relevantRules.length
		? await runDesignAnalysis(analyzer, snapshot, { kind: "lint", rules: relevantRules }, signal)
		: undefined;
	const latest = await observedVision(checkout, analyzer, signal);
	let approvedCandidate = policy?.visionStatus === "deleted" ? "deleted" : policy?.visionDigest;
	let approvedIntent: { vision: string | null; reason: string } | undefined;
	if (policy && approvedCandidate !== latest.candidate) {
		const revision = policy.revision;
		try {
			const history = await authorizedRequest(
				origin,
				`/api/design/repos/${policy.repoId}/evidence?revision=${policy.revision}`,
				signal,
			);
			const row = history?.evidence?.find(
				(item: { status?: string; parent?: number }) =>
					item.status === "approved" && item.parent === revision - 1,
			);
			if (
				row &&
				(typeof row.vision === "string" || row.vision === null) &&
				typeof row.reason === "string"
			)
				approvedIntent = { vision: row.vision, reason: row.reason };
		} catch {
			signal.throwIfAborted();
			// The read may have been revoked between requests. Deliver only local facts.
			policy = undefined;
			drift = undefined;
			approvedCandidate = undefined;
			access = "unavailable";
		}
	}
	if (latest.candidate !== initial.candidate || latest.unavailable !== initial.unavailable)
		throw new DesignError(2, "VISION.md changed during this run. Run again.");
	const checked = await capture();
	if (checked.fingerprint !== snapshot.fingerprint)
		throw new DesignError(2, "Saved design files changed during this run. Run again.");
	checkedCheckout(checkout, analyzer);
	const exists = snapshot.sources.has(target) || designTargetOnDisk(checkout.root, target);
	// Say so when nothing in the answer comes from the target itself (QA F2).
	const aboutTarget = facts.facts.some((f) => f.file === target || f.declaration?.file === target);
	const known = Boolean(latest.text !== null && knownVision && knownVision === latest.candidate);
	const partial = facts.partial || snapshot.incomplete;
	// The analyzer's own partial, not the post-manual flag. Unsupported targets never ran it.
	const analyzerPartial = supported && analyzed.partial;
	const capped = supported && typeof analyzed.capped === "boolean" ? analyzed.capped : undefined;
	const partialReason = designPartialReason(analyzerPartial, facts.partial, snapshot.incomplete, {
		...(capped !== undefined && { capped }),
		droppedFacts: analyzed.facts.length !== facts.facts.length,
	});
	return {
		...facts,
		partial,
		...(partialReason && { partialReason }),
		...(!("coverage" in facts) &&
			!aboutTarget && {
				coverage: {
					status: "no-target-facts",
					reason: exists
						? "No component, caller or token in this answer comes from the target file."
						: "The target file does not exist yet. These facts come from nearby files.",
				},
			}),
		checkout: checkout.root,
		target: { file: target, exists },
		...(approvedIntent && { approvedIntent }),
		...(drift?.kind === "lint" && {
			drift: { findings: drift.findings, unknown: drift.unknown, evaluated: drift.evaluated },
		}),
		repository: checkout.repoSlug,
		vision: {
			status: latest.unavailable
				? "unreadable"
				: approvedCandidate === latest.candidate
					? "approved"
					: latest.candidate === "deleted" && !policy
						? "absent"
						: "draft",
			...(latest.unavailable && { observation: latest.unavailable }),
			...(latest.text !== null && latest.candidate && { digest: latest.candidate }),
			...(known ? { textOmitted: true } : { text: latest.text }),
		},
		policyAccess: access,
		...(policy && {
			revision: policy.revision,
			rules: policy.rules,
			...(latest.candidate &&
				approvedCandidate !== latest.candidate && {
					reviewUrl: pending(origin, policy.repoId, policy.revision, latest.candidate),
				}),
		}),
	};
}
function ciBinding(checkout: VerifiedCheckout): CiBinding {
	const env = process.env;
	if (
		env.GITHUB_ACTIONS !== "true" ||
		!/^[1-9]\d*$/.test(env.GITHUB_REPOSITORY_ID ?? "") ||
		env.GITHUB_REPOSITORY?.toLowerCase() !== checkout.repoSlug.toLowerCase() ||
		!/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? "") ||
		!/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT ?? "") ||
		!/^[a-f0-9]{40}$/.test(env.GITHUB_SHA ?? "")
	) {
		throw new DesignError(
			2,
			"A signed CI bundle requires the exact GitHub Actions run and repository.",
		);
	}
	// Git is invoked without repository hooks, environment overrides or PATH supplied by project scripts.
	const head = execFileSync(
		"/usr/bin/git",
		["--no-replace-objects", "rev-parse", "--verify", "HEAD"],
		{
			cwd: checkout.root,
			env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
			encoding: "utf8",
			timeout: 3000,
		},
	).trim();
	if (head !== env.GITHUB_SHA)
		throw new DesignError(2, "The checked-out SHA differs from this CI run.");
	return {
		repoId: env.GITHUB_REPOSITORY_ID ?? "",
		repoSlug: checkout.repoSlug,
		runId: env.GITHUB_RUN_ID ?? "",
		runAttempt: env.GITHUB_RUN_ATTEMPT ?? "",
		sha: head,
	};
}
/** Compare captured evaluator inputs to their Git objects without invoking checkout filters or hooks. */
function confirmCiInputs(
	checkout: VerifiedCheckout,
	snapshot: LocalSnapshot,
	visionText: string | null,
) {
	const binding = ciBinding(checkout);
	const list = execFileSync(
		"/usr/bin/git",
		["--no-replace-objects", "ls-tree", "-rz", "--full-tree", binding.sha],
		{
			cwd: checkout.root,
			env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
			timeout: 5000,
		},
	);
	const objects = new Map<string, string>();
	for (const entry of list.split("\0")) {
		const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(entry);
		if (match) objects.set(match[3], match[2]);
	}
	const matches = (path: string, bytes: Buffer) => {
		const id = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
		if (objects.get(path) !== id)
			throw new DesignError(2, "A design input differs from the signed CI checkout.");
	};
	for (const [path, bytes] of snapshot.sources) matches(path, Buffer.from(bytes));
	for (const [path, text] of snapshot.configFiles) matches(path, Buffer.from(text));
	if (visionText !== null) matches("VISION.md", Buffer.from(visionText));
	else if (objects.has("VISION.md"))
		throw new DesignError(2, "The signed checkout is missing VISION.md.");
}
export async function ciPolicy(
	origin: string,
	checkout: VerifiedCheckout,
	path: string,
	signal: AbortSignal,
	requirePq = false,
) {
	const ci = ciBinding(checkout);
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > projectionResponseLimit)
			throw new DesignError(2, "Invalid CI bundle file.");
		const { bundle, pqSignature } = JSON.parse(await handle.readFile("utf8"));
		return verifyProjection(origin, bundle, ci, signal, ci, pqSignature, requirePq);
	} finally {
		await handle.close();
	}
}
export async function runDesignLint(
	origin: string,
	checkout: VerifiedCheckout,
	analyzer: LocalAnalyzer,
	options: { bundle?: string; eslint: boolean; requirePq?: boolean },
	signal: AbortSignal,
) {
	const policy = options.bundle
		? await ciPolicy(origin, checkout, options.bundle, signal, options.requirePq)
		: await approvedProjection(origin, checkout.repoSlug, signal, options.requirePq);
	const initial = await vision(checkout, analyzer, signal);
	const targets = policy.rules.flatMap((rule) =>
		rule.kind === "css-token" ? [rule.file] : [rule.file, rule.component.file],
	);
	const capture = () =>
		captureLocalSnapshot(checkout, analyzer.reader, signal, "design", undefined, targets);
	const snapshot = await capture();
	// A component behind an unread file is skipped without a word, so only unread tests are safe.
	const { leftOut } = snapshot;
	if (leftOut && (targets.some(isTestPath) || !leftOut.every(isTestPath)))
		throw new DesignError(2, `${checkout.root} has more files than design lint can read at once.`);
	if (options.bundle) confirmCiInputs(checkout, snapshot, initial.text);
	const result = await runDesignAnalysis(
		analyzer,
		snapshot,
		{ kind: "lint", rules: policy.rules },
		signal,
	);
	if (result.kind !== "lint") throw new DesignError(2, "Unexpected analyzer response.");
	const ids = new Set([...result.evaluated, ...result.unknown.map((entry) => entry.ruleId)]);
	if (policy.rules.some((rule) => !ids.has(rule.id)))
		throw new DesignError(2, "The analyzer omitted an approved target.");
	const native = options.eslint ? await runEslint(checkout.root, result.findings, signal) : 0;
	if ((await vision(checkout, analyzer, signal)).candidate !== initial.candidate)
		throw new DesignError(2, "VISION.md changed during this run. Run again.");
	const checked = await capture();
	if (checked.fingerprint !== snapshot.fingerprint)
		throw new DesignError(2, "Saved design files changed during this run. Run again.");
	checkedCheckout(checkout, analyzer);
	const code =
		native === 2 || result.unknown.length
			? 2
			: native || result.findings.some((f) => f.severity === "error")
				? 1
				: 0;
	return {
		code,
		report: {
			completed: true,
			repository: checkout.repoSlug,
			revision: policy.revision,
			visionDigest: policy.visionDigest,
			...result,
			...(initial.candidate !==
				(policy.visionStatus === "deleted" ? "deleted" : policy.visionDigest) && {
				reviewUrl: pending(origin, policy.repoId, policy.revision, initial.candidate),
			}),
		},
	};
}
async function runEslint(cwd: string, findings: unknown, signal: AbortSignal): Promise<number> {
	const entry = fileURLToPath(new URL("../runtime/design-eslint.mjs", import.meta.url));
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [entry], {
			cwd,
			signal,
			env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
			stdio: ["pipe", "inherit", "inherit"],
		});
		child.on("error", reject);
		child.stdin.on("error", reject);
		child.stdin.end(JSON.stringify(findings));
		child.on("exit", (code) => resolve(code === 0 || code === 1 ? code : 2));
	});
}
