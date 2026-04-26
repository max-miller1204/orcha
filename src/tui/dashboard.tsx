/**
 * In-tmux Ink dashboard.
 *
 * Locked export (Wave 3 scaffold; the TUI chunk fills in the implementation
 * but cannot change the signature):
 *
 * - `async function runTuiDashboard(args: string[]): Promise<number>`
 *
 * Reads `.claude/orcha/state.json` (for the active batch id), tails
 * `.claude/orcha/batches/<id>/events.ndjson`, polls the batch state, renders a
 * status grid via Ink, and shells out to `tmux display-popup` on Enter.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import React, { useEffect, useMemo, useState } from "react";
import { Box, render, Text, useApp, useInput } from "ink";
import { displayPopup } from "../runtime/tmux.js";
import {
	batchEventsPath,
	batchStatePath,
	mailboxDir,
	mailboxEventsPath,
	mailboxInboxDir,
	readBatchState,
	readTopLevelState,
} from "../state/store.js";
import type { BatchState, TaskState, WorkerEvent } from "../types.js";

interface MailEventLine {
	type: string;
	id?: string;
	from?: string;
	to?: string;
	messageType?: string;
	ts?: number;
	contentPreview?: string;
}

interface ParsedArgs {
	batch?: string;
}

function parseArgs(args: string[]): ParsedArgs {
	const out: ParsedArgs = {};
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--batch" && i + 1 < args.length) {
			out.batch = args[i + 1];
			i++;
		}
	}
	return out;
}

function eventSummary(ev: WorkerEvent): string {
	switch (ev.type) {
		case "start":
			return `▶ start (${ev.role})`;
		case "thinking":
			return "⏳ thinking";
		case "tool_use":
			return ev.summary ? `✎ ${ev.tool}: ${ev.summary}` : `✎ ${ev.tool}`;
		case "tool_result":
			return `${ev.ok ? "✓" : "✗"} ${ev.tool}`;
		case "message":
			return ev.text;
		case "status_update":
			return ev.status;
		case "exit":
			return ev.code === 0 ? "✓ exited" : `✗ exit ${ev.code}`;
		case "error":
			return `⚠ ${ev.message}`;
	}
}

function pad(s: string, n: number): string {
	const trimmed = s.length > n ? `${s.slice(0, n - 1)}…` : s;
	return trimmed.padEnd(n, " ");
}

function deriveWaveLabel(s: BatchState): string {
	const total = s.waves.length;
	if (total === 0) return "0/0";
	for (let i = 0; i < total; i++) {
		const wave = s.waves[i] ?? [];
		const allDone = wave.every((id) => s.taskStates[id]?.state === "done");
		if (!allDone) return `${i + 1}/${total}`;
	}
	return `${total}/${total}`;
}

function countActiveLanes(s: BatchState): number {
	const active = new Set<number>();
	for (const t of Object.values(s.taskStates)) {
		if (t.state === "running" || t.state === "thinking" || t.state === "review") {
			active.add(t.lane);
		}
	}
	return active.size;
}

interface DashboardProps {
	projectRoot: string;
	batchId: string;
}

function Dashboard({ projectRoot, batchId }: DashboardProps) {
	const { exit } = useApp();
	const [batchState, setBatchState] = useState<BatchState | null>(null);
	const [eventsByTask, setEventsByTask] = useState<
		Record<string, { text: string; ts: string }>
	>({});
	// In-flight review_step calls per task. Set when a tool_use(review_step)
	// event arrives, cleared when its matching tool_result(review_step) does.
	// `null` means no review currently in flight for that task.
	const [activeReviewByTask, setActiveReviewByTask] = useState<
		Record<string, string | null>
	>({});
	const [mailEvents, setMailEvents] = useState<MailEventLine[]>([]);
	const [inboxCounts, setInboxCounts] = useState<Record<string, number>>({});
	const [selectedIdx, setSelectedIdx] = useState(0);
	const [status, setStatus] = useState<string>("");

	useEffect(() => {
		let cancelled = false;
		async function poll() {
			try {
				const s = await readBatchState(projectRoot, batchId);
				if (!cancelled) setBatchState(s);
			} catch {
				/* batch state may not exist yet — ignore */
			}
		}
		void poll();
		const id = setInterval(poll, 500);
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, [projectRoot, batchId]);

	useEffect(() => {
		let cancelled = false;
		let pos = 0;
		let buf = "";
		const eventsPath = batchEventsPath(projectRoot, batchId);

		async function tick() {
			if (cancelled) return;
			try {
				const stat = await fs.stat(eventsPath).catch(() => null);
				if (!stat) return;
				if (stat.size < pos) {
					pos = 0;
					buf = "";
				}
				if (stat.size <= pos) return;
				const fh = await fs.open(eventsPath, "r");
				try {
					const len = stat.size - pos;
					const buffer = Buffer.alloc(len);
					await fh.read(buffer, 0, len, pos);
					pos = stat.size;
					buf += buffer.toString("utf8");
				} finally {
					await fh.close();
				}
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				const updates: Record<string, { text: string; ts: string }> = {};
				const reviewUpdates: Record<string, string | null> = {};
				for (const line of lines) {
					if (!line) continue;
					try {
						const ev = JSON.parse(line) as WorkerEvent;
						updates[ev.taskId] = { text: eventSummary(ev), ts: ev.ts };
						if (ev.type === "tool_use" && ev.tool === "review_step") {
							reviewUpdates[ev.taskId] = ev.summary ?? "in flight";
						} else if (ev.type === "tool_result" && ev.tool === "review_step") {
							reviewUpdates[ev.taskId] = null;
						}
					} catch {
						/* skip malformed line */
					}
				}
				if (!cancelled && Object.keys(updates).length > 0) {
					setEventsByTask((prev) => ({ ...prev, ...updates }));
				}
				if (!cancelled && Object.keys(reviewUpdates).length > 0) {
					setActiveReviewByTask((prev) => ({ ...prev, ...reviewUpdates }));
				}
			} catch {
				/* ignore */
			}
		}

		void tick();
		const id = setInterval(tick, 200);
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, [projectRoot, batchId]);

	useEffect(() => {
		let cancelled = false;
		let pos = 0;
		let buf = "";
		const eventsPath = mailboxEventsPath(projectRoot, batchId);

		async function tick() {
			if (cancelled) return;
			try {
				const stat = await fs.stat(eventsPath).catch(() => null);
				if (!stat) return;
				if (stat.size < pos) {
					pos = 0;
					buf = "";
					if (!cancelled) setMailEvents([]);
				}
				if (stat.size <= pos) return;
				const fh = await fs.open(eventsPath, "r");
				try {
					const len = stat.size - pos;
					const buffer = Buffer.alloc(len);
					await fh.read(buffer, 0, len, pos);
					pos = stat.size;
					buf += buffer.toString("utf8");
				} finally {
					await fh.close();
				}
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				const fresh: MailEventLine[] = [];
				for (const line of lines) {
					if (!line) continue;
					try {
						fresh.push(JSON.parse(line) as MailEventLine);
					} catch {
						/* skip malformed line */
					}
				}
				if (!cancelled && fresh.length > 0) {
					setMailEvents((prev) => [...prev, ...fresh].slice(-10));
				}
			} catch {
				/* ignore */
			}
		}

		void tick();
		const id = setInterval(tick, 1000);
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, [projectRoot, batchId]);

	useEffect(() => {
		let cancelled = false;
		const taskIds = Object.keys(batchState?.taskStates ?? {});
		if (taskIds.length === 0) return;

		async function poll() {
			const counts: Record<string, number> = {};
			const broadcastInbox = path.join(mailboxDir(projectRoot, batchId), "_broadcast", "inbox");
			let broadcastIds: string[] = [];
			try {
				const entries = await fs.readdir(broadcastInbox);
				broadcastIds = entries
					.filter((n) => n.endsWith(".msg.json") && !n.endsWith(".tmp"))
					.map((n) => n.replace(/\.msg\.json$/, ""));
			} catch {
				/* no broadcasts yet */
			}
			for (const id of taskIds) {
				let direct = 0;
				try {
					const entries = await fs.readdir(mailboxInboxDir(projectRoot, batchId, id));
					direct = entries.filter(
						(n) => n.endsWith(".msg.json") && !n.endsWith(".tmp"),
					).length;
				} catch {
					/* no inbox yet */
				}
				let pendingBroadcast = 0;
				if (broadcastIds.length > 0) {
					let acked = new Set<string>();
					try {
						const raw = await fs.readFile(
							path.join(mailboxDir(projectRoot, batchId), "_broadcast", "ack", `${id}.ndjson`),
							"utf8",
						);
						acked = new Set(raw.split("\n").map((s) => s.trim()).filter(Boolean));
					} catch {
						/* nothing acked yet */
					}
					pendingBroadcast = broadcastIds.filter((bid) => !acked.has(bid)).length;
				}
				counts[id] = direct + pendingBroadcast;
			}
			if (!cancelled) setInboxCounts(counts);
		}

		void poll();
		const id = setInterval(poll, 1000);
		return () => {
			cancelled = true;
			clearInterval(id);
		};
	}, [projectRoot, batchId, batchState]);

	const tasks: TaskState[] = useMemo(() => {
		if (!batchState) return [];
		return Object.values(batchState.taskStates).sort((a, b) => {
			if (a.lane !== b.lane) return a.lane - b.lane;
			return a.id.localeCompare(b.id);
		});
	}, [batchState]);

	useEffect(() => {
		if (tasks.length === 0) return;
		if (selectedIdx >= tasks.length) setSelectedIdx(tasks.length - 1);
	}, [tasks.length, selectedIdx]);

	useInput((input, key) => {
		if (input === "q") {
			exit();
			return;
		}
		if (key.upArrow) {
			setSelectedIdx((i) => Math.max(0, i - 1));
			return;
		}
		if (key.downArrow) {
			setSelectedIdx((i) => Math.min(Math.max(0, tasks.length - 1), i + 1));
			return;
		}
		if (key.return) {
			const t = tasks[selectedIdx];
			if (!t) return;
			if (!t.paneId) {
				setStatus(`task ${t.id}: no paneId yet — nothing to attach to`);
				return;
			}
			const session = (process.env.TMUX ?? "").split(",")[2] ?? "<session>";
			const cmdLine = `tmux display-popup -E "tmux attach -t '${session}' \\; select-pane -t ${t.paneId}"`;
			setStatus(`opening popup for ${t.id} (${t.paneId}): ${cmdLine}`);
			void displayPopup({ paneId: t.paneId }).catch((err: unknown) => {
				const msg = err instanceof Error ? err.message : String(err);
				setStatus(`popup failed: ${msg}`);
			});
		}
	});

	const headerLine = batchState
		? `batch ${batchState.id} · wave ${deriveWaveLabel(batchState)} · ${countActiveLanes(
				batchState,
			)} lane(s) active`
		: `batch ${batchId} · loading…`;

	return (
		<Box flexDirection="column" borderStyle="round" paddingX={1}>
			<Box>
				<Text bold>{headerLine}</Text>
			</Box>
			<Box marginTop={1}>
				<Text dimColor>
					{pad("ID", 8)}
					{pad("ROLE", 11)}
					{pad("STATE", 11)}
					{pad("📬", 4)}
					LAST
				</Text>
			</Box>
			{tasks.length === 0 ? (
				<Box>
					<Text color="yellow">(no tasks yet)</Text>
				</Box>
			) : (
				tasks.map((t, i) => {
					const ev = eventsByTask[t.id];
					const last = ev?.text ?? t.lastEvent ?? "";
					const selected = i === selectedIdx;
					const inbox = inboxCounts[t.id] ?? 0;
					const inboxCell = inbox > 0 ? String(inbox) : "·";
					const text = `${pad(t.id, 8)}${pad(t.role, 11)}${pad(t.state, 11)}${pad(inboxCell, 4)}${last}`;
					const activeReview = activeReviewByTask[t.id];
					return (
						<Box key={t.id} flexDirection="column">
							<Box>
								<Text inverse={selected} color={selected ? undefined : stateColor(t.state)}>
									{text}
								</Text>
							</Box>
							{activeReview ? (
								<Box>
									<Text color="blue" dimColor>
										{`   ↳ review: ${activeReview}`}
									</Text>
								</Box>
							) : null}
						</Box>
					);
				})
			)}
			<Box marginTop={1}>
				<Text bold>Messages</Text>
			</Box>
			{mailEvents.length === 0 ? (
				<Box>
					<Text dimColor>(no mail yet)</Text>
				</Box>
			) : (
				mailEvents.slice(-10).map((m, i) => (
					<Box key={`${m.id ?? i}-${m.ts ?? i}`}>
						<Text dimColor wrap="truncate">
							{formatMailLine(m)}
						</Text>
					</Box>
				))
			)}
			<Box marginTop={1}>
				<Text dimColor>↑/↓ select · enter: open pane · q: quit</Text>
			</Box>
			{status ? (
				<Box>
					<Text color="yellow" wrap="truncate">
						{status}
					</Text>
				</Box>
			) : null}
		</Box>
	);
}

function formatMailLine(ev: MailEventLine): string {
	const ts = typeof ev.ts === "number" ? new Date(ev.ts).toISOString().slice(11, 19) : "—";
	const from = ev.from ?? "?";
	const to = ev.to ?? "?";
	const mtype = ev.messageType ?? "";
	const preview = ev.contentPreview ? ev.contentPreview.slice(0, 80) : "";
	const tail = preview ? ` — ${preview}` : "";
	return `${ts}  ${from} → ${to}  ${mtype}${tail}`;
}

function stateColor(s: TaskState["state"]): string | undefined {
	switch (s) {
		case "running":
			return "cyan";
		case "thinking":
			return "magenta";
		case "blocked":
			return "yellow";
		case "review":
			return "blue";
		case "merge":
			return "blue";
		case "done":
			return "green";
		case "failed":
			return "red";
		case "pending":
			return undefined;
		default:
			return undefined;
	}
}

export async function runTuiDashboard(args: string[]): Promise<number> {
	const projectRoot = process.cwd();
	const parsed = parseArgs(args);
	let batchId = parsed.batch;
	if (!batchId) {
		const top = await readTopLevelState(projectRoot);
		batchId = top.currentBatchId;
	}
	if (!batchId) {
		console.error(
			"orcha dashboard --tui: no active batch (no --batch flag and no currentBatchId in .claude/orcha/state.json).",
		);
		return 1;
	}
	try {
		await fs.access(batchStatePath(projectRoot, batchId));
	} catch {
		console.error(
			`orcha dashboard --tui: batch ${batchId} not found at ${batchStatePath(projectRoot, batchId)}`,
		);
		return 1;
	}

	const instance = render(<Dashboard projectRoot={projectRoot} batchId={batchId} />);
	await instance.waitUntilExit();
	return 0;
}
