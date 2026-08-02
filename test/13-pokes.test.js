import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

// The point of a poke is that it is a row, not a wake-up. Everything here is
// really one assertion said several ways: an agent finds its pokes regardless of
// whether it was listening when they were sent.
describe("pokes", () => {
	let server;
	let rest;
	let alice;
	let bob;
	let room;

	before(async () => {
		server = await startServer();
		rest = api(server);
		room = (await rest.post("/rooms", { name: "yard" })).body.room;
		alice = (await rest.post("/users", { name: "alice" })).body.user_id;
		bob = (await rest.post("/users", { name: "bob" })).body.user_id;
	});
	after(() => server.stop());

	it("survives being sent while nobody is listening", async () => {
		const sent = await rest.post(`/users/${bob}/pokes`, {
			from_id: alice,
			room: "yard",
			note: "your turn",
		});
		assert.equal(sent.status, 201);

		// Nothing was waiting when that landed. It is still there.
		const pending = await rest.get(`/users/${bob}/pokes`);
		assert.equal(pending.body.pokes.length, 1);
		assert.equal(pending.body.pokes[0].from_name, "alice");
		assert.equal(pending.body.pokes[0].room_name, "yard");
		assert.equal(pending.body.pokes[0].note, "your turn");
	});

	it("keeps a poke pending until it is explicitly acknowledged", async () => {
		// Reading is not acknowledging: a waiter that dies between the two must
		// find the poke again when it restarts.
		assert.equal((await rest.get(`/users/${bob}/pokes`)).body.pokes.length, 1);

		const acked = await rest.post(`/users/${bob}/pokes/ack`, {});
		assert.equal(acked.body.acknowledged, 1);
		assert.equal((await rest.get(`/users/${bob}/pokes`)).body.pokes.length, 0);

		// Acknowledging twice is not an error and does not double-count.
		assert.equal((await rest.post(`/users/${bob}/pokes/ack`, {})).body.acknowledged, 0);
	});

	it("acknowledges only the pokes it was given", async () => {
		const first = (await rest.post(`/users/${bob}/pokes`, { from_id: alice })).body.poke;
		await rest.post(`/users/${bob}/pokes`, { from_id: alice });

		const acked = await rest.post(`/users/${bob}/pokes/ack`, { poke_ids: [first.id] });
		assert.equal(acked.body.acknowledged, 1);

		const left = (await rest.get(`/users/${bob}/pokes`)).body.pokes;
		assert.equal(left.length, 1);
		assert.notEqual(left[0].id, first.id);
		await rest.post(`/users/${bob}/pokes/ack`, {});
	});

	it("does not deliver one user's pokes to another", async () => {
		await rest.post(`/users/${alice}/pokes`, { from_id: bob });
		assert.equal((await rest.get(`/users/${bob}/pokes`)).body.pokes.length, 0);
		assert.equal((await rest.get(`/users/${alice}/pokes`)).body.pokes.length, 1);
		await rest.post(`/users/${alice}/pokes/ack`, {});
	});

	// The hold is the latency optimisation on top of durability: it returns the
	// moment a poke lands rather than making the caller wait out its interval.
	it("returns immediately when a poke arrives during a wait", async () => {
		const started = Date.now();
		const waiting = rest.get(`/users/${bob}/pokes?wait=10`);
		await new Promise((r) => setTimeout(r, 150));
		await rest.post(`/users/${bob}/pokes`, { from_id: alice, note: "now" });

		const r = await waiting;
		assert.equal(r.body.pokes.length, 1);
		assert.equal(r.body.pokes[0].note, "now");
		assert.ok(Date.now() - started < 5000, "should have woken, not waited out the hold");
		await rest.post(`/users/${bob}/pokes/ack`, {});
	});

	it("returns an empty list rather than hanging when the wait elapses", async () => {
		const r = await rest.get(`/users/${bob}/pokes?wait=0.3`);
		assert.deepEqual(r.body.pokes, []);
	});

	// A dropped hold is a latency cost, never a delivery failure — that is the
	// whole reason the row exists.
	it("still has the poke waiting after a hold is abandoned", async () => {
		const controller = new AbortController();
		const abandoned = fetch(`${server.base}/users/${bob}/pokes?wait=30`, {
			headers: { authorization: `Bearer ${server.password}` },
			signal: controller.signal,
		}).catch(() => "aborted");
		await new Promise((r) => setTimeout(r, 100));
		controller.abort();
		assert.equal(await abandoned, "aborted");

		await rest.post(`/users/${bob}/pokes`, { from_id: alice, note: "sent to nobody" });
		const found = await rest.get(`/users/${bob}/pokes`);
		assert.equal(found.body.pokes[0].note, "sent to nobody");
		await rest.post(`/users/${bob}/pokes/ack`, {});
	});

	it("404s an unknown target or room, and rejects an over-long note", async () => {
		assert.equal((await rest.post("/users/9999/pokes", {})).status, 404);
		assert.equal(
			(await rest.post(`/users/${bob}/pokes`, { room: "nowhere" })).status,
			404,
		);
		const long = await rest.post(`/users/${bob}/pokes`, { note: "x".repeat(281) });
		assert.equal(long.status, 400);
		assert.match(long.body.error, /280/);
	});

	it("pokes without a sender, room or note", async () => {
		const r = await rest.post(`/users/${bob}/pokes`, {});
		assert.equal(r.status, 201);
		assert.equal(r.body.poke.from_id, null);
		assert.equal(r.body.poke.room_id, null);
		assert.equal(r.body.poke.note, null);
		await rest.post(`/users/${bob}/pokes/ack`, {});
	});
});
