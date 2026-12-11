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
export function newPortableSalt(): string;
export function savedWorkState(baseline: unknown): PortableEdits;
export function encodePortableBrief(brief: unknown): Buffer;
export function decodePortableBrief(bytes: Buffer): PortableBrief;
export function comparePortableCheckout(
	brief: GitIdentity,
	current: DestinationIdentity | null | undefined,
	sourceTreeVerified: boolean,
): "repo-mismatch" | "branch-mismatch" | "different-head" | "source-unverifiable" | "match";
