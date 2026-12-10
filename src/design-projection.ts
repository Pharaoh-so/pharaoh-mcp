import { createHash, createPublicKey, verify } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { type DesignRule, validDesignRules } from "../runtime/design-contract.mjs";
import {
	designPqRequired,
	designPqTrustedThumbprints,
	verifyDesignPq,
} from "../runtime/design-signature.mjs";
import { PINNED_SIGNERS, REVOKED_SIGNERS, verifyMlDsa65 } from "../runtime/launcher-v1.mjs";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import { DesignError } from "./local/design-error.js";
import { originBoundRefresh } from "./refresh.js";

export { DesignError };
/** A successful authorized lookup with no approved policy is ordinary discovery. */
export class NoApprovedDesignPolicy extends DesignError {
	constructor() {
		super(4, "This repository has no approved design policy.");
	}
}
export const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

export function designOrigin(value: string) {
	const url = new URL(value);
	if (
		url.origin !== value.replace(/\/$/, "") ||
		(url.protocol !== "https:" &&
			!(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
	) {
		throw new DesignError(2, "Use an HTTPS server origin or a loopback development server.");
	}
	return url.origin;
}
export function credentialPath(origin: string) {
	return join(homedir(), ".pharaoh", "design", digest(origin), "credentials.json");
}
export interface Binding {
	repoId: string;
	repoSlug: string;
}
export interface CiBinding extends Binding {
	runId: string;
	runAttempt: string;
	sha: string;
}
export interface Projection extends Binding {
	epoch: string;
	revision: number;
	visionDigest: string;
	visionStatus: "present" | "deleted";
	rules: DesignRule[];
}
const bundleLimit = 512 * 1024;
// A detached ML-DSA-65 signature and its JSON wrapper add less than 8 KiB.
export const projectionResponseLimit = bundleLimit + 8192;
async function readResponse(response: Response, limit: number) {
	const reader = response.body?.getReader();
	if (!reader) throw new DesignError(2, "Pharaoh returned an empty response.");
	const chunks: Buffer[] = [];
	let size = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		size += value.length;
		if (size > limit) {
			await reader.cancel();
			throw new DesignError(2, "Pharaoh response exceeds the protocol limit.");
		}
		chunks.push(Buffer.from(value));
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function request(
	origin: string,
	path: string,
	signal: AbortSignal,
	token?: string,
	body?: unknown,
) {
	try {
		return await pharaohFetch(origin + path, {
			method: body === undefined ? "GET" : "POST",
			redirect: "error",
			signal,
			headers: {
				...(token && { Authorization: `Bearer ${token}` }),
				...(body !== undefined && { "Content-Type": "application/json" }),
			},
			...(body !== undefined && { body: JSON.stringify(body) }),
		});
	} catch {
		throw new DesignError(3, "Pharaoh is unavailable. Check your connection and retry.");
	}
}
async function checked(response: Response, limit = bundleLimit) {
	if (response.status === 401) throw new DesignError(3, "Sign in with pharaoh-mcp design login.");
	if ([403, 404, 409, 410, 422].includes(response.status))
		throw new DesignError(
			4,
			"Design access or an approved revision is unavailable for this repository.",
		);
	if (response.status >= 500 || response.status === 429)
		throw new DesignError(3, "Pharaoh is temporarily unavailable. Retry shortly.");
	if (!response.ok)
		throw new DesignError(2, `Pharaoh rejected the design request (HTTP ${response.status}).`);
	return readResponse(response, limit);
}
export async function authorizedRequest(
	origin: string,
	path: string,
	signal: AbortSignal,
	body?: unknown,
) {
	const rotation = originBoundRefresh(origin, credentialPath(origin));
	const session = await rotation.load();
	if (!session?.ok) throw new DesignError(3, "Sign in with pharaoh-mcp design login.");
	let response = await request(origin, path, signal, session.creds.access_token, body);
	if (response.status === 401) {
		await response.body?.cancel();
		const renewed = await rotation.renew(session.creds);
		if (!renewed.ok)
			throw new DesignError(3, "Design sign-in expired. Run pharaoh-mcp design login.");
		response = await request(origin, path, signal, renewed.creds.access_token, body);
	}
	return checked(response, path.endsWith("/projection") ? projectionResponseLimit : bundleLimit);
}
export async function resolveBinding(
	origin: string,
	slug: string,
	signal: AbortSignal,
): Promise<
	Binding & {
		visibility: "public" | "private";
		workflowSha?: string;
		revision: number | null;
		governanceState: "unbound" | "unapproved" | "approved";
	}
> {
	const value = await authorizedRequest(
		origin,
		`/api/design/repos/resolve?slug=${encodeURIComponent(slug)}`,
		signal,
	);
	if (
		typeof value?.repoId !== "string" ||
		!/^[1-9]\d*$/.test(value.repoId) ||
		value.repoSlug?.toLowerCase() !== slug.toLowerCase()
	)
		throw new DesignError(2, "Pharaoh returned a different repository binding.");
	if (value.visibility !== "private" && value.visibility !== "public")
		throw new DesignError(2, "Missing GitHub repository visibility.");
	const revision = value.revision;
	if (revision !== null && (!Number.isSafeInteger(revision) || revision < 0))
		throw new DesignError(2, "Invalid design policy revision.");
	const governanceState =
		revision === null ? "unbound" : revision === 0 ? "unapproved" : "approved";
	if (value.governanceState !== undefined && value.governanceState !== governanceState)
		throw new DesignError(2, "Inconsistent design policy state.");
	return {
		repoId: value.repoId,
		repoSlug: value.repoSlug,
		visibility: value.visibility,
		workflowSha: value.workflowSha,
		revision,
		governanceState,
	};
}
const invalid = () => new DesignError(2, "Invalid, stale or mismatched signed design policy.");
/**
 * Resolve local verification policy before network access. Verification is strict by
 * default: every policy needs its ML-DSA-65 signature as well as Ed25519, unless
 * PHARAOH_DESIGN_REQUIRE_PQ is exactly "0" and no thumbprints are configured. The check
 * uses independent roots, never the key endpoint alone: the thumbprints in
 * PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS when set, otherwise the design keys pinned in
 * this package. Revoked keys never count, whichever source names them.
 * @param requirePq - The caller asked for post-quantum verification (--require-pq-signature).
 * @param trust - The package's pins and revocations; tests substitute their own.
 * @returns Comma-separated thumbprints, or undefined when no ML-DSA-65 check applies.
 */
export function designVerificationPins(
	requirePq = false,
	trust: { pinned: readonly string[]; revoked: readonly string[] } = {
		pinned: PINNED_SIGNERS.design.mlDsa65,
		revoked: REVOKED_SIGNERS,
	},
): string | undefined {
	const configured = process.env.PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS;
	try {
		const setting = process.env.PHARAOH_DESIGN_REQUIRE_PQ;
		const strict = requirePq || !setting || designPqRequired(setting);
		if (!strict && !configured) return undefined;
		const pins = designPqTrustedThumbprints(configured || trust.pinned.join(",")).filter(
			(pin) => !trust.revoked.includes(pin),
		);
		if (!pins.length) throw new Error("Every trusted design key is revoked");
		return pins.join(",");
	} catch (cause) {
		throw new DesignError(
			2,
			"PHARAOH_DESIGN_PQ_TRUSTED_THUMBPRINTS must list 1 to 8 ML-DSA-65 key thumbprints, none of them revoked.",
			{ cause },
		);
	}
}
/** RFC 7638 thumbprint of an Ed25519 public JWK: base64url SHA-256 of {crv, kty, x}. */
export function ed25519Thumbprint(jwk: { crv?: unknown; kty?: unknown; x?: unknown }): string {
	return createHash("sha256")
		.update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x }))
		.digest("base64url");
}

