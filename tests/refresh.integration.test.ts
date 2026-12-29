/**
 * Integration tests for refresh.ts — uses a real HTTP server to exercise the
 * device-flow refresh grant round-trip. Mocking the fetch call would only test
 * our mocks; the whole value here is catching a body-shape mismatch or a
 * header typo against a server that behaves like real Pharaoh.
 *
 * NOTE: this test does NOT exercise the REAL server's routing — the fake
 * server below accepts anything and returns whatever the test sets. A separate
 * real-Express integration test lives at tests/web/device-flow.test.ts to
 * verify the endpoint actually exists and doesn't require client_id. That
 * separation is intentional: the fake-server tests here pin client-side
 * behavior (classification, state machine); the real-Express tests pin the
 * server contract.
 *
 * Server contract we simulate:
 *   POST /device/token-refresh with JSON body { refresh_token }
 *   200 → { access_token, refresh_token, expires_in, refresh_token_expires_in }
 *   400 invalid_grant → token revoked/expired/user-not-in-org
 *   503 → transient GitHub API failure
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as pages from "../project-memory/client-settings.mjs";
import {
	beginFeedSignIn,
	commitFeedSignIn,
	feedRootForCredentials,
	readFeedSignIn,
	withdrawFeedSignIn,
} from "../runtime/feed-signin.mjs";
import { readUpdateState, writeUpdateState } from "../runtime/update-notice.mjs";
import {
	acquireCredentialsLock,
	type Credentials,
	lookupMemoryIndex,
	mappedRepoCount,
	publishAuthorizedCredentials,
	readCredentials,
	saveAuthorizedCredentials,
	takeCredentialsForLogout,
	writeCredentials,
} from "../src/credentials.js";
import { DEFAULT_SERVER, memoryDigest, tokenToCredentials } from "../src/helpers.js";
import { updateMemoryHint, watchMemoryHint } from "../src/memory-hint.js";
import { loadAndRefresh, originBoundRefresh, refreshIfNeeded } from "../src/refresh.js";
import { loadStartupSignIn, withProtectedProfile } from "../src/runtime.js";
import { getPackageVersion } from "../src/version.js";

// Keep the real filesystem, with spies at the atomic rename and release-state write.
vi.mock("node:fs", async (load) => ({ ...(await load<object>()) }));

// These tests answer for Pharaoh with a stubbed global fetch: send its transport there.
vi.mock("../runtime/pharaoh-tls.mjs", async (load) => ({
	...(await load<object>()),
	pharaohFetch: (...request: Parameters<typeof fetch>) => fetch(...request),
}));

interface TestServer {
	url: string;
	close: () => Promise<void>;
	lastRequestBody: () => string | null;
}

interface TokenReply {
	status: number;
	body: Record<string, unknown> | string;
	location?: string;
}

/** Share the actual HTTP round trip between fixed replies and the rotation fixture. */
function startTestServer(
	reply: TokenReply | ((request: string) => TokenReply),
	delayMs = 0,
): Promise<TestServer> {
	let capturedBody: string | null = null;
	return new Promise((resolve, reject) => {
		const server: Server = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => {
				body += chunk;
			});
			req.on("end", async () => {
				capturedBody = body;
				const handler = typeof reply === "function" ? reply(body) : reply;
				if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
				res.statusCode = handler.status;
				res.setHeader("Content-Type", "application/json");
				if (handler.location) res.setHeader("Location", handler.location);
				res.end(typeof handler.body === "string" ? handler.body : JSON.stringify(handler.body));
			});
		});
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address() as AddressInfo;
			resolve({
				url: `http://127.0.0.1:${addr.port}`,
				close: () => new Promise<void>((resolve) => server.close(() => resolve())),
				lastRequestBody: () => capturedBody,
			});
		});
		server.on("error", reject);
	});
}

/** Credentials fixture with an expired access token and valid refresh token. */
function expiredAccessCreds(overrides: Partial<Credentials> = {}): Credentials {
	return {
		version: 2,
		access_token: "phat_old",
		refresh_token: "phrt_old",
		expires_at: new Date(Date.now() - 3600_000).toISOString(), // 1h ago
		refresh_expires_at: new Date(Date.now() + 180 * 86_400_000).toISOString(), // 180d
		expires_in: 604_800,
		sse_url: "https://mcp.pharaoh.so/sse",
		github_login: "alice",
		tenant_name: "acme",
		repos: ["acme/repo-1"],
		...overrides,
	};
}

describe("refreshIfNeeded", () => {
	let server: TestServer;
	let dir: string;
	let credsPath: string;
	let original: Credentials;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pharaoh-refresh-"));
		credsPath = join(dir, "credentials.json");
		original = expiredAccessCreds();
		writeFileSync(credsPath, JSON.stringify(original));
	});

	afterEach(async () => {
		await server?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes new credentials on successful refresh", async () => {
		server = await startTestServer({
			status: 200,
			body: { ...grant("phat_new", "phrt_new"), token_type: "bearer" },
		});

		const outcome = await refreshIfNeeded(original, server.url, credsPath);

		expect(outcome.ok).toBe(true);
		if (!outcome.ok) throw new Error("unreachable");
		expect(outcome.creds.access_token).toBe("phat_new");
		expect(outcome.creds.refresh_token).toBe("phrt_new");
		// Identity fields carry over from the previous credentials — refresh
		// doesn't re-issue them.
		expect(outcome.creds.github_login).toBe("alice");
		expect(outcome.creds.tenant_name).toBe("acme");
		expect(outcome.creds.repos).toEqual(["acme/repo-1"]);
		// Written to disk with the new tokens
		const onDisk: Credentials = JSON.parse(readFileSync(credsPath, "utf-8"));
		expect(onDisk.access_token).toBe("phat_new");
		expect(onDisk.refresh_token).toBe("phrt_new");

		// Request body is JSON with just refresh_token — no client_id, no
		// grant_type (the endpoint IS the grant_type). This is the whole
		// reason /device/token-refresh exists vs. /token.
		const body = server.lastRequestBody();
		expect(body).not.toBeNull();
		const parsed = JSON.parse(body ?? "{}");
		expect(parsed).toEqual({ refresh_token: "phrt_old" });
	});

	// Only an explicit invalid_grant proves the token dead. Malformed 200s
	// (including truncated JSON) must remain retryable without throwing.
	it.each([
		[400, "invalid_grant", "reauth", "Invalid or expired refresh token"],
		[503, "server_error", "preserve", "Temporary failure verifying org membership"],
		[400, "invalid_request", "transient", "missing parameter"],
		[403, "unexpected status", "transient", { error: "forbidden" }],
		[200, "malformed JSON", "transient", '{"access_token": "phat_truncated"'],
		[200, "missing refresh token", "transient", { access_token: "phat_new", expires_in: 604_800 }],
	] as const)("%i %s returns action=%s", async (status, kind, action, reply) => {
		const body =
			status !== 200 && typeof reply === "string"
				? { error: kind, error_description: reply }
				: reply;
		server = await startTestServer({ status, body });
		const outcome = await refreshIfNeeded(original, server.url, credsPath);
		expect(outcome).toMatchObject({ ok: false, action });
		if (kind === "malformed JSON")
			expect(outcome).toMatchObject({ message: expect.stringMatching(/[Mm]alformed JSON/) });
		if (action === "reauth") expect(existsSync(credsPath)).toBe(false);
		else expect(readCredentials(credsPath)).toEqual(original);
	});

	it("network error (server unreachable) returns action=preserve", async () => {
		// No server started — just use a port that's almost certainly not in use.
		const unreachable = "http://127.0.0.1:1";

		const outcome = await refreshIfNeeded(original, unreachable, credsPath);

		expect(outcome).toMatchObject({ ok: false, action: "preserve" });
		expect(readCredentials(credsPath)).toEqual(original);
	});

	it("short-circuits to reauth when refresh token itself is expired", async () => {
		// Server should NEVER be hit in this path — if it is, the test fails
		// because the server response is 200 with a valid refresh.
		server = await startTestServer({
			status: 200,
			body: grant("phat_should_not_happen", "phrt_should_not_happen"),
		});

		const deadCreds = expiredAccessCreds({
			refresh_expires_at: new Date(Date.now() - 1000).toISOString(),
		});
		writeFileSync(credsPath, JSON.stringify(deadCreds));

		const outcome = await refreshIfNeeded(deadCreds, server.url, credsPath);

		expect(outcome).toMatchObject({ ok: false, action: "reauth" });
		// Server was not hit — request body is null because the fetch never happened
		expect(server.lastRequestBody()).toBeNull();
	});

	it("writeCredentials failure returns action=preserve (Fix 2.3)", async () => {
		// Disk errors (EACCES, ENOSPC, EROFS) during credential persistence
		// are real environmental failures — the server already rotated the
		// token, and we need to keep the old creds intact so the user can
		// retry within the 60s grace window.
		server = await startTestServer({
			status: 200,
			body: grant("phat_new", "phrt_new"),
		});

		// Force the final rename to fail after the server has rotated the token:
		// the target is a directory, so the lock and temp file (siblings) can be
		// created but nothing can replace the target.
		const directoryTarget = join(dir, "is-a-directory");
		mkdirSync(directoryTarget);

		const outcome = await refreshIfNeeded(original, server.url, directoryTarget);

		expect(outcome.ok).toBe(false);
		if (outcome.ok) throw new Error("unreachable");
		expect(outcome.action).toBe("preserve");
		expect(outcome.message).toMatch(/Could not persist/);
		// No temp file or lock left behind next to the target.
		expect(readdirSync(dir).sort()).toEqual(["credentials.json", "is-a-directory"]);
		// Old creds on disk untouched — user can retry when disk issue resolves
		expect(readCredentials(credsPath)).toEqual(original);
	});

	it("an unwritable credentials directory fails before contacting the server", async () => {
		// The lock lives next to the credentials file, so a directory we can't
		// write to stops the refresh before the server rotates anything.
		server = await startTestServer({ status: 200, body: {} });
		const insideAFile = join(credsPath, "cannot-create-subpath.json");

		const outcome = await refreshIfNeeded(original, server.url, insideAFile);

		expect(outcome.ok ? "ok" : outcome.action).toBe("transient");
		expect(server.lastRequestBody()).toBeNull();
		expect(readCredentials(credsPath)).toEqual(original);
	});
});

