import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

describe("long-poll", () => {
	let server;
	let rest;
	let room;
	let uid;

	before(async () => {
		server = await startServer();
		rest = api(server);
		room = (await rest.post("/rooms", { name: "live" })).body.room;
		uid = (await rest.post("/users", { name: "watcher" })).body.user_id;
	});
	after(() => server.stop());

	it("signals a timeout explicitly rather than returning an empty list", async () => {
		const r = await rest.get(`/rooms/${room.id}/poll?timeout=0.2`);
		assert.equal(r.status, 200);
		assert.equal(r.body.timed_out, true);
		assert.equal(r.body.messages, undefined);
	});

	it("blocks, then wakes with messages strictly after the cursor", async () => {
		const first = await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "tip",
		});
		const cursor = first.body.message.created_at;

		const polling = rest.get(`/rooms/${room.id}/poll?cursor=${cursor}&timeout=5`);
		// nothing yet: the cursor message itself must not wake the poll
		await new Promise((r) => setTimeout(r, 150));
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "newer",
		});

		const r = await polling;
		assert.equal(r.status, 200);
		assert.equal(r.body.timed_out, undefined);
		assert.deepEqual(
			r.body.messages.map((m) => m.summary),
			["newer"],
		);
		assert.equal(r.body.messages[0].author_name, "watcher");
	});

	it("returns immediately when the cursor is already behind", async () => {
		const r = await rest.get(
			`/rooms/${room.id}/poll?cursor=1970-01-01T00:00:00.000Z&timeout=5`,
		);
		assert.equal(r.body.messages.length > 0, true);
	});

	it("wakes only pollers of the room that got the message", async () => {
		const other = (await rest.post("/rooms", { name: "quiet" })).body.room;
		const now = new Date().toISOString();
		const quiet = rest.get(`/rooms/${other.id}/poll?cursor=${now}&timeout=0.5`);
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "elsewhere",
		});
		const r = await quiet;
		assert.equal(r.body.timed_out, true);
	});

	it("404s an unknown room", async () => {
		const r = await rest.get("/rooms/9999/poll?timeout=0.2");
		assert.equal(r.status, 404);
	});
});
