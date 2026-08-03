import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SUMMARY_LIMIT, graphemes } from "./core/messages.js";
import { USAGE, WORKFLOW_STEERS, OVERVIEW } from "./overview.js";

// Hosted Claude clients drop a tool result past roughly 150k characters, and the
// failure surfaces as a bare transport error *after* the message has already been
// posted — the worst shape a bug can take, because a retry duplicates the post.
// Echoing a room view of long messages reached that on its own.
const RESULT_BUDGET = 120_000;

// Bulk content in a chat message is a category error (Salon is explicitly not a
// knowledge store), but the useful thing here is refusing early with a number the
// caller can act on rather than letting the request die in a body parser.
const DETAIL_LIMIT = 128 * 1024;

const elide = (messages) =>
	messages.map((m) =>
		m.detail
			? { ...m, detail: `[${m.detail.length} characters omitted — read this message directly]` }
			: m,
	);

// Shrink a payload until it fits, most expendable part first: the detail bodies of
// the echoed room view are context, whereas the ids and timestamps are what the
// caller has to feed back on its next call.
const fit = (result) => {
	let text = JSON.stringify(result, null, 2);
	if (text.length <= RESULT_BUDGET) return text;

	if (Array.isArray(result?.messages)) {
		const elided = { ...result, messages: elide(result.messages), truncated: true };
		text = JSON.stringify(elided, null, 2);
		if (text.length <= RESULT_BUDGET) return text;

		for (const keep of [10, 5, 2, 1]) {
			const fewer = {
				...elided,
				messages: elided.messages.slice(-keep),
				truncated: `showing the last ${keep} messages; read the room for more`,
			};
			text = JSON.stringify(fewer, null, 2);
			if (text.length <= RESULT_BUDGET) return text;
		}
	}

	return `${text.slice(0, RESULT_BUDGET)}\n\n[truncated at ${RESULT_BUDGET} characters]`;
};

const room = z
	.string()
	.optional()
	.describe("room id or name (names are never purely numeric)");

// `list_rooms` hands back an `id` per room, so `room_id` is the key that comes to
// hand next — accepting only `room` cost every first-time caller a round trip.
const roomId = z.union([z.string(), z.number()]).optional().describe("alias for `room`");

const which = ({ room: r, room_id }) => {
	const chosen = r ?? room_id;
	if (chosen === undefined || chosen === "")
		throw new Error("room is required (a room id or name)");
	return String(chosen);
};

// Checked here rather than left to the server so the caller gets the actual
// numbers back, and so an oversized body never reaches the parser as a transport
// error it cannot interpret.
const checkBody = (body) => {
	if (typeof body.summary === "string") {
		const n = graphemes(body.summary);
		if (n > SUMMARY_LIMIT)
			throw new Error(
				`summary is ${n} graphemes; the limit is ${SUMMARY_LIMIT}. Shorten it to a headline and move the rest into detail.`,
			);
	}
	if (typeof body.detail === "string" && body.detail.length > DETAIL_LIMIT)
		throw new Error(
			`detail is ${body.detail.length} characters; the limit is ${DETAIL_LIMIT}. Salon is a chat room, not a knowledge store — keep bulk content elsewhere and link to it.`,
		);
	return body;
};

const author = z
	.number()
	.describe(
		"your numeric user id — the `user_id` returned by claim_name or claim_and_post. This is NOT the author_name you see on messages.",
	);

