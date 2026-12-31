import type { PortableBrief } from "../project-memory/handoff-portable.mjs";
import type { MoveSession } from "./handoff-move-command.mjs";

type EditableBrief = Pick<
	PortableBrief,
	"objective" | "reason" | "blocker" | "nextAction" | "refs"
>;
type Operation = "import" | "export";
type ProjectOperation = "challenge" | "export" | "return" | "retry" | "import";
export interface MoveOperator {
	approveRecovery?(summary: {
		pin: string;
		repo: string;
		branch: string;
		head: string;
	}): Promise<boolean>;
	approveProject?(operation: ProjectOperation, bytes: Buffer): Promise<boolean>;
	available?: boolean;
	edit(draft: EditableBrief): Promise<EditableBrief | null>;
	approve(operation: Operation, bytes: Buffer): Promise<boolean>;
	notice?(message: string): void;
	close?(): void;
}
interface NoTerminal {
	available: false;
	notice(message: string): void;
	close?: undefined;
}
export type MoveResult =
	| { status: "recovered"; pin: string }
	| { status: "imported"; pin: string }
	| {
			status: "imported";
			pin?: string;
			ref: string;
			state: "ready" | "blocked" | "complete" | "retired" | "parked";
	  }
	| {
			status:
				| "exported"
				| "challenge"
				| "wrong-destination"
				| "wrong-sender"
				| "proof-unavailable"
				| "edits-mismatch"
				| "stale"
				| "already-parked"
				| "in-flight"
				| "recovery-blocked"
				| "recovery-stale"
				| "cancelled"
				| "choose-client"
				| "no-branch"
				| "rebasing"
				| "terminal-required"
				| "invalid-brief"
				| "file-unavailable"
				| "source-unverifiable"
				| "different-head"
				| "repo-mismatch"
				| "branch-mismatch"
				| "original-required"
				| "expired"
				| "retired"
				| "limit"
				| "busy"
				| "missing"
				| "unavailable";
	  };
export function createMoveOperator(): MoveOperator | NoTerminal;
export function runHandoffMove(
	options: {
		access(): Promise<MoveSession>;
		operator: MoveOperator | NoTerminal;
	} & (
		| { operation: "recover"; pin: string }
		| ({ path: string } & (
				| { operation: "export"; pin: string }
				| { operation: "import" }
				| {
						operation: "project";
						project: ProjectOperation;
						pin?: string;
						from?: string;
						request?: string;
				  }
		  ))
	),
): Promise<MoveResult>;
