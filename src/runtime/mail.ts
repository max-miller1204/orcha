/**
 * Inter-agent mail — file-based primitives.
 *
 * Mailbox layout (per batch, see src/state/store.ts for path helpers):
 *
 *   <batchDir>/mailbox/
 *     <sessionName>/{inbox,outbox,ack}/   ← one tree per worker (id = task id)
 *                                            and one for the supervisor
 *     _broadcast/inbox/                   ← broadcast messages (one file each)
 *     _broadcast/ack/<sessionName>.ndjson ← per-recipient broadcast-ack log
 *     events.ndjson                       ← append-only audit log
 *
 * Message file naming: `{ts13}-{nonce5}.msg.json` (timestamp ms zero-padded
 * to 13 digits; nonce is 5 hex chars). Writes go to `.msg.json.tmp` first,
 * then `rename` to `.msg.json` so concurrent readers never see partial files.
 *
 * Audit-log line shape (one JSON object per line in events.ndjson):
 *
 *   {
 *     type: "message_sent" | "message_delivered" | "message_replied" | "message_escalated",
 *     id: string,           // MailboxMessage.id
 *     from: string,
 *     to: string,           // recipient task id or "_broadcast"
 *     messageType: MailboxMessageType,  // intentionally not "type" to avoid
 *                                       // collision with the outer "type" field
 *     ts: number,           // ms epoch
 *     contentPreview?: string,  // first 80 chars of content, for the dashboard panels
 *   }
 *
 * Wave 6 only emits `message_sent`. The other event types are reserved for
 * future leaves (reply / escalation tracking, rate-limit auditing).
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import {
	mailboxAckDir,
	mailboxBroadcastInbox,
	mailboxDir,
	mailboxEventsPath,
	mailboxInboxDir,
	mailboxOutboxDir,
} from "../state/store.js";
import type { MailboxMessage, MailboxMessageType } from "../types.js";

const MAX_CONTENT_BYTES = 4096;
const BROADCAST_RECIPIENT = "_broadcast";

export type MailAuditEventType =
	| "message_sent"
	| "message_delivered"
	| "message_replied"
	| "message_escalated";

export interface MailAuditEvent {
	type: MailAuditEventType;
	id: string;
	from: string;
	to: string;
	messageType: MailboxMessageType;
	ts: number;
	contentPreview?: string;
}

export interface SendMessageOpts {
	projectRoot: string;
	batchId: string;
	from: string;
	to: string;
	type: MailboxMessageType;
	content: string;
	expectsReply?: boolean;
	replyTo?: string;
}

export interface BroadcastMessageOpts {
	projectRoot: string;
	batchId: string;
	from: string;
	type?: MailboxMessageType;
	content: string;
}

async function ensureDir(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
}

function makeMessageId(): string {
	const ts = Date.now().toString().padStart(13, "0");
	const nonce = randomBytes(3).toString("hex").slice(0, 5);
	return `${ts}-${nonce}`;
}

function broadcastAckPath(projectRoot: string, batchId: string, sessionName: string): string {
	return path.join(mailboxDir(projectRoot, batchId), "_broadcast", "ack", `${sessionName}.ndjson`);
}

async function writeMessageAtomic(targetDir: string, msg: MailboxMessage): Promise<void> {
	await ensureDir(targetDir);
	const finalPath = path.join(targetDir, `${msg.id}.msg.json`);
	const tmpPath = `${finalPath}.tmp`;
	await fs.writeFile(tmpPath, `${JSON.stringify(msg, null, 2)}\n`, "utf8");
	await fs.rename(tmpPath, finalPath);
}

async function appendAuditEvent(
	projectRoot: string,
	batchId: string,
	event: MailAuditEvent,
): Promise<void> {
	const file = mailboxEventsPath(projectRoot, batchId);
	await ensureDir(path.dirname(file));
	await fs.appendFile(file, `${JSON.stringify(event)}\n`, "utf8");
}

/**
 * v3 hook — always returns true in v2. Wave 6 leaves the gate in place so
 * v3's rate-limit leaf can drop a real implementation here without churning
 * call sites. `from` and `to` are intentionally accepted but unused.
 */
export function rateLimitOk(_from: string, _to: string): boolean {
	return true;
}

export async function sendMessage(opts: SendMessageOpts): Promise<MailboxMessage> {
	const { projectRoot, batchId, from, to, type, content, expectsReply, replyTo } = opts;
	if (Buffer.byteLength(content, "utf8") > MAX_CONTENT_BYTES) {
		throw new Error(
			`mail: content exceeds ${MAX_CONTENT_BYTES} byte UTF-8 cap (was ${Buffer.byteLength(content, "utf8")})`,
		);
	}
	if (!rateLimitOk(from, to)) {
		throw new Error(`mail: rate limit exceeded for ${from} → ${to}`);
	}
	const msg: MailboxMessage = {
		id: makeMessageId(),
		batchId,
		from,
		to,
		type,
		content,
		timestamp: Date.now(),
		...(expectsReply ? { expectsReply: true } : {}),
		...(replyTo ? { replyTo } : {}),
	};
	const targetDir =
		to === BROADCAST_RECIPIENT
			? mailboxBroadcastInbox(projectRoot, batchId)
			: mailboxInboxDir(projectRoot, batchId, to);
	await writeMessageAtomic(targetDir, msg);

	// Mirror to the sender's outbox so supervisors can inspect what a worker
	// has sent without scanning every other worker's inbox.
	await writeMessageAtomic(mailboxOutboxDir(projectRoot, batchId, from), msg);

	await appendAuditEvent(projectRoot, batchId, {
		type: "message_sent",
		id: msg.id,
		from,
		to,
		messageType: type,
		ts: msg.timestamp,
		contentPreview: content.slice(0, 80),
	});
	return msg;
}

