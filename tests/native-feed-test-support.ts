/** Real private installation shared by native store, maintenance and status tests. */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	deriveFeedCohortKey,
	feedCheckoutIdentity,
	readFeedSignInGeneration,
} from "../runtime/feed-identity.mjs";
import { feedRoot, writeFeedJSON } from "../runtime/feed-io.mjs";
import { DENIED_FEED_VERSIONS, TESTED_FEED_PROFILES } from "../runtime/feed-profiles.mjs";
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

/**
 * Claude Code versions relative to the qualified list, so these tests keep passing as the daily
 * release check qualifies or denies releases: the newest qualified build, the next patch the feed
 * admits as untested-version (skipping denied ones), and a next minor and majors it refuses.
 */
export function claudeReleases() {
	const parts = (version: string) => version.split(".").map(Number);
	const newest =
		TESTED_FEED_PROFILES.filter((p) => p.client === "claude-code")
			.map((p) => p.version)
			.sort((a, b) => {
				const [x, y] = [parts(a), parts(b)];
				return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
			})
			.at(-1) ?? "0.0.0";
	const [major, minor, patch] = parts(newest);
	let next = patch + 1;
	while (DENIED_FEED_VERSIONS.includes(`${major}.${minor}.${next}`)) next++;
	return {
		qualified: newest,
		untested: `${major}.${minor}.${next}`,
		nextMinor: `${major}.${minor + 1}.0`,
		nextMajor: `${major + 1}.${minor}.${next}`,
		previousMajor: `${major - 1}.${minor}.${next}`,
	};
}

/** One boundary in a cold Node process. `installed` charges its startup, as the real hook does. */
export function coldHook(
	payload: unknown,
	options: object,
	installed = false,
	env: NodeJS.ProcessEnv = {},
) {
	const module = pathToFileURL(join(import.meta.dirname, "../runtime/native-feed-hook.mjs")).href;
	const driver = `import {readFileSync} from 'node:fs';import {runNativeFeedHook,prepareNativeFeedOutput,confirmNativeFeedEmission} from ${JSON.stringify(module)};const {payload,options}=JSON.parse(readFileSync(0,'utf8'));const output=runNativeFeedHook(payload,{...options,startedAt:performance.now()-${installed ? "process.uptime()*1000" : 0},launch:()=>{}});if(output&&prepareNativeFeedOutput(output)){process.stdout.write(JSON.stringify(output));confirmNativeFeedEmission(output);}`;
	return spawnSync(process.execPath, ["--input-type=module", "-e", driver], {
		input: JSON.stringify({ payload, options }),
		env: { ...process.env, ...env },
		encoding: "utf8",
		timeout: 2_000,
	});
}
