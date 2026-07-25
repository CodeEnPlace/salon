export const up = ({ context: db }) => {
	db.exec(`
		CREATE TABLE push_subscriptions (
			endpoint TEXT PRIMARY KEY,
			p256dh TEXT NOT NULL,
			auth TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
	`);
};

export const down = ({ context: db }) => {
	db.exec("DROP TABLE push_subscriptions;");
};
