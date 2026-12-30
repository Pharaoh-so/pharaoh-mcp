/**
 * Headless-environment invariant: when openBrowser is a noop or throws (SSH,
 * containers, CI runners with no DE), the auth URL MUST still surface in both
 * content[0].text (for text-only clients) and _meta.auth_url (for MCP clients
 * that parse structured metadata). This is the guarantee that makes the proxy
 * work on servers where `open` / `xdg-open` silently fail.
 *
 * One-shot per path — tighter than gateway.integration.test.ts's full state
 * machine suite, focused on the "browser side effect is optional" property.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createGateway } from "../src/gateway.js";
import { startTestServer, type TestServer } from "./json-server.js";

// Stub openBrowser at the module boundary so mutated fallbacks can never
// reach the real execFile("open", ...) call during mutation testing.
vi.mock("../src/auth.js", async () => {
	const actual = await vi.importActual<typeof import("../src/auth.js")>("../src/auth.js");
	return { ...actual, openBrowser: vi.fn() };
});

const deviceCode = {
	device_code: "dev_headless_fixture",
	user_code: "ZZZZ-YYYY",
	verification_uri: "https://mcp.pharaoh.so/activate",
	verification_uri_complete: "https://mcp.pharaoh.so/activate?code=ZZZZ-YYYY",
	expires_in: 300,
	interval: 5,
};

describe("gateway in headless environment", () => {
	let server: TestServer;
	let dir: string;
	let credsPath: string;

	beforeEach(async () => {
		server = await startTestServer({ status: 200, body: deviceCode });
		dir = mkdtempSync(join(tmpdir(), "pharaoh-headless-"));
		credsPath = join(dir, "credentials.json");
	});

	afterEach(async () => {
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("surfaces auth URL in both content and _meta when openBrowser is a noop", async () => {
		const gateway = createGateway({
			server: server.url,
			credentialsPath: credsPath,
			openBrowser: () => {
				// noop — simulates a headless environment with no `open`/`xdg-open`
			},
		});

		const response = await gateway.handleToolCall();
		if (response === null) throw new Error("expected auth response, got null");

		// Structured path — MCP clients that read _meta can act on this directly.
		expect(response._meta.auth_url).toBe("https://mcp.pharaoh.so/activate?code=ZZZZ-YYYY");
		expect(response._meta.user_code).toBe("ZZZZ-YYYY");
		expect(response._meta.expires_in_seconds).toBe(300);
		// Text path — agents / clients that only surface content[0].text still
		// see the full URL so the user can copy-paste.
		expect(response.content[0]?.text).toContain("https://mcp.pharaoh.so/activate?code=ZZZZ-YYYY");
		expect(response.content[0]?.text).toContain("ZZZZ-YYYY");
	});

	it("still surfaces auth URL when openBrowser throws (xdg-open not installed)", async () => {
		const gateway = createGateway({
			server: server.url,
			credentialsPath: credsPath,
			openBrowser: () => {
				throw new Error("xdg-open: command not found");
			},
		});

		// A throw from openBrowser must not propagate — the gateway should
		// swallow it and still return the auth response.
		const response = await gateway.handleToolCall();
		if (response === null) throw new Error("expected auth response, got null");

		expect(response._meta.auth_url).toBe("https://mcp.pharaoh.so/activate?code=ZZZZ-YYYY");
		expect(response.content[0]?.text).toContain("https://mcp.pharaoh.so/activate?code=ZZZZ-YYYY");
	});
});
