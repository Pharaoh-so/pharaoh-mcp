/** Breaks when an update leaves behind what a retired extra saved, or touches text the person changed. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureFeedRoot, feedRoot, writeFeedJSON } from "../runtime/feed-io.mjs";
import { cleanupInstallExtras } from "../src/install-skills.js";
import { removeRetiredExtras, retiredFlagNotice } from "../src/retired-extras.js";

let home: string;
let codex: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "pharaoh-retired-"));
	codex = join(home, "work", "AGENTS.md");
	mkdirSync(join(home, "work"));
	mkdirSync(join(home, ".pharaoh"), { mode: 0o700 });
	ensureFeedRoot({ home });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const saved = (name: string) => join(feedRoot({ home }), name);
const RECEIPT = "codex-native-delegation-v1-answer.json";
/** What `install --native-delegation` of 0.3.146 wrote, byte for byte. */
const block = (newline = "") =>
	`<!-- pharaoh-native-delegation-v1:start${newline} (managed by npx @pharaoh-so/mcp; --clean or --logout removes it) -->
In repos Pharaoh has mapped, consider native subagents only when the user's request, applicable instructions and client permissions allow delegation. Use Pharaoh's map to identify separate scopes. Delegate only when each part has a clear independent outcome and can proceed without conflicting changes. Keep small or coupled tasks in the current agent.
<!-- pharaoh-native-delegation-v1:end -->
`;
/** The person's instructions with the text in them, and the receipt that names the file. */
function delegated(text: string, answer: object = { version: 1, answer: "yes", path: codex }) {
	writeFileSync(codex, text);
	writeFeedJSON(feedRoot({ home }), RECEIPT, answer);
}

describe.skipIf(process.platform === "win32")("an update after an extra was retired", () => {
	it.each([
		["at the end", `Mine.\n${block()}`, "Mine.\n"],
		["after a line without a newline", `Mine.\n${block("+nl")}`, "Mine."],
		["with later lines below", `Mine.\n${block("+nl")}Below.\n`, "Mine.\nBelow.\n"],
		["already deleted by hand", "Mine.\n", "Mine.\n"],
	])("takes the delegation text back: %s", (_, before, after) => {
		delegated(before);
		removeRetiredExtras(home);
		expect(readFileSync(codex, "utf8")).toBe(after);
		expect(existsSync(saved(RECEIPT))).toBe(false);
		removeRetiredExtras(home);
		expect(readFileSync(codex, "utf8")).toBe(after);
	});

	it.each([
		["edited", `Mine.\n${block().replace("small or coupled", "small")}`],
		["joined to their last line", `Mine.${block("+nl")}`],
		["joined to a line with more below", `Mine.${block()}Below.\n`],
	])("keeps text someone %s, and --clean says what to delete", (_, edited) => {
		delegated(edited);
		removeRetiredExtras(home);
		expect(cleanupInstallExtras({ kind: "global" }, ["codex"], home)).toEqual([
			"Pharaoh could not safely remove its delegation text from the Codex instructions. Delete the pharaoh-native-delegation-v1 block by hand.",
		]);
		expect(readFileSync(codex, "utf8")).toBe(edited);
	});

	it.each([
		["a saved no", { version: 1, answer: "no" }, false],
		[
			"a receipt that names another kind of file",
			{ version: 1, answer: "yes", path: "/etc/x" },
			true,
		],
	])("opens no instructions for %s", (_, answer, kept) => {
		delegated(block(), answer);
		removeRetiredExtras(home);
		expect(readFileSync(codex, "utf8")).toBe(block());
		expect(existsSync(saved(RECEIPT))).toBe(kept);
	});

	it("forgets the preview's choices and leaves the other feed settings alone", () => {
		const gone = ["preview-claude-code.json", "preview-codex.json", "publication-attempts.json"];
		for (const name of [...gone, "choice-codex.json"])
			writeFeedJSON(feedRoot({ home }), name, { version: 1, enabled: false });
		removeRetiredExtras(home);
		expect(gone.filter((name) => existsSync(saved(name)))).toEqual([]);
		expect(existsSync(saved("choice-codex.json"))).toBe(true);
	});
});

it.each([
	[["install", "--scope", "global", "--native-delegation"], "delegation text was removed"],
	[["--enable-native-context-preview"], "context preview was removed"],
	[["--disable-native-context-preview", "--client", "codex"], "context preview was removed"],
	[["--enable-change-review", "--scope", "local"], "change review was removed"],
	[["--disable-change-review"], "change review was removed"],
	[["install", "--native-delegation", "--help"], null],
	[["install", "--scope", "global"], null],
])("answers %j in one line", (args, said) => {
	const notice = retiredFlagNotice(args);
	if (said === null) return expect(notice).toBeNull();
	expect(notice).toContain(said);
	expect(notice).not.toContain("\n");
});
