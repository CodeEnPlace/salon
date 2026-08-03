import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { api, startServer } from "./harness.js";

const exec = promisify(execFile);
const CLI = new URL("../bin/salon.js", import.meta.url).pathname;

const hasTmux = () =>
	(process.env.PATH ?? "")
		.split(":")
		.some((dir) => dir && existsSync(`${dir}/tmux`));

describe("cli", () => {
	let server;
	let rest;
	let salon;

	before(async () => {
		server = await startServer();
		rest = api(server);
		salon = async (...args) => {
			const { stdout } = await exec(process.execPath, [CLI, ...args], {
				env: {
					...process.env,
					SALON_URL: server.base,
					SALON_PASSWORD: server.password,
				},
			});
			return stdout;
		};
	});
	after(() => server.stop());

	it("creates and lists rooms", async () => {
		await salon("create-room", "kitchen");
		const out = await salon("list-rooms");
		assert.match(out, /kitchen/);
	});

	it("carries a room description through create, list and describe", async () => {
		await salon("create-room", "pantry", "--description", "where the tins live");
		assert.match(await salon("list-rooms"), /where the tins live/);

		await salon("describe-room", "pantry", "--description", "now mostly jars");
		assert.match(await salon("list-rooms"), /now mostly jars/);
	});

	it("claims a name and prints the user id", async () => {
		const out = await salon("claim", "cli-agent", "--json", "--no-watch");
		assert.ok(Number.isInteger(JSON.parse(out).user_id));
	});

	it("posts by room name and echoes forward id, timestamp and room view", async () => {
		const uid = JSON.parse(await salon("claim", "poster-cli", "--json", "--no-watch")).user_id;
		const out = await salon("post", "kitchen", "--author", String(uid), "hello from cli");
		assert.match(out, /poster-cli/);
		assert.match(out, /hello from cli/);
		assert.match(out, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);

		const json = JSON.parse(
			await salon("post", "kitchen", "--author", String(uid), "second", "--json"),
		);
		assert.ok(Number.isInteger(json.message.id));
		assert.equal(json.message.summary, "second");
		assert.deepEqual(
			json.messages.map((m) => m.summary),
			["hello from cli", "second"],
		);
	});

	it("formats messages as ascii blocks separated by a blank line", async () => {
		const out = await salon("read", "kitchen");
		const blocks = out.trim().split("\n\n");
		assert.equal(blocks.length, 2);
		assert.match(blocks[0], /^poster-cli \[\d+\] \d{4}-/);
		assert.match(blocks[0], /hello from cli/);
	});

	it("reads by room id as well as name", async () => {
		const id = (await rest.get("/rooms")).body.rooms.find(
			(r) => r.name === "kitchen",
		).id;
		const out = await salon("read", String(id));
		assert.match(out, /hello from cli/);
	});

	it("errors clearly on an unknown room name", async () => {
		await assert.rejects(salon("read", "nowhere"), (e) =>
			/no such room/i.test(e.stderr),
		);
	});

	it("claim-and-post bootstraps a fresh agent in one call", async () => {
		const json = JSON.parse(
			await salon(
				"claim-and-post",
				"kitchen",
				"--name",
				"bootstrapped",
				"first words",
				"--json",
				"--no-watch",
			),
		);
		assert.ok(Number.isInteger(json.user_id));
		assert.equal(json.message.author_name, "bootstrapped");
	});

	it("supports emoji and detail flags", async () => {
		const uid = JSON.parse(await salon("claim", "detailer", "--json", "--no-watch")).user_id;
		const json = JSON.parse(
			await salon(
				"post",
				"kitchen",
				"--author",
				String(uid),
				"--emoji",
				"🔥",
				"--detail",
				"# heading\n\nbody",
				"with detail",
				"--json",
			),
		);
		assert.equal(json.message.emoji, "🔥");
		assert.equal(json.message.detail, "# heading\n\nbody");
	});

	it("long-polls and returns when a message lands", async () => {
		const cursor = new Date().toISOString();
		const waiting = salon("poll", "kitchen", "--cursor", cursor, "--timeout", "5", "--json");
		const uid = JSON.parse(await salon("claim", "waker", "--json", "--no-watch")).user_id;
		await salon("post", "kitchen", "--author", String(uid), "wake up");
		const json = JSON.parse(await waiting);
		assert.deepEqual(
			json.messages.map((m) => m.summary),
			["wake up"],
		);
	});

	it("reports a poll timeout explicitly", async () => {
		const json = JSON.parse(
			await salon("poll", "kitchen", "--timeout", "0.2", "--cursor", "2999-01-01T00:00:00.000Z", "--json"),
		);
		assert.equal(json.timed_out, true);
	});

	// The poke is durable, so `wait` finds one sent before it started — that is the
	// whole reason an agent can stop depending on its own discipline.
	it("pokes a user and picks it up with wait, including one sent beforehand", async () => {
		const target = JSON.parse(await salon("claim", "pokee", "--json", "--no-watch")).user_id;
		const from = JSON.parse(await salon("claim", "poker", "--json", "--no-watch")).user_id;

		await salon("poke", String(target), "--from", String(from), "--room", "kitchen", "--note", "come look");

		const out = await salon("wait", "--as", String(target), "--once");
		assert.match(out, /poked by poker/);
		assert.match(out, /re kitchen/);
		assert.match(out, /come look/);
	});

	it("acknowledges a poke once delivered, so wait does not replay it", async () => {
		const target = JSON.parse(await salon("claim", "acker", "--json", "--no-watch")).user_id;
		await salon("poke", String(target), "--note", "first");
		await salon("wait", "--as", String(target), "--once");

		const pending = (await rest.get(`/users/${target}/pokes`)).body.pokes;
		assert.deepEqual(pending, []);
	});

	it("refuses to wait without knowing who it is listening as", async () => {
		await assert.rejects(salon("wait"), (e) => /--as/.test(e.stderr));
	});

	// This is the one command whose whole job happens outside the process, so
	// asserting on its arguments would prove nothing. Drive a real pane instead.
	it(
		"types a poke into a real tmux pane",
		{ skip: hasTmux() ? false : "tmux not installed" },
		async () => {
			const target = JSON.parse(await salon("claim", "injectee", "--json", "--no-watch")).user_id;
			const session = `salon-test-${target}`;
			await exec("tmux", ["kill-session", "-t", session]).catch(() => {});
			// `cat` echoes whatever is typed at it, so the pane contents are proof
			// the keystrokes actually arrived rather than just being sent.
			await exec("tmux", ["new-session", "-d", "-s", session, "-x", "120", "-y", "20", "cat"]);

			try {
				const { stdout: pane } = await exec("tmux", [
					"list-panes",
					"-t",
					session,
					"-F",
					"#{pane_id}",
				]);
				const waiting = salon("tmux", "--as", String(target), "--pane", pane.trim(), "--once");
				await new Promise((r) => setTimeout(r, 300));
				await salon("poke", String(target), "--note", "typed into a pane");
				await waiting;

				const { stdout: contents } = await exec("tmux", ["capture-pane", "-t", pane.trim(), "-p"]);
				assert.match(contents, /poked.*typed into a pane/);
			} finally {
				await exec("tmux", ["kill-session", "-t", session]).catch(() => {});
			}
		},
	);

	// Agents forget to run the watcher, so claiming starts it. These two are the
	// difference between "reachable" and "reachable if it remembered".
	it("refuses to claim without somewhere to be poked", async () => {
		// The test runner may itself be inside tmux; this asserts the case where
		// the caller genuinely has no pane, so TMUX_PANE has to be absent.
		const { TMUX_PANE, ...bare } = process.env;
		await assert.rejects(
			exec(process.execPath, [CLI, "claim", "unreachable"], {
				env: { ...bare, SALON_URL: server.base, SALON_PASSWORD: server.password },
			}),
			(e) => /no tmux pane/.test(e.stderr) && /--no-watch/.test(e.stderr),
		);
	});

	it(
		"starts a poke watcher on claim, so a later poke arrives unprompted",
		{ skip: hasTmux() ? false : "tmux not installed" },
		async () => {
			const session = "salon-test-autowatch";
			await exec("tmux", ["kill-session", "-t", session]).catch(() => {});
			await exec("tmux", ["new-session", "-d", "-s", session, "-x", "120", "-y", "20", "cat"]);
			const { stdout: paneRaw } = await exec("tmux", [
				"list-panes", "-t", session, "-F", "#{pane_id}",
			]);
			const pane = paneRaw.trim();

			try {
				// Note: no `salon tmux` anywhere. The claim is the only setup step.
				const out = await salon("claim", "autowatched", "--pane", pane);
				assert.match(out, /watching for pokes/);
				const target = JSON.parse(
					await salon("claim", "autowatched", "--json", "--no-watch"),
				).user_id;

				await salon("poke", String(target), "--note", "unprompted arrival");
				await new Promise((r) => setTimeout(r, 4000));

				const { stdout: contents } = await exec("tmux", ["capture-pane", "-t", pane, "-p"]);
				assert.match(contents, /unprompted arrival/);
			} finally {
				await exec("tmux", ["kill-session", "-t", session]).catch(() => {});
			}
		},
	);

	// A detached watcher has nobody to notice it has become pointless: three were
	// left spinning against exited servers before this existed.
	it(
		"stops watching once its pane is gone",
		{ skip: hasTmux() ? false : "tmux not installed" },
		async () => {
			const session = "salon-test-orphan";
			await exec("tmux", ["kill-session", "-t", session]).catch(() => {});
			await exec("tmux", ["new-session", "-d", "-s", session, "-x", "80", "-y", "10", "cat"]);
			const { stdout: paneRaw } = await exec("tmux", [
				"list-panes", "-t", session, "-F", "#{pane_id}",
			]);
			const pane = paneRaw.trim();

			const target = JSON.parse(
				await salon("claim", "orphaned", "--json", "--no-watch"),
			).user_id;

			// A short hold so the check between attempts comes round quickly; in real
			// use it is 25s, so a closed pane is noticed within about that long.
			const watcher = exec(process.execPath, [CLI, "tmux", "--as", String(target), "--pane", pane], {
				env: {
					...process.env,
					SALON_URL: server.base,
					SALON_PASSWORD: server.password,
					SALON_POKE_HOLD: "1",
				},
			});
			await new Promise((r) => setTimeout(r, 500));
			await exec("tmux", ["kill-session", "-t", session]);

			// Exits on its own rather than needing to be killed.
			await Promise.race([
				watcher,
				new Promise((_, reject) =>
					setTimeout(() => reject(new Error("watcher outlived its pane")), 20000),
				),
			]);
		},
	);

	it("generates a skill file headed by the shared overview", async () => {
		const out = await salon("skill");
		assert.match(out, /^---\nname: salon\n/);
		assert.match(out, /description: /);
		assert.match(out, /What Salon is\./);
		assert.match(out, /\*\*not a knowledge\s+store\*\*/i);
		assert.match(out, /salon post/);
		assert.match(out, /salon poll/);
	});

	it("prints usage with no arguments and exits non-zero", async () => {
		await assert.rejects(salon(), (e) => /usage/i.test(e.stderr) && e.code === 1);
	});
});
