/**
 * Silent access-token renewal via OAuth2 refresh grant.
 *
 * Called at proxy startup (when access is expired but refresh is valid) and on
 * mid-session 401 (from proxy.ts TokenExpiredError handler). Success writes new
 * credentials to disk. Failure returns a classified action so the caller can
 * decide whether to preserve credentials for a later retry or re-authenticate.
 *
 * Every proxy on the machine shares one credentials file and one OAuth session,
 * and the server keeps one access token per session — each refresh invalidates
 * every other proxy's token. So refreshes run one at a time under the
 * credentials lock, and a proxy whose token was replaced by another proxy's
 * refresh adopts the new credentials instead of refreshing again.
 */
import { existsSync } from "node:fs";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import type { Credentials } from "./credentials.js";
import {
	acquireCredentialsLock,
	CREDENTIALS_PATH,
	CREDENTIALS_READ_LIMIT,
	cleanupStagedMemoryIndex,
	deleteCredentials,
	isExpired,
	isRefreshExpired,
	readCredentials,
	stageCoverage,
	writeCredentials,
} from "./credentials.js";

/**
 * Subset of the OAuth2 token response returned by the refresh grant.
 * Refresh doesn't re-issue identity fields (github_login, tenant_name, repos)
 * or the sse_url — those are carried over from existing credentials.
 */
interface RefreshGrantResponse {
	audience?: string;
	scope?: string;
	access_token: string;
	refresh_token: string;
	expires_in: number;
	refresh_token_expires_in: number;
}

/** Outcome of a refresh attempt. */
export type RefreshOutcome =
	| { ok: true; creds: Credentials }
	| { ok: false; action: RefreshFailureAction; message: string };

/**
 * How the caller should handle a failed refresh.
 *
 * - `reauth`:    server says the refresh token is dead (revoked, expired past
 *                grace, user removed from org). Delete credentials and prompt
 *                for re-auth on next start.
 * - `preserve`:  transient server/network failure (503, fetch error). Keep the
 *                credentials file intact — the next startup may succeed.
 * - `transient`: unexpected response shape we can't confidently classify. Keep
 *                credentials, exit with a diagnostic message. If this branch
 *                fires often in production, tighten classification.
 */
export type RefreshFailureAction = "reauth" | "preserve" | "transient";

/** Classify a non-200 response from the /token refresh endpoint. */
function classifyRefreshError(
	status: number,
	body: { error?: string; error_description?: string },
): RefreshFailureAction {
	// A server failure must not sign the user out.
	if (status >= 500) return "preserve";

	// Only invalid_grant confirms revocation, expiry past grace or lost membership.
	if (status === 400 && body.error === "invalid_grant") return "reauth";

	return "transient";
}

/**
 * Deadline for the refresh request. Kept under the lock's stale age
 * (credentials.ts LOCK_STALE_MS) so a refresh still in flight is never broken
 * by another proxy that would then refresh the same token again.
 */
const REFRESH_TIMEOUT_MS = 10_000;

/**
 * Renew the access token, coordinating with every other proxy on the machine.
 *
 * Under the credentials lock: if the file already holds a different, unexpired
 * access token than `creds` (another proxy refreshed, or someone signed in), those
 * credentials are returned without a request. Otherwise the refresh grant runs.
 * On `reauth`, the file is deleted only if it still holds the rejected refresh
 * token; a file rewritten while the request was in flight is adopted instead.
 *
 * @param creds   the credentials the caller was using (possibly access-expired or rejected)
 * @param server  Pharaoh server base URL (e.g. "https://mcp.pharaoh.so")
 * @param path    optional custom credentials path (for tests)
 * @param timeoutMs how long the refresh request may take (for tests)
 * @param strictOrigin require credentials from this origin and refuse refresh redirects
 * @param sameSignIn refuse to adopt credentials changed since the caller's snapshot
 * @returns New or adopted credentials, or a classified failure. A lock held by
 *   another proxy for too long is `transient` (credentials untouched).
 */
