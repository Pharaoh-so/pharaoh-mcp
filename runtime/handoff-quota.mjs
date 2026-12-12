/** Optional local Claude status-line observation. The existing command keeps its byte streams. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { memoryClientRoot } from "../project-memory/client-settings.mjs";
import { conversationMemoryBinding, shellWord } from "../project-memory/local.mjs";
import { nativeIdentifier } from "./runtime-native.mjs";
import {
	ensurePrivateDirectory,
	readRuntimeJSON,
	runtimeLock,
	writeRuntimeJSON,
} from "./runtime-storage.mjs";

const STATUS_BYTES = 65_536;
const QUOTA_AGE_MS = 120_000;
const MAX_LEDGER_ROWS = 64;
const QUOTA_LEDGER_BYTES = 24_576;
const LOW_REMAINING_PERCENT = 10;
const REF = /^[a-f0-9]{64}$/;
const WINDOWS = { five_hour: 5 * 60 * 60_000, seven_day: 7 * 24 * 60 * 60_000 };
export const QUOTA_MARKER = "--handoff-quota";
export const QUOTA_PROBE = "--handoff-quota-probe";
export const QUOTA_READY = "pharaoh-handoff-quota-v1";

function executableScript(path) {
	let fd;
	try {
		accessSync(path, constants.X_OK);
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		if (!fstatSync(fd).isFile()) return false;
		const marker = Buffer.alloc(2);
		return readSync(fd, marker, 0, 2, 0) === 2 && marker.toString() === "#!";
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** Resolve a bare POSIX incumbent exactly as the native shell would expand it. */
export function claudeQuotaIncumbent(command, home = homedir()) {
	if (typeof command !== "string" || !/^(?:~?\/)[\w./-]{1,4000}$/.test(command)) return;
	return command.startsWith("~/") ? `${home}${command.slice(1)}` : command;
}

/** Compose only a bare POSIX executable script. Project/user settings ownership is the caller's gate. */
export function composeClaudeQuotaStatusLine(
	statusLine,
	{ node, adapter, home = homedir(), entryArgs = [], scopeArgs = [] },
) {
	if (
		process.platform === "win32" ||
		statusLine?.type !== "command" ||
		![node, adapter, home, ...entryArgs, ...scopeArgs].every(
			(part) => typeof part === "string" && !/[\0\r\n]/.test(part),
		) ||
		!isAbsolute(node) ||
		!isAbsolute(adapter) ||
		!isAbsolute(home)
	)
		return;
	const command = claudeQuotaIncumbent(statusLine.command, home);
	if (!command || command === adapter || !executableScript(command)) return;
	const entry = [node, adapter, ...entryArgs];
	const probe = [...entry, QUOTA_PROBE].map(shellWord).join(" ");
	const wrapper = [...entry, QUOTA_MARKER, command, ...scopeArgs].map(shellWord).join(" ");
	// Preserve the incumbent at rollback or on another machine whose launcher cannot run this marker.
	const fallback = statusLine.command.startsWith("~/") ? statusLine.command : shellWord(command);
	return {
		...statusLine,
		command: `if [ "$(${probe} </dev/null 2>/dev/null)" = ${shellWord(QUOTA_READY)} ]; then exec ${wrapper}; fi; exec ${fallback}`,
	};
}

/** Keep only fields needed by the trusted worktree gate and the two supported quota windows. */
function nativeDirectory(path) {
	return (
		typeof path === "string" && path.length <= 4096 && isAbsolute(path) && !path.includes("\0")
	);
}

function quotaFields(input) {
	const session = nativeIdentifier(input?.session_id);
	const prompt = nativeIdentifier(input?.prompt_id);
	const cwd = input?.cwd ?? input?.workspace?.current_dir;
	const projectDir = input?.workspace?.project_dir;
	if (
		!session ||
		(input.prompt_id != null && !prompt) ||
		!nativeDirectory(cwd) ||
		(projectDir != null && !nativeDirectory(projectDir))
	)
		return;
	const rateLimits = {};
	for (const window of Object.keys(WINDOWS)) {
		const value = input.rate_limits?.[window];
		if (
			!value ||
			typeof value.used_percentage !== "number" ||
			!Number.isFinite(value.used_percentage) ||
			value.used_percentage < 0 ||
			value.used_percentage > 100 ||
			!Number.isSafeInteger(value.resets_at * 1000) ||
			typeof value.resets_at !== "number" ||
			!Number.isInteger(value.resets_at)
		)
			continue;
		rateLimits[window] = { used_percentage: value.used_percentage, resets_at: value.resets_at };
	}
	if (Object.keys(rateLimits).length)
		return {
			session_id: session,
			...(prompt && { prompt_id: prompt }),
			cwd,
			...(projectDir && { workspace: { project_dir: projectDir } }),
			rate_limits: rateLimits,
		};
}

function boundedStatus(input) {
	return new Promise((resolve) => {
		const chunks = [];
		let size = 0;
		input.on("data", (chunk) => {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			size += bytes.length;
			if (size <= STATUS_BYTES) chunks.push(bytes);
		});
		input.once("error", () => resolve(undefined));
		input.once("end", () => {
			if (size > STATUS_BYTES) return resolve(undefined);
			try {
				resolve(
					quotaFields(
						JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))),
					),
				);
			} catch {
				resolve(undefined);
			}
		});
	});
}

