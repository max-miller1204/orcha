/**
 * `orcha mail` — inter-agent mail subcommands.
 *
 * Subcommands:
 *   send       --to <id|_broadcast> --type <type> --content "..." \
 *              [--from <id>] [--expects-reply] [--reply-to <id>]
 *   check                                          (drains current task's inbox)
 *   history    [--task <id>]                       (read events.ndjson)
 *   broadcast  --content "..." [--type <type>] [--from <id>]
 *
 * Locked signature (Wave 3 scaffold): `main(args: string[]): Promise<number>`.
 */

import {
	broadcastMessage,
	historyEvents,
	readInbox,
	sendMessage,
} from "../runtime/mail.js";
import { ENV_VARS, type MailboxMessageType } from "../types.js";
import { readTopLevelState } from "../state/store.js";
import { flagValue, hasFlag } from "./_shared/args.js";

const KNOWN_SUBS = ["send", "check", "history", "broadcast"] as const;
type MailSub = (typeof KNOWN_SUBS)[number];

const KNOWN_TYPES: readonly MailboxMessageType[] = [
	"steer",
	"query",
	"abort",
	"info",
	"reply",
	"escalate",
];

export async function main(args: string[]): Promise<number> {
	const sub = args[0];
	if (hasFlag(args, "-h", "--help") && (sub === undefined || sub === "help")) {
		console.log(usage());
		return 0;
	}
	if (!sub) {
		console.error("orcha mail: missing subcommand");
		console.error(usage());
		return 1;
	}
	if (!isKnownSub(sub)) {
		console.error(`orcha mail: unknown subcommand "${sub}"`);
		console.error(usage());
		return 1;
	}
	const rest = args.slice(1);
	switch (sub) {
		case "send":
			return runSend(rest);
		case "check":
			return runCheck(rest);
		case "history":
			return runHistory(rest);
		case "broadcast":
			return runBroadcast(rest);
	}
}

function isKnownSub(s: string): s is MailSub {
	return (KNOWN_SUBS as readonly string[]).includes(s);
}

function isKnownType(t: string): t is MailboxMessageType {
	return (KNOWN_TYPES as readonly string[]).includes(t);
}

function projectRoot(): string {
	return process.cwd();
}

async function resolveBatchId(): Promise<string | null> {
	const fromEnv = process.env[ENV_VARS.BATCH_ID];
	if (fromEnv) return fromEnv;
	try {
		const top = await readTopLevelState(projectRoot());
		return top.currentBatchId ?? null;
	} catch {
		return null;
	}
}

function resolveSender(args: string[]): string | null {
	const flag = flagValue(args, "--from");
	if (flag) return flag;
	if (process.env[ENV_VARS.ROLE] === "supervisor") return "supervisor";
	const taskId = process.env[ENV_VARS.TASK_ID];
	if (taskId) return taskId;
	return null;
}

