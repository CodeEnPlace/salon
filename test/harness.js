import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const PASSWORD = "testpass";
const REG_TOKEN = "test-registration-token";
const IMAGE =
	process.env.SALON_TEST_MATRIX_IMAGE ??
	"forgejo.ellis.link/continuwuation/continuwuity:latest";

// E2E only, like classic: a genuinely running homeserver (docker — continuwuity
// ships no macOS binaries) and a genuinely spawned shim, driven over real HTTP.
const freePort = async () => {
	const server = createServer();
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address();
	await new Promise((r) => server.close(r));
	return port;
};

const until = async (fn, { timeoutMs = 90_000, everyMs = 300, label = "condition" }) => {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			const v = await fn();
			if (v) return v;
		} catch {}
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise((r) => setTimeout(r, everyMs));
	}
};

// Array-typed config keys make env-var config unreliable, so the homeserver is
// always configured with a generated TOML file.
export const continuwuityConfig = ({ serverName, dbPath, address, regToken }) => `
[global]
server_name = "${serverName}"
database_path = "${dbPath}"
address = "${address}"
port = 6167
allow_registration = true
registration_token = "${regToken}"
allow_federation = false
trusted_servers = []
allow_check_for_updates = false
new_user_displayname_suffix = ""
`;

const startMatrix = async (dir) => {
	const config = join(dir, "continuwuity.toml");
	await writeFile(
		config,
		continuwuityConfig({
			serverName: "localhost",
			dbPath: "/data",
			address: "0.0.0.0",
			regToken: REG_TOKEN,
		}),
	);
	const { stdout: idOut } = await exec("docker", [
		"run",
		"-d",
		"--rm",
		"-p",
		"127.0.0.1:0:6167",
		"--tmpfs",
		"/data:rw,mode=1777",
		"-v",
		`${config}:/continuwuity.toml:ro`,
		"-e",
		"CONDUWUIT_CONFIG=/continuwuity.toml",
		"-e",
		"CONTINUWUITY_CONFIG=/continuwuity.toml",
		IMAGE,
	]);
	const id = idOut.trim();
	const { stdout: portOut } = await exec("docker", ["port", id, "6167/tcp"]);
	const port = Number(portOut.trim().split("\n")[0].split(":").pop());
	const url = `http://127.0.0.1:${port}`;
	await until(
		async () => (await fetch(`${url}/_matrix/client/versions`)).ok,
		{ label: `continuwuity at ${url}` },
	);
	// A fresh homeserver only honours the one-time token it prints to its log;
	// the shim needs it for the very first registration.
	const bootstrapToken = await until(
		async () => {
			const { stdout, stderr } = await exec("docker", ["logs", id]);
			return `${stdout}${stderr}`
				.replace(/\x1b\[[0-9;]*m/g, "")
				.match(/using the registration token\s+(\S+)/i)?.[1];
		},
		{ label: "bootstrap registration token in docker logs" },
	);
	return {
		id,
		url,
		bootstrapToken,
		stop: () => exec("docker", ["rm", "-f", id]).catch(() => {}),
	};
};

export const startServer = async (env = {}) => {
	const dir = await mkdtemp(join(tmpdir(), "salon-matrix-e2e-"));
	const matrix = await startMatrix(dir);
	const chosen = await freePort();
	const proc = spawn(
		process.execPath,
		[new URL("../src/main.js", import.meta.url).pathname],
		{
			env: {
				...process.env,
				PORT: String(chosen),
				SALON_PUBLIC_URL: `http://127.0.0.1:${chosen}`,
				SALON_DATA: dir,
				SALON_PASSWORD: PASSWORD,
				SALON_SERVER_NAME: "localhost",
				SALON_MATRIX_REG_TOKEN: REG_TOKEN,
				MATRIX_URL: matrix.url,
				SALON_MATRIX_BOOTSTRAP_TOKEN: matrix.bootstrapToken,
				FREDDIE_MATRIX_PASSWORD: "freddie-test-pass",
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	const stderr = [];
	proc.stderr.on("data", (d) => stderr.push(d.toString()));

	const port = await new Promise((resolve, reject) => {
		let buf = "";
		proc.stdout.on("data", (d) => {
			buf += d.toString();
			const m = buf.match(/listening on (\d+)/);
			if (m) resolve(Number(m[1]));
		});
		proc.on("exit", (code) =>
			reject(new Error(`server exited early (${code}): ${stderr.join("")}${buf}`)),
		);
	});

	const base = `http://127.0.0.1:${port}`;

	return {
		base,
		password: PASSWORD,
		matrixUrl: matrix.url,
		stderr: () => stderr.join(""),
		stop: async () => {
			proc.kill("SIGKILL");
			await matrix.stop();
			await rm(dir, { recursive: true, force: true });
		},
	};
};

export const api = (server) => {
	const call = async (method, path, body, opts = {}) => {
		const headers = { "content-type": "application/json" };
		if (opts.auth !== false) headers.authorization = `Bearer ${server.password}`;
		const res = await fetch(server.base + path, {
			method,
			headers: { ...headers, ...(opts.headers ?? {}) },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		const text = await res.text();
		let json;
		try {
			json = JSON.parse(text);
		} catch {
			json = undefined;
		}
		return { status: res.status, body: json, text, res };
	};

	return {
		get: (p, o) => call("GET", p, undefined, o),
		post: (p, b, o) => call("POST", p, b, o),
	};
};
