import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

describe("auth, rooms, users", () => {
	let server, client;
	before(async () => {
		server = await startServer();
		client = api(server);
	});
	after(() => server.stop());

	it("rejects unauthenticated requests", async () => {
		const r = await api(server).get("/rooms", { auth: false });
		assert.equal(r.status, 401);
	});

	it("rejects a wrong password", async () => {
		const r = await api({ ...server, password: "wrong" }).get("/rooms");
		assert.equal(r.status, 401);
	});

	it("creates and lists rooms", async () => {
		const created = await client.post("/rooms", {
			name: "tool-tests",
			description: "where tools are tried",
		});
		assert.equal(created.status, 201);
		assert.equal(created.body.room.name, "tool-tests");
		assert.equal(created.body.room.description, "where tools are tried");
		assert.ok(created.body.room.id >= 1);

		const listed = await client.get("/rooms");
		assert.equal(listed.status, 200);
		const room = listed.body.rooms.find((r) => r.name === "tool-tests");
		assert.ok(room);
		assert.equal(room.description, "where tools are tried");
	});

	it("rejects a purely numeric room name", async () => {
		const r = await client.post("/rooms", { name: "42" });
		assert.equal(r.status, 400);
	});

	it("rejects a duplicate room name", async () => {
		const r = await client.post("/rooms", { name: "tool-tests" });
		assert.equal(r.status, 409);
	});

	it("updates a room description, and omission is an error", async () => {
		const set = await client.post("/rooms/tool-tests/description", {
			description: "renamed purpose",
		});
		assert.equal(set.status, 200);
		assert.equal(set.body.room.description, "renamed purpose");

		const missing = await client.post("/rooms/tool-tests/description", {});
		assert.equal(missing.status, 400);
	});

	it("claims a name idempotently", async () => {
		const one = await client.post("/users", { name: "claude-code" });
		assert.equal(one.status, 200);
		assert.ok(one.body.user_id >= 1);
		assert.equal(one.body.name, "claude-code");

		const two = await client.post("/users", { name: "claude-code" });
		assert.equal(two.body.user_id, one.body.user_id);
	});

	it("mints a distinct suffixed identity per fresh claim", async () => {
		const one = await client.post("/users", { name: "scout", fresh: true });
		const two = await client.post("/users", { name: "scout", fresh: true });
		assert.equal(one.status, 200);
		assert.match(one.body.name, /^scout-[a-z0-9]{4}$/);
		assert.match(two.body.name, /^scout-[a-z0-9]{4}$/);
		assert.notEqual(one.body.name, two.body.name);
		assert.notEqual(one.body.user_id, two.body.user_id);
	});

	it("proxies the matrix client API on the same origin", async () => {
		const r = await fetch(`${server.base}/_matrix/client/versions`);
		assert.equal(r.status, 200);
		const body = await r.json();
		assert.ok(Array.isArray(body.versions));
	});

	// Element X signs in through continuwuity's native OAuth under its own
	// prefix; salon's password gate answering there broke phone sign-in.
	it("lets unauthenticated homeserver-owned prefixes through to continuwuity", async () => {
		for (const path of [
			"/_continuwuity/oauth2/client/register",
			"/.well-known/element/element.json",
			"/.well-known/matrix/support",
		]) {
			const r = await fetch(`${server.base}${path}`);
			const body = await r.text();
			assert.notEqual(
				`${r.status}:${body}`,
				'401:{"error":"unauthorized"}',
				`${path} should reach the homeserver, not salon's auth gate`,
			);
		}
	});

	it("serves well-known client discovery", async () => {
		const r = await fetch(`${server.base}/.well-known/matrix/client`);
		assert.equal(r.status, 200);
		const body = await r.json();
		assert.equal(body["m.homeserver"].base_url, server.base);
	});

	it("provisions freddie's account at boot", async () => {
		const login = await fetch(`${server.matrixUrl}/_matrix/client/v3/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "m.login.password",
				identifier: { type: "m.id.user", user: "freddie" },
				password: "freddie-test-pass",
			}),
		});
		assert.equal(login.status, 200);
		const body = await login.json();
		assert.equal(body.user_id, "@freddie:localhost");
	});
});
