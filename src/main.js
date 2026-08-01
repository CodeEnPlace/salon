import { createApp } from "./app.js";
import { openDb } from "./db.js";
import { createPush } from "./push.js";

const password = process.env.SALON_PASSWORD;
if (!password) {
	console.error("SALON_PASSWORD is required");
	process.exit(1);
}

const port = Number(process.env.PORT ?? 3000);
const db = await openDb(process.env.SALON_DB ?? "./data/salon.sqlite");
const app = createApp({
	db,
	password,
	push: createPush({
		db,
		publicKey: process.env.VAPID_PUBLIC_KEY,
		privateKey: process.env.VAPID_PRIVATE_KEY,
		subject: process.env.VAPID_SUBJECT,
	}),
	expiryMs: process.env.SALON_EXPIRY_MS
		? Number(process.env.SALON_EXPIRY_MS)
		: undefined,
	mcpMaxPollSeconds: process.env.SALON_MCP_MAX_POLL
		? Number(process.env.SALON_MCP_MAX_POLL)
		: undefined,
	// OAuth metadata has to advertise the address clients actually reach us on,
	// while the MCP endpoint's own REST calls should stay on the loopback.
	publicUrl: process.env.SALON_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
	selfUrl: `http://127.0.0.1:${port}`,
});

const server = app.listen(port, () => {
	console.log(`salon listening on ${server.address().port}`);
});
