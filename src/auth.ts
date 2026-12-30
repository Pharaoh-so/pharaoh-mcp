/**
 * Device flow client for Pharaoh MCP proxy (RFC 8628).
 * All user-visible output goes to stderr — stdout is reserved for JSON-RPC.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readHookPreferences } from "../project-memory/preferences.mjs";
import { pharaohFetch } from "../runtime/pharaoh-tls.mjs";
import type { RuntimeDeviceApproval, RuntimeEnrollmentIntent } from "../runtime/runtime-client.mjs";
import type { Credentials } from "./credentials.js";

/** Limit decoded bytes even for compressed/chunked responses without Content-Length. */
export async function boundedJson(response: Response, limit: number): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("Missing response body.");
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		if (Number(response.headers.get("content-length")) > limit)
			throw new Error("Response too large.");
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
			bytes += value.byteLength;
			if (bytes > limit) throw new Error("Response too large.");
			chunks.push(value);
		}
	} finally {
		void reader.cancel().catch(() => undefined);
	}
}

/** Response from POST /device. */
export interface DeviceCodeResponse {
	device_code: string;
	user_code: string;
	verification_uri: string;
	verification_uri_complete: string;
	expires_in: number;
	interval: number;
}

/** Successful response from POST /device/token. */
export interface TokenResponse {
	access_token: string;
	audience?: string;
	scope?: string;
	token_type: string;
	expires_in: number;
	/**
	 * Refresh token for silent access-token renewal. Present on all new sessions
	 * (server at src/web/routes/agent-auth.ts). Optional at the type level only
	 * for backward compat with hypothetical older servers — if missing, the proxy
	 * falls through to the full re-auth path on expiry.
	 */
	refresh_token?: string;
	/** Refresh token TTL in seconds. */
	refresh_token_expires_in?: number;
	sse_url: string;
	github_login?: string;
	tenant_name?: string;
	repos?: string[];
	/** Total before display-only shortening on negotiated device grants. */
	repo_count?: number;
	project_memory?: Array<{ repo: string; revision: string | null }>;
	project_memory_index?: unknown;
	project_memory_status?: "unavailable";
	project_memory_off?: boolean;
	/** One-use, installation-scoped tickets returned only on an eligible device grant. */
	runtime_approvals?: RuntimeDeviceApproval[];
}

/** Error response from POST /device/token while still waiting. */
interface DeviceTokenError {
	error: string;
	error_description?: string;
}

/**
 * Result of a single poll against /device/token.
 *
 * This type is the contract between the state-machine gateway (gateway.ts),
 * the blocking interactive poller (pollForToken), and the test harness. It
 * collapses HTTP details into the four lifecycle outcomes callers actually
 * need to branch on, plus a network_error bucket so callers can distinguish
 * "server said no" from "couldn't reach server."
 */
export type PollResult =
	| { status: "pending"; slowDown?: boolean }
	| { status: "authorized"; token: TokenResponse }
	| { status: "expired" }
	| { status: "denied"; error: string }
	| { status: "network_error"; error: string };

/**
 * Request a device code from the Pharaoh server (RFC 8628 §3.1).
 * Returns the device code, user code, and verification URIs.
 */
export async function requestDeviceCode(
	baseUrl: string,
	runtimeInstallations: readonly RuntimeEnrollmentIntent[] = [],
	designScope?: "design:read" | "design:draft",
): Promise<DeviceCodeResponse> {
	const res = await pharaohFetch(`${baseUrl}/device`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(
			designScope
				? { client_id: "pharaoh-design", audience: "pharaoh-design", scope: designScope }
				: runtimeInstallations.length
					? { runtime_installations: runtimeInstallations }
					: {},
		),
		redirect: "error",
	});

	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`Device code request failed (${res.status}): ${text}`);
	}

	return (await res.json()) as DeviceCodeResponse;
}

/**
 * Perform one POST to /device/token. No loop, no sleep — maps HTTP responses
 * into a PollResult discriminated union.
 *
 * Called in two shapes:
 * - pollForToken() (TTY path): loops with interval+jitter until terminal state.
 * - gateway.handleToolCall() (proxy path): called once per tool call, gated
 *   by a last_poll_at check against the server's interval.
 *
 * Note: slow_down is mapped to "pending" — the caller's pacing logic is what
 * responds to it. pollForToken bumps its local interval; gateway relies on the
 * server-specified interval it already tracks. This keeps pollOnce stateless.
 */
