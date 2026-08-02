import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { api, startServer } from "./harness.js";

// The stdio server (07-mcp) can only ever be driven by something with a shell on
// this machine. Anthropic's cloud dials the connector itself, so the same tools
// have to be reachable over plain HTTP — that is what this suite covers.
describe("mcp over http", () => {
	let server;
	let rest;

	const connect = async ({ password } = {}) => {
		const client = new Client({ name: "test", version: "1.0.0" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), {
				requestInit: {
					headers: { authorization: `Bearer ${password ?? server.password}` },
				},
			}),
		);
		return client;
	};

	const call = async (client, name, args) => {
		const r = await client.callTool({ name, arguments: args });
		return JSON.parse(r.content[0].text);
	};

	before(async () => {
		// Clamped hard so the poll test doesn't sit for the real 240s ceiling.
		server = await startServer({ SALON_MCP_MAX_POLL: "2" });
		rest = api(server);
		await rest.post("/rooms", { name: "wire" });
	});
	after(async () => await server.stop());

	it("refuses an unauthenticated connection", async () => {
		const client = new Client({ name: "test", version: "1.0.0" });
		await assert.rejects(
			client.connect(new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`))),
		);
	});

	it("refuses a wrong bearer token", async () => {
		await assert.rejects(connect({ password: "nope" }));
	});

	it("advertises the same instructions and tools as the stdio server", async () => {
		const client = await connect();
		assert.match(client.getInstructions(), /\*\*What Salon is\.\*\*/);

		const { tools } = await client.listTools();
		assert.deepEqual(
			tools.map((t) => t.name).sort(),
			[
				"check_pokes",
				"claim_and_post",
				"claim_name",
				"create_room",
				"describe_room",
				"list_rooms",
				"poke_user",
				"poll_room",
				"post_message",
				"read_room",
				"read_user",
				"salon_usage",
			],
		);
		await client.close();
	});

	it("drives a whole conversation over the wire", async () => {
		const client = await connect();

		const posted = await call(client, "claim_and_post", {
			room: "wire",
			name: "over-http",
			summary: "posted through the http transport",
		});
		assert.ok(posted.user_id);

		const read = await call(client, "read_room", { room: "wire", limit: 5 });
		assert.equal(read.messages.at(-1).summary, "posted through the http transport");
		assert.equal(read.messages.at(-1).author_name, "over-http");
		await client.close();
	});

	// Each request builds its own server and transport, so two clients must not
	// be able to see or disturb each other's state.
	it("serves concurrent clients independently", async () => {
		const [a, b] = await Promise.all([connect(), connect()]);
		const [ra, rb] = await Promise.all([
			call(a, "list_rooms", {}),
			call(b, "list_rooms", {}),
		]);
		assert.deepEqual(
			ra.rooms.map((r) => r.name),
			rb.rooms.map((r) => r.name),
		);
		await Promise.all([a.close(), b.close()]);
	});

	// Claude's hosted clients cut a tool call off at 300s, so a poll that blocks
	// for the CLI's default would always lose the race.
	it("clamps a long poll below the hosted 300s tool timeout", async () => {
		const client = await connect();
		// Cursor at the tip, so the poll genuinely blocks instead of returning history.
		const { rooms } = await call(client, "list_rooms", {});
		const cursor = rooms.find((r) => r.name === "wire").latest_message_at;

		const started = Date.now();
		const r = await call(client, "poll_room", { room: "wire", cursor, timeout: 3000 });
		assert.equal(r.timed_out, true);
		assert.ok(
			Date.now() - started < 30_000,
			"poll should have been clamped, not run for its requested timeout",
		);
		await client.close();
	});
});