export async function refreshIfNeeded(
	creds: Credentials,
	server: string,
	path?: string,
	timeoutMs = REFRESH_TIMEOUT_MS,
	strictOrigin = false,
	sameSignIn = false,
): Promise<RefreshOutcome> {
	let release: Awaited<ReturnType<typeof acquireCredentialsLock>>;
	try {
		release = await acquireCredentialsLock(path);
	} catch (err) {
		return {
			ok: false,
			action: "transient",
			message: err instanceof Error ? err.message : String(err),
		};
	}
	try {
		const current = readCredentials(path);
		if (sameSignIn && !sameCredentialSnapshot(current, creds)) {
			return { ok: false, action: "reauth", message: "Sign-in changed." };
		}
		if (!current && !existsSync(path ?? CREDENTIALS_PATH))
			return { ok: false, action: "reauth", message: "Sign-in credentials were cleared." };
		const source = current ?? creds;
		if (strictOrigin && !matchesOrigin(source, server)) return originMismatch();
		if (current && current.access_token !== creds.access_token && !isExpired(current)) {
			return { ok: true, creds: current };
		}
		const outcome = await requestRefresh(
			source,
			server,
			timeoutMs,
			path,
			strictOrigin,
			release.owned,
		);
		if (outcome.ok || outcome.action !== "reauth") return outcome;

		const after = readCredentials(path);
		if (!after || after.refresh_token === source.refresh_token) {
			deleteCredentials(path);
			return outcome;
		}
		if (sameSignIn) return outcome;
		if (strictOrigin && !matchesOrigin(after, server)) return originMismatch();
		return isExpired(after) ? outcome : { ok: true, creds: after };
	} finally {
		release();
	}
}

/**
 * One refresh-grant round trip: POST the refresh token, persist and return the
 * new credentials on success, or classify the failure. Caller holds the lock.
 */