export async function pollOnce(baseUrl: string, deviceCode: string): Promise<PollResult> {
	const grantType = "urn:ietf:params:oauth:grant-type:device_code";

	let res: Response;
	try {
		res = await pharaohFetch(`${baseUrl}/device/token`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "X-Pharaoh-Memory-Index": "1" },
			body: JSON.stringify({ device_code: deviceCode, grant_type: grantType }),
			redirect: "error",
		});
	} catch (err) {
		return {
			status: "network_error",
			error: err instanceof Error ? err.message : String(err),
		};
	}

	if (res.ok) {
		// Negotiating servers bound the display list independently of the
		// single-use grant. Leave room for older servers sending the full list.
		// Additional eligibility pages only travel on the repeatable GET.
		try {
			const token = (await boundedJson(res, 8 * 1024 * 1024)) as TokenResponse;
			return { status: "authorized", token };
		} catch {
			return { status: "network_error", error: "Couldn't read the device sign-in response." };
		}
	}

	// 5xx is an upstream/transport issue (CDN 503, Render cold-start 502,
	// gateway 504 with an HTML error page). Treat as network_error so the
	// gateway keeps the pending cycle alive and retries on the next tool call
	// — a transient hiccup must not surface to the user as "auth denied".
	if (res.status >= 500) {
		return { status: "network_error", error: `HTTP ${res.status}` };
	}

	const body = (await res.json().catch(() => ({ error: "unknown" }))) as DeviceTokenError;

	if (body.error === "authorization_pending") {
		return { status: "pending" };
	}
	if (body.error === "slow_down") {
		return { status: "pending", slowDown: true };
	}
	if (body.error === "expired_token") {
		return { status: "expired" };
	}
	if (body.error === "access_denied") {
		return { status: "denied", error: "Authorization was denied." };
	}
	return {
		status: "denied",
		error: `Device token error: ${body.error} — ${body.error_description ?? ""}`,
	};
}

/** The device code expired before anyone approved it, so a caller can say "sign in again". */
export class DeviceCodeExpiredError extends Error {
	constructor() {
		super("Device code expired. Please try again.");
		this.name = "DeviceCodeExpiredError";
	}
}

/**
 * Poll for device authorization completion (RFC 8628 §3.5).
 * Blocks until the user authorizes, the code expires (DeviceCodeExpiredError), or an error occurs.
 * Adds 1s jitter to the server-specified interval to avoid thundering herd.
 */
export async function pollForToken(
	baseUrl: string,
	deviceCode: string,
	interval: number,
): Promise<TokenResponse> {
	let currentInterval = interval;
	while (true) {
		// Wait interval + 0–1s jitter before each poll
		const jitterMs = Math.random() * 1000;
		await sleep(currentInterval * 1000 + jitterMs);

		const result = await pollOnce(baseUrl, deviceCode);

		if (result.status === "authorized") return result.token;
		if (result.status === "expired") throw new DeviceCodeExpiredError();
		if (result.status === "denied") throw new Error(result.error);
		if (result.status === "network_error") throw new Error(result.error);

		// result.status === "pending". RFC 8628 §3.5: only bump interval on
		// slow_down (authorization_pending is the normal polling response).
		if (result.slowDown) currentInterval += 5;
	}
}

/**
 * Open a URL in the user's default browser.
 * Uses platform-specific commands; fails silently if unavailable.
 *
 * Exported for gateway.ts — the state machine fires this once per device code
 * to pre-fill the activation URL in the user's browser. Silent-on-failure is
 * critical for headless environments: a missing `open`/`xdg-open` binary must
 * not crash the proxy.
 *
 * Test / CI escape hatch: set PHARAOH_MCP_DISABLE_BROWSER=1 when spawning the
 * proxy as a child process during E2E testing. The openBrowser dependency-
 * injection path in gateway.ts is sufficient for in-process tests, but child-
 * process tests bypass module mocking — the env-var short-circuit catches
 * every spawn path (gateway, printActivationPrompt, direct index.ts calls).
 */
export function openBrowser(url: string): void {
	if (process.env.PHARAOH_MCP_DISABLE_BROWSER === "1") return;
	const windows: [string, string[]] = ["rundll32.exe", ["url.dll,FileProtocolHandler", url]];
	const linux: [string, string[]] = ["xdg-open", [url]];
	let commands: [string, string[]][] = [linux];
	if (process.platform === "darwin") commands = [["open", [url]]];
	else if (process.platform === "win32") commands = [windows];
	else if (isWsl()) commands = [["wslview", [url]], windows, linux];
	const tryNext = (): void => {
		const next = commands.shift();
		if (next) {
			execFile(next[0], next[1], (error) => {
				if (error) tryNext();
			});
		}
	};
	tryNext();
}

/** WSL uses the Windows browser even when its terminal and agent run in Linux. */
function isWsl(): boolean {
	if (process.platform !== "linux") return false;
	if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
	try {
		return /microsoft/i.test(readFileSync("/proc/sys/kernel/osrelease", "utf8"));
	} catch {
		// ALLOWED-CATCH: a missing kernel marker leaves the ordinary Linux opener in charge.
		return false;
	}
}

/** What the activation box shows from the server's device-code response. */
type ActivationDevice = Pick<
	DeviceCodeResponse,
	"user_code" | "verification_uri" | "verification_uri_complete" | "expires_in"
>;

