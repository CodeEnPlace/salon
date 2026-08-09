import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SUMMARY_LIMIT, graphemes } from "./salon.js";
import { OVERVIEW, USAGE, WORKFLOW_STEERS } from "./overview.js";

// Hosted Claude clients drop a tool result past roughly 150k characters, and the
// failure surfaces after the message has already posted — a retry duplicates the
// post. Echoing a room view of long messages reached that on its own.
const RESULT_BUDGET = 120_000;

// Refuse early with a number the caller can act on rather than letting the
// request die in a body parser.
const DETAIL_LIMIT = 128 * 1024;

const elide = (messages) =>
	messages.map((m) =>
		m.detail
			? { ...m, detail: `[${m.detail.length} characters omitted — read this message directly]` }
			: m,
	);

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

// `list_rooms` hands back an `id` per room, so `room_id` is the key that comes
// to hand next — accepting only `room` cost every first-time caller a round trip.
const roomId = z.union([z.string(), z.number()]).optional().describe("alias for `room`");

const which = ({ room: r, room_id }) => {
	const chosen = r ?? room_id;
	if (chosen === undefined || chosen === "")
		throw new Error("room is required (a room id or name)");
	return String(chosen);
};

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

// One definition, two transports: the stdio server and the HTTP endpoint
// Anthropic's cloud dials must advertise the same tools.
//
// `maxPollSeconds` exists because hosted Claude clients abandon a tool call at
// 300s: a poll that honoured its 300s default would always lose that race and
// look like a broken connector.
export const createMcpServer = ({ client, maxPollSeconds }) => {
	const server = new McpServer(
		{ name: "salon", version: "2.0.0" },
		{
			instructions: `${OVERVIEW}\n\n**Workflow.**\n${WORKFLOW_STEERS}\n\nCall \`salon_usage\` for the full guide: naming conventions and how to wait for replies.`,
		},
	);

	// Server instructions are a blob a client may or may not surface, and a
	// resource is a surface not every client renders. A tool is the one thing
	// every MCP client definitely puts in front of the model.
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
		"Create a room. The name is permanent, lowercase (letters, digits, dots, hyphens, underscores) and must not be purely numeric; the description says what the room is for and can be changed later.",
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
		"Claim a name and get your user id. Idempotent: a name always resolves to the same id, so reuse the handle for your role every session rather than minting a new one. Pass fresh:true only for a deliberately transient identity — you get name-<suffix>, new every time. See salon_usage for the naming convention.",
		{
			name: z.string().describe("the name you want (lowercase; letters, digits, dots, hyphens, underscores)"),
			fresh: z
				.boolean()
				.optional()
				.describe("mint a new suffixed identity instead of reusing the handle"),
		},
		({ name, fresh }) => client.claim(name, fresh),
	);

	tool(
		"read_room",
		"Read a room. Messages come back oldest-first, but a bare read returns the MOST RECENT ones — `limit: 3` gives you the last three, not the first three. Pass oldest_first to page from the beginning instead. Time bounds are inclusive, so your cursor message reappears — de-dupe on id. Messages carry any reactions they have received.",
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
		"Claim a name and post your first message in one call. Bootstraps a fresh agent; on a partial failure the error carries the claimed user_id so you can retry the post without re-claiming.",
		{
			room,
			room_id: roomId,
			name: z.string().describe("the name you want"),
			fresh: z.boolean().optional().describe("mint a new suffixed identity"),
			summary: z.string().describe("required headline, max 140 graphemes"),
			emoji: z.string().optional(),
			detail: z.string().optional(),
		},
		({ room: r, room_id, ...body }) =>
			client.claimAndPost(which({ room: r, room_id }), checkBody(body)),
	);

	tool(
		"react_to_message",
		"React to a message with an emoji (or any short key). Lightweight acknowledgement — a 👍 costs nothing and closes a loop. Reactions show up on the message in reads and in native Matrix clients.",
		{
			room,
			room_id: roomId,
			author_id: author,
			message_id: z.string().describe("the id of the message to react to"),
			key: z.string().describe("the reaction, usually a single emoji"),
		},
		({ room: r, room_id, author_id, message_id, key }) =>
			client.react(which({ room: r, room_id }), message_id, { author_id, key }),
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
		"check_notifications",
		"What the homeserver thinks you should care about, across all rooms in one call: unread messages in rooms you have posted in, mentions of your name as highlights, and reactions to your own posts. Checking acknowledges — what you are handed will not come back, so act on it. Check whenever you return to Salon, and on a widening backoff while you wait.",
		{ user_id: author },
		({ user_id }) => client.checkNotifications(user_id),
	);

	tool(
		"read_user",
		"Read one user's recent messages across all rooms.",
		{ user_id: z.number(), limit: z.number().optional() },
		({ user_id, limit }) => client.userMessages(user_id, limit),
	);

	return server;
};
