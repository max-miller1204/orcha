/**
 * v2 auto-integration entry point.
 *
 * `integrateBatch(batchId, mode, opts)` is the single code path through which
 * both `orcha integrate` (manual CLI) and the engine's terminal hook (Wave 6
 * leaf 6b) merge an orch branch back into base. The signature is **locked in
 * Wave 5 scaffold** — every Wave 6 leaf imports from this module.
 *
 * Wave 5 ships a stub: it accepts the call and reports the configured mode is
 * not implemented. Leaf `swarm/orcha-wave-6-auto-integrate` fills in all four
 * modes, and leaf `swarm/orcha-wave-6-polyrepo` extends the per-repo iteration
 * inside.
 *
 * Manual CLI continues to live at `src/cli/integrate.ts` for v1 ff-only/rebase
 * paths until leaf 6b finishes the factor-out. Once 6b lands, `cli/integrate`
 * becomes a thin shell over `integrateBatch`.
 */

import type { IntegrationMode, IntegrationResultStatus } from "../types.js";

export interface IntegrateOptions {
	/** Override the project root. Defaults to `process.cwd()` at call time. */
	projectRoot?: string;
	/** Remote name for `pr` mode. Defaults to `config.integration.remote ?? "origin"`. */
	remote?: string;
	/** Base branch for the PR. Defaults to `config.integration.prBase ?? "main"`. */
	prBase?: string;
	/**
	 * Optional pre-resolved batch state. The terminal hook passes this so it
	 * doesn't have to re-read state.json after just having written it.
	 */
	// Use a structural type to avoid a circular import; BatchState lives in types.ts
	// and only the terminal hook will need to pass this through.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	batchState?: any;
}

export interface IntegrateResult {
	mode: IntegrationMode;
	result: IntegrationResultStatus;
	/** Free-form detail: PR URL on success in `pr` mode, error message on failure. */
	detail?: string;
}

/**
 * Integrate an orch branch back into base. Wave 5 stub — every mode throws
 * a `NotImplementedError` so the engine terminal hook (Wave 6 leaf 6b) is
 * forced to wait for the real implementation before wiring up.
 *
 * Manual mode is a no-op success: nothing to do, `orcha integrate` is the
 * user-facing entry point in that case.
 */
export async function integrateBatch(
	batchId: string,
	mode: IntegrationMode,
	opts: IntegrateOptions = {},
): Promise<IntegrateResult> {
	void batchId;
	void opts;
	if (mode === "manual") {
		return {
			mode,
			result: "ok",
			detail: "manual mode — no automatic integration; user runs `orcha integrate`",
		};
	}
	throw new NotImplementedError(mode);
}

export class NotImplementedError extends Error {
	readonly mode: IntegrationMode;
	constructor(mode: IntegrationMode) {
		super(
			`integrateBatch: mode "${mode}" not implemented in Wave 5 scaffold ` +
				"— landing in leaf swarm/orcha-wave-6-auto-integrate.",
		);
		this.name = "NotImplementedError";
		this.mode = mode;
	}
}