describe("loadAndRefresh", () => {
	let server: TestServer;
	let dir: string;
	let credsPath: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pharaoh-load-"));
		credsPath = join(dir, "credentials.json");
	});

	afterEach(async () => {
		await server?.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("returns null when no credentials file exists", async () => {
		// No server started — if the code tries to fetch, it'll fail obviously.
		const outcome = await loadAndRefresh("http://127.0.0.1:1", credsPath);
		expect(outcome).toBeNull();
	});

	it("returns creds without refreshing when access token is still fresh", async () => {
		// Start a server that would fail the test if hit
		server = await startTestServer({
			status: 500,
			body: { error: "should_not_be_called" },
		});

		const fresh = expiredAccessCreds({
			access_token: "phat_fresh",
			refresh_token: "phrt_fresh",
			expires_at: new Date(Date.now() + 3600_000).toISOString(),
			expires_in: 3600,
			repos: [],
		});
		writeFileSync(credsPath, JSON.stringify(fresh));

		const outcome = await loadAndRefresh(server.url, credsPath);

		expect(outcome).not.toBeNull();
		if (outcome === null || !outcome.ok) throw new Error("unreachable");
		expect(outcome.creds.access_token).toBe("phat_fresh");
		// Server never received a request — access token wasn't expired
		expect(server.lastRequestBody()).toBeNull();
	});

	it("refreshes when access is expired but refresh is valid", async () => {
		server = await startTestServer({
			status: 200,
			body: grant("phat_renewed", "phrt_renewed"),
		});

		const expired = expiredAccessCreds();
		writeFileSync(credsPath, JSON.stringify(expired));

		const outcome = await loadAndRefresh(server.url, credsPath);

		expect(outcome).not.toBeNull();
		if (outcome === null || !outcome.ok) throw new Error("unreachable");
		expect(outcome.creds.access_token).toBe("phat_renewed");
		// Server received the refresh request (JSON body, not form-encoded)
		const body = JSON.parse(server.lastRequestBody() ?? "{}");
		expect(body).toEqual({ refresh_token: "phrt_old" });
	});

	it("keeps origin-bound credentials away from other servers and redirect targets", async () => {
		const destination = await startTestServer({ status: 500, body: {} });
		try {
			server = await startTestServer({ status: 307, body: {}, location: destination.url });
			const refresh = originBoundRefresh(server.url, credsPath);
			writeFileSync(credsPath, JSON.stringify(expiredAccessCreds()));
			expect(await refresh.load()).toMatchObject({ ok: false, action: "transient" });
			expect(server.lastRequestBody()).toBeNull();

			writeFileSync(
				credsPath,
				JSON.stringify(expiredAccessCreds({ sse_url: `${server.url}/sse` })),
			);
			expect(await refresh.load()).toMatchObject({ ok: false, action: "preserve" });
			expect(server.lastRequestBody()).toBe('{"refresh_token":"phrt_old"}');
			expect(destination.lastRequestBody()).toBeNull();
			expect(readCredentials(credsPath)?.refresh_token).toBe("phrt_old");
		} finally {
			await destination.close();
		}
	});
});

// ── Several proxies sharing one credentials file ─────────────────────────
//
// Every proxy on a machine shares ~/.pharaoh/credentials.json and one OAuth
// session. This fake server follows the real session rules
// (src/auth/token-store.ts refreshSession): one access token per session, a
// refresh with the current refresh token rotates it (the old one stays valid
// 60s as `previous`), a refresh with `previous` replaces the access token but
// hands back the same soon-dead refresh token, anything else is invalid_grant.
//
// Breaks when: concurrent refreshes stop queueing on the credentials lock, a
// proxy refreshes instead of adopting credentials another proxy already wrote,
// or a rejected refresh deletes a credentials file someone else rewrote.

const GRACE_MS = 60_000;

interface RotatingServer extends TestServer {
	refreshCalls: () => number;
	/** Called with each refresh request before the server answers. */
	onRequest: (fn: () => void) => void;
}

/** Fake /device/token-refresh with the real rotation and grace rules. */
async function startRotatingServer(initial = 0): Promise<RotatingServer> {
	let n = initial;
	let currentRefresh = `phrt_${n}`;
	let previous: string | null = null;
	let previousExpires = 0;
	let calls = 0;
	let hook: () => void = () => {};
	// The 30ms response delay widens the window in which refreshes overlap.
	const server = await startTestServer((body) => {
		calls++;
		hook();
		const { refresh_token } = JSON.parse(body) as { refresh_token: string };
		if (refresh_token === currentRefresh) {
			previous = currentRefresh;
			previousExpires = Date.now() + GRACE_MS;
			currentRefresh = `phrt_${++n}`;
			return { status: 200, body: grant(`phat_${n}`, currentRefresh) };
		}
		if (refresh_token === previous && Date.now() < previousExpires)
			return { status: 200, body: grant(`phat_${++n}`, refresh_token) };
		return {
			status: 400,
			body: { error: "invalid_grant", error_description: "Invalid refresh token" },
		};
	}, 30);
	return {
		...server,
		refreshCalls: () => calls,
		onRequest: (fn) => {
			hook = fn;
		},
	};
}

function grant(access: string, refresh: string) {
	return {
		access_token: access,
		refresh_token: refresh,
		expires_in: 604_800,
		refresh_token_expires_in: 365 * 86_400,
	};
}

function creds(access: string, refresh: string, accessExpired: boolean): Credentials {
	return expiredAccessCreds({
		access_token: access,
		refresh_token: refresh,
		expires_at: new Date(Date.now() + (accessExpired ? -3_600_000 : 6 * 86_400_000)).toISOString(),
		refresh_expires_at: new Date(Date.now() + 300 * 86_400_000).toISOString(),
		repos: ["acme/repo"],
	});
}

describe("refreshIfNeeded with several proxies sharing one credentials file", () => {
	let dir: string;
	let path: string;
	let server: RotatingServer | null = null;
	const seedStale = () => writeCredentials(creds("phat_0", "phrt_0", true), path);

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pharaoh-refresh-race-"));
		path = join(dir, "credentials.json");
	});

	afterEach(async () => {
		await server?.close();
		server = null;
		rmSync(dir, { recursive: true, force: true });
	});

	it("eight proxies refreshing at once send one refresh and all end on its tokens", async () => {
		const tokenServer = await startRotatingServer();
		server = tokenServer;
		const stale = seedStale();

		const outcomes = await Promise.all(
			Array.from({ length: 8 }, () => refreshIfNeeded(stale, tokenServer.url, path)),
		);

		expect(tokenServer.refreshCalls()).toBe(1);
		expect(outcomes.map((o) => (o.ok ? o.creds.access_token : o.action))).toEqual(
			Array(8).fill("phat_1"),
		);
		expect(readCredentials(path)?.refresh_token).toBe("phrt_1");
	});

	it("a proxy whose token was rejected adopts the newer credentials on disk", async () => {
		server = await startRotatingServer(1);
		writeCredentials(creds("phat_1", "phrt_1", false), path);

		const outcome = await refreshIfNeeded(creds("phat_0", "phrt_0", false), server.url, path);

		expect(outcome.ok && outcome.creds.access_token).toBe("phat_1");
		expect(server.refreshCalls()).toBe(0);
	});

	it("a rejected refresh deletes the file when it still holds the rejected token", async () => {
		server = await startRotatingServer(9);
		const dead = seedStale();

		const outcome = await refreshIfNeeded(dead, server.url, path);

		expect(outcome.ok ? "ok" : outcome.action).toBe("reauth");
		expect(existsSync(path)).toBe(false);
	});

	it("logout takes the refresh lock and stale refreshes cannot restore deleted credentials", async () => {
		server = await startRotatingServer();
		const stale = seedStale();
		let logout: ReturnType<typeof takeCredentialsForLogout> | undefined;
		server.onRequest(() => {
			logout = takeCredentialsForLogout(path);
		});
		expect((await refreshIfNeeded(stale, server.url, path)).ok).toBe(true);
		expect(await logout).toMatchObject({
			credentials: { access_token: "phat_1" },
			stored: true,
		});
		expect(existsSync(path)).toBe(false);
		const restarted = await refreshIfNeeded(stale, server.url, path);
		expect(restarted.ok ? "ok" : restarted.action).toBe("reauth");
		expect(server.refreshCalls()).toBe(1);
		expect(existsSync(path)).toBe(false);
	});

	it("a rejected refresh keeps a file that was rewritten while it was in flight", async () => {
		server = await startRotatingServer(9);
		const dead = seedStale();
		// Someone signs in from a terminal while this refresh is on the wire.
		server.onRequest(() => writeCredentials(creds("phat_new", "phrt_new", false), path));

		const outcome = await refreshIfNeeded(dead, server.url, path);

		expect(outcome.ok && outcome.creds.access_token).toBe("phat_new");
		expect(readCredentials(path)?.access_token).toBe("phat_new");
	});

	it("waits for another proxy's refresh and uses what it wrote", async () => {
		server = await startRotatingServer();
		const stale = seedStale();
		const lockPath = `${path}.lock`;
		writeFileSync(lockPath, "other-process", { mode: 0o600 });
		setTimeout(() => {
			writeCredentials(creds("phat_other", "phrt_other", false), path);
			rmSync(lockPath);
		}, 200);

		const outcome = await refreshIfNeeded(stale, server.url, path);

		expect(outcome.ok && outcome.creds.access_token).toBe("phat_other");
		expect(server.refreshCalls()).toBe(0);
	});

	it("breaks a lock left behind by a crashed proxy and removes its own lock", async () => {
		server = await startRotatingServer();
		const stale = seedStale();
		const lockPath = `${path}.lock`;
		writeFileSync(lockPath, "crashed-process", { mode: 0o600 });
		const minuteAgo = new Date(Date.now() - 60_000);
		utimesSync(lockPath, minuteAgo, minuteAgo);

		const outcome = await refreshIfNeeded(stale, server.url, path);

		expect(outcome.ok && outcome.creds.access_token).toBe("phat_1");
		expect(existsSync(lockPath)).toBe(false);
	});

	it("releasing a displaced credential lock leaves the new holder in place", async () => {
		const release = await acquireCredentialsLock(path);
		const lock = `${path}.lock`;
		expect(statSync(lock).mode & 0o777).toBe(0o600);
		writeFileSync(lock, "another-holder");
		release();
		expect(readFileSync(lock, "utf8")).toBe("another-holder");
	});

	// Breaks when the refresh request has no deadline: a hung request holds the
	// lock until other proxies judge it stale and refresh the same token again.
	it("gives up on a refresh request that never answers and releases the lock", async () => {
		const hung = createServer(() => {});
		await new Promise<void>((r) => hung.listen(0, "127.0.0.1", () => r()));
		const url = `http://127.0.0.1:${(hung.address() as AddressInfo).port}`;
		const stale = seedStale();

		const outcome = await refreshIfNeeded(stale, url, path, 200);
		hung.closeAllConnections();
		hung.close();

		expect(outcome.ok).toBe(false);
		expect(!outcome.ok && outcome.action).toBe("preserve");
		expect(readCredentials(path)?.refresh_token).toBe("phrt_0");
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	it("writes credentials atomically: one 0600 file, no temp files left", async () => {
		writeCredentials(creds("phat_0", "phrt_0", false), path);
		writeCredentials(creds("phat_1", "phrt_1", false), path);

		expect(readdirSync(dir)).toEqual(["credentials.json"]);
		expect(statSync(path).mode & 0o777).toBe(0o600);
	});
});

