/** Run every standalone proxy test, including its realistic auth/SSE integrations. */
import { relative, sep } from "node:path";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const nativeLatencyTests = "tests/native-feed-hook.test.ts";
const shared = { testTimeout: 30_000, hookTimeout: 30_000 };

const publicQuality =
	process.env.GITHUB_ACTIONS === "true" &&
	process.env.GITHUB_REPOSITORY === "Pharaoh-so/pharaoh-mcp" &&
	process.env.GITHUB_JOB === "quality" &&
	(process.env.GITHUB_EVENT_NAME === "pull_request" ||
		(process.env.GITHUB_EVENT_NAME === "push" && process.env.GITHUB_REF === "refs/heads/main"));

class QualitySequencer extends BaseSequencer {
	override async sort(files: TestSpecification[]) {
		const sorted = await super.sort(files);
		const { config, cache } = this.ctx;
		if (config.shard) return sorted;

		// Cold runs sort by file size, which starts these two long tests too late.
		let automatic: TestSpecification | undefined;
		let move: TestSpecification | undefined;
		let auth: TestSpecification | undefined;
		let workers: TestSpecification | undefined;
		let duplicateAuthOrWorkers = false;
		for (const file of sorted) {
			const path = relative(config.root, file.moduleId).replaceAll(sep, "/");
			if (cache.getFileTestResults(`${file.project.name}:${path}`)) return sorted;
			if (file.project.name !== "unit") continue;
			if (path === "tests/handoff-automatic.test.ts") {
				if (automatic) return sorted;
				automatic = file;
			} else if (path === "tests/handoff-machine-move.test.ts") {
				if (move) return sorted;
				move = file;
			} else if (path === "tests/auth-flow-e2e.integration.test.ts") {
				if (auth) duplicateAuthOrWorkers = true;
				auth = file;
			} else if (path === "tests/handoff-workers.test.ts") {
				if (workers) duplicateAuthOrWorkers = true;
				workers = file;
			}
		}
		if (!automatic || !move || automatic.project !== move.project) return sorted;

		const project = automatic.project;
		const rest = sorted.filter(
			(file) => file.project === project && file !== automatic && file !== move,
		);
		// Fifth gives the auth proxies time to finish before the worker tests.
		// Earlier slots pushed the long Handoff runtime into the same window in CI replays.
		if (!duplicateAuthOrWorkers && auth?.project === project && workers?.project === project) {
			const authIndex = rest.indexOf(auth);
			if (authIndex > 2) {
				rest.splice(authIndex, 1);
				rest.splice(2, 0, auth);
			}
		}
		const units = [automatic, move, ...rest];
		let next = 0;
		return sorted.map((file) => (file.project === project ? units[next++] : file));
	}
}

export default defineConfig({
	test: {
		...(publicQuality ? { sequence: { sequencer: QualitySequencer } } : {}),
		projects: [
			{
				test: {
					...shared,
					name: "unit",
					include: ["tests/**/*.test.ts"],
					exclude: [nativeLatencyTests],
					sequence: { groupOrder: 0 },
				},
			},
			{
				test: {
					...shared,
					name: "native-feed-latency",
					include: [nativeLatencyTests],
					// Measure cold Node startup after other test workers finish.
					maxWorkers: 1,
					fileParallelism: false,
					sequence: { groupOrder: 1 },
				},
			},
		],
	},
});
