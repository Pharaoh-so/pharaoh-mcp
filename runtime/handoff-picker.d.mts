import type { Readable, Writable } from "node:stream";
import type { HandoffTaskRequest, HandoffTaskResult } from "./handoff-tasks.mjs";

type RunTasks = (request: HandoffTaskRequest) => Promise<HandoffTaskResult>;
interface Terminal {
	input: Readable & { isTTY?: boolean; isRaw?: boolean; setRawMode?(raw: boolean): unknown };
	output: Writable & { isTTY?: boolean; columns?: number; rows?: number };
}
export function pickHandoffTasks(
	page: HandoffTaskResult,
	run: RunTasks,
	terminal?: Terminal,
): Promise<HandoffTaskResult | undefined>;
export function runHandoffPicker(
	args: string[],
	run: RunTasks,
	terminal?: Terminal,
): Promise<number>;
