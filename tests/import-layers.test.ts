/**
 * The package's imports run one way: no file imports itself back through
 * others, and its directories import downward from src/ (the composition
 * root) to src/local, runtime/ and project-memory/. Codebase Health counts
 * every import inside a cycle, the way this reads them: type-only imports
 * skipped, literal dynamic imports kept, and `../dist/` read as `src/`.
 * runtime/ files run from installed hook commands, so the compiled code a hook
 * needs is loaded by its place in the build (src/local-host.ts), never imported.
 *
 * Breaks when:
 * - a file imports one that imports it back, directly or around a loop
 * - a file imports from a directory that imports it back
 * - runtime/ reaches a new built file by path, or one whose source is gone
 * - the hook reads an export or function the composition root doesn't provide
 *   (the hook swallows its errors, so it would stop answering silently)
 * - a file reaches Pharaoh through the global fetch instead of the hybrid-only
 *   transport (runtime/pharaoh-tls.mjs)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const DIRECTORIES = ["src", "src/local", "runtime", "project-memory", "hooks"];
const BUILT = /^\.\.\/dist\/(.+)\.js$/;

/** A package path as its source: built output read as src/, a `.js` import as its `.ts`. */
function source(from: string, specifier: string): string {
	const path = posix.normalize(posix.join(posix.dirname(from), specifier));
	if (path.startsWith("dist/")) return `src/${path.slice(5).replace(/\.js$/, ".ts")}`;
	return path.endsWith(".js") && path.startsWith("src/") ? path.replace(/\.js$/, ".ts") : path;
}

/** What one file imports at run time, the built files it loads by path, and whether it uses the global fetch. */
function readFile(file: string): { imports: string[]; built: string[]; fetches: boolean } {
	const text = readFileSync(join(ROOT, file), "utf8");
	const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const imports: string[] = [];
	const built: string[] = [];
	let fetches = false;
	const literal = (node: ts.Node | undefined) =>
		node && ts.isStringLiteral(node) ? node.text : undefined;
	const visit = (node: ts.Node) => {
		let specifier: string | undefined;
		if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly)
			specifier = literal(node.moduleSpecifier);
		else if (ts.isExportDeclaration(node) && !node.isTypeOnly)
			specifier = literal(node.moduleSpecifier);
		else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
			specifier = literal(node.arguments[0]);
		else if (ts.isNewExpression(node) && node.expression.getText() === "URL") {
			const path = literal(node.arguments?.[0]);
			if (path && BUILT.test(path)) built.push(source(file, path));
		}
		if (specifier?.startsWith(".")) imports.push(source(file, specifier));
		// The global fetch as a value (a call, a default, a fallback), not a name or a type.
		if (ts.isIdentifier(node) && node.text === "fetch" && !ts.isTypeQueryNode(node.parent))
			fetches ||= !("name" in node.parent && node.parent.name === node);
		ts.forEachChild(node, visit);
	};
	visit(tree);
	return { imports, built, fetches };
}

const files = DIRECTORIES.flatMap((directory) =>
	readdirSync(join(ROOT, directory))
		.filter((name) => /\.(?:ts|mjs)$/.test(name) && !name.endsWith(".d.mts"))
		.map((name) => `${directory}/${name}`),
);
const read = new Map(files.map((file) => [file, readFile(file)]));

/** One cycle in `graph`, as the nodes around it back to the first; empty when there is none. */
function cycle(graph: Map<string, Set<string>>): string[] {
	const done = new Set<string>();
	const path: string[] = [];
	const visit = (node: string): string[] => {
		if (path.includes(node)) return [...path.slice(path.indexOf(node)), node];
		if (done.has(node)) return [];
		path.push(node);
		for (const next of graph.get(node) ?? []) {
			const found = visit(next);
			if (found.length > 0) return found;
		}
		path.pop();
		done.add(node);
		return [];
	};
	for (const node of graph.keys()) {
		const found = visit(node);
		if (found.length > 0) return found;
	}
	return [];
}

/** The import graph with each file replaced by `group(file)`, without self-links. */
function graphOf(group: (file: string) => string): Map<string, Set<string>> {
	const graph = new Map<string, Set<string>>();
	for (const [file, { imports }] of read)
		for (const target of imports) {
			const [from, to] = [group(file), group(target)];
			if (from !== to) graph.set(from, (graph.get(from) ?? new Set()).add(to));
		}
	return graph;
}

it("no file imports itself back through others", () => {
	expect(cycle(graphOf((file) => file))).toEqual([]);
});

it("imports between directories run one way", () => {
	expect(cycle(graphOf(dirname))).toEqual([]);
});

it("declares every Project Memory client export and its Handoff refusal class", async () => {
	const api = await import("../project-memory/memory-api.mjs");
	const file = join(ROOT, "project-memory/memory-api.d.mts");
	const program = ts.createProgram([file], { noResolve: true, noLib: true, types: [] });
	const checker = program.getTypeChecker();
	const declaration = program.getSourceFile(file);
	const module = declaration && checker.getSymbolAtLocation(declaration);
	if (!module) throw new Error("Missing Project Memory client declarations");
	const exports = checker.getExportsOfModule(module);
	expect(
		exports
			.filter((symbol) => symbol.flags & ts.SymbolFlags.Value)
			.map((symbol) => symbol.name)
			.sort(),
	).toEqual(Object.keys(api).sort());
	const refusal = exports.find((symbol) => symbol.name === "HandoffAuthorityRevoked");
	if (!refusal) throw new Error("Missing Handoff refusal class");
	const bases = checker.getDeclaredTypeOfSymbol(refusal).getBaseTypes();
	expect(bases?.map((base) => base.symbol.name)).toEqual([
		Object.getPrototypeOf(api.HandoffAuthorityRevoked).name,
	]);
});

