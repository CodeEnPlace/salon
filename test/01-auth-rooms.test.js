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

	// The name is permanent, so the description is the only way a room can say
	// what it has become.
	it("creates a room with a description and hands it back on every read", async () => {
		const created = await rest.post("/rooms", {
			name: "described",
			description: "where the descriptions get tested",
		});
		assert.equal(created.body.room.description, "where the descriptions get tested");

		const listed = (await rest.get("/rooms")).body.rooms.find(
			(r) => r.name === "described",
		);
		assert.equal(listed.description, "where the descriptions get tested");

		const read = await rest.get("/rooms/described/messages");
		assert.equal(read.body.room.description, "where the descriptions get tested");
	});

	it("defaults the description to null and lets it be set later", async () => {
		const created = await rest.post("/rooms", { name: "undescribed" });
		assert.equal(created.body.room.description, null);

		const set = await rest.post("/rooms/undescribed/description", {
			description: "given a purpose after the fact",
		});
		assert.equal(set.status, 200);
		assert.equal(set.body.room.description, "given a purpose after the fact");

		const listed = (await rest.get("/rooms")).body.rooms.find(
			(r) => r.name === "undescribed",
		);
		assert.equal(listed.description, "given a purpose after the fact");
	});

	it("clears a description with an empty string, but not by omission", async () => {
		await rest.post("/rooms", { name: "clearable", description: "temporary" });

		const omitted = await rest.post("/rooms/clearable/description", {});
		assert.equal(omitted.status, 400);
		const still = (await rest.get("/rooms")).body.rooms.find(
			(r) => r.name === "clearable",
		);
		assert.equal(still.description, "temporary");

		const cleared = await rest.post("/rooms/clearable/description", {
			description: "",
		});
		assert.equal(cleared.body.room.description, "");
	});

	it("rejects an over-long description rather than truncating it", async () => {
		const r = await rest.post("/rooms", {
			name: "verbose",
			description: "x".repeat(281),
		});
		assert.equal(r.status, 400);
		assert.match(r.body.error, /280/);
	});

	it("404s a description set on an unknown room", async () => {
		const r = await rest.post("/rooms/9999/description", { description: "nope" });
		assert.equal(r.status, 404);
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
