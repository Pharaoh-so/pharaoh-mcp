/**
 * The consented update: `pharaoh_update` and `npx @pharaoh-so/mcp@latest update`. Through
 * pharaoh_update the version already installed runs every check; through npx, npm's newest
 * release runs its own checks after npx has already run it, the same trust as `install`.
 * Installs npm's newest release into a private stage, accepts it only when it is
 * provably the registry's tarball built by Pharaoh's own publishing workflow, and
 * stages it (pending.json) for the stable launcher to apply at the next session
 * start. Nothing here changes the running proxy or current.json, and any failed
 * check leaves the current version active. The one client setting it changes is
 * a Pharaoh registration still pinned to one version, which moves onto the
 * launcher (moveToLauncher) so that client follows updates too.
 *
 * Verification:
 * - every package came from registry.npmjs.org (the lockfile's `resolved`), the
 *   root from its canonical tarball URL;
 * - for the root package, the integrity npm installed and recorded in the stage's
 *   lockfile is the one npm's publish attestation (signed with the registry's key)
 *   and the SLSA provenance name; the provenance is verified with Sigstore (TUF
 *   trust root, fail closed) and must be signed for exactly PUBLISHER;
 * - `npm audit signatures` passes for every installed package;
 * - once release keys are pinned (launcher-v1.mjs), the release's manifest verifies
 *   under them (Ed25519 and ML-DSA-65), names npm's exact tarball and the
 *   provenance's source commit, and the stage installs its signed lockfile with npm
 *   ci, so every dependency's bytes are fixed by a post-quantum signature too.
 *   Before keys are pinned, dependencies resolve at update time within the
 *   package's ranges, as with `install`, checked by registry signature only.
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shellWord } from "../project-memory/local.mjs";
import { memoryHookStateForClient } from "../project-memory/preferences.mjs";
import {
	LAUNCHER_NAME,
	logUpdate,
	newerVersion,
	PINNED_SIGNERS,
	readPointer,
	receiptDigest,
	releaseSigningRequired,
	removePointer,
	type SignerPins,
	stagedReleaseVerified,
	usableVersion,
	verifyRelease,
	withActivateLock,
	writePointer,
} from "../runtime/launcher-v1.mjs";
import { fetchReleaseEvidence } from "../runtime/release-evidence.mjs";
import {
	CLIENT_LABELS,
	claudeRecoveryRoot,
	listClients,
	moveToLauncher,
	recoverClaudeDiscovery,
} from "./client-install.js";
import { heldMemoryRuntimes, memoryRuntimeFor } from "./doctor.js";
import { askYesNoInTerminal } from "./helpers.js";
import type { ClientInstallOptions, ClientOutcome } from "./install-types.js";
import {
	NPM_REGISTRY,
	OffRegistryTarballError,
	type ReleaseEvidence,
	type RuntimeOptions,
	RuntimeSetupError,
	refreshLauncher,
	stageVerifiedRuntime,
	type VerifiedRuntimeOptions,
	type VerifiedStage,
} from "./runtime.js";
import { getPackageVersion, launcherInfo, PACKAGE_NAME } from "./version.js";

/** The only build identity an update is accepted from: the public package repo's publish workflow on main. */
export const PUBLISHER =
	"https://github.com/Pharaoh-so/pharaoh-mcp/.github/workflows/publish-mcp-proxy.yml@refs/heads/main";
const ISSUER = "https://token.actions.githubusercontent.com";
const SLSA_V1 = "https://slsa.dev/provenance/v1";
const NPM_PUBLISH = "https://github.com/npm/attestation/tree/main/specs/publish/v0.1";
const WORKFLOW = {
	repository: "https://github.com/Pharaoh-so/pharaoh-mcp",
	path: ".github/workflows/publish-mcp-proxy.yml",
	ref: "refs/heads/main",
};
/** The manual path, always available: it runs whatever npm resolves, without these checks. */
const MANUAL = "npx @pharaoh-so/mcp@latest install";
const FETCH_TIMEOUT_MS = 15_000;

