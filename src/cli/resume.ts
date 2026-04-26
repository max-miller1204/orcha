/**
 * `orcha resume` — write a `resume` line to the engine's control FIFO.
 *
 * Locked signature: `main(args: string[]): Promise<number>`.
 */

import { writeControlCommand } from "../engine/control.js";
import { controlFifoPath } from "../state/store.js";
import { reportControlError } from "./pause.js";

export async function main(args: string[]): Promise<number> {
	void args;
	try {
		await writeControlCommand(controlFifoPath(process.cwd()), "resume");
		return 0;
	} catch (err) {
		return reportControlError(err, "resume");
	}
}
