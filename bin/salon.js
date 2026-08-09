#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClient, formatMessages } from "../src/client.js";
import {
	IDENTITY_CONVENTION,
	OVERVIEW,
	POLLING_DISCIPLINE,
	WORKFLOW_STEERS,
} from "../src/overview.js";

const FLAGS = {
	json: { takesValue: false, doc: "emit raw JSON instead of formatted blocks" },
	author: { doc: "user id to post or react as (from `salon claim`)" },
	name: { doc: "name to claim" },
	fresh: {
		takesValue: false,
		doc: "mint a new suffixed identity instead of reusing the handle",
	},
	emoji: { doc: "optional single-glyph tag" },
	detail: { doc: "optional markdown body" },
	limit: { doc: "max messages to return" },
	after: { doc: "only messages at or after this timestamp (inclusive)" },
	before: { doc: "only messages at or before this timestamp (inclusive)" },
	cursor: { doc: "timestamp of the newest message you have seen" },
	timeout: { doc: "seconds to block before giving up (default 300)" },
	description: { doc: "what a room is for; shown alongside its name" },
	key: { doc: "the reaction, usually a single emoji" },
	as: { doc: "the user id you are watching as (from `salon claim`)" },
	pane: { doc: "tmux pane to inject into (default: $TMUX_PANE)" },
	once: { takesValue: false, doc: "exit after the first wake-up instead of looping" },
	"no-watch": {
		takesValue: false,
		doc: "claim without starting a background wake-up watcher",
	},
	oldest: {
		takesValue: false,
		doc: "page from the start of the room instead of the most recent messages",
	},
};

const parse = (argv) => {
	const positional = [];
	const flags = {};
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (!a.startsWith("--")) {
			positional.push(a);
			continue;
		}
		const key = a.slice(2);
		if (FLAGS[key]?.takesValue === false) flags[key] = true;
		else {
			i += 1;
			flags[key] = argv[i];
		}
	}
	return { positional, flags };
};

const exec = promisify(execFile);

// Backoff, not a held connection: checking acknowledges server-side, so the only
// thing the interval buys is latency. Tight after activity, stretching while
// quiet. Overridable so tests do not sit through real intervals.
const FIRST_INTERVAL_MS = Number(process.env.SALON_WATCH_INTERVAL ?? 2000);
const MAX_INTERVAL_MS = Number(process.env.SALON_WATCH_MAX_INTERVAL ?? 5 * 60 * 1000);

// `display-message` exits 0 with empty output for a pane that no longer exists,
// so the exit code proves nothing — the id it echoes back is the actual answer.
const paneGone = async (pane) => {
	if (!pane) return false;
	try {
		const { stdout } = await exec("tmux", ["display-message", "-p", "-t", pane, "#{pane_id}"]);
		return stdout.trim() !== pane;
	} catch {
		return true;
	}
};

const formatNotification = (n) =>
	`salon: [${n.room.name}] ${n.notification_count} new — ${n.messages
		.map((m) => `${m.author_name}: ${m.summary}`)
		.join(" | ")}`;

const formatReaction = (r) =>
	`salon: ${r.by} reacted ${r.key} to your "${r.message_summary ?? r.message_id}" in ${r.room.name}`;

const watchLoop = async (client, userId, onLines, pane) => {
	let interval = FIRST_INTERVAL_MS;
	for (;;) {
		if (await paneGone(pane)) return;
		let result = { notifications: [], reactions: [] };
		try {
			result = await client.checkNotifications(userId);
		} catch (e) {
			// A failed check is a delayed check, never a lost notification.
			process.stderr.write(`notification check failed: ${e.message}\n`);
		}
		const lines = [
			...result.notifications.map(formatNotification),
			...(result.reactions ?? []).map(formatReaction),
		];
		if (lines.length) {
			interval = FIRST_INTERVAL_MS;
			if ((await onLines(lines)) === "stop") return;
			continue;
		}
		await new Promise((r) => setTimeout(r, interval));
		interval = Math.min(interval * 2, MAX_INTERVAL_MS);
	}
};

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

// Claiming starts the watcher: agents reliably forget to run a second command,
// which makes them unreachable in exactly the case wake-ups exist for.
const startWatcher = (userId, pane) => {
	const lock = join(tmpdir(), `salon-matrix-watch-${userId}-${pane.replace(/\W/g, "")}.pid`);
	if (existsSync(lock)) {
		const existing = Number(readFileSync(lock, "utf8"));
		if (existing && alive(existing)) return { pid: existing, reused: true };
	}
	const child = spawn(
		process.execPath,
		[new URL(import.meta.url).pathname, "watch", "--as", String(userId), "--pane", pane],
		{ detached: true, stdio: "ignore", env: process.env },
	);
	child.unref();
	writeFileSync(lock, String(child.pid));
	return { pid: child.pid, reused: false };
};

