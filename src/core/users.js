import { randomBytes } from "node:crypto";
import { iso } from "../time.js";

export const DEFAULT_EXPIRY_MS = 24 * 60 * 60 * 1000;

const latestMessageAt = (db, userId) =>
	db
		.prepare("SELECT MAX(created_at) AS t FROM messages WHERE author_id = ?")
		.get(userId).t;

// Liveness is derived, never stored: a name is held iff its user has posted
// recently. No messages ⇒ no claim held.
export const isLive = (db, user, expiryMs, now = Date.now()) => {
	const t = latestMessageAt(db, user.id);
	return t != null && now - Date.parse(t) < expiryMs;
};

const expire = (db, user) => {
	db.prepare("UPDATE users SET name = ? WHERE id = ?").run(
		`${user.name} (expired-${randomBytes(3).toString("hex")})`,
		user.id,
	);
};

const insertUser = (db, name) => {
	const created_at = iso();
	const { lastInsertRowid } = db
		.prepare("INSERT INTO users (name, created_at) VALUES (?, ?)")
		.run(name, created_at);
	return { id: Number(lastInsertRowid), name, created_at };
};

// Idempotent for an unheld name, and on rejection hands back the holder's id so
// the caller can go read their messages and pick a better name (§3).
export const claim = (db, name, expiryMs = DEFAULT_EXPIRY_MS) => {
	if (typeof name !== "string" || !name.trim())
		return { error: "name required", status: 400 };

	const holder = db.prepare("SELECT * FROM users WHERE name = ?").get(name);
	if (!holder) return { claimed: true, user_id: insertUser(db, name).id };

	if (isLive(db, holder, expiryMs))
		return { claimed: false, user_id: holder.id, error: "name taken", status: 409 };

	// The holder let it lapse: free the name at this moment, no background job.
	// A holder with no messages at all keeps its row and simply re-hands the id.
	if (latestMessageAt(db, holder.id) == null)
		return { claimed: true, user_id: holder.id };

	expire(db, holder);
	return { claimed: true, user_id: insertUser(db, name).id };
};

export const getUser = (db, id) =>
	db.prepare("SELECT * FROM users WHERE id = ?").get(id);
