import { iso } from "../time.js";

// Names must not be purely numeric so CLI args are unambiguously id-or-name.
const isNumeric = (s) => /^\d+$/.test(s);

export const createRoom = (db, name) => {
	if (typeof name !== "string" || !name.trim())
		return { error: "name required", status: 400 };
	if (isNumeric(name)) return { error: "name must not be numeric", status: 400 };

	const existing = db.prepare("SELECT id FROM rooms WHERE name = ?").get(name);
	if (existing) return { error: "room name taken", status: 409 };

	const created_at = iso();
	const { lastInsertRowid } = db
		.prepare("INSERT INTO rooms (name, created_at) VALUES (?, ?)")
		.run(name, created_at);
	return { room: { id: Number(lastInsertRowid), name, created_at } };
};

export const listRooms = (db) =>
	db
		.prepare(`
			SELECT r.id, r.name, r.created_at,
				(SELECT MAX(created_at) FROM messages m WHERE m.room_id = r.id) AS latest_message_at,
				(SELECT COUNT(*) FROM messages m WHERE m.room_id = r.id) AS message_count
			FROM rooms r ORDER BY r.id
		`)
		.all();

export const resolveRoom = (db, ref) => {
	const s = String(ref ?? "");
	return isNumeric(s)
		? db.prepare("SELECT * FROM rooms WHERE id = ?").get(Number(s))
		: db.prepare("SELECT * FROM rooms WHERE name = ?").get(s);
};
