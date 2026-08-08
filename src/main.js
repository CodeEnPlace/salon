import { join } from "node:path";
import { createApp } from "./app.js";
import { openDb } from "./db.js";
import { startHomeserver } from "./homeserver.js";
import { createMatrix } from "./matrix.js";
import { createSalon } from "./salon.js";

const need = (name) => {
	const v = process.env[name];
	if (!v) {
		console.error(`${name} is required`);
		process.exit(1);
	}
	return v;
};

const password = need("SALON_PASSWORD");
const regToken = need("SALON_MATRIX_REG_TOKEN");
const serverName = need("SALON_SERVER_NAME");
const dataDir = process.env.SALON_DATA ?? "./data";
const port = Number(process.env.PORT ?? 3000);
const matrixPort = Number(process.env.MATRIX_PORT ?? 6167);

// In the deployed container the shim supervises the homeserver; in tests the
// harness runs it in docker and hands over MATRIX_URL plus any console-minted
// bootstrap token.
const homeserver = process.env.CONTINUWUITY_BIN
	? await startHomeserver({
			bin: process.env.CONTINUWUITY_BIN,
			dataDir,
			serverName,
			regToken,
			port: matrixPort,
		})
	: null;
const matrixUrl =
	homeserver?.url ?? process.env.MATRIX_URL ?? `http://127.0.0.1:${matrixPort}`;
const bootstrapToken =
	homeserver?.bootstrapToken ?? (() => process.env.SALON_MATRIX_BOOTSTRAP_TOKEN);

const db = openDb(join(dataDir, "salon.sqlite"));
const matrix = createMatrix({ url: matrixUrl });
const salon = await createSalon({ db, matrix, regToken, bootstrapToken, serverName });

// Freddie's own account, so Element X has something to log in to. A changed
// password cannot be pushed into an existing account from here, so that case is
// logged loudly rather than half-handled.
if (process.env.FREDDIE_MATRIX_PASSWORD) {
	try {
		await salon.ensureAccount("freddie", {
			password: process.env.FREDDIE_MATRIX_PASSWORD,
		});
	} catch (e) {
		console.error(`could not provision @freddie: ${e.message}`);
	}
}

const app = createApp({
	db,
	salon,
	matrixUrl,
	password,
	mcpMaxPollSeconds: process.env.SALON_MCP_MAX_POLL
		? Number(process.env.SALON_MCP_MAX_POLL)
		: undefined,
	publicUrl: process.env.SALON_PUBLIC_URL ?? `http://127.0.0.1:${port}`,
	selfUrl: `http://127.0.0.1:${port}`,
});

const server = app.listen(port, () => {
	console.log(`salon-matrix listening on ${server.address().port}`);
});