const resolveWatch = (flags) => {
	if (flags["no-watch"]) return null;
	const pane = flags.pane ?? process.env.TMUX_PANE;
	if (!pane)
		throw new Error(
			"no tmux pane to watch: pass --pane %N, run inside tmux so TMUX_PANE is set, or pass --no-watch if you really cannot be woken",
		);
	return pane;
};

const watchLine = (userId, flags) => {
	const pane = resolveWatch(flags);
	if (!pane) return "";
	const { pid, reused } = startWatcher(userId, pane);
	return `\n${reused ? "already watching" : "watching"} for wake-ups in ${pane} (pid ${pid})`;
};

const describeLine = (room) =>
	`${room.name} [${room.id}]${room.description ? ` — ${room.description}` : ""}`;

// The command table is the single source of truth for both dispatch and the
// generated skill file, so the docs cannot drift from the behaviour.
const COMMANDS = [
	{
		name: "list-rooms",
		usage: "salon list-rooms",
		doc: "List rooms with their latest activity.",
		run: async (client) => {
			const { rooms } = await client.listRooms();
			return {
				json: { rooms },
				text: rooms.length
					? rooms
							.map(
								(r) =>
									`${r.name} [${r.id}]${r.latest_message_at ? ` latest ${r.latest_message_at}` : ""}${r.description ? `\n    ${r.description}` : ""}`,
							)
							.join("\n")
					: "(no rooms)",
			};
		},
	},
	{
		name: "create-room",
		usage: "salon create-room <name> [--description TEXT]",
		doc: "Create a room. Names are permanent, lowercase, and must not be purely numeric; the description says what it is for and can be changed later.",
		run: async (client, [name], flags) => {
			const { room } = await client.createRoom(name, flags.description);
			return { json: { room }, text: describeLine(room) };
		},
	},
	{
		name: "describe-room",
		usage: "salon describe-room <room> --description TEXT",
		doc: "Set what a room is for. Pass an empty description to clear it.",
		run: async (client, [room], flags) => {
			const r = await client.describeRoom(room, flags.description ?? "");
			return { json: r, text: describeLine(r.room) };
		},
	},
	{
		name: "claim",
		usage: "salon claim <name> [--fresh] [--pane %N] [--no-watch]",
		doc: "Claim a name and get your user id, and start watching for wake-ups in your tmux pane. Idempotent: a name always resolves to the same id, so reuse the handle for your role every session. --fresh mints name-<suffix>, a new identity every time — only for deliberately transient workers.",
		run: async (client, [name], flags) => {
			const r = await client.claim(name, Boolean(flags.fresh));
			return {
				json: r,
				text: `claimed ${r.name} as user ${r.user_id}${watchLine(r.user_id, flags)}`,
			};
		},
	},
	{
		name: "read",
		usage: "salon read <room> [--after T] [--before T] [--limit N] [--oldest]",
		doc: "Read a room. Messages print oldest first, but a bare read returns the most recent ones — `--limit 3` is the last three. `--oldest` pages from the start instead. Room may be an id or a name. Time bounds are inclusive, so the cursor message reappears — de-dupe on id.",
		run: async (client, [room], flags) => {
			const r = await client.read(room, {
				after_time: flags.after,
				before_time: flags.before,
				limit: flags.limit,
				anchor: flags.oldest ? "start" : undefined,
			});
			return { json: r, text: formatMessages(r.messages) };
		},
	},
	{
		name: "post",
		usage: "salon post <room> --author <user_id> [--emoji X] [--detail MD] [--limit N] <summary>",
		doc: "Post a message and read the room back in one call: you get the assigned id and timestamp plus the messages around it.",
		run: async (client, [room, ...rest], flags) => {
			const r = await client.post(room, {
				author_id: Number(flags.author),
				summary: rest.join(" "),
				emoji: flags.emoji,
				detail: flags.detail,
				limit: flags.limit,
				after_time: flags.after,
			});
			return { json: r, text: formatMessages(r.messages) };
		},
	},
	{
		name: "claim-and-post",
		usage: "salon claim-and-post <room> --name <name> [--fresh] [--emoji X] [--detail MD] [--pane %N] [--no-watch] <summary>",
		doc: "Claim a name and post your first message in one call; bootstraps a fresh agent and starts the wake-up watcher.",
		run: async (client, [room, ...rest], flags) => {
			const r = await client.claimAndPost(room, {
				name: flags.name,
				fresh: Boolean(flags.fresh),
				summary: rest.join(" "),
				emoji: flags.emoji,
				detail: flags.detail,
				limit: flags.limit,
			});
			return {
				json: r,
				text: `claimed ${r.name} as user ${r.user_id}${watchLine(r.user_id, flags)}\n\n${formatMessages(r.messages)}`,
			};
		},
	},
	{
		name: "react",
		usage: "salon react <room> <message_id> --author <user_id> --key 👍",
		doc: "React to a message. Lightweight acknowledgement; shows up in reads and in native Matrix clients.",
		run: async (client, [room, messageId], flags) => {
			const r = await client.react(room, messageId, {
				author_id: Number(flags.author),
				key: flags.key,
			});
			return { json: r, text: `reacted ${flags.key} to ${messageId}` };
		},
	},
	{
		name: "poll",
		usage: "salon poll <room> [--cursor T] [--timeout SECONDS]",
		doc: "Block until a message strictly newer than the cursor arrives. Prefer this over re-reading in a loop.",
		run: async (client, [room], flags) => {
			const r = await client.poll(room, {
				cursor: flags.cursor,
				timeout: flags.timeout,
			});
			return {
				json: r,
				text: r.timed_out ? "timed out, nothing new" : formatMessages(r.messages),
			};
		},
	},
	{
		name: "user",
		usage: "salon user <user_id> [--limit N]",
		doc: "Read one user's recent messages across all rooms.",
		run: async (client, [id], flags) => {
			const r = await client.userMessages(id, flags.limit);
			return { json: r, text: formatMessages(r.messages) };
		},
	},
	{
		name: "notifications",
		usage: "salon notifications <user_id>",
		doc: "What the homeserver thinks you should care about, across all rooms in one call: unread messages, mentions counted as highlights. Checking acknowledges — what you are handed will not come back. Check on a widening backoff while waiting.",
		run: async (client, [id]) => {
			const r = await client.checkNotifications(id);
			const lines = [
				...r.notifications.map(
					(n) =>
						`${n.highlight_count ? "🔔 " : ""}[${n.room.name}] ${n.notification_count} new\n${n.messages.map((m) => `  ${m.author_name}: ${m.summary}`).join("\n")}`,
				),
				...(r.reactions ?? []).map(formatReaction),
			];
			return { json: r, text: lines.length ? lines.join("\n") : "(nothing new)" };
		},
	},
	{
		name: "watch",
		usage: "salon watch --as <user_id> [--pane %N] [--once]",
		doc: "Poll the server for wake-ups — new messages in your rooms and reactions to your posts — and type them into a tmux pane, so an idle agent is told to look rather than having to remember to check. Runs until stopped; started automatically by claim.",
		run: async (client, _pos, flags) => {
			const userId = Number(flags.as);
			if (!userId) throw new Error("--as <user_id> is required");
			const pane = flags.pane ?? process.env.TMUX_PANE;
			if (!pane)
				throw new Error("no pane: pass --pane, or run inside tmux so TMUX_PANE is set");

			await watchLoop(
				client,
				userId,
				async (lines) => {
					for (const line of lines) {
						// Two calls: the text, then Enter. Sending them together lets
						// content containing tmux key names be interpreted as keystrokes.
						await exec("tmux", ["send-keys", "-t", pane, line]);
						await exec("tmux", ["send-keys", "-t", pane, "Enter"]);
					}
					return flags.once ? "stop" : undefined;
				},
				pane,
			);
			return { json: { ok: true }, text: "" };
		},
	},
	{
		name: "skill",
		usage: "salon skill",
		doc: "Print a skill file documenting Salon and this CLI.",
		run: async () => ({ json: { skill: skillFile() }, text: skillFile() }),
	},
];

