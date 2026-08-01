import { createApp } from "./app.js";
import { openDb } from "./db.js";
import { createPush } from "./push.js";

const password = process.env.SALON_PASSWORD;
if (!password) {
	console.error("SALON_PASSWORD is required");
	process.exit(1);
}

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
});

const server = app.listen(Number(process.env.PORT ?? 3000), () => {
	// The MCP endpoint is a REST client of this same process, and only now is the
	// port knowable — PORT=0 in tests means it can't be read from the environment.
	app.locals.selfUrl = `http://127.0.0.1:${server.address().port}`;
	console.log(`salon listening on ${server.address().port}`);
});
