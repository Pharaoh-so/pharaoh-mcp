/**
 * Post-quantum TLS for every connection the proxy makes to Pharaoh.
 *
 * A request to a Pharaoh origin opens TLS 1.3 offering one key-exchange group,
 * X25519MLKEM768 (ML-KEM-768, FIPS 203, combined with X25519). The group is set
 * on this module's own agent, never process-wide: the updater's
 * registry.npmjs.org speaks classical TLS 1.2. A server that won't negotiate the
 * group fails the handshake, so no request line, token or body reaches it, and
 * nothing retries classically. A runtime whose OpenSSL predates 3.5 can't offer
 * ML-KEM, so it sends nothing at all and says once which Node to install.
 * Loopback servers (local dev) are exempt, as `--server` already allows them
 * over plain HTTP.
 *
 * Node's fetch takes no TLS options without the undici package, and installed
 * hook bundles run outside node_modules, so this is a small fetch over node:https.
 */
import https from "node:https";
import { Readable } from "node:stream";

/** The only key-exchange group a connection to Pharaoh offers. */
export const PQ_GROUP = "X25519MLKEM768";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const NO_BODY = new Set([101, 204, 205, 304]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
// fetch had both through undici; node:https has neither. The ML-KEM hello is larger
// than a classical one, and a network that drops it would otherwise hang sign-in.
const HANDSHAKE_MS = 10_000;
// Pharaoh's SSE keepalives arrive every 25 s, so only a dead stream goes this quiet.
const IDLE_MS = 300_000;

/**
 * Why this runtime can't reach Pharaoh, or null when it can. OpenSSL's version
 * decides, not Node's: Node bundles OpenSSL 3.5 from 22.20 and 24.5 (never on 23),
 * and a Node built against an older system OpenSSL can't offer ML-KEM either.
 * @param openssl - Version as `process.versions.openssl` reports it
 * @param node - Version as `process.versions.node` reports it
 * @returns The one line naming the Node to install, or null on OpenSSL 3.5 or later
 */
export function runtimeRefusal(openssl = process.versions.openssl, node = process.versions.node) {
	const [major, minor] = String(openssl).split(".").map(Number);
	if (major > 3 || (major === 3 && minor >= 5)) return null;
	return `Pharaoh needs Node 22.20 or later (24.5 or later on Node 24): install the current LTS from https://nodejs.org, then run npx @pharaoh-so/mcp@latest install again. This is Node ${node}, whose OpenSSL ${openssl} can't make post-quantum connections.`;
}

/**
 * What the hop to one Pharaoh server uses, for the proxy's client report.
 * @param server - The Pharaoh URL the proxy connects to
 * @param openssl - Version as `process.versions.openssl` reports it
 * @returns The runtime's OpenSSL version and whether the hop is hybrid post-quantum
 */
export function pharaohHop(server, openssl = process.versions.openssl) {
	const url = new URL(server);
	return {
		openssl: String(openssl),
		hybrid: url.protocol === "https:" && !LOOPBACK.has(url.hostname),
	};
}

/** A request the proxy refused before sending anything: no hybrid key exchange was possible. */
export class PostQuantumRefused extends Error {
	/**
	 * @param message - The one line saying why, and what fixes it
	 * @param cause - The TLS error that ended the handshake, when there was one
	 */
	constructor(message, cause) {
		super(message, { cause });
		this.name = "PostQuantumRefused";
		this.code = "PHARAOH_PQ_REFUSED";
	}
}

/** A server that answered the hybrid-only hello without taking the group. */
const notNegotiated = (host) =>
	`Pharaoh: ${host} didn't negotiate post-quantum key exchange (${PQ_GROUP} over TLS 1.3), so nothing was sent. A proxy or firewall that inspects TLS is the usual cause: let ${host} through it uninspected.`;

/** A server that never answered the hybrid-only hello. */
const notAnswered = (host) =>
	`Pharaoh: ${host} didn't answer the post-quantum TLS hello (${PQ_GROUP}) within ${HANDSHAKE_MS / 1000} s, so nothing was sent. A network device that drops large TLS hellos is the usual cause: let ${host} through it uninspected.`;

/**
 * Build a fetch for Pharaoh's origins. Production uses `pharaohFetch`; tests build
 * one that trusts their loopback certificate and doesn't exempt loopback.
 * @param options.openssl - OpenSSL version to check (the runtime's by default)
 * @param options.ca - Extra trusted certificates
 * @param options.loopbackExempt - Whether loopback servers skip the hybrid requirement
 * @param options.notice - Where the one-line refusals go
 * @returns A fetch-compatible function
 */
export function createPharaohFetch({
	openssl = process.versions.openssl,
	ca,
	loopbackExempt = true,
	notice = (line) => process.stderr.write(`${line}\n`),
	handshakeMs = HANDSHAKE_MS,
	idleMs = IDLE_MS,
} = {}) {
	const tooOld = runtimeRefusal(openssl);
	// Idle keep-alive sockets are unref'd, so a short CLI run still exits.
	const agent =
		!tooOld &&
		new https.Agent({
			keepAlive: true,
			minVersion: "TLSv1.3",
			ecdhCurve: PQ_GROUP,
			...(ca && { ca }),
		});
	const said = new Set();
	const refuse = (message, cause) => {
		// Callers turn network errors into their own one-liners; this keeps the reason visible, once.
		if (!said.has(message)) notice(message);
		said.add(message);
		return new PostQuantumRefused(message, cause);
	};

	async function send(request, body, signal, redirects) {
		const headers = Object.fromEntries(request.headers);
		// fetch's defaults Pharaoh reads; no accept-encoding, so bodies arrive uncompressed.
		headers.accept ??= "*/*";
		headers["user-agent"] ??= "node";
		if (body) headers["content-length"] = String(body.length);
		const response = await new Promise((resolve, reject) => {
			const host = new URL(request.url).host;
			const req = https.request(request.url, { method: request.method, headers, agent, signal });
			req.once("socket", (socket) => {
				// A reused keep-alive socket finished its handshake long ago.
				if (req.reusedSocket) return;
				const stall = setTimeout(() => req.destroy(refuse(notAnswered(host))), handshakeMs);
				socket
					.once("secureConnect", () => clearTimeout(stall))
					.once("close", () => clearTimeout(stall));
			});
			// No bytes either way for this long ends the request, or the response body mid-stream.
			req.setTimeout(idleMs, () =>
				req.destroy(new TypeError("fetch failed", { cause: new Error(`${host} went silent`) })),
			);
			req.once("response", resolve);
			req.once("error", (error) => {
				if (signal?.aborted) reject(signal.reason);
				else if (error instanceof PostQuantumRefused || error instanceof TypeError) reject(error);
				// A TLS-layer failure under a hybrid-only hello: the server didn't take the group.
				else if (error.code === "EPROTO" || String(error.code).startsWith("ERR_SSL_"))
					reject(refuse(notNegotiated(host), error));
				else reject(new TypeError("fetch failed", { cause: error }));
			});
			req.end(body ?? undefined);
		});
		const status = response.statusCode ?? 0;
		const responseHeaders = new Headers();
		for (let i = 0; i < response.rawHeaders.length; i += 2)
			responseHeaders.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
		const location = REDIRECTS.has(status) && responseHeaders.get("location");
		if (location && request.redirect === "error") {
			response.destroy();
			throw new TypeError("fetch failed", { cause: new Error(`Redirect to ${location} refused`) });
		}
		if (location && request.redirect === "follow" && redirects < MAX_REDIRECTS) {
			// Followed only within the origin and the method, as the MCP SDK does; anything else is returned.
			const target = new URL(location, request.url);
			const keepsMethod = status === 307 || status === 308 || request.method === "GET";
			if (keepsMethod && target.origin === new URL(request.url).origin) {
				response.resume();
				const next = new Request(target, {
					method: request.method,
					headers: request.headers,
					redirect: "follow",
				});
				return send(next, body, signal, redirects + 1);
			}
		}
		const empty = NO_BODY.has(status) || request.method === "HEAD";
		if (empty) response.resume();
		// As with fetch, an abort mid-body errors the body rather than ending it as if complete.
		const abort = () => response.destroy(signal.reason);
		signal?.addEventListener("abort", abort, { once: true });
		response.once("close", () => signal?.removeEventListener("abort", abort));
		return new Response(empty ? null : Readable.toWeb(response), {
			status,
			statusText: response.statusMessage,
			headers: responseHeaders,
		});
	}

	return async function pharaohFetch(input, init = {}) {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (loopbackExempt && LOOPBACK.has(url.hostname)) return globalThis.fetch(input, init);
		if (tooOld) throw refuse(tooOld);
		if (url.protocol !== "https:") throw refuse(notNegotiated(url.host));
		const request = new Request(input, init);
		const body = request.body ? Buffer.from(await request.arrayBuffer()) : null;
		// The caller's own signal: a Request's copy stops following it once the Request is collected.
		const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
		return send(request, body, signal ?? undefined, 0);
	};
}

/** fetch for every connection to Pharaoh. */
export const pharaohFetch = createPharaohFetch();
