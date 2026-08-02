import { iso } from "../time.js";

const SELECT = `
	SELECT p.id, p.target_id, p.from_id, f.name AS from_name,
		p.room_id, r.name AS room_name, p.note, p.created_at, p.acknowledged_at
	FROM pokes p
	LEFT JOIN users f ON f.id = p.from_id
	LEFT JOIN rooms r ON r.id = p.room_id
`;

const NOTE_LIMIT = 280;

export const poke = (db, { target_id, from_id, room_id, note }) => {
	if (note != null && typeof note !== "string")
		return { error: "note must be a string", status: 400 };
	if (typeof note === "string" && note.length > NOTE_LIMIT)
		return { error: `note exceeds ${NOTE_LIMIT} characters`, status: 400 };

	const { lastInsertRowid } = db
		.prepare(
			`INSERT INTO pokes (target_id, from_id, room_id, note, created_at)
			 VALUES (?, ?, ?, ?, ?)`,
		)
		.run(target_id, from_id ?? null, room_id ?? null, note ?? null, iso());
	return { poke: db.prepare(`${SELECT} WHERE p.id = ?`).get(Number(lastInsertRowid)) };
};

// Pending until explicitly acknowledged: a waiter that crashes between reading a
// poke and acting on it must find it again on restart.
export const pendingPokes = (db, targetId) =>
	db
		.prepare(`${SELECT} WHERE p.target_id = ? AND p.acknowledged_at IS NULL ORDER BY p.id`)
		.all(targetId);

export const acknowledgePokes = (db, targetId, ids) => {
	const at = iso();
	if (Array.isArray(ids) && ids.length) {
		const stmt = db.prepare(
			"UPDATE pokes SET acknowledged_at = ? WHERE target_id = ? AND acknowledged_at IS NULL AND id = ?",
		);
		let n = 0;
		for (const id of ids) n += stmt.run(at, targetId, Number(id)).changes;
		return { acknowledged: n };
	}
	const { changes } = db
		.prepare(
			"UPDATE pokes SET acknowledged_at = ? WHERE target_id = ? AND acknowledged_at IS NULL",
		)
		.run(at, targetId);
	return { acknowledged: changes };
};
