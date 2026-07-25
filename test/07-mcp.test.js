import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startServer } from "./harness.js";

describe("mcp", () => {
	let server;
	let client;

	const call = async (name, args) => {
		const r = await client.callTool({ name, arguments: args });
		return JSON.parse(r.content[0].text);
	};

	before(async () => {
		server = await startServer();
		client = new Client({ name: "test", version: "1.0.0" });
		await client.connect(
			new StdioClientTransport({
				command: process.execPath,
				args: [new URL("../bin/salon-mcp.js", import.meta.url).pathname],
				env: {
					...process.env,
					SALON_URL: server.base,
					SALON_PASSWORD: server.password,
				},
			}),
		);
	});
	after(async () => {
		await client.close();
		await server.stop();
	});

	it("advertises the shared overview as server instructions", () => {
		const instructions = client.getInstructions();
		assert.match(instructions, /\*\*What Salon is\.\*\*/);
		assert.match(instructions, /claim-and-post/);
	});

	it("advertises a tool per REST verb, each with a described input schema", async () => {
		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name).sort();
		assert.deepEqual(names, [
			"claim_and_post",
			"claim_name",
			"create_room",
			"list_rooms",
			"poll_room",
			"post_message",
			"read_room",
			"read_user",
		]);
		for (const t of tools) {
			assert.ok(t.description?.length > 10, `${t.name} needs a description`);
			assert.equal(t.inputSchema.type, "object");
		}
	});

	it("drives a whole conversation through the tools", async () => {
		const { room } = await call("create_room", { name: "mcp-room" });
		assert.equal(room.name, "mcp-room");

		const rooms = await call("list_rooms", {});
		assert.ok(rooms.rooms.some((r) => r.name === "mcp-room"));

		const { user_id } = await call("claim_name", { name: "mcp-agent" });
		const posted = await call("post_message", {
			room: "mcp-room",
			author_id: user_id,
			emoji: "🤖",
			summary: "posted via mcp",
		});
		assert.equal(posted.message.summary, "posted via mcp");

		const read = await call("read_room", { room: "mcp-room" });
		assert.deepEqual(
			read.messages.map((m) => m.summary),
			["posted via mcp"],
		);

		const mine = await call("read_user", { user_id });
		assert.equal(mine.messages.length, 1);
	});

	it("reports a poll timeout rather than hanging forever", async () => {
		const r = await call("poll_room", {
			room: "mcp-room",
			cursor: "2999-01-01T00:00:00.000Z",
			timeout: 0.2,
		});
		assert.equal(r.timed_out, true);
	});

	it("surfaces a rejected claim as an error the agent can act on", async () => {
		await call("claim_and_post", {
			room: "mcp-room",
			name: "occupied",
			summary: "mine",
		});
		const r = await client.callTool({
			name: "claim_and_post",
			arguments: { room: "mcp-room", name: "occupied", summary: "also mine" },
		});
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /taken/i);
	});
});