/** A failed check, with a short reason the receipt records. */
class UpdateRejected extends Error {
	constructor(
		readonly reason: string,
		message: string,
	) {
		super(message);
		this.name = "UpdateRejected";
	}
}

/** The update's outcome, as the CLI prints it and pharaoh_update returns it. */
export type UpdateResult = (
	| { status: "staged"; version: string; from: string }
	| { status: "current"; version: string }
	| { status: "refused"; reason: string; message: string }
	| { status: "rejected"; reason: string; version?: string; message: string }
) & {
	/** Registrations that were pinned to one version, and what moving them onto the launcher did. */
	clients?: ClientOutcome[];
	/** Clients whose memory runtime won't match this version and won't refresh at their next start. */
	strandedMemory?: ("claude-code" | "codex")[];
};

/** A Sigstore bundle check: resolves when the bundle verifies under `options`, throws otherwise. */
export type BundleVerifier = (bundle: unknown, options: Record<string, unknown>) => Promise<void>;

/** Inputs are injectable so fixtures never reach npm, Sigstore or a real home directory. */
export interface UpdateOptions {
	home?: string;
	platform?: NodeJS.Platform;
	fetchImpl?: typeof fetch;
	verifyBundle?: BundleVerifier;
	/** Fixtures only: a local registry standing in for registry.npmjs.org. */
	registry?: string;
	/** Fixtures only: client discovery and commands for moving pinned registrations. */
	clients?: ClientInstallOptions;
	/** Fixtures only: release keys to require instead of the ones pinned in the launcher. */
	releasePins?: SignerPins;
	/** Fixtures only: the launcher bytes an update puts in place, instead of this package's own. */
	launcher?: Uint8Array;
	runtime?: RuntimeOptions & Pick<VerifiedRuntimeOptions, "runAsync">;
}

interface Manifest {
	version: string;
	dist: {
		tarball?: unknown;
		integrity?: unknown;
		signatures?: unknown;
		attestations?: { url?: unknown; provenance?: { predicateType?: unknown } };
	};
}

interface Attestation {
	predicateType: string;
	bundle: { dsseEnvelope?: { payload?: string } } & Record<string, unknown>;
}

function runtimesRoot(home: string): string {
	return join(home, ".pharaoh", "runtimes", "mcp");
}

/** The signing certificate's subject alternative name in a Sigstore bundle, as Node reads it. */
function signerIdentity(bundle: unknown): string | undefined {
	const material = (
		bundle as {
			verificationMaterial?: {
				certificate?: { rawBytes?: unknown };
				x509CertificateChain?: { certificates?: Array<{ rawBytes?: unknown }> };
			};
		}
	)?.verificationMaterial;
	const raw =
		material?.certificate?.rawBytes ?? material?.x509CertificateChain?.certificates?.[0]?.rawBytes;
	if (typeof raw !== "string") return undefined;
	try {
		return new X509Certificate(Buffer.from(raw, "base64")).subjectAltName;
	} catch {
		return undefined;
	}
}

/**
 * Sigstore's own verifier, loaded only when an update runs. Sigstore matches a
 * certificate identity as an unanchored pattern (`.` matches anything, and a
 * branch named main-x would pass for main), so a required identity is first
 * compared exactly with the bundle's certificate, then passed escaped and anchored.
 *
 * @param bundle - A Sigstore bundle from npm's attestations
 * @param options - Sigstore's verify options; certificateIdentityURI is an exact identity
 */
