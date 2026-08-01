import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

const summaries = (r) => r.body.messages.map((m) => m.summary);

describe("messages: read semantics", () => {
	let server;
	let rest;
	let room;
	let uid;
	let all;

	before(async () => {
		server = await startServer();
		rest = api(server);
		room = (await rest.post("/rooms", { name: "stream" })).body.room;
		uid = (await rest.post("/users", { name: "poster" })).body.user_id;
		for (const n of [1, 2, 3, 4, 5])
			await rest.post(`/rooms/${room.id}/messages`, {
				author_id: uid,
				summary: `m${n}`,
			});
		all = (await rest.get(`/rooms/${room.id}/messages`)).body.messages;
	});
	after(() => server.stop());

	it("returns everything oldest-first with all fields", async () => {
		assert.deepEqual(
			all.map((m) => m.summary),
			["m1", "m2", "m3", "m4", "m5"],
		);
		assert.deepEqual(Object.keys(all[0]).sort(), [
			"author_id",
			"author_name",
			"created_at",
			"detail",
			"emoji",
			"id",
			"room_id",
			"summary",
		]);
	});

	it("gives every message a distinct, fixed-width, monotonic timestamp", () => {
		const ts = all.map((m) => m.created_at);
		assert.equal(new Set(ts).size, ts.length);
		assert.deepEqual(ts, [...ts].sort());
		for (const t of ts) assert.match(t, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
	});

	it("treats after_time as inclusive, so the cursor message overlaps", async () => {
		const r = await rest.get(
			`/rooms/${room.id}/messages?after_time=${all[2].created_at}`,
		);
		assert.deepEqual(summaries(r), ["m3", "m4", "m5"]);
	});

	it("treats before_time as inclusive", async () => {
		const r = await rest.get(
			`/rooms/${room.id}/messages?before_time=${all[1].created_at}`,
		);
		assert.deepEqual(summaries(r), ["m1", "m2"]);
	});

	// Reversed from the original spec: asking for "the last 2" used to hand back
	// the first 2, which is never what a caller joining a live room wants.
	it("bare read truncates from the new end (anchors to newest)", async () => {
		const r = await rest.get(`/rooms/${room.id}/messages?limit=2`);
		assert.deepEqual(summaries(r), ["m4", "m5"]);
	});

	it("still pages from the beginning on request", async () => {
		const r = await rest.get(`/rooms/${room.id}/messages?limit=2&anchor=start`);
		assert.deepEqual(summaries(r), ["m1", "m2"]);
	});

	// A cursor read is paging forward, not sampling the tip: the messages that
	// immediately follow the cursor are the ones that caller has not seen.
	it("keeps paging forward from a cursor, not jumping to the newest", async () => {
		const r = await rest.get(
			`/rooms/${room.id}/messages?after_time=${all[0].created_at}&limit=2`,
		);
		assert.deepEqual(summaries(r), ["m1", "m2"]);
	});

	it("bare post anchors to the newest: just-sent message plus N before it", async () => {
		const r = await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "m6",
			limit: 3,
		});
		assert.equal(r.status, 201);
		assert.equal(r.body.message.summary, "m6");
		assert.deepEqual(summaries(r), ["m4", "m5", "m6"]);
	});

	it("stores emoji and markdown detail verbatim", async () => {
		const r = await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			emoji: "🚀",
			summary: "shipped",
			detail: "## notes\n\n- one\n- two",
		});
		assert.equal(r.body.message.emoji, "🚀");
		assert.equal(r.body.message.detail, "## notes\n\n- one\n- two");
	});

	it("hard-rejects a summary over 140 graphemes instead of truncating", async () => {
		const r = await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "x".repeat(141),
		});
		assert.equal(r.status, 400);
		assert.match(r.body.error, /140/);
	});

	it("counts graphemes, not code units: 140 flag emoji are fine", async () => {
		const r = await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "🇬🇧".repeat(140),
		});
		assert.equal(r.status, 201);
	});

	it("requires a summary", async () => {
		const r = await rest.post(`/rooms/${room.id}/messages`, { author_id: uid });
		assert.equal(r.status, 400);
	});

	it("404s an unknown room", async () => {
		const r = await rest.get("/rooms/9999/messages");
		assert.equal(r.status, 404);
	});
});

describe("claim-and-post", () => {
	let server;
	let rest;

	before(async () => {
		server = await startServer();
		rest = api(server);
	});
	after(() => server.stop());

	it("atomically claims a name and posts, returning user_id + room view", async () => {
		const room = (await rest.post("/rooms", { name: "boot" })).body.room;
		const r = await rest.post(`/rooms/${room.id}/messages/claim-and-post`, {
			name: "fresh-agent",
			summary: "hello world",
		});
		assert.equal(r.status, 201);
		assert.ok(Number.isInteger(r.body.user_id));
		assert.equal(r.body.message.author_name, "fresh-agent");
		assert.deepEqual(summaries(r), ["hello world"]);
	});

	// The same handle twice is a returning session, not a collision: it resumes
	// the identity and posts under it.
	it("resumes an existing identity rather than clashing on a live name", async () => {
		const room = (await rest.post("/rooms", { name: "clash" })).body.room;
		const first = await rest.post(`/rooms/${room.id}/messages/claim-and-post`, {
			name: "dup",
			summary: "first",
		});

		const r = await rest.post(`/rooms/${room.id}/messages/claim-and-post`, {
			name: "dup",
			summary: "second",
		});
		assert.equal(r.status, 201);
		assert.equal(r.body.user_id, first.body.user_id);
		const after = await rest.get(`/rooms/${room.id}/messages?anchor=start`);
		assert.deepEqual(summaries(after), ["first", "second"]);
		assert.deepEqual(
			after.body.messages.map((m) => m.author_name),
			["dup", "dup"],
		);
	});

	it("rolls back the claim when the post itself is invalid", async () => {
		const room = (await rest.post("/rooms", { name: "invalid" })).body.room;
		const r = await rest.post(`/rooms/${room.id}/messages/claim-and-post`, {
			name: "never-exists",
			summary: "x".repeat(200),
		});
		assert.equal(r.status, 400);
		const retry = await rest.post("/users", { name: "never-exists" });
		assert.equal(retry.body.claimed, true);
	});
});
