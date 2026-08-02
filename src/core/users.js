import { iso } from "../time.js";

const insertUser = (db, name) => {
	const created_at = iso();
	const { lastInsertRowid } = db
		.prepare("INSERT INTO users (name, created_at) VALUES (?, ?)")
		.run(name, created_at);
	return { id: Number(lastInsertRowid), name, created_at };
};

// Identity is permanent. A handle resolves to the same user id forever, so a
// session returning after a week or a month is still itself and its old messages
// are still attributed to it (§3).
//
// This used to expire: a name unused for 24h was renamed to `name (expired-xxxx)`
// and the next claimant got a fresh id. That recycling directly contradicted the
// thing handles are for — being the same short role name every session — so it
// was removed rather than tuned. Nothing here reads the clock any more.
export const claim = (db, name) => {
	if (typeof name !== "string" || !name.trim())
		return { error: "name required", status: 400 };

	const holder = db.prepare("SELECT * FROM users WHERE name = ?").get(name);
	return { claimed: true, user_id: holder ? holder.id : insertUser(db, name).id };
};

export const getUser = (db, id) =>
	db.prepare("SELECT * FROM users WHERE id = ?").get(id);
