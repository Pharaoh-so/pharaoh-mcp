/** The picker is a fixed package asset. There is no account or checkout data in a resource. */
import { readFileSync } from "node:fs";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";

export const HANDOFF_URI = "ui://pharaoh/handoff/v1.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";

/** Only negotiate interactive tools when this client requests the supported MCP App MIME type. */
export function supportsApps(capabilities?: ClientCapabilities): boolean {
	const ui = capabilities?.extensions?.["io.modelcontextprotocol/ui"] as
		| { mimeTypes?: unknown }
		| undefined;
	return Array.isArray(ui?.mimeTypes) && ui.mimeTypes.includes(APP_MIME_TYPE);
}
const descriptor = {
	uri: HANDOFF_URI,
	mimeType: APP_MIME_TYPE,
	_meta: {
		ui: {
			prefersBorder: false,
			permissions: {},
			csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
		},
	},
};
export const handoffResource = {
	...descriptor,
	name: "pharaoh-handoff",
	title: "Pharaoh Handoff",
	description: "Choose saved work from this checkout.",
};

let html: string | undefined;
/** The URI is matched by the caller, never interpreted as a path. */
export function readHandoffResource() {
	html ??= readFileSync(new URL("../handoff-app.html", import.meta.url), "utf8");
	return { contents: [{ ...descriptor, text: html }] };
}
