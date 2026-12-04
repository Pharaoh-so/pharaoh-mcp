/** The only key-exchange group a connection to Pharaoh offers. */
export const PQ_GROUP: "X25519MLKEM768";

/** Why this runtime can't reach Pharaoh (its OpenSSL predates 3.5), or null when it can. */
export function runtimeRefusal(openssl?: string, node?: string): string | null;

/** The runtime's OpenSSL version and whether the hop to `server` is hybrid post-quantum. */
export function pharaohHop(server: string, openssl?: string): { openssl: string; hybrid: boolean };

/** A request the proxy refused before sending anything: no hybrid key exchange was possible. */
export class PostQuantumRefused extends Error {
	constructor(message: string, cause?: unknown);
	readonly code: "PHARAOH_PQ_REFUSED";
}

/** Build a fetch for Pharaoh's origins; production uses `pharaohFetch`. */
export function createPharaohFetch(options?: {
	/** OpenSSL version to check (the runtime's by default). */
	openssl?: string;
	/** Extra trusted certificates. */
	ca?: string | Buffer | Array<string | Buffer>;
	/** Whether loopback servers skip the hybrid requirement (default true). */
	loopbackExempt?: boolean;
	/** Where the one-line refusals go (stderr by default). */
	notice?: (line: string) => void;
	/** How long a new connection may take to finish its hybrid handshake (10 s by default). */
	handshakeMs?: number;
	/** How long a request or response may go without a byte (300 s by default). */
	idleMs?: number;
}): typeof fetch;

/** fetch for every connection to Pharaoh. */
export const pharaohFetch: typeof fetch;
