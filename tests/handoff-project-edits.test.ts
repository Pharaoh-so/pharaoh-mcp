import { execFileSync } from "node:child_process";
import {
	chmodSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { readProjectEditProof } from "../src/handoff-project-edits.js";
import { resolveLocalCheckout } from "../src/local/scope.js";
import { handoffFixtureAnalyzer } from "./fixtures/memory-runtime.js";

function fixture() {
	const {
		analyzer: { reader },
	} = handoffFixtureAnalyzer();
	const home = mkdtempSync(join(realpathSync(tmpdir()), "handoff-project-proof-"));
	onTestFinished(() => rmSync(home, { recursive: true, force: true }));
	const a = join(home, "a");
	const b = join(home, "b");
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
	const repo = "example/made-up";
	const branch = "main";
	const remote = `https://github.com/${repo}.git`;
	git(home, "init", "-b", branch, a);
	git(a, "config", "user.email", "made-up@example.invalid");
	git(a, "config", "user.name", "Made-up fixture");
	git(a, "remote", "add", "origin", remote);
	for (const name of ["main.ts", "keep.txt", "remove.txt"])
		writeFileSync(join(a, name), "baseline");
	writeFileSync(join(a, ".gitignore"), "machine-only.txt\nnode_modules/\n");
	git(a, "add", ".");
	git(a, "commit", "-m", "fixture");
	const head = git(a, "rev-parse", "HEAD");
	git(home, "clone", "--no-local", a, b);
	git(b, "remote", "set-url", "origin", remote);
	const side = (root: string) => {
		const identity = resolveLocalCheckout(root, reader);
		if (identity.kind !== "checkout") throw new Error("Fixture checkout unavailable");
		const proof = (required: string[] = ["keep.txt"], changed = {}) =>
			readProjectEditProof(identity.checkout, reader, { repo, branch, head, ...changed }, required);
		return {
			proof,
			root,
			git: (...args: string[]) => git(root, ...args),
			write: (name: string, content: string) => writeFileSync(join(root, name), content),
		};
	};
	return { sender: side(a), receiver: side(b) };
}

if (process.platform === "win32") {
	it("cannot certify a project move on Windows", () => {
		expect(fixture().sender.proof()).toBeUndefined();
	});
} else {
	it("compares staged and saved bytes including a dirty index, tracked removals and untracked files", () => {
		const { sender, receiver } = fixture();
		sender.write("machine-only.txt", "ignored");
		const clean = sender.proof();
		expect(clean).toMatchObject({ paths: 4, changes: [] });
		expect(receiver.proof()).toEqual(clean);
		for (const side of [sender, receiver]) {
			side.write("main.ts", "staged");
			side.git("add", "main.ts");
			side.write("main.ts", "private working bytes");
		}
		const staged = sender.proof();
		expect(staged?.changes[0]).toMatchObject({ path: "main.ts" });
		expect(JSON.stringify(staged)).not.toContain("private working bytes");
		expect(receiver.proof()).toEqual(staged);
		receiver.git("restore", "--staged", "main.ts");
		expect(receiver.proof()).not.toEqual(staged);
		receiver.write("main.ts", "staged");
		receiver.git("add", "main.ts");
		expect(receiver.proof()).not.toEqual(staged);
		receiver.write("main.ts", "private working bytes");
		sender.git("rm", "remove.txt");
		expect(receiver.proof()).not.toEqual(sender.proof());
		receiver.git("rm", "remove.txt");
		const deleted = sender.proof();
		expect(deleted?.changes).toContainEqual({
			path: "remove.txt",
			head: expect.stringMatching(/^100644 /),
			index: null,
			saved: null,
		});
		expect(receiver.proof()).toEqual(deleted);
		sender.write("untracked.txt", "local");
		expect(receiver.proof()).not.toEqual(sender.proof());
		receiver.write("untracked.txt", "local");
		expect(receiver.proof()).toEqual(sender.proof());
		receiver.write("keep.txt", "different");
		expect(receiver.proof()).not.toEqual(sender.proof());
	}, 30_000);

	it("distinguishes mode-only work, clean requirements and missing saved tracked bytes", () => {
		const { sender, receiver } = fixture();
		const clean = sender.proof();
		const script = join(sender.root, "main.ts");
		chmodSync(script, 0o755);
		const executable = sender.proof();
		expect(executable?.changes[0].saved).toMatch(/^100755 /);
		expect(executable).not.toEqual(clean);
		sender.git("update-index", "--chmod=+x", "main.ts");
		expect(sender.proof()).not.toEqual(executable);
		rmSync(script);
		expect(sender.proof()?.changes[0].saved).toBeNull();
		expect(sender.proof()).not.toEqual(receiver.proof());
		expect(receiver.proof(["../main.ts"])).toBeUndefined();
	}, 15_000);

	it("proves historical references absent only after a confined read", () => {
		const { sender, receiver } = fixture();
		const clean = sender.proof([]);
		expect(clean).toMatchObject({ changes: [] });
		expect(sender.proof(["previous/name.ts"])).toEqual(clean);
		expect(receiver.proof(["previous/name.ts"])).toEqual(clean);
		mkdirSync(join(sender.root, "previous"));
		sender.write("previous/name.ts", "returned");
		expect(sender.proof(["previous/name.ts"])?.changes[0]?.path).toBe("previous/name.ts");
		sender.write("machine-only.txt", "ignored");
		expect(sender.proof(["machine-only.txt"])).toBeUndefined();
		expect(receiver.proof(["main.ts/name.ts"])).toBeUndefined();
	}, 15_000);

	it("refuses a sender-only nested Git repository unless the directory is ignored", () => {
		const { sender, receiver } = fixture();
		expect(receiver.proof()).toMatchObject({ changes: [] });
		sender.git("init", "-b", "main", "nested");
		sender.write("nested/main.ts", "untracked");
		expect(sender.git("ls-files", "--others", "--exclude-standard")).toBe("nested/");
		expect(sender.proof()).toBeUndefined();
		sender.write(".gitignore", "nested/\n");
		expect(sender.proof()?.changes[0]?.path).toBe(".gitignore");
	}, 15_000);

	it("refuses a sender-only symlinked ignore file even if its target is private", () => {
		const { sender, receiver } = fixture();
		expect(receiver.proof()).toMatchObject({ changes: [] });
		mkdirSync(join(sender.root, "sub"));
		symlinkSync("../keep.txt", join(sender.root, "sub/.gitignore"));
		expect(sender.git("ls-files", "--others", "--exclude-standard")).toBe("sub/.gitignore");
		expect(sender.proof()).toBeUndefined();
	}, 15_000);

	it("distinguishes intent-to-add from staged empty files even with both blobs present", () => {
		const { sender, receiver } = fixture();
		for (const side of [sender, receiver]) {
			side.write("empty.txt", "");
			side.git("hash-object", "-w", "empty.txt");
		}
		sender.git("add", "--intent-to-add", "empty.txt");
		receiver.git("add", "empty.txt");
		expect(sender.git("ls-files", "--stage")).toBe(receiver.git("ls-files", "--stage"));
		expect(sender.proof()).toBeUndefined();
		const staged = receiver.proof();
		expect(staged?.changes[0]).toMatchObject({ path: "empty.txt", head: null });
		sender.git("add", "empty.txt");
		expect(sender.proof()).toEqual(staged);
	}, 15_000);

	it("refuses unsafe files, a wrong identity, incomplete or unsupported reads", () => {
		const { sender, receiver } = fixture();
		for (const change of [{ head: "f".repeat(40) }, { repo: "another/repo" }, { branch: "other" }])
			expect(sender.proof([], change)).toBeUndefined();
		const target = join(receiver.root, "main.ts");
		rmSync(target);
		linkSync(join(sender.root, "main.ts"), target);
		for (const side of [sender, receiver]) {
			expect(side.git("status", "--porcelain")).toBe("");
			expect(side.proof()).toBeUndefined();
		}
		rmSync(target);
		receiver.write("main.ts", "baseline");
		expect(receiver.proof()).toMatchObject({ changes: [] });
		symlinkSync("keep.txt", join(sender.root, "alias.txt"));
		expect(sender.proof()).toBeUndefined();
		rmSync(join(sender.root, "alias.txt"));
		sender.write("main.ts", "x".repeat(1_000_001));
		expect(sender.proof()).toBeUndefined();
	}, 15_000);
	it("prunes only fully ignored dependencies and preserves explicitly included files", () => {
		const { sender, receiver } = fixture();
		mkdirSync(join(sender.root, "node_modules"));
		sender.write("node_modules/.gitignore", "x".repeat(1_000_001));
		sender.write("node_modules/required.txt", "project work");
		expect(sender.proof()).toEqual(receiver.proof());
		// A later edit to an ignored dependency must never write through to the other checkout.
		mkdirSync(join(receiver.root, "node_modules"));
		const shared = join(receiver.root, "node_modules/required.txt");
		linkSync(join(sender.root, "node_modules/required.txt"), shared);
		for (const side of [sender, receiver]) {
			expect(side.git("status", "--porcelain")).toBe("");
			expect(side.proof()).toBeUndefined();
		}
		rmSync(shared);
		symlinkSync(join(sender.root, "node_modules/required.txt"), shared);
		expect(receiver.git("status", "--porcelain")).toBe("");
		expect(receiver.proof()).toBeUndefined();
		rmSync(shared);
		symlinkSync(join(sender.root, "node_modules"), shared);
		expect(receiver.proof()).toBeUndefined();
		rmSync(shared);
		symlinkSync("../absent", shared);
		expect(receiver.proof()).toBeUndefined();
		rmSync(shared);
		symlinkSync("../main.ts", shared);
		expect(receiver.proof()).toEqual(sender.proof());
		rmSync(shared);
		expect(sender.proof()).toMatchObject({ changes: [] });
		rmSync(join(sender.root, "node_modules/.gitignore"));
		sender.write(".gitignore", "node_modules/*\n!node_modules/required.txt\n");
		expect(sender.proof()?.changes.map((entry) => entry.path)).toContain(
			"node_modules/required.txt",
		);
	}, 15_000);
}