export async function verifySigstoreBundle(
	bundle: unknown,
	options: Record<string, unknown>,
): Promise<void> {
	const identity = options.certificateIdentityURI;
	if (typeof identity === "string") {
		if (signerIdentity(bundle) !== `URI:${identity}`)
			throw new Error("The bundle was signed for another identity.");
		options = {
			...options,
			certificateIdentityURI: `^${identity.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
		};
	}
	const { verify } = await import("sigstore");
	await verify(bundle as Parameters<typeof verify>[0], options);
}

async function getJson(url: string, options: UpdateOptions): Promise<unknown> {
	const res = await (options.fetchImpl ?? fetch)(url, {
		headers: { accept: "application/json" },
		redirect: "error",
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});
	if (!res.ok) throw new UpdateRejected("registry-unavailable", `npm answered ${res.status}.`);
	return res.json();
}

/**
 * Whether a staged update would still activate: its directory checks out, its receipt is the
 * one recorded and, once release keys are pinned, it holds evidence that verifies under them.
 * An older updater may have staged without evidence; such a pending is staged again.
 */
function stagedIntact(root: string, pending: Record<string, unknown>, pins: SignerPins): boolean {
	return (
		usableVersion(root, pending.version) !== null &&
		receiptDigest(root, String(pending.version)) === pending.receiptDigest &&
		(!releaseSigningRequired(pins) || stagedReleaseVerified(root, String(pending.version), pins))
	);
}

/** The hex sha512 of an `sha512-<base64>` integrity value. */
function sha512Hex(integrity: string): string {
	return Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
}

/**
 * Every package in the stage's lockfile came from the registry with an sha512
 * integrity value, and the root package is this exact version from its
 * canonical tarball URL.
 *
 * @returns The root package's integrity value
 */
function checkLockfile(staging: string, version: string, registry: string): string {
	let lock: {
		packages?: Record<string, { resolved?: unknown; integrity?: unknown; link?: unknown }>;
	};
	try {
		lock = JSON.parse(readFileSync(join(staging, "package-lock.json"), "utf8"));
	} catch {
		throw new UpdateRejected("no-lockfile", "npm left no lockfile to check.");
	}
	const packages = Object.entries(lock.packages ?? {}).filter(([path]) => path !== "");
	if (!packages.length) throw new UpdateRejected("no-lockfile", "npm's lockfile lists nothing.");
	for (const [path, entry] of packages) {
		if (
			entry.link ||
			typeof entry.resolved !== "string" ||
			!entry.resolved.startsWith(registry) ||
			typeof entry.integrity !== "string" ||
			!entry.integrity.startsWith("sha512-")
		)
			throw new UpdateRejected("off-registry", `${path} did not come from ${registry}.`);
	}
	const root = lock.packages?.["node_modules/@pharaoh-so/mcp"];
	if (root?.resolved !== `${registry}@pharaoh-so/mcp/-/mcp-${version}.tgz`)
		throw new UpdateRejected("off-registry", "The package did not come from its registry tarball.");
	return root.integrity as string;
}

/** The in-toto statement inside a bundle's DSSE envelope, and a check of its subject. */
function checkSubject(attestation: Attestation, version: string, integrity: string) {
	let statement: {
		subject?: Array<{ name?: string; digest?: { sha512?: string } }>;
		predicate?: {
			buildDefinition?: {
				externalParameters?: { workflow?: Record<string, unknown> };
				resolvedDependencies?: Array<{ digest?: { gitCommit?: string } }>;
			};
		};
	};
	try {
		statement = JSON.parse(
			Buffer.from(attestation.bundle.dsseEnvelope?.payload ?? "", "base64").toString("utf8"),
		);
	} catch {
		throw new UpdateRejected("bad-attestation", "An attestation could not be read.");
	}
	const subject = statement.subject?.[0];
	if (
		statement.subject?.length !== 1 ||
		subject?.name !== `pkg:npm/%40pharaoh-so/mcp@${version}` ||
		subject.digest?.sha512 !== sha512Hex(integrity)
	)
		throw new UpdateRejected(
			"digest-mismatch",
			"An attestation names other bytes than npm installed.",
		);
	return statement;
}

/**
 * Accept or reject a staged install (see the module comment), then write its
 * receipt into the stage, where it is published with the version directory.
 */
async function verifyStage(
	stage: VerifiedStage,
	manifest: Manifest,
	registry: string,
	options: UpdateOptions,
	source: string,
	signed: { sourceRevision: string; manifest: string } | null,
): Promise<void> {
	const { version, dist } = manifest;
	const integrity = checkLockfile(stage.staging, version, registry);
	if (dist.integrity !== integrity)
		throw new UpdateRejected(
			"digest-mismatch",
			"npm installed other bytes than the registry lists.",
		);
	if (!Array.isArray(dist.signatures) || !dist.signatures.length)
		throw new UpdateRejected("unsigned", "The registry lists no signature for this release.");
	const url = dist.attestations?.url;
	if (dist.attestations?.provenance?.predicateType !== SLSA_V1 || typeof url !== "string")
		throw new UpdateRejected("no-provenance", "This release has no build provenance.");
	if (!url.startsWith(`${registry}-/npm/v1/attestations/`))
		throw new UpdateRejected("off-registry", "The provenance is not on the registry.");
	const { attestations } = (await getJson(url, options)) as { attestations?: Attestation[] };
	const find = (type: string) => attestations?.find((entry) => entry.predicateType === type);
	const publish = find(NPM_PUBLISH);
	const provenance = find(SLSA_V1);
	if (!publish || !provenance)
		throw new UpdateRejected("no-provenance", "The registry's attestations are incomplete.");
	checkSubject(publish, version, integrity);
	const statement = checkSubject(provenance, version, integrity);
	const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
	if (
		workflow?.repository !== WORKFLOW.repository ||
		workflow.path !== WORKFLOW.path ||
		workflow.ref !== WORKFLOW.ref
	)
		throw new UpdateRejected(
			"wrong-publisher",
			"This release was not built by Pharaoh's workflow.",
		);
	const commit = statement.predicate?.buildDefinition?.resolvedDependencies?.[0]?.digest?.gitCommit;
	if (signed && commit !== signed.sourceRevision)
		throw new UpdateRejected(
			"source-mismatch",
			"The signed release and its build provenance name different source commits.",
		);
	const { keys } = (await getJson(`${registry}-/npm/v1/keys`, options)) as {
		keys?: Array<{ keyid?: string; key?: string; expires?: unknown }>;
	};
	// A registry key past its expiry signs nothing new.
	const live = (keys ?? []).filter(
		(key) => typeof key.expires !== "string" || Date.parse(key.expires) > Date.now(),
	);
	const pem = new Map(
		live.map((key) => [
			key.keyid,
			`-----BEGIN PUBLIC KEY-----\n${key.key}\n-----END PUBLIC KEY-----`,
		]),
	);
	const tuf = { tufCachePath: join(runtimesRoot(options.home ?? homedir()), ".sigstore") };
	const verifyBundle = options.verifyBundle ?? verifySigstoreBundle;
	/** Sigstore's trust root couldn't be fetched: unverifiable, which is not a bad signature. */
	const unreachable = (error: unknown) =>
		/^TUF_/.test(String((error as { code?: unknown })?.code ?? ""))
			? new UpdateRejected(
					"sigstore-unreachable",
					"Pharaoh could not reach Sigstore to verify this release.",
				)
			: null;
	try {
		await verifyBundle(publish.bundle, { ...tuf, keySelector: (hint: string) => pem.get(hint) });
	} catch (error) {
		throw (
			unreachable(error) ??
			new UpdateRejected("bad-signature", "npm's signature on this release did not verify.")
		);
	}
	try {
		await verifyBundle(provenance.bundle, {
			...tuf,
			certificateIssuer: ISSUER,
			certificateIdentityURI: PUBLISHER,
		});
	} catch (error) {
		throw (
			unreachable(error) ??
			new UpdateRejected("bad-provenance", "This release's build provenance did not verify.")
		);
	}
	const audit = await stage.npm(["audit", "signatures", "--json"]);
	let report: { invalid?: unknown[]; missing?: unknown[] } = {};
	try {
		report = JSON.parse(audit.stdout);
	} catch {
		// An unreadable report fails below.
	}
	if (audit.code !== 0 || report.invalid?.length !== 0 || report.missing?.length !== 0)
		throw new UpdateRejected("bad-signature", "npm's signature check of the dependencies failed.");
	writeFileSync(
		join(stage.staging, ".pharaoh-verified.json"),
		JSON.stringify({
			package: PACKAGE_NAME,
			version,
			tarball: dist.tarball,
			integrity,
			publisher: PUBLISHER,
			...(signed && { sourceRevision: signed.sourceRevision, releaseManifest: signed.manifest }),
			source,
			verifiedAt: new Date().toISOString(),
			id: randomUUID(),
		}),
		{ mode: 0o600 },
	);
}

/**
 * Verify npm's newest release and stage it for the next session start.
 *
 * @param source - Who asked: "tool" (pharaoh_update) or "terminal" (the CLI)
 * @param options - Fixtures
 * @returns What happened; the receipt is in ~/.pharaoh/runtimes/mcp/update.log
 */
export async function runUpdate(
	source: "tool" | "terminal",
	options: UpdateOptions = {},
): Promise<UpdateResult> {
	const home = options.home ?? homedir();
	const root = runtimesRoot(home);
	if ((options.platform ?? process.platform) === "win32")
		return { status: "refused", reason: "windows", message: `On Windows, update with ${MANUAL}.` };
	const current = readPointer(root, "current.json");
	if (!usableVersion(root, current?.version))
		return {
			status: "refused",
			reason: "no-launcher",
			message: `Run ${MANUAL} once; from then on Pharaoh can update itself when you accept.`,
		};
	const result = await stageNewest(source, root, current?.version as string, options);
	const pins = options.releasePins ?? PINNED_SIGNERS.release;
	if (releaseSigningRequired(pins)) {
		// A pending an older updater staged without evidence must not activate under an older
		// launcher once releases are signed, whatever this run's outcome.
		await discardUnverifiedPending(root, pins);
		// An install that only ever self-updated still runs its first launcher. Once this run has
		// staged a release with verified evidence, put this package's launcher in front of it, so
		// activation re-checks it under these pins. Never before: a pinned launcher in front of an
		// updater that stages without evidence would discard every update it stages.
		if (result.status === "staged")
			try {
				refreshLauncher(root, current?.version as string, options.launcher);
			} catch {
				// The staged release still activates under the launcher there; the next update retries.
			}
	}
	// Even with nothing newer, a client pinned to one version would never run a newer one.
	const clients = movePinnedClients(root, home, options);
	const stranded =
		result.status === "staged" || result.status === "current"
			? strandedMemory(home, result.version, options)
			: [];
	return {
		...result,
		...(clients.length ? { clients } : {}),
		...(stranded.length ? { strandedMemory: stranded } : {}),
	};
}

/**
 * Clients whose memory runtime won't match `version` and won't refresh on its own: a client
 * refreshes its runtime at its next session start only through Pharaoh's exact hook entry
 * ("installed") or a fresh one ("absent"). Until it matches, design guidance and recall stay
 * off in every client (memoryRuntimeStates). Reads files only.
 */
function strandedMemory(
	home: string,
	version: string,
	options: UpdateOptions,
): ("claude-code" | "codex")[] {
	const env = options.clients?.env ?? process.env;
	return heldMemoryRuntimes(memoryRuntimeFor(home, version))
		.map(({ client }) => client)
		.filter(
			(client) =>
				!["installed", "absent"].includes(
					memoryHookStateForClient({ name: client }, { home, env }),
				),
		);
}

/** Remove a pending whose release has no evidence that verifies under `pins`, under .activate-lock. */
async function discardUnverifiedPending(root: string, pins: SignerPins): Promise<void> {
	await withActivateLock(
		root,
		() => {
			const pending = readPointer(root, "pending.json");
			if (!pending || stagedReleaseVerified(root, String(pending.version), pins)) return;
			removePointer(root, "pending.json");
			logUpdate(root, {
				event: "discarded",
				version: pending.version,
				reason: "release-unverified",
			});
		},
		{ waitMs: 5_000 },
	);
}

/** Move pinned registrations onto the launcher; a failure here never changes the update's outcome. */
function movePinnedClients(root: string, home: string, options: UpdateOptions): ClientOutcome[] {
	const launcher = join(root, LAUNCHER_NAME);
	if (!existsSync(launcher)) return [];
	try {
		return moveToLauncher(launcher, { home, platform: options.platform, ...options.clients });
	} catch {
		return [];
	}
}

/**
 * Fetch and verify the release's signed evidence: both signatures from pinned keys,
 * naming npm's exact tarball for this version. The source commit is checked against
 * the build provenance once that has verified (verifyStage).
 */
async function signedRelease(
	version: string,
	manifest: Manifest,
	pins: SignerPins,
	options: UpdateOptions,
): Promise<ReleaseEvidence & { sourceRevision: string }> {
	let evidence: ReleaseEvidence;
	try {
		evidence = await fetchReleaseEvidence(version, { fetchImpl: options.fetchImpl });
	} catch {
		throw new UpdateRejected(
			"no-release-signature",
			"This release has no signed release manifest.",
		);
	}
	let claims: { sourceRevision: string; integrity: string };
	try {
		claims = verifyRelease(evidence.manifest, evidence.lock, { version, pins });
	} catch (error) {
		throw new UpdateRejected(
			"bad-release-signature",
			`The release's Ed25519 and ML-DSA-65 signatures did not verify: ${(error as Error).message}.`,
		);
	}
	if (claims.integrity !== manifest.dist.integrity)
		throw new UpdateRejected("digest-mismatch", "npm lists other bytes than the signed release.");
	return { ...evidence, sourceRevision: claims.sourceRevision };
}

