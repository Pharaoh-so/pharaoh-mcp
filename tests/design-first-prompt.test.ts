import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesignFact } from "../runtime/design-contract.mjs";
import { firstPromptRequest } from "../runtime/local-worktree-hook.mjs";
import {
	agentDesignContext,
	readDesignContext,
	rootCheckoutDirectory,
} from "../src/design-evaluate.js";
import { readFirstPromptDesign } from "../src/design-first-prompt.js";
import * as projection from "../src/design-projection.js";
import * as scope from "../src/local/scope.js";
import type { LocalSnapshot } from "../src/local/snapshot.js";
import * as capture from "../src/local/snapshot.js";
import * as worker from "../src/local/worker-host.js";

afterEach(() => vi.restoreAllMocks());

const files = [
	"src/checkout/Checkout.tsx",
	"src/checkout/checkout.css",
	"src/checkout/Button.tsx",
	"src/checkout/tokens.css",
	"src/cart/Cart.tsx",
	"src/cart/theme.css",
	"tests/fixtures/Checkout.tsx",
];
const snap = (values: Record<string, string>): LocalSnapshot => ({
	sources: new Map(Object.entries(values).map(([f, s]) => [f, Buffer.from(s)])),
	configFiles: new Map(),
	capturedAt: 0,
	fingerprint: "snapshot",
	incomplete: true,
});
/** Mock the filesystem and worker ports. Run the full public cue path, including selection and final checks. */
function nativeCheckout(
	paths: string[],
	options: { values?: Record<string, string>; facts?: DesignFact[] } = {},
) {
	const repo = {
		root: "/fixture",
		repoSlug: "fixture/app",
		worktreeId: "tree",
		device: "1",
		inode: "2",
	};
	const values = options.values ?? Object.fromEntries(paths.map((path) => [path, ""]));
	const list = vi.spyOn(scope, "listLocalCheckoutPaths").mockReturnValue(paths);
	const identity = vi
		.spyOn(scope, "resolveLocalCheckout")
		.mockReturnValue({ kind: "checkout", checkout: repo });
	vi.spyOn(worker, "installedLocalAnalyzer").mockReturnValue({
		root: "/package",
		entry: "/package/worker",
		reader: "/package/reader",
		designAnalysisV1: true,
	});
	const bytes = vi
		.spyOn(capture, "capturePromptDesignSnapshot")
		.mockImplementation(async (_checkout, _reader, selected) =>
			snap(
				Object.fromEntries(
					selected.filter((p) => Object.hasOwn(values, p)).map((p) => [p, values[p]]),
				),
			),
		);
	const analyze = vi
		.spyOn(worker, "runDesignAnalysis")
		.mockImplementation(async (_analyzer, view) => ({
			kind: "context",
			partial: true,
			facts:
				options.facts ??
				[...view.sources.keys()].map((file) => ({
					kind: "component" as const,
					name: "View",
					file,
					line: 1,
				})),
		}));
	return {
		repo,
		list,
		identity,
		bytes,
		analyze,
		ask: async (prompt: string, deadline?: number) =>
			(await readFirstPromptDesign(repo.root, prompt, new AbortController().signal, deadline))
				?.text,
	};
}

