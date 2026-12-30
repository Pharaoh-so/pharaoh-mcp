import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateMemoryPath } from "./bundle.mjs";
import {
	MEMORY_HOOK_CLIENTS,
	memoryClientRoot,
	projectMemoryCaptureSession,
	projectMemoryUndoSession,
	readActiveMemoryClients,
	readHookPreferences,
	readHookSettings,
	readMemoryActivations,
	readPrivateMemoryCredentials,
	withCredentialLockSync,
} from "./client-settings.mjs";
import {
	hasCodexMemoryEntries,
	hasUserHooks,
	portableHookHome,
	portableHookReady,
	portableUserHook,
	repairUserHooks,
} from "./hook-config.mjs";
import { memoryInstallScope, memoryScopeKey, memorySettingsPath } from "./install-scope.mjs";
import {
	ANCHORED_MEMORY_FILE,
	atomicWrite,
	REPO,
	shellWord,
	withLocalStateLock,
} from "./local.mjs";

export { MEMORY_HOOK_CLIENTS, readHookPreferences };
const FILE = "hook-preferences-v1.json";

/** All scopes share preferences and bundles. Hold this lock only for synchronous work. */
export function withMemoryInstallLock(home, update) {
	const result = withLocalStateLock(memoryClientRoot(home), "installation", () => ({
		value: update({ writeHookPreferences: savePreferences, setChangeReview: saveReview }),
	}));
	if (!result) throw new InstallationBusy("Project memory setup is busy. Retry the command.");
	return result.value;
}

export function writeHookPreferences(clients, home = homedir(), expected) {
	return withMemoryInstallLock(home, () => savePreferences(clients, home, expected));
}

function savePreferences(clients, home, expected) {
	const previous = readHookPreferences(home);
	if (expected && JSON.stringify(expected) !== JSON.stringify(previous))
		throw new Error("Project memory preferences changed while setup was asking.");
	if (JSON.stringify(clients) === JSON.stringify(previous)) return;
	const root = memoryClientRoot(home);
	const path = join(root, FILE);
	if (Object.keys(clients).length === 0) {
		rmSync(path, { force: true });
		return;
	}
	mkdirSync(root, { recursive: true, mode: 0o700 });
	privateMemoryPath(root, true);
	atomicWrite(path, `${JSON.stringify({ version: 1, clients })}\n`);
}

/** Read the separate opt-in for the selected installation; other hook choices grant no review authority. */
export function changeReviewEnabled(home = homedir(), scope = memoryInstallScope()) {
	const root = memoryClientRoot(home);
	const path = join(root, `change-review-${memoryScopeKey(scope) ?? "global"}.json`);
	try {
		privateMemoryPath(root, true);
		if (privateMemoryPath(path, false).size > 128)
			throw new Error("Change review choice is invalid.");
		const choice = JSON.parse(readFileSync(path, "utf8"));
		if (choice.version !== 1 || typeof choice.enabled !== "boolean")
			throw new Error("Change review choice is invalid.");
		return choice.enabled;
	} catch {
		// A malformed optional review choice disables review, never the established memory hooks.
		return false;
	}
}

/** Enable or disable review only for the chosen installation, without changing memory or diagnostics. */
export function setChangeReview(enabled, home = homedir(), scope = memoryInstallScope()) {
	return withMemoryInstallLock(home, () => saveReview(enabled, home, scope));
}

function saveReview(enabled, home, scope) {
	const root = memoryClientRoot(home);
	const path = join(root, `change-review-${memoryScopeKey(scope) ?? "global"}.json`);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	privateMemoryPath(root, true);
	if (existsSync(path)) privateMemoryPath(path, false);
	if (enabled) atomicWrite(path, `${JSON.stringify({ version: 1, enabled: true })}\n`);
	else rmSync(path, { force: true });
}

class InstallationBusy extends Error {}

