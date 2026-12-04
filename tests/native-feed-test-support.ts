/** Real private installation shared by native store, maintenance and status tests. */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	deriveFeedCohortKey,
	feedCheckoutIdentity,
	readFeedSignInGeneration,
} from "../runtime/feed-identity.mjs";
import { feedRoot, writeFeedJSON } from "../runtime/feed-io.mjs";
import {
	createFeedStore,
	type FeedAccessProof,
	type FeedConnection,
} from "../runtime/feed-store.mjs";
import { saveAuthorizedCredentials } from "../src/credentials.js";

export const server = "https://mcp.pharaoh.so",
	registration = "00000000-0000-4000-8000-000000000001";
export function fixtureCredentials(repo = "owner/repo", token = "private-access") {
	return {
		version: 2 as const,
		access_token: token,
		refresh_token: "private-refresh",
		expires_in: 3600,
		expires_at: "2099-01-01T00:00:00.000Z",
		refresh_expires_at: "2099-01-01T00:00:00.000Z",
		sse_url: `${server}/sse`,
		github_login: "person",
		tenant_name: repo.split("/")[0],
		repos: [repo],
	};
}
export async function nativeInstallation(
	now = Date.now,
	repo = "owner/repo",
	token = "private-access",
	client: "codex" | "claude-code" = "codex",
) {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "pharaoh-native-test-")));
	const credentialsPath = join(home, ".pharaoh", "credentials.json"),
		checkout = join(home, "repo");
	mkdirSync(join(checkout, ".git"), { recursive: true, mode: 0o700 });
	await saveAuthorizedCredentials(fixtureCredentials(repo, token), credentialsPath);
	const generation = readFeedSignInGeneration({ home, credentialsPath })!;
	writeFeedJSON(feedRoot({ home }), `registration-${client}.json`, {
		version: 1,
		client,
		registration,
	});
	const cohort = deriveFeedCohortKey({
		client,
		registration,
		server,
		signIn: generation,
		checkout,
	})!;
	return {
		home,
		credentialsPath,
		checkout,
		generation,
		cohort,
		store: createFeedStore({ home, credentialsPath, now }),
	};
}
export function fixtureProof(
	signIn: string,
	checkout: string,
	time: number,
	values: Pick<FeedAccessProof, "owner" | "repo" | "epoch">,
): FeedAccessProof {
	return {
		version: 1,
		issuer: server,
		actor: 123,
		signIn,
		checkout,
		checkoutIdentity: feedCheckoutIdentity(checkout)!,
		requestedAt: time,
		expiresAt: time + 60_000,
		...values,
	};
}
export function fixtureConnection(
	cohort: string,
	signIn: string,
	checkout: string,
	overrides: Partial<FeedConnection> = {},
): FeedConnection {
	return {
		id: randomUUID(),
		cohort,
		signIn,
		checkout,
		client: "codex",
		state: "initialized",
		name: "codex-mcp-client",
		clientVersion: "0.166.0",
		...overrides,
	};
}