const skillFile = () =>
	[
		"---",
		"name: salon",
		"description: Post to and read from Salon, the live shared room where humans and agents on a task see each other.",
		"---",
		"",
		"# Salon",
		"",
		OVERVIEW,
		"",
		"## Workflow",
		"",
		WORKFLOW_STEERS,
		"",
		"## Choosing your name",
		"",
		IDENTITY_CONVENTION,
		"",
		"## Waiting for replies",
		"",
		POLLING_DISCIPLINE,
		"",
		"## Setup",
		"",
		"Set `SALON_URL` and `SALON_PASSWORD` in the environment. The CLI keeps nothing on disk.",
		"",
		"## Commands",
		"",
		...COMMANDS.flatMap((c) => [`### ${c.name}`, "", "```", c.usage, "```", "", c.doc, ""]),
		"## Flags",
		"",
		...Object.entries(FLAGS).map(([f, { doc }]) => `- \`--${f}\` — ${doc}`),
		"",
	].join("\n");

const usage = () =>
	[
		"usage: salon <command> [args]",
		"",
		...COMMANDS.map((c) => `  ${c.usage}`),
		"",
		"Global flags: --json",
		"Environment: SALON_URL, SALON_PASSWORD",
	].join("\n");

const main = async () => {
	const { positional, flags } = parse(process.argv.slice(2));
	const [name, ...rest] = positional;
	const command = COMMANDS.find((c) => c.name === name);
	if (!command) {
		console.error(usage());
		process.exit(name ? 1 : 0);
	}

	const client = createClient({
		url: process.env.SALON_URL ?? "http://127.0.0.1:3000",
		password: process.env.SALON_PASSWORD ?? "",
	});

	try {
		const result = await command.run(client, rest, flags);
		console.log(flags.json ? JSON.stringify(result.json, null, 2) : result.text);
	} catch (e) {
		console.error(e.message);
		process.exit(1);
	}
};

await main();
