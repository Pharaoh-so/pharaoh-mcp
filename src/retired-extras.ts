/**
 * Extras that were optional, never turned on by default, and are gone. An update takes back
 * what they left on this machine: their saved choices, and the text they added to the
 * person's own instruction files. A block someone edited is theirs and stays.
 */
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	renameSync,
	rmSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { feedLock, feedRoot, readFeedJSON, removeFeedFile } from "../runtime/feed-io.mjs";
import { PACKAGE_NAME } from "./version.js";

type Client = "claude-code" | "codex";

const DELEGATION = "pharaoh-native-delegation-v1";
/** The block `install --native-delegation` added, byte for byte; `+nl` says it added the newline before it too. */
const delegationBlock = (addedNewline: boolean) =>
	`<!-- ${DELEGATION}:start${addedNewline ? "+nl" : ""} (managed by npx ${PACKAGE_NAME}; --clean or --logout removes it) -->
In repos Pharaoh has mapped, consider native subagents only when the user's request, applicable instructions and client permissions allow delegation. Use Pharaoh's map to identify separate scopes. Delegate only when each part has a clear independent outcome and can proceed without conflicting changes. Keep small or coupled tasks in the current agent.
<!-- ${DELEGATION}:end -->
`;

/** An instruction file is a few KB; a bigger one was never written to, so it's never changed. */
const INSTRUCTION_CAP = 64 * 1024;

/** The arguments that named a retired extra, and what each now says. */
const RETIRED_FLAGS: [flag: RegExp, notice: string][] = [
	[
		/^--native-delegation$/,
		"Pharaoh: the native delegation text was removed because it didn't help in our tests. Run the install again without --native-delegation.",
	],
	[
		/^--(?:enable|disable)-native-context-preview$/,
		"Pharaoh: the native context preview was removed because it didn't help in our tests. Notices about changed files still work.",
	],
];

/** What a retired flag among `args` now says; null when there is none, or help was asked for. */
export function retiredFlagNotice(args: readonly string[]): string | null {
	if (args.includes("--help") || args.includes("-h")) return null;
	return RETIRED_FLAGS.find(([flag]) => args.some((arg) => flag.test(arg)))?.[1] ?? null;
}

/**
 * Take back what the retired extras left. Runs at every start, before any sign-in check: it
 * only reads and removes Pharaoh's own state on this machine. Never throws, and says nothing:
 * what can't be removed now is tried again at the next start, and --clean reports it.
 *
 * @param home - Home directory override (defaults to os.homedir()).
 */
export function removeRetiredExtras(home = homedir()): void {
	for (const client of ["claude-code", "codex"] as const) removeDelegationText(client, home);
	// The preview's choice per client, and its record of when it last asked the server.
	for (const name of ["preview-claude-code", "preview-codex", "publication-attempts"]) {
		try {
			const path = join(feedRoot({ home }), `${name}.json`);
			if (lstatSync(path, { throwIfNoEntry: false })) removeFeedFile(path);
		} catch {
			// ALLOWED-CATCH: nothing reads these any more; a copy that stays does nothing.
		}
	}
}

const sameFile = (left: Stats | undefined, right: Stats | undefined) =>
	left?.dev === right?.dev &&
	left?.ino === right?.ino &&
	left?.size === right?.size &&
	left?.ctimeMs === right?.ctimeMs &&
	left?.mtimeMs === right?.mtimeMs;

/** Read the exact UTF-8 bytes and identity of an owned regular instruction file. */
function readInstructions(path: string): { text: string; file?: Stats } {
	const file = lstatSync(path, { throwIfNoEntry: false });
	if (!file) return { text: "" };
	if (!file.isFile() || file.uid !== process.getuid?.() || file.size > INSTRUCTION_CAP)
		throw new Error("Unsafe instruction file.");
	const fd = openSync(
		path,
		constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
	);
	try {
		if (!sameFile(file, fstatSync(fd))) throw new Error("Instruction file changed.");
		const bytes = Buffer.alloc(file.size + 1);
		let length = 0;
		while (length < bytes.length) {
			const count = readSync(fd, bytes, length, bytes.length - length, null);
			if (count === 0) break;
			length += count;
		}
		if (length !== file.size || !sameFile(file, lstatSync(path, { throwIfNoEntry: false })))
			throw new Error("Instruction file changed.");
		return {
			text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
				bytes.subarray(0, length),
			),
			file,
		};
	} finally {
		closeSync(fd);
	}
}

