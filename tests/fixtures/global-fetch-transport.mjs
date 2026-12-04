/**
 * Test-only preload (`node --import`): routes Pharaoh's hybrid-only transport
 * (runtime/pharaoh-tls.mjs) through globalThis.fetch, so a subprocess fixture can
 * answer for mcp.pharaoh.so by replacing fetch, as in-process tests do with vi.mock.
 */
import { register } from "node:module";

const hooks = `
export async function resolve(specifier, context, next) {
	const resolved = await next(specifier, context);
	if (!resolved.url.endsWith("/pharaoh-tls.mjs") || context.parentURL?.startsWith("data:"))
		return resolved;
	const source = "export * from " + JSON.stringify(resolved.url) +
		"; export const pharaohFetch = (input, init) => globalThis.fetch(input, init);";
	return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
}`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);
