/**
 * Locate the orcha plugin repo root from a CLI source file. Used by `init` to
 * copy the bundled agent prompts into a freshly-scaffolded project.
 */

import * as path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolve the plugin repo root from the calling module's `import.meta.url`.
 *
 * Layout: `<repo>/src/cli/<file>.ts` → repo root is two levels up from the
 * directory containing the file. Works under tsx (src/) and after `tsc` build
 * (dist/) because the relative depth is the same.
 */
export function pluginRepoRoot(callerImportMetaUrl: string): string {
	const here = path.dirname(fileURLToPath(callerImportMetaUrl));
	return path.resolve(here, "..", "..");
}