describe("before the first visual edit", () => {
	it("identifies explicit, inferred and future production targets in an unfamiliar checkout", async () => {
		const { ask } = nativeCheckout(files);
		for (const [prompt, target] of [
			["Update the layout of src/checkout/Checkout.tsx", files[0]],
			["Make the cart feel more compact on mobile.", "src/cart/Cart.tsx"],
			["Design a new src/checkout/Promo.tsx badge.", "src/checkout/Promo.tsx"],
			["Adjust the color of Checkout.tsx", files[0]],
			["Make the checkout less cramped.", files[0]],
		])
			expect(await ask(prompt)).toContain(`near ${target}`);
	});
	it("finds the route by directory and prefers its production UI over an exact backend filename", async () => {
		const { ask, bytes } = nativeCheckout([
			"apps/store/pricing/page.tsx",
			"apps/store/home/page.tsx",
			"apps/store/theme.css",
			"src/services/booking.ts",
			"src/frontend/booking-cards.ts",
			"src/frontend/booking-sprite.ts",
			"src/frontend/unrelated-section.ts",
		]);
		expect(await ask("Make the pricing section easier to scan.")).toContain(
			"near apps/store/pricing/page.tsx",
		);
		// A failed markup read leaves the choice to names.
		bytes.mockRejectedValueOnce(Error("unreadable"));
		expect(await ask("Make the booking section easier to scan.")).toContain(
			"near src/frontend/booking-cards.ts",
		);
	});
	it("keeps the requested UI when a follow-up asks for the design decision and context", async () => {
		const { ask, list } = nativeCheckout([
			"src/web/dashboard.ts",
			"src/web/routes/design.ts",
			"src/mcp/context.ts",
		]);
		const prompt =
			"Make the dashboard workspace table easier to scan on narrow screens. What design decisions apply? Use only the context already present.";
		expect(await ask(prompt)).toContain("near src/web/dashboard.ts");
		list.mockReturnValue(["src/web/dashboard.ts", "src/mobile/dashboard.ts"]);
		expect(await ask(prompt)).toBeUndefined();
	});
	it("counts a script as UI only when its leading bytes render markup", async () => {
		const row = 'const row = `<tr class="row"><td class="name">x</td></tr>`;';
		const [page, view, route] = [
			"src/web/setup-page.ts",
			"src/web/setup-view.ts",
			"src/web/routes/setup.ts",
		];
		const values = {
			[page]: row,
			[view]: "export interface SetupView { name: string; }",
			// One inline banner: a server module, not UI.
			[route]: 'res.send(`<p class="banner">Reload.</p>`);',
			"src/analysis/health-score.ts": "export function score() {}",
			"src/web/dashboard.ts": row,
			"src/web/dashboard.css": "",
			"src/api/checkout-summary.ts": "export function total() {}",
			"src/checkout/Checkout.tsx": "",
			"src/theme.ts": 'export const theme = { primary: "#123456" };',
			"src/components/Card.tsx": "",
			"src/components/Card.styles.ts":
				"const card = css`padding: 16px; gap: 8px; border-radius: 12px; color: var(--text);`;",
		};
		const { ask, bytes, list } = nativeCheckout([page, view, route], { values });
		const setup = "Add a Last mapped column to the workspace table on the setup page.";
		expect(await ask(setup)).toContain(`near ${page}`);
		// Only the tied scripts were read for markup, before any neighbourhood capture.
		expect(bytes.mock.calls[0][2]).toEqual([route, page, view]);
		values[page] = `${" ".repeat(128 * 1024)}${row}`;
		expect(await ask(setup)).toBeUndefined();
		// A longer script without markup in the scanned bytes is unknown, not dropped for UI.
		list.mockReturnValue([page, "src/web/setup-wizard.tsx"]);
		expect(await ask(setup)).toContain(`near ${page}`);
		// At most six scripts are read.
		list.mockReturnValue([..."abcdefg"].map((n) => `src/${n}/setup.ts`));
		expect(await ask(setup)).toBeUndefined();
		expect(bytes.mock.lastCall?.[2]).toHaveLength(6);
		// A visual request drops a better-named module that renders nothing for UI, whether a script
		// renders it or a component file is UI, but keeps theme modules,
		for (const [paths, prompt, target] of [
			[
				["src/analysis/health-score.ts", "src/web/dashboard.ts"],
				"Change the Health headline on the dashboard so the score shows one decimal place.",
				"src/web/dashboard.ts",
			],
			[
				["src/checkout/Checkout.tsx", "src/api/checkout-summary.ts"],
				"Restyle the checkout summary",
				"src/checkout/Checkout.tsx",
			],
			[
				["src/theme.ts", "src/components/ThemeToggle.tsx"],
				"Update the theme colours so the contrast is better",
				"src/theme.ts",
			],
			// and a script that renders UI breaks a tie with its own stylesheet as a component does,
			[
				["src/web/dashboard.ts", "src/web/dashboard.css"],
				"Restyle the dashboard",
				"src/web/dashboard.ts",
			],
			// while a component keeps a tie with its rendered styles script.
			[
				["src/components/Card.tsx", "src/components/Card.styles.ts"],
				"Restyle the card",
				"src/components/Card.tsx",
			],
		] as const) {
			list.mockReturnValue([...paths]);
			expect(await ask(prompt)).toContain(`near ${target}`);
		}
	});
	it("ranks neighbour scripts that render UI as UI when choosing the analyzer's inputs", async () => {
		const views = ["a", "b", "c", "d", "e"].map((n) => `ui/${n}-view.ts`);
		const plain = [..."abcdefgh"].map((n) => `ui/${n}.ts`);
		const values = Object.fromEntries(
			[...views, ...plain, "ui/app.ts", "ui/Dashboard.tsx", "ui/Sidebar.tsx"].map((f) => [f, ""]),
		);
		values["ui/menu.ts"] = 'const nav = `<nav class="menu"><a class="item">Home</a></nav>`;';
		const { ask, analyze, list, bytes } = nativeCheckout([...views, "ui/app.ts", "ui/menu.ts"], {
			values,
		});
		const analyzed = () => [...(analyze.mock.lastCall?.[1].sources.keys() ?? [])];
		expect(await ask("Make ui/app.ts less cramped")).toContain("near ui/app.ts");
		expect(analyzed()).toContain("ui/menu.ts");
		expect(analyzed()).not.toContain("ui/e-view.ts");
		// Unread scripts never push out a sibling component the known ranking keeps.
		list.mockReturnValue([...plain, "ui/Dashboard.tsx", "ui/Sidebar.tsx"]);
		expect(await ask("Make ui/Dashboard.tsx less cramped")).toContain("near ui/Dashboard.tsx");
		expect(analyzed()).toContain("ui/Sidebar.tsx");
		// If the larger read fails, the known neighbours are read alone.
		bytes.mockRejectedValueOnce(Error("too large"));
		expect(await ask("Make ui/Dashboard.tsx less cramped")).toContain("near ui/Dashboard.tsx");
	});
	it("keeps a named unsupported view from falling back to an unrelated app screen", async () => {
		const { ask, analyze } = nativeCheckout([
			"src/App.tsx",
			"src/Design.vue",
			"src/Context.svelte",
			"src/Approvals.swift",
		]);
		for (const name of ["Design", "Context", "Approvals"])
			expect(await ask(`Restyle the ${name} page`)).toBeUndefined();
		expect(analyze).not.toHaveBeenCalled();
	});
	it("routes ordinary descriptions of visual treatment without prompting for a tool call", async () => {
		const app = [
			"src/email/templates/map-ready.tsx",
			"src/email/templates/account.tsx",
			"src/email/templates/components/layout.tsx",
			"src/landing/memory-section.ts",
		];
		// memory-section.ts renders UI, so a "memory" term left in would take the target.
		const values = Object.fromEntries(app.map((f) => [f, ""]));
		values[app[3]] = 'const s = `<section class="memory"><div class="brain"></div></section>`;';
		const { ask } = nativeCheckout(app, { values });
		for (const prompt of [
			"Round the corners of the map-ready email CTA.",
			"Give the map-ready email a softer shadow.",
			"Improve the readability of the map-ready email.",
			"Emphasize the map-ready email call to action.",
			// Opting out of memory skips the hook's hosted read only: "memory" must not tie with memory-section.ts.
			"Make the heading in the map-ready email larger and bolder without project memory.",
			"Skip memory and make the map-ready email heading bolder.",
			"Don't use Pharaoh memory: make the map-ready email heading bolder.",
		])
			expect(await ask(firstPromptRequest(prompt).prompt)).toContain(`near ${app[0]}`);
	});
	it("withholds evidence from tied, unsupported, escaping and non-visual requests", async () => {
		const { ask, analyze } = nativeCheckout([
			...files,
			"src/orders/Checkout.tsx",
			"src/shop/Checkout.tsx",
			"src/trace.html",
		]);
		for (const prompt of [
			"Restyle the checkout",
			"Restyle the embedded trace in src/trace.html",
			"Make the checkout SQL query faster",
			"Fix the backend dashboard authentication regression",
			"Explain the codebase",
			...[
				"../secret/file.tsx",
				"/outside/Dashboard.tsx",
				String.raw`C:\temp\Dashboard.tsx`,
				"tests/fixtures/Checkout.tsx",
				"src/unknown/New.tsx",
			].map((f) => `Use new colors in ${f} on the cart.`),
		])
			expect(await ask(prompt)).toBeUndefined();
		expect(analyze).not.toHaveBeenCalled();
	});
	it("labels a representative screen and suppresses ambiguous representative screens", async () => {
		const { ask, list } = nativeCheckout(["src/App.tsx", "src/components/Chip.tsx"]);
		expect(await ask("Increase the button padding")).toContain(
			"representative local design references near src/App.tsx",
		);
		list.mockReturnValue(["src/App.tsx", "docs/App.tsx"]);
		expect(await ask("Increase the button padding")).toBeUndefined();
	});
	it("keeps real declarations, callers and tokens on the relevant surface and omits fixture and prose", async () => {
		const [target, , , tokenFile] = files,
			component = files[2];
		const values = {
			[target]: "SECRET_RAW_TEXT var(--accent)",
			[tokenFile]: "",
			[component]: "",
			[files[5]]: "",
			[files[6]]: "",
		};
		const facts: DesignFact[] = [
			{
				kind: "caller",
				name: "Button",
				file: target,
				line: 39,
				declaration: { file: component, name: "Button" },
			},
			{ kind: "component", name: "Button", file: component, line: 10 },
			{ kind: "component", name: "Button", file: files[6], line: 1 },
			{ kind: "token", name: "--accent", file: tokenFile, line: 15 },
			{ kind: "token", name: "--accent", file: files[5], line: 4 },
			{ kind: "token", name: "--unused", file: tokenFile, line: 2 },
		];
		const { ask } = nativeCheckout(files, { values, facts });
		const cue = await ask("Change the button color in src/checkout/Checkout.tsx. PROMPT_SECRET");
		expect(cue).toContain("Button at src/checkout/Button.tsx:10");
		expect(cue).toContain("uses Button in src/checkout/Button.tsx");
		expect(cue).toContain("--accent at src/checkout/tokens.css:15");
		expect(cue).not.toMatch(/PROMPT_SECRET|SECRET_RAW_TEXT|--unused|fixtures\/|cart\/theme/);
		expect(await ask("Change the theme of src/mcp/trace.html")).toBeUndefined();
	});
	it("uses token references from an installed component's direct stylesheet and excludes decoys", async () => {
		const target = "ui/Card.tsx",
			css = "styles/card.module.css",
			noise = "styles/unused.css",
			base = "ui/tokens.css";
		const values = {
			[target]: [
				"'use client';",
				'/* import "../styles/unused.css"; */',
				'import { useState } from "react";',
				'import sheet from "../styles/card.module.css";',
				'const example = `import "../styles/unused.css";`;',
				"export function Card() {return <p className={sheet.card}>OK</p>;}",
			].join("\n"),
			[css]: ".card { padding: var(--space-md) }",
			[noise]: ".unused { color: var(--irrelevant-color) }",
			[base]: ":root { --space-md: 8px; --irrelevant-color: red }",
		};
		const { ask } = nativeCheckout(Object.keys(values), {
			values,
			facts: [
				{ kind: "component", name: "Card", file: target, line: 6 },
				{ kind: "token", name: "--space-md", file: base, line: 1 },
				{ kind: "token", name: "--irrelevant-color", file: base, line: 1 },
			],
		});
		const cue = await ask("Adjust the padding in ui/Card.tsx.");
		expect(cue).toContain("--space-md at ui/tokens.css:1");
		expect(cue).not.toContain("--irrelevant-color");
	});
	it("prioritizes the shared component used inside the target over incoming callers of that target", async () => {
		const target = "ui/orders/Invoice.tsx",
			wrap = "ui/core/Sheet.tsx",
			outer = "ui/orders/index.tsx";
		const values = {
			[target]: 'import { Sheet } from "../core/Sheet.js"; const view=<Sheet />;',
			[wrap]: "",
			[outer]: "",
		};
		const rows: DesignFact[] = [
			{ kind: "component", name: "InvoicePane", file: target, line: 1 },
			{ kind: "component", name: "InvoiceCard", file: target, line: 3 },
			{
				kind: "caller",
				name: "InvoicePane",
				file: outer,
				line: 19,
				declaration: { name: "InvoicePane", file: target },
			},
			{
				kind: "caller",
				name: "InvoiceCard",
				file: outer,
				line: 22,
				declaration: { name: "InvoiceCard", file: target },
			},
			{ kind: "component", name: "Sheet", file: wrap, line: 41 },
			{
				kind: "caller",
				name: "Sheet",
				file: target,
				line: 28,
				declaration: { name: "Sheet", file: wrap },
			},
		];
		const { ask } = nativeCheckout(Object.keys(values), { values, facts: rows });
		const text = await ask(
			"Make the InvoicePane and InvoiceCard look great in ui/orders/Invoice.tsx.",
		);
		expect(text?.split("\n")[1]).toBe("- component Sheet at ui/core/Sheet.tsx:41");
		expect(text?.split("\n").find((s) => s.startsWith("- caller"))).toContain(
			"Sheet at ui/orders/Invoice.tsx:28",
		);
	});
	it("aborts before doing I/O and never contacts a host for local guidance", async () => {
		const fetch = vi.spyOn(globalThis, "fetch");
		try {
			expect(
				await readFirstPromptDesign("/irrelevant", "Change button colors", AbortSignal.abort()),
			).toBeUndefined();
			expect(
				await readFirstPromptDesign(
					"/irrelevant",
					"Update the SQL engine",
					new AbortController().signal,
				),
			).toBeUndefined();
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});
});

describe("native hook deadline and final verification", () => {
	it("prepares memory only for resolved targets and keeps local facts on optional failure", async () => {
		const { repo, list, bytes } = nativeCheckout(files);
		const prepare = vi.fn(async (): Promise<string | undefined> => {
			throw Error("Offline");
		});
		const ask = (prompt: string) =>
			readFirstPromptDesign(repo.root, prompt, new AbortController().signal, undefined, prepare);
		expect(await ask("Fix the SQL query")).toBeUndefined();
		expect(await ask("Restyle ../outside/Checkout.tsx")).toBeUndefined();
		expect(prepare).not.toHaveBeenCalled();
		const local = await ask("Make the checkout more compact");
		expect(local?.target).toBe(files[0]);
		expect(local?.recall).toBeUndefined();
		expect(prepare).toHaveBeenCalledExactlyOnceWith(repo, expect.any(AbortSignal));
		// A hosted answer already in when the (slow) first check ends needs no second check.
		const read = bytes.getMockImplementation();
		bytes
			.mockImplementationOnce(read)
			.mockImplementationOnce(async (...args: Parameters<NonNullable<typeof read>>) => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return read?.(...args) as Promise<LocalSnapshot>;
			});
		prepare.mockImplementationOnce(async () => "history");
		const captures = bytes.mock.calls.length;
		expect(await ask("Make the checkout more compact")).toMatchObject({
			target: files[0],
			recall: "history",
		});
		expect(bytes.mock.calls.length - captures).toBe(2);
		prepare.mockImplementationOnce(async () => {
			list.mockReturnValue([]);
			throw Error("Files changed");
		});
		expect(await ask("Make the checkout more compact")).toBeUndefined();
	});
	it("keeps local checks when hosted recall or the final recheck runs out of time, and drops changed source", async () => {
		const target = "ui/App.tsx";
		const { repo, bytes } = nativeCheckout([target]);
		// A hosted read that settles only as its window closes.
		const late = vi.fn(
			(_checkout: unknown, window: AbortSignal) =>
				new Promise<string>((resolve) => window.addEventListener("abort", () => resolve("late"))),
		);
		const ask = () =>
			readFirstPromptDesign(
				repo.root,
				"Restyle the app page",
				new AbortController().signal,
				performance.now() + 1200,
				late,
			);
		const current = snap({ [target]: "App" });
		let closedBeforeFinalCheck: boolean | undefined;
		bytes
			.mockResolvedValueOnce(current)
			.mockResolvedValueOnce(current)
			.mockImplementationOnce(async () => {
				closedBeforeFinalCheck = late.mock.calls[0][1].aborted;
				// The late answer lands while this check runs.
				await new Promise((resolve) => setTimeout(resolve, 20));
				return current;
			});
		const local = await ask();
		expect(local?.text).toContain("View at ui/App.tsx:1");
		expect(late).toHaveBeenCalledExactlyOnceWith(repo, expect.any(AbortSignal));
		// The window closes before the final check starts, and an answer that lands after that
		// check began is never attached.
		expect(closedBeforeFinalCheck).toBe(true);
		expect(local?.recall).toBeUndefined();
		bytes.mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, fingerprint: "new" });
		expect(await ask()).toBeUndefined();
		// Under load the final recheck may not finish before the deadline. It proved nothing changed
		// or not, so the local cue from the first check is returned on its own.
		let reason: unknown;
		bytes
			.mockResolvedValueOnce(current)
			.mockResolvedValueOnce(current)
			.mockImplementationOnce(
				(_checkout, _reader, _paths, signal) =>
					new Promise((_resolve, reject) =>
						signal.addEventListener("abort", () => {
							reason = signal.reason;
							reject(signal.reason);
						}),
					),
			);
		expect((await ask())?.text).toContain("View at ui/App.tsx:1");
		// Its own bound ended it, ahead of the caller's deadline.
		expect((reason as Error | undefined)?.name).toBe("TimeoutError");
	}, 4000);
	it("allows a fast host after independent validation and rechecks any files changed while waiting", async () => {
		vi.useFakeTimers();
		try {
			const target = "ui/App.tsx";
			const { repo, bytes, list } = nativeCheckout([target]);
			const ask = (delay: number) =>
				readFirstPromptDesign(
					repo.root,
					"Restyle the app page",
					new AbortController().signal,
					performance.now() + 2400,
					() => new Promise<string>((resolve) => setTimeout(() => resolve("history"), delay)),
				);
			const early = ask(400);
			await vi.advanceTimersByTimeAsync(1);
			expect(list).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(399);
			// Hosted history comes back only with a recheck that covered its arrival.
			expect(await early).toMatchObject({ target, recall: "history" });
			expect(list).toHaveBeenCalledTimes(3);
			const stale = ask(300);
			await vi.advanceTimersByTimeAsync(1);
			bytes.mockResolvedValueOnce({ ...snap({ [target]: "changed" }), fingerprint: "new" });
			await vi.advanceTimersByTimeAsync(299);
			expect(await stale).toBeUndefined();
			// Hosted recall that settles after the old 700 ms grace is still waited for.
			let settled = false;
			const late = readFirstPromptDesign(
				repo.root,
				"Restyle the app page",
				new AbortController().signal,
				performance.now() + 2400,
				() =>
					new Promise<void>((resolve) =>
						setTimeout(() => {
							settled = true;
							resolve();
						}, 1200),
					),
			);
			const returned = late.then((result) => ({ target: result?.target, settled }));
			await vi.advanceTimersByTimeAsync(1200);
			// It returned only after the hosted read settled, so the hook can attach its history.
			expect(await returned).toEqual({ target, settled: true });
			// One that never settles is cut off with the recheck's reserve still left.
			const slow = ask(5000);
			await vi.advanceTimersByTimeAsync(1900);
			expect((await slow)?.target).toBe(target);
		} finally {
			vi.useRealTimers();
		}
	});
	it("keeps a late valid result inside the host deadline and discards changed or expired reads", async () => {
		const target = "ui/App.tsx",
			view = snap({ [target]: "export function App() {}" });
		const { ask, repo, bytes, identity, list, analyze } = nativeCheckout([target]);
		let elapsed = 0;
		const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		try {
			analyze.mockImplementation(async () => {
				elapsed = 1438;
				return {
					kind: "context",
					partial: true,
					facts: [{ kind: "component", file: target, name: "App", line: 1 }],
				};
			});
			const call = (deadline: number) => {
				elapsed = 0;
				return ask("Make ui/App.tsx less cramped", deadline);
			};
			expect(await call(2100)).toContain("App at ui/App.tsx:1");
			expect(await call(1300)).toBeUndefined();
			list.mockReturnValueOnce([target]).mockReturnValueOnce([]);
			expect(await call(2100)).toBeUndefined();
			bytes.mockResolvedValueOnce(view).mockResolvedValueOnce({ ...view, fingerprint: "changed" });
			expect(await call(2100)).toBeUndefined();
			identity
				.mockReturnValueOnce({ kind: "checkout", checkout: repo })
				.mockReturnValueOnce({ kind: "checkout", checkout: { ...repo, repoSlug: "other/repo" } });
			expect(await call(2100)).toBeUndefined();
			// A final check that ends past its bound proves nothing, unless what it saw is a definite change.
			const waiting = () => {
				elapsed = 0;
				return readFirstPromptDesign(
					repo.root,
					"Make ui/App.tsx less cramped",
					new AbortController().signal,
					2100,
					() => new Promise<undefined>(() => {}),
				);
			};
			const lateEnd = (kind: "unverified" | "hosted-only") =>
				identity
					.mockReturnValueOnce({ kind: "checkout", checkout: repo })
					.mockReturnValueOnce({ kind: "checkout", checkout: repo })
					.mockImplementationOnce(() => {
						elapsed = 2050;
						return { kind };
					});
			lateEnd("unverified");
			expect((await waiting())?.target).toBe(target);
			lateEnd("hosted-only");
			expect(await waiting()).toBeUndefined();
		} finally {
			clock.mockRestore();
			vi.restoreAllMocks();
		}
	});
});

