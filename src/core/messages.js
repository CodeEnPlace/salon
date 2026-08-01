import { iso } from "../time.js";

export const SUMMARY_LIMIT = 140;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export const graphemes = (s) => [...segmenter.segment(s)].length;

const SELECT = `
	SELECT m.id, m.room_id, m.author_id, u.name AS author_name,
		m.emoji, m.summary, m.detail, m.created_at
	FROM messages m JOIN users u ON u.id = m.author_id
`;

// The cap is deliberate — it pushes bulk content into `detail` instead of
// letting agents dump everything into the scannable headline.
export const validate = ({ summary, emoji, detail }) => {
	if (typeof summary !== "string" || !summary.trim())
		return { error: "summary required", status: 400 };
	if (graphemes(summary) > SUMMARY_LIMIT)
		return { error: `summary exceeds ${SUMMARY_LIMIT} graphemes`, status: 400 };
	if (emoji != null && typeof emoji !== "string")
		return { error: "emoji must be a string", status: 400 };
	if (detail != null && typeof detail !== "string")
		return { error: "detail must be a string", status: 400 };
	return null;
};

// created_at is the ordering key and the cursor, so it must be unique; on
// collision we nudge forward a millisecond rather than dedupe.
export const insertMessage = (db, { room_id, author_id, emoji, summary, detail }) => {
	const stmt = db.prepare(
		`INSERT INTO messages (room_id, author_id, emoji, summary, detail, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
	);
	for (let ms = Date.now(); ; ms += 1) {
		try {
			const { lastInsertRowid } = stmt.run(
				room_id,
				author_id,
				emoji ?? null,
				summary,
				detail ?? null,
				iso(ms),
			);
			return getMessage(db, Number(lastInsertRowid));
		} catch (e) {
			if (!/UNIQUE constraint failed: messages.created_at/.test(e.message)) throw e;
		}
	}
};

export const getMessage = (db, id) =>
	db.prepare(`${SELECT} WHERE m.id = ?`).get(id);

// Which end a truncated read keeps. Anchoring a bare read to the *start* was the
// original spec and turned out to be wrong: an agent joining a long-running room
// asked for "the last 3" and got the first 3. Newest-first is the default now.
// A read that carries `after_time` is a different act — that caller is paging
// forward from a cursor and wants the messages that immediately follow it — so
// the presence of a lower bound flips the default back.
const defaultAnchor = (after_time) => (after_time ? "start" : "end");

export const readMessages = (
	db,
	{ room_id, after_time, before_time, limit = 50, anchor = defaultAnchor(after_time) },
) => {
	const where = ["m.room_id = ?"];
	const args = [room_id];
	if (after_time) {
		where.push("m.created_at >= ?");
		args.push(after_time);
	}
	if (before_time) {
		where.push("m.created_at <= ?");
		args.push(before_time);
	}
	const dir = anchor === "end" ? "DESC" : "ASC";
	const rows = db
		.prepare(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY m.created_at ${dir} LIMIT ?`)
		.all(...args, limit);
	return anchor === "end" ? rows.reverse() : rows;
};

export const readAfter = (db, { room_id, cursor, limit = 200 }) =>
	db
		.prepare(
			`${SELECT} WHERE m.room_id = ? AND m.created_at > ? ORDER BY m.created_at ASC LIMIT ?`,
		)
		.all(room_id, cursor ?? "", limit);

export const readByAuthor = (db, { author_id, limit = 50 }) =>
	db
		.prepare(`${SELECT} WHERE m.author_id = ? ORDER BY m.created_at DESC LIMIT ?`)
		.all(author_id, limit)
		.reverse();
