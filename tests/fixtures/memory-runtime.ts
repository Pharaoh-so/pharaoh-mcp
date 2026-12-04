/** Project memory runtimes on disk, as an install leaves them, for the checks that compare them. */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { memoryActivePath, memoryClientRoot } from "../../project-memory/client-settings.mjs";

/** This package's project-memory files, which the hook compares runtimes against. */
export const PACKAGE_MEMORY = new URL("../../project-memory/", import.meta.url);

/**
 * Write one memory runtime (owner-private, as installMemoryBundle makes it) from `source`'s files.
 * @param edited - A file written as an older release's copy instead, so the runtime is stale
 */
export function memoryRuntime(
	home: string,
	digest: string,
	source = PACKAGE_MEMORY,
	edited?: string,
) {
	const directory = join(memoryClientRoot(home), digest);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	for (const name of readdirSync(source))
		if (name.endsWith(".mjs"))
			writeFileSync(
				join(directory, name),
				name === edited ? "// an older release\n" : readFileSync(new URL(name, source)),
				{ mode: 0o600 },
			);
}

/** Point each client at a runtime, globally or for one checkout's Local install. */
export function activate(
	home: string,
	clients: Record<string, string>,
	scope?: { kind: "local"; root: string },
) {
	writeFileSync(memoryActivePath(memoryClientRoot(home), scope), JSON.stringify(clients), {
		mode: 0o600,
	});
}
