import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import cookieParser from "cookie-parser";
import express from "express";
import { createClient } from "./client.js";
import { createMcpServer } from "./mcp.js";
import { COOKIE, checkPassword, requireAuth } from "./auth.js";
import {
	insertMessage,
	readAfter,
	readByAuthor,
	readMessages,
	validate,
} from "./core/messages.js";
import { createRoom, listRooms, resolveRoom } from "./core/rooms.js";
import { DEFAULT_EXPIRY_MS, claim, getUser } from "./core/users.js";
import { createWaiters } from "./poll.js";
import { createPush } from "./push.js";
import { commit } from "./version.js";

const num = (v, fallback) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : fallback;
};

export const createApp = ({
	db,
	password,
	expiryMs = DEFAULT_EXPIRY_MS,
	push = createPush({ db }),
	mcpMaxPollSeconds = 240,
}) => {
	const waiters = createWaiters();
	const app = express();
	app.use(express.json({ limit: "1mb" }));
	app.use(cookieParser());

	// Only failures get logged: a healthy salon should be silent, so anything in
	// `fly logs` is something that actually went wrong.
	app.use((req, res, next) => {
		res.on("finish", () => {
			if (res.statusCode >= 400)
				console.error(`${res.statusCode} ${req.method} ${req.path}`);
		});
		next();
	});

	app.post("/session", (req, res) => {
		if (!checkPassword(req.body?.password, password))
			return res.status(401).json({ error: "unauthorized" });
		res.cookie(COOKIE, password, {
			httpOnly: true,
			sameSite: "lax",
			maxAge: 365 * 24 * 60 * 60 * 1000,
			secure: req.secure || req.get("x-forwarded-proto") === "https",
		});
		res.json({ ok: true });
	});

	// The shell (landing page, app JS, service worker) is inert static assets and
	// must be reachable to *offer* the password prompt; every data route below
	// this line is authed.
	app.use(express.static(new URL("../public", import.meta.url).pathname));
	app.use(
		"/vendor/marked.js",
		express.static(
			new URL("../node_modules/marked/lib/marked.esm.js", import.meta.url).pathname,
		),
	);

	app.use(requireAuth(password));

	// A PWA caches aggressively and updates invisibly; this is how you tell which
	// build the thing in your hand is actually running.
	app.get("/version", (_req, res) => res.json({ commit }));

	// The MCP surface as a network endpoint, so a hosted Claude client can reach
	// it — the stdio server in bin/ needs a shell on the same machine, which
	// rules out phones. Stateless: a fresh server and transport per request, so
	// there is no session table to leak across the two-machine deploy story.
	// It speaks to itself over REST like every other client (§9); `selfUrl` is
	// stamped on by main.js once the real port is known.
	app.post("/mcp", async (req, res) => {
		const server = createMcpServer({
			client: createClient({ url: req.app.locals.selfUrl, password }),
			maxPollSeconds: mcpMaxPollSeconds,
		});
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		res.on("close", () => {
			transport.close();
			server.close();
		});
		try {
			await server.connect(transport);
			await transport.handleRequest(req, res, req.body);
		} catch (e) {
			console.error("mcp", e.message);
			if (!res.headersSent) res.status(500).json({ error: "mcp transport failed" });
		}
	});

	app.get("/rooms", (_req, res) => res.json({ rooms: listRooms(db) }));

	app.post("/rooms", (req, res) => {
		const result = createRoom(db, req.body?.name);
		if (result.error)
			return res.status(result.status).json({ error: result.error });
		res.status(201).json(result);
	});

	app.post("/users", (req, res) => {
		const result = claim(db, req.body?.name, expiryMs);
		const { status = 200, error, ...rest } = result;
		res.status(status).json(error ? { error, ...rest } : rest);
	});

	app.get("/users/:id/messages", (req, res) => {
		const user = getUser(db, Number(req.params.id));
		if (!user) return res.status(404).json({ error: "no such user" });
		res.json({
			messages: readByAuthor(db, {
				author_id: user.id,
				limit: num(req.query.limit, 50),
			}),
		});
	});

	// Every new message wakes foreground pollers (§5); web push (§8) is a
	// separate channel bolted on here later.
	const announce = (room, message) => {
		waiters.wake(room.id);
		push.notify(room, message).catch((e) => console.error("push", e));
	};

	app.get("/push/key", (_req, res) => res.json({ public_key: push.publicKey }));

	app.post("/push/subscribe", (req, res) => {
		if (!push.save(req.body?.subscription ?? req.body))
			return res.status(400).json({ error: "invalid subscription" });
		res.status(201).json({ ok: true });
	});

	const withRoom = (req, res, next) => {
		const room = resolveRoom(db, req.params.room);
		if (!room) return res.status(404).json({ error: "no such room" });
		req.room = room;
		next();
	};

	// Its own endpoint, not a flag on the read: the comparison here is strictly
	// greater, so an honest cursor at the tip blocks instead of returning itself.
	app.get("/rooms/:room/poll", withRoom, async (req, res) => {
		const cursor = req.query.cursor ?? "";
		const timeoutMs = Math.min(num(req.query.timeout, 300) * 1000, 30 * 60 * 1000);
		const deadline = Date.now() + timeoutMs;

		for (;;) {
			const messages = readAfter(db, { room_id: req.room.id, cursor });
			if (messages.length) return res.json({ room: req.room, messages });
			const remaining = deadline - Date.now();
			if (remaining <= 0) return res.json({ room: req.room, timed_out: true });
			await waiters.wait(req.room.id, remaining);
			if (req.destroyed) return;
		}
	});

	app.get("/rooms/:room/messages", withRoom, (req, res) => {
		res.json({
			room: req.room,
			messages: readMessages(db, {
				room_id: req.room.id,
				after_time: req.query.after_time,
				before_time: req.query.before_time,
				limit: num(req.query.limit, 50),
			}),
		});
	});

	// One transaction: name check + user insert + first message. All-or-nothing,
	// so two agents racing for the same name can't half-succeed.
	app.post("/rooms/:room/messages/claim-and-post", withRoom, (req, res) => {
		const { name, emoji, summary, detail } = req.body ?? {};
		const invalid = validate({ summary, emoji, detail });
		if (invalid) return res.status(invalid.status).json({ error: invalid.error });

		let outcome;
		try {
			outcome = db.transaction(() => {
				const claimed = claim(db, name, expiryMs);
				if (claimed.error) throw Object.assign(new Error(claimed.error), claimed);
				const message = insertMessage(db, {
					room_id: req.room.id,
					author_id: claimed.user_id,
					emoji,
					summary,
					detail,
				});
				return { user_id: claimed.user_id, message };
			})();
			announce(req.room, outcome.message);
		} catch (e) {
			return res
				.status(e.status ?? 500)
				.json({ error: e.message, ...(e.user_id ? { user_id: e.user_id } : {}) });
		}

		res.status(201).json({
			room: req.room,
			...outcome,
			messages: readMessages(db, {
				room_id: req.room.id,
				limit: num(req.body?.limit, 20),
				anchor: "end",
			}),
		});
	});

	app.post("/rooms/:room/messages", withRoom, (req, res) => {
		const { author_id, emoji, summary, detail } = req.body ?? {};
		const invalid = validate({ summary, emoji, detail });
		if (invalid) return res.status(invalid.status).json({ error: invalid.error });
		if (!getUser(db, Number(author_id)))
			return res.status(400).json({ error: "no such author_id" });

		const message = insertMessage(db, {
			room_id: req.room.id,
			author_id: Number(author_id),
			emoji,
			summary,
			detail,
		});
		announce(req.room, message);

		// Write-is-read: a post resolves as if the agent had then read the room,
		// anchored to the new end so the just-sent message is always included.
		res.status(201).json({
			room: req.room,
			message,
			messages: readMessages(db, {
				room_id: req.room.id,
				after_time: req.body?.after_time,
				limit: num(req.body?.limit, 20),
				anchor: "end",
			}),
		});
	});

	return app;
};