/** Breaks when: the hint check can touch tokens, lose a sign-in, repeat per proxy, or keep a removed repo. */
describe("updateMemoryHint", () => {
	let dir: string;
	let path: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pharaoh-memory-hint-"));
		path = join(dir, "credentials.json");
		writeCredentials(creds("phat_0", "phrt_0", false), path);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true, force: true });
	});
	const answer = (body: Record<string, unknown>) => async () => Response.json(body);
	const [a, b, c] = ["made-up/a", "made-up/b", "made-up/c"].map((repo) => ({
		repo,
		revision: null,
	}));
	const seedHint = (fields: Partial<Credentials>) =>
		writeCredentials(
			{ ...creds("fake", "fake-renew", false), project_memory: [a, b], ...fields },
			path,
		);
	const oversizedHint = (digit: string) =>
		Array.from({ length: 1100 }, (_, i) => ({ repo: `made-up/${i}`, revision: digit.repeat(40) }));
	const checkReply = (body: Record<string, unknown>) => {
		vi.stubGlobal("fetch", answer(body));
		return updateMemoryHint(DEFAULT_SERVER, { path, force: true });
	};
	const complete = (project_memory: Credentials["project_memory"]) =>
		checkReply({ project_memory_checked: true, project_memory });
	const capture = (saved: Credentials | null) =>
		saved && Object.hasOwn(saved, "project_memory_capture_session")
			? saved.project_memory_capture_session
			: saved?.project_memory_session;

	const page = (rows: (typeof a)[], prefix = 0, offset = prefix, size = 200) => {
		const entries = rows.slice(offset, offset + size);
		const end = offset + entries.length;
		const digest = memoryDigest(rows);
		const next = end < rows.length ? String(end) : null;
		return {
			project_memory_checked: true,
			project_memory: rows.slice(0, prefix),
			project_memory_index: { version: 1, total: rows.length, digest, entries, offset, next },
		};
	};
	it.each([false, true])("both clients adopt one upgrade check (%#)", async (positive) => {
		const start = seedHint({
			project_memory: positive ? [a] : [],
			project_memory_checked_at: new Date().toISOString(),
		});
		writeUpdateState({ release_checked_at: new Date().toISOString() }, dir);
		writeFileSync(path + ".memory-check", String(Date.now() + 80));
		const fetcher = vi.fn(answer(page([a, b], 1)));
		vi.stubGlobal("fetch", fetcher);
		const observed = [vi.fn(), vi.fn()];
		for (const publish of observed)
			onTestFinished(watchMemoryHint(DEFAULT_SERVER, publish, start, path));
		await vi.waitFor(() => {
			for (const publish of observed)
				expect(publish.mock.lastCall?.[0]?.project_memory_index).toBeDefined();
		});
		expect(fetcher).toHaveBeenCalledOnce();
		const current = readCredentials(path);
		assert(current);
		expect(lookupMemoryIndex(path, current, b.repo)).toEqual(b);
		await saveAuthorizedCredentials({ ...start, access_token: "other" }, path);
		await new Promise((resolve) => setTimeout(resolve, 100));
		for (const publish of observed) expect(publish).toHaveBeenCalledTimes(1);
	});
	it.each([851, 4001, 4205])("resumes %i repos after batch or minute limits", async (count) => {
		const rows = Array.from({ length: count }, (_, i) => ({ ...a, repo: `fixture/r${i}` }));
		const requests: number[] = [];
		const limited = count !== 851;
		vi.stubGlobal("fetch", async (_: string, init: RequestInit) => {
			const headers = new Headers(init.headers);
			expect(headers.get("X-Pharaoh-Memory-Index")).toBe("1");
			const offset = Number(headers.get("X-Pharaoh-Memory-Cursor"));
			requests.push(offset);
			if (limited && requests.length === 21)
				return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
			return Response.json(page(rows, 0, offset, limited ? 200 : 70));
		});
		const partial = vi.fn();
		const first = await updateMemoryHint(DEFAULT_SERVER, { path, onPartial: partial });
		expect(requests).toHaveLength(12);
		expect(lookupMemoryIndex(path, partial.mock.calls[0][0], rows[0].repo)).toEqual(rows[0]);
		assert(first);
		expect(lookupMemoryIndex(path, first, rows[count - 1].repo)).toBeFalsy();
		const check = () => updateMemoryHint(DEFAULT_SERVER, { path, force: true });
		if (limited) {
			expect((await check())?.project_memory_index?.count).toBe(4000);
			const delay = Number(readFileSync(`${path}.memory-check`, "utf8")) - Date.now();
			expect(delay).toBeGreaterThan(55000);
			expect(delay).toBeLessThanOrEqual(61000);
		}
		const last = await check();
		if (limited) expect(requests.slice(20, 22)).toEqual([4000, 4000]);
		else expect(requests.slice(12)).toEqual([840]);
		assert(last);
		expect(last.project_memory_checked_at).toBeTruthy();
		expect(last.project_memory_index?.count).toBe(count);
		for (const i of [0, count - 2, count - 1])
			expect(lookupMemoryIndex(path, last, rows[i].repo)).toEqual(rows[i]);
	});
	it("publishes only verified additions and discards a changed continuation", async () => {
		seedHint({ project_memory: [a], project_memory_session: randomUUID() });
		const partial = vi.fn();
		const firstPage = answer(page([b, a], 0, 0, 1));
		vi.stubGlobal("fetch", vi.fn(answer(page([c]))).mockImplementationOnce(firstPage));
		const last = await updateMemoryHint(DEFAULT_SERVER, { path, onPartial: partial });
		const first = partial.mock.calls[0][0];
		expect(lookupMemoryIndex(path, first, b.repo)).toEqual(b);
		expect(lookupMemoryIndex(path, first, a.repo)).toBeUndefined();
		const pending = { ...first, project_memory_index: first.project_memory_pending };
		expect(lookupMemoryIndex(path, pending, a.repo)).toEqual(a);
		assert(last);
		expect(capture(last)).not.toBe(capture(first));
		expect(lookupMemoryIndex(path, last, c.repo)).toEqual(c);
		for (const row of [a, b]) expect(lookupMemoryIndex(path, last, row.repo)).toBeUndefined();
	});
	it.each([true, false])("repairs after renewal (watch %s)", async (available) => {
		const start = creds("old", "old-renew", false);
		await saveAuthorizedCredentials(start, path);
		const request = vi.fn(answer(page([a, b])));
		vi.stubGlobal("fetch", request);
		const initial = await updateMemoryHint(DEFAULT_SERVER, { path });
		assert(initial?.project_memory_index);
		const publish = vi.fn();
		const watch = vi.spyOn(fs, "watch");
		if (!available)
			watch.mockImplementationOnce(() => {
				throw new Error("No watch available");
			});
		onTestFinished(watchMemoryHint(DEFAULT_SERVER, publish, initial, path));
		watch.mockRestore();
		const { generation, root } = initial.project_memory_index;
		const renewed = writeCredentials({ ...initial, access_token: "renewed" }, path);
		rmSync(join(path + ".memory-index", generation, root));
		expect(lookupMemoryIndex(path, renewed, b.repo)).toBeUndefined();
		await vi.waitFor(() => {
			const saved = publish.mock.lastCall?.[0];
			assert(saved?.project_memory_index);
			expect(saved.project_memory_index.generation).not.toBe(generation);
			expect(lookupMemoryIndex(path, saved, b.repo)).toEqual(b);
		});
		expect(request).toHaveBeenCalledTimes(2);
		const empty = await checkReply(page([]));
		expect(empty?.project_memory_catalog?.total).toBe(0);
		expect(empty?.project_memory_index).toBeUndefined();
		expect(empty?.project_memory_session).toBeUndefined();
	});
	it("keeps the reason for an empty list, and asks once for one an older version left out", async () => {
		const off = { ...page([]), project_memory_off: true };
		const saved: unknown[] = [];
		for (const body of [off, page([]), off, page([a])])
			saved.push((await checkReply(body))?.project_memory_off);
		expect(saved).toEqual([true, false, true, undefined]);
		const url = DEFAULT_SERVER + "/sse";
		const token = { ...grant("fake", "renew"), ...off, token_type: "Bearer", sse_url: url };
		expect(tokenToCredentials(token, url, DEFAULT_SERVER).project_memory_off).toBe(true);
		const unsaid = { project_memory: undefined, project_memory_off: undefined };
		const older = seedHint({ ...(await checkReply(off)), ...unsaid });
		const fetcher = vi.fn(answer(off));
		vi.stubGlobal("fetch", fetcher);
		for (let i = 0; i < 2; i++) await updateMemoryHint(DEFAULT_SERVER, { path, expected: older });
		expect(fetcher).toHaveBeenCalledOnce();
		expect(readCredentials(path)?.project_memory_off).toBe(true);
	});
	it("does not publish after losing its lock just before rename", async () => {
		const replacement = creds("replacement", "new", false);
		const write = fs.writeFileSync;
		const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) => {
			write(file, data, opts);
			if (String(file).startsWith(path + ".") && String(file).endsWith(".tmp")) {
				write(path + ".lock", "replacement");
				write(path, JSON.stringify(replacement));
			}
		});
		onTestFinished(() => {
			spy.mockRestore();
		});
		vi.stubGlobal("fetch", answer(page([a, b])));
		expect(await updateMemoryHint(DEFAULT_SERVER, { path })).toBeNull();
		expect(readCredentials(path)).toEqual(replacement);
		expect(readFileSync(path + ".lock", "utf8")).toBe("replacement");
	});
	it("rejects duplicate, malformed and incomplete pages without retaining stale overflow", async () => {
		const valid = page([a, b], 1);
		const forgeries = [
			{ entries: [a] },
			{ entries: [{ ...b, revision: "bad" }] },
			{ offset: 3 },
			{ next: "stuck" },
			{ digest: "a".repeat(64) },
		];
		for (const fields of forgeries) {
			const old = await checkReply(valid);
			assert(old?.project_memory_index);
			const project_memory_index = { ...valid.project_memory_index, ...fields };
			const next = await checkReply({ ...valid, project_memory_index });
			expect(next?.project_memory).toEqual([a]);
			expect(next?.project_memory_index).toBeUndefined();
			expect(capture(next)).not.toBe(capture(old));
		}
	});
	it("preserves the last inline row when larger tokens displace it", async () => {
		const rows = Array.from({ length: 200 }, (_, i) => ({ ...a, repo: `made-up/r${i}` }));
		vi.stubGlobal("fetch", answer(page(rows, rows.length)));
		const before = await updateMemoryHint(DEFAULT_SERVER, { path });
		assert(before && !before.project_memory_index);
		vi.stubGlobal("fetch", answer(grant("t".repeat(60000), "renew")));
		expect((await refreshIfNeeded(before, DEFAULT_SERVER, path)).ok).toBe(true);
		const after = readCredentials(path);
		assert(after);
		expect(after.project_memory?.length).toBeLessThan(rows.length);
		expect(lookupMemoryIndex(path, after, rows[199].repo)).toEqual(rows[199]);
		expect(capture(after)).toBe(capture(before));
	});
	it("keeps a compact zero-prefix index at exactly 65536 bytes and retires it if renewal cannot fit", async () => {
		vi.stubGlobal("fetch", answer(page([a, b])));
		const initial = await updateMemoryHint(DEFAULT_SERVER, { path });
		assert(initial);
		const compact = { ...initial, repos: [], access_token: "" };
		compact.access_token = "t".repeat(65536 - Buffer.byteLength(JSON.stringify(compact)));
		const full = writeCredentials(compact, path);
		expect(statSync(path).size).toBe(65536);
		expect(lookupMemoryIndex(path, full, b.repo)).toEqual(b);
		const access = compact.access_token + "new".repeat(32);
		vi.stubGlobal("fetch", answer(grant(access, "renew")));
		const renewed = await refreshIfNeeded(full, DEFAULT_SERVER, path);
		expect(renewed.ok).toBe(true);
		const stored = readCredentials(path);
		expect(stored?.access_token === access).toBe(true);
		expect(stored?.project_memory_index).toBeUndefined();
		expect(stored?.project_memory_session).toBeUndefined();
		expect(statSync(path).size).toBeLessThanOrEqual(65536);
	});
	it.each([100001, 200002])("retains a negotiated display total of %s", async (repo_count) => {
		const url = DEFAULT_SERVER + "/sse";
		const repos = [a.repo, b.repo];
		const token = { ...grant("fake", "renew"), token_type: "Bearer", sse_url: url };
		const data = { ...token, repos, repo_count };
		await saveAuthorizedCredentials(tokenToCredentials(data, url, DEFAULT_SERVER), path);
		expect(readCredentials(path)).toMatchObject({ repos, repo_count });
	});
	it("cancels oversized chunked optional data without losing the new grant", async () => {
		const grant = creds("new", "new-renew", false);
		const fresh = await publishAuthorizedCredentials(grant, path);
		expect(grant).not.toHaveProperty("native_feed_generation");
		expect(fresh.native_feed_generation).toBeTruthy();
		const cancel = vi.fn();
		const stream = new ReadableStream({
			start(c) {
				for (let i = 0; i < 6; i++) c.enqueue(new Uint8Array(32768));
			},
			cancel,
		});
		vi.stubGlobal("fetch", async () => new Response(stream));
		await updateMemoryHint(DEFAULT_SERVER, { path });
		expect(cancel).toHaveBeenCalledOnce();
		expect(readCredentials(path)).toEqual(fresh);
		expect((await checkReply(page([a, b], 1)))?.project_memory_index).toBeDefined();
	});

	it.each([
		"fresh",
		"upgraded",
	])("keeps %s capture through reorder, remap and proven additions only", async (kind) => {
		const oldSession = randomUUID();
		if (kind === "upgraded") seedHint({ project_memory_session: oldSession });
		const initial = await complete([a, b]);
		const proof = capture(initial);
		expect(proof).toBeDefined();
		if (kind === "upgraded") expect(proof).toBe(oldSession);
		const reordered = await complete([b, a]);
		expect(reordered?.project_memory_session).not.toBe(initial?.project_memory_session);
		expect(capture(reordered)).toBe(proof);
		const mapped = await complete([{ ...b, revision: "a".repeat(40) }, a, c]);
		expect(mapped?.project_memory_session).not.toBe(reordered?.project_memory_session);
		expect(capture(mapped)).toBe(proof);
		expect(readCredentials(path)).toEqual(mapped);
		const removed = await complete([a, c]);
		expect(capture(removed)).not.toBe(proof);
		expect(removed?.project_memory_undo_session).toBe(proof);
		expect(capture(await complete([a, b, c]))).toBe(capture(removed));
		const duplicate = await complete([a, b, c, { ...b, repo: "MADE-UP/B" }]);
		expect(capture(duplicate)).not.toBe(capture(removed));
		const empty = await complete([]);
		expect(empty?.project_memory_session).toBeUndefined();
		expect(empty?.project_memory_capture_session).toBeUndefined();
		expect(empty?.project_memory_undo_session).toBe(proof);
		expect(capture(await complete([a, b]))).not.toBe(proof);
	});

	it.each([
		[true, b.repo],
		[false, b.repo],
		[false, b.repo.toUpperCase()],
	] as const)("retires proof for a malformed incoming duplicate (complete %s, repo %s)", async (checked, repo) => {
		const initial = await complete([a, b]);
		const project_memory = [a, b, { repo, revision: "broken" }];
		const saved = await checkReply({ project_memory, project_memory_checked: checked });
		expect(saved?.project_memory).toEqual([a, b]);
		expect(capture(saved)).not.toBe(capture(initial));
		expect(capture(await complete([a, b]))).toBe(capture(saved));
	});

	it("keeps an existing sign-in identity when the entire memory hint is cleared", async () => {
		for (const identity of [
			{ native_feed_generation: randomUUID() },
			{ runtime_session: randomUUID() },
		]) {
			seedHint({ ...identity, project_memory_session: randomUUID() });
			const cleared = await complete([]);
			expect(cleared).toMatchObject(identity);
			expect(cleared?.project_memory_undo_session).toBeUndefined();
		}
	});

	it("does not hide an invalid-only partial check or discard the previous repo list", async () => {
		const prior = seedHint({
			project_memory_status: "unavailable",
			project_memory_session: randomUUID(),
		});
		const next = await checkReply({ project_memory: [{ ...b, revision: "broken" }] });
		expect(next).toMatchObject({ project_memory: [a, b], project_memory_status: "unavailable" });
		expect(capture(next)).not.toBe(capture(prior));
		expect(next?.project_memory_undo_session).toBe(capture(prior));
	});

	it("does not revive stale proof by repairing only one malformed binding", async () => {
		const old = randomUUID();
		for (const fields of [
			{ project_memory_session: "broken", project_memory_capture_session: old },
			{ project_memory_session: old, project_memory_capture_session: "broken" },
			{ project_memory_session: old, project_memory: [a, { ...b, revision: "broken" }] },
		]) {
			seedHint(fields);
			const repaired = await complete([b, a]);
			expect(capture(repaired)).toBeDefined();
			expect(capture(repaired)).not.toBe(old);
			expect(capture(repaired)).not.toBe("broken");
		}
	});

	it("counts the new binding bytes before retaining proof at the upgrade size limit", async () => {
		// Dropping one long repository makes room for both capture and undo bindings.
		const entries = [a, b, c].map(({ repo }) => ({
			repo: `${repo}-${"x".repeat(86)}`,
			revision: "a".repeat(40),
		}));
		const original = {
			...creds("fake", "fake-renew", false),
			project_memory: entries,
			project_memory_session: randomUUID(),
			project_memory_checked_at: new Date(0).toISOString(),
			repos: [],
			repo_count: 3,
			tenant_name: "",
		};
		original.tenant_name = "x".repeat(65_536 - Buffer.byteLength(JSON.stringify(original)));
		writeCredentials(original, path);
		expect(statSync(path).size).toBe(65_536);
		const trimmed = await complete(entries.toReversed());
		expect(trimmed).toEqual(readCredentials(path));
		expect(trimmed?.project_memory).toEqual(entries.toReversed().slice(0, 2));
		expect(capture(trimmed)).not.toBe(original.project_memory_session);
		expect(trimmed?.project_memory_undo_session).toBe(original.project_memory_session);
	});

	it.each([
		true,
		false,
	])("rejects a late answer (complete %s) after replacement, renewal or a newer completed check", async (checked) => {
		for (const change of [
			{ native_feed_generation: randomUUID() },
			{ runtime_session: randomUUID() },
			{ project_memory_session: randomUUID() },
			{ project_memory_capture_session: randomUUID() },
			{ project_memory_undo_session: randomUUID() },
			{ project_memory_signed_in_at: Date.now() },
			{ access_token: "different" },
			{ refresh_token: "different" },
			{ project_memory_checked_at: new Date(Date.now() + 60_000).toISOString() },
		]) {
			const original = seedHint({ project_memory: [a], project_memory_session: randomUUID() });
			const replacement = { ...original, ...change };
			vi.stubGlobal("fetch", async () => {
				writeCredentials(replacement, path);
				return Response.json({ project_memory: [a, b], project_memory_checked: checked });
			});
			expect(await updateMemoryHint(DEFAULT_SERVER, { path, force: true })).toBeNull();
			expect(readCredentials(path)).toEqual(replacement);
		}
	});

	it("returns persisted partials, preserving capture until trimming drops a previously retained repo", async () => {
		const initial = await complete([a, b]);
		const large = oversizedHint("c");
		const partial = vi.fn();
		let observed: Credentials | null = null;
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockImplementationOnce(answer({ project_memory: large, project_memory_retry_after_ms: 1 }))
				.mockImplementationOnce(async () => {
					observed = readCredentials(path);
					return Response.json({ project_memory: [...large, a, b], project_memory_checked: true });
				}),
		);
		const trimmed = await updateMemoryHint(DEFAULT_SERVER, {
			path,
			force: true,
			onPartial: partial,
		});
		const interim = partial.mock.calls[0][0];
		expect(interim).toEqual(observed);
		expect(interim.project_memory.length).toBeLessThan(large.length);
		expect(capture(interim)).toBe(capture(initial));
		expect(trimmed).toEqual(readCredentials(path));
		expect(trimmed?.project_memory).not.toContainEqual(a);
		expect(capture(trimmed)).not.toBe(capture(interim));
		expect(capture(await complete([a, b]))).not.toBe(capture(initial));
	});

	it("installs the retained hint and fresh binding when sign-in exceeds the file limit", async () => {
		const session = randomUUID();
		const fresh = {
			...creds("fake", "fake-renew", false),
			project_memory_session: session,
			project_memory: oversizedHint("c"),
			runtime_session: randomUUID(),
		};
		await saveAuthorizedCredentials(fresh, path);
		const saved = readCredentials(path);
		expect(fresh.project_memory.length).toBeLessThan(1100);
		expect(fresh.project_memory).toEqual(saved?.project_memory);
		expect(capture(saved)).toBe(session);
		expect(saved?.runtime_session).toBe(fresh.runtime_session);
	});

	it("rotates both sessions if token renewal displaces a retained repo", async () => {
		const old = await complete(oversizedHint("b"));
		const previous = readCredentials(path);
		if (!previous) throw new Error("Missing fixture");
		vi.stubGlobal(
			"fetch",
			answer({
				access_token: "a".repeat(800),
				refresh_token: "fake-replacement",
				expires_in: 3600,
				refresh_token_expires_in: 86400,
			}),
		);
		const renewed = await refreshIfNeeded(previous, DEFAULT_SERVER, path);
		const stored = readCredentials(path);
		expect(renewed.ok && renewed.creds).toEqual(stored);
		expect(stored?.project_memory?.length).toBeLessThan(previous.project_memory?.length ?? 0);
		expect(stored?.project_memory_session).not.toBe(old?.project_memory_session);
		expect(capture(stored)).not.toBe(capture(old));
		expect(statSync(path).size).toBeLessThanOrEqual(65_536);
	});

	it("three proxies starting at once ask once, keep every token, and a later check clears a removed repo", async () => {
		const fetch = vi.fn(
			answer({
				project_memory: [{ repo: "acme/repo", revision: null }],
				project_memory_checked: true,
			}),
		);
		vi.stubGlobal("fetch", fetch);
		await Promise.all([1, 2, 3].map(() => updateMemoryHint(DEFAULT_SERVER, { path })));
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0]).toEqual([
			`https://mcp.pharaoh.so/device/project-memory?proxy=${getPackageVersion()}`,
			expect.objectContaining({
				headers: { Authorization: "Bearer phat_0", "X-Pharaoh-Memory-Index": "1" },
			}),
		]);
		const stored = readCredentials(path);
		expect([stored?.access_token, stored?.refresh_token, stored?.project_memory]).toEqual([
			"phat_0",
			"phrt_0",
			[{ repo: "acme/repo", revision: null }],
		]);
		// A check of many repos finishes over calls the server paces.
		const paced = vi
			.fn()
			.mockImplementationOnce(
				answer({ project_memory_status: "unavailable", project_memory_retry_after_ms: 1 }),
			)
			.mockImplementationOnce(answer({ project_memory_checked: true }));
		vi.stubGlobal("fetch", paced);
		await updateMemoryHint(DEFAULT_SERVER, { path, force: true });
		expect(paced).toHaveBeenCalledTimes(2);
		const cleared = readCredentials(path);
		expect([
			cleared?.project_memory,
			cleared?.project_memory_session,
			cleared?.access_token,
		]).toEqual([undefined, undefined, "phat_0"]);
	});

	/** Breaks when: the session-start notice loses npm's latest, the release is asked for more than once a day, or a failed fetch spends the day. */
	it("asks for the newest release on the first call of one check a day, and keeps it beside the credentials", async () => {
		const url = (fetch: ReturnType<typeof vi.fn>) => fetch.mock.calls.map(([called]) => called);
		const paced = vi
			.fn()
			.mockImplementationOnce(
				answer({
					project_memory_status: "unavailable",
					project_memory_retry_after_ms: 1,
					proxy_release: { latest: "0.3.90" },
				}),
			)
			.mockImplementationOnce(answer({ project_memory_checked: true }));
		vi.stubGlobal("fetch", paced);
		await updateMemoryHint(DEFAULT_SERVER, { path });
		const plain = "https://mcp.pharaoh.so/device/project-memory";
		expect(url(paced)).toEqual([`${plain}?proxy=${getPackageVersion()}`, plain]);
		expect(readUpdateState(dir)).toMatchObject({ latest: "0.3.90" });
		// The successful response recorded the day, so another start does not ask again.
		writeFileSync(`${path}.memory-check`, String(Date.now() - 1));
		const sameDay = vi.fn(
			answer({ project_memory_checked: true, proxy_release: { latest: "9.9.9" } }),
		);
		vi.stubGlobal("fetch", sameDay);
		expect(await updateMemoryHint(DEFAULT_SERVER, { path })).toBeNull();
		expect(sameDay).not.toHaveBeenCalled();
		// A failed fetch does not spend the day: the stamp stays, and the next check still asks.
		const failing = vi.fn(async () => {
			throw new Error("offline");
		});
		vi.stubGlobal("fetch", failing);
		const due = new Date(Date.now() - 25 * 3_600_000).toISOString();
		writeUpdateState({ release_checked_at: due }, dir);
		writeFileSync(`${path}.memory-check`, String(Date.now() - 1));
		await updateMemoryHint(DEFAULT_SERVER, { path });
		expect(readUpdateState(dir)).toMatchObject({ latest: "0.3.90", release_checked_at: due });
		// The failure's hour-long holdoff stops a second start from hammering the registry.
		expect(await updateMemoryHint(DEFAULT_SERVER, { path })).toBeNull();
		expect(url(failing)).toEqual([`${plain}?proxy=${getPackageVersion()}`]);
		writeFileSync(`${path}.memory-check`, String(Date.now() - 1));
		await updateMemoryHint(DEFAULT_SERVER, { path });
		expect(url(failing)).toEqual([
			`${plain}?proxy=${getPackageVersion()}`,
			`${plain}?proxy=${getPackageVersion()}`,
		]);
		// A good answer with no release (the server couldn't read npm) still spends the day.
		const bare = vi.fn(answer({ project_memory_checked: true }));
		vi.stubGlobal("fetch", bare);
		writeFileSync(`${path}.memory-check`, String(Date.now() - 1));
		await updateMemoryHint(DEFAULT_SERVER, { path });
		expect(url(bare)).toEqual([`${plain}?proxy=${getPackageVersion()}`]);
		expect(readUpdateState(dir)).toMatchObject({ latest: "0.3.90" });
		expect(readUpdateState(dir)).not.toMatchObject({ release_checked_at: due });
		// A day on, a release that's due runs a check even though memory isn't due.
		const next = vi.fn(
			answer({ project_memory_checked: true, proxy_release: { latest: "0.3.91" } }),
		);
		vi.stubGlobal("fetch", next);
		writeFileSync(`${path}.memory-check`, String(Date.now() - 1));
		writeUpdateState(
			{ release_checked_at: new Date(Date.now() - 25 * 3_600_000).toISOString() },
			dir,
		);
		await updateMemoryHint(DEFAULT_SERVER, { path });
		expect(url(next)).toEqual([`${plain}?proxy=${getPackageVersion()}`]);
		expect(readUpdateState(dir)).toMatchObject({ latest: "0.3.91" });
	});

	/** Breaks when: the installer's wait lets Node exit mid-await (it did in the 0.3.80 candidate). */
	it("keeps a process with nothing else to do alive through the server's retry wait", () => {
		const script = join(dir, "install-wait.mts");
		writeFileSync(
			script,
			`import { updateMemoryHint } from ${JSON.stringify(new URL("../src/memory-hint.ts", import.meta.url).pathname)};
			let calls = 0;
			globalThis.fetch = async () => Response.json(++calls === 1
				? { project_memory_status: "unavailable", project_memory_retry_after_ms: 200 }
				: { project_memory_checked: true });
			const stored = await updateMemoryHint("https://mcp.pharaoh.so", { force: true, path: process.argv[2], rounds: 3 });
			console.log(stored ? "stored after " + calls : "nothing");`,
		);
		const transport = new URL("fixtures/global-fetch-transport.mjs", import.meta.url).href;
		const out = execFileSync(
			process.execPath,
			["--import", "tsx", "--import", transport, script, path],
			{
				encoding: "utf8",
				timeout: 20_000,
			},
		);
		expect(out.trim()).toBe("stored after 2");
	});

	/** Breaks when: proven repos wait for the whole check, or a check cut short holds the next one off for an hour. */
	it("stores proven repos before the check finishes, and a check cut short frees up in minutes", async () => {
		const partial = vi.fn();
		let finish: (response: Response) => void = () => {};
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockImplementationOnce(
					answer({
						project_memory: [{ repo: "acme/repo", revision: null }],
						project_memory_status: "unavailable",
						project_memory_retry_after_ms: 1,
					}),
				)
				.mockImplementationOnce(() => new Promise<Response>((resolve) => (finish = resolve))),
		);
		const done = updateMemoryHint(DEFAULT_SERVER, { path, onPartial: partial });
		// On disk, not marked done, while the second call (which sets `finish`) is still pending.
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
		expect(partial).toHaveBeenCalledOnce();
		const midway = readCredentials(path);
		expect([
			midway?.project_memory,
			midway?.project_memory_checked_at,
			midway?.access_token,
		]).toEqual([[{ repo: "acme/repo", revision: null }], undefined, "phat_0"]);
		finish(
			Response.json({
				project_memory: [{ repo: "acme/other", revision: null }],
				project_memory_checked: true,
			}),
		);
		expect((await done)?.project_memory).toEqual([{ repo: "acme/other", revision: null }]);
		// A late partial answer never re-adds a repo a newer completed check removed.
		vi.stubGlobal(
			"fetch",
			answer({
				project_memory: [{ repo: "acme/repo", revision: null }],
				project_memory_status: "unavailable",
			}),
		);
		writeCredentials(
			{
				...creds("phat_0", "phrt_0", false),
				project_memory_checked_at: new Date(Date.now() + 60_000).toISOString(),
			},
			path,
		);
		await updateMemoryHint(DEFAULT_SERVER, { path, force: true });
		expect(readCredentials(path)?.project_memory).toBeUndefined();
		// A partial answer adds to the stored list, so a recheck cut short keeps yesterday's repos.
		const [a, b, c] = ["acme/a", "acme/b", "acme/c"].map((repo) => ({ repo, revision: null }));
		writeCredentials({ ...creds("phat_0", "phrt_0", false), project_memory: [a, c] }, path);
		const merged = vi.fn();
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockImplementationOnce(
					answer({
						project_memory: [a, b],
						project_memory_status: "unavailable",
						project_memory_retry_after_ms: 1,
					}),
				)
				.mockImplementationOnce(() => new Promise<Response>(() => {})),
		);
		void updateMemoryHint(DEFAULT_SERVER, {
			path,
			force: true,
			onPartial: merged,
			background: true,
		});
		await vi.waitFor(() => expect(merged).toHaveBeenCalledOnce());
		expect(readCredentials(path)?.project_memory).toEqual([a, c, b]);
		// A check in flight claims only a few minutes, so a session that ends mid-check doesn't block the next for an hour.
		rmSync(`${path}.memory-check`, { force: true });
		writeCredentials(creds("phat_0", "phrt_0", false), path);
		vi.stubGlobal(
			"fetch",
			vi.fn(() => new Promise(() => {})),
		);
		void updateMemoryHint(DEFAULT_SERVER, { path, background: true });
		await vi.waitFor(() => expect(existsSync(`${path}.memory-check`)).toBe(true));
		const claim = Number(readFileSync(`${path}.memory-check`, "utf8")) - Date.now();
		expect(claim).toBeGreaterThan(170_000);
		expect(claim).toBeLessThanOrEqual(180_000);
	});

	it.each([
		["a rejected token", async () => new Response("{}", { status: 401 })],
		["an incomplete check", answer({ project_memory_status: "unavailable" })],
		[
			"a network failure",
			async () => {
				throw new Error("offline");
			},
		],
	])("leaves the credentials file byte for byte after %s, and waits an hour", async (_, reply) => {
		const before = readFileSync(path);
		const fetch = vi.fn(reply);
		vi.stubGlobal("fetch", fetch);
		expect(await updateMemoryHint(DEFAULT_SERVER, { path })).toBeNull();
		// The failure holds the next check off for an hour, not just the in-flight claim.
		expect(Number(readFileSync(`${path}.memory-check`, "utf8")) - Date.now()).toBeGreaterThan(
			3_500_000,
		);
		expect(await updateMemoryHint(DEFAULT_SERVER, { path })).toBeNull();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(readFileSync(path)).toEqual(before);
		// Once the hold has passed, the next start checks again.
		writeFileSync(`${path}.memory-check`, String(Date.now() - 1));
		await updateMemoryHint(DEFAULT_SERVER, { path });
		expect(fetch.mock.calls.length).toBeGreaterThan(1);
	});
});