/** Verify npm's newest release and stage it; `from` is the version current.json names. */
async function stageNewest(
	source: "tool" | "terminal",
	root: string,
	from: string,
	options: UpdateOptions,
): Promise<UpdateResult> {
	const home = options.home ?? homedir();
	const registry = options.registry ?? NPM_REGISTRY;
	const pins = options.releasePins ?? PINNED_SIGNERS.release;
	let version: string | undefined;
	try {
		const manifest = (await getJson(`${registry}@pharaoh-so%2fmcp/latest`, options)) as Manifest;
		version = manifest?.version;
		if (typeof version !== "string" || !manifest.dist)
			throw new UpdateRejected("registry-unavailable", "npm's answer had no version.");
		const pending = readPointer(root, "pending.json");
		if (!newerVersion(version, from)) return { status: "current", version: from };
		// A staged version that still checks out stands; a broken one is restaged below.
		if (pending && !newerVersion(version, pending.version) && stagedIntact(root, pending, pins))
			return { status: "staged", version: pending.version as string, from };
		const evidence = releaseSigningRequired(pins)
			? await signedRelease(version, manifest, pins, options)
			: null;
		const existing = readPointer(join(root, version), ".pharaoh-verified.json");
		if (
			usableVersion(root, version) &&
			existing?.integrity === manifest.dist.integrity &&
			(!evidence || stagedReleaseVerified(root, version, pins))
		) {
			logUpdate(root, { event: "reused", version, source });
		} else {
			await stageVerifiedRuntime(
				{ ...options.runtime, home, version, registry, ...(evidence && { evidence }) },
				(stage) =>
					verifyStage(
						stage,
						manifest,
						registry,
						options,
						source,
						evidence && {
							sourceRevision: evidence.sourceRevision,
							manifest: createHash("sha256").update(evidence.manifest).digest("hex"),
						},
					),
			);
		}
		const digest = receiptDigest(root, version);
		const staged = await withActivateLock(
			root,
			() => {
				// Another update or activation may have moved on meanwhile: report what holds now.
				const now = readPointer(root, "current.json");
				const queued = readPointer(root, "pending.json");
				if (!newerVersion(version, now?.version))
					return { status: "current", version: String(now?.version) } as const;
				if (queued && !newerVersion(version, queued.version) && stagedIntact(root, queued, pins))
					return { status: "staged", version: String(queued.version), from } as const;
				writePointer(root, "pending.json", { version, receiptDigest: digest, source });
				return null;
			},
			{ waitMs: 5_000 },
		);
		if (!staged.held)
			throw new UpdateRejected(
				"busy",
				"Another Pharaoh update was being applied. Try again shortly.",
			);
		if (staged.value) {
			logUpdate(root, { event: "superseded", version, source });
			return staged.value;
		}
		logUpdate(root, { event: "staged", version, from, source });
		return { status: "staged", version, from };
	} catch (error) {
		const reason =
			error instanceof UpdateRejected
				? error.reason
				: error instanceof OffRegistryTarballError
					? "off-registry"
					: error instanceof RuntimeSetupError
						? "install-failed"
						: "unverifiable";
		const message =
			error instanceof UpdateRejected || error instanceof RuntimeSetupError
				? error.message
				: "Pharaoh could not reach npm or Sigstore to verify the update.";
		logUpdate(root, { event: "rejected", version, reason, source });
		return {
			status: "rejected",
			reason,
			version,
			message: `${message} Pharaoh ${from} stays active.`,
		};
	}
}

