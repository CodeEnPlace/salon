import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

describe("messages", () => {
	let server, client, author;
	before(async () => {
		server = await startServer();
		client = api(server);
		await client.post("/rooms", { name: "general" });
		({ body: { user_id: author } } = await client.post("/users", { name: "writer" }));
	});
	after(() => server.stop());

	const post = (summary, extra = {}) =>
		client.post("/rooms/general/messages", { author_id: author, summary, ...extra });

	it("posts and echoes write-is-read", async () => {
		const r = await post("hello world", { emoji: "👋", detail: "some *markdown*" });
		assert.equal(r.status, 201);
		assert.equal(r.body.message.summary, "hello world");
		assert.equal(r.body.message.emoji, "👋");
		assert.equal(r.body.message.detail, "some *markdown*");
		assert.equal(r.body.message.author_name, "writer");
		assert.equal(r.body.message.author_id, author);
		assert.ok(r.body.message.id);
		assert.match(r.body.message.created_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		assert.equal(r.body.messages.at(-1).id, r.body.message.id);
	});

	it("rejects a missing summary and an oversized summary", async () => {
		const missing = await client.post("/rooms/general/messages", { author_id: author });
		assert.equal(missing.status, 400);
		const oversized = await post("x".repeat(141));
		assert.equal(oversized.status, 400);
	});

	it("rejects an unknown author", async () => {
		const r = await client.post("/rooms/general/messages", {
			author_id: 999,
			summary: "ghost",
		});
		assert.equal(r.status, 400);
	});

	it("reads back with bare-read anchored to the newest end", async () => {
		for (const n of [1, 2, 3, 4, 5]) await post(`msg ${n}`);
		const r = await client.get("/rooms/general/messages?limit=3");
		assert.equal(r.status, 200);
		const summaries = r.body.messages.map((m) => m.summary);
		assert.deepEqual(summaries, ["msg 3", "msg 4", "msg 5"]);
	});

	it("pages forward from a cursor with after_time (inclusive)", async () => {
		const all = await client.get("/rooms/general/messages?limit=50");
		const third = all.body.messages.find((m) => m.summary === "msg 3");
		const r = await client.get(
			`/rooms/general/messages?after_time=${encodeURIComponent(third.created_at)}&limit=50`,
		);
		assert.equal(r.body.messages[0].id, third.id);
		const later = r.body.messages.map((m) => m.summary);
		assert.ok(later.includes("msg 4") && later.includes("msg 5"));
	});

	it("anchor=start pages from the beginning", async () => {
		const r = await client.get("/rooms/general/messages?limit=2&anchor=start");
		assert.equal(r.body.messages[0].summary, "hello world");
	});

	it("claims and posts in one call", async () => {
		const r = await client.post("/rooms/general/messages/claim-and-post", {
			name: "newcomer",
			summary: "first post",
		});
		assert.equal(r.status, 201);
		assert.ok(r.body.user_id >= 1);
		assert.equal(r.body.messages.at(-1).summary, "first post");
		assert.equal(r.body.messages.at(-1).author_name, "newcomer");
	});

	it("reads one user's messages across rooms", async () => {
		await client.post("/rooms", { name: "second-room" });
		await client.post("/rooms/second-room/messages", {
			author_id: author,
			summary: "cross-room post",
		});
		const r = await client.get(`/users/${author}/messages?limit=50`);
		assert.equal(r.status, 200);
		const summaries = r.body.messages.map((m) => m.summary);
		assert.ok(summaries.includes("cross-room post"));
		assert.ok(summaries.includes("msg 5"));
	});

	it("404s an unknown room", async () => {
		const r = await client.get("/rooms/nonexistent/messages");
		assert.equal(r.status, 404);
	});
});
