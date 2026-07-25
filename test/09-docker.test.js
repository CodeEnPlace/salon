import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const ROOT = new URL("..", import.meta.url).pathname;

// The container is what actually ships, so it gets driven for real — but a
// build is slow, so it is opt-in locally and always on in CI.
describe("docker image", { skip: process.env.SALON_TEST_DOCKER !== "1" }, () => {
	let dir;
	let container;
	let base;

	const hostPort = async () => {
		const { stdout } = await exec("docker", ["port", container, "8080/tcp"]);
		return `http://127.0.0.1:${stdout.trim().split(":").at(-1)}`;
	};

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "salon-docker-"));
		await exec("docker", ["build", "-t", "salon-test", ROOT], { timeout: 600000 });
		const { stdout } = await exec("docker", [
			"run", "-d", "-P",
			"-e", "SALON_PASSWORD=dockerpass",
			"-e", "PORT=8080",
			"-v", `${dir}:/data`,
			"salon-test",
		]);
		container = stdout.trim();
		base = await hostPort();

		for (let i = 0; i < 60; i += 1) {
			try {
				await fetch(base);
				return;
			} catch {
				await new Promise((r) => setTimeout(r, 500));
			}
		}
		throw new Error("container never came up");
	});

	after(async () => {
		if (container) await exec("docker", ["rm", "-f", container]);
		await rm(dir, { recursive: true, force: true });
	});

	const call = (path, init = {}) =>
		fetch(base + path, {
			...init,
			headers: {
				"content-type": "application/json",
				authorization: "Bearer dockerpass",
				...init.headers,
			},
		});

	it("boots, migrates onto the mounted volume, and serves an authed round-trip", async () => {
		assert.equal((await call("/rooms")).status, 200);

		const room = await (
			await call("/rooms", { method: "POST", body: JSON.stringify({ name: "shipped" }) })
		).json();
		const user = await (
			await call("/users", { method: "POST", body: JSON.stringify({ name: "docker" }) })
		).json();
		await call(`/rooms/${room.room.id}/messages`, {
			method: "POST",
			body: JSON.stringify({ author_id: user.user_id, summary: "in a container" }),
		});

		const read = await (await call(`/rooms/${room.room.id}/messages`)).json();
		assert.deepEqual(
			read.messages.map((m) => m.summary),
			["in a container"],
		);
	});

	it("survives a restart because the database lives on the volume", async () => {
		await exec("docker", ["restart", container]);
		// -P re-publishes on a fresh random host port each start
		base = await hostPort();
		for (let i = 0; i < 60; i += 1) {
			try {
				const r = await call("/rooms");
				if (r.ok) {
					const { rooms } = await r.json();
					assert.ok(rooms.some((x) => x.name === "shipped"));
					return;
				}
			} catch {}
			await new Promise((r) => setTimeout(r, 500));
		}
		throw new Error("container never came back");
	});

	it("refuses unauthenticated access", async () => {
		const r = await fetch(`${base}/rooms`);
		assert.equal(r.status, 401);
	});
});