describe("elective design context coverage", () => {
	it("labels unsupported content and excludes fixtures only when the requested surface is production", async () => {
		const { manualDesignEvidence } = await import("../src/design-coverage.js");
		const response = {
			kind: "context" as const,
			partial: false,
			facts: [
				{ kind: "token" as const, name: "--brand", file: "apps/blog/theme.css", line: 9 },
				{ kind: "component" as const, name: "Layout", file: "tests/fixtures/Layout.tsx", line: 3 },
			],
		};
		expect(manualDesignEvidence("src/trace/embed.html", response)).toMatchObject({
			facts: [],
			partial: true,
			coverage: { status: "unsupported-target" },
		});
		expect(manualDesignEvidence("apps/blog/index.tsx", response)).toMatchObject({
			facts: [response.facts[0]],
			partial: true,
		});
		expect(manualDesignEvidence("tests/fixtures/new.tsx", response)).toBe(response);
	});

	const fixture = {
		root: "/fixture",
		repoSlug: "fixture/app",
		worktreeId: "tree",
		device: "1",
		inode: "2",
	};
	const analyzer = {
		root: "/package",
		entry: "/package/worker",
		reader: "/package/reader",
		designAnalysisV1: true,
	};
	/** Read a context answer with no hosted policy, the given VISION.md and analyzer facts. */
	function answer(vision: string | null, facts: DesignFact[], target: string, known?: string) {
		vi.spyOn(capture, "readDesignVision").mockResolvedValue(
			vision === null ? { status: "absent" } : { status: "present", bytes: Buffer.from(vision) },
		);
		vi.spyOn(capture, "captureLocalSnapshot").mockResolvedValue(
			snap({ "src/cart/Cart.tsx": "export const Cart = () => null;" }),
		);
		vi.spyOn(worker, "runDesignAnalysis").mockResolvedValue({
			kind: "context",
			facts,
			partial: false,
		});
		vi.spyOn(scope, "sameLocalCheckout").mockReturnValue(true);
		vi.spyOn(projection, "approvedProjection").mockRejectedValue(
			new projection.DesignError(3, "Sign in"),
		);
		return readDesignContext(
			"https://pharaoh.test",
			fixture,
			analyzer,
			target,
			undefined,
			AbortSignal.timeout(5000),
			known,
		);
	}
	const token = { kind: "token" as const, name: "--brand", file: "src/theme.css", line: 2 };

	it("labels a missing VISION.md absent and says when nothing comes from the target", async () => {
		const result = await answer(null, [token], "src/cart/Cart.tsx");
		expect(result.vision).toEqual({ status: "absent", text: null });
		expect(result.checkout).toBe("/fixture");
		expect(result.target).toEqual({ file: "src/cart/Cart.tsx", exists: true });
		expect(result.coverage).toEqual({
			status: "no-target-facts",
			reason: "No component, caller or token in this answer comes from the target file.",
		});
		const missing = await answer(null, [token], "src/cart/Drawer.tsx");
		expect(missing.target).toEqual({ file: "src/cart/Drawer.tsx", exists: false });
		const about = await answer(
			null,
			[{ ...token, file: "src/cart/Cart.tsx" }],
			"src/cart/Cart.tsx",
		);
		expect(about.coverage).toBeUndefined();
	});

	it("leaves out only the VISION.md text the caller holds and keeps the target's facts when trimming", async () => {
		const other = "0".repeat(64);
		const first = await answer("# Vision", [], "src/cart/Cart.tsx");
		expect(first.vision).toMatchObject({ status: "draft", text: "# Vision" });
		const held = (first.vision as { digest: string }).digest;
		expect(held).toMatch(/^[a-f0-9]{64}$/);
		const again = await answer("# Vision", [], "src/cart/Cart.tsx", held);
		expect(again.vision).toEqual({ status: "draft", digest: held, textOmitted: true });
		const stale = await answer("# Vision", [], "src/cart/Cart.tsx", other);
		expect(stale.vision).toMatchObject({ text: "# Vision" });
		const elsewhere = Array.from({ length: 15 }, (_, i) => ({ ...token, line: i + 1 }));
		const own = { ...token, file: "src/cart/Cart.tsx", line: 40 };
		const trimmed = agentDesignContext(
			{ facts: [...elsewhere, own], partial: false },
			"src/cart/Cart.tsx",
		);
		expect(trimmed.facts).toHaveLength(12);
		expect(trimmed.facts[0]).toEqual(own);
		expect(trimmed).toMatchObject({ partial: true, omitted: { token: 4 } });
	});

	it("reads the client's one verified checkout root", () => {
		vi.spyOn(scope, "resolveLocalCheckout").mockImplementation((path) =>
			path === "/work/tree"
				? { kind: "checkout", checkout: { ...fixture, root: "/work/tree" } }
				: { kind: "hosted-only" },
		);
		expect(rootCheckoutDirectory(["file:///work/tree", "file:///tmp/notes"], "/r")).toBe(
			"/work/tree",
		);
		expect(rootCheckoutDirectory(["file:///tmp/notes", "https://x.test/"], "/r")).toBeUndefined();
	});
});
