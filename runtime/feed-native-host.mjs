import { createRequire } from "node:module";
import { feedHash } from "./feed-io.mjs";

// Only the opted-in macOS pilot runs ps, so other boundaries skip loading child_process.
const builtin = createRequire(import.meta.url);

/** Mac native pilot identity. Match a negotiated connection from the same live client process.
 * Read only PID, parent PID, birth time and executable name. Never read argv or environment.
 * A process shared by several workers establishes the build only. The native root still scopes data.
 */
export function nativeSaveHostInstance(client) {
	if (
		process.platform !== "darwin" ||
		client !== "claude-code" ||
		process.env.PHARAOH_NATIVE_SIBLING_SAVES !== "1"
	)
		return null;
	const { spawnSync } = builtin("node:child_process");
	const deadline = performance.now() + 40;
	let pid = process.ppid;
	for (let depth = 0; depth < 8 && pid > 1; depth++) {
		const timeLeft = Math.floor(deadline - performance.now());
		if (timeLeft <= 0) return null;
		const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "ppid=,lstart=,comm="], {
			env: { LC_ALL: "C", TZ: "UTC" },
			encoding: "utf8",
			timeout: timeLeft,
			maxBuffer: 4096,
		});
		if (result.error || result.status !== 0) return null;
		const row =
			/^(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+([^\r\n]+)$/.exec(
				result.stdout.trim(),
			);
		if (!row) return null;
		if (/(?:^|\/)claude$|\/claude\/versions\/\d+\.\d+\.\d+$/.test(row[3]))
			return feedHash(JSON.stringify([client, pid, row[2]]));
		const parent = Number(row[1]);
		if (parent === pid) return null;
		pid = parent;
	}
	return null;
}