/**
 * The line the CLI prints and pharaoh_update returns for an outcome.
 * @param result - What runUpdate returned
 */
function describeUpdate(result: UpdateResult): string {
	const stranded = result.strandedMemory?.map((client) => ({ client }));
	return [
		describeVersion(result),
		...describeClients(result.clients),
		...(stranded
			? [
					`${listClients(stranded)}: the project memory runtime won't match that version or refresh on its own. Until it does, design guidance and recall are off in every client. ${MANUAL} refreshes it.`,
				]
			: []),
	].join("\n");
}

function describeVersion(result: UpdateResult): string {
	switch (result.status) {
		case "staged":
			return `Pharaoh ${result.version} passed verification (npm's registry signature and its build provenance from Pharaoh-so/pharaoh-mcp) and is staged. It becomes active when you start your next session; ${result.from} keeps running until then.`;
		case "current":
			return `Pharaoh ${result.version} is the newest release.`;
		case "refused":
			return result.message;
		case "rejected":
			return `Pharaoh did not stage ${result.version ?? "the update"}: ${result.message}`;
	}
}

/** Which pinned clients now follow updates, and any that need the person: an open Desktop, a failed write. */
function describeClients(clients: readonly ClientOutcome[] = []): string[] {
	const moved = clients.filter((client) => client.status === "configured");
	const attention = clients.filter(
		(client) =>
			client.detail &&
			(client.desktopOpen || ["failed", "ambiguous", "unavailable"].includes(client.status)),
	);
	return [
		...(moved.length
			? [
					`${listClients(moved)}: now start through Pharaoh's launcher and run the newest version from the next session.`,
				]
			: []),
		...attention.map((client) => `${CLIENT_LABELS[client.client]}: ${client.detail}`),
	];
}

