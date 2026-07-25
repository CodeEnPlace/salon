import webpush from "web-push";
import { iso } from "./time.js";

// A doorbell, not a delivery service: the payload only names the room, and the
// client then does a normal REST read for the truth (§8).
export const createPush = ({ db, publicKey, privateKey, subject }) => {
	const configured = Boolean(publicKey && privateKey);
	if (configured)
		webpush.setVapidDetails(subject ?? "mailto:salon@example.com", publicKey, privateKey);

	const save = ({ endpoint, keys }) => {
		if (!endpoint || !keys?.p256dh || !keys?.auth) return false;
		db.prepare(
			`INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth`,
		).run(endpoint, keys.p256dh, keys.auth, iso());
		return true;
	};

	const drop = (endpoint) =>
		db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);

	// iOS revokes a subscription that receives a push without showing a
	// notification, so the payload always carries enough to render a visible one.
	const notify = async (room, message) => {
		if (!configured) return;
		const payload = JSON.stringify({
			room_id: room.id,
			room_name: room.name,
			title: room.name,
			body: `${message.emoji ? `${message.emoji} ` : ""}${message.author_name}: ${message.summary}`,
		});

		const subs = db.prepare("SELECT * FROM push_subscriptions").all();
		await Promise.all(
			subs.map(async (s) => {
				try {
					await webpush.sendNotification(
						{ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
						payload,
					);
				} catch (e) {
					// Subscriptions decay; a "gone" reply is the service telling us so.
					if (e.statusCode === 404 || e.statusCode === 410) drop(s.endpoint);
					else console.error("push failed", e.statusCode ?? e.message);
				}
			}),
		);
	};

	return { save, notify, publicKey: publicKey ?? null, configured };
};
