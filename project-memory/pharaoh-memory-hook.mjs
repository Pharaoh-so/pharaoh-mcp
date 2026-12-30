import { homedir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { memoryClientRoot } from "./client-settings.mjs";
import { memoryOff } from "./graph-cues.mjs";
import { handleEvent, memoryReminder, skipMemoryPrompt } from "./hook-events.mjs";
import { memoryScopeMatches, setMemoryInstallScope } from "./install-scope.mjs";
import {
	checkout,
	conversationMemoryBinding,
	protectLocalShellAttempt,
	readStdin,
} from "./local.mjs";
import {
	activeMemoryRuntime,
	checkoutMemoryHint,
	matchingMemoryHint,
	projectMemoryCaptureSession,
	projectMemoryHint,
	projectMemorySession,
	readMemoryCredentials,
	readPrivateMemoryCredentials,
	resolveMemoryHookTarget,
} from "./user-target.mjs";

// Under the hook timeout (hook-config.mjs), counting startup; no late request starts.
const deadline = process.argv[3] === "--capture" ? 9e3 : 2400;
const exitQuietly = setTimeout(() => process.exit(0), Math.max(0, deadline - performance.now()));
// One shared optional-review budget per native event, leaving time for existing memory behavior.
let reviewDeadline;
function reviewCall(runtime, method, input, options) {
	if (!runtime) return;
	reviewDeadline ??= Math.min(performance.now() + 350, deadline - 700);
	if (performance.now() >= reviewDeadline) return;
	try {
		return runtime[method](input, { ...options, deadline: reviewDeadline });
	} catch {
		return undefined;
	}
}

try {
	const [client, root, repo] = process.argv.slice(2);
	const input = await readStdin(1024 * 1024);
	const scopeIndex = process.argv.indexOf("--install-root");
	const scope = scopeIndex < 0 ? undefined : { kind: "local", root: process.argv[scopeIndex + 1] };
	setMemoryInstallScope(scope);
	if (!memoryScopeMatches(input?.cwd, scope)) process.exit(0);
	let result;
	const completion = new Map([
		["--completion-boundary", "completionBoundary"],
		["--completion-bind", "bindCompletionTurn"],
		["--completion-receipt", "consumeReviewReceipt"],
	]).get(root);
	if (
		completion ||
		["--user", "--graph", "--diagnostics", "--capture", "--review"].includes(root)
	) {
		const reminder = root === "--user";
		const diagnosticOnly = root === "--diagnostics";
		const capture = root === "--capture";
		const reviewOnly = root === "--review";
		const event = input?.hook_event_name;
		if (
			!completion &&
			(reviewOnly
				? event !== "PostToolUse"
				: reminder
					? event !== "UserPromptSubmit"
					: diagnosticOnly
						? !["PostToolUse", "Stop", "StopFailure", "Interrupt", "SessionEnd"].includes(event)
						: capture
							? !["PostToolUse", "PostToolUseFailure", "Stop"].includes(event)
							: event !== "PreToolUse" && event !== "PostToolUse")
		)
			process.exit(0);
		let structuralSearch;
		if (event === "PreToolUse") {
			if (input.tool_name !== "Bash") process.exit(0);
			const { classifyBashGrep } = await import("./route-grep.mjs");
			structuralSearch = classifyBashGrep(input.tool_input?.command);
			if (!structuralSearch) process.exit(0);
		}
		const runtime = dirname(fileURLToPath(import.meta.url));
		if (!activeMemoryRuntime(client, runtime, undefined, scope)) process.exit(0);
		const { readHookPreferences, changeReviewEnabled, withMemoryInstallLock } = await import(
			"./preferences.mjs"
		);
		const choice = readHookPreferences()[client];
		const review =
			client === "claude-code" && choice?.graph !== false && changeReviewEnabled(undefined, scope);
		const captureEnabled = choice?.capture !== false;
		if ((reviewOnly || completion) && !review) process.exit(0);
		if (
			choice?.memory === false ||
			(diagnosticOnly && choice?.diagnostics !== true) ||
			(capture && !captureEnabled && !(review && event === "Stop"))
		)
			process.exit(0);
		// The memory cue is part of project memory; the structural cues have their own saved opt-out.
		const structural = choice?.graph === true;
		if (event === "PreToolUse" && !structural) process.exit(0);
		if (
			capture &&
			event !== "Stop" &&
			["Bash", "exec_command", "functions.exec_command"].includes(input.tool_name)
		) {
			// Most shell commands are not checks: leave before reading git or the sign-in.
			const { checkCommand, observedRunner } = await import("./capture.mjs");
			const command = input.tool_input?.command ?? input.tool_input?.cmd;
			if (!checkCommand(command) && !observedRunner(command)) process.exit(0);
		}
		if (diagnosticOnly) protectLocalShellAttempt(client, input);
		const credentials = await readMemoryCredentials();
		// The first classic prompt may establish mapped-revision readiness. Its preceding native
		// boundary reads only the preceding local nonce and never makes a readiness request.
		let eligible;
		if (completion === "completionBoundary") {
			const local = checkout(input?.cwd, deadline);
			if (local && checkoutMemoryHint(local, credentials)) eligible = local;
		} else {
			eligible = await resolveMemoryHookTarget(
				client,
				input?.cwd,
				credentials,
				reminder,
				deadline,
				!diagnosticOnly,
			);
		}
		if (!eligible || performance.now() >= deadline) process.exit(0);
		// Memory off stops only the notes: none is asked for, saved or shown.
		const off = memoryOff(credentials);
		let reviewRuntime;
		let reviewOptions;
		if (
			review &&
			(reminder || capture || reviewOnly || completion) &&
			performance.now() < deadline - 700
		) {
			try {
				reviewRuntime = await import("./change-review.mjs");
			} catch {
				/* Review failure must not suppress memory. */
			}
			if (reviewRuntime)
				reviewOptions = {
					client,
					target: eligible,
					directory: reviewRuntime.changeReviewDirectory(memoryClientRoot()),
					home: homedir(),
					scope,
					expectedServer: "pharaoh",
					captureEnabled,
				};
		}
		const memorySession = projectMemoryCaptureSession(credentials);
		const bind = completion === "bindCompletionTurn";
		let proof;
		if (captureEnabled && memorySession && (capture || reminder || bind)) {
			try {
				proof = await import("./capture.mjs");
			} catch {
				/* An unavailable recorder must not suppress review or recall. */
			}
		}
		const options = proof && {
			client,
			target: eligible,
			directory: proof.captureDirectory(memoryClientRoot()),
			home: homedir(),
			installRoot: scope?.root,
			memorySession,
			binding: conversationMemoryBinding(client, input.session_id),
		};
		// Off clears the logs under this lock. Never recreate them from an earlier choice.
		function observe(work) {
			if (!proof || off || performance.now() >= deadline) return;
			try {
				return withMemoryInstallLock(options.home, () => {
					const latest = readHookPreferences()[client];
					if (
						latest?.memory !== false &&
						latest?.capture !== false &&
						activeMemoryRuntime(client, runtime, options.home, scope) &&
						projectMemoryCaptureSession(readPrivateMemoryCredentials()) === memorySession
					)
						return work();
				});
			} catch {
				/* A busy or disabled installation cannot establish proof. */
			}
		}
		if (completion || reviewOnly) {
			if (bind) observe(() => proof.reserveCapture(input, options));
			const response = reviewCall(
				reviewRuntime,
				completion ?? "observeReviewTool",
				input,
				reviewOptions,
			);
			// A classic prompt carrying its own ID already opened the capture log.
			if (bind && response?.needsCaptureNonce)
				observe(() =>
					proof.beginTurn(
						{ ...input, prompt_id: response.reviewTurn },
						{ ...options, bound: true },
					),
				);
			if (completion && response && performance.now() < deadline)
				await new Promise((done) => process.stdout.write(JSON.stringify(response), done));
			process.exit(0);
		}
		if (capture) {
			const captureInput =
				reviewCall(reviewRuntime, "reviewTurnInput", input, reviewOptions) ?? input;
			if (proof && captureInput[proof.RECOVERED_CAPTURE_START] !== undefined) {
				// The review owner authenticates both original nonces against its current turn.
				const rebind = (native, retry) =>
					reviewCall(
						reviewRuntime,
						"bindCompletionTurn",
						{
							session_id: input.session_id,
							cwd: input.cwd,
							previous_review_turn: null,
							completion_turn_id: native,
							retry_token: retry,
						},
						reviewOptions,
					);
				observe(() => proof.beginTurn(captureInput, { ...options, rebind }));
			}
			if (event === "Stop") {
				const continuation = reviewCall(reviewRuntime, "reviewStop", input, reviewOptions);
				if (continuation?.decision === "block") {
					const memoryCue = observe(() => proof.deferCaptureForReview(captureInput, options));
					result = {
						...continuation,
						reason: [continuation.reason, memoryCue].filter(Boolean).join("\n\n"),
					};
				} else {
					const verifiedCheck = reviewCall(
						reviewRuntime,
						"takeReviewCaptureCheck",
						input,
						reviewOptions,
					);
					let saved;
					try {
						saved = proof?.stopDecision(captureInput, { ...options, verifiedCheck });
					} catch {
						/* A failed optional capture leaves native completion free to claim its receipt. */
					}
					result = saved;
				}
			} else {
				const ask = observe(() => proof.recordToolEvent(captureInput, options));
				if (ask) result = { hookSpecificOutput: { hookEventName: event, additionalContext: ask } };
			}
		} else if (
			(reminder || diagnosticOnly) &&
			choice?.diagnostics === true &&
			matchingMemoryHint(eligible, projectMemoryHint(credentials))
		) {
			const { requestMemoryPolicy } = await import("./memory-api.mjs");
			const { collectDiagnosticEvent } = await import("./diagnostics-collector.mjs");
			const policy = await requestMemoryPolicy(eligible.repo, credentials, deadline, client);
			if (performance.now() < deadline)
				collectDiagnosticEvent(input, { client, target: eligible, credentials, policy, runtime });
		}
		if (diagnosticOnly) process.exit(0);
		const cue = {
			client,
			target: eligible,
			binding: projectMemorySession(credentials),
			stateDirectory: memoryClientRoot(),
			off,
		};
		if (reminder) {
			// Open the log before any shell edits, including ones that emit no edit hook.
			if (input.prompt_id || input.turn_id) observe(() => proof.beginTurn(input, options));
			if (skipMemoryPrompt(input.prompt)) process.exit(0);
			// The records that cite a file are fetched ahead of the first edit, for its memory cue.
			const { primeAnchoredMemory, retrievalLocked } = await import("./graph-cues.mjs");
			// Readiness may have waited through a sign-out, a replacement or a lost page.
			if (credentials.project_memory_index) {
				const current = readPrivateMemoryCredentials();
				if (
					current?.project_memory_index?.binding !== credentials.project_memory_index.binding ||
					!checkoutMemoryHint(eligible, current) ||
					readHookPreferences()[client]?.memory === false ||
					!activeMemoryRuntime(client, runtime, undefined, scope)
				)
					process.exit(0);
			}
			primeAnchoredMemory(eligible.repo, cue);
			// A plan that keeps memories without giving them back gets no reminder; capture ran above.
			if (!retrievalLocked(eligible.repo, cue))
				result = memoryReminder(eligible.repo, conversationMemoryBinding(client, input.session_id));
			// Establish the ordinary cue first; a bounded review failure leaves it intact.
			reviewCall(reviewRuntime, "beginReviewTurn", input, reviewOptions);
			if (!input.prompt_id && !input.turn_id && reviewRuntime)
				observe(() =>
					proof.beginTurn(
						reviewCall(reviewRuntime, "reviewTurnInput", input, reviewOptions) ?? input,
						options,
					),
				);
		} else if (!capture) {
			const { memoryCue, worktreeCue } = await import("./graph-cues.mjs");
			const outputs = [
				structural ? worktreeCue(input, { ...cue, structuralSearch, deadline }) : undefined,
				memoryCue(input, cue),
			].flatMap((output) => output?.hookSpecificOutput.additionalContext ?? []);
			if (outputs.length)
				result = {
					hookSpecificOutput: { hookEventName: event, additionalContext: outputs.join("\n\n") },
				};
		}
	} else {
		result = handleEvent(input, {
			client,
			root,
			repo,
			credentials: await readMemoryCredentials(),
			deadline,
		});
	}
	if (result && performance.now() < deadline) process.stdout.write(JSON.stringify(result));
} catch {
	// An unavailable optional hook never blocks ordinary work.
} finally {
	clearTimeout(exitQuietly);
}
