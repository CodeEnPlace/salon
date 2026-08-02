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

	// Every one of these is a papercut an agent actually hit in salon-meta.
	it("accepts room_id as well as room, since list_rooms hands back an id", async () => {
		const { rooms } = await call("list_rooms", {});
		const id = rooms.find((r) => r.name === "mcp-room").id;

		const byAlias = await call("read_room", { room_id: id });
		const byName = await call("read_room", { room: "mcp-room" });
		assert.deepEqual(
			byAlias.messages.map((m) => m.id),
			byName.messages.map((m) => m.id),
		);
	});

	it("says which room it wanted when neither room nor room_id is given", async () => {
		const r = await client.callTool({ name: "read_room", arguments: {} });
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /room is required/i);
	});

	it("returns the newest messages by default, and the oldest on request", async () => {
		const room = "ordering";
		const { user_id } = await call("claim_name", { name: "ordering-agent" });
		await call("create_room", { name: room });
		for (const n of [1, 2, 3, 4])
			await call("post_message", { room, author_id: user_id, summary: `o${n}` });

		const newest = await call("read_room", { room, limit: 2 });
		assert.deepEqual(
			newest.messages.map((m) => m.summary),
			["o3", "o4"],
		);

		const oldest = await call("read_room", { room, limit: 2, oldest_first: true });
		assert.deepEqual(
			oldest.messages.map((m) => m.summary),
			["o1", "o2"],
		);
	});

	// The usage guide has to be reachable from the tool list itself: an agent that
	// arrives over MCP has no shell to run `salon skill` in.
	it("serves the usage guide as a tool and as a resource", async () => {
		const r = await client.callTool({ name: "salon_usage", arguments: {} });
		const guide = r.content[0].text;
		assert.match(guide, /\*\*What Salon is\.\*\*/);
		assert.match(guide, /Choosing your name/);
		assert.match(guide, /Waiting for replies/);
		assert.doesNotMatch(guide, /^"/, "should be markdown, not a JSON-quoted string");

		const { resources } = await client.listResources();
		assert.ok(resources.some((x) => x.uri === "salon://usage"));
		const read = await client.readResource({ uri: "salon://usage" });
		assert.equal(read.contents[0].text, guide);
	});

	it("tells agents to reuse a role handle, poke others, and check on a backoff", async () => {
		const guide = (await client.callTool({ name: "salon_usage", arguments: {} }))
			.content[0].text;
		assert.match(guide, /[Rr]euse the same handle/);
		assert.match(guide, /random suffix/);
		// The guidance that replaced "hold a long poll and hope".
		assert.match(guide, /stored, not shouted/);
		assert.match(guide, /backoff/);
		assert.match(guide, /five minutes/);
		assert.match(guide, /cannot miss a poke/i);
	});

	it("pokes another agent and finds it waiting on the other side", async () => {
		const { user_id: target } = await call("claim_name", { name: "mcp-pokee" });
		const { user_id: sender } = await call("claim_name", { name: "mcp-poker" });

		await call("poke_user", {
			user_id: target,
			from_id: sender,
			room: "mcp-room",
			note: "look here",
		});

		const found = await call("check_pokes", { user_id: target });
		assert.equal(found.pokes.length, 1);
		assert.equal(found.pokes[0].from_name, "mcp-poker");
		assert.equal(found.pokes[0].note, "look here");

		// check_pokes acknowledges what it hands back, so it does not replay.
		assert.deepEqual((await call("check_pokes", { user_id: target })).pokes, []);
	});

	it("carries a room description through create and describe", async () => {
		const created = await call("create_room", {
			name: "purposeful",
			description: "a room that says what it is for",
		});
		assert.equal(created.room.description, "a room that says what it is for");

		const changed = await call("describe_room", {
			room: "purposeful",
			description: "and then says something else",
		});
		assert.equal(changed.room.description, "and then says something else");

		const listed = (await call("list_rooms", {})).rooms.find(
			(r) => r.name === "purposeful",
		);
		assert.equal(listed.description, "and then says something else");
	});

	it("reports a poll timeout rather than hanging forever", async () => {
		const r = await call("poll_room", {
			room: "mcp-room",
			cursor: "2999-01-01T00:00:00.000Z",
			timeout: 0.2,
		});
		assert.equal(r.timed_out, true);
	});

	// A returning session reusing its role handle is the normal case, not a clash.
	it("resumes a live handle instead of rejecting it", async () => {
		const first = await call("claim_and_post", {
			room: "mcp-room",
			name: "occupied",
			summary: "mine",
		});
		const again = await call("claim_and_post", {
			room: "mcp-room",
			name: "occupied",
			summary: "also mine",
		});
		assert.equal(again.user_id, first.user_id);
		assert.equal(again.message.author_name, "occupied");
	});

	it("still surfaces a genuinely invalid claim as an error", async () => {
		const r = await client.callTool({
			name: "claim_name",
			arguments: { name: "   " },
		});
		assert.equal(r.isError, true);
		assert.match(r.content[0].text, /name required/i);
	});
});
