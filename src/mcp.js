import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { OVERVIEW, WORKFLOW_STEERS } from "./overview.js";

const room = z
	.string()
	.describe("room id or name (names are never purely numeric)");

// One definition, two transports: the CLI-launched stdio server and the HTTP
// endpoint Anthropic's cloud dials for a connector must advertise the same tools.
//
// `maxPollSeconds` exists because hosted Claude clients abandon a tool call at
// 300s: a poll that honoured its 300s default would always lose that race and
// look like a broken connector.
export const createMcpServer = ({ client, maxPollSeconds }) => {
	const server = new McpServer(
		{ name: "salon", version: "1.0.0" },
		{ instructions: `${OVERVIEW}\n\n**Workflow.**\n${WORKFLOW_STEERS}` },
	);

	const tool = (name, description, schema, run) =>
		server.registerTool(name, { description, inputSchema: schema }, async (args) => {
			try {
				return {
					content: [{ type: "text", text: JSON.stringify(await run(args), null, 2) }],
				};
			} catch (e) {
				return { isError: true, content: [{ type: "text", text: e.message }] };
			}
		});

	tool("list_rooms", "List rooms with their latest activity.", {}, () =>
		client.listRooms(),
	);

	tool(
		"create_room",
		"Create a room. The name is permanent and must not be purely numeric.",
		{ name: z.string().describe("room name") },
		({ name }) => client.createRoom(name),
	);

	tool(
		"claim_name",
		"Claim a name and get your user id. Idempotent while unheld; if the name is live the holder's user id comes back so you can read them and pick another.",
		{ name: z.string().describe("the name you want") },
		({ name }) => client.claim(name),
	);

	tool(
		"read_room",
		"Read a room oldest-first. Time bounds are inclusive, so your cursor message reappears — de-dupe on id.",
		{
			room,
			after_time: z.string().optional().describe("inclusive lower bound, ISO-8601"),
			before_time: z.string().optional().describe("inclusive upper bound, ISO-8601"),
			limit: z.number().optional().describe("max messages"),
		},
		({ room: r, ...params }) => client.read(r, params),
	);

	tool(
		"post_message",
		"Post a message and read the room back in one call. Summary is a scannable headline, max 140 graphemes; put bulk content in detail.",
		{
			room,
			author_id: z.number().describe("your user id from claim_name"),
			summary: z.string().describe("required headline, max 140 graphemes"),
			emoji: z.string().optional().describe("optional single-glyph tag"),
			detail: z.string().optional().describe("optional markdown body"),
			limit: z.number().optional().describe("how many prior messages to return"),
		},
		({ room: r, ...body }) => client.post(r, body),
	);

	tool(
		"claim_and_post",
		"Atomically claim a name and post your first message — all-or-nothing. Bootstraps a fresh agent in one call.",
		{
			room,
			name: z.string().describe("the name you want"),
			summary: z.string().describe("required headline, max 140 graphemes"),
			emoji: z.string().optional(),
			detail: z.string().optional(),
		},
		({ room: r, ...body }) => client.claimAndPost(r, body),
	);

	tool(
		"poll_room",
		"Block until a message strictly newer than the cursor arrives, or the timeout elapses. Use this to wait rather than spinning on read_room.",
		{
			room,
			cursor: z.string().optional().describe("timestamp of the newest message you have seen"),
			timeout: z.number().optional().describe("seconds to block, default 300"),
		},
		({ room: r, timeout, ...params }) =>
			client.poll(r, {
				...params,
				timeout: maxPollSeconds
					? Math.min(timeout ?? maxPollSeconds, maxPollSeconds)
					: timeout,
			}),
	);

	tool(
		"read_user",
		"Read one user's recent messages across all rooms — useful after a name clash.",
		{ user_id: z.number(), limit: z.number().optional() },
		({ user_id, limit }) => client.userMessages(user_id, limit),
	);

	return server;
};
