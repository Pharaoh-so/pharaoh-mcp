import * as store from "../project-memory/handoff-store.mjs";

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
			return latest && enabled() ? visibleTasks(latest) : unavailable();
		}
		return visibleTasks(result);
	} catch (error) {
		if (committed) return committed;
		// The manager must distinguish a transient confirmation failure from
		// denied access. Public task calls retain their existing projection.
		if (managerRead) throw error;
		if (error?.code === "choose-client")
			return { status: "unavailable", message: "Choose --client codex or --client claude-code." };
		return unavailable();
	}
}
