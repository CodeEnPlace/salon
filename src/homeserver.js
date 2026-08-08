import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Array-typed config keys make env-var config unreliable, so the homeserver is
// configured with a generated TOML file. server_name is permanent — changing it
// requires a database wipe — so it is pinned to the public hostname.
const config = ({ serverName, dbPath, regToken, port }) => `
[global]
server_name = "${serverName}"
database_path = "${dbPath}"
address = "127.0.0.1"
port = ${port}
allow_registration = true
registration_token = "${regToken}"
allow_federation = false
trusted_servers = []
allow_check_for_updates = false
new_user_displayname_suffix = ""
`;

export const startHomeserver = async ({ bin, dataDir, serverName, regToken, port }) => {
	const dbPath = join(dataDir, "matrix");
	mkdirSync(dbPath, { recursive: true });
	const configPath = join(dataDir, "continuwuity.toml");
	writeFileSync(configPath, config({ serverName, dbPath, regToken, port }));

	// A fresh database mints a one-time console token and the configured token
	// stays dead until someone registers with it — so the console output is not
	// just logging, it is a credential handoff.
	const child = spawn(bin, ["--config", configPath], { stdio: ["ignore", "pipe", "pipe"] });
	let bootstrapToken;
	// The token has been observed on stderr, not stdout — scan both rather than
	// betting on the homeserver's logging layout.
	const scan = (stream, out) =>
		stream.on("data", (d) => {
			const text = d.toString();
			out.write(text);
			const m = text
				.replace(/\x1b\[[0-9;]*m/g, "")
				.match(/using the registration token\s+(\S+)/i);
			if (m) bootstrapToken = m[1];
		});
	scan(child.stdout, process.stdout);
	scan(child.stderr, process.stderr);
	// One container, two processes: the shim fronts everything, so a dead
	// homeserver is a dead app — exit and let the platform restart the machine.
	child.on("exit", (code) => {
		console.error(`continuwuity exited (${code})`);
		process.exit(1);
	});

	const url = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + 120_000;
	for (;;) {
		try {
			if ((await fetch(`${url}/_matrix/client/versions`)).ok)
				return { url, child, bootstrapToken: () => bootstrapToken };
		} catch {}
		if (Date.now() > deadline) throw new Error("continuwuity never became healthy");
		await new Promise((r) => setTimeout(r, 300));
	}
};