async function runSend(args: string[]): Promise<number> {
	const to = flagValue(args, "--to");
	const typeRaw = flagValue(args, "--type");
	const content = flagValue(args, "--content");
	if (!to || !typeRaw || content === undefined) {
		console.error('orcha mail send: --to, --type, --content required');
		console.error(usage());
		return 1;
	}
	if (!isKnownType(typeRaw)) {
		console.error(
			`orcha mail send: invalid --type "${typeRaw}" (expected one of ${KNOWN_TYPES.join("|")})`,
		);
		return 1;
	}
	const batchId = await resolveBatchId();
	if (!batchId) {
		console.error(
			`orcha mail send: no batch id (set ${ENV_VARS.BATCH_ID} or run inside a project with .claude/orcha/state.json)`,
		);
		return 1;
	}
	const from = resolveSender(args);
	if (!from) {
		console.error(
			`orcha mail send: no sender (pass --from, or set ${ENV_VARS.TASK_ID} / ${ENV_VARS.ROLE}=supervisor)`,
		);
		return 1;
	}
	const expectsReply = hasFlag(args, "--expects-reply");
	const replyTo = flagValue(args, "--reply-to");
	try {
		const msg = await sendMessage({
			projectRoot: projectRoot(),
			batchId,
			from,
			to,
			type: typeRaw,
			content,
			expectsReply,
			...(replyTo ? { replyTo } : {}),
		});
		console.log(JSON.stringify(msg));
		return 0;
	} catch (err: unknown) {
		console.error(`orcha mail send: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

async function runCheck(args: string[]): Promise<number> {
	const batchId = await resolveBatchId();
	if (!batchId) {
		console.error(
			`orcha mail check: no batch id (set ${ENV_VARS.BATCH_ID} or run inside a project with .claude/orcha/state.json)`,
		);
		return 1;
	}
	const sessionName =
		flagValue(args, "--task") ??
		process.env[ENV_VARS.TASK_ID] ??
		(process.env[ENV_VARS.ROLE] === "supervisor" ? "supervisor" : undefined);
	if (!sessionName) {
		console.error(
			`orcha mail check: no recipient (set ${ENV_VARS.TASK_ID}, pass --task, or set ${ENV_VARS.ROLE}=supervisor)`,
		);
		return 1;
	}
	try {
		const messages = await readInbox(projectRoot(), batchId, sessionName);
		console.log(JSON.stringify(messages));
		return 0;
	} catch (err: unknown) {
		console.error(`orcha mail check: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

async function runHistory(args: string[]): Promise<number> {
	const batchId = await resolveBatchId();
	if (!batchId) {
		console.error(
			`orcha mail history: no batch id (set ${ENV_VARS.BATCH_ID} or run inside a project with .claude/orcha/state.json)`,
		);
		return 1;
	}
	const taskFilter = flagValue(args, "--task");
	try {
		const events = await historyEvents(projectRoot(), batchId);
		const filtered = taskFilter
			? events.filter(
					(e) => e.from === taskFilter || e.to === taskFilter || e.to === "_broadcast",
				)
			: events;
		console.log(JSON.stringify(filtered));
		return 0;
	} catch (err: unknown) {
		console.error(`orcha mail history: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

async function runBroadcast(args: string[]): Promise<number> {
	const content = flagValue(args, "--content");
	if (content === undefined) {
		console.error("orcha mail broadcast: --content required");
		return 1;
	}
	const batchId = await resolveBatchId();
	if (!batchId) {
		console.error(
			`orcha mail broadcast: no batch id (set ${ENV_VARS.BATCH_ID} or run inside a project with .claude/orcha/state.json)`,
		);
		return 1;
	}
	const from = resolveSender(args);
	if (!from) {
		console.error(
			`orcha mail broadcast: no sender (pass --from, or set ${ENV_VARS.TASK_ID} / ${ENV_VARS.ROLE}=supervisor)`,
		);
		return 1;
	}
	const typeRaw = flagValue(args, "--type") ?? "info";
	if (!isKnownType(typeRaw)) {
		console.error(
			`orcha mail broadcast: invalid --type "${typeRaw}" (expected one of ${KNOWN_TYPES.join("|")})`,
		);
		return 1;
	}
	try {
		const msg = await broadcastMessage({
			projectRoot: projectRoot(),
			batchId,
			from,
			type: typeRaw,
			content,
		});
		console.log(JSON.stringify(msg));
		return 0;
	} catch (err: unknown) {
		console.error(`orcha mail broadcast: ${err instanceof Error ? err.message : String(err)}`);
		return 1;
	}
}

function usage(): string {
	return [
		"Usage: orcha mail <subcommand> [options]",
		"",
		"Subcommands:",
		'  send       Send a message: --to <id|_broadcast> --type <type> --content "..."',
		"             [--from <id>] [--expects-reply] [--reply-to <id>]",
		"             Types: steer | query | abort | info | reply | escalate",
		"  check      Drain inbox for $ORCHA_TASK_ID (or --task <id>); print pending JSON to stdout",
		"  history    Read mailbox events.ndjson [--task <id>] (broadcasts are always included when --task set)",
		'  broadcast  Send a broadcast: --content "..." [--type <type>] [--from <id>]',
		"",
		"Sender resolution: --from > $ORCHA_ROLE=supervisor > $ORCHA_TASK_ID",
		"Batch resolution:  $ORCHA_BATCH_ID > .claude/orcha/state.json:currentBatchId",
		"",
		"Mailbox layout:",
		"  .claude/orcha/batches/<batchId>/mailbox/<sessionName>/{inbox,outbox,ack}/",
		"  .claude/orcha/batches/<batchId>/mailbox/_broadcast/{inbox,ack}/",
		"  .claude/orcha/batches/<batchId>/mailbox/events.ndjson",
	].join("\n");
}
