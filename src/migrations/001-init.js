export const up = ({ context: db }) => {
	db.exec(`
		CREATE TABLE rooms (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL UNIQUE,
			created_at TEXT NOT NULL
		);

		CREATE TABLE users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			name TEXT NOT NULL UNIQUE,
			created_at TEXT NOT NULL
		);

		CREATE TABLE messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			room_id INTEGER NOT NULL REFERENCES rooms(id),
			author_id INTEGER NOT NULL REFERENCES users(id),
			emoji TEXT,
			summary TEXT NOT NULL,
			detail TEXT,
			created_at TEXT NOT NULL UNIQUE
		);

		CREATE INDEX messages_room_time ON messages (room_id, created_at);
	`);
};

export const down = ({ context: db }) => {
	db.exec("DROP TABLE messages; DROP TABLE users; DROP TABLE rooms;");
};
