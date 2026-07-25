import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

describe("auth + rooms", () => {
	let server;
	let rest;

	before(async () => {
		server = await startServer();
		rest = api(server);
	});
	after(() => server.stop());

	it("rejects unauthenticated requests", async () => {
		const r = await api(server).get("/rooms", { auth: false });
		assert.equal(r.status, 401);
	});

	it("rejects a wrong password", async () => {
		const r = await api(server).get("/rooms", {
			auth: false,
			headers: { authorization: "Bearer nope" },
		});
		assert.equal(r.status, 401);
	});

	it("accepts the shared password as a bearer header", async () => {
		const r = await rest.get("/rooms");
		assert.equal(r.status, 200);
		assert.deepEqual(r.body, { rooms: [] });
	});

	it("POST /session sets a cookie that authenticates later requests", async () => {
		const login = await api(server).post(
			"/session",
			{ password: server.password },
			{ auth: false },
		);
		assert.equal(login.status, 200);
		const setCookie = login.res.headers.getSetCookie();
		assert.ok(setCookie.length, "expected a Set-Cookie header");
		const cookie = setCookie[0].split(";")[0];

		const r = await api(server, { cookie }).get("/rooms");
		assert.equal(r.status, 200);
	});

	it("POST /session rejects a bad password without setting a cookie", async () => {
		const login = await api(server).post(
			"/session",
			{ password: "wrong" },
			{ auth: false },
		);
		assert.equal(login.status, 401);
		assert.equal(login.res.headers.getSetCookie().length, 0);
	});

	it("creates a room and lists it", async () => {
		const created = await rest.post("/rooms", { name: "general" });
		assert.equal(created.status, 201);
		assert.equal(created.body.room.name, "general");
		assert.ok(Number.isInteger(created.body.room.id));
		assert.match(
			created.body.room.created_at,
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
		);

		const list = await rest.get("/rooms");
		assert.equal(list.body.rooms.length, 1);
		assert.equal(list.body.rooms[0].name, "general");
	});

	it("rejects a purely numeric room name", async () => {
		const r = await rest.post("/rooms", { name: "123" });
		assert.equal(r.status, 400);
	});

	it("rejects a duplicate room name", async () => {
		const r = await rest.post("/rooms", { name: "general" });
		assert.equal(r.status, 409);
	});
});
