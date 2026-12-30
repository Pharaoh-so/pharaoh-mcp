import type { memoryEgressDecision } from "./local.mjs";

export const PROJECT_MEMORY_ORIGIN: "https://mcp.pharaoh.so";
export const REFUSAL_PATIENCE_MS: number;
export function tryCredentialLock(path: string, owner: string): (() => void) | null;
export class PilotError extends Error {
	constructor(message: string, rejected?: boolean, status?: number);
	readonly rejected: boolean;
	readonly status: number | undefined;
	readonly retryAfterMs?: number;
	readonly mirrorFailure?: "conflict" | "full";
	/** A 403 about the person's Memory switch: true for off, false for a plan's lock. */
	readonly memoryOff?: boolean;
}

type RequestCredentials = { access_token: string; expires_at?: string; sse_url?: string };
type MemoryCredentials = Required<RequestCredentials>;
type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
type RefreshHelper<Credentials = MemoryCredentials> = {
	originBoundRefresh(server: string): {
		load(): Promise<{ ok: true; creds: Credentials } | { ok: false }>;
	};
};

export function refreshHelper(): Promise<RefreshHelper>;

type DiagnosticControl = { enabled: boolean; generation: string; policyVersion: string };
type DiagnosticPolicy = {
	enabled: boolean;
	contentEnabled: boolean;
	policyVersion: string;
	retentionDays: number;
	generation?: string;
	noticeSentAt: string | null;
	effectiveAt: string | null;
	noticeSatisfied: boolean;
	noticeReady: boolean;
	disabledReason: string | null;
};
type Readiness = {
	revision: string | null;
	diagnosticsPolicy?: DiagnosticPolicy;
	diagnosticsControl?: DiagnosticControl | null;
};

export function requestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal;

export function requestMemoryReadiness<Metadata extends boolean = false>(
	repo: string,
	credentials?: MemoryCredentials | null,
	deadline?: number,
	clientName?: string,
	metadata?: Metadata,
	home?: string,
	limit?: number,
	signal?: AbortSignal,
): Promise<(Metadata extends true ? Readiness : string | null) | undefined>;

export function refusedMemoryOff(response: Response): Promise<boolean | undefined>;

export function requestMemoryPolicy(
	repo: string,
	credentials?: MemoryCredentials | null,
	deadline?: number,
	clientName?: string,
	home?: string,
): Promise<(DiagnosticPolicy & { control?: DiagnosticControl | null }) | undefined>;

export function requireMemoryEgress(...args: Parameters<typeof memoryEgressDecision>): void;

type MemoryRecord = { id: string } & Record<string, unknown>;
type MemoryAnswers = {
	recall: { records: MemoryRecord[] } & Record<string, unknown>;
	anchored: { records: MemoryRecord[] };
	forget: { forgotten: boolean };
	expand: { record: MemoryRecord; current: { version: number; status: string } } & Record<
		string,
		unknown
	>;
	capture: { record: { id: string; status: unknown; version?: number } } & Record<string, unknown>;
};
export function requestMemory<Operation extends string>(
	operation: Operation,
	payload: unknown,
	options?: {
		fetcher?: Fetcher;
		helper?: RefreshHelper<RequestCredentials>;
		credentials?: RequestCredentials;
		guard?: (current: MemoryCredentials) => void;
		client?: string;
		binding?: Parameters<typeof memoryEgressDecision>[0];
		home?: string;
		timeoutMs?: number;
	},
): Promise<Operation extends keyof MemoryAnswers ? MemoryAnswers[Operation] : unknown>;

/** Content-free receipt for this actor's current mapped-repository access. */
export interface HandoffAuthority {
	actor: number;
	tenantId: string;
	installationId: number;
	githubRepoId: number;
	repoAccessEpoch: number;
	canOpen: boolean;
}

export class HandoffAuthorityRevoked extends PilotError {
	constructor();
	readonly rejected: true;
	readonly status: 404;
}

type HandoffPacing = { home: string; rateClock?(): number; launchId?: string };
export class HandoffPublicationDeferred extends Error {}

interface HandoffResumeRecovery {
	deadline: number;
	signal: AbortSignal;
	arm?(): boolean;
	/** A shared prompt lock already pinned the checkout before this request. */
	armed?: boolean;
	refresh(): Promise<boolean>;
	canDebit(): boolean;
	optional?: boolean;
}
export function handoffWindowDelay(
	pacing: HandoffPacing,
	count?: number,
	background?: boolean,
): number;
export function reserveHandoffLaunch(
	pacing: HandoffPacing,
	launchId: string,
	count: number,
): boolean;
export function releaseHandoffLaunch(pacing: HandoffPacing, launchId: string): void;

export function requestHandoffAuthority(
	repo: string,
	credentials: MemoryCredentials,
	options?: {
		server?: string;
		fetcher?: Fetcher;
		timeoutMs?: number;
		background?: boolean;
		home?: string;
		rateClock?(): number;
		launchId?: string;
		recovery?: HandoffResumeRecovery;
		/** One hook's limit on waiting after a refusal. `end` is set at its first pause. */
		patience?: { end?: number };
		canSend?(): boolean;
		/** Records a refusal for this home without joining its request window. */
		denialHome?: string;
		signal?: AbortSignal;
	},
): Promise<HandoffAuthority>;

export function handoffDeniedAt(home: string): number;

type HandoffMetadataOptions = {
	recovery?: HandoffResumeRecovery;
	home?: string;
	rateClock?(): number;
	launchId?: string;
	server?: string;
	fetcher?: Fetcher;
	timeoutMs?: number;
	background?: boolean;
	canSend(): boolean;
};

export interface HandoffReceipt {
	expiresAt: number;
	mac: string;
}

export function requestHandoffReceipt(
	repo: string,
	authority: Omit<HandoffAuthority, "canOpen">,
	digest: string,
	receiptOrNull: HandoffReceipt | null,
	credentials: MemoryCredentials,
	options: HandoffMetadataOptions,
): Promise<HandoffReceipt>;

export function requestHandoffMirror(
	repo: string,
	authority: Omit<HandoffAuthority, "canOpen">,
	manifest: { installationRef: string; sequence: number; taskIds: string[] },
	credentials: MemoryCredentials,
	options: HandoffMetadataOptions,
): Promise<{ status: "mirrored" | "unchanged" | "stale" }>;

export function requestHandoffCount(
	repo: string,
	authority: Omit<HandoffAuthority, "canOpen">,
	localTaskIds: string[],
	credentials: MemoryCredentials,
	options: HandoffMetadataOptions,
): Promise<{ count: number; overlap: number }>;
