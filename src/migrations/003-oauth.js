// Claude's hosted connector UI offers no place to type a bearer token, so the
// only way in for a phone is a real OAuth 2.1 handshake with dynamic client
// registration. These three tables are the whole of it: who registered, the
// short-lived codes they are mid-exchange on, and the tokens they hold.
export const up = ({ context: db }) => {
	db.exec(`
		CREATE TABLE oauth_clients (
			client_id TEXT PRIMARY KEY,
			client_secret TEXT,
			client_name TEXT,
			redirect_uris TEXT NOT NULL,
			metadata TEXT NOT NULL,
			created_at TEXT NOT NULL
		);

		CREATE TABLE oauth_codes (
			code TEXT PRIMARY KEY,
			client_id TEXT NOT NULL,
			redirect_uri TEXT NOT NULL,
			code_challenge TEXT NOT NULL,
			resource TEXT,
			scopes TEXT,
			expires_at INTEGER NOT NULL,
			created_at TEXT NOT NULL
		);

		CREATE TABLE oauth_tokens (
			token TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			client_id TEXT NOT NULL,
			resource TEXT,
			scopes TEXT,
			expires_at INTEGER,
			created_at TEXT NOT NULL
		);
	`);
};

export const down = ({ context: db }) => {
	db.exec(`
		DROP TABLE oauth_tokens;
		DROP TABLE oauth_codes;
		DROP TABLE oauth_clients;
	`);
};
