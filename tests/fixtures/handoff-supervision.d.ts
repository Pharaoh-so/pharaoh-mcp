// Test doubles call the private runtime modules directly. Reuse the installed
// request, result and storage contracts and describe only the seams exercised.
declare module "*/runtime/handoff-workers.mjs" {
	function supervisorInstallation(
		launchId: string,
		client: "codex" | "claude-code",
		server?: string,
	): Promise<{ access(): Promise<import("../../runtime/handoff.mjs").HandoffManagerSession> }>;
	function prepareRegistration(
		source: import("../../runtime/handoff.mjs").HandoffManagerSession,
		destination: Pick<
			import("../../runtime/handoff.mjs").HandoffManagerSession,
			"root" | "client" | "taskScope" | "generation" | "current"
		>,
		assignment: Worker,
	): Promise<() => void>;
	type Awaitable<T> = T | Promise<T>;
	type Worker = {
		provider: string;
		pin: string;
		origin: string;
		destination: string;
		baseline: string;
		head: string;
		branch: string;
	};
	type Exit = { code: number | null; exitSignal: NodeJS.Signals | null };
	type Executable = {
		binDirectory: string;
		verifiedExecutable: string;
		currentExecutable?(opened?: import("node:fs").BigIntStats): boolean;
	};
	interface WorkerAdapter {
		wake?(
			runId: string,
			launchId: string,
			source?: import("../../runtime/handoff.mjs").HandoffManagerSession,
		): Promise<void>;
		verifyInstallation(
			worker: Worker,
			cwd: string,
		): Awaitable<Executable & { trustedCheckout: boolean; hooksVerified: boolean }>;
		verifyBaseline(worker: Worker): Awaitable<boolean>;
		openLaunchChannel(
			worker: Worker,
		): Awaitable<{ environment: NodeJS.ProcessEnv; close(): Awaitable<void> }>;
	}
	interface WorkerService extends WorkerAdapter {
		claim(id: string): Awaitable<Worker | undefined>;
		expectSession(worker: Worker, session: string): Awaitable<boolean>;
		admitSpawn(worker: Worker, sessionRef?: string): Awaitable<boolean>;
		recordFailure(worker: Worker): Awaitable<void>;
		recordExit(worker: Worker, result: Exit, coverage: { coverage: "partial" }): Awaitable<unknown>;
	}
	function firstCodexSession(
		stdout: import("node:stream").Readable,
		timeout?: number,
	): Promise<string>;
	function workerCommand(
		provider: string,
		pin: string,
		session?: string,
	): { file: string; args: string[] };
	function superviseHandoffWorker(
		launch: string,
		service: WorkerService,
		signal: AbortSignal,
	): Promise<void>;
	function handoffCheckoutDigest(root: string): Promise<string>;
	function matchingHandoffCheckout(worker: Worker): Promise<boolean>;
	function observedLocalCommit(
		worker: Worker & { destinationIdentity: string; observedFiles?: [string, string][] },
		head: string,
	): string | undefined;
	function standaloneCodexExecutable(
		home: string,
		platform?: NodeJS.Platform,
		arch?: string,
	): Executable | undefined;
	function nativeExecutable(
		client: "codex" | "claude-code",
		platform?: NodeJS.Platform,
	): Executable | undefined;
}

