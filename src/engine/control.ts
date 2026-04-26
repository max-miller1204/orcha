/**
 * Control channel for the orcha engine.
 *
 * The engine creates a FIFO at `.claude/orcha/control.fifo` on startup and
 * reads one-line commands from it: `pause`, `resume`, `abort`, `abort --hard`.
 *
 * The CLI subcommands `orcha pause/resume/abort` write a single line to that
 * FIFO. If the FIFO does not exist (no batch running) the writers fail fast,
 * which the CLIs surface as a friendly "no active batch" message.
 *
 * Engine side opens the FIFO in O_RDWR | O_NONBLOCK so it never blocks on a
 * missing writer. Writers (CLIs) just appendFile, which is one-shot and racey
 * but adequate for a control channel that sees a handful of bytes per batch.
 */

import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import * as fsConst from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ControlCommand = "pause" | "resume" | "abort" | "abort --hard";

export interface ControlChannel {
	readonly fifoPath: string;
	paused: boolean;
	aborted: boolean;
	abortedHard: boolean;
	on(event: "pause" | "resume" | "abort" | "abortHard", listener: () => void): void;
	off(event: "pause" | "resume" | "abort" | "abortHard", listener: () => void): void;
	close(): Promise<void>;
}

async function ensureFifo(fifoPath: string): Promise<void> {
	try {
		const st = await fs.stat(fifoPath);
		if (!st.isFIFO()) {
			await fs.unlink(fifoPath);
			await execFileAsync("mkfifo", [fifoPath]);
		}
	} catch (err) {
		if ((err as { code?: string }).code === "ENOENT") {
			await execFileAsync("mkfifo", [fifoPath]);
		} else {
			throw err;
		}
	}
}

/**
 * Open the control FIFO on the engine side. Creates the FIFO if missing.
 * Returns a ControlChannel that emits events as commands arrive.
 *
 * Implementation: open the FIFO O_RDWR | O_NONBLOCK (RDWR so we never see EOF
 * when external writers come and go) and poll it with `fs.read()` every
 * `pollMs`. Node's stream layer doesn't poll FIFOs reliably across platforms;
 * a tiny manual loop is more predictable and uses negligible CPU.
 */
export async function openControlChannel(
	fifoPath: string,
	pollMs = 150,
): Promise<ControlChannel> {
	await ensureFifo(fifoPath);

	const handle = await fs.open(fifoPath, fsConst.constants.O_RDWR | fsConst.constants.O_NONBLOCK);
	const emitter = new EventEmitter();
	let stopped = false;

	const channel = {
		fifoPath,
		paused: false,
		aborted: false,
		abortedHard: false,
		on(event: string, listener: () => void) {
			emitter.on(event, listener);
		},
		off(event: string, listener: () => void) {
			emitter.off(event, listener);
		},
		async close() {
			stopped = true;
			try {
				await handle.close();
			} catch {
				// already closed
			}
			try {
				await fs.unlink(fifoPath);
			} catch {
				// already gone
			}
		},
	} as ControlChannel;

	(async () => {
		const buf = Buffer.alloc(4096);
		let pending = "";
		while (!stopped) {
			let bytesRead = 0;
			try {
				const r = await handle.read(buf, 0, buf.length, null);
				bytesRead = r.bytesRead;
			} catch (err) {
				const code = (err as { code?: string }).code;
				// EAGAIN — no data right now. Poll again after a short sleep.
				if (code !== "EAGAIN" && code !== "EWOULDBLOCK") {
					if (!stopped) emitter.emit("error", err);
					return;
				}
			}
			if (bytesRead > 0) {
				pending += buf.subarray(0, bytesRead).toString("utf8");
				let nl: number;
				while ((nl = pending.indexOf("\n")) !== -1) {
					const line = pending.slice(0, nl).trim();
					pending = pending.slice(nl + 1);
					if (line) applyCommand(line, channel, emitter);
				}
			} else {
				await new Promise<void>((r) => setTimeout(r, pollMs));
			}
		}
	})();

	return channel;
}

function applyCommand(line: string, ch: ControlChannel, emitter: EventEmitter): void {
	switch (line) {
		case "pause":
			ch.paused = true;
			emitter.emit("pause");
			break;
		case "resume":
			ch.paused = false;
			emitter.emit("resume");
			break;
		case "abort":
			ch.aborted = true;
			emitter.emit("abort");
			break;
		case "abort --hard":
			ch.aborted = true;
			ch.abortedHard = true;
			emitter.emit("abort");
			emitter.emit("abortHard");
			break;
		default:
			// unknown line — ignore. The dashboards/supervisor may extend the
			// protocol later; an unknown command is not fatal.
			break;
	}
}

/**
 * Write a single control command to the FIFO. Used by the CLI subcommands
 * (`pause`, `resume`, `abort`).
 *
 * Throws an Error with code "ENOENT"/"ENXIO" when no engine is reading — the
 * caller turns that into the user-facing "no active batch" message.
 */
export async function writeControlCommand(fifoPath: string, cmd: ControlCommand): Promise<void> {
	const st = await fs.stat(fifoPath);
	if (!st.isFIFO()) {
		const err = new Error(`${fifoPath} exists but is not a FIFO`);
		(err as { code?: string }).code = "ENOTFIFO";
		throw err;
	}
	await fs.appendFile(fifoPath, `${cmd}\n`, "utf8");
}

export async function waitWhilePaused(channel: ControlChannel, intervalMs = 200): Promise<void> {
	while (channel.paused && !channel.aborted) {
		await new Promise<void>((r) => setTimeout(r, intervalMs));
	}
}