it("accepts existing token-only requests and keeps credential validation on bound operations", () => {
	const fixture = join(ROOT, "project-memory/credential-probe.mts");
	const options: ts.CompilerOptions = {
		module: ts.ModuleKind.NodeNext,
		target: ts.ScriptTarget.ES2022,
		strict: true,
		skipLibCheck: true,
		types: [],
	};
	const host = ts.createCompilerHost(options);
	const read = host.readFile.bind(host);
	host.readFile = (file) =>
		file === fixture
			? `
				import { requestMemory, requestMemoryReadiness, requestHandoffAuthority } from "./memory-api.mjs";
				const repo = "example/fixture";
				const token = { access_token: "fixture-token" };
				const full = { ...token, expires_at: "fixture-expiry", sse_url: "https://example.invalid" };
				requestMemory("recall", { repo }, { credentials: token });
				requestMemory("recall", { repo }, {
					credentials: { access_token: "fixture-token", expires_at: "fixture-expiry", sse_url: "https://example.invalid" },
				});
				requestMemory("recall", { repo }, {
					helper: { originBoundRefresh: () => ({ load: async () => ({ ok: true, creds: token }) }) },
				});
				requestMemory("recall", { repo }, {
					helper: { originBoundRefresh: () => ({ load: async () => ({ ok: true, creds: full }) }) },
				});
				requestMemoryReadiness(repo, full);
				requestHandoffAuthority(repo, full);
				// @ts-expect-error These calls validate the expiry and origin.
				requestMemoryReadiness(repo, token);
				// @ts-expect-error Handoff requires bound credentials.
				requestHandoffAuthority(repo, token);
			`
			: read(file);
	const program = ts.createProgram([fixture], options, host);
	expect(
		ts
			.getPreEmitDiagnostics(program)
			.map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n")),
	).toEqual([]);
});

it("reaches the build by path only where runtime/ means to, and those sources exist", () => {
	// The one deliberate exception to the import graph: the hook's analysis
	// (src/local-host.ts), loaded by path, and the entry registrations name (src/index.ts).
	const built = [...read.values()].flatMap((file) => file.built).sort();
	expect(built).toEqual(["src/index.ts", "src/local-host.ts", "src/native-feed-maintenance.ts"]);
	expect(built.filter((path) => !existsSync(join(ROOT, path)))).toEqual([]);
});

it("reaches Pharaoh only through the hybrid-only transport; npm and GitHub keep the global fetch", () => {
	// update.ts and version.ts read registry.npmjs.org (TLS 1.2); design-wiring.ts raw.githubusercontent.com;
	// release-evidence.mjs github.com's release downloads, whose authenticity is their signatures.
	const global = [...read].filter(([, file]) => file.fetches).map(([file]) => file);
	expect(global.sort()).toEqual([
		"runtime/release-evidence.mjs",
		"src/design-wiring.ts",
		"src/update.ts",
		"src/version.ts",
	]);
});

it("finds every function the hook command reads in the module it loads", async () => {
	let exported: string | undefined;
	const names = new Set<string>();
	const visit = (node: ts.Node) => {
		if (ts.isPropertyAccessExpression(node)) {
			if (/import\(ANALYSIS\.href\)/.test(node.expression.getText())) exported = node.name.text;
			if (node.expression.getText() === "analysis") names.add(node.name.text);
		}
		if (
			ts.isVariableDeclaration(node) &&
			ts.isObjectBindingPattern(node.name) &&
			/^(await loadAnalysis\(\)|analysis)$/.test(node.initializer?.getText() ?? "")
		)
			for (const element of node.name.elements)
				names.add((element.propertyName ?? element.name).getText());
		ts.forEachChild(node, visit);
	};
	for (const file of [
		"runtime/local-worktree-hook.mjs",
		"runtime/handoff.mjs",
		"runtime/handoff-move-command.mjs",
	]) {
		const text = readFileSync(join(ROOT, file), "utf8");
		visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
	}
	expect(exported).toBe("worktreeHookAnalysis");
	expect([...names].sort()).toEqual([
		"captureHandoffEvidence",
		"fingerprintLocalSources",
		"handoffAuthority",
		"handoffCount",
		"handoffMirror",
		"installedLocalAnalyzer",
		"isLocalSourcePath",
		"listLocalCheckoutPaths",
		"readFirstPromptDesign",
		"readHandoffCheckout",
		"resolveLocalCheckout",
		"resumeHandoffEvidence",
		"sendHandoffList",
		"verifiedCodingClients",
		"verifyHandoffSourceTree",
		"visualRequest",
	]);
	const analysis = (await import("../src/local-host.js"))[exported as "worktreeHookAnalysis"];
	expect([...names].filter((name) => typeof Reflect.get(analysis, name) !== "function")).toEqual(
		[],
	);
});
