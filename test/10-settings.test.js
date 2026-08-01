import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chromium } from "playwright";
import { api, startServer } from "./harness.js";
import { VAPID, startPushService, waitFor } from "./push-service.js";

// The permission prompt and the subscribe call are the two things no server-side
// test can reach, and they are exactly where background push has failed before:
// a handler with no button to fire it means permission is never asked for at all.
describe("settings", () => {
	let server;
	let rest;
	let push;
	let browser;

	// Chromium has no push service to talk to, so `subscribe` always rejects.
	// Everything downstream of it — POST /push/subscribe, storage, the send — is
	// real; only the browser's own connection to Apple/Google is stood in for.
	const stubSubscribe = (endpointId) => `
		PushManager.prototype.subscribe = async function () {
			return {
				endpoint: ${JSON.stringify(`https://127.0.0.1:PORT/${endpointId}`)}.replace("PORT", window.__pushPort),
				toJSON() { return { endpoint: this.endpoint, keys: window.__pushKeys }; },
			};
		};
	`;

	const open = async ({ notifications = false, endpointId = null, viewport } = {}) => {
		const context = await browser.newContext(viewport ? { viewport } : {});
		if (notifications) await context.grantPermissions(["notifications"], { origin: server.base });
		if (endpointId) {
			const sub = push.subscription(endpointId);
			await context.addInitScript(
				`window.__pushPort = ${new URL(sub.endpoint).port};
				 window.__pushKeys = ${JSON.stringify(sub.keys)};
				 ${stubSubscribe(endpointId)}`,
			);
		}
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
		push = await startPushService();
		server = await startServer({
			VAPID_PUBLIC_KEY: VAPID.publicKey,
			VAPID_PRIVATE_KEY: VAPID.privateKey,
			VAPID_SUBJECT: VAPID.subject,
			NODE_TLS_REJECT_UNAUTHORIZED: "0",
			SALON_COMMIT: "deadbee",
		});
		rest = api(server);
		await rest.post("/rooms", { name: "parlour" });
		// The old headless shell has no notification stack at all — permission is
		// hardwired to "denied" there, which quietly skips everything below.
		browser = await chromium.launch({ channel: "chromium" });
	});
	after(async () => {
		await browser.close();
		await server.stop();
		await push.stop();
	});

	it("serves the build's commit over REST", async () => {
		const r = await rest.get("/version");
		assert.equal(r.status, 200);
		assert.equal(r.body.commit, "deadbee");
	});

	it("shows the running commit on the settings screen", async () => {
		const { context, page } = await open();
		await login(page);
		await page.click("[data-test=settings]");
		// The hash arrives over REST, so the pane is on screen before it is filled in.
		await page.waitForSelector("[data-test=version]:has-text('deadbee')");
		assert.match(await page.textContent("[data-test=version]"), /deadbee/);
		await context.close();
	});

	it("closes the settings screen and returns to the stream", async () => {
		const { context, page } = await open();
		await login(page);
		await page.click("[data-test=settings]");
		await page.waitForSelector("[data-test=settings-pane]");
		assert.equal(await page.isVisible("#stream"), false);

		await page.click("[data-test=settings-close]");
		await page.waitForSelector("[data-test=settings-pane]", { state: "hidden" });
		assert.equal(await page.isVisible("#stream"), true);
		await context.close();
	});

	// Being in the DOM is not the same as being reachable: the first version of
	// this button sat at the end of a sidebar that becomes a horizontally
	// scrolling strip on a phone, which put it ~90px past the right edge.
	it("keeps the settings control on screen at phone width", async () => {
		const { context, page } = await open({ viewport: { width: 390, height: 844 } });
		await login(page);
		await page.click("[data-test=room-parlour]");

		const box = await page.locator("[data-test=settings]").boundingBox();
		assert.ok(box, "settings control should be laid out");
		assert.ok(box.x >= 0, `settings control starts off the left edge (x=${box.x})`);
		assert.ok(
			box.x + box.width <= 390,
			`settings control runs past the right edge (ends at ${box.x + box.width})`,
		);
		await page.click("[data-test=settings]");
		await page.waitForSelector("[data-test=settings-pane]");
		await context.close();
	});

	// The bug this suite exists for: without a control here, nothing ever calls
	// Notification.requestPermission(), so iOS never prompts and never subscribes.
	it("offers a permission control while permission is unasked", async () => {
		const { context, page } = await open();
		await login(page);
		await page.click("[data-test=settings]");
		await page.waitForSelector("[data-test=enable-notifications]");
		assert.equal(await page.isVisible("[data-test=enable-notifications]"), true);
		await context.close();
	});

	it("subscribes on launch once permission is granted, and says so", async () => {
		const { context, page } = await open({ notifications: true, endpointId: "browser" });
		await login(page);

		// Proof the subscription landed: a later message is pushed to the endpoint
		// the browser itself registered, with no test-only shortcut in between.
		const room = (await rest.post("/rooms", { name: "granted" })).body.room;
		const uid = (await rest.post("/users", { name: "granter" })).body.user_id;
		assert.ok(
			await waitFor(async () => {
				await rest.post(`/rooms/${room.id}/messages`, {
					author_id: uid,
					summary: "ding",
				});
				return push.received.some((r) => r.path === "/browser");
			}, 5000),
			"expected the browser's subscription to reach the server",
		);

		await page.click("[data-test=settings]");
		await page.waitForSelector("[data-test=settings-pane]");
		assert.match(await page.textContent("[data-test=notifications-status]"), /on/i);
		assert.equal(await page.isVisible("[data-test=enable-notifications]"), false);
		await context.close();
	});

	// The other half of the doorbell: sw.js must turn a delivered payload into a
	// visible notification. 05-push covers the server end of the same payload.
	it("renders a delivered push as a visible notification", async () => {
		const { context, page } = await open({ notifications: true, endpointId: "sw" });
		await login(page);

		const cdp = await context.newCDPSession(page);
		const registrationId = await new Promise((resolve) => {
			cdp.on("ServiceWorker.workerRegistrationUpdated", ({ registrations }) => {
				const match = registrations.find((r) => r.scopeURL.startsWith(server.base));
				if (match) resolve(match.registrationId);
			});
			cdp.send("ServiceWorker.enable");
		});

		await waitFor(() => context.serviceWorkers().length > 0, 5000);
		const [sw] = context.serviceWorkers();
		await sw.evaluate(() => {
			self.__shown = [];
			const original = self.registration.showNotification.bind(self.registration);
			self.registration.showNotification = (title, options) => {
				self.__shown.push({ title, options });
				return original(title, options);
			};
		});

		await cdp.send("ServiceWorker.deliverPushMessage", {
			origin: server.base,
			registrationId,
			data: JSON.stringify({
				room_id: 1,
				room_name: "parlour",
				title: "parlour",
				body: "🔔 ringer: ding",
			}),
		});

		assert.ok(
			await waitFor(async () => (await sw.evaluate(() => self.__shown.length)) > 0, 5000),
			"expected the service worker to show a notification",
		);
		const [shown] = await sw.evaluate(() => self.__shown);
		assert.equal(shown.title, "parlour");
		assert.equal(shown.options.body, "🔔 ringer: ding");
		await context.close();
	});
});
