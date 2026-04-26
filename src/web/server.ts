/**
 * Web dashboard (Express + SSE).
 *
 * Locked export (Wave 3 scaffold; the web chunk fills in the implementation
 * but cannot change the signature):
 *
 * - `async function runWebDashboard(args: string[]): Promise<number>`
 *
 * Called from `src/cli/dashboard.ts` when the user does NOT pass `--tui`.
 * Read-only consumer of `.claude/orcha/` — the engine writes; we tail.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import {
	batchEventsPath,
	batchesDir,
	configExists,
	mailboxEventsPath,
	readBatchState,
	readConfig,
	readTopLevelState,
} from "../state/store.js";
import type { BatchState, TaskStateName } from "../types.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Locate the static client directory. In dev (tsx) `HERE` is `src/web/`; the
// `client/` subdirectory sits next to this file. In a `dist/` build the JS
// emits to `dist/web/server.js` — `tsc` does not copy `.html`/`.css`/`.js`
// assets, so fall back to the source tree so the dashboard still works when
// invoked from a built install.
function resolveClientDir(): string {
	const colocated = path.resolve(HERE, "client");
	const sourceFallback = path.resolve(HERE, "..", "..", "src", "web", "client");
	return colocated.includes(`${path.sep}dist${path.sep}`) ? sourceFallback : colocated;
}

interface BatchSummary {
	id: string;
	createdAt: string;
	taskCount: number;
	waves: number;
	counts: Partial<Record<TaskStateName, number>>;
}

function summarize(state: BatchState): BatchSummary {
	const counts: Partial<Record<TaskStateName, number>> = {};
	for (const t of Object.values(state.taskStates)) {
		counts[t.state] = (counts[t.state] ?? 0) + 1;
	}
	return {
		id: state.id,
		createdAt: state.createdAt,
		taskCount: Object.keys(state.taskStates).length,
		waves: state.waves.length,
		counts,
	};
}

async function listBatchSummaries(projectRoot: string): Promise<BatchSummary[]> {
	let entries: string[];
	try {
		entries = await fs.readdir(batchesDir(projectRoot));
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
		throw err;
	}
	const summaries: BatchSummary[] = [];
	for (const id of entries) {
		try {
			const state = await readBatchState(projectRoot, id);
			summaries.push(summarize(state));
		} catch {
			// skip malformed/incomplete batch dirs
		}
	}
	summaries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
	return summaries;
}

function parsePortArg(args: string[]): number | undefined {
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--port" && args[i + 1]) {
			const n = Number.parseInt(args[i + 1] as string, 10);
			if (!Number.isNaN(n)) return n;
		} else if (args[i]?.startsWith("--port=")) {
			const n = Number.parseInt((args[i] as string).slice("--port=".length), 10);
			if (!Number.isNaN(n)) return n;
		}
	}
	return undefined;
}

async function resolvePort(projectRoot: string, args: string[]): Promise<number> {
	const fromArg = parsePortArg(args);
	if (fromArg !== undefined) return fromArg;
	if (await configExists(projectRoot)) {
		try {
			const cfg = await readConfig(projectRoot);
			if (cfg.web?.port) return cfg.web.port;
		} catch {
			// fall through to default
		}
	}
	return 8099;
}

function sseHeaders(res: Response): void {
	res.set({
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	res.flushHeaders();
}

/**
 * Stream an append-only ndjson file's tail to a single SSE client. On connect,
 * replay every existing line (offset 0). Then poll the file at ~500ms cadence
 * so new appends propagate to the open browser tab within the done-when budget
 * (~1 second). `fs.watch` is intentionally not used: appendFile change events
 * are unreliable across platforms and the polling approach is simpler.
 */
async function streamFileTail(req: Request, res: Response, file: string, label: string) {
	sseHeaders(res);
	let position = 0;
	let buffer = "";
	let closed = false;

	async function pump(): Promise<void> {
		if (closed) return;
		let handle: import("node:fs/promises").FileHandle | null = null;
		try {
			handle = await fs.open(file, "r");
			const stat = await handle.stat();
			if (stat.size > position) {
				const len = stat.size - position;
				const buf = Buffer.alloc(len);
				await handle.read(buf, 0, len, position);
				position = stat.size;
				buffer += buf.toString("utf8");
				const lines = buffer.split("\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					if (!line) continue;
					res.write(`data: ${line}\n\n`);
				}
			} else if (stat.size < position) {
				// file was truncated/replaced — restart from 0
				position = 0;
				buffer = "";
			}
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
				console.error(`[orcha web] SSE pump error (${label}):`, err);
			}
		} finally {
			await handle?.close().catch(() => {});
		}
	}

	await pump();
	const poll = setInterval(() => {
		void pump();
	}, 500);
	const heartbeat = setInterval(() => {
		if (!closed) res.write(": ping\n\n");
	}, 30000);

	req.on("close", () => {
		closed = true;
		clearInterval(poll);
		clearInterval(heartbeat);
		res.end();
	});
}

async function streamEvents(req: Request, res: Response, projectRoot: string, batchId: string) {
	await streamFileTail(req, res, batchEventsPath(projectRoot, batchId), `events:${batchId}`);
}

async function streamMailEvents(
	req: Request,
	res: Response,
	projectRoot: string,
	batchId: string,
) {
	await streamFileTail(req, res, mailboxEventsPath(projectRoot, batchId), `mail:${batchId}`);
}

export async function runWebDashboard(args: string[]): Promise<number> {
	const projectRoot = process.cwd();
	const port = await resolvePort(projectRoot, args);

	const app = express();
	const clientDir = resolveClientDir();

	app.use(express.static(clientDir));

	app.get("/api/state", async (_req, res) => {
		try {
			const top = await readTopLevelState(projectRoot);
			res.json(top);
		} catch (err: unknown) {
			res.status(500).json({ error: String(err) });
		}
	});

	app.get("/api/batches", async (_req, res) => {
		try {
			const summaries = await listBatchSummaries(projectRoot);
			res.json(summaries);
		} catch (err: unknown) {
			res.status(500).json({ error: String(err) });
		}
	});

	app.get("/api/batches/:id", async (req, res) => {
		try {
			const state = await readBatchState(projectRoot, req.params.id);
			res.json(state);
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
				res.status(404).json({ error: "batch not found" });
				return;
			}
			res.status(500).json({ error: String(err) });
		}
	});

	app.get("/api/batches/:id/dag", async (req, res) => {
		try {
			const state = await readBatchState(projectRoot, req.params.id);
			res.json({
				id: state.id,
				waves: state.waves,
				laneAssignments: state.laneAssignments,
				taskStates: state.taskStates,
			});
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
				res.status(404).json({ error: "batch not found" });
				return;
			}
			res.status(500).json({ error: String(err) });
		}
	});

	app.get("/api/batches/:id/events", (req, res) => {
		void streamEvents(req, res, projectRoot, req.params.id);
	});

	app.get("/api/batches/:id/mail/events", (req, res) => {
		void streamMailEvents(req, res, projectRoot, req.params.id);
	});

	return await new Promise<number>((resolve) => {
		const server = app.listen(port, () => {
			console.log(`orcha web dashboard listening on http://localhost:${port}`);
		});
		const shutdown = (signal: string) => {
			console.log(`[orcha web] received ${signal}, shutting down`);
			server.close(() => resolve(0));
			// in case clients are still connected, force-close after a short grace
			setTimeout(() => resolve(0), 500).unref();
		};
		process.once("SIGINT", () => shutdown("SIGINT"));
		process.once("SIGTERM", () => shutdown("SIGTERM"));
	});
}