/** Swap in `text` for the file just read, unless it or its folder changed since. */
function replaceInstructions(
	path: string,
	before: { text: string; file?: Stats },
	text: string,
): void {
	const directory = dirname(path);
	const parent = lstatSync(directory);
	if (!before.file || !parent.isDirectory() || parent.uid !== process.getuid?.())
		throw new Error("Unsafe instruction folder.");
	const temporary = join(directory, `.pharaoh-instruction-${randomUUID()}.tmp`);
	try {
		const fd = openSync(temporary, "wx", 0o600);
		try {
			writeFileSync(fd, text);
			fchmodSync(fd, before.file.mode & 0o777);
		} finally {
			closeSync(fd);
		}
		const current = lstatSync(directory);
		const after = readInstructions(path);
		if (
			current.dev !== parent.dev ||
			current.ino !== parent.ino ||
			!sameFile(before.file, after.file) ||
			after.text !== before.text
		)
			throw new Error("Instructions changed.");
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** `text` without the delegation block; null when what's left of it was edited or repeated. */
function withoutDelegationBlock(text: string): string | null {
	let rest = text;
	for (const addedNewline of [false, true]) {
		const block = delegationBlock(addedNewline);
		const at = rest.indexOf(block);
		// Joined to the person's own line, it counts as edited: taking it out would change that line.
		if (at < 0 || (at > 0 && rest[at - 1] !== "\n")) continue;
		const through = at + block.length;
		// The newline before the block is Pharaoh's only while nothing was written after it.
		const from = addedNewline && at > 0 && through === rest.length ? at - 1 : at;
		rest = rest.slice(0, from) + rest.slice(through);
		break;
	}
	return rest.includes(`<!-- ${DELEGATION}:`) ? null : rest;
}

/** The file the delegation text went into, from its receipt; null when the person said no. */
function delegationPath(client: Client, receipt: string): string | null {
	const answer = readFeedJSON(receipt, 4_096) as {
		version?: unknown;
		answer?: unknown;
		path?: unknown;
	} | null;
	if (answer?.version === 1 && answer.answer === "no") return null;
	const names = client === "codex" ? ["AGENTS.md", "AGENTS.override.md"] : ["CLAUDE.md"];
	const path = answer?.path;
	if (
		answer?.version !== 1 ||
		answer.answer !== "yes" ||
		typeof path !== "string" ||
		!isAbsolute(path) ||
		resolve(path) !== path ||
		!names.some((name) => join(dirname(path), name) === path)
	)
		throw new Error("Could not verify the recorded instructions file.");
	return path;
}

/**
 * Remove the retired delegation text from the instruction file its receipt names, then the
 * receipt. Never throws.
 *
 * @returns What to tell the person when the text had to stay; null when it's gone.
 */
export function removeDelegationText(client: Client, home: string): string | null {
	try {
		const root = feedRoot({ home });
		const receipt = join(root, `${client}-native-delegation-v1-answer.json`);
		if (!lstatSync(receipt, { throwIfNoEntry: false })) return null;
		const done = feedLock(
			root,
			() => {
				const path = delegationPath(client, receipt);
				if (path) {
					const before = readInstructions(path);
					const text = withoutDelegationBlock(before.text);
					if (text === null) throw new Error("The recorded instructions were edited.");
					if (text !== before.text) replaceInstructions(path, before, text);
				}
				removeFeedFile(receipt);
				return true;
			},
			`${client}-native-delegation.lock`,
		);
		if (done) return null;
		throw new Error("Another Pharaoh process is removing it.");
	} catch {
		// ALLOWED-CATCH: the person's own file is never forced; the caller says what's left.
		return `Pharaoh could not safely remove its delegation text from the ${client === "codex" ? "Codex" : "Claude Code"} instructions. Delete the ${DELEGATION} block by hand.`;
	}
}
