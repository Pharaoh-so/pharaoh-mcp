#!/usr/bin/env -S pnpm exec vitest run
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runEvent, temporaryHome } from "./fixtures/handoff-install.js";

it("kills a stuck Handoff hook at five seconds and replaces its slot", () => {
	const cwd = temporaryHome();
	const hook = join(cwd, "hook.mjs");
	writeFileSync(
		hook,
		`
		import { writeFileSync } from "node:fs";
		export default async function run(turn) {
			if (!turn) {
				writeFileSync("stuck", String(process.pid));
				await new Promise(() => {});
			}
			process.stdout.write(JSON.stringify({ turn, pid: process.pid }));
		}
	`,
	);
	const send = (turn: number) => runEvent([hook], turn, { cwd, timeout: 5_000 });
	expect(() => send(0)).toThrow("The hook process ended early (no answer in 5000 ms)");
	const stuck = Number(readFileSync(join(cwd, "stuck"), "utf8"));
	expect(stuck).toBeGreaterThan(0);
	expect(() => process.kill(stuck, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
	// Three hosts take turns. Only the third successful reply reuses the killed host's slot.
	const pids = new Set([stuck]);
	for (const turn of [1, 2, 3]) {
		const reply = send(turn);
		expect(reply).toEqual({ turn, pid: expect.any(Number) });
		pids.add(reply.pid);
	}
	expect(pids.size).toBe(4);
});
