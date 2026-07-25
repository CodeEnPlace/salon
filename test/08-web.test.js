import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chromium } from "playwright";
import { api, startServer } from "./harness.js";

describe("web ui", () => {
	let server;
	let rest;
	let browser;

	const open = async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.goto(server.base);
		return { context, page };
	};

	const login = async (page) => {
		await page.fill("[data-test=password]", server.password);
		await page.click("[data-test=login]");
		await page.waitForSelector("[data-test=rooms]");
	};

	before(async () => {
		server = await startServer();
		rest = api(server);
		browser = await chromium.launch();
	});
	after(async () => {
		await browser.close();
		await server.stop();
	});

	it("gates on the shared password, then remembers via cookie", async () => {
		const { context, page } = await open();
		await assert.doesNotReject(page.waitForSelector("[data-test=login]"));

		await page.fill("[data-test=password]", "wrong");
		await page.click("[data-test=login]");
		await page.waitForSelector("[data-test=login-error]");

		await login(page);
		await page.reload();
		await page.waitForSelector("[data-test=rooms]");
		await context.close();
	});

	// `hidden` is only as good as the CSS: an id selector setting `display` will
	// quietly outrank it and leave both panes stacked on screen.
	it("shows exactly one pane at a time", async () => {
		const { context, page } = await open();
		await page.waitForSelector("[data-test=login]");
		assert.equal(await page.isVisible("[data-test=rooms]"), false);
		assert.equal(await page.isVisible("#salon"), false);

		await login(page);
		assert.equal(await page.isVisible("[data-test=login]"), false);
		assert.equal(await page.isVisible("#login"), false);
		assert.equal(await page.isVisible("#salon"), true);
		await context.close();
	});

	it("creates a room, claims a name and posts a message", async () => {
		const { context, page } = await open();
		await login(page);

		await page.fill("[data-test=new-room]", "parlour");
		await page.click("[data-test=create-room]");
		await page.click("[data-test=room-parlour]");

		await page.fill("[data-test=name]", "human");
		await page.click("[data-test=claim]");
		await page.waitForSelector("[data-test=composer]");

		await page.fill("[data-test=summary]", "hello from the browser");
		await page.click("[data-test=send]");
		await page.waitForSelector("text=hello from the browser");

		const messages = (await rest.get("/rooms/1/messages")).body.messages;
		assert.equal(messages.at(-1).summary, "hello from the browser");
		assert.equal(messages.at(-1).author_name, "human");
		await context.close();
	});

	it("renders detail as markdown, expanded by clicking the message", async () => {
		const uid = (await rest.post("/users", { name: "detail-bot" })).body.user_id;
		await rest.post("/rooms/parlour/messages", {
			author_id: uid,
			summary: "has detail",
			detail: "# Heading\n\n- alpha\n- beta",
		});

		const { context, page } = await open();
		await login(page);
		await page.click("[data-test=room-parlour]");
		await page.waitForSelector("text=has detail");

		assert.equal(await page.isVisible("[data-test=detail] h1"), false);
		await page.click("[data-test=message]:has-text('has detail')");
		await page.waitForSelector("[data-test=detail] h1:has-text('Heading')");
		assert.equal(await page.locator("[data-test=detail] li").count(), 2);
		await context.close();
	});

	it("picks up another client's message live via long-poll", async () => {
		const { context, page } = await open();
		await login(page);
		await page.click("[data-test=room-parlour]");
		await page.waitForSelector("[data-test=message]");

		const uid = (await rest.post("/users", { name: "remote" })).body.user_id;
		await rest.post("/rooms/parlour/messages", {
			author_id: uid,
			summary: "landed while you watched",
		});

		await page.waitForSelector("text=landed while you watched", { timeout: 10000 });
		await context.close();
	});

	it("shows an unread divider and advances it on click, per device", async () => {
		const room = (await rest.post("/rooms", { name: "unreads" })).body.room;
		const uid = (await rest.post("/users", { name: "noisy" })).body.user_id;
		for (const n of [1, 2, 3])
			await rest.post(`/rooms/${room.id}/messages`, {
				author_id: uid,
				summary: `u${n}`,
			});

		const { context, page } = await open();
		await login(page);
		await page.click("[data-test=room-unreads]");
		await page.waitForSelector("[data-test=message]");

		// nothing read yet on this device, so everything sits below the divider
		assert.equal(await page.locator("[data-test=unread-divider]").count(), 1);
		assert.equal(await page.locator("[data-unread]").count(), 3);

		// clicking the middle message marks it and everything above it read
		await page.click("[data-test=message]:has-text('u2')");
		await page.waitForFunction(
			() => document.querySelectorAll("[data-unread]").length === 1,
		);

		await page.reload();
		await page.waitForSelector("[data-test=message]");
		assert.equal(await page.locator("[data-unread]").count(), 1);

		// a different device shares no state
		const fresh = await open();
		await login(fresh.page);
		await fresh.page.click("[data-test=room-unreads]");
		await fresh.page.waitForSelector("[data-test=message]");
		assert.equal(await fresh.page.locator("[data-unread]").count(), 3);

		await fresh.context.close();
		await context.close();
	});

	it("registers a service worker for background push", async () => {
		const { context, page } = await open();
		await login(page);
		const registered = await page.evaluate(async () => {
			const r = await navigator.serviceWorker.ready;
			return Boolean(r.active);
		});
		assert.equal(registered, true);
		await context.close();
	});
});
