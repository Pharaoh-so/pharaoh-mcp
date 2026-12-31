import type { MemoryInstallScope } from "./install-scope.mjs";

export type MemoryHookClient = "claude-code" | "codex";
export type MemoryHookState = "installed" | "declined" | "absent" | "unsupported" | "unknown";
export type HookPreferences = Partial<
	Record<
		MemoryHookClient,
		{
			memory?: boolean;
			graph?: boolean;
			diagnostics?: boolean;
			capture?: boolean;
			diagnosticsPolicyVersion?: string;
			diagnosticsGeneration?: string;
		}
	>
>;
export const MEMORY_HOOK_CLIENTS: readonly MemoryHookClient[];
export function readHookPreferences(home?: string): HookPreferences;
export function writeHookPreferences(
	clients: HookPreferences,
	home?: string,
	expected?: HookPreferences,
): void;
export function resetHookPreferences(disable: boolean, home?: string): void;
/** Hold the lock every scope's setup shares, for synchronous work. Throws while another holds it. */
export function withMemoryInstallLock<T>(home: string, update: () => T): T;
export function setMemoryCapture(enabled: boolean, home?: string): void;
export function nativeMemoryClient(
	info: { name?: string } | undefined,
): MemoryHookClient | undefined;
export function memoryHookStateForClient(
	info: { name?: string; version?: string } | undefined,
	options?: {
		home?: string;
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
		scope?: MemoryInstallScope;
	},
): MemoryHookState;
export function memoryDiagnosticsForClient(
	info: { name?: string; version?: string },
	home?: string,
	scope?: MemoryInstallScope,
):
	| {
			clientName: MemoryHookClient;
			generation: string;
			versions: {
				clientVersion: string | null;
				collectionPolicyVersion: string;
				collectorVersion: string;
				capabilitySchemaVersion: string;
			};
	  }
	| undefined;
