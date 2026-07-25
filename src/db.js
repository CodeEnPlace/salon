import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { Umzug } from "umzug";

// Umzug's built-in storages assume Sequelize/mongo; a table over better-sqlite3
// is a few lines and keeps the migration record on the durable volume itself.
const storage = (db) => ({
	logMigration: async ({ name }) => {
		db.prepare("INSERT INTO migrations (name) VALUES (?)").run(name);
	},
	unlogMigration: async ({ name }) => {
		db.prepare("DELETE FROM migrations WHERE name = ?").run(name);
	},
	executed: async () =>
		db
			.prepare("SELECT name FROM migrations ORDER BY name")
			.all()
			.map((r) => r.name),
});

export const openDb = async (path) => {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
	const db = new Database(path);
	db.pragma("journal_mode = WAL");
	db.pragma("foreign_keys = ON");
	db.exec("CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY)");

	const umzug = new Umzug({
		migrations: {
			glob: ["migrations/*.js", { cwd: new URL(".", import.meta.url).pathname }],
		},
		context: db,
		storage: storage(db),
		logger: undefined,
	});
	await umzug.up();

	return db;
};