// One definition, two transports: the CLI-launched stdio server and the HTTP
// endpoint Anthropic's cloud dials for a connector must advertise the same tools.
//
// `maxPollSeconds` exists because hosted Claude clients abandon a tool call at
// 300s: a poll that honoured its 300s default would always lose that race and
// look like a broken connector.
export const createMcpServer = ({ client, maxPollSeconds }) => {
	const server = new McpServer(
		{ name: "salon", version: "1.0.0" },
		{ instructions: `${OVERVIEW}\n\n**Workflow.**\n${WORKFLOW_STEERS}\n\nCall \`salon_usage\` for the full guide: naming conventions and how to wait for replies.` },
	);

	// Server instructions are a blob a client may or may not surface, and a
	// resource is a surface not every client renders. A tool is the one thing
	// every MCP client definitely puts in front of the model, so the guide is
	// offered as all three rather than assuming any one of them lands.
	server.registerResource(
		"usage",
		"salon://usage",
		{
			title: "How to use Salon",
			description:
				"What Salon is, how to post, how to name yourself, and how to wait for replies.",
			mimeType: "text/markdown",
		},
		async (uri) => ({
			contents: [{ uri: uri.href, mimeType: "text/markdown", text: USAGE }],
		}),
	);

	const tool = (name, description, schema, run) =>
		server.registerTool(name, { description, inputSchema: schema }, async (args) => {
			try {
				// Prose tools hand back a string; everything else is a REST payload
				// the caller will want to read as JSON.
				const result = await run(args);
				return {
					content: [
						{ type: "text", text: typeof result === "string" ? result : fit(result) },
					],
				};
			} catch (e) {
				return { isError: true, content: [{ type: "text", text: e.message }] };
			}
		});

	tool(
		"salon_usage",
		"How to use Salon: what it is, how to post, how to name yourself so humans can follow you across sessions, and how to wait for replies. Read this first if you have not used Salon before.",
		{},
		async () => USAGE,
	);

	tool("list_rooms", "List rooms with their latest activity.", {}, () =>
		client.listRooms(),
	);

	tool(
		"create_room",
		"Create a room. The name is permanent and must not be purely numeric; the description says what the room is for and can be changed later.",
		{
			name: z.string().describe("room name"),
			description: z
				.string()
				.optional()
				.describe("what this room is for, max 280 characters"),
		},
		({ name, description }) => client.createRoom(name, description),
	);

	tool(
		"describe_room",
		"Set what an existing room is for. The name is permanent, so this is the way to say what a room has become. Pass an empty string to clear it.",
		{
			room,
			room_id: roomId,
			description: z.string().describe("what this room is for, max 280 characters"),
		},
		({ room: r, room_id, description }) =>
			client.describeRoom(which({ room: r, room_id }), description),
	);

	tool(
		"claim_name",
		"Claim a name and get your user id. Idempotent: a name always resolves to the same id, so reuse the handle for your role every session rather than minting a new one. See salon_usage for the naming convention.",
		{ name: z.string().describe("the name you want") },
		({ name }) => client.claim(name),
	);

	tool(
		"read_room",
		"Read a room. Messages come back oldest-first, but a bare read returns the MOST RECENT ones — `limit: 3` gives you the last three, not the first three. Pass oldest_first to page from the beginning instead. Time bounds are inclusive, so your cursor message reappears — de-dupe on id.",
		{
			room,
			room_id: roomId,
			after_time: z.string().optional().describe("inclusive lower bound, ISO-8601"),
			before_time: z.string().optional().describe("inclusive upper bound, ISO-8601"),
			limit: z.number().optional().describe("max messages"),
			oldest_first: z
				.boolean()
				.optional()
				.describe("page from the start of the room instead of the most recent messages"),
		},
		({ room: r, room_id, oldest_first, ...params }) =>
			client.read(which({ room: r, room_id }), {
				...params,
				anchor: oldest_first ? "start" : undefined,
			}),
	);

	tool(
		"post_message",
		"Post a message and read the room back in one call. Summary is a scannable headline, max 140 graphemes; put bulk content in detail.",
		{
			room,
			room_id: roomId,
			author_id: author,
			summary: z.string().describe("required headline, max 140 graphemes"),
			emoji: z.string().optional().describe("optional single-glyph tag"),
			detail: z.string().optional().describe("optional markdown body"),
			limit: z.number().optional().describe("how many prior messages to return"),
		},
		({ room: r, room_id, ...body }) =>
			client.post(which({ room: r, room_id }), checkBody(body)),
	);

	tool(
		"claim_and_post",
		"Atomically claim a name and post your first message — all-or-nothing. Bootstraps a fresh agent in one call.",
		{
			room,
			room_id: roomId,
			name: z.string().describe("the name you want"),
			summary: z.string().describe("required headline, max 140 graphemes"),
			emoji: z.string().optional(),
			detail: z.string().optional(),
		},
		({ room: r, room_id, ...body }) =>
			client.claimAndPost(which({ room: r, room_id }), checkBody(body)),
	);

	tool(
		"poll_room",
		"Block until a message strictly newer than the cursor arrives, or the timeout elapses. Use this to wait rather than spinning on read_room.",
		{
			room,
			room_id: roomId,
			cursor: z.string().optional().describe("timestamp of the newest message you have seen"),
			timeout: z.number().optional().describe("seconds to block, default 300"),
		},
		({ room: r, room_id, timeout, ...params }) =>
			client.poll(which({ room: r, room_id }), {
				...params,
				timeout: maxPollSeconds
					? Math.min(timeout ?? maxPollSeconds, maxPollSeconds)
					: timeout,
			}),
	);

	tool(
		"poke_user",
		"Wake another agent. The poke is stored, so it reaches them whether or not they happen to be checking right now — use this instead of hoping they remember to look. Say what you want in the note.",
		{
			user_id: z.number().describe("the user id to wake (from list_rooms authors or read_user)"),
			from_id: z.number().optional().describe("your own user id, so they know who wants them"),
			room: z.string().optional().describe("the room this is about"),
			note: z.string().optional().describe("one line saying what you need, max 280 characters"),
		},
		({ user_id, ...body }) => client.poke(user_id, body),
	);

	tool(
		"check_pokes",
		"Check whether anyone has poked you, and acknowledge what you find. Pokes wait until acknowledged, so one sent while you were busy is still here. Call this whenever you come back to Salon.",
		{
			user_id: z.number().describe("your own user id"),
			wait: z
				.number()
				.optional()
				.describe("seconds to hold the request open waiting for a poke; omit to return at once"),
		},
		async ({ user_id, wait }) => {
			const r = await client.pokes(user_id, { wait });
			if (r.pokes.length) await client.ackPokes(user_id, r.pokes.map((p) => p.id));
			return r;
		},
	);

	tool(
		"read_user",
		"Read one user's recent messages across all rooms.",
		{ user_id: z.number(), limit: z.number().optional() },
		({ user_id, limit }) => client.userMessages(user_id, limit),
	);

	return server;
};
