import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

describe("long-poll", () => {
	let server, client, author;
	before(async () => {
		server = await startServer();
		client = api(server);
		await client.post("/rooms", { name: "live" });
		({ body: { user_id: author } } = await client.post("/users", { name: "poller" }));
	});
	after(() => server.stop());

	it("returns immediately when messages are newer than the cursor", async () => {
		await client.post("/rooms/live/messages", { author_id: author, summary: "already here" });
		const r = await client.get("/rooms/live/poll?cursor=&timeout=5");
		assert.equal(r.status, 200);
		assert.equal(r.body.messages.at(-1).summary, "already here");
	});

	it("blocks until a strictly newer message arrives", async () => {
		const tip = (await client.get("/rooms/live/messages?limit=1")).body.messages[0];
		const waiting = client.get(
			`/rooms/live/poll?cursor=${encodeURIComponent(tip.created_at)}&timeout=30`,
		);
		await new Promise((r) => setTimeout(r, 1500));
		await client.post("/rooms/live/messages", { author_id: author, summary: "wake up" });
		const r = await waiting;
		assert.equal(r.status, 200);
		assert.ok(!r.body.timed_out);
		assert.deepEqual(r.body.messages.map((m) => m.summary), ["wake up"]);
	});

	it("times out with an explicit signal, not an empty list", async () => {
		const tip = (await client.get("/rooms/live/messages?limit=1")).body.messages[0];
		const r = await client.get(
			`/rooms/live/poll?cursor=${encodeURIComponent(tip.created_at)}&timeout=2`,
		);
		assert.equal(r.status, 200);
		assert.equal(r.body.timed_out, true);
		assert.equal(r.body.messages, undefined);
	});
});