/**
 * Trusted Ed25519 design keys: PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS when set (a dedicated or
 * development server's keys), else the keys pinned in this package. Revoked keys never count.
 */
function designEd25519Pins(): string[] {
	const configured = process.env.PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS;
	const pins = configured ? configured.split(",") : [...PINNED_SIGNERS.design.ed25519];
	if (
		!pins.length ||
		pins.length > 8 ||
		new Set(pins).size !== pins.length ||
		!pins.every((pin) => /^[A-Za-z0-9_-]{43}$/.test(pin))
	)
		throw new DesignError(
			2,
			"PHARAOH_DESIGN_ED25519_TRUSTED_THUMBPRINTS must list 1 to 8 Ed25519 key thumbprints.",
		);
	return pins.filter((pin) => !REVOKED_SIGNERS.includes(pin));
}

export async function verifyProjection(
	origin: string,
	token: unknown,
	binding: Binding,
	signal: AbortSignal,
	ci?: CiBinding,
	pqSignature?: unknown,
	requirePq = false,
	/** Trusted Ed25519 design keys; tests substitute their own. A served key alone is never trusted. */
	ed25519Pins: readonly string[] = designEd25519Pins(),
): Promise<Projection> {
	const pins = designVerificationPins(requirePq);
	if (typeof token !== "string" || token.length > bundleLimit) throw invalid();
	const parts = token.split(".");
	if (parts.length !== 3 || !parts.every((p) => /^[a-zA-Z0-9_-]+$/.test(p))) throw invalid();
	const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
	if (
		header?.alg !== "EdDSA" ||
		typeof header.kid !== "string" ||
		!header.kid ||
		Object.keys(header).some((k) => !["alg", "kid", "typ"].includes(k))
	)
		throw invalid();
	const jwks = await checked(await request(origin, "/api/design/keys", signal));
	if (!Array.isArray(jwks?.keys)) throw invalid();
	const keys = jwks.keys.filter((k: { kid?: string }) => k?.kid === header.kid);
	if (
		keys.length !== 1 ||
		keys[0].kty !== "OKP" ||
		keys[0].crv !== "Ed25519" ||
		keys[0].d ||
		(keys[0].alg && keys[0].alg !== "EdDSA")
	)
		throw invalid();
	// The Ed25519 key must be pinned in this package too, in strict and compatibility mode alike.
	const thumbprint = ed25519Thumbprint(keys[0]);
	if (!ed25519Pins.includes(thumbprint) || REVOKED_SIGNERS.includes(thumbprint)) throw invalid();
	const key = createPublicKey({ key: keys[0], format: "jwk" });
	if (
		!verify(null, Buffer.from(parts.slice(0, 2).join(".")), key, Buffer.from(parts[2], "base64url"))
	)
		throw invalid();
	// Only local verifier policy determines whether two signatures are required.
	// A response from an old server, an old artifact, or an unsupported runtime
	// cannot select legacy verification on behalf of a strict caller.
	if (pins !== undefined) {
		try {
			verifyDesignPq(token, pqSignature, jwks.keys, pins, verifyMlDsa65);
		} catch (cause) {
			throw new DesignError(2, "Post-quantum design signature verification failed.", { cause });
		}
	}
	const p = JSON.parse(Buffer.from(parts[1], "base64url").toString());
	const now = Math.floor(Date.now() / 1000);
	if (
		p?.schemaVersion !== 1 ||
		p.iss !== origin ||
		p.aud !== "pharaoh-design-lint" ||
		p.repoId !== binding.repoId ||
		p.repoSlug?.toLowerCase() !== binding.repoSlug.toLowerCase() ||
		typeof p.epoch !== "string" ||
		!p.epoch ||
		!Number.isSafeInteger(p.iat) ||
		!Number.isSafeInteger(p.exp) ||
		p.iat > now + 30 ||
		p.exp <= now ||
		p.exp <= p.iat ||
		!Number.isSafeInteger(p.revision) ||
		p.revision < 1 ||
		(p.visionStatus !== undefined &&
			p.visionStatus !== "present" &&
			p.visionStatus !== "deleted") ||
		!/^[a-f0-9]{64}$/.test(p.visionDigest) ||
		!validDesignRules(p.rules)
	)
		throw invalid();
	for (const field of ["runId", "runAttempt", "sha"] as const)
		if (p[field] !== ci?.[field]) throw invalid();
	return {
		repoId: p.repoId,
		repoSlug: p.repoSlug,
		epoch: p.epoch,
		revision: p.revision,
		visionDigest: p.visionDigest,
		visionStatus: p.visionStatus ?? "present",
		rules: p.rules,
	};
}
export async function approvedProjection(
	origin: string,
	slug: string,
	signal: AbortSignal,
	requirePq = false,
) {
	designVerificationPins(requirePq);
	const binding = await resolveBinding(origin, slug, signal);
	if (binding.governanceState !== "approved") throw new NoApprovedDesignPolicy();
	const { bundle, pqSignature } = await authorizedRequest(
		origin,
		`/api/design/repos/${binding.repoId}/projection`,
		signal,
	);
	return verifyProjection(origin, bundle, binding, signal, undefined, pqSignature, requirePq);
}
