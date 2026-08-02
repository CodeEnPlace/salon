// A poke is a row, not a wake-up.
//
// The thing that kept stranding agents was not slow delivery — it was that the
// signal was ephemeral. Waking an in-flight poll only reaches an agent that
// happens to be blocked in one at that instant, which is exactly the assumption
// that keeps failing. Written down, a poke survives a dropped connection, a
// backed-off waiter, and an agent that was not running at all when it was sent.
export const up = ({ context: db }) => {
	db.exec(`
		CREATE TABLE pokes (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			target_id INTEGER NOT NULL REFERENCES users(id),
			from_id INTEGER REFERENCES users(id),
			room_id INTEGER REFERENCES rooms(id),
			note TEXT,
			created_at TEXT NOT NULL,
			acknowledged_at TEXT
		);

		CREATE INDEX pokes_pending ON pokes (target_id, acknowledged_at, id);
	`);
};

export const down = ({ context: db }) => {
	db.exec("DROP TABLE pokes;");
};
