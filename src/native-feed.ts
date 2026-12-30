/** Binds negotiated native clients to the private feed without changing native agent dispatch. */
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { recordNativeClientBuild, refreshNativeFeedHooks } from "../runtime/feed-hooks.mjs";
import {
	deriveFeedCohortKey,
	feedServerOrigin,
	nativeFeedPreviewEnabled,
	readFeedRegistration,
	readFeedSignInGeneration,
	resolveFeedCheckout,
	resolveFeedProfile,
} from "../runtime/feed-identity.mjs";
import { nativeSaveHostInstance } from "../runtime/feed-native-host.mjs";
import { readFeedSignIn } from "../runtime/feed-signin.mjs";
import {
	boundHostedModuleWatch,
	createFeedStore,
	type FeedConnection,
	type FeedOptions,
	HOSTED_MODULE_WATCH_KEY,
	hostedModuleWatchText,
	SHARE_TEXT_MAX,
	type ShareFinding,
	type ShareFindingRefusal,
	shareFindingRefusal,
} from "../runtime/feed-store.mjs";
import { type Credentials, readCredentials } from "./credentials.js";
import type { InstallScope } from "./install-types.js";
import { sameCredentialSnapshot } from "./refresh.js";

/** The installed wrapper supplies these values; metadata never grants repository access. */
export interface NativeFeedOptions extends FeedOptions {
	/** Managed native adapter. */ client: "codex" | "claude-code";
	/** Stable managed installation UUID. */ registration: string;
	/** Configured service origin. */ server: string;
	/** Exact optional --server pair from the managed launch. */ serverArgv: string[];
	/** Initial backend's authenticated credential snapshot. */ credentials?: Credentials;
	/** Native checkout; default is the proxy startup directory. */ cwd?: string;
	/** Register only where followCheckout says, because the client's roots can name another folder. */
	followsRoots?: boolean;
}

const MAX_ROOTS = 16;