/** Print a version-pinned command only for the exact eligible launch directory. */
export function claudeRecoveryCommand(version: string, cwd: string) {
	const root = claudeRecoveryRoot(cwd);
	if (root) return `npx ${PACKAGE_NAME}@${version} recover-claude ${shellWord(root)}`;
}

/** Require this version's launcher bytes, even after a different checkout already activated it. */
export async function recoveryLauncher(root: string) {
	const version = getPackageVersion();
	const result = await withActivateLock(
		root,
		() => {
			const current = readPointer(root, "current.json")?.version;
			const pending = readPointer(root, "pending.json");
			if (
				typeof current !== "string" ||
				(version !== current &&
					(pending?.version !== version ||
						!newerVersion(version, current) ||
						!stagedIntact(root, pending, PINNED_SIGNERS.release)))
			)
				return;
			if (!usableVersion(root, version) || !stagedReleaseVerified(root, version)) return;
			const source = join(root, version, "node_modules", PACKAGE_NAME, "runtime", LAUNCHER_NAME);
			const own = readFileSync(new URL("../runtime/launcher-v1.mjs", import.meta.url));
			const matches = (path: string) =>
				realpathSync(path) === path &&
				lstatSync(path).isFile() &&
				lstatSync(path).size === own.length &&
				readFileSync(path).equals(own);
			const path = join(root, LAUNCHER_NAME);
			if (!matches(source) || !refreshLauncher(root, current, own) || !matches(path)) return;
			return path;
		},
		{ waitMs: 500 },
	);
	return result.held ? result.value : undefined;
}

