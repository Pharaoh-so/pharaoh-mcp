import { createPublicKey, randomBytes, sign, verify } from "node:crypto";
import { safeRecap } from "./execute-turn.mjs";
import { REPO } from "./local.mjs";

const BRIEF_BYTES = 8192;
const fields = [
	"version",
	"salt",
	"repo",
	"githubRepoId",
	"branch",
	"head",
	"localEdits",
	"objective",
	"reason",
	"blocker",
	"nextAction",
	"refs",
];
const states = ["observed", "none-observed-in-inspected-files", "unknown"];
const fullHead = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const privateText =
	/(?:^|[^\p{L}\p{N}._-])\/|(?:^|[^\p{L}\p{N}])(?:~|\.\.?)\/|[\p{C}\p{Zl}\p{Zp}]/u;
const patchOrCall = /(?:\+\+\+|---)\s+\S+|(?:^|\s)[\w$.]+\([^)]*\)|=>/u;
const embedded =
	/\b(?:assistant|user|system|developer|tool)\s*:|\bdiff --git\b|@@ .+ @@|\b(?:const|let|var)\s+\w+\s*=|\b(?:function|def)\s+\w+\s*\(|\bimport\s+.+\s+from\b|\b(?:gh[pousr]_|github_pat_|phat_|phrt_|sk-|AKIA|ASIA)\S{8,}|[<>{}\x60\\;]|\b[a-f0-9]{32,}\b/i;

/** The longest task Handoff writes for a person, and what follows one it had to shorten. */
export const REQUEST_LIMIT = 480;
export const REQUEST_CAUTION = "Part of this request was not saved. Ask before editing.";

function invalid() {
	throw new Error("Invalid portable Handoff brief.");
}

function reviewedText(value) {
	return (
		value === null ||
		(typeof value === "string" &&
			value.length > 0 &&
			value.length <= REQUEST_LIMIT &&
			value === value.trim() &&
			!privateText.test(value) &&
			!patchOrCall.test(value) &&
			!embedded.test(value) &&
			safeRecap(value))
	);
}

/** The part of an automatic task that may travel. It says so when a sentence had to stay behind. */
export function portableRequest(task) {
	if (typeof task !== "string" || reviewedText(task)) return task;
	let kept = "";
	for (const sentence of task
		.replace(REQUEST_CAUTION, "")
		.trim()
		.split(/(?<=[.!?]["”)]?)\s+/)) {
		const wider = kept ? `${kept} ${sentence}` : sentence;
		if (reviewedText(`${wider} ${REQUEST_CAUTION}`)) kept = wider;
	}
	return kept ? `${kept} ${REQUEST_CAUTION}` : REQUEST_CAUTION;
}

export function safePath(value) {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 240 &&
		/^[\p{L}\p{N}._+@ /-]+$/u.test(value) &&
		safeRecap(value) &&
		!embedded.test(value) &&
		value
			.split("/")
			.every(
				(part) =>
					part.length && part === part.trim() && !part.startsWith(".") && !part.endsWith("."),
			)
	);
}

function safeBranch(value) {
	return (
		typeof value === "string" &&
		value.length <= 255 &&
		/^[\p{L}\p{N}_+@]/u.test(value) &&
		!/[^\p{L}\p{N}/._+@-]/u.test(value) &&
		!value.includes("..") &&
		!value.endsWith(".") &&
		value !== "HEAD" &&
		!embedded.test(value) &&
		value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
	);
}

export function newPortableSalt() {
	return randomBytes(24).toString("base64url");
}

export function savedWorkState(baseline) {
	if (baseline?.dirty?.length) return "observed";
	if (Array.isArray(baseline?.dirty) && baseline.gaps?.length === 0)
		return "none-observed-in-inspected-files";
	return "unknown";
}

export function encodePortableBrief(brief) {
	if (
		!brief ||
		typeof brief !== "object" ||
		Object.keys(brief).length !== fields.length ||
		!fields.every((field) => Object.hasOwn(brief, field)) ||
		brief.version !== 1 ||
		typeof brief.salt !== "string" ||
		!/^[A-Za-z0-9_-]{32}$/.test(brief.salt) ||
		typeof brief.repo !== "string" ||
		!REPO.test(brief.repo) ||
		!Number.isSafeInteger(brief.githubRepoId) ||
		brief.githubRepoId <= 0 ||
		!safeBranch(brief.branch) ||
		typeof brief.head !== "string" ||
		!fullHead.test(brief.head) ||
		!states.includes(brief.localEdits) ||
		![brief.objective, brief.reason, brief.blocker, brief.nextAction].every(reviewedText) ||
		!Array.isArray(brief.refs) ||
		brief.refs.length > 8 ||
		!Array.from(brief.refs).every(safePath) ||
		new Set(brief.refs).size !== brief.refs.length
	)
		invalid();
	const payload = Object.fromEntries(fields.map((field) => [field, brief[field]]));
	const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`);
	if (bytes.length > BRIEF_BYTES) invalid();
	return bytes;
}

export function decodePortableBrief(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length > BRIEF_BYTES) invalid();
	let brief;
	try {
		brief = JSON.parse(bytes.toString("utf8"));
	} catch {
		invalid();
	}
	if (!encodePortableBrief(brief).equals(bytes)) invalid();
	return brief;
}

export function comparePortableCheckout(brief, current, sourceTreeVerified) {
	if (
		!current ||
		brief.githubRepoId !== current.githubRepoId ||
		brief.repo.toLowerCase() !== current.repo?.toLowerCase()
	)
		return "repo-mismatch";
	if (brief.branch !== current.branch) return "branch-mismatch";
	if (sourceTreeVerified !== true || !current.head || !fullHead.test(current.head))
		return "source-unverifiable";
	return brief.head === current.head ? "match" : "different-head";
}

// V2 signs the exact reviewed body, including its role. Hosted receipts authorize
// only a digest. The local signature proves which checkout can send a successor.
const MAX_PROJECT_BYTES = 12 * 1024 - 256;
const domain = Buffer.from("Pharaoh Handoff project v2\0");
const opaque = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{32}$/.test(id);
const digest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const checkedText = (value, length) =>
	typeof value === "string" && value.length <= length && reviewedText(value);

function canonical(value, fields) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== fields.length ||
		!fields.every((field) => Object.hasOwn(value, field))
	)
		invalid();
	return Object.fromEntries(fields.map((key) => [key, value[key]]));
}

function base64url(value, length) {
	if (typeof value !== "string" || value.length !== Math.ceil((length * 4) / 3)) invalid();
	const bytes = Buffer.from(value, "base64url");
	if (bytes.length !== length || bytes.toString("base64url") !== value) invalid();
	return bytes;
}

function verificationKey(value) {
	const key = createPublicKey({ format: "der", type: "spki", key: base64url(value, 44) });
	if (key.asymmetricKeyType !== "ed25519" || publicName(key) !== value) invalid();
	return key;
}

function publicName(key) {
	return key.export({ format: "der", type: "spki" }).toString("base64url");
}

function projectNode(value) {
	const node = canonical(value, [
		"id",
		"parentId",
		"blockedBy",
		...["sourceClient", "groupId", "interruptionId", "pendingOperationId"].filter((name) =>
			Object.hasOwn(value, name),
		),
		"title",
		"objective",
		"reason",
		"blocker",
		"nextAction",
		"refs",
		"result",
	]);
	if (
		!opaque(node.id) ||
		(Object.hasOwn(node, "sourceClient") &&
			!["codex", "claude-code"].includes(node.sourceClient)) ||
		(Object.hasOwn(node, "groupId") && !opaque(node.groupId)) ||
		(Object.hasOwn(node, "interruptionId") && !opaque(node.interruptionId)) ||
		(Object.hasOwn(node, "pendingOperationId") &&
			(!opaque(node.pendingOperationId) || node.result?.stage !== undefined)) ||
		(node.parentId !== null && !opaque(node.parentId)) ||
		!Array.isArray(node.blockedBy) ||
		node.blockedBy.length > 16 ||
		!Array.from(node.blockedBy).every(opaque) ||
		new Set(node.blockedBy).size !== node.blockedBy.length ||
		!checkedText(node.title, 280) ||
		![node.objective, node.reason, node.blocker, node.nextAction].every(reviewedText) ||
		!Array.isArray(node.refs) ||
		node.refs.length > 8 ||
		!Array.from(node.refs).every(safePath) ||
		new Set(node.refs).size !== node.refs.length
	)
		invalid();
	if (node.result !== null) {
		const staged = Object.hasOwn(node.result, "stage");
		node.result = canonical(node.result, [
			"summary",
			"reference",
			...(staged ? ["stage", "operationId"] : []),
		]);
		if (
			staged &&
			(!["local_commit", "merged", "published", "live_verified"].includes(node.result.stage) ||
				!opaque(node.result.operationId) ||
				!node.result.reference)
		)
			invalid();
		if (
			!checkedText(node.result.summary, 280) ||
			(node.result.stage === "local_commit"
				? typeof node.result.reference !== "string" || !fullHead.test(node.result.reference)
				: node.result.reference !== null && !checkedText(node.result.reference, 240))
		)
			invalid();
	}
	return node;
}

function projectTree(values) {
	if (!Array.isArray(values) || !values.length || values.length > 16) invalid();
	const nodes = Array.from(values, projectNode);
	const byId = new Map(nodes.map((node) => [node.id, node]));
	// Exactly one parent per non-root. Dependencies may share a blocker.
	if (byId.size !== nodes.length || nodes.filter((n) => n.parentId === null).length !== 1)
		invalid();
	for (const edges of [(n) => (n.parentId === null ? [] : [n.parentId]), (n) => n.blockedBy]) {
		const visited = new Set();
		const path = new Set();
		const visit = (id) => {
			if (visited.has(id)) return;
			if (!byId.has(id) || path.has(id)) invalid();
			path.add(id);
			for (const next of edges(byId.get(id))) visit(next);
			path.delete(id);
			visited.add(id);
		};
		for (const { id } of nodes) visit(id);
	}
	return nodes;
}

function editProof(value, nameLength) {
	const proof = canonical(value, ["digest", "paths", "changes"]);
	if (
		!digest(proof.digest) ||
		!Number.isSafeInteger(proof.paths) ||
		proof.paths < 0 ||
		proof.paths > 25_000 ||
		!Array.isArray(proof.changes) ||
		proof.changes.length > Math.min(64, proof.paths)
	)
		invalid();
	const entry = (value, size) =>
		value === null ||
		(typeof value === "string" &&
			value.length === size + 7 &&
			/^100(?:644|755) [a-f0-9]+$/.test(value));
	let previous = "";
	proof.changes = Array.from(proof.changes, (value) => {
		const change = canonical(value, ["path", "head", "index", "saved"]);
		if (
			!safePath(change.path) ||
			change.path <= previous ||
			!entry(change.head, nameLength) ||
			!entry(change.index, nameLength) ||
			!entry(change.saved, 64) ||
			(!change.head && !change.index && !change.saved)
		)
			invalid();
		previous = change.path;
		return change;
	});
	return proof;
}

function projectBody(value) {
	const challenge = value?.kind === "challenge";
	const body = canonical(value, [
		"version",
		"kind",
		"repo",
		"githubRepoId",
		"branch",
		"direction",
		"assignment",
		"generation",
		"predecessor",
		"signer",
		...(challenge
			? ["nonce", ...(value.direction === "return" ? ["recipient"] : [])]
			: [
					"destination",
					"recipient",
					...(Object.hasOwn(value, "acknowledged") ? ["acknowledged"] : []),
					"head",
					"edits",
					"nodes",
				]),
	]);
	if (
		body.version !== 2 ||
		(!challenge && body.kind !== "project") ||
		typeof body.repo !== "string" ||
		!REPO.test(body.repo) ||
		!Number.isSafeInteger(body.githubRepoId) ||
		body.githubRepoId <= 0 ||
		!safeBranch(body.branch) ||
		!Number.isSafeInteger(body.generation) ||
		(challenge && body.direction === "export"
			? body.assignment !== null
			: !opaque(body.assignment)) ||
		(body.direction === "export"
			? body.predecessor !== null || body.generation !== 1
			: body.direction !== "return" || !digest(body.predecessor) || body.generation < 2)
	)
		invalid();
	if (challenge) {
		if (!opaque(body.nonce)) invalid();
		if (body.direction === "return") {
			if (body.recipient === body.signer) invalid();
			verificationKey(body.recipient);
		}
	} else {
		if (
			!digest(body.destination) ||
			(Object.hasOwn(body, "acknowledged") &&
				(body.direction !== "export" || !digest(body.acknowledged))) ||
			typeof body.head !== "string" ||
			!fullHead.test(body.head) ||
			body.signer === body.recipient
		)
			invalid();
		verificationKey(body.recipient);
		body.edits = editProof(body.edits, body.head.length);
		body.nodes = projectTree(body.nodes);
	}
	return body;
}

function signatureInput(body) {
	const payload = Buffer.from(JSON.stringify(body));
	if (payload.length + 128 > MAX_PROJECT_BYTES) invalid();
	return Buffer.concat([domain, payload]);
}

export function signProjectMove(draft, privateKey) {
	if (privateKey?.asymmetricKeyType !== "ed25519" || Object.hasOwn(draft, "signer")) invalid();
	const body = projectBody({ ...draft, signer: publicName(createPublicKey(privateKey)) });
	return { ...body, signature: sign(null, signatureInput(body), privateKey).toString("base64url") };
}

export function encodeProjectMove({ signature, ...value }) {
	const body = projectBody(value);
	if (!verify(null, signatureInput(body), verificationKey(body.signer), base64url(signature, 64)))
		invalid();
	return Buffer.from(`${JSON.stringify({ ...body, signature })}\n`);
}

export function decodeProjectMove(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length > MAX_PROJECT_BYTES) invalid();
	const value = JSON.parse(bytes.toString("utf8"));
	if (!encodeProjectMove(value).equals(bytes)) invalid();
	return value;
}