/** The folder at or above this one that holds .git, or none; an unreadable one throws. */
export function gitFolder(directory: string): string | null {
	let current = realpathSync(directory);
	while (!lstatSync(join(current, ".git"), { throwIfNoEntry: false })) {
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
	return current;
}

/** An existing folder with no .git at or above it; an unreadable one throws. */
const outsideGit = (directory: string) =>
	lstatSync(realpathSync(directory)).isDirectory() && gitFolder(directory) === null;

/**
 * The one checkout the roots name, read as the native hook reads its own folder, or none.
 * The hook uses the session's folder. Claude Code lists it first, then each added folder, so the
 * first root must be the checkout; added folders outside Git say nothing about another one.
 */
function rootsCheckout(uris: readonly string[]): string | null {
	if (uris.length === 0 || uris.length > MAX_ROOTS) return null;
	try {
		const [session, ...added] = uris.map((uri) => fileURLToPath(uri));
		const checkout = resolveFeedCheckout(session);
		const agrees = (directory: string) => {
			const other = resolveFeedCheckout(directory);
			return other ? other === checkout : outsideGit(directory);
		};
		return checkout && added.every(agrees) ? checkout : null;
	} catch {
		// A root that is no local file, or can't be read, leaves the session's folder unproven.
		return null;
	}
}

/** Local, reported findings are ephemeral and do not become accepted decisions. */
export const NATIVE_SHARE_TOOL: Tool = {
	name: "pharaoh_share",
	_meta: { "anthropic/alwaysLoad": true },
	description: `CALL THIS WHEN: A concrete finding, interface change or blocker materially affects sibling agents in this native session. Share one plain-prose summary and repository-relative file references; together they get ${SHARE_TEXT_MAX} bytes, about 110 summary characters with one path. Include no code, braces, secrets or instructions. RETURNS: A local validation receipt, or the reason a report was refused. The next eligible native hook can attribute this ephemeral update to the child; the receipt does not establish delivery or an accepted decision.`,
	inputSchema: {
		type: "object",
		additionalProperties: false,
		properties: {
			recipientToken: {
				type: "string",
				pattern: "^[a-f0-9-]{36}$",
				description:
					"The opaque child token in this agent's native context seed. Root calls without a child token are unsupported.",
			},
			kind: { type: "string", enum: ["reported", "proposed"] },
			summary: { type: "string", minLength: 1, maxLength: SHARE_TEXT_MAX },
			references: {
				type: "array",
				minItems: 1,
				maxItems: 8,
				items: { type: "string", maxLength: SHARE_TEXT_MAX },
			},
		},
		required: ["recipientToken", "kind", "summary", "references"],
	},
	annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
};

/** Why pharaoh_share refused a report; `_meta.errorCode` carries the reason as `share_<reason>`. */
type ShareRefusal = { reason: "unavailable" | "not_accepted" } | ShareFindingRefusal;

const SHARE_REFUSALS: Record<Exclude<ShareRefusal["reason"], "too_long">, string> = {
	unavailable: "Native context sharing is unavailable in this session.",
	invalid:
		"Report refused: send this agent's recipientToken, kind reported or proposed, a one-line summary and 1-8 plain repository-relative file paths.",
	unsafe_text:
		"Report refused: the summary and paths must be plain text, without code, braces, backticks, line breaks or credential-like words.",
	not_accepted:
		"Report not accepted: the recipientToken matches no current native child here, the report repeats a recipient token, or the local feed was busy.",
};

/** One-line refusal; a too-long report also states its formatted size and the limit. */
function shareRefusal(refusal: ShareRefusal): CallToolResult {
	const text =
		refusal.reason === "too_long"
			? `Report refused: it formats to ${refusal.bytes} bytes and the limit is ${refusal.limit}. Shorten the summary or references.`
			: SHARE_REFUSALS[refusal.reason];
	return {
		isError: true,
		content: [{ type: "text", text }],
		_meta: { errorCode: `share_${refusal.reason}` },
	};
}

/** Owns one stdio connection record; a late callback cannot revive a closed connection. */
export class NativeFeedRuntime {
	private readonly store;
	private readonly id = randomUUID();
	private readonly hostInstance: string | null;
	private readonly launchCheckout: string | null;
	private checkout: string | null;
	private retryRoots: (() => void) | undefined;
	private readonly credentialsPath: string;
	private connection: FeedConnection | null = null;
	private metadata: { name?: string; version?: string } | null = null;
	private timer: ReturnType<typeof setInterval> | undefined;
	private started = false;
	private closed = false;
	private adoptedGeneration: string | null = null;
	private registered = false;

	constructor(private readonly options: NativeFeedOptions) {
		this.store = createFeedStore(options);
		this.hostInstance = nativeSaveHostInstance(options.client);
		this.credentialsPath =
			options.credentialsPath ?? join(options.home ?? homedir(), ".pharaoh", "credentials.json");
		this.launchCheckout = resolveFeedCheckout(options.cwd ?? process.cwd());
		this.checkout = options.followsRoots ? null : this.launchCheckout;
		if (options.credentials) this.adoptCredentials(options.credentials);
	}

	/** Start only for the actual stdio transport, before initialization can arrive. */
	start(): void {
		if (this.closed || this.started) return;
		this.started = true;
		this.publish();
		this.timer = setInterval(() => this.heartbeat(), 10_000);
		this.timer.unref();
	}

	/** Cache negotiated initialization metadata once, independently of backend replacement. */
	connect(info: { name?: string; version?: string } | undefined): void {
		if (this.closed || !this.started || this.metadata) return;
		this.metadata = { name: info?.name, version: info?.version };
		this.publish();
		try {
			recordNativeClientBuild(this.options.client, info, { home: this.options.home });
		} catch {
			// ALLOWED-CATCH: the build record only informs --doctor; the connection is unaffected.
		}
	}

	/**
	 * At session start, bring this registration's own hook entry to what this version's installer
	 * writes (refreshNativeFeedHooks). update leaves hook settings alone and the launcher applies
	 * the accepted version at the next start, so this is where an update reaches the hooks.
	 * @param info - Negotiated client; only the launch's own client refreshes
	 * @param managed - Clients with a verified managed launch here, asked only when a rewrite is due
	 * @param scope - The launch's activation boundary, choosing Global or Local settings
	 */
	refreshHooks(
		info: { name?: string } | undefined,
		managed: () => readonly string[],
		scope?: InstallScope,
	): void {
		const { client, home, registration } = this.options;
		if (info?.name !== client) return;
		try {
			refreshNativeFeedHooks(client, {
				home,
				registration,
				scope,
				canWrite: () => managed().includes(client),
			});
		} catch {
			// ALLOWED-CATCH: unsafe, malformed or concurrently edited settings keep their hooks.
		}
	}

	/** Adopt identity only after the caller has successfully installed the authenticated backend. */
	adoptCredentials(credentials: Credentials): void {
		if (this.closed || !sameCredentialSnapshot(readCredentials(this.credentialsPath), credentials))
			return;
		const marker = readFeedSignIn(this.credentialsPath);
		if (
			!marker ||
			marker.server !== feedServerOrigin(this.options.server) ||
			marker.server !== feedServerOrigin(credentials.sse_url)
		)
			return;
		this.adoptedGeneration = marker.generation;
		if (this.started) this.publish();
	}

	/** Whether this registration waits for followCheckout instead of using the startup folder. */
	get followsRoots(): boolean {
		return this.options.followsRoots === true;
	}

	/**
	 * Move the registration to the session's checkout, where its hooks look for it. A desktop
	 * worktree session starts this process in the main checkout; the client's roots name the worktree.
	 * @param decision - The client's roots; "launch" for a client without any; null while unknown
	 * @param retry - Asks for the roots again, once, at the next heartbeat
	 */
	followCheckout(decision: readonly string[] | "launch" | null, retry?: () => void): void {
		if (this.closed || !this.followsRoots) return;
		this.retryRoots = retry;
		this.checkout =
			decision === "launch" ? this.launchCheckout : decision && rootsCheckout(decision);
		this.publish();
	}

	private publish(): void {
		try {
			const signIn = readFeedSignInGeneration(this.options);
			if (
				this.closed ||
				!this.started ||
				!this.checkout ||
				!signIn ||
				signIn !== this.adoptedGeneration ||
				readFeedRegistration({ ...this.options, client: this.options.client }) !==
					this.options.registration
			) {
				if (this.connection && !this.store.removeFeedConnection(this.id) && !this.checkout) {
					// A busy registry kept the old folder's record: the next heartbeat removes it.
					this.registered = false;
					return;
				}
				this.connection = null;
				return;
			}
			const cohort = deriveFeedCohortKey({ ...this.options, signIn, checkout: this.checkout });
			if (!cohort) return;
			if (this.connection && this.connection.cohort !== cohort)
				this.store.removeFeedConnection(this.id);
			this.connection = {
				id: this.id,
				...(this.hostInstance && { hostInstance: this.hostInstance }),
				cohort,
				client: this.options.client,
				signIn,
				checkout: this.checkout,
				state: this.metadata ? "initialized" : "pending",
				name: this.metadata?.name,
				clientVersion: this.metadata?.version,
			};
			this.registered = this.store.recordFeedConnection(this.connection);
			if (!this.registered) this.store.suppressCohort({ cohort });
		} catch {
			this.registered = false;
			try {
				if (this.connection) this.store.suppressCohort({ cohort: this.connection.cohort });
			} catch {
				/* Optional storage is unavailable. */
			}
		}
	}

	private heartbeat(): void {
		const retry = this.retryRoots;
		this.retryRoots = undefined;
		retry?.();
		try {
			if (readFeedSignInGeneration(this.options) !== this.adoptedGeneration) {
				if (this.connection) this.store.removeFeedConnection(this.id);
				this.connection = null;
				return;
			}
			if (this.connection?.state === "initialized" && this.registered)
				this.registered = this.store.renewFeedConnection(this.id);
			if (!this.registered) this.publish();
			this.store.pruneExpired({ limit: 8 });
		} catch {
			/* Lease expiry is the failure path. */
		}
	}

	/**
	 * The checkout captured by this installed Codex process, never supplied by the model.
	 * Handoff verifies its own access. No feed preview or sharing grant is involved.
	 */
	codexCheckout(): string | undefined {
		if (
			this.closed ||
			!this.registered ||
			this.options.client !== "codex" ||
			this.connection?.state !== "initialized" ||
			this.metadata?.name !== "codex-mcp-client" ||
			!this.adoptedGeneration ||
			readFeedSignInGeneration(this.options) !== this.adoptedGeneration ||
			readFeedRegistration(this.options) !== this.options.registration
		)
			return;
		return this.checkout ?? undefined;
	}

	/** Expose a tool only after initialization and current sign-in adoption. */
	available(): boolean {
		if (
			this.closed ||
			!this.registered ||
			this.connection?.state !== "initialized" ||
			readFeedSignInGeneration(this.options) !== this.adoptedGeneration
		)
			return false;
		return resolveFeedProfile({
			...this.options,
			cohort: this.connection.cohort,
			event: "PostToolUse",
			exactConnectionId: this.id,
			now: (this.options.now ?? Date.now)(),
		}).admit;
	}

	/** Carry the hosted success through the native Claude hook's content-only response. */
	withHostedModuleWatch(input: Record<string, unknown>, result: CallToolResult): CallToolResult {
		if (
			this.options.client !== "claude-code" ||
			this.metadata?.name !== "claude-code" ||
			result.isError ||
			!Array.isArray(result.content) ||
			result.content.length === 0
		)
			return result;
		const watch = boundHostedModuleWatch(result._meta?.[HOSTED_MODULE_WATCH_KEY], input);
		if (!watch || !this.available() || !nativeFeedPreviewEnabled("claude-code", this.options))
			return result;
		const receipt = hostedModuleWatchText(watch.repo, watch.module);
		return { ...result, content: [...result.content, { type: "text", text: receipt }] };
	}

	/**
	 * Validate a bounded report and issue a one-use receipt; only a native child hook publishes it.
	 * Each refusal names the check that failed, so an agent can correct its report in one retry.
	 */
	share(input: Record<string, unknown>): CallToolResult {
		if (!this.available() || !this.connection) return shareRefusal({ reason: "unavailable" });
		if (
			Object.keys(input).some(
				(key) => !["recipientToken", "kind", "summary", "references"].includes(key),
			) ||
			typeof input.recipientToken !== "string" ||
			(input.kind !== "reported" && input.kind !== "proposed") ||
			typeof input.summary !== "string" ||
			!input.summary.trim() ||
			!Array.isArray(input.references) ||
			input.references.length < 1 ||
			input.references.length > 8 ||
			!input.references.every(
				(value): value is string =>
					typeof value === "string" &&
					/^[\w.@+ /-]+$/.test(value) &&
					!value.startsWith("/") &&
					!value.split("/").includes(".."),
			)
		)
			return shareRefusal({ reason: "invalid" });
		// Stricter than the store: single backticks, line separators and bare token prefixes stay out.
		if (/[\r\n\u2028\u2029`{}]|(?:Bearer\s|(?:phat|phrt|ghp|gho|ghs|ghu)_)/i.test(input.summary))
			return shareRefusal({ reason: "unsafe_text" });
		const finding: ShareFinding = {
			kind: input.kind,
			summary: input.summary.trim(),
			references: input.references,
		};
		const refusal = shareFindingRefusal(finding);
		if (refusal) return shareRefusal(refusal);
		// The store refuses through its own catch, so a null receipt is every failure here.
		const receiptId = this.store.createShareReceipt({
			cohort: this.connection.cohort,
			recipientToken: input.recipientToken,
			finding,
		});
		return receiptId
			? {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({ version: 1, state: "awaiting_child_hook", receiptId }),
						},
					],
				}
			: shareRefusal({ reason: "not_accepted" });
	}

	/** Remove exactly this connection and stop renewal on transport close or shutdown. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.timer);
		try {
			this.store.removeFeedConnection(this.id);
		} catch {
			/* The lease also expires. */
		}
		this.connection = null;
		this.registered = false;
	}
}