/** All capture writes take these locks in the same order. Never wait for I/O inside work. */
export function withCaptureLocks(home, work, timeoutMs) {
	return withCredentialLockSync(
		home,
		() => {
			const deadline = performance.now() + 120;
			for (;;) {
				try {
					return withMemoryInstallLock(home, work);
				} catch (error) {
					if (!(error instanceof InstallationBusy) || performance.now() >= deadline) throw error;
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
				}
			}
		},
		timeoutMs,
	);
}

/** Turn automatic capture on or off for every client; the hooks read it at each event. */
export function setMemoryCapture(enabled, home = homedir()) {
	return (enabled ? withMemoryInstallLock : withCaptureLocks)(home, () =>
		updateCapture(enabled, home),
	);
}

function updateCapture(enabled, home) {
	const choices = readHookPreferences(home);
	for (const client of MEMORY_HOOK_CLIENTS) {
		const { capture: _previous, ...choice } = choices[client] ?? {};
		if (!enabled) choices[client] = { ...choice, capture: false };
		else if (Object.keys(choice).length) choices[client] = choice;
		else delete choices[client];
	}
	savePreferences(choices, home);
	if (!enabled) clearCaptureState(home, false);
}

export const PENDING = /^pending-[a-f0-9-]{36}\.json$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const exact = (value, keys) =>
	value &&
	typeof value === "object" &&
	!Array.isArray(value) &&
	Object.keys(value).length === keys.length &&
	keys.every((key) => Object.hasOwn(value, key));

export function readCaptureFile(path) {
	try {
		return readHookSettings(path, {
			privatePath(file, directory) {
				const info = privateMemoryPath(file, directory);
				if (!directory && (info.nlink !== 1 || info.size > 16_384))
					throw new Error("Invalid capture file.");
				return info;
			},
		});
	} catch {
		// Missing, stale, or not private. Never use it as proof of a save.
	}
}

export function confirmedPair(record) {
	const { id, version } = record ?? {};
	if (
		typeof id === "string" &&
		UUID.test(id) &&
		Number.isInteger(version) &&
		version > 0 &&
		version <= 1_000_000
	)
		return { id, version };
}

function validSave(repo, at) {
	return typeof repo === "string" && REPO.test(repo) && Number.isSafeInteger(at) && at > 0;
}

/** Only the original last.json format predates sign-in binding. Never downgrade a damaged receipt. */
export function captureReceipt(directory, name = "last.json") {
	const data = readCaptureFile(join(directory, name));
	if (
		!data ||
		!validSave(data.repo, data.at) ||
		!Array.isArray(data.records) ||
		data.records.length > 2
	)
		return;
	if (name === "last.json" && !data.records.length) return;
	const legacy = name === "last.json" && exact(data, ["repo", "records", "at"]);
	const records = [];
	for (const pair of data.records) {
		if (legacy && exact(pair, ["id"]) && typeof pair.id === "string" && UUID.test(pair.id))
			continue;
		if (!exact(pair, ["id", "version"]) || !confirmedPair(pair)) return;
		records.push(pair);
	}
	if (legacy) return records.length ? { ...data, records } : undefined;
	if (
		exact(data, ["repo", "records", "at", "memorySession", "pending", "ownerSession"]) &&
		typeof data.ownerSession === "string" &&
		UUID.test(data.ownerSession) &&
		typeof data.memorySession === "string" &&
		UUID.test(data.memorySession) &&
		typeof data.pending === "string" &&
		PENDING.test(data.pending)
	)
		return data;
}

/** Upgrade an unbound receipt once, while the current sign-in still owns it. */
export function boundCaptureReceipt(directory, credentials) {
	const ownerSession = projectMemoryUndoSession(credentials);
	if (!ownerSession) return;
	const last = captureReceipt(directory);
	if (!last || last.ownerSession) return last?.ownerSession === ownerSession ? last : undefined;
	const start = credentials.project_memory_signed_in_at;
	if (start !== undefined && (!Number.isSafeInteger(start) || start <= 0 || last.at <= start))
		return;
	const receipt = {
		...last,
		pending: `pending-${randomUUID()}.json`,
		memorySession: projectMemoryCaptureSession(credentials) ?? ownerSession,
		ownerSession,
	};
	atomicWrite(join(directory, "last.json"), JSON.stringify(receipt));
	return receipt;
}

