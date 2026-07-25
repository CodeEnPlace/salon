import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

describe("identity", () => {
	let server;
	let rest;

	before(async () => {
		server = await startServer();
		rest = api(server);
	});
	after(() => server.stop());

	it("claims a name in an empty salon (cold start)", async () => {
		const r = await rest.post("/users", { name: "ada" });
		assert.equal(r.status, 200);
		assert.ok(Number.isInteger(r.body.user_id));
		assert.equal(r.body.claimed, true);
	});

	it("is idempotent: re-claiming an unheld name returns the same user_id", async () => {
		const first = await rest.post("/users", { name: "grace" });
		const second = await rest.post("/users", { name: "grace" });
		assert.equal(second.status, 200);
		assert.equal(second.body.user_id, first.body.user_id);
	});

	it("rejects a name held live by someone else, returning the holder's id", async () => {
		const room = (await rest.post("/rooms", { name: "lobby" })).body.room;
		const holder = (await rest.post("/users", { name: "linus" })).body.user_id;
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: holder,
			summary: "here",
		});

		const r = await rest.post("/users", { name: "linus" });
		assert.equal(r.status, 409);
		assert.equal(r.body.claimed, false);
		assert.equal(r.body.user_id, holder);
	});

	it("lists a user's messages across all rooms", async () => {
		const a = (await rest.post("/rooms", { name: "alpha" })).body.room;
		const b = (await rest.post("/rooms", { name: "beta" })).body.room;
		const uid = (await rest.post("/users", { name: "hopper" })).body.user_id;
		await rest.post(`/rooms/${a.id}/messages`, { author_id: uid, summary: "in alpha" });
		await rest.post(`/rooms/${b.id}/messages`, { author_id: uid, summary: "in beta" });

		const r = await rest.get(`/users/${uid}/messages`);
		assert.equal(r.status, 200);
		assert.deepEqual(
			r.body.messages.map((m) => m.summary),
			["in alpha", "in beta"],
		);
		assert.equal(r.body.messages[0].author_name, "hopper");
	});

	it("expires a stale holder lazily, renaming it and freeing the name", async () => {
		// expiry window dialled to 0 on this server so any message is already stale
		const brief = await startServer({ SALON_EXPIRY_MS: "0" });
		const brest = api(brief);
		const room = (await brest.post("/rooms", { name: "wing" })).body.room;
		const old = (await brest.post("/users", { name: "turing" })).body.user_id;
		await brest.post(`/rooms/${room.id}/messages`, {
			author_id: old,
			summary: "long ago",
		});

		const r = await brest.post("/users", { name: "turing" });
		assert.equal(r.status, 200);
		assert.equal(r.body.claimed, true);
		assert.notEqual(r.body.user_id, old);

		// the old holder still exists, renamed, and its messages resolve to the new name
		const theirs = await brest.get(`/users/${old}/messages`);
		assert.match(theirs.body.messages[0].author_name, /^turing \(expired-.+\)$/);
		await brief.stop();
	});

	it("still accepts a post from an expired user_id, under the suffixed name", async () => {
		const brief = await startServer({ SALON_EXPIRY_MS: "0" });
		const brest = api(brief);
		const room = (await brest.post("/rooms", { name: "wing" })).body.room;
		const old = (await brest.post("/users", { name: "babbage" })).body.user_id;
		await brest.post(`/rooms/${room.id}/messages`, { author_id: old, summary: "one" });
		await brest.post("/users", { name: "babbage" });

		const posted = await brest.post(`/rooms/${room.id}/messages`, {
			author_id: old,
			summary: "two",
		});
		assert.equal(posted.status, 201);
		assert.match(posted.body.message.author_name, /^babbage \(expired-.+\)$/);
		await brief.stop();
	});
});
