/** A real local HTTP server that answers every request with JSON. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface TestServer {
	url: string;
	close: () => Promise<void>;
	lastRequestBody: () => string | null;
}

interface TokenReply {
	status: number;
	body: Record<string, unknown> | string;
	location?: string;
}

/** Share the actual HTTP round trip between fixed replies and computed ones. */
export function startTestServer(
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