async function requestRefresh(
	creds: Credentials,
	server: string,
	timeoutMs: number,
	path?: string,
	strictOrigin = false,
	owned?: () => boolean,
): Promise<RefreshOutcome> {
	// Guard: refresh token itself expired. No point hitting the server — the
	// grant will fail with invalid_grant. Short-circuit to reauth.
	if (isRefreshExpired(creds)) {
		return {
			ok: false,
			action: "reauth",
			message: "Refresh token expired",
		};
	}

	let res: Response;
	try {
		// POST to /device/token-refresh — RFC 8628 device-flow refresh. Distinct
		// from /token (browser OAuth) because device flow has no client_id —
		// the refresh_token itself is the credential.
		res = await pharaohFetch(`${server}/device/token-refresh`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				refresh_token: creds.refresh_token,
			}),
			redirect: strictOrigin ? "error" : undefined,
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		// Network failure — keep creds, let the next spawn retry.
		return {
			ok: false,
			action: "preserve",
			message: `Network error: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	if (res.ok) {
		// Parse body inside try/catch — a 200 response with truncated/malformed
		// JSON (CDN/proxy mangling, connection drop mid-stream) would otherwise
		// throw SyntaxError out of refreshIfNeeded and hit main()'s redact-only
		// catch, giving the user no classification.
		let token: RefreshGrantResponse;
		try {
			token = (await res.json()) as RefreshGrantResponse;
		} catch (err) {
			return {
				ok: false,
				action: "transient",
				message: `Malformed JSON in refresh response: ${err instanceof Error ? err.message : String(err)}`,
			};
		}
		if (
			!token.access_token ||
			!token.refresh_token ||
			!token.expires_in ||
			!token.refresh_token_expires_in
		) {
			// Server OK'd the request but returned an incomplete body. Treat as
			// transient rather than reauth — the creds we have are still valid.
			// (0 is not a legal OAuth2 TTL per RFC 6749; a server returning 0 is
			// a regression, not a signal to delete credentials.)
			return {
				ok: false,
				action: "transient",
				message: "Refresh response missing required fields",
			};
		}
		const now = Date.now();
		if (
			creds.designScope &&
			(token.audience !== "pharaoh-design" || token.scope !== creds.designScope)
		) {
			return {
				ok: false,
				action: "preserve",
				message: "The refreshed design grant did not match the original sign-in.",
			};
		}
		const newCreds: Credentials = {
			...creds,
			access_token: token.access_token,
			refresh_token: token.refresh_token,
			expires_at: new Date(now + token.expires_in * 1000).toISOString(),
			refresh_expires_at: new Date(now + token.refresh_token_expires_in * 1000).toISOString(),
			expires_in: token.expires_in,
		};
		// The server already rotated the token. Report a disk failure so the user can retry
		// in the grace window instead of silently depending on a stale refresh token.
		let staged: string | undefined;
		try {
			// If the larger tokens would
			// displace a negotiated inline-only list, preserve those exact rows.
			if (
				newCreds.project_memory_catalog &&
				!newCreds.project_memory_index &&
				newCreds.project_memory?.length &&
				newCreds.project_memory.length <= 200 &&
				Buffer.byteLength(JSON.stringify({ ...newCreds, repos: [] })) > CREDENTIALS_READ_LIMIT
			) {
				stageCoverage(newCreds, path ?? CREDENTIALS_PATH, newCreds.project_memory);
				staged = (newCreds as Credentials).project_memory_index?.generation;
			}
			writeCredentials(newCreds, path, undefined, undefined, owned);
		} catch (err) {
			return {
				ok: false,
				action: "preserve",
				message: `Could not persist refreshed credentials: ${err instanceof Error ? err.message : String(err)}`,
			};
		} finally {
			if (staged) cleanupStagedMemoryIndex(path ?? CREDENTIALS_PATH, staged);
		}
		return { ok: true, creds: newCreds };
	}

	let body: { error?: string; error_description?: string } = {};
	try {
		body = (await res.json()) as { error?: string; error_description?: string };
	} catch {
		// ALLOWED-CATCH: non-JSON body — classify on status alone
	}

	const action = classifyRefreshError(res.status, body);
	const message = body.error_description ?? body.error ?? `HTTP ${res.status} ${res.statusText}`;
	return { ok: false, action, message };
}

/**
 * The pinned memory hook contains only the refresh and credential helpers. When called
 * from the CLI, defer the first read to the selected reader. That reader can require
 * verification even if a later observation finds no credentials at all.
 */
type StartupRead =
	| { creds: Credentials | null }
	| { upgrade: RefreshOutcome | Promise<RefreshOutcome> };

/**
 * Reuse or refresh a sign-in. A pending upgrade owns the result, including any failure.
 * Only an ordinary missing sign-in returns null and permits a new device flow.
 */
export async function loadAndRefresh(
	server: string,
	path = CREDENTIALS_PATH,
	strictOrigin = false,
	startup?: () => StartupRead,
): Promise<RefreshOutcome | null> {
	const saved = startup ? startup() : { creds: readCredentials(path) };
	if ("upgrade" in saved) return saved.upgrade;
	const { creds } = saved;
	if (!creds) return null;
	if (strictOrigin && !matchesOrigin(creds, server)) return originMismatch();
	if (!isExpired(creds)) return { ok: true, creds };
	return refreshIfNeeded(creds, server, path, undefined, strictOrigin);
}

/** A fixed-origin caller must never send credentials issued by another server. */
export function matchesOrigin(creds: Credentials, server: string): boolean {
	try {
		return new URL(creds.sse_url).origin === new URL(server).origin;
	} catch {
		return false;
	}
}

function originMismatch(): RefreshOutcome {
	return { ok: false, action: "transient", message: "Credentials belong to a different server" };
}

/**
 * Exact credential identity across a local operation. An unrelated refresh
 * safely invalidates the snapshot just like a different sign-in.
 */
export function sameCredentialSnapshot(
	current: Credentials | null,
	original: Credentials,
): boolean {
	return (
		current !== null &&
		current.access_token === original.access_token &&
		current.refresh_token === original.refresh_token &&
		current.sse_url === original.sse_url
	);
}

/** Refresh for a client that accepts credentials only from its configured origin. */
export function originBoundRefresh(server: string, path?: string) {
	return {
		load: () => loadAndRefresh(server, path, true),
		renew: (creds: Credentials) => refreshIfNeeded(creds, server, path, undefined, true),
	};
}

/** Renew only if the credential file still belongs to this local invocation. */
export function renewOriginBoundSignIn(creds: Credentials, server: string, path?: string) {
	return refreshIfNeeded(creds, server, path, undefined, true, true);
}