/** Keep the browser link and the instruction in sync, even if the complete URL lacks the code. */
export function activationLink(device: ActivationDevice): { url: string; instruction: string } {
	const code = URL.parse(device.verification_uri_complete)?.searchParams.get("code");
	if (code && code === device.user_code) {
		return {
			url: device.verification_uri_complete,
			instruction: "Compare this code in your browser",
		};
	}
	return { url: device.verification_uri, instruction: "Enter this code in your browser" };
}

/**
 * The activation box's lines. It shows the link with the code already in it, since an agent
 * often relays this text to a person whose browser didn't open, and tells whoever runs the
 * command to keep it running: an agent that stops it early leaves the approval waiting for nothing.
 * @param device - The server's device-code response: code, links and `expires_in`.
 * @returns The box, one string per line, every framed line the same width.
 */
export function activationBox(device: ActivationDevice): string[] {
	const { url, instruction } = activationLink(device);
	const wait =
		device.expires_in > 0 ? ` (${Math.max(1, Math.round(device.expires_in / 60))} min)` : "";
	const content = [
		instruction,
		device.user_code,
		"",
		"If your browser didn’t open, use this link.",
		url,
		"",
		`Keep this running until sign-in is approved${wait}.`,
	];
	const W = Math.max(48, ...content.map((line) => line.length + 4));
	const pad = (s: string) => `│  ${s.padEnd(W - 2)}│`;
	return [
		"",
		`┌${"─".repeat(W)}┐`,
		pad(""),
		...content.map(pad),
		pad(""),
		`└${"─".repeat(W)}┘`,
		"",
	];
}

/**
 * Print the device activation prompt to stderr (activationBox) and open the
 * activation link in the default browser.
 * @param device - The server's device-code response.
 */
export function printActivationPrompt(
	device: ActivationDevice,
	show = (lines: string[]) => {
		process.stderr.write(lines.join("\n") + "\n");
	},
): void {
	show(activationBox(device));
	openBrowser(activationLink(device).url);
}

/** Where the privacy line points. See docs/gitbook/concepts/security.md. */
const SECURITY_URL = "pharaoh.so/docs/use-pharaoh/security";

/**
 * What Pharaoh keeps, said under the sign-in line. Opt-in diagnostics keeps short task excerpts,
 * which can hold prompt text or incidental source, so the claims print only while it is off
 * everywhere. Never throws: an unreadable preferences file links the page with no claim.
 * @param home - Home directory whose saved hook choices are read
 * @returns The indented privacy line
 */
export function privacyLine(home?: string): string {
	let claim = "What Pharaoh keeps";
	try {
		const preferences = readHookPreferences(home);
		claim = Object.values(preferences).some((choice) => choice?.diagnostics === true)
			? "Diagnostics on: shares short excerpts, which can include prompts or code"
			: "Structure only, never your code or prompts";
	} catch {
		/* A broken preferences file is reported by setup; sign-in still succeeds. */
	}
	return `  ${claim} · ${SECURITY_URL}`;
}

/**
 * Print authentication success message to stderr, with the privacy line under it.
 */
export function printAuthSuccess(
	login: string | null,
	tenant: string | null,
	repoCount: number,
): void {
	process.stderr.write(`${authIdentity(login, tenant, repoCount)}\n${privacyLine()}\n`);
}

/** Format the signed-in account and any mapped repo count for both CLI presentations. */
export function authIdentity(
	login: string | null,
	tenant: string | null,
	repoCount: number,
): string {
	const parts: string[] = ["✓ Signed in"];
	if (login) parts.push(`as ${login}`);
	// A personal account is named after its login; say it once.
	if (tenant && tenant.toLowerCase() !== login?.toLowerCase()) parts.push(`(${tenant})`);
	// None yet: the browser is still on GitHub's page for picking them.
	if (repoCount > 0) parts.push(`· ${repoCount} mapped repo${repoCount === 1 ? "" : "s"}`);
	return parts.join(" ");
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Ask the signed-in origin to end this sign-in (RFC 7009 POST /revoke, by refresh token, which a
 * client-less device-flow session accepts alone). Logout deletes the local file either way.
 * @param credentials - What logout took from disk; nothing to revoke when null
 * @param send - The transport (Pharaoh's hybrid TLS fetch); tests pass their own
 * @returns True when the server confirmed or there was nothing to revoke
 */
export async function revokeSignIn(
	credentials: Credentials | null,
	send: typeof fetch = pharaohFetch,
): Promise<boolean> {
	if (!credentials?.refresh_token) return true;
	try {
		const response = await send(`${new URL(credentials.sse_url).origin}/revoke`, {
			method: "POST",
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: credentials.refresh_token, token_type_hint: "refresh_token" }),
		});
		await response.body?.cancel();
		return response.ok;
	} catch {
		// ALLOWED-CATCH: an unreachable server leaves remote sign-out unconfirmed; logout reports it.
		return false;
	}
}
