import { randomBytes } from "node:crypto";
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

function invalid() {
	throw new Error("Invalid portable Handoff brief.");
}

function reviewedText(value) {
	return (
		value === null ||
		(typeof value === "string" &&
			value.length > 0 &&
			value.length <= 480 &&
			value === value.trim() &&
			!privateText.test(value) &&
			!patchOrCall.test(value) &&
			!embedded.test(value) &&
			safeRecap(value))
	);
}

function safePath(value) {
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