/** Normal launcher activation precedes any prompt. No stdio, tool or installer fallback. */
export async function runClaudeRecovery(args: string[], entry: string): Promise<number> {
	if (!process.stdin.isTTY || !process.stderr.isTTY || process.platform === "win32") return 1;
	try {
		const version = getPackageVersion();
		const launcher = launcherInfo();
		const root = args.at(-1);
		if (
			!root ||
			args.length !== (launcher ? 2 : 1) ||
			claudeRecoveryRoot(process.cwd(), true) !== root
		)
			return 1;
		if (!launcher) {
			const path = await recoveryLauncher(runtimesRoot(realpathSync(homedir())));
			if (!path) return 1;
			return (
				spawnSync(process.execPath, [path, "recover-claude", version, root], { stdio: "inherit" })
					.status ?? 1
			);
		}
		if (launcher.version !== version || args[0] !== version) return 1;
		const done = await recoverClaudeDiscovery(entry, root, (checkout) =>
			askYesNoInTerminal(
				`The old Claude setup saved only this path. Confirm this is the original checkout.\n${JSON.stringify(checkout)}\nRestore Pharaoh Local for this checkout and add Claude hooks for its subfolders? [y/N] `,
				false,
			),
		);
		if (done === "failed") {
			process.stderr.write(
				`Claude can connect at the checkout root. Subfolder setup failed. To retry, run\nnpx ${PACKAGE_NAME}@${version} recover-claude ${shellWord(root)}\n`,
			);
			return 1;
		}
		if (done === "disabled") {
			process.stderr.write(
				"Claude can connect at the checkout root. Some subfolder hooks are disabled or customized.\n",
			);
			return 0;
		}
		if (done === "ready") {
			process.stderr.write(
				"Claude discovery restored. Start a new Claude session in this checkout.\n",
			);
			return 0;
		}
	} catch {
		// Keep recovery failure separate from install and proxy startup.
	}
	return 1;
}