export function sameCapture(a, b) {
	return Boolean(
		a &&
			b &&
			a.pending &&
			a.pending === b.pending &&
			a.repo === b.repo &&
			a.at === b.at &&
			a.memorySession === b.memorySession,
	);
}

/** Preserve an explicit undo separately, even when a newer automatic capture has finished. */
export function rememberCapture(directory, receipt) {
	if (!receipt.records.length) return;
	const undo = captureReceipt(directory, "undo.json");
	const manual = sameCapture(undo, receipt);
	const prior = manual ? undo : captureReceipt(directory);
	if (sameCapture(prior, receipt)) {
		const records = [...prior.records];
		for (const pair of receipt.records)
			if (!records.some((item) => item.id === pair.id && item.version === pair.version))
				records.push(pair);
		receipt = { ...receipt, records };
	} else if (
		prior &&
		(!prior.ownerSession || prior.ownerSession === receipt.ownerSession) &&
		prior.at >= receipt.at
	)
		return;
	atomicWrite(join(directory, manual ? "undo.json" : "last.json"), JSON.stringify(receipt));
}

export function pendingReceipt(pending, data, ownerSession = data?.ownerSession) {
	const { repo, memorySession, createdAt: at, done = [], records } = data ?? {};
	if (
		!validSave(repo, at) ||
		!Array.isArray(records) ||
		!records.length ||
		records.length > 2 ||
		!Array.isArray(done) ||
		done.length > records.length
	)
		return;
	return {
		pending,
		repo,
		memorySession,
		ownerSession,
		at,
		records: done.flatMap((item) => {
			const pair = confirmedPair(item);
			return pair &&
				typeof item.operationId === "string" &&
				records.some((record) => record?.operationId === item.operationId)
				? [pair]
				: [];
		}),
	};
}

/** Once canceled, a live sender may acknowledge only the single request already on the wire. */
export function keepCaptureMarker(directory, receipt, data) {
	const { claim, inFlight, confirmUntil, claimedUntil } = data;
	const expires = Math.min(confirmUntil ?? claimedUntil, Date.now() + 60_000);
	if (
		typeof receipt.ownerSession !== "string" ||
		!UUID.test(receipt.ownerSession) ||
		!UUID.test(claim) ||
		!UUID.test(inFlight) ||
		!data.records.some((row) => row?.operationId === inFlight) ||
		!(expires > Date.now())
	)
		return;
	const { pending, repo, memorySession, ownerSession, at } = receipt;
	const marker = { pending, repo, memorySession, ownerSession, at, claim, inFlight, expires };
	atomicWrite(join(directory, `marker-${pending}`), JSON.stringify(marker));
	return marker;
}

export function captureMarker(directory, pending) {
	const marker = readCaptureFile(join(directory, `marker-${pending}`));
	if (
		exact(marker, [
			"pending",
			"repo",
			"memorySession",
			"ownerSession",
			"at",
			"claim",
			"inFlight",
			"expires",
		]) &&
		marker.pending === pending &&
		validSave(marker.repo, marker.at) &&
		UUID.test(marker.memorySession) &&
		typeof marker.ownerSession === "string" &&
		UUID.test(marker.ownerSession) &&
		UUID.test(marker.claim) &&
		UUID.test(marker.inFlight) &&
		Number.isSafeInteger(marker.expires) &&
		marker.expires > Date.now() &&
		marker.expires <= Date.now() + 60_000
	)
		return marker;
}

