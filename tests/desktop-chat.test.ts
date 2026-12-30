/** When a desktop chat's own server asks to be listed again, and when a kept hosted list may answer. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatMessages, handleLocalWorktreeHook } from "../runtime/local-worktree-hook.mjs";
import { loadBundledCatalog } from "../src/catalog.js";
import type { Credentials } from "../src/credentials.js";
import * as desktop from "../src/desktop-chat.js";

const { AFTER_CONNECT_MS, followChat, keepHostedList, LONGEST_TURN_MS, TURN_MS } = desktop;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => vi.useRealTimers());

describe.skipIf(process.platform === "win32")("a desktop chat's notices", () => {
	const DAY = 24 * 60 * 60_000;
	let home: string;
	let stops: Array<() => void>;
	const event = (hook_event_name: string, more = {}) => {
		const input = { session_id: "chat-a", prompt_id: "p1", cwd: home, ...more, hook_event_name };
		const options = {
			home,
			client: "claude-code",
			binding: "made-up",
			resolveCheckout: () => ({}),
		};
		handleLocalWorktreeHook(input, options as never);
	};
	const reset = (names = ["SessionStart", "CwdChanged"], more = {}) => {
		const fields = { source: "compact", old_cwd: home, new_cwd: tmpdir(), ...more };
		for (const name of names) event(name, fields);
	};
	const prompt = (prompt_id: string) => event("UserPromptSubmit", { prompt_id });
	const rewrite = (change: (record: Record<string, unknown>) => object) => {
		const { directory, file } = chatMessages("chat-a", home) ?? {};
		const path = join(directory ?? "", file ?? "");
		writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")))));
	};
	const follow = (folder = home) => {
		const notify = vi.fn();
		stops.push(followChat("chat-a", notify, folder));
		return notify;
	};
	/** Notices sent while `ms` pass, after the file watch has had time to report. */
	const sent = async (notify: ReturnType<typeof vi.fn>, ms = 0) => {
		for (const end = performance.now() + 150; performance.now() < end; )
			await new Promise(setImmediate);
		vi.advanceTimersByTime(ms);
		const count = notify.mock.calls.length;
		notify.mockClear();
		return count;
	};

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "pharaoh-desktop-chat-"));
		stops = [];
		chatMessages("chat-a", home); // the folder an earlier chat made
	});
	afterEach(() => {
		for (const stop of stops) stop();
		rmSync(home, { recursive: true, force: true });
	});

	it("sends nothing in an idle chat after its two connection notices", async () => {
		const notify = follow();
		expect(await sent(notify, AFTER_CONNECT_MS[0] - 1)).toBe(0);
		expect(await sent(notify, 1)).toBe(1);
		expect(await sent(notify, DAY)).toBe(1);
		event("UserPromptSubmit", { session_id: "chat-b" });
		expect(await sent(notify, DAY)).toBe(0);
		prompt("p1");
		expect(await sent(notify)).toBe(1);
		event("Stop");
		reset();
		expect(await sent(notify, DAY)).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("repeats while a turn runs, and gives up on one that never ends", async () => {
		const notify = follow();
		await sent(notify, DAY);
		prompt("p1");
		expect(await sent(notify, 2 * TURN_MS)).toBe(3);
		reset();
		expect(await sent(notify, TURN_MS)).toBe(1);
		prompt("p2");
		expect(await sent(notify, DAY)).toBe(LONGEST_TURN_MS / TURN_MS);
		prompt("p3");
		expect(await sent(notify, TURN_MS)).toBe(2);
		// The one file another chat's record can share: with its own gone, this chat goes quiet.
		rewrite(() => ({ session: "another chat" }));
		expect(await sent(notify, DAY)).toBe(0);
	});

	it.each([
		[["SessionStart"]],
		[["CwdChanged"]],
		[["SessionStart", "CwdChanged"]],
	])("follows a turn to its end through %j without its id", async (names) => {
		const notify = follow();
		await sent(notify, DAY);
		prompt("p1");
		await sent(notify, LONGEST_TURN_MS / 2);
		reset(names, { prompt_id: undefined });
		event("Stop", { prompt_id: "p0" }); // an earlier turn's end, late
		expect(await sent(notify, TURN_MS)).toBe(1);
		event("Stop");
		expect(await sent(notify, DAY)).toBe(0);
		prompt("p2");
		await sent(notify, LONGEST_TURN_MS / 2);
		reset(names, { prompt_id: undefined });
		// The rest of the 12 hours, not another 12.
		expect(await sent(notify, DAY)).toBe(LONGEST_TURN_MS / TURN_MS / 2 - 1);
	});

	it("starts no timer on a record from an older hook, and still notices its messages", async () => {
		prompt("p1");
		rewrite(({ ended, message, ...older }) => older);
		const notify = follow();
		expect(await sent(notify, DAY)).toBe(AFTER_CONNECT_MS.length);
		rewrite((record) => ({ ...record, turn: "p2" }));
		expect(await sent(notify, DAY)).toBe(1);
	});

	it("follows a turn that began before it, and still sends its first notices without a folder", async () => {
		prompt("p1");
		expect(await sent(follow(), TURN_MS)).toBe(AFTER_CONNECT_MS.length + 1);
		writeFileSync(join(home, "file"), "");
		expect(await sent(follow(join(home, "file")), DAY)).toBe(AFTER_CONNECT_MS.length);
	});
});

describe("a kept hosted list", () => {
	const person = (github_login: string) => ({ github_login }) as Credentials;
	const connection = {};
	const start = async () => {
		const state = { now: { connection, signIn: person("one") } as object | undefined };
		const list = keepHostedList(() => state.now as never);
		const tools = (name: string) => [{ name }] as Tool[];
		const read = (name: string) => list.list(async () => tools(name)).then(([tool]) => tool.name);
		expect(await read("first")).toBe("first");
		return { state, list, read };
	};

	it("answers only soon after our own notice, for up to an hour", async () => {
		const { list, read } = await start();
		expect(await read("asked")).toBe("asked");
		list.noticed();
		expect(await read("new")).toBe("asked");
		vi.advanceTimersByTime(10_000);
		expect(await read("later")).toBe("later");
		vi.advanceTimersByTime(60 * 60_000);
		list.noticed();
		expect(await read("an hour on")).toBe("an hour on");
	});

	it.each([
		["another account", { connection, signIn: person("two") }],
		["a sign-out", undefined],
		["a reconnect or a hosted list change", { connection: {}, signIn: person("one") }],
	])("is dropped by %s, and doesn't come back", async (_, next) => {
		const { state, list, read } = await start();
		const before = state.now;
		state.now = next;
		list.noticed();
		expect(await read("theirs")).toBe("theirs");
		state.now = before;
		expect(await read("asked")).toBe("asked");
	});

	it("never keeps a failed read, a stand-in, or one whose account changed on the way", async () => {
		const { state, list, read } = await start();
		const bundled = loadBundledCatalog().tools;
		const change = async () => {
			state.now = { connection, signIn: person("two") };
			return [{ name: "one's" }] as Tool[];
		};
		for (const ask of [() => Promise.reject(new Error("down")), async () => bundled, change]) {
			await list.list(ask).catch(() => {});
			list.noticed();
			expect(await read("asked")).toBe("asked");
			vi.advanceTimersByTime(10_000);
		}
	});
});