/**
 * `npx @pharaoh-so/mcp@latest update [--json]`, and the child process pharaoh_update runs.
 * @param args - Arguments after `update`
 * @returns A shell exit status: 0 staged or already current, 1 otherwise
 */
export async function runUpdateCommand(args: readonly string[]): Promise<number> {
	const result = await runUpdate(args.includes("--from-tool") ? "tool" : "terminal");
	if (
		args.length === 0 &&
		process.stdin.isTTY &&
		process.stderr.isTTY &&
		(result.status === "staged" || result.status === "current")
	) {
		const recovery = claudeRecoveryCommand(result.version, process.cwd());
		if (recovery) {
			process.stdout.write(
				`${describeUpdate(result)}\nTo restore Claude in this checkout, run\n${recovery}\n`,
			);
			return 0;
		}
	}
	process.stdout.write(
		args.includes("--json") ? `${JSON.stringify(result)}\n` : `${describeUpdate(result)}\n`,
	);
	return result.status === "staged" || result.status === "current" ? 0 : 1;
}

/**
 * pharaoh_update inside a running proxy: run the update in a child process of
 * this same version (npm would block the proxy's event loop) and answer with
 * its outcome. The child never goes through the launcher, so nothing activates,
 * and the running proxy is never changed.
 *
 * @param signal - The tool call's abort signal; aborting stops the child
 * @returns The reply text, and whether it reports a failure
 */
export async function updateFromTool(
	signal: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
	const entry = fileURLToPath(new URL("./index.js", import.meta.url));
	const result = await new Promise<UpdateResult>((resolveRun) => {
		execFile(
			process.execPath,
			[entry, "update", "--from-tool", "--json"],
			{ signal, timeout: 300_000, maxBuffer: 65_536, encoding: "utf8" },
			(_error, stdout) => {
				try {
					resolveRun(JSON.parse(String(stdout).trim().split("\n").pop() ?? ""));
				} catch {
					resolveRun({
						status: "rejected",
						reason: "unfinished",
						message: "The update check did not finish. The current version stays active.",
					});
				}
			},
		);
	});
	return {
		text: describeUpdate(result),
		isError: result.status === "rejected" || result.status === "refused",
	};
}
