/**
 * Claude's desktop app runs its own copy of Pharaoh beside each Code chat's, under the same name.
 * Claude Code sometimes replaces the chat's whole Pharaoh list with that copy's, and drops the tools
 * only the chat's own server has. A notice from the chat's server merges both lists again. This
 * server can't see a drop, so it sends one at the times that repaired the drops in real logs.
 */
import { watch } from "node:fs";
import { homedir } from "node:os";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { chatMessages } from "../runtime/local-worktree-hook.mjs";
import { loadBundledCatalog } from "./catalog.js";
import type { Credentials } from "./credentials.js";
import { sameSignIn } from "./memory-hint.js";

/** After connecting: once the first list is merged, and again for an app that finishes late. */
export const AFTER_CONNECT_MS = [3_000, 10_000];
/** While a turn runs, since a long one brings no new message. */
export const TURN_MS = 5 * 60_000;
/** A turn whose end no hook recorded, as when the person interrupts it. */
export const LONGEST_TURN_MS = 12 * 60 * 60_000;

/**
 * Call `notify` after connecting, on each of this chat's messages and every few minutes of a turn.
 * @param chat - The chat's native id; another chat's message is never reported
 * @param notify - Tells Claude Code to read this server's tools again
 * @returns Stops all of it. Between turns nothing runs but one file watch
 */
export function followChat(chat: string, notify: () => void, home = homedir()): () => void {
	let look = () => false;
	let turn: NodeJS.Timeout | undefined;
	let close = () => {};
	try {
		const messages = chatMessages(chat, home);
		if (messages) {
			let seen: string | undefined;
			/** Follow the hook's record; true for a message not seen before. */
			look = () => {
				const now = messages.latest();
				// Only a hook that also records a turn's end starts the timer.
				if (now?.ended !== false || now.message !== seen) {
					clearInterval(turn);
					turn = undefined;
				}
				if (!now || now.ended || now.message === seen) return false;
				seen = now.message;
				if (now.ended === undefined) return true;
				const since = Date.now();
				turn = setInterval(() => {
					// Also catches an end the watch missed.
					look();
					if (Date.now() - since >= LONGEST_TURN_MS) clearInterval(turn);
					else if (turn) notify();
				}, TURN_MS);
				turn.unref();
				return true;
			};
			const watcher = watch(messages.directory, { persistent: false }, (_, name) => {
				if (name === messages.file && look()) notify();
			});
			close = () => watcher.close();
			watcher.on("error", close);
			look();
		}
	} catch {
		// ALLOWED-CATCH: without the hook's record, the notices after connecting still go out.
	}
	// macOS can miss a change made at the instant a watch starts, so each looks again first.
	const connected = AFTER_CONNECT_MS.map((ms) =>
		setTimeout(() => {
			look();
			notify();
		}, ms).unref(),
	);
	return () => {
		for (const timer of [...connected, turn]) clearTimeout(timer);
		close();
	};
}

/** What a hosted list belongs to: one connection to the hosted server, and one sign-in. */
export interface ListOwner {
	readonly connection: object;
	readonly signIn: Credentials;
}

const KEPT_MS = 60 * 60_000;
/** How soon the client reads the list again after a notice. */
const REREAD_MS = 10_000;

/**
 * Answer the re-read after one of our own notices from the last hosted list, in memory only, so the
 * notices cost the hosted server nothing. The list names the account's repos: it is never used for
 * another sign-in or connection, and a failed or changed read drops it.
 * @param owner - Who a list read now belongs to; undefined when lists aren't kept
 */
export function keepHostedList(owner: () => ListOwner | undefined) {
	let kept: { tools: Tool[]; owner: ListOwner; until: number } | undefined;
	let noticed = Number.NEGATIVE_INFINITY;
	const same = (one: ListOwner, other = owner()) =>
		other?.connection === one.connection && sameSignIn(other.signIn, one.signIn);
	return {
		noticed() {
			noticed = Date.now();
		},
		async list(ask: () => Promise<Tool[]>): Promise<Tool[]> {
			const now = Date.now();
			if (kept && now < kept.until && now - noticed < REREAD_MS && same(kept.owner))
				return kept.tools;
			kept = undefined;
			const asker = owner();
			const tools = await ask();
			// The bundled list stands in for a hosted one that couldn't be read.
			if (asker && tools !== loadBundledCatalog().tools && same(asker))
				kept = { tools, owner: asker, until: now + KEPT_MS };
			return tools;
		},
	};
}
