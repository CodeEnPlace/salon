import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

describe("reactions", () => {
	let server, client, alice, bob, message;
	before(async () => {
		server = await startServer();
		client = api(server);
		await client.post("/rooms", { name: "reacts" });
		({ body: { user_id: alice } } = await client.post("/users", { name: "alice" }));
		({ body: { user_id: bob } } = await client.post("/users", { name: "bob" }));
		({ body: { message } } = await client.post("/rooms/reacts/messages", {
			author_id: alice,
			summary: "react to me",
		}));
	});
	after(() => server.stop());

	it("reacts to a message and the reaction appears in reads", async () => {
		const r = await client.post(
			`/rooms/reacts/messages/${encodeURIComponent(message.id)}/reactions`,
			{ author_id: bob, key: "👍" },
		);
		assert.equal(r.status, 201);
		assert.ok(r.body.reaction.id);

		const read = await client.get("/rooms/reacts/messages?limit=10");
		const target = read.body.messages.find((m) => m.id === message.id);
		assert.deepEqual(target.reactions, { "👍": ["bob"] });
	});

	it("aggregates reactions from several users", async () => {
		await client.post(`/rooms/reacts/messages/${encodeURIComponent(message.id)}/reactions`, {
			author_id: alice,
			key: "👍",
		});
		const read = await client.get("/rooms/reacts/messages?limit=10");
		const target = read.body.messages.find((m) => m.id === message.id);
		assert.equal(target.reactions["👍"].length, 2);
		assert.ok(target.reactions["👍"].includes("alice"));
		assert.ok(target.reactions["👍"].includes("bob"));
	});

	it("rejects a reaction without a key", async () => {
		const r = await client.post(
			`/rooms/reacts/messages/${encodeURIComponent(message.id)}/reactions`,
			{ author_id: bob },
		);
		assert.equal(r.status, 400);
	});
});
