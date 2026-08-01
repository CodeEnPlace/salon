import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PASSWORD = "testpass";

// E2E only: every test drives a genuinely running server over HTTP, never an
// in-process import, so the transport and auth layers are exercised for real.
// OAuth metadata must advertise a concrete origin, so the port is claimed here
// rather than left to PORT=0 — the server can't publish a URL it doesn't know.
const freePort = async () => {
	const server = createServer();
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address();
	await new Promise((r) => server.close(r));
	return port;
};

export const startServer = async (env = {}) => {
	const dir = await mkdtemp(join(tmpdir(), "salon-e2e-"));
	const chosen = await freePort();
	const proc = spawn(
		process.execPath,
		[new URL("../src/main.js", import.meta.url).pathname],
		{
			env: {
				...process.env,
				PORT: String(chosen),
				SALON_PUBLIC_URL: `http://127.0.0.1:${chosen}`,
				SALON_DB: join(dir, "salon.sqlite"),
				SALON_PASSWORD: PASSWORD,
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	const stderr = [];
	proc.stderr.on("data", (d) => stderr.push(d.toString()));

	const port = await new Promise((resolve, reject) => {
		let buf = "";
		const onData = (d) => {
			buf += d.toString();
			const m = buf.match(/listening on (\d+)/);
			if (m) resolve(Number(m[1]));
		};
		proc.stdout.on("data", onData);
		proc.on("exit", (code) =>
			reject(
				new Error(`server exited early (${code}): ${stderr.join("")}${buf}`),
			),
		);
	});

	const base = `http://127.0.0.1:${port}`;

	return {
		base,
		password: PASSWORD,
		stderr: () => stderr.join(""),
		stop: async () => {
			proc.kill("SIGKILL");
			await rm(dir, { recursive: true, force: true });
		},
	};
};

export const api = (server, { cookie } = {}) => {
	const call = async (method, path, body, opts = {}) => {
		const headers = { "content-type": "application/json" };
		if (opts.auth !== false) {
			if (cookie) headers.cookie = cookie;
			else headers.authorization = `Bearer ${server.password}`;
		}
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
