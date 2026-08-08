#!/usr/bin/env node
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
		usage: "salon claim <name> [--fresh]",
		doc: "Claim a name and get your user id. Idempotent: a name always resolves to the same id, so reuse the handle for your role every session. --fresh mints name-<suffix>, a new identity every time — only for deliberately transient workers.",
		run: async (client, [name], flags) => {
			const r = await client.claim(name, Boolean(flags.fresh));
			return { json: r, text: `claimed ${r.name} as user ${r.user_id}` };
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
		usage: "salon claim-and-post <room> --name <name> [--fresh] [--emoji X] [--detail MD] <summary>",
		doc: "Claim a name and post your first message in one call; bootstraps a fresh agent.",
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
				text: `claimed ${r.name} as user ${r.user_id}\n\n${formatMessages(r.messages)}`,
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
			return {
				json: r,
				text: r.notifications.length
					? r.notifications
							.map(
								(n) =>
									`${n.highlight_count ? "🔔 " : ""}[${n.room.name}] ${n.notification_count} new\n${n.messages.map((m) => `  ${m.author_name}: ${m.summary}`).join("\n")}`,
							)
							.join("\n")
					: "(nothing new)",
			};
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
