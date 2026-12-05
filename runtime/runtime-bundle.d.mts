/** Files copied into the content-addressed runtime-observations bundle. */
export const RUNTIME_BUNDLE_FILES: readonly string[];

/** Pin the packaged observer outside npm's cache and return its hook executable path. */
export function installRuntimeBundle(home?: string, packageRoot?: URL): string;
