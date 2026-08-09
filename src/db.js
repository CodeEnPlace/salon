import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// The shim's sqlite holds only what Matrix cannot: the numeric-id space agents
// address each other by, cached homeserver credentials, and the OAuth tables for
// the MCP connector. All real data (messages, rooms, reactions) lives in the
// homeserver.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL UNIQUE,
	mxid TEXT NOT NULL UNIQUE,
	access_token TEXT,
	device_id TEXT,
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL UNIQUE,
	room_id TEXT NOT NULL UNIQUE,
	description TEXT,
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_clients (
	client_id TEXT PRIMARY KEY,
	client_secret TEXT,
	client_name TEXT,
	redirect_uris TEXT NOT NULL,
	metadata TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
	code TEXT PRIMARY KEY,
	client_id TEXT NOT NULL,
	redirect_uri TEXT NOT NULL,
	code_challenge TEXT NOT NULL,
	resource TEXT,
	scopes TEXT,
	expires_at INTEGER NOT NULL,
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
	token TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	client_id TEXT NOT NULL,
	resource TEXT,
	scopes TEXT,
	expires_at INTEGER,
	created_at TEXT NOT NULL
);
`;

export const openDb = (path) => {
	mkdirSync(dirname(path), { recursive: true });
	const db = new Database(path);
	db.pragma("journal_mode = WAL");
	db.pragma("foreign_keys = ON");
	db.exec(SCHEMA);
	// Reaction wake-ups ride a per-account sync cursor added after first deploy.
	try {
		db.exec("ALTER TABLE accounts ADD COLUMN sync_since TEXT");
	} catch {}
	return db;
};
