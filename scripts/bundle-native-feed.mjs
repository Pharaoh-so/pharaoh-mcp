/** Reproduce the cold-start entry point without changing the authored hook or its CLI path. */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build, version } from "esbuild";

const mode = process.argv[2] ?? "--check";
if (process.argv.length > 3 || !["--check", "--write"].includes(mode))
	throw new Error("Usage: node scripts/bundle-native-feed.mjs [--check|--write]");
if (version !== "0.28.2") throw new Error("The native feed hook requires esbuild 0.28.2.");

const root = new URL("../", import.meta.url);
const entry = "runtime/native-feed-hook.mjs";
const { outputFiles, metafile } = await build({
	absWorkingDir: fileURLToPath(root),
	entryPoints: ["runtime/native-feed-hook.source.mjs"],
	outfile: entry,
	bundle: true,
	platform: "node",
	target: "node22",
	format: "esm",
	packages: "external",
	minifyWhitespace: true,
	tsconfigRaw: {},
	metafile: true,
	write: false,
});

// The installed hook must work outside the package, with only its existing Node built-ins.
const builtins = new Set([
	"node:child_process",
	"node:crypto",
	"node:fs",
	"node:module",
	"node:os",
	"node:path",
	"node:url",
]);
if (outputFiles.length !== 1 || !metafile.outputs[entry])
	throw new Error("Expected a single native feed hook.");
for (const path of Object.keys(metafile.inputs)) {
	if (!/^runtime\/[a-z0-9.-]+\.mjs$/.test(path) || path === entry)
		throw new Error(`Unexpected native feed input: ${path}`);
}
for (const { path } of metafile.outputs[entry].imports) {
	if (!builtins.has(path)) throw new Error(`Unexpected native feed dependency: ${path}`);
}

const target = new URL(entry, root);
const bytes = outputFiles[0].contents;
if (mode === "--write") writeFileSync(target, bytes);
else if (!readFileSync(target).equals(bytes))
	throw new Error("Native feed hook is stale. Run node scripts/bundle-native-feed.mjs --write.");
