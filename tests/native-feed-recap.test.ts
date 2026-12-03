import { describe, expect, it } from "vitest";
import { canonicalRecapTool, summarizeFeedRuns } from "../runtime/feed-recap.mjs";

describe("native session recap disclosure", () => {
	it("maps supported names without exposing other tools or user-provided strings", () => {
		expect(canonicalRecapTool("exec_command")).toBe("shell");
		expect(canonicalRecapTool("Bash")).toBe("shell");
		expect(canonicalRecapTool("mcp__pharaoh__pharaoh_share")).toBe("pharaoh_share");
		for (const name of [
			null,
			"pharaoh_share",
			"mcp__other__pharaoh_share",
			"mcp__pharaoh__unknown",
			"__proto__",
			"echo command contents",
		])
			expect(canonicalRecapTool(name)).toBeUndefined();
	});
	it("distinguishes no recent authenticated capture from a measured zero", () => {
		for (const state of [
			null,
			{},
			{ recap: { runs: [] } },
			{
				proofIdentity: "f".repeat(64),
				revision: "121bcd34",
				recap: { scope: "f".repeat(64), runs: [] },
			},
		])
			expect(summarizeFeedRuns(state, Date.now(), null)).toEqual({ coverage: "unknown", runs: [] });
	});
});
