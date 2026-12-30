import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { packageRoot, RELEASE_MANIFEST } from "../../runtime/launcher-v1.mjs";
import { RELEASE_PACKAGE, registryLock } from "../../runtime/release-evidence.mjs";
import { releaseSigner } from "./release-signer.js";

/** Create an unpacked version without making it the launcher's current selection. */
export function runtimePackage(home: string, version: string, mode?: number) {
	const root = join(home, ".pharaoh/runtimes/mcp");
	const pkg = packageRoot(root, version);
	const entry = join(pkg, "dist/index.js");
	fs.mkdirSync(join(pkg, "dist"), { recursive: true, mode });
	fs.mkdirSync(join(pkg, "runtime"));
	fs.writeFileSync(entry, "");
	fs.writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: RELEASE_PACKAGE, version }));
	return { root, pkg, entry };
}

/** Two independent copies: the selected package and its signed tarball in a private offline cache. */
export function memoryRelease(directory: string, version: string, signer = releaseSigner()) {
	const home = fs.realpathSync(directory);
	const { root, pkg, entry } = runtimePackage(home, version, 0o700);
	for (const part of [
		"project-memory",
		"hooks",
		"runtime/feed-signin.mjs",
		"runtime/pharaoh-tls.mjs",
		"runtime/launcher-v1.mjs",
	])
		fs.cpSync(new URL(`../../${part}`, import.meta.url), join(pkg, part), { recursive: true });
	fs.appendFileSync(join(pkg, "project-memory/local.mjs"), `\n// Fixture ${version}\n`);
	fs.writeFileSync(join(pkg, "dist/refresh.js"), "export function originBoundRefresh() {}");
	fs.writeFileSync(join(pkg, "dist/credentials.js"), "");
	const name = RELEASE_PACKAGE;
	const cache = join(home, "fixture cache");
	const env = {
		PATH: process.env.PATH,
		HOME: home,
		npm_config_cache: cache,
		npm_config_offline: "true",
	};
	const npm = (cwd: string, ...args: string[]) =>
		execFileSync("npm", [...args, "--offline", "--ignore-scripts", "--silent"], {
			cwd,
			env,
			encoding: "utf8",
		}).trim();
	const archive = join(home, npm(pkg, "pack", "--pack-destination", home));
	npm(home, "cache", "add", archive);
	const integrity = `sha512-${createHash("sha512").update(fs.readFileSync(archive)).digest("base64")}`;
	const packages = { "": {}, [`node_modules/${name}`]: { version, integrity } };
	const lock = registryLock({ lockfileVersion: 3, packages }, version);
	const manifest = signer.sign({ version, integrity, lock, sourceRevision: "c".repeat(40) });
	const dir = join(root, version);
	fs.writeFileSync(join(dir, RELEASE_MANIFEST), manifest);
	fs.writeFileSync(join(dir, "package-lock.json"), lock);
	fs.writeFileSync(join(dir, ".pharaoh-runtime.json"), JSON.stringify({ package: name, version }));
	return { home, version, entry, pins: signer.pins, cache, pkg, root, lock, integrity, env };
}
