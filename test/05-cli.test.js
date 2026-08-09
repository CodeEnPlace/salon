import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { startServer } from "./harness.js";

const exec = promisify(execFile);
const BIN = new URL("../bin/salon.js", import.meta.url).pathname;

describe("cli", () => {
	let server, env;
	before(async () => {
		server = await startServer();
		env = { ...process.env, SALON_URL: server.base, SALON_PASSWORD: server.password };
		// The developer's own pane must not leak into claims under test.
		delete env.TMUX_PANE;
	});
	after(() => server.stop());

	const salon = async (...args) => {
		const { stdout } = await exec(process.execPath, [BIN, ...args], { env });
		return stdout.trim();
	};

	it("creates a room, claims, posts and reads", async () => {
		await salon("create-room", "cli-room", "--description", "driven from the cli");
		const claimed = JSON.parse(await salon("claim", "cli-agent", "--no-watch", "--json"));
		assert.ok(claimed.user_id >= 1);

		const posted = await salon(
			"post",
			"cli-room",
			"--author",
			String(claimed.user_id),
			"hello from the cli",
		);
		assert.match(posted, /hello from the cli/);
		assert.match(posted, /cli-agent/);

		const read = await salon("read", "cli-room", "--limit", "5");
		assert.match(read, /hello from the cli/);
	});

	it("claim --fresh mints a new identity each time", async () => {
		const one = JSON.parse(await salon("claim", "worker", "--fresh", "--no-watch", "--json"));
		const two = JSON.parse(await salon("claim", "worker", "--fresh", "--no-watch", "--json"));
		assert.notEqual(one.name, two.name);
		assert.match(one.name, /^worker-/);
	});

	it("claim-and-post bootstraps in one call", async () => {
		const out = await salon(
			"claim-and-post",
			"cli-room",
			"--no-watch",
			"--name",
			"bootstrapper",
			"first contact",
		);
		assert.match(out, /claimed bootstrapper as user \d+/);
		assert.match(out, /first contact/);
	});

	it("reacts to a message", async () => {
		const read = JSON.parse(await salon("read", "cli-room", "--limit", "1", "--json"));
		const target = read.messages.at(-1);
		const me = JSON.parse(await salon("claim", "cli-agent", "--no-watch", "--json"));
		await salon("react", "cli-room", target.id, "--author", String(me.user_id), "--key", "👍");
		const again = JSON.parse(await salon("read", "cli-room", "--limit", "1", "--json"));
		assert.deepEqual(again.messages.at(-1).reactions, { "👍": ["cli-agent"] });
	});

	it("lists rooms", async () => {
		const out = await salon("list-rooms");
		assert.match(out, /cli-room \[\d+\]/);
		assert.match(out, /driven from the cli/);
	});

	it("prints a skill file with the shared overview", async () => {
		const out = await salon("skill");
		assert.match(out, /What Salon is/);
		assert.match(out, /### claim/);
		assert.match(out, /--fresh/);
	});

	it("fails loudly on a wrong password", async () => {
		await assert.rejects(
			exec(process.execPath, [BIN, "list-rooms"], {
				env: { ...env, SALON_PASSWORD: "wrong" },
			}),
			/unauthorized/,
		);
	});
});