/** Under withCaptureLocks. Without `reset`, only what was already sent can still be undone. */
export function clearCaptureState(home, reset) {
	const directory = join(memoryClientRoot(home), "capture");
	if (!existsSync(directory)) return;
	privateMemoryPath(directory, true);
	const credentials = !reset && readPrivateMemoryCredentials(home);
	const session = projectMemoryCaptureSession(credentials);
	const ownerSession = projectMemoryUndoSession(credentials);
	if (ownerSession) boundCaptureReceipt(directory, credentials);
	for (const name of readdirSync(directory)) {
		const path = join(directory, name);
		if (!reset) {
			if (name === "last.json" || name === "undo.json") continue;
			if (
				name.startsWith("marker-") &&
				PENDING.test(name.slice(7)) &&
				captureMarker(directory, name.slice(7))
			)
				continue;
			if (ownerSession && PENDING.test(name)) {
				const data = readCaptureFile(path);
				const receipt = pendingReceipt(
					name,
					data,
					data?.ownerSession ??
						(session && data?.memorySession === session ? ownerSession : undefined),
				);
				if (receipt?.ownerSession === ownerSession) {
					rememberCapture(directory, receipt);
					keepCaptureMarker(directory, receipt, data);
				}
			}
		}
		rmSync(path, { force: true, recursive: true });
	}
}

export function resetHookPreferences(disable, home = homedir()) {
	if (typeof process.getuid !== "function") return;
	return withMemoryInstallLock(home, () => resetPreferences(disable, home));
}

function resetPreferences(disable, home) {
	// Sign-out, clean and disable all drop the locally kept memory records.
	clearCaptureState(home, true);
	const root = memoryClientRoot(home);
	for (const name of existsSync(root) ? readdirSync(root) : [])
		if (
			ANCHORED_MEMORY_FILE.test(name) ||
			/^change-review-(?:global|[a-f0-9]{64})\.json$/.test(name)
		)
			rmSync(join(root, name), { force: true });
	const reviewDirectory = join(root, "change-review");
	if (existsSync(reviewDirectory)) {
		privateMemoryPath(reviewDirectory, true);
		rmSync(reviewDirectory, { recursive: true, force: true });
	}
	const choices = readHookPreferences(home);
	for (const client of MEMORY_HOOK_CLIENTS) {
		const choice = choices[client];
		if (disable)
			choices[client] = {
				...choice,
				memory: false,
				graph: false,
				diagnostics: false,
				capture: false,
			};
		else if (choice) {
			if (choice.memory === true) delete choice.memory;
			if (choice.graph === true) delete choice.graph;
			if (Object.keys(choice).length === 0) delete choices[client];
		}
	}
	savePreferences(choices, home);
	if (disable) {
		// Disable clears bounded content immediately, including loaded hook queues.
		for (const client of MEMORY_HOOK_CLIENTS) {
			try {
				const parent = join(memoryClientRoot(home), "diagnostics");
				const parentInfo = lstatSync(parent);
				if (
					parentInfo.isDirectory() &&
					parentInfo.uid === process.getuid?.() &&
					!(parentInfo.mode & 0o077)
				) {
					const path = join(parent, client);
					const info = lstatSync(path);
					if (info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077))
						rmSync(path, { recursive: true, force: true });
				}
			} catch {
				/* An absent or linked queue is never followed. */
			}
			if (!choices[client]?.diagnosticsGeneration) continue;
			atomicWrite(
				join(memoryClientRoot(home), `diagnostics-revocation-${client}.json`),
				JSON.stringify({
					generation: choices[client].diagnosticsGeneration,
					policyVersion: choices[client].diagnosticsPolicyVersion,
				}),
			);
			const digest = readActiveMemoryClients(home)[client];
			const sender = digest
				? join(memoryClientRoot(home), digest, "diagnostics-sender.mjs")
				: fileURLToPath(new URL("diagnostics-sender.mjs", import.meta.url));
			const child = spawn(process.execPath, [sender, client, "--revoke"], {
				detached: true,
				stdio: "ignore",
				env: { ...process.env, HOME: home },
			});
			child.once("error", () => {});
			child.unref();
		}
	}
}

export function nativeMemoryClient(info) {
	const name = typeof info?.name === "string" ? info.name.toLowerCase() : "";
	return ["codex", "codex-mcp-client", "codex_cli_rs", "codex-desktop"].includes(name)
		? "codex"
		: ["claude-code", "claude-cli"].includes(name)
			? "claude-code"
			: undefined;
}

