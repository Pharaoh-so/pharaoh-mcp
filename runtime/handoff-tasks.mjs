import { createHash } from "node:crypto";
import { join } from "node:path";
import { memoryClientRoot, projectMemoryUndoSession } from "../project-memory/client-settings.mjs";
import * as store from "../project-memory/handoff-store.mjs";
import {
	ensurePrivateDirectory,
	readRuntimeJSON,
	runtimeLock,
	writeRuntimeJSON,
} from "./runtime-storage.mjs";

const opaque = /^[a-zA-Z0-9_-]{32}$/;
const parameters = {
	list: ["state", "version", "cursor", "sourceClient"],
	detail: ["branch", "pins", "version"],
	select: ["pins", "version"],
	archive: ["pins", "version"],
	restore: ["pins", "version"],
	snooze: ["pins", "version", "until"],
	pin: ["pins", "version"],
	unpin: ["pins", "version"],
	delete: ["pins", "version", "purge", "confirmation"],
};
const states = ["ready", "later", "archived", "finished"];

export function validHandoffTaskRequest(request) {
	if (
		!request ||
		typeof request !== "object" ||
		typeof request.action !== "string" ||
		!Object.hasOwn(parameters, request.action)
	)
		return false;
	const { action, pins, version, cursor, state, until, branch, purge, confirmation } = request;
	if (Object.keys(request).some((key) => key !== "action" && !parameters[action].includes(key)))
		return false;
	for (const id of [version, cursor, branch, confirmation]) {
		if (id !== undefined && (typeof id !== "string" || !opaque.test(id))) return false;
	}
	if (state !== undefined && !states.includes(state)) return false;
	if (
		request.sourceClient !== undefined &&
		!["claude-code", "codex"].includes(request.sourceClient)
	)
		return false;
	if (action === "list") return !cursor || Boolean(version);
	if (
		pins !== undefined &&
		(!Array.isArray(pins) ||
			pins.length < 1 ||
			pins.length > 16 ||
			new Set(pins).size !== pins.length ||
			!Array.from(pins).every((pin) => typeof pin === "string" && opaque.test(pin)))
	)
		return false;
	if (action === "detail")
		return branch ? !pins : pins?.length === 1 || Boolean(version && pins?.length);
	if (!version || (purge !== undefined && purge !== true)) return false;
	if (action === "snooze" && !Number.isSafeInteger(until)) return false;
	return purge ? !pins : Boolean(pins);
}

/** Prompt and terminal commands intentionally have the same strict grammar. */
export function parseHandoffTaskArgs(args) {
	const [action = "list", ...rest] = args;
	const request = { action };
	let positional = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (!positional && arg === "--") {
			positional = true;
			if (i + 1 === rest.length) return;
		} else if (!positional && arg.startsWith("--") && !opaque.test(arg)) {
			const key = arg === "--confirm" ? "confirmation" : arg.slice(2);
			if (Object.hasOwn(request, key)) return;
			if (key === "purge") request.purge = true;
			else if ([...parameters.list, "branch", "confirmation", "until"].includes(key)) {
				const value = rest[++i];
				if (!value) return;
				if (key === "until") {
					if (!/^[0-9]{1,16}$/.test(value)) return;
					request.until = Number(value);
				} else request[key] = value;
			} else return;
		} else {
			request.pins ??= [];
			request.pins.push(arg);
		}
	}
	if (validHandoffTaskRequest(request)) return request;
}

// The ledger needs the operation ID for replay and reconciliation. A client
// receives only the human-readable evidence and a recognized receipt stage.
export function handoffResultSummary({ summary, reference, stage }) {
	return {
		...(summary && { summary }),
		...(reference && { reference }),
		...(["local_commit", "merged", "published", "live_verified"].includes(stage) && { stage }),
	};
}

export function handoffVerification(task) {
	if (task.state !== "finished") return;
	return task.result?.stage === "live_verified" ? "Verified live" : "Awaiting verification";
}

function visibleTasks(result) {
	if (!result.tasks) return result;
	return {
		...result,
		tasks: result.tasks.map((task) => ({
			...task,
			...(task.result && { result: handoffResultSummary(task.result) }),
			...(task.state === "finished" && { verification: handoffVerification(task) }),
		})),
	};
}

/** Work saved without a branch opens in the same checkout. Moving it, or starting workers, needs a branch. */
export const NO_BRANCH =
	"Moving saved work or starting several tasks needs a branch, and this checkout isn't on one. To open a task saved here, send Pharaoh handoff resume.";
/** A rebase leaves its branch for a while. Work saved then would be filed away from that branch. */
export const REBASING =
	"Handoff is paused while a rebase is in progress. Finish or abort the rebase, then try again.";

const unavailable = () => ({
	status: "unavailable",
	message: "Check your Pharaoh sign-in and the current checkout, then try again.",
});

export function readOnlyTask(request) {
	return (
		["list", "detail", "select"].includes(request.action) ||
		(request.action === "delete" && !request.confirmation)
	);
}

