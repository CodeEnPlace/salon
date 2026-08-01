import { iso } from "../time.js";

// Names must not be purely numeric so CLI args are unambiguously id-or-name.
const isNumeric = (s) => /^\d+$/.test(s);

const DESCRIPTION_LIMIT = 280;

// The name is permanent, so the description carries everything about a room that
// might need to change. Kept short on purpose: it is a label, not a charter.
const validateDescription = (description) => {
	if (description == null) return null;
	if (typeof description !== "string")
		return { error: "description must be a string", status: 400 };
	if (description.length > DESCRIPTION_LIMIT)
		return { error: `description exceeds ${DESCRIPTION_LIMIT} characters`, status: 400 };
	return null;
};

export const createRoom = (db, name, description) => {
	if (typeof name !== "string" || !name.trim())
		return { error: "name required", status: 400 };
	if (isNumeric(name)) return { error: "name must not be numeric", status: 400 };

	const invalid = validateDescription(description);
	if (invalid) return invalid;

	const existing = db.prepare("SELECT id FROM rooms WHERE name = ?").get(name);
	if (existing) return { error: "room name taken", status: 409 };

	const created_at = iso();
	const { lastInsertRowid } = db
		.prepare("INSERT INTO rooms (name, description, created_at) VALUES (?, ?, ?)")
		.run(name, description ?? null, created_at);
	return {
		room: {
			id: Number(lastInsertRowid),
			name,
			description: description ?? null,
			created_at,
		},
	};
};

// Explicit null clears it; omitting the field entirely is an error rather than a
// silent clear, so a caller that forgot to send it doesn't wipe the room's label.
export const describeRoom = (db, room, description) => {
	if (description === undefined)
		return { error: "description required", status: 400 };
	const invalid = validateDescription(description);
	if (invalid) return invalid;

	db.prepare("UPDATE rooms SET description = ? WHERE id = ?").run(
		description ?? null,
		room.id,
	);
	return { room: { ...room, description: description ?? null } };
};

export const listRooms = (db) =>
	db
		.prepare(`
			SELECT r.id, r.name, r.description, r.created_at,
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
