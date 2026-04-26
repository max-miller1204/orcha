/**
 * `orcha mail` — inter-agent mail subcommands (Wave 5 stub).
 *
 * Subcommands:
 *   send       --to <id|_broadcast> --type <type> --content "..."
 *   check                                          (drains current task's inbox)
 *   history    [--task <id>]                       (read events.ndjson)
 *   broadcast  --content "..."                     (supervisor convenience)
 *
 * Wave 5 ships the dispatcher surface only; every subcommand prints `TODO`
 * and exits 0 so callers can be developed against the contract before the
 * real runtime lands. Wave 6 leaf `swarm/orcha-wave-6-mail` fills in the
 * implementation in `src/runtime/mail.ts`.
 *
 * Locked signature (Wave 3 scaffold): `main(args: string[]): Promise<number>`.
 */

import { hasFlag } from "./_shared/args.js";

const KNOWN_SUBS = ["send", "check", "history", "broadcast"] as const;
type MailSub = (typeof KNOWN_SUBS)[number];

export async function main(args: string[]): Promise<number> {
	if (hasFlag(args, "-h", "--help") && args[0] !== "send" && args[0] !== "history") {
		console.log(usage());
		return 0;
	}
	const sub = args[0];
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
	console.log(`orcha mail ${sub}: TODO (Wave 6 leaf swarm/orcha-wave-6-mail)`);
	return 0;
}

function isKnownSub(s: string): s is MailSub {
	return (KNOWN_SUBS as readonly string[]).includes(s);
}

function usage(): string {
	return [
		"Usage: orcha mail <subcommand> [options]",
		"",
		"Subcommands:",
		'  send       Send a message: --to <id|_broadcast> --type <type> --content "..."',
		"             Types: steer | query | abort | info | reply | escalate",
		"  check      Drain $ORCHA_TASK_ID's inbox to ack/, print pending JSON to stdout",
		"  history    Read mailbox events.ndjson [--task <id>]",
		'  broadcast  Send a broadcast: --content "..." (supervisor convenience)',
		"",
		"Mailbox layout:",
		"  .claude/orcha/batches/<batchId>/mailbox/<sessionName>/{inbox,outbox,ack}/",
		"  .claude/orcha/batches/<batchId>/mailbox/_broadcast/inbox/",
		"  .claude/orcha/batches/<batchId>/mailbox/events.ndjson",
	].join("\n");
}
