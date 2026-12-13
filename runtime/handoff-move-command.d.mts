import type { HandoffScope } from "../project-memory/handoff-store.mjs";
import type { HandoffReceipt } from "../project-memory/memory-api.mjs";
import type { HandoffEvidence } from "../src/local/handoff-evidence.js";
import type { LocalWorktreeAnalysis } from "./local-worktree-hook.mjs";

export interface MoveSession {
	home: string;
	taskScope: HandoffScope;
	generation: string;
	current(): boolean;
	withConsent<T>(action: () => T): T | false | undefined;
	identity():
		| {
				root: string;
				repo: string;
				githubRepoId: number;
				branch: string | null;
				head: string | null;
				worktreeId: string;
				gaps: readonly string[];
		  }
		| undefined;
	sourceTreeVerified(head: string): boolean;
	capture(): Promise<HandoffEvidence>;
	receipt(digest: string, proof: HandoffReceipt | null): Promise<HandoffReceipt>;
}
interface MoveDependencies {
	analysis: LocalWorktreeAnalysis;
	entry: string;
	version?: string;
	viaLauncher?: boolean;
	home?: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	client?: string;
	server?: string;
	fetcher?: typeof fetch;
}
export function createHandoffMoveAccess(deps: MoveDependencies): () => Promise<MoveSession>;
export function createHandoffCatalogAccess(
	deps: MoveDependencies,
): () => Promise<import("./handoff.mjs").HandoffManagerSession>;
export function runHandoffTaskCommand(args: string[], deps: MoveDependencies): Promise<number>;
export function runHandoffMoveCommand(args: string[], deps: MoveDependencies): Promise<number>;
export function runHandoffManagerCommand(args: string[], deps: MoveDependencies): Promise<number>;
