/** The private installation boundary shared by setup and bundled memory hooks. */
export type MemoryInstallScope = { kind: "global" } | { kind: "local"; root: string };
export function setMemoryInstallScope(scope?: MemoryInstallScope): void;
export function memoryInstallScope(): MemoryInstallScope | undefined;
export function memoryScopeKey(scope?: MemoryInstallScope): string | null;
export function memoryActivePath(root: string, scope?: MemoryInstallScope): string;
export function memorySettingsPath(
	client: string,
	home: string,
	env: NodeJS.ProcessEnv,
	scope?: MemoryInstallScope,
): string;
export function memoryScopeMatches(cwd: unknown, scope?: MemoryInstallScope): boolean;
export function worktreeRoots(
	raw: string,
	platform?: Pick<typeof import("node:path"), "isAbsolute" | "normalize" | "sep">,
): { roots: string[]; bare: boolean };
/** Canonical roots with hashes over paths and bigint filesystem identities. */
export interface InstallCheckout {
	root: string;
	id: string;
	main: string;
	mainId: string;
}
export function installCheckout(cwd: string, deadline?: number): InstallCheckout;
/** Exclude untracked generated files locally, or throw before writing tracked or unsafe paths. */
export function ensureLocalPrivatePaths(
	scope: MemoryInstallScope | undefined,
	paths: string[],
): void;