/** The 0.3.131 writer stored every repo name alongside the committed sign-in. */
describe("first cached reuse of an existing native sign-in", () => {
	let home: string;
	let dir: string;
	let path: string;
	const request = vi.fn(async () => new Response(null, { status: 503 }));
	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-upgrade-")));
		dir = join(home, ".pharaoh");
		path = join(dir, "credentials.json");
		mkdirSync(dir, { mode: 0o700 });
		vi.stubGlobal("fetch", request.mockClear());
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		if (existsSync(dir)) chmodSync(dir, 0o700);
		rmSync(home, { recursive: true, force: true });
	});

	function seed(overrides: Partial<Credentials> = {}, file = path): Credentials {
		const pending = beginFeedSignIn(DEFAULT_SERVER, file);
		const original: Credentials = {
			...creds("fixture-access", "fixture-refresh", false),
			github_login: null,
			tenant_name: null,
			runtime_session: "fixture-runtime",
			native_feed_generation: pending.generation,
			repos: Array.from({ length: 851 }, (_, i) => `sample/${i}-${"x".repeat(93)}`),
			...overrides,
		};
		writeFileSync(file, JSON.stringify(original, null, "\t"), { mode: 0o600 });
		commitFeedSignIn(pending, file);
		return original;
	}

	const markers = () =>
		["signin.json", "lifecycle.json"].map((name) =>
			readFileSync(join(feedRootForCredentials(path), name), "utf8"),
		);
	const load = () => loadStartupSignIn(DEFAULT_SERVER, path);

	it("repairs once across simultaneous startups without replacing the sign-in", async () => {
		const original = seed();
		const before = markers();
		expect(readFeedSignIn(path)).toBeNull();
		const rename = vi.spyOn(fs, "renameSync");
		const both = await Promise.all([load(), load()]);
		for (const result of [...both, await load()]) {
			if (!result?.ok) throw new Error("cached upgrade failed");
			expect(mappedRepoCount(result.creds)).toBe(851);
		}
		const { repos, ...identity } = original;
		const stored = readCredentials(path);
		expect(stored).toMatchObject({ ...identity, repo_count: 851 });
		expect(stored?.repos).toEqual(repos.slice(0, stored?.repos.length));
		expect(statSync(path).size).toBeLessThanOrEqual(65_536);
		expect(readFeedSignIn(path)?.generation).toBe(original.native_feed_generation);
		expect(markers()).toEqual(before);
		expect(rename).toHaveBeenCalledTimes(1);
		expect(request).not.toHaveBeenCalled();
	});

	it.each([65_536, 65_537])("measures the original UTF-8 buffer at %i bytes", async (bytes) => {
		const original = seed({ repos: ["sample/repo"], tenant_name: "地" });
		const raw = JSON.stringify(original);
		const exact = raw + " ".repeat(bytes - Buffer.byteLength(raw));
		writeFileSync(path, exact);
		expect((await load())?.ok).toBe(true);
		expect(readFileSync(path, "utf8") === exact).toBe(bytes === 65_536);
		expect(readFeedSignIn(path)?.generation).toBe(original.native_feed_generation);
	});

	it.each([
		"missing",
		"missing feed directory",
		"oversized marker",
		"pending",
		"withdrawn",
		"mismatch",
		"design",
		"sibling",
		"wrong origin",
		"symlink",
		"shared file",
		"read-only file",
		"restricted parent",
	])("leaves ineligible profiles alone (%s)", async (reason) => {
		const file = reason === "sibling" ? join(dir, "other.json") : path;
		const original = seed(reason === "design" ? { designScope: "design:read" } : {}, file);
		const marker = join(feedRootForCredentials(path), "signin.json");
		if (reason === "missing") rmSync(marker);
		if (reason === "missing feed directory")
			rmSync(feedRootForCredentials(path), { recursive: true });
		if (reason === "oversized marker")
			writeFileSync(marker, readFileSync(marker, "utf8").padEnd(2049));
		if (reason === "pending") beginFeedSignIn(DEFAULT_SERVER, path);
		if (reason === "withdrawn") withdrawFeedSignIn(path);
		if (reason === "mismatch") {
			const native_feed_generation = "00000000-0000-4000-8000-000000000001";
			writeFileSync(path, JSON.stringify({ ...original, native_feed_generation }));
		}
		if (reason === "symlink") {
			renameSync(path, `${path}.real`);
			symlinkSync(`${path}.real`, path);
		}
		if (reason === "shared file") chmodSync(path, 0o640);
		if (reason === "read-only file") chmodSync(path, 0o400);
		if (reason === "restricted parent") chmodSync(dir, 0o500);
		const before = readFileSync(file, "utf8");
		const mode = statSync(dir).mode;
		const origin = reason === "wrong origin" ? "https://example.test" : DEFAULT_SERVER;
		const result = await loadStartupSignIn(origin, file);
		if (reason.startsWith("missing")) expect(result).toEqual({ ok: true, creds: original });
		else if (["design", "sibling", "wrong origin"].includes(reason)) expect(result?.ok).toBe(true);
		else expect(result).toMatchObject({ ok: false, action: "transient" });
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(statSync(dir).mode).toBe(mode);
		expect(readFeedSignIn(file)).toBeNull();
		expect(request).not.toHaveBeenCalled();
	});

	const hint = [{ repo: "sample/newer", revision: null }];
	const changes: Record<string, (profile: Credentials) => void> = {
		logout: () => rmSync(path),
		replacement: (c) => writeCredentials({ ...c, access_token: "fixture-other", repos: [] }, path),
		"changed refresh token": (c) => writeCredentials({ ...c, refresh_token: "fixture-new" }, path),
		"changed endpoint": (c) => writeCredentials({ ...c, sse_url: `${DEFAULT_SERVER}/other` }, path),
		"restricted file": () => chmodSync(path, 0o400),
		"lost marker": () => rmSync(join(feedRootForCredentials(path), "signin.json")),
		withdrawal: () => withdrawFeedSignIn(path),
		"changed generation": () => seed({ repos: [] }),
		expired: (c) =>
			writeFileSync(path, JSON.stringify({ ...c, expires_at: new Date(0).toISOString() })),
		"newer hint": (c) => writeFileSync(path, JSON.stringify({ ...c, project_memory: hint })),
		"peer repair": (c) => writeCredentials(c, path),
	};
	it.each(Object.entries(changes))("uses the locked reread after %s", async (change, apply) => {
		const original = seed();
		const unlock = await acquireCredentialsLock(path);
		const waiting = load();
		try {
			apply(original);
		} finally {
			unlock();
		}
		const peer = existsSync(path) ? readFileSync(path, "utf8") : null;
		const result = await waiting;
		if (change === "newer hint" || change === "peer repair") {
			expect(result?.ok).toBe(true);
			expect(readFeedSignIn(path)?.generation).toBe(original.native_feed_generation);
			if (change === "newer hint") expect(readCredentials(path)?.project_memory).toEqual(hint);
		} else expect(result).toMatchObject({ ok: false, action: "transient" });
		if (change !== "newer hint")
			expect(existsSync(path) ? readFileSync(path, "utf8") : null).toBe(peer);
		expect(request).not.toHaveBeenCalled();
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	it.each([
		"intact",
		"read-only disk",
		"logout",
		"replacement",
		"lost marker",
		"withdrawal",
	])("rechecks the original after the repair lock fails (%s)", async (fault) => {
		const original = seed();
		const before = readFileSync(path, "utf8");
		const code = fault === "read-only disk" ? "EROFS" : "ENOSPC";
		const attempt = vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
			// A different process replacing this file does not share the startup guard.
			if (fault === "replacement")
				writeFileSync(path, JSON.stringify({ ...original, access_token: "fixture-other" }));
			else changes[fault]?.(original);
			throw Object.assign(new Error("fixture lock failure"), { code });
		});
		const result = await load();
		expect(attempt.mock.calls[0][0]).toBe(`${path}.lock`);
		if (!changes[fault]) {
			expect(result).toEqual({ ok: true, creds: original });
			expect(readFileSync(path, "utf8")).toBe(before);
		} else expect(result).toMatchObject({ ok: false, action: "transient" });
		if (fault === "logout") expect(existsSync(path)).toBe(false);
		if (fault === "replacement") expect(readCredentials(path)?.access_token).toBe("fixture-other");
		expect(existsSync(`${path}.lock`)).toBe(false);
		expect(request).not.toHaveBeenCalled();
	});

	it.each([
		"serialization",
		"rename",
		"removal during rename",
		"replacement during rename",
	])("only serves a surviving sign-in after %s failure", async (fault) => {
		const original = seed(fault === "serialization" ? { tenant_name: "地".repeat(25_000) } : {});
		const before = readFileSync(path, "utf8");
		const state = markers();
		const replacement = { ...original, access_token: "fixture-other", repos: [] };
		const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => {
			if (fault === "removal during rename") rmSync(path);
			if (fault === "replacement during rename") writeFileSync(path, JSON.stringify(replacement));
			throw new Error("fixture rename failed");
		});
		const result = await load();
		expect(rename).toHaveBeenCalledTimes(fault === "serialization" ? 0 : 1);
		if (fault.endsWith("during rename")) {
			expect(result).toMatchObject({ ok: false, action: "transient" });
			if (fault === "removal during rename") expect(existsSync(path)).toBe(false);
			else expect(readCredentials(path)).toEqual(replacement);
		} else {
			expect(result).toMatchObject({ ok: true, creds: original });
			expect(readFileSync(path, "utf8")).toBe(before);
		}
		expect(markers()).toEqual(state);
		if (fault !== "replacement during rename") expect(readFeedSignIn(path)).toBeNull();
		expect(
			readdirSync(dir).filter((file) => file.endsWith(".tmp") || file.endsWith(".lock")),
		).toEqual([]);
		expect(request).not.toHaveBeenCalled();
	});

	it.each([
		"failed",
		"empty",
		"unpublished",
	])("keeps startup's decision on a %s check", async (outcome) => {
		const original = seed();
		if (outcome === "unpublished") {
			rmSync(join(feedRootForCredentials(path), "signin.json"));
			request.mockResolvedValueOnce(Response.json({ project_memory_checked: true }));
		}
		expect((await load())?.ok).toBe(true);
		const before = readFileSync(path, "utf8");
		if (outcome === "empty") request.mockResolvedValueOnce(Response.json({}));
		await withProtectedProfile(dir, () =>
			updateMemoryHint(DEFAULT_SERVER, { path, background: true }),
		);
		expect(request).toHaveBeenCalledTimes(1);
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(readFeedSignIn(path)?.generation).toBe(
			outcome === "unpublished" ? undefined : original.native_feed_generation,
		);
	});

	const reuseCases = ["due", "removed", "current", "contended"];
	it.each(reuseCases)("starts before proxy check ends (%s)", async (mode) => {
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("CODEX_HOME", join(home, ".codex"));
		vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
		vi.resetModules();
		expect((await import("../src/credentials.js")).CREDENTIALS_PATH).toBe(path);
		const { configureClients } = await import("../src/client-install.js");
		const launch = {
			command: process.execPath,
			args: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
		};
		const target = { client: "claude-code", path: join(home, ".claude.json") } as const;
		expect(configureClients([target], launch, { home, env: {} })[0].status).toBe("configured");
		const skills = await import("../src/install-skills.js");
		const install = skills.runInstallSkills;
		const cli = vi.fn(() => true);
		const setup = vi
			.spyOn(skills, "runInstallSkills")
			.mockImplementation((root, opts) =>
				install(root, { ...opts, claude: cli, silent: true, collect: true }),
			);
		vi.spyOn(await import("../src/local/worker-host.js"), "installedLocalAnalyzer").mockReturnValue(
			undefined,
		);
		vi.spyOn(await import("../src/helpers.js"), "printLines").mockImplementation(() => {});
		const servers = await import("../src/proxy-server.js");
		const proxy = servers.ProxyServer.prototype;
		vi.spyOn(proxy, "start").mockResolvedValue();
		vi.spyOn(proxy, "setMemoryCredentials").mockResolvedValue();
		const ready = vi.spyOn(proxy, "waitForLifetime").mockResolvedValue();
		const serving = vi.spyOn(servers, "startInSseMode");
		const hints = await import("../src/memory-hint.js");
		const watch = hints.watchMemoryHint;
		const hint = vi.spyOn(hints, "watchMemoryHint");
		const lock = `${path}.lock`;
		if (mode === "contended")
			hint.mockImplementationOnce((...args) => {
				writeFileSync(lock, "fixture-peer", { flag: "wx", mode: 0o600 });
				return watch(...args);
			});
		const notices = await import("../runtime/update-notice.mjs");
		const now = new Date().toISOString();
		const current = mode === "current";
		const repos = ["sample/a", "sample/b", "sample/c", "sample/d"];
		const original = seed(current ? { repos, project_memory_checked_at: now } : {});
		const before = markers();
		if (current) {
			writeUpdateState({ release_checked_at: now }, dir);
			chmodSync(dir, 0o500);
		}
		const chmod = vi.spyOn(fs, "chmodSync");
		const write = notices.writeUpdateState;
		let heldLock = false;
		const persist = vi
			.spyOn(notices, "writeUpdateState")
			.mockImplementation((fields, directory) => {
				heldLock = existsSync(`${path}.lock`);
				if (mode === "removed") renameSync(dir, join(home, "retired"));
				return write(fields, directory);
			});
		const held = Promise.withResolvers<Response>();
		const fetch = vi.fn(() => held.promise);
		vi.stubGlobal("fetch", fetch);
		vi.stubGlobal(
			"process",
			Object.create(process, {
				argv: { value: process.argv.slice(0, 2) },
				stdin: { value: { isTTY: false } },
			}),
		);
		try {
			await import("../src/index.js");
			await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
			expect(hint).toHaveBeenCalledOnce();
			if (mode === "contended") {
				expect(fetch).not.toHaveBeenCalled();
				rmSync(lock);
			}
			// The proxy is ready before the background check acquires the profile lock.
			// Keep its response pending until both starts have been observed.
			await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(current ? 0 : 1));
			if (!current)
				expect(fetch).toHaveBeenCalledWith(
					expect.stringContaining("/device/project-memory?proxy="),
					expect.anything(),
				);
			expect(mappedRepoCount(serving.mock.calls[0][0])).toBe(original.repos.length);
			expect(readFeedSignIn(path)?.generation).toBe(original.native_feed_generation);
			expect(markers()).toEqual(before);
			expect(setup).toHaveBeenCalledOnce();
			expect(cli.mock.calls.length > 0).toBe(!current);
		} finally {
			held.resolve(
				Response.json({ project_memory_checked: true, proxy_release: { latest: "0.3.133" } }),
			);
			if (!current) await vi.waitFor(() => expect(persist).toHaveBeenCalled());
			hint.mock.results[0]?.value?.();
		}
		expect(fetch).toHaveBeenCalledTimes(current ? 0 : 1);
		expect(chmod.mock.calls.some(([file]) => file === dir)).toBe(false);
		if (current) {
			expect(statSync(dir).mode & 0o777).toBe(0o500);
			expect(persist).not.toHaveBeenCalled();
		} else {
			expect(heldLock).toBe(true);
			expect(persist).toHaveBeenCalledWith(expect.objectContaining({ latest: "0.3.133" }), dir);
			if (mode === "removed") {
				expect(persist).toHaveReturnedWith(false);
				expect(existsSync(dir)).toBe(false);
				expect(write({ version: "0.3.133" }, dir)).toBe(true);
			} else
				expect(readUpdateState(dir)).toMatchObject({
					latest: "0.3.133",
					release_checked_at: expect.any(String),
				});
		}
	});
});

