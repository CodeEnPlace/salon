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
});

const server = app.listen(Number(process.env.PORT ?? 3000), () => {
	console.log(`salon listening on ${server.address().port}`);
});