declare module "*/runtime/handoff-manager.mjs" {
	type Services = import("../../runtime/handoff.mjs").HandoffManagerServices;
	type Request = import("../../runtime/handoff.mjs").HandoffManagerRequest;
	type Session = Awaited<ReturnType<Services["access"]>>;
	type Result = import("../../runtime/handoff.mjs").HandoffManagerResult;
	type Store = import("../../project-memory/handoff-store.mjs").HandoffManagerStore;
	type Ledger = Parameters<
		import("../../project-memory/handoff-store.mjs").HandoffManagerTransaction<void>
	>[0];
	type Assignment = import("../../project-memory/handoff-store.mjs").HandoffManagerAssignment & {
		phase: string;
		released: boolean;
		currentPin: string;
		proof?: unknown;
		operations: unknown[];
	};
	type Adapter = import("../../runtime/handoff-workers.mjs").WorkerAdapter;
	type Supervisor = import("../../runtime/handoff-workers.mjs").WorkerService;
	type Event = Pick<Parameters<Store["openOrigin"]>[2], "destination" | "generation" | "taskId"> & {
		pin?: string;
		session?: string;
		kind: string;
		launchId: string;
		[key: string]: unknown;
	};
	type Catalog = Pick<Store, "task">;
	type Grant = {
		action: string;
		authority: string;
		runId: string;
		scopeDigest: string;
		dispatchConsent: boolean;
		provider: string;
		selection: {
			id: string;
			pin: string;
			generation: number;
			destination?: string;
			dependencies: string[];
		}[];
		retryLaunches?: string[];
		requestId?: number;
	};
	interface Dispatcher {
		authorize(request: Grant): Promise<Grant>;
		transact(update: (state: Ledger, catalog: Catalog) => unknown): unknown;
		read(read: (state: Ledger, catalog: Catalog) => unknown): unknown;
		wake(runId: string, launchId: string): Promise<void>;
		stop(run: Ledger["runs"][number]): Promise<void>;
	}
	function runHandoffManager(
		request: { action: "status" },
		deps: { authorize(request: { action: "status" }): Promise<null> },
	): Promise<never>;
	function runHandoffManager(
		request: Grant,
		deps: Dispatcher,
	): Promise<{ assignments: Assignment[] }>;
	function claimHandoffWorker(
		state: Ledger,
		store: Catalog,
		launch: string,
	): Assignment | undefined;
	function admitHandoffSpawn(state: Ledger, store: Catalog, assignment: Assignment): boolean;
	function recordHandoffEvent(state: Ledger, store: Catalog, event: Event): Assignment;
	function recordHandoffSupervisorFailure(state: Ledger, store: Catalog, launch: string): void;
	function selectHandoffTasks(
		members: { id: string; parent?: string }[],
		selection:
			| { kind: "all" }
			| { kind: "subtree"; id: string }
			| { kind: "leaves"; ids: string[] },
		complete: boolean,
	): string[];
	function createHandoffSupervisorService(
		id: string,
		deps: Pick<Dispatcher, "transact" | "read"> & { wake?: Adapter["wake"] },
	): {
		claim(): Promise<Assignment | undefined>;
		admitSpawn(): boolean | Promise<boolean>;
		recordFailure(worker: Assignment | undefined, beforeSpawn: boolean, error: unknown): unknown;
		recordExit(worker: null, result: import("../../runtime/handoff-workers.mjs").Exit): unknown;
		continueSupervision(): boolean | Promise<boolean>;
	};
	function installedHandoffSupervisor(
		id: string,
		access: Services["access"],
		adapter: Adapter & {
			authorized(launchId: string, session: Session): boolean;
			verifyEvent(assignment: Assignment, event: Event, session: Session): boolean;
		},
	): Supervisor;
	function issueHandoffBatch(
		session: Session,
		sessionRef: string,
		count: number,
	): Promise<{
		status: string;
		message?: string;
		grant?: string;
		count?: number;
	}>;
	type InstalledServices = Pick<Services, "access"> & {
		preflight(
			provider: Session["client"],
			assignment: Pick<Assignment, "id" | "pin" | "generation"> & { destination: string },
			session: Session,
		): Promise<boolean>;
		wake(runId: string, launchId: string, session: Session): Promise<void>;
	};
	function runInstalledHandoffManager(
		request: import("../../runtime/handoff.mjs").HandoffBatchRequest,
		deps: InstalledServices & { nativeSessionRef: string },
	): Promise<import("../../runtime/handoff.mjs").HandoffBatchResult>;
	function runInstalledHandoffManager(request: Request, deps: InstalledServices): Promise<Result>;
}