describe("private Memory index", () => {
	let home: string;
	let path: string;
	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "pharaoh-memory-index-"));
		path = join(home, "credentials.json");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(home, { recursive: true, force: true });
	});

	const rows = Array.from({ length: 851 }, (_, i) => ({
		repo: `Fixture/repo-${String(851 - i).padStart(3, "0")}`,
		revision: i % 2 ? "a".repeat(40) : null,
	}));
	type Snapshot = ReturnType<typeof publish>;
	function storePending(active: Snapshot, pending: Snapshot) {
		const project_memory_pending = pending.creds.project_memory_index;
		writeFileSync(path, JSON.stringify({ ...active.creds, project_memory_pending }));
	}
	function publish(hints = rows) {
		const profile = {
			sse_url: "https://mcp.pharaoh.so/sse/fixture",
			native_feed_generation: randomUUID(),
			project_memory_session: randomUUID(),
			project_memory_capture_session: randomUUID(),
			project_memory_checked_at: "2026-11-01T00:00:00Z",
			project_memory: [],
		};
		const staged = pages.stageMemoryIndex(path, hints);
		const index = pages.bindMemoryIndex(path, profile, staged);
		const creds = { ...profile, project_memory_index: index };
		writeFileSync(path, JSON.stringify(creds), { mode: 0o600 });
		return { creds, dir: join(`${path}.memory-index`, index.generation) };
	}

	it("keeps server rank for enrollment and refresh, with exact case-insensitive checkout lookups", () => {
		const { creds, dir } = publish();
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(statSync(join(dir, creds.project_memory_index.root)).mode & 0o777).toBe(0o600);
		expect(pages.firstMemoryIndexHint(path, creds)).toEqual(rows[0]);
		expect(pages.readMemoryIndex(path, creds)).toEqual(rows);
		for (const i of [0, 1, 127, 128, 199, 200, 849, 850])
			expect(pages.lookupMemoryIndex(path, creds, rows[i].repo.toUpperCase())).toEqual(rows[i]);
		for (const repo of ["Fixture/repo-00", "other/repo-001", "Fixture/repo-852", "../repo-001"])
			expect(pages.lookupMemoryIndex(path, creds, repo)).toBeUndefined();
		expect(pages.memoryIndexDamaged(path, creds)).toBe(false);
	});

	it("reads only the search path when the last branch has a single leaf", () => {
		const hints = Array.from({ length: 128 ** 2 + 1 }, (_, i) => ({
			repo: `${"a".repeat(39)}/${String(16385 - i).padStart(100, "0")}`,
			revision: null,
		}));
		const { creds } = publish(hints);
		const reads = vi.spyOn(fs, "openSync");
		expect(pages.lookupMemoryIndex(path, creds, hints[0].repo)).toEqual(hints[0]);
		expect(reads).toHaveBeenCalledTimes(3);
		expect(pages.firstMemoryIndexHint(path, creds)).toEqual(hints[0]);
		expect(pages.readMemoryIndex(path, creds)).toEqual(hints);
	});

	it("does not scan unrelated pages and coalesces a missing interior page into a private repair", () => {
		const { creds, dir } = publish();
		const interior = readdirSync(dir).find((name) =>
			readFileSync(join(dir, name), "utf8").includes(rows[420].repo),
		);
		if (!interior) throw new Error("Missing fixture page.");
		rmSync(join(dir, interior));
		expect(pages.lookupMemoryIndex(path, creds, rows[850].repo)).toEqual(rows[850]);
		expect(pages.memoryIndexDamaged(path, creds)).toBe(false);
		expect(pages.lookupMemoryIndex(path, creds, rows[420].repo)).toBeUndefined();
		expect(pages.memoryIndexDamaged(path, creds)).toBe(true);
		const marker = pages.memoryRepairPath(path, creds.project_memory_index.generation);
		expect(readFileSync(marker, "utf8")).toBe(creds.project_memory_index.generation);
		expect(statSync(marker).mode & 0o777).toBe(0o600);
		utimesSync(marker, 1, 1);
		expect(pages.readMemoryIndex(path, creds)).toBeUndefined();
		expect(statSync(marker).mtimeMs).toBe(1_000);
		expect(pages.memoryIndexDamaged(path, publish().creds)).toBe(false);
	});

	it("a delayed hook cannot displace a new generation's repair marker", () => {
		const { creds, dir } = publish();
		rmSync(join(dir, creds.project_memory_index.root));
		const next = randomUUID();
		vi.spyOn(fs, "writeFileSync").mockImplementationOnce((...args) => {
			writeFileSync(...args);
			writeFileSync(path, JSON.stringify({ project_memory_index: { generation: next } }));
			writeFileSync(pages.memoryRepairPath(path, next), next, { mode: 0o600 });
		});
		expect(pages.firstMemoryIndexHint(path, creds)).toBeUndefined();
		expect(readFileSync(pages.memoryRepairPath(path, next), "utf8")).toBe(next);
	});

	it.each(["lookup", "enrollment"])("isolates repairs at %s rename", (mode) => {
		const old = publish();
		rmSync(join(old.dir, old.creds.project_memory_index.root));
		let replacement: typeof old | undefined;
		vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
			replacement = publish();
			rmSync(join(replacement.dir, replacement.creds.project_memory_index.root));
			pages.firstMemoryIndexHint(path, replacement.creds);
			renameSync(from, to);
		});
		if (mode === "lookup") pages.lookupMemoryIndex(path, old.creds, rows[0].repo);
		else pages.firstMemoryIndexHint(path, old.creds);
		assert(replacement);
		expect(pages.memoryIndexDamaged(path, replacement.creds)).toBe(true);
	});

	it.each(["alias", "real"])("shares the %s path but rejects a copy", (source) => {
		const real = join(home, "profile");
		const alias = join(home, "linked");
		mkdirSync(join(real, "private"), { recursive: true, mode: 0o700 });
		symlinkSync(real, alias);
		path = join(source === "alias" ? alias : real, "private", "credentials.json");
		const other = join(source === "alias" ? real : alias, "private", "credentials.json");
		const { creds } = publish();
		expect(pages.lookupMemoryIndex(other, creds, rows[850].repo)).toEqual(rows[850]);
		expect(pages.firstMemoryIndexHint(other, creds)).toEqual(rows[0]);
		expect(pages.memoryIndexDamaged(path, creds)).toBe(false);
		const copy = join(home, "copy");
		fs.cpSync(real, copy, { recursive: true });
		const copied = join(copy, "private", "credentials.json");
		expect(pages.readMemoryIndex(copied, creds)).toBeUndefined();
	});

	it("survives token renewal but refuses old-writer edits, another sign-in and a copied profile", () => {
		const { creds } = publish();
		const renewed = { ...creds, access_token: "rotated" };
		expect(pages.memoryIndexBound(path, renewed)).toBe(true);
		expect(pages.firstMemoryIndexHint(path, renewed)).toEqual(rows[0]);
		const other = join(home, "alternate.json");
		fs.cpSync(`${path}.memory-index`, `${other}.memory-index`, { recursive: true });
		expect(pages.firstMemoryIndexHint(other, creds)).toBeUndefined();
		for (const change of [
			{ project_memory_signed_in_at: 123 },
			{ project_memory_catalog: { total: 851, digest: "b".repeat(64) } },
			{ project_memory_checked_at: undefined },
			{ project_memory: [rows[0]] },
			{ native_feed_generation: randomUUID() },
			{ project_memory_capture_session: randomUUID() },
			{ project_memory_session: undefined },
			{ sse_url: "https://fixture.invalid" },
			{ project_memory_index: { ...creds.project_memory_index, root: "../credentials.json" } },
		])
			expect(pages.firstMemoryIndexHint(path, { ...creds, ...change })).toBeUndefined();
		expect(pages.memoryIndexDamaged(path, creds)).toBe(true);
		expect(pages.readMemoryIndex(path, {})).toBeUndefined();
	});

	const damage = ["digest", "permissions", "symlink", "oversized"];
	it.each(damage)("rejects a compromised page (%s)", (kind) => {
		const { creds, dir } = publish();
		const page = join(dir, creds.project_memory_index.root);
		if (kind === "digest") writeFileSync(page, `${readFileSync(page, "utf8")} `);
		if (kind === "permissions") chmodSync(page, 0o644);
		if (kind === "oversized") writeFileSync(page, " ".repeat(65_537));
		if (kind === "symlink") {
			const copy = join(home, "page-copy");
			fs.cpSync(page, copy);
			rmSync(page);
			symlinkSync(copy, page);
		}
		expect(pages.firstMemoryIndexHint(path, creds)).toBeUndefined();
		expect(pages.memoryIndexDamaged(path, creds)).toBe(true);
	});

	it("never stages invalid or duplicate hints, nor follows a linked storage directory", () => {
		for (const hints of [
			[],
			[rows[0], { ...rows[0], repo: rows[0].repo.toLowerCase() }],
			[{ repo: "bad", revision: null }],
			[{ repo: "fixture/repo", revision: "0".repeat(40) }],
		])
			expect(() => pages.stageMemoryIndex(path, hints)).toThrow();
		const link = join(home, "other.json");
		symlinkSync(home, `${link}.memory-index`);
		expect(() => pages.stageMemoryIndex(link, rows)).toThrow();
	});

	const retirements = ["logout", "replacement", "intact logout", "inline replacement"];
	it.each(retirements)("purges private pages and repair state immediately on %s", async (mode) => {
		const retired = publish();
		const old = publish();
		const { generation, root } = old.creds.project_memory_index;
		const marker = pages.memoryRepairPath(path, generation);
		if (mode === "intact logout" || mode === "inline replacement")
			writeFileSync(marker, generation, { mode: 0o600 });
		else {
			rmSync(join(old.dir, root));
			pages.firstMemoryIndexHint(path, old.creds);
		}
		expect(existsSync(marker)).toBe(true);
		const staged = pages.stageMemoryIndex(path, rows);
		if (mode.endsWith("logout")) await takeCredentialsForLogout(path);
		else if (mode === "inline replacement")
			await saveAuthorizedCredentials(creds("other", "renew", false), path);
		else {
			const next = expiredAccessCreds({
				github_login: "fixture",
				tenant_name: "fixture",
				repos: [],
				project_memory_session: randomUUID(),
				project_memory: rows,
				project_memory_catalog: { version: 1, total: rows.length, digest: memoryDigest(rows) },
				access_token: "x".repeat(43000),
			});
			await saveAuthorizedCredentials(next, path);
			expect(pages.lookupMemoryIndex(path, readCredentials(path), rows[850].repo)).toEqual(
				rows[850],
			);
		}
		const stagedDir = join(path + ".memory-index", staged.generation);
		for (const file of [old.dir, retired.dir, marker, stagedDir])
			expect(existsSync(file)).toBe(false);
		const project_memory_index = pages.bindMemoryIndex(path, old.creds, staged);
		expect(pages.memoryIndexBound(path, { ...old.creds, project_memory_index })).toBe(false);
	});

	it("removes a half-written generation when staging fails", () => {
		vi.spyOn(fs, "writeFileSync")
			.mockImplementationOnce(writeFileSync)
			.mockImplementationOnce(() => {
				throw new Error("full");
			});
		expect(() => pages.stageMemoryIndex(path, rows)).toThrow("full");
		expect(readdirSync(`${path}.memory-index`)).toEqual([]);
	});

	it("protects a newer publication during delayed cleanup of a failed stage", () => {
		const old = publish();
		const pending = publish();
		const next = publish();
		storePending(next, pending);
		pages.purgeMemoryIndexes(path);
		for (const { creds } of [old, pending, next])
			pages.cleanupStagedMemoryIndex(path, creds.project_memory_index.generation);
		expect(existsSync(old.dir)).toBe(false);
		for (const { creds } of [pending, next])
			expect(pages.firstMemoryIndexHint(path, creds)).toEqual(rows[0]);
	});

	it("cleans retired generations only, preserving both the current sign-in and work in progress", () => {
		const old = publish();
		const checkpoint = publish();
		const active = publish();
		storePending(active, checkpoint);
		utimesSync(checkpoint.dir, 1, 1);
		const pending = pages.stageMemoryIndex(path, rows);
		utimesSync(old.dir, 1, 1);
		utimesSync(active.dir, 1, 1);
		pages.cleanMemoryIndexes(path, pending.generation);
		expect(existsSync(old.dir)).toBe(false);
		expect(existsSync(checkpoint.dir)).toBe(true);
		expect(pages.firstMemoryIndexHint(path, active.creds)).toEqual(rows[0]);
		expect(existsSync(join(`${path}.memory-index`, pending.generation))).toBe(true);
	});
});
