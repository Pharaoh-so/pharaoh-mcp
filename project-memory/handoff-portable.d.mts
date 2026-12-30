export type PortableEdits = "observed" | "none-observed-in-inspected-files" | "unknown";
export interface PortableBrief {
	version: 1;
	salt: string;
	repo: string;
	githubRepoId: number;
	branch: string;
	head: string;
	localEdits: PortableEdits;
	objective: string | null;
	reason: string | null;
	blocker: string | null;
	nextAction: string | null;
	refs: string[];
}
type GitIdentity = Pick<PortableBrief, "repo" | "githubRepoId" | "branch" | "head">;
type DestinationIdentity = Pick<GitIdentity, "repo" | "githubRepoId"> & {
	branch: string | null;
	head: string | null;
};
export const REQUEST_LIMIT: number;
export const REQUEST_CAUTION: string;
export function portableRequest<T>(task: T): T | string;
export function safePath(value: unknown): value is string;
export function newPortableSalt(): string;
export function savedWorkState(baseline: unknown): PortableEdits;
export function encodePortableBrief(brief: unknown): Buffer;
export function decodePortableBrief(bytes: Buffer): PortableBrief;
export function comparePortableCheckout(
	brief: GitIdentity,
	current: DestinationIdentity | null | undefined,
	sourceTreeVerified: boolean,
): "repo-mismatch" | "branch-mismatch" | "different-head" | "source-unverifiable" | "match";

export interface ProjectEditProof {
	digest: string;
	paths: number;
	changes: {
		path: string;
		head: string | null;
		index: string | null;
		saved: string | null;
	}[];
}

export interface ProjectNode
	extends Pick<PortableBrief, "objective" | "reason" | "blocker" | "nextAction" | "refs"> {
	id: string;
	parentId: string | null;
	blockedBy: string[];
	sourceClient?: "codex" | "claude-code";
	groupId?: string;
	interruptionId?: string;
	/** A finished task without an external result remains closed but cannot unblock a dependency. */
	pendingOperationId?: string;
	title: string;
	result:
		| { summary: string; reference: string | null; stage?: never; operationId?: never }
		| {
				summary: string;
				reference: string;
				stage: "local_commit" | "merged" | "published" | "live_verified";
				operationId: string;
		  }
		| null;
}

interface ProjectHeader extends Omit<GitIdentity, "head"> {
	version: 2;
	direction: "export" | "return";
	generation: number;
	predecessor: string | null;
	signer: string;
	signature: string;
}

export interface ProjectChallenge extends ProjectHeader {
	kind: "challenge";
	nonce: string;
	recipient?: string;
	assignment: string | null;
}

export interface ProjectCapsule extends ProjectHeader {
	kind: "project";
	assignment: string;
	destination: string;
	acknowledged?: string;
	recipient: string;
	head: string;
	edits: ProjectEditProof;
	nodes: ProjectNode[];
}

export function signProjectMove(
	draft: unknown,
	key: import("node:crypto").KeyObject,
): ProjectChallenge | ProjectCapsule;
export function encodeProjectMove(value: unknown): Buffer;
export function decodeProjectMove(bytes: Buffer): ProjectChallenge | ProjectCapsule;
