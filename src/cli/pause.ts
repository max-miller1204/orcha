/**
 * `orcha pause` — write a `pause` line to the engine's control FIFO.
 *
 * Locked signature: `main(args: string[]): Promise<number>`.
 */

import { writeControlCommand } from "../engine/control.js";
import { controlFifoPath } from "../state/store.js";

export async function main(args: string[]): Promise<number> {
	void args;
	try {
		await writeControlCommand(controlFifoPath(process.cwd()), "pause");
		return 0;
	} catch (err) {
		return reportControlError(err, "pause");
	}
}

export function reportControlError(err: unknown, cmd: string): number {
	const code = (err as { code?: string })?.code;
	if (code === "ENOENT" || code === "ENXIO" || code === "ENOTFIFO") {
		console.error(`orcha ${cmd}: no active batch (control FIFO missing)`);
		return 1;
	}
	const msg = err instanceof Error ? err.message : String(err);
	console.error(`orcha ${cmd}: ${msg}`);
	return 1;
}
