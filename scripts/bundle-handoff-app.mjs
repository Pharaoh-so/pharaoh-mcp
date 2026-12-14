/** Keep the browser controller in the reviewed, self-contained HTML served by MCP. */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const mode = process.argv[2] ?? "--check";
if (process.argv.length > 3 || !["--check", "--write"].includes(mode))
	throw new Error("Usage: node scripts/bundle-handoff-app.mjs [--check|--write]");
const root = new URL("../", import.meta.url);
const asset = new URL("handoff-app.html", root);
const html = readFileSync(asset, "utf8");
const script = /<script>[\s\S]*?<\/script>/g;
if (html.match(script)?.length !== 1) throw new Error("Expected one inline Handoff controller.");
const source = "src/handoff-controller.ts";
const { outputFiles, metafile } = await build({
	absWorkingDir: fileURLToPath(root),
	entryPoints: [source],
	bundle: true,
	format: "iife",
	platform: "browser",
	target: "es2022",
	metafile: true,
	write: false,
});
const inputs = Object.keys(metafile.inputs);
if (inputs.length !== 1 || inputs[0] !== source || outputFiles.length !== 1)
	throw new Error("The Handoff controller must be self-contained.");
const code = outputFiles[0].text;
if (/<\/script/i.test(code)) throw new Error("Unexpected end tag in Handoff controller.");
const built = html.replace(script, () => `<script>\n${code}    </script>`);
if (mode === "--write") writeFileSync(asset, built);
else if (html !== built)
	throw new Error("Handoff picker is stale. Run node scripts/bundle-handoff-app.mjs --write.");
