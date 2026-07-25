import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";
import { VAPID, startPushService, waitFor } from "./push-service.js";

describe("web push", () => {
	let server;
	let rest;
	let push;
	let room;
	let uid;

	before(async () => {
		push = await startPushService();
		server = await startServer({
			VAPID_PUBLIC_KEY: VAPID.publicKey,
			VAPID_PRIVATE_KEY: VAPID.privateKey,
			VAPID_SUBJECT: VAPID.subject,
			NODE_TLS_REJECT_UNAUTHORIZED: "0",
		});
		rest = api(server);
		room = (await rest.post("/rooms", { name: "doorbell" })).body.room;
		uid = (await rest.post("/users", { name: "ringer" })).body.user_id;
	});
	after(async () => {
		await server.stop();
		await push.stop();
	});

	it("serves the VAPID public key to clients", async () => {
		const r = await rest.get("/push/key");
		assert.equal(r.body.public_key, VAPID.publicKey);
	});

	it("registers a subscription", async () => {
		const r = await rest.post("/push/subscribe", {
			subscription: push.subscription("a"),
		});
		assert.equal(r.status, 201);
	});

	it("fires a push when a message lands", async () => {
		const before = push.received.length;
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "ding",
		});
		assert.ok(
			await waitFor(() => push.received.length > before),
			"expected a push request",
		);
		const last = push.received.at(-1);
		assert.equal(last.path, "/a");
		assert.match(last.headers.authorization ?? "", /^vapid /i);
		assert.ok(last.body.length > 0, "payload should be encrypted, not empty");
	});

	it("is device-scoped: fires for messages in any room", async () => {
		const other = (await rest.post("/rooms", { name: "elsewhere" })).body.room;
		const before = push.received.length;
		await rest.post(`/rooms/${other.id}/messages`, {
			author_id: uid,
			summary: "over here",
		});
		assert.ok(await waitFor(() => push.received.length > before));
	});

	it("prunes a subscription the push service reports gone", async () => {
		push.gone();
		const before = push.received.length;
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "gone soon",
		});
		assert.ok(await waitFor(() => push.received.length > before));
		push.ok();

		const settled = push.received.length;
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "after pruning",
		});
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(push.received.length, settled, "pruned subscription should be silent");
	});

	it("re-subscribing the same endpoint does not duplicate sends", async () => {
		const sub = push.subscription("b");
		await rest.post("/push/subscribe", { subscription: sub });
		await rest.post("/push/subscribe", { subscription: sub });

		const before = push.received.length;
		await rest.post(`/rooms/${room.id}/messages`, {
			author_id: uid,
			summary: "once",
		});
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(push.received.length, before + 1);
	});
});