/** Configuration evidence only: native review, trust and execution remain unobserved. */
export function memoryHookStateForClient(
	info,
	{
		home = homedir(),
		env = process.env,
		platform = process.platform,
		scope = memoryInstallScope(),
	} = {},
) {
	if (typeof info?.name !== "string" || !info.name) return "unknown";
	const client = nativeMemoryClient(info);
	if (!client || platform === "win32" || typeof process.getuid !== "function") return "unsupported";
	try {
		if (readHookPreferences(home)[client]?.memory === false) return "declined";
		let settings = memorySettingsPath(client, home, env, scope);
		try {
			settings = realpathSync(settings);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		const config = readHookSettings(settings);
		if (!config || typeof config !== "object" || Array.isArray(config)) return "unknown";
		if (client === "claude-code" && config.disableAllHooks === true) return "absent";
		if (
			config.hooks !== undefined &&
			(!config.hooks || typeof config.hooks !== "object" || Array.isArray(config.hooks))
		)
			return "unknown";
		const groups = config.hooks?.UserPromptSubmit;
		if (
			groups !== undefined &&
			(!Array.isArray(groups) || groups.some((group) => !Array.isArray(group?.hooks)))
		)
			return "unknown";
		let digest;
		if (client === "codex") {
			const { local, global } = readMemoryActivations(home, scope);
			digest = (scope?.kind === "local" ? local : global).codex;
			if (!hasCodexMemoryEntries(config))
				return digest || config.disableAllHooks === true ? "unknown" : "absent";
		} else {
			const reminder = { hooks: { UserPromptSubmit: groups } };
			if (!hasUserHooks(reminder, client, scope)) return "absent";
			digest = readActiveMemoryClients(home, scope)[client];
		}
		if (!digest) return "unknown";
		const runtime = join(realpathSync(memoryClientRoot(home)), digest);
		privateMemoryPath(runtime, true);
		const hook = join(runtime, "pharaoh-memory-hook.mjs");
		privateMemoryPath(hook, false);
		if (client === "codex") {
			repairUserHooks(config, client, { home, scope, from: hook, to: hook });
			return "installed";
		}
		const invocation = [hook, client, "--user"].map(shellWord).join(" ");
		// A portable entry runs the active digest's hook through this machine's entry, when it is in place.
		const portable =
			portableHookHome(client, scope, { portable: true, home }) && portableHookReady(home)
				? portableUserHook(client, "--user")
				: null;
		return groups.some(
			(group) =>
				group?.enabled !== false &&
				Array.isArray(group?.hooks) &&
				group.hooks.some(
					(entry) =>
						entry?.enabled !== false &&
						entry?.type === "command" &&
						typeof entry.command === "string" &&
						(entry.command.includes(invocation) || entry.command === portable) &&
						hasUserHooks({ hooks: { UserPromptSubmit: [{ hooks: [entry] }] } }, client, scope),
				),
		)
			? "installed"
			: "unknown";
	} catch {
		return "unknown";
	}
}

/** Consent metadata for the actual native initialize identity; unknown clients stay unknown. */
export function memoryDiagnosticsForClient(info, home = homedir(), scope = memoryInstallScope()) {
	const clientName = nativeMemoryClient(info);
	if (!clientName) return;
	try {
		const choice = readHookPreferences(home)[clientName];
		if (
			choice?.memory === false ||
			choice?.diagnostics !== true ||
			!choice.diagnosticsGeneration ||
			!choice.diagnosticsPolicyVersion ||
			!readActiveMemoryClients(home, scope)[clientName]
		)
			return;
		const version =
			typeof info?.version === "string" && /^[A-Za-z0-9._:/+ -]{1,120}$/.test(info.version)
				? info.version
				: null;
		return {
			clientName,
			generation: choice.diagnosticsGeneration,
			versions: {
				clientVersion: version,
				collectionPolicyVersion: choice.diagnosticsPolicyVersion,
				collectorVersion: "native-v1",
				capabilitySchemaVersion: "native-hooks-v1",
			},
		};
	} catch {
		return;
	}
}
