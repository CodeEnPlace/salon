import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, startServer } from "./harness.js";

describe("notifications", () => {
	let server, client, alice, bob;
	before(async () => {
		server = await startServer();
		client = api(server);
		await client.post("/rooms", { name: "noisy" });
		({ body: { user_id: alice } } = await client.post("/users", { name: "alice" }));
		({ body: { user_id: bob } } = await client.post("/users", { name: "bob" }));
		// Notification counts only accrue in joined rooms; posting joins.
		await client.post("/rooms/noisy/messages", { author_id: bob, summary: "bob is here" });
		// Swallow anything counted so far so each test starts from quiet.
		await client.post(`/users/${bob}/notifications/check`);
	});
	after(() => server.stop());

	const check = async (id) => {
		const r = await client.post(`/users/${id}/notifications/check`);
		assert.equal(r.status, 200, JSON.stringify(r.body));
		return r.body;
	};

	it("surfaces another user's message, and checking acknowledges it", async () => {
		await client.post("/rooms/noisy/messages", { author_id: alice, summary: "hello bob" });

		const first = await check(bob);
		const room = first.notifications.find((n) => n.room.name === "noisy");
		assert.ok(room, JSON.stringify(first));
		assert.ok(room.notification_count >= 1);
		assert.ok(room.messages.some((m) => m.summary === "hello bob"));
		assert.equal(room.messages.at(-1).author_name, "alice");

		const second = await check(bob);
		assert.deepEqual(second.notifications, []);
	});

	it("counts a mention as a highlight", async () => {
		await client.post("/rooms/noisy/messages", {
			author_id: alice,
			summary: "hey @bob look at this",
		});
		const r = await check(bob);
		const room = r.notifications.find((n) => n.room.name === "noisy");
		assert.ok(room);
		assert.ok(room.highlight_count >= 1, JSON.stringify(room));
	});

	it("does not notify a user about their own messages", async () => {
		await check(alice);
		await client.post("/rooms/noisy/messages", { author_id: alice, summary: "just me" });
		const r = await check(alice);
		assert.deepEqual(r.notifications, []);
	});

	// Push rules never notify on m.reaction, so this axis rides the account's own
	// sync cursor instead of the unread counts.
	it("surfaces reactions to your own messages, once", async () => {
		await check(bob);
		const posted = await client.post("/rooms/noisy/messages", {
			author_id: bob,
			summary: "react to this",
		});
		await check(bob);
		await client.post(
			`/rooms/noisy/messages/${encodeURIComponent(posted.body.message.id)}/reactions`,
			{ author_id: alice, key: "🔥" },
		);

		const r = await check(bob);
		assert.equal(r.reactions.length, 1, JSON.stringify(r));
		assert.equal(r.reactions[0].key, "🔥");
		assert.equal(r.reactions[0].by, "alice");
		assert.equal(r.reactions[0].message_summary, "react to this");
		assert.equal(r.reactions[0].room.name, "noisy");

		const again = await check(bob);
		assert.deepEqual(again.reactions, []);
	});

	it("does not surface your own reactions or reactions to others", async () => {
		await check(alice);
		await check(bob);
		const posted = await client.post("/rooms/noisy/messages", {
			author_id: alice,
			summary: "alice's post",
		});
		await check(alice);
		await client.post(
			`/rooms/noisy/messages/${encodeURIComponent(posted.body.message.id)}/reactions`,
			{ author_id: alice, key: "😎" },
		);
		const r = await check(alice);
		assert.deepEqual(r.reactions, [], "own reaction should not wake you");
	});

	it("400s a user the shim has no credentials for", async () => {
		const r = await client.post("/users/999/notifications/check");
		assert.equal(r.status, 400);
	});
});