/** Execute the incumbent exactly once. A failed observer leaves the incumbent output and status intact. */
export async function runClaudeQuotaStatusLine(
	command,
	{ input = process.stdin, output, observe } = {},
) {
	if (typeof command !== "string" || !isAbsolute(command) || /[\0\r\n]/.test(command))
		return { code: 1, signal: null };
	const child = spawn(command, [], { stdio: ["pipe", output ? "pipe" : "inherit", "inherit"] });
	const exit = new Promise((resolve) => {
		child.once("error", () => resolve({ code: 1, signal: null }));
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	// Some status scripts never read stdin. They still retain their own exit and stdout.
	child.stdin.on("error", () => {});
	input.once("error", () => child.stdin.end());
	if (output) child.stdout.pipe(output, { end: false });
	const pending = boundedStatus(input).then(async (value) => {
		try {
			if (value && observe) await observe(value);
		} catch {
			// Usage is supplementary to the user's status line and ordinary capture.
		}
	});
	input.pipe(child.stdin);
	const [result] = await Promise.all([exit, pending]);
	return result;
}

/** Adapter for the managed native entry. Scope arguments never enter the incumbent command. */
export function runClaudeHandoffQuotaEntry([command, ...scopeArgs], { observe, ...streams } = {}) {
	return runClaudeQuotaStatusLine(command, {
		...streams,
		observe: (status) => observe?.(status, scopeArgs),
	});
}

function quotaCandidates(input, now) {
	return Object.entries(input.rate_limits)
		.flatMap(([window, value]) => {
			const resetAt = value.resets_at * 1000;
			if (
				100 - value.used_percentage > LOW_REMAINING_PERCENT ||
				resetAt <= now ||
				resetAt - now > WINDOWS[window]
			)
				return [];
			return [{ window, resetAt }];
		})
		.sort((left, right) => left.resetAt - right.resetAt);
}

/** Drop missing, inactive, and elapsed usage windows before verifying any local checkout. */
export function freshClaudeQuota(status, now = Date.now()) {
	const value = quotaFields(status);
	return Boolean(value && Number.isSafeInteger(now) && quotaCandidates(value, now).length);
}

function retainedQuotaRows(value, now) {
	if (!Array.isArray(value) || value.length > MAX_LEDGER_ROWS) return [];
	return value.filter(
		(row) =>
			row &&
			REF.test(row.sessionRef) &&
			Object.hasOwn(WINDOWS, row.window) &&
			Number.isSafeInteger(row.resetAt) &&
			row.resetAt > now &&
			Number.isSafeInteger(row.observedAt) &&
			row.observedAt <= now &&
			row.observedAt < row.resetAt &&
			typeof row.completed === "boolean",
	);
}

/** Advance a matching active session only once per window. Checkpoint acknowledges its protected writer. */
export async function advanceClaudeQuota(
	input,
	{ home = homedir(), sessionRef, scopeRef, receiptId, committed, now = Date.now, checkpoint },
) {
	const value = quotaFields(input);
	if (
		!value ||
		!REF.test(sessionRef) ||
		!REF.test(scopeRef) ||
		conversationMemoryBinding("claude-code", value.session_id)?.sessionRef !== sessionRef
	)
		return;
	const observedAt = now();
	const candidates = quotaCandidates(value, observedAt);
	if (!candidates.length) return;
	try {
		ensurePrivateDirectory(join(home, ".pharaoh"));
		const directory = memoryClientRoot(home);
		ensurePrivateDirectory(directory);
		const name = `handoff-quota-${scopeRef}.json`;
		return (
			(await runtimeLock(
				directory,
				async () => {
					const rows = retainedQuotaRows(
						readRuntimeJSON(join(directory, name), QUOTA_LEDGER_BYTES),
						observedAt,
					);
					for (const candidate of candidates) {
						let entry = rows.find(
							(row) => row.sessionRef === sessionRef && row.window === candidate.window,
						);
						if (
							entry &&
							(candidate.resetAt < entry.resetAt ||
								(candidate.resetAt === entry.resetAt && entry.completed))
						)
							continue;
						if (!entry || candidate.resetAt > entry.resetAt) {
							if (committed && !receiptId) continue;
							if (entry) rows.splice(rows.indexOf(entry), 1);
							if (rows.length >= MAX_LEDGER_ROWS) return;
							entry = { ...candidate, sessionRef, receiptId, observedAt, completed: false };
							rows.push(entry);
						}
						if (entry.receiptId && committed?.(entry.receiptId)) {
							entry.completed = true;
							writeRuntimeJSON(directory, name, rows, QUOTA_LEDGER_BYTES);
							return;
						}
						if (entry.receiptId !== receiptId || (committed && !receiptId)) continue;
						const expiresAt = Math.min(entry.resetAt, entry.observedAt + QUOTA_AGE_MS);
						if (now() >= expiresAt) continue;
						writeRuntimeJSON(directory, name, rows, QUOTA_LEDGER_BYTES);
						const eventId = createHash("sha256")
							.update(JSON.stringify([scopeRef, sessionRef, entry.window, entry.resetAt]))
							.digest("hex");
						const observation = {
							eventId,
							window: entry.window,
							observedAt: entry.observedAt,
							expiresAt,
						};
						if ((await checkpoint(observation)) !== true) return;
						entry.completed = true;
						writeRuntimeJSON(directory, name, rows, QUOTA_LEDGER_BYTES);
						return observation;
					}
				},
				observedAt,
				10_000,
				`${name}.lock`,
			)) ?? undefined
		);
	} catch {
		// A revoked or inaccessible local installation makes this hint unavailable.
	}
}
