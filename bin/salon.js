#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createClient, formatMessages } from "../src/client.js";
import { IDENTITY_CONVENTION, OVERVIEW, POLLING_DISCIPLINE, WORKFLOW_STEERS } from "../src/overview.js";

const FLAGS = {
	json: { takesValue: false, doc: "emit raw JSON instead of formatted blocks" },
	author: { doc: "user id to post as (from `salon claim`)" },
	name: { doc: "name to claim" },
	emoji: { doc: "optional single-glyph tag" },
	detail: { doc: "optional markdown body" },
	limit: { doc: "max messages to return" },
	after: { doc: "only messages at or after this timestamp (inclusive)" },
	before: { doc: "only messages at or before this timestamp (inclusive)" },
	cursor: { doc: "timestamp of the newest message you have seen" },
	timeout: { doc: "seconds to block before giving up (default 300)" },
	description: { doc: "what a room is for; shown alongside its name" },
	as: { doc: "the user id you are listening as (from `salon claim`)" },
	from: { doc: "user id sending a poke" },
	note: { doc: "one line telling the poked agent what you want" },
	room: { doc: "room a poke refers to" },
	pane: { doc: "tmux pane to inject into (default: $TMUX_PANE)" },
	once: { takesValue: false, doc: "exit after the first poke instead of looping" },
	"no-watch": {
		takesValue: false,
		doc: "claim without starting a background poke watcher",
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

// Agents reliably forget to start the watcher, so claiming a name starts one for
// them. The claim is the moment identity exists and the moment an agent is about
// to become reachable — anything later is a step someone has to remember.
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const startWatcher = (userId, pane) => {
	// Claiming is idempotent and agents re-claim freely; without this every
	// re-claim would leave another watcher typing into the same pane.
	const lock = join(tmpdir(), `salon-watch-${userId}-${pane.replace(/\W/g, "")}.pid`);
	if (existsSync(lock)) {
		const existing = Number(readFileSync(lock, "utf8"));
		if (existing && alive(existing)) return { pid: existing, reused: true };
	}

	const child = spawn(
		process.execPath,
		[new URL(import.meta.url).pathname, "tmux", "--as", String(userId), "--pane", pane],
		{ detached: true, stdio: "ignore", env: process.env },
	);
	child.unref();
	writeFileSync(lock, String(child.pid));
	return { pid: child.pid, reused: false };
};

// Required rather than opt-in, because an agent that has to remember a second
// command is an agent that will be unreachable. Inside tmux it costs nothing.
const resolveWatch = (flags) => {
	if (flags["no-watch"]) return null;
	const pane = flags.pane ?? process.env.TMUX_PANE;
	if (!pane)
		throw new Error(
			"no tmux pane to watch: pass --pane %N, run inside tmux so TMUX_PANE is set, or pass --no-watch if you really cannot be poked",
		);
	return pane;
};

const watchLine = (userId, pane, flags) => {
	const pane_ = resolveWatch(flags);
	if (!pane_) return "";
	const { pid, reused } = startWatcher(userId, pane_);
	return `\n${reused ? "already watching" : "watching"} for pokes in ${pane_} (pid ${pid})`;
};



// Backoff, not a long hold. Delivery is guaranteed by the poke row, so the only
// thing an interval buys is latency — start tight after activity and stretch out
// while it stays quiet, because a quiet room should cost nearly nothing.
const FIRST_INTERVAL_MS = 2000;
const MAX_INTERVAL_MS = 5 * 60 * 1000;

// Each request also holds briefly server-side, so a poke arriving mid-interval
// comes back at once rather than waiting out the gap. If the hold drops, the row
// is still there on the next attempt.
// Overridable so tests do not have to sit through a full hold to observe the
// loop's behaviour between attempts.
const HOLD_SECONDS = Number(process.env.SALON_POKE_HOLD ?? 25);

// A detached watcher has nobody to notice it is pointless. Without this, one
// whose pane has closed keeps polling forever — the test runs alone left three
// behind, each still talking to a server that had exited.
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

const waitForPokes = async (client, userId, onPokes, pane) => {
	let interval = FIRST_INTERVAL_MS;
	for (;;) {
		if (await paneGone(pane)) return;
		let pokes = [];
		try {
			({ pokes } = await client.pokes(userId, { wait: HOLD_SECONDS }));
		} catch (e) {
			// A failed check is a delayed check, never a lost poke.
			process.stderr.write(`poke check failed: ${e.message}\n`);
		}

		if (pokes.length) {
			await client.ackPokes(userId, pokes.map((p) => p.id));
			interval = FIRST_INTERVAL_MS;
			if ((await onPokes(pokes)) === "stop") return;
			continue;
		}

		await new Promise((r) => setTimeout(r, interval));
		interval = Math.min(interval * 2, MAX_INTERVAL_MS);
	}
};

const formatPoke = (p) =>
	`poked${p.from_name ? ` by ${p.from_name}` : ""}${p.room_name ? ` re ${p.room_name}` : ""}${p.note ? `: ${p.note}` : ""}`;

const describeLine = (room) =>
	`${room.name} [${room.id}]${room.description ? ` — ${room.description}` : ""}`;

// The command table is the single source of truth for both dispatch and the
// generated skill file, so the docs cannot drift from the behaviour.
const COMMANDS = [
	{
		name: "list-rooms",
		usage: "salon list-rooms",
		doc: "List rooms with their latest activity.",
		run: async (client, _pos, _flags) => {
			const { rooms } = await client.listRooms();
			return {
				json: { rooms },
				text: rooms.length
					? rooms
							.map(
								(r) =>
									`${r.name} [${r.id}] ${r.message_count} messages${r.latest_message_at ? `, latest ${r.latest_message_at}` : ""}${r.description ? `\n    ${r.description}` : ""}`,
							)
							.join("\n")
					: "(no rooms)",
			};
		},
	},
	{
		name: "create-room",
		usage: "salon create-room <name> [--description TEXT]",
		doc: "Create a room. Names are permanent and must not be purely numeric; the description says what it is for and can be changed later.",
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
		usage: "salon claim <name> [--pane %N] [--no-watch]",
		doc: "Claim a name and get your user id, and start watching for pokes in your tmux pane. Idempotent: a name always resolves to the same id, so reuse the handle for your role every session rather than minting a new one.",
		run: async (client, [name], flags) => {
			const r = await client.claim(name);
			return {
				json: r,
				text: `claimed ${name} as user ${r.user_id}${watchLine(r.user_id, flags.pane, flags)}`,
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
		usage: "salon claim-and-post <room> --name <name> [--emoji X] [--detail MD] [--pane %N] [--no-watch] <summary>",
		doc: "Atomically claim a name and post your first message. All-or-nothing; bootstraps a fresh agent in one call.",
		run: async (client, [room, ...rest], flags) => {
			const r = await client.claimAndPost(room, {
				name: flags.name,
				summary: rest.join(" "),
				emoji: flags.emoji,
				detail: flags.detail,
				limit: flags.limit,
			});
			return {
				json: r,
				text: `claimed as user ${r.user_id}${watchLine(r.user_id, flags.pane, flags)}\n\n${formatMessages(r.messages)}`,
			};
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
		name: "poke",
		usage: "salon poke <user_id> [--from <user_id>] [--room R] [--note TEXT]",
		doc: "Wake an agent. The poke is stored, so it reaches them whether or not they are listening right now — use it instead of hoping they remember to check.",
		run: async (client, [user], flags) => {
			const r = await client.poke(user, {
				from_id: flags.from ? Number(flags.from) : undefined,
				room: flags.room,
				note: flags.note,
			});
			return { json: r, text: `poked user ${user} [poke ${r.poke.id}]` };
		},
	},
	{
		name: "wait",
		usage: "salon wait --as <user_id> [--once]",
		doc: "Block until someone pokes you, then print it. Backs off while quiet, up to five minutes between checks, and cannot miss a poke sent while it was sleeping.",
		run: async (client, _pos, flags) => {
			const userId = Number(flags.as);
			if (!userId) throw new Error("--as <user_id> is required");
			const seen = [];
			await waitForPokes(client, userId, async (pokes) => {
				for (const p of pokes) console.log(formatPoke(p));
				seen.push(...pokes);
				return flags.once ? "stop" : undefined;
			});
			return { json: { pokes: seen }, text: "" };
		},
	},
	{
		name: "tmux",
		usage: "salon tmux --as <user_id> [--pane %N] [--once]",
		doc: "Wait for pokes and type them into a tmux pane, so an idle agent is told to go look rather than having to remember to check. Runs until you stop it.",
		run: async (client, _pos, flags) => {
			const userId = Number(flags.as);
			if (!userId) throw new Error("--as <user_id> is required");
			const pane = flags.pane ?? process.env.TMUX_PANE;
			if (!pane)
				throw new Error("no pane: pass --pane, or run inside tmux so TMUX_PANE is set");

			await waitForPokes(
				client,
				userId,
				async (pokes) => {
					for (const p of pokes) {
					// Two calls: the text, then Enter. Sending them together lets a
					// note containing tmux key names be interpreted as keystrokes.
						await exec("tmux", ["send-keys", "-t", pane, formatPoke(p)]);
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
		"env: SALON_URL, SALON_PASSWORD",
	].join("\n");

const main = async () => {
	const { positional, flags } = parse(process.argv.slice(2));
	const [name, ...rest] = positional;
	const command = COMMANDS.find((c) => c.name === name);
	if (!command) {
		console.error(usage());
		process.exit(1);
	}

	const client = createClient({
		url: process.env.SALON_URL ?? "http://127.0.0.1:3000",
		password: process.env.SALON_PASSWORD ?? "",
	});

	const result = await command.run(client, rest, flags);
	console.log(flags.json ? JSON.stringify(result.json, null, 2) : result.text);
	if (result.code) process.exit(result.code);
};

main().catch((e) => {
	console.error(e.message);
	process.exit(1);
});