export async function broadcastMessage(opts: BroadcastMessageOpts): Promise<MailboxMessage> {
	return sendMessage({
		projectRoot: opts.projectRoot,
		batchId: opts.batchId,
		from: opts.from,
		to: BROADCAST_RECIPIENT,
		type: opts.type ?? "info",
		content: opts.content,
	});
}

async function listMsgFiles(dir: string): Promise<string[]> {
	let entries: string[];
	try {
		entries = await fs.readdir(dir);
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
		throw err;
	}
	return entries.filter((name) => name.endsWith(".msg.json") && !name.endsWith(".tmp"));
}

async function readMessageFile(filePath: string): Promise<MailboxMessage | null> {
	try {
		const raw = await fs.readFile(filePath, "utf8");
		return JSON.parse(raw) as MailboxMessage;
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
		throw err;
	}
}

async function readBroadcastAcked(
	projectRoot: string,
	batchId: string,
	sessionName: string,
): Promise<Set<string>> {
	const file = broadcastAckPath(projectRoot, batchId, sessionName);
	let raw: string;
	try {
		raw = await fs.readFile(file, "utf8");
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return new Set();
		throw err;
	}
	const acked = new Set<string>();
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		acked.add(trimmed);
	}
	return acked;
}

async function recordBroadcastAcks(
	projectRoot: string,
	batchId: string,
	sessionName: string,
	ids: string[],
): Promise<void> {
	if (ids.length === 0) return;
	const file = broadcastAckPath(projectRoot, batchId, sessionName);
	await ensureDir(path.dirname(file));
	await fs.appendFile(file, `${ids.join("\n")}\n`, "utf8");
}

/**
 * Drain `sessionName`'s inbox and the shared `_broadcast/inbox/`.
 *
 * Direct messages are atomically renamed to ack/ so a re-run for the same
 * session returns nothing. Broadcasts stay in `_broadcast/inbox/` (every
 * recipient must read them) and are tracked per-session via the
 * `_broadcast/ack/<sessionName>.ndjson` log.
 */
export async function readInbox(
	projectRoot: string,
	batchId: string,
	sessionName: string,
): Promise<MailboxMessage[]> {
	const inboxDir = mailboxInboxDir(projectRoot, batchId, sessionName);
	const ackDir = mailboxAckDir(projectRoot, batchId, sessionName);
	await ensureDir(ackDir);

	const directNames = await listMsgFiles(inboxDir);
	directNames.sort();
	const direct: MailboxMessage[] = [];
	for (const name of directNames) {
		const src = path.join(inboxDir, name);
		const dest = path.join(ackDir, name);
		const msg = await readMessageFile(src);
		if (!msg) continue;
		try {
			await fs.rename(src, dest);
		} catch (err: unknown) {
			if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
			throw err;
		}
		direct.push(msg);
	}

	const broadcastDir = mailboxBroadcastInbox(projectRoot, batchId);
	const broadcastNames = await listMsgFiles(broadcastDir);
	broadcastNames.sort();
	const acked = await readBroadcastAcked(projectRoot, batchId, sessionName);
	const newlyAcked: string[] = [];
	const broadcasts: MailboxMessage[] = [];
	for (const name of broadcastNames) {
		const msg = await readMessageFile(path.join(broadcastDir, name));
		if (!msg) continue;
		if (acked.has(msg.id)) continue;
		broadcasts.push(msg);
		newlyAcked.push(msg.id);
	}
	await recordBroadcastAcks(projectRoot, batchId, sessionName, newlyAcked);

	return [...direct, ...broadcasts];
}

/**
 * Read `sessionName`'s outbox without moving anything. Used by the supervisor
 * to inspect what a worker has sent.
 */
export async function readOutbox(
	projectRoot: string,
	batchId: string,
	sessionName: string,
): Promise<MailboxMessage[]> {
	const dir = mailboxOutboxDir(projectRoot, batchId, sessionName);
	const names = await listMsgFiles(dir);
	names.sort();
	const out: MailboxMessage[] = [];
	for (const name of names) {
		const msg = await readMessageFile(path.join(dir, name));
		if (msg) out.push(msg);
	}
	return out;
}

export async function historyEvents(
	projectRoot: string,
	batchId: string,
): Promise<MailAuditEvent[]> {
	const file = mailboxEventsPath(projectRoot, batchId);
	let raw: string;
	try {
		raw = await fs.readFile(file, "utf8");
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
		throw err;
	}
	const out: MailAuditEvent[] = [];
	for (const line of raw.split("\n")) {
		if (!line) continue;
		try {
			out.push(JSON.parse(line) as MailAuditEvent);
		} catch {
			// skip malformed line
		}
	}
	return out;
}
