/**
 * `orcha abort [--hard]` — write an abort line to the engine's control FIFO.
 *
 * Locked signature: `main(args: string[]): Promise<number>`.
 */

import { writeControlCommand } from "../engine/control.js";
import { controlFifoPath } from "../state/store.js";
import { reportControlError } from "./pause.js";

export async function main(args: string[]): Promise<number> {
	const hard = args.includes("--hard");
	try {
		await writeControlCommand(
			controlFifoPath(process.cwd()),
			hard ? "abort --hard" : "abort",
		);
		return 0;
	} catch (err) {
		return reportControlError(err, "abort");
	}
}