/** Fresh authority per request. No network calls while the consent or catalog lock is held. */
export async function runHandoffTasks(
	input,
	{ access, current = () => true, managerSelection = false, managerRead = false, native },
) {
	let committed;
	try {
		const request = structuredClone(input);
		if (!validHandoffTaskRequest(request))
			return {
				status: "invalid",
				message: "Check the task command and use the exact pins from the current list.",
			};
		if (!current()) return unavailable();
		const session = await access();
		const enabled = () => current() && session.current();
		const readOnly = readOnlyTask(request);
		if (!enabled() || (!readOnly && !(await session.confirm()))) return unavailable();
		const evaluate = (query, expectLegacy = false) =>
			session.withConsent(
				() =>
					enabled() &&
					store.catalogHandoff(session.taskScope, query, {
						home: session.home,
						head: session.head,
						generation: session.generation,
						canOpen: session.canOpen,
						current: enabled,
						managerSelection,
						native,
						expectLegacy,
					}),
			);
		// Starting several tasks needs a branch, so every reply says when there isn't one.
		const visible = (value) => ({
			...visibleTasks(value),
			...(session.taskScope?.branch === store.DETACHED_SCOPE && { noBranch: true }),
		});
		const result = evaluate(request);
		// A later failure can withhold details, but cannot roll back a committed change.
		if (!readOnly && result?.status === "ok") committed = { status: "ok", message: result.message };
		if (!result || !enabled()) return committed ?? unavailable();
		if (result.status === "ok") {
			await session.reconcile().catch(() => false);
		}
		if (!result.version) return visibleTasks(result);
		if (!enabled() || !(await session.confirm()) || !enabled()) return committed ?? unavailable();
		// Revalidate the version after the network wait. A selected pin can be replaced
		// without the checkout or scope changing. Never repeat a committed mutation.
		if (readOnly) {
			const latest = evaluate(
				{ ...request, version: result.version },
				Boolean(result.continuation),
			);
			return latest && enabled() ? visible(latest) : unavailable();
		}
		return visible(result);
	} catch (error) {
		if (committed) return committed;
		// The manager must distinguish a transient confirmation failure from
		// denied access. Public task calls retain their existing projection.
		if (managerRead) throw error;
		if (error?.code === "choose-client")
			return { status: "unavailable", message: "Choose --client codex or --client claude-code." };
		if (error?.code === "no-branch") return { status: "unavailable", message: NO_BRANCH };
		if (error?.code === "rebasing") return { status: "unavailable", message: REBASING };
		return unavailable();
	}
}

// What Pharaoh last said about this account's plan, kept on this device so a new chat can read
// it without asking. It never grants access, and a save that reuses an earlier check leaves it as is.
const REPEAT_WRITE_MS = 10 * 60_000;
// Past this, someone may have upgraded since, so the plan counts as unknown.
const FRESH_MS = 24 * 60 * 60_000;
const QUIET_MS = 7 * FRESH_MS;
const LIMIT = 1_024;

const digest = (parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
// A clock set back by a lot must not keep an old time in force.
const within = (time, span) => Number.isSafeInteger(time) && Math.abs(Date.now() - time) < span;

/** One private file per repo and server. Only the lock holder may write it. */
function planFile(home, repo, credentials) {
	const signIn = projectMemoryUndoSession(credentials);
	if (!signIn) return;
	const directory = memoryClientRoot(home);
	const { origin } = new URL(credentials.sse_url);
	const name = `handoff-plan-${digest([origin, repo.toLowerCase()])}.json`;
	return {
		signIn: digest([signIn]),
		read: () => readRuntimeJSON(join(directory, name), LIMIT) ?? undefined,
		update(change) {
			ensurePrivateDirectory(join(home, ".pharaoh"));
			ensurePrivateDirectory(directory);
			return runtimeLock(
				directory,
				() => change((value) => writeRuntimeJSON(directory, name, value, LIMIT)),
				Date.now(),
				10_000,
				`${name}.lock`,
			);
		},
	};
}

function remember(home, repo, credentials, at, authority) {
	try {
		const file = planFile(home, repo, credentials);
		if (!file) return;
		const { canOpen, ...account } = authority ?? {};
		const next = { signIn: file.signIn, account, canOpen, at };
		const same = (saved) =>
			saved?.signIn === next.signIn &&
			saved.canOpen === canOpen &&
			JSON.stringify(saved.account) === JSON.stringify(account);
		const settled = (saved) => same(saved) && Math.abs(at - saved.at) < REPEAT_WRITE_MS;
		if (settled(file.read())) return;
		file.update((write) => {
			const saved = file.read();
			// A slow answer never replaces one from a check that began after it.
			if (saved?.signIn === next.signIn && saved.at > at && saved.at <= Date.now()) return;
			write({ ...next, shownAt: saved?.shownAt });
		});
	} catch {
		// The answer still reaches the caller when it can't be kept.
	}
}

/**
 * Run the live access check and remember its answer. Give it only the request itself: an
 * answer reused from an earlier check would look new here.
 */
export async function rememberHandoffPlan(check, repo, credentials, options) {
	const at = Date.now();
	const keep = (authority) =>
		options?.home && remember(options.home, repo, credentials, at, authority);
	try {
		const authority = await check(repo, credentials, options);
		keep(authority);
		return authority;
	} catch (error) {
		// The sign-in was refused, or access to the repo is gone. Pro wouldn't fix either.
		if (error?.status === 401 || error?.status === 404) keep(undefined);
		throw error;
	}
}

/**
 * The account Pharaoh recently said can't open saved work, for this sign-in only, and
 * whether this week's line is still to be shown.
 */
export function lockedHandoffPlan(home, repo, credentials) {
	const file = planFile(home, repo, credentials);
	const saved = file?.read();
	if (saved?.canOpen === false && saved.signIn === file.signIn && within(saved.at, FRESH_MS))
		return { account: saved.account, due: !within(saved.shownAt, QUIET_MS) };
}

/** True once a week per repo, for whichever chat asks first. */
export function claimLockedHandoffLine(home, repo, credentials) {
	const file = planFile(home, repo, credentials);
	return (
		file?.update((write) => {
			const saved = file.read();
			if (saved?.canOpen !== false || within(saved.shownAt, QUIET_MS)) return false;
			write({ ...saved, shownAt: Date.now() });
			return true;
		}) === true
	);
}
