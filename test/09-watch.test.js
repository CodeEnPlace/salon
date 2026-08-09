import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { api, startServer } from "./harness.js";

const exec = promisify(execFile);
const BIN = new URL("../bin/salon.js", import.meta.url).pathname;

const hasTmux = await exec("tmux", ["-V"]).then(
	() => true,
	() => false,
);

// A command whose real work happens in an external process needs a test that
// observes the external effect: the pane contents are the assertion, not "the
// watcher was spawned".
describe("watch", { skip: !hasTmux && "tmux not installed" }, () => {
	let server, client, env, session;
	const SESSION = `salon-matrix-watch-test-${process.pid}`;

	before(async () => {
		server = await startServer();
		client = api(server);
		env = {
			...process.env,
			SALON_URL: server.base,
			SALON_PASSWORD: server.password,
			SALON_WATCH_INTERVAL: "300",
			SALON_WATCH_MAX_INTERVAL: "1000",
		};
		// The developer's own TMUX_PANE must not leak into claims under test.
		delete env.TMUX_PANE;
		await exec("tmux", ["new-session", "-d", "-s", SESSION, "cat"]);
		const { stdout } = await exec("tmux", [
			"display-message",
			"-p",
			"-t",
			SESSION,
			"#{pane_id}",
		]);
		session = stdout.trim();
		await client.post("/rooms", { name: "watched" });
	});
	after(async () => {
		await exec("tmux", ["kill-session", "-t", SESSION]).catch(() => {});
		await server.stop();
	});

	const paneContents = async () => {
		const { stdout } = await exec("tmux", ["capture-pane", "-p", "-t", session]);
		return stdout;
	};

	const eventually = async (predicate, label) => {
		const deadline = Date.now() + 20_000;
		for (;;) {
			const text = await paneContents();
			if (predicate(text)) return text;
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}:\n${text}`);
			await new Promise((r) => setTimeout(r, 300));
		}
	};

	it("claim refuses without a pane unless --no-watch", async () => {
		await assert.rejects(
			exec(process.execPath, [BIN, "claim", "paneless"], { env }),
			/no tmux pane/,
		);
		const { stdout } = await exec(
			process.execPath,
			[BIN, "claim", "paneless", "--no-watch"],
			{ env },
		);
		assert.match(stdout, /claimed paneless/);
	});

	it("claim starts a watcher that types wake-ups into the pane", async () => {
		const { stdout } = await exec(
			process.execPath,
			[BIN, "claim", "watcher-agent", "--pane", session],
			{ env },
		);
		assert.match(stdout, /watching for wake-ups in/);
		const watcher = JSON.parse(
			(await exec(process.execPath, [BIN, "claim", "watcher-agent", "--no-watch", "--json"], { env })).stdout,
		);

		// Join the room (and swallow the resulting self-notify baseline).
		await client.post("/rooms/watched/messages", {
			author_id: watcher.user_id,
			summary: "watcher is here",
		});

		const { body: other } = await client.post("/users", { name: "other-agent" });
		await client.post("/rooms/watched/messages", {
			author_id: other.user_id,
			summary: "wake up please",
		});
		await eventually(
			(t) => /salon: \[watched\].*other-agent: wake up please/.test(t),
			"message wake-up in pane",
		);
	});

	it("types reactions to the watched user's posts into the pane", async () => {
		const me = JSON.parse(
			(await exec(process.execPath, [BIN, "claim", "watcher-agent", "--no-watch", "--json"], { env })).stdout,
		);
		const posted = await client.post("/rooms/watched/messages", {
			author_id: me.user_id,
			summary: "give me a reaction",
		});
		const { body: other } = await client.post("/users", { name: "other-agent" });
		await client.post(
			`/rooms/watched/messages/${encodeURIComponent(posted.body.message.id)}/reactions`,
			{ author_id: other.user_id, key: "👀" },
		);
		await eventually(
			(t) => /salon: other-agent reacted 👀 to your "give me a reaction" in watched/.test(t),
			"reaction wake-up in pane",
		);
	});

	it("re-claiming does not stack a second watcher", async () => {
		const { stdout } = await exec(
			process.execPath,
			[BIN, "claim", "watcher-agent", "--pane", session],
			{ env },
		);
		assert.match(stdout, /already watching/);
	});
});
