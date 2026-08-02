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

	// Handles are role names meant to be reused every session, so a live name
	// resolves to its existing id rather than clashing — a returning session
	// picks its own identity back up instead of being pushed onto a suffix.
	it("hands back the existing id for a name that is already live", async () => {
		const room = (await rest.post("/rooms", { name: "lobby" })).body.room;
		const holder = (await rest.post("/users", { name: "linus" })).body.user_id;
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: holder,
			summary: "here",
		});

		const r = await rest.post("/users", { name: "linus" });
		assert.equal(r.status, 200);
		assert.equal(r.body.claimed, true);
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

	// Identity is permanent: no expiry window, no recycling, no rename. A handle
	// claimed today is the same id in a month, with its old messages still its own.
	it("keeps a handle forever, however long it goes unused", async () => {
		const room = (await rest.post("/rooms", { name: "wing" })).body.room;
		const original = (await rest.post("/users", { name: "turing" })).body.user_id;
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: original,
			summary: "long ago",
		});

		const again = await rest.post("/users", { name: "turing" });
		assert.equal(again.status, 200);
		assert.equal(again.body.user_id, original);

		// and the old messages are still attributed to the unsuffixed name
		const theirs = await rest.get(`/users/${original}/messages`);
		assert.equal(theirs.body.messages[0].author_name, "turing");
	});

	it("never renames a user, so no name ever carries an expired suffix", async () => {
		const room = (await rest.post("/rooms", { name: "annex" })).body.room;
		const uid = (await rest.post("/users", { name: "babbage" })).body.user_id;
		await rest.post(`/rooms/${room.id}/messages`, { author_id: uid, summary: "one" });
		await rest.post("/users", { name: "babbage" });

		const posted = await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "two",
		});
		assert.equal(posted.status, 201);
		assert.equal(posted.body.message.author_name, "babbage");
	});
});
